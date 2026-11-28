import type { PostalService } from '../contracts/postal-service.ts';
import type {
  ClosedContainerSnapshot, ContainerView, DocumentRenderInput, DocumentSummary, Membership,
  TransferBlockingReason, TransferSnapshot, WorkspaceState,
} from '../contracts/types.ts';
import { normalizeSpi, recommendCapacity, samePair } from '../domain/assignment.ts';
import { allowedContents, officeDirections, tareRequirements } from '../domain/catalog.ts';
import type { PostalDatabase, PostalRead, PostalWrite, StoredCatalog, StoredDeparture, StoredDocument, StoredMembership } from '../infra/postal-db.ts';
import { createDocumentOperations } from './document-operations.ts';
import { catalogUnavailable, fail, invalid, ok, stale, summary, transferred, type CommandRunner } from './postal-commands.ts';

export interface DepartureContext {
  db: PostalDatabase;
  command: CommandRunner;
  currentDeparture(tx: PostalRead): Promise<StoredDeparture>;
  scope: string;
  catalogVersion: string;
  rulesFor(tx: PostalRead, departure: StoredDeparture): Promise<StoredCatalog | undefined>;
  renderPdf: ((input: DocumentRenderInput) => Promise<Uint8Array>) | undefined;
}

export function nextNumber(departure: StoredDeparture) {
  if (departure.sequence >= 9999) return;
  return departure.date.slice(2).replaceAll('-', '') + departure.office + String(++departure.sequence).padStart(4, '0');
}

export function compositionItem(stored: StoredMembership) {
  const { departureId: _departure, sourceShipment, corrections, ...membership } = stored;
  return { membership, shipment: { ...sourceShipment, ...corrections, weightG: membership.weightG } };
}

export function validNumbers({ tareNumber, sealNumber }: { tareNumber?: string | null; sealNumber?: string | null }) {
  return [tareNumber, sealNumber].every(value => value == null || typeof value === 'string');
}

export function missingNumberFields(
  values: { tareNumber?: string | null; sealNumber?: string | null },
  requirements: { requiresTareNumber: boolean; requiresSealNumber: boolean },
) {
  const fields: string[] = [];
  if (requirements.requiresTareNumber && !values.tareNumber?.trim()) fields.push('tareNumber');
  if (requirements.requiresSealNumber && !values.sealNumber?.trim()) fields.push('sealNumber');
  return fields;
}

function sameIds(first: string[], second: string[]) {
  if (first.length !== second.length) return false;
  const sorted = second.toSorted();
  return first.toSorted().every((id, index) => id === sorted[index]);
}

export async function workspaceState(tx: PostalRead, departure: StoredDeparture): Promise<WorkspaceState> {
  const [containers, documents, attempts] = await Promise.all([
    tx.containers(departure.id), tx.forDeparture('documents', departure.id), tx.forDeparture('attempts', departure.id),
  ]);
  const current = documents.filter(doc => doc.summary.current).map(doc => doc.summary);
  const printAttempts = attempts.map(({ departureId: _departureId, ...attempt }) => attempt);
  const blockingReasons: TransferBlockingReason[] = [];
  const reconciliation = departure.reconciliation;
  const reconciled = Boolean(reconciliation && reconciliation.revision === departure.revision &&
    (reconciliation.countedPlaces ?? containers.length) === containers.length &&
    sameIds(reconciliation.documentVersionIds, current.map(doc => doc.id)));

  if (departure.status === 'active') {
    const empty = containers.filter(item => item.status === 'open' && item.itemCount === 0).map(item => item.spi);
    const open = containers.filter(item => item.status === 'open' && item.itemCount > 0).map(item => item.spi);
    if (!containers.length) blockingReasons.push({ code: 'empty_departure' });
    if (empty.length) blockingReasons.push({ code: 'empty_containers', containerSpis: empty });
    if (open.length) blockingReasons.push({ code: 'open_containers', containerSpis: open });
    if (!current.some(doc => doc.kind === 'f23a' && doc.id === departure.currentManifestId)) blockingReasons.push({ code: 'missing_manifest' });
    const unready = current.filter(doc => doc.generation !== 'ready').map(doc => doc.id);
    if (unready.length) blockingReasons.push({ code: 'pdf_not_ready', documentIds: unready });
    const printed = new Set(attempts.filter(attempt => attempt.outcome === 'confirmed').map(attempt => attempt.documentId));
    const unprinted = current.filter(doc => !printed.has(doc.id)).map(doc => doc.id);
    if (unprinted.length) blockingReasons.push({ code: 'print_not_confirmed', documentIds: unprinted });
    if (!reconciled) blockingReasons.push({ code: 'reconciliation_required' });
  }
  return {
    departure: { ...summary(departure), reconciled, readyToTransfer: departure.status === 'active' && !blockingReasons.length },
    containers,
    documents: documents.map(doc => doc.summary),
    printAttempts,
    blockingReasons,
  };
}

async function supersede(tx: PostalWrite, document?: StoredDocument) {
  if (!document?.summary.current) return [];
  document.summary.current = false;
  await tx.put('documents', document);
  return [document.id];
}

export async function invalidateManifest(tx: PostalWrite, departure: StoredDeparture) {
  const id = departure.currentManifestId;
  const ids = id ? await supersede(tx, await tx.get('documents', id)) : [];
  departure.currentManifestId = null;
  departure.readyToTransfer = false;
  departure.reconciled = false;
  delete departure.reconciliation;
  departure.revision++;
  return ids;
}

function plannedDocument(
  kind: 'label' | 'f23a',
  departure: StoredDeparture,
  ownerId: string,
  number: string,
  snapshotId: string,
  versions: StoredDocument[],
): DocumentSummary {
  const last = versions.reduce((latest, item) =>
    item.summary.ownerId === ownerId && item.summary.kind === kind ? Math.max(latest, item.summary.version) : latest, 0);
  const version = last + 1;
  return {
    id: kind + '-' + number + '-v' + version, number, version, generation: 'pending',
    current: true, kind, date: departure.date, ownerId, snapshotId,
  };
}

async function reserve(tx: PostalWrite, departure: StoredDeparture, input: DocumentRenderInput) {
  await tx.add('documents', { id: input.document.id, departureId: departure.id, summary: input.document, input: structuredClone(input) });
}

async function closureSnapshots(tx: PostalRead, containers: ContainerView[]) {
  const snapshots = await Promise.all(containers.map(container => container.snapshotId ? tx.get('closures', container.snapshotId) : undefined));
  return snapshots.every(item => item !== undefined) ? snapshots.map(({ items: _items, ...snapshot }) => snapshot) : undefined;
}

function removeMember(container: ContainerView, member: Membership) {
  const itemSpis = container.itemSpis.filter(spi => spi !== member.spi);
  return { ...container, itemSpis, itemCount: itemSpis.length, revision: container.revision + 1,
    calculatedGrossG: container.calculatedGrossG - member.weightG };
}

type Operations = Pick<PostalService, 'startDeparture' | 'createContainer' | 'updateContainerDetails' | 'getContainerContents' | 'remove' | 'move' | 'discardEmptyContainer' |
  'closeContainer' | 'reopenContainer' | 'ensureManifest' | 'generatePdf' | 'getPdf' | 'startPrint' |
  'recordPrintResult' | 'confirmReconciliation' | 'transfer' | 'searchArchive'>;

export function createDepartureOperations(context: DepartureContext): Operations {
  const { db, command, currentDeparture, scope, catalogVersion, rulesFor } = context;

  async function checkedContainer(tx: PostalRead, spi: string, revision: number) {
    const container = await tx.get('containers', spi);
    if (!container) return invalid('containerSpi');
    const departure = await currentDeparture(tx);
    const owner = container.departureId === departure.id ? departure : await tx.get('departures', container.departureId);
    if (!owner) return invalid('departureId');
    if (owner.status === 'transferred') return transferred(owner);
    if (departure.id !== owner.id) return stale('departure', owner.id, departure.id);
    if (container.revision !== revision) return stale('container', revision, container.revision);
    const catalog = await rulesFor(tx, owner);
    if (!catalog) return catalogUnavailable(owner);
    return ok({ container, departure: owner, tare: catalog.tare });
  }

  async function checkedDeparture(tx: PostalRead, id: string, revision: number) {
    const active = await currentDeparture(tx);
    const requested = active.id === id ? active : await tx.get('departures', id);
    if (!requested) return invalid('departureId');
    if (active.id !== id) return stale('departure', id, active.id);
    if (requested.status === 'transferred') return transferred(requested);
    if (active.revision !== revision) return stale('departure', revision, active.revision);
    return ok(active);
  }

  return {
    ...createDocumentOperations(context, workspaceState),
    createContainer: input => command('createContainer', input, async tx => {
      const checked = await checkedDeparture(tx, input.departureId, input.expectedDepartureRevision);
      if (!checked.ok) return checked;
      const departure = checked.data;
      const catalog = await rulesFor(tx, departure);
      if (!catalog) return catalogUnavailable(departure);
      const { plan, tare } = catalog;
      if (!input.pair || !officeDirections(plan, departure.office).some(pair => samePair(pair, input.pair))) return invalid('pair');
      const { tareModel, containerType, contentsType } = input;
      const model = Object.hasOwn(tare.models, tareModel) ? tare.models[tareModel] : undefined;
      if (!model || model.containerType !== containerType || !allowedContents(tare, tareModel).includes(contentsType)) {
        return invalid('tareModel', 'contentsType');
      }
      if (!validNumbers(input)) return invalid('tareNumber', 'sealNumber');
      const missing = missingNumberFields(input, tareRequirements(tare, tareModel));
      if (missing.length) return invalid(...missing);
      const spi = nextNumber(departure);
      if (!spi) return invalid('containerSpi');
      const container: ContainerView = {
        spi, departureId: departure.id, office: departure.office, revision: 0, status: 'open',
        containerDirection: input.pair.containerDirection, manifestDirection: input.pair.manifestDirection,
        contentsType, containerType, tareModel, emptyTareG: model.emptyTareG, maxGrossG: model.maxGrossG,
        calculatedGrossG: model.emptyTareG, measuredGrossG: null, snapshotId: null, itemCount: 0, itemSpis: [],
        tareNumber: input.tareNumber?.trim() || null, sealNumber: input.sealNumber?.trim() || null,
      };
      departure.containerSpis.push(spi);
      await invalidateManifest(tx, departure);
      await tx.add('containers', container);
      await tx.put('departures', departure);
      return ok({ container, departure: summary(departure) });
    }),
    updateContainerDetails: input => command('updateContainerDetails', input, async tx => {
      const checked = await checkedContainer(tx, input.containerSpi, input.expectedRevision);
      if (!checked.ok) return checked;
      const { container, departure, tare } = checked.data;
      if (container.status !== 'open') return fail({ code: 'incompatible_container', containerSpi: container.spi, reasons: ['status'] });
      const { changes } = input;
      const keys = changes ? Object.keys(changes) : [];
      const hasUpdate = Boolean(changes && (changes.tareNumber !== undefined || changes.sealNumber !== undefined));
      if (!changes || !keys.length || !hasUpdate || keys.some(key => key !== 'tareNumber' && key !== 'sealNumber') || !validNumbers(changes)) {
        return invalid('changes');
      }
      const nextTare = changes.tareNumber !== undefined ? changes.tareNumber?.trim() || null : container.tareNumber;
      const nextSeal = changes.sealNumber !== undefined ? changes.sealNumber?.trim() || null : container.sealNumber;
      const missing = missingNumberFields({ tareNumber: nextTare, sealNumber: nextSeal }, tareRequirements(tare, container.tareModel));
      if (missing.length) return invalid(...missing);
      container.tareNumber = nextTare;
      container.sealNumber = nextSeal;
      container.revision++;
      await tx.put('containers', container);
      return ok({ container, departure: summary(departure) });
    }),
    getContainerContents: ({ containerSpi, snapshotId }) => db.read(async tx => {
      if (snapshotId !== undefined) {
        const stored = await tx.get('closures', snapshotId);
        if (stored?.spi !== containerSpi) return;
        const { items, ...container } = stored;
        const departure = await tx.get('departures', container.departureId);
        // Earlier closures only stored item IDs. Recover records still in the same closure.
        const current = items === undefined ? await tx.get('containers', containerSpi) : undefined;
        const recovered = current && current.snapshotId === snapshotId
          ? (await tx.contents(containerSpi)).map(compositionItem) : [];
        return { container, items: items ?? recovered, transferred: departure?.status === 'transferred' };
      }
      const container = await tx.get('containers', containerSpi);
      if (!container) return;
      const departure = await tx.get('departures', container.departureId);
      const transferred = departure?.status === 'transferred';
      if (container.snapshotId) {
        const stored = await tx.get('closures', container.snapshotId);
        if (stored && stored.spi === containerSpi) {
          const { items, ...snapshot } = stored;
          return {
            container: snapshot,
            items: items ?? (await tx.contents(containerSpi)).map(compositionItem),
            transferred,
          };
        }
      }
      const memberships = await tx.contents(containerSpi);
      return { container, items: memberships.map(compositionItem), transferred };
    }),
    startDeparture: input => command('startDeparture', input, async tx => {
      const last = await currentDeparture(tx);
      if (last.status !== 'transferred') return invalid('activeDeparture');
      const run = (last.run ?? 1) + 1;
      const departure: StoredDeparture = {
        id: scope + '-' + run, run, sequence: last.sequence, catalogVersion, office: last.office, date: last.date,
        revision: 0, status: 'active', containerSpis: [], currentManifestId: null,
        readyToTransfer: false, reconciled: false, transferredAt: null,
      };
      await tx.add('departures', departure);
      await tx.put('active', { scope, departureId: departure.id });
      return ok(await workspaceState(tx, departure));
    }),
    remove: input => command('remove', input, async tx => {
      const checked = await checkedContainer(tx, input.containerSpi, input.expectedRevision);
      if (!checked.ok) return checked;
      const { container, departure } = checked.data;
      const member = await tx.get('memberships', input.spi);
      if (!member || member.containerSpi !== container.spi || container.status !== 'open') return invalid('containerSpi', 'spi');
      const changed = removeMember(container, member);
      await tx.remove('memberships', input.spi);
      await tx.put('containers', changed);
      await invalidateManifest(tx, departure);
      await tx.put('departures', departure);
      return ok({ container: changed, departure: summary(departure) });
    }),
    move: input => command('move', input, async tx => {
      if (input.sourceContainerSpi === input.targetContainerSpi) return invalid('targetContainerSpi');
      const source = await checkedContainer(tx, input.sourceContainerSpi, input.sourceExpectedRevision);
      if (!source.ok) return source;
      const target = await checkedContainer(tx, input.targetContainerSpi, input.targetExpectedRevision);
      if (!target.ok) return target;
      const { container: from, departure, tare } = source.data;
      const { container: to } = target.data;
      const member = await tx.get('memberships', input.spi);
      if (!member || member.containerSpi !== from.spi || from.status !== 'open') return invalid('sourceContainerSpi', 'spi');
      const shipment = { ...member.sourceShipment, ...member.corrections, weightG: member.weightG };
      const candidates = (await tx.containers(departure.id)).filter(item => item.spi !== from.spi);
      const preview = recommendCapacity(shipment, member.pair, tare, departure.id, candidates);
      const rejection = preview.rejectedCapacities.find(item => item.containerSpi === to.spi);
      if (rejection?.reasonCode === 'capacity_exceeded') {
        return fail({ code: rejection.reasonCode, expectedGrossG: rejection.expectedGrossG,
          maxGrossG: rejection.maxGrossG, alternatives: rejection.alternatives });
      }
      if (rejection?.reasonCode === 'incompatible_container') {
        return fail({ code: rejection.reasonCode, reasons: rejection.reasons, containerSpi: to.spi });
      }
      const option = preview.capacityOptions.find(item => item.kind === 'existing' && item.containerSpi === to.spi);
      if (!option) return invalid('targetContainerSpi');
      const membership: Membership = {
        spi: member.spi, weightG: member.weightG, pair: member.pair, planVersion: member.planVersion,
        containerSpi: to.spi, assignedAt: new Date().toISOString(),
      };
      const sourceContainer = removeMember(from, member);
      const targetContainer = {
        ...to, itemSpis: [...to.itemSpis, member.spi], itemCount: to.itemCount + 1,
        revision: to.revision + 1, calculatedGrossG: option.projectedGrossG,
      };
      await tx.put('memberships', { ...member, ...membership });
      await tx.put('containers', sourceContainer);
      await tx.put('containers', targetContainer);
      await invalidateManifest(tx, departure);
      await tx.put('departures', departure);
      return ok({ membership, sourceContainer, targetContainer, departure: summary(departure) });
    }),
    async discardEmptyContainer(input) {
      const result = await command('discardEmptyContainer', input, async tx => {
        const checked = await checkedContainer(tx, input.containerSpi, input.expectedRevision);
        if (!checked.ok) return checked;
        const { container, departure } = checked.data;
        const contents = await tx.contents(container.spi);
        if (container.status !== 'open') return fail({ code: 'incompatible_container', containerSpi: container.spi, reasons: ['status'] });
        if (container.itemCount || contents.length) {
          return fail({ code: 'container_not_empty', containerSpi: container.spi, itemCount: contents.length });
        }
        await tx.remove('containers', container.spi);
        departure.containerSpis = departure.containerSpis.filter(spi => spi !== container.spi);
        await invalidateManifest(tx, departure);
        await tx.put('departures', departure);
        return ok({ containerSpi: container.spi, discardedContainerSpi: container.spi, departure: summary(departure) });
      });
      // Before Phase 06, stored receipts used only discardedContainerSpi.
      return result.ok ? ok({ ...result.data, containerSpi: result.data.containerSpi ?? result.data.discardedContainerSpi }) : result;
    },
    closeContainer: input => command('closeContainer', input, async tx => {
      const checked = await checkedContainer(tx, input.containerSpi, input.expectedRevision);
      if (!checked.ok) return checked;
      const { container, departure, tare } = checked.data;
      if (container.status !== 'open') return invalid('status');
      if (!container.itemCount) return fail({ code: 'container_empty', containerSpi: container.spi });
      const { contentsType, containerType, tareModel, tareNumber, sealNumber } = input.details;
      if (container.contentsType !== contentsType || container.containerType !== containerType || container.tareModel !== tareModel) {
        return invalid('details');
      }
      if (!validNumbers({ tareNumber, sealNumber })) return invalid('tareNumber', 'sealNumber');
      const missing = missingNumberFields({ tareNumber, sealNumber }, tareRequirements(tare, container.tareModel));
      if (missing.length) return invalid(...missing);
      const measured = input.measuredGrossG;
      if (measured !== null && (!Number.isSafeInteger(measured) || measured < container.calculatedGrossG || measured > container.maxGrossG)) {
        return fail({ code: 'measurement_out_of_range', minGrossG: container.calculatedGrossG,
          maxGrossG: container.maxGrossG, measuredGrossG: measured });
      }
      const revision = container.revision + 1;
      const snapshotId = 'closure-' + container.spi + '-' + revision;
      const closed: ContainerView = {
        ...container, status: 'closed', revision, snapshotId, measuredGrossG: measured,
        tareNumber: tareNumber?.trim() || null, sealNumber: sealNumber?.trim() || null,
      };
      const snapshot: ClosedContainerSnapshot = {
        ...closed, snapshotId, closedAt: new Date().toISOString(),
        documentGrossG: measured ?? closed.calculatedGrossG, catalogVersion: departure.catalogVersion,
      };
      const versions = await tx.forDeparture('documents', departure.id);
      const label = plannedDocument('label', departure, closed.spi, closed.spi, snapshotId, versions);
      await tx.add('closures', { ...snapshot, items: (await tx.contents(container.spi)).map(compositionItem) });
      await tx.put('containers', closed);
      await invalidateManifest(tx, departure);
      await reserve(tx, departure, { kind: 'label', document: label, container: snapshot });
      await tx.put('departures', departure);
      return ok({ container: snapshot, label, departure: summary(departure) });
    }),
    reopenContainer: input => command('reopenContainer', input, async tx => {
      const checked = await checkedContainer(tx, input.containerSpi, input.expectedRevision);
      if (!checked.ok) return checked;
      const { container, departure } = checked.data;
      if (container.status !== 'closed') return fail({ code: 'container_not_closed', containerSpi: container.spi, status: container.status });
      const closure = container.snapshotId ? await tx.get('closures', container.snapshotId) : undefined;
      if (closure && closure.items === undefined) {
        closure.items = (await tx.contents(container.spi)).map(compositionItem);
        await tx.put('closures', closure);
      }
      const documents = await tx.forDeparture('documents', departure.id);
      const label = documents.find(doc => doc.summary.current && doc.summary.kind === 'label' && doc.summary.ownerId === container.spi);
      const ids = await invalidateManifest(tx, departure);
      ids.push(...await supersede(tx, label));
      const open: ContainerView = { ...container, status: 'open', revision: container.revision + 1, measuredGrossG: null, snapshotId: null };
      await tx.put('containers', open);
      await tx.put('departures', departure);
      return ok({ container: open, departure: summary(departure), supersededDocumentIds: ids, reconciled: false });
    }),
    ensureManifest: input => command('ensureManifest', input, async tx => {
      const checked = await checkedDeparture(tx, input.departureId, input.expectedRevision);
      if (!checked.ok) return checked;
      const departure = checked.data;
      const containers = await tx.containers(departure.id);
      const empty = containers.find(item => !item.itemCount);
      if (empty) return fail({ code: 'container_empty', containerSpi: empty.spi });
      const open = containers.find(item => item.status === 'open');
      if (open) return fail({ code: 'container_not_closed', containerSpi: open.spi, status: open.status });
      if (!containers.length) return invalid('containerSpis');
      const versions = await tx.forDeparture('documents', departure.id);
      const existing = versions.find(doc => doc.id === departure.currentManifestId && doc.summary.current);
      if (existing) return ok({ manifest: existing.summary, departure: summary(departure) });
      const snapshots = await closureSnapshots(tx, containers);
      const number = versions.find(doc => doc.summary.kind === 'f23a')?.summary.number ?? nextNumber(departure);
      if (!snapshots || !number) return invalid('containerSpis');
      const manifest = plannedDocument('f23a', departure, departure.id, number, 'manifest-' + departure.id + '-' + departure.revision, versions);
      departure.currentManifestId = manifest.id;
      await reserve(tx, departure, { kind: 'f23a', document: manifest, departure: summary(departure), containers: snapshots });
      await tx.put('departures', departure);
      return ok({ manifest, departure: summary(departure) });
    }),
    confirmReconciliation: input => command('confirmReconciliation', input, async tx => {
      const checked = await checkedDeparture(tx, input.departureId, input.expectedRevision);
      if (!checked.ok) return checked;
      const departure = checked.data;
      const state = await workspaceState(tx, departure);
      const reasons = state.blockingReasons.filter(reason => reason.code !== 'reconciliation_required');
      if (reasons.length) return fail({ code: 'not_ready_to_transfer', departureId: departure.id, reasons });
      const ids = state.documents.filter(doc => doc.current).map(doc => doc.id);
      if (!sameIds(ids, input.documentVersionIds)) return invalid('documentVersionIds');
      const { countedPlaces } = input;
      if (!Number.isSafeInteger(countedPlaces) || countedPlaces < 0) return invalid('countedPlaces');
      const expectedPlaces = state.containers.length;
      if (countedPlaces !== expectedPlaces) return fail({ code: 'count_mismatch', expectedPlaces, countedPlaces });
      const reconciledAt = new Date().toISOString();
      departure.reconciliation = { revision: departure.revision, documentVersionIds: ids, reconciledAt, countedPlaces };
      departure.reconciled = true;
      await tx.put('departures', departure);
      return ok({ departure: { ...summary(departure), readyToTransfer: true }, countedPlaces, reconciledAt, documentVersionIds: ids });
    }),
    transfer: input => command('transfer', input, async tx => {
      const checked = await checkedDeparture(tx, input.departureId, input.expectedRevision);
      if (!checked.ok) return checked;
      const departure = checked.data;
      const state = await workspaceState(tx, departure);
      if (state.blockingReasons.length) {
        return fail({ code: 'not_ready_to_transfer', departureId: departure.id, reasons: state.blockingReasons });
      }
      const ids = departure.reconciliation!.documentVersionIds;
      if (!sameIds(ids, input.documentVersionIds)) return invalid('documentVersionIds');
      const snapshots = await closureSnapshots(tx, state.containers);
      if (!snapshots) return invalid('containerSpis');
      const transferredAt = new Date().toISOString();
      const snapshot: TransferSnapshot = {
        departureId: departure.id, office: departure.office, transferredAt,
        containerSpis: snapshots.map(item => item.spi), documentVersionIds: [...ids],
      };
      departure.status = 'transferred';
      departure.readyToTransfer = false;
      departure.transferredAt = transferredAt;
      await tx.add('transfers', { departureId: departure.id, snapshot, closureIds: snapshots.map(item => item.snapshotId) });
      await tx.put('departures', departure);
      return ok({ departure: summary(departure), snapshot });
    }),
    searchArchive: query => db.read(async tx => {
      const entries: Awaited<ReturnType<PostalService['searchArchive']>>['entries'] = [];
      const transfers = (await tx.all('transfers')).toSorted((a, b) => b.snapshot.transferredAt.localeCompare(a.snapshot.transferredAt));
      for (const transfer of transfers) {
        if (query.departureId && query.departureId !== transfer.departureId) continue;
        const departure = await tx.get('departures', transfer.departureId);
        if (!departure || !departure.date ||
            (query.dateFrom && query.dateFrom > departure.date) || (query.dateTo && query.dateTo < departure.date)) continue;
        const containers = (await Promise.all(transfer.closureIds.map(id => tx.get('closures', id))))
          .flatMap(item => {
            if (!item) return [];
            const { items: _items, ...snapshot } = item;
            return [snapshot];
          });
        const docs = await tx.forDeparture('documents', departure.id);
        const matchingDocs = query.documentNumber ? docs.filter(item => item.summary.number === query.documentNumber) : docs;
        if (query.documentNumber && !matchingDocs.length) continue;
        const matches = containers.some(item =>
          (!query.containerSpi || item.spi === query.containerSpi) &&
          (!query.direction || item.containerDirection === query.direction || item.manifestDirection === query.direction) &&
          (!query.itemSpi || item.itemSpis.includes(normalizeSpi(query.itemSpi))) &&
          (!query.tareNumber || item.tareNumber === query.tareNumber) && (!query.sealNumber || item.sealNumber === query.sealNumber) &&
          (!query.documentNumber || matchingDocs.some(doc => doc.summary.kind === 'f23a' || doc.summary.ownerId === item.spi)));
        if (!matches) continue;
        const attempts = await tx.forDeparture('attempts', departure.id);
        entries.push({
          departure: summary(departure), containers, documents: docs.map(doc => doc.summary),
          printAttempts: attempts.map(({ departureId: _id, ...attempt }) => attempt),
        });
      }
      return { entries };
    }),
  };
}
