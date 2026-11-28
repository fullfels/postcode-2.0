import type { PostalService } from '../contracts/postal-service.ts';
import type {
  AssignCommand, AssignResult, CommandResult, ContainerView, DepartureSummary, DirectionPair,
  DocumentRenderInput, EligibilityResult, EvaluateInput, EvaluateResult, Membership, SaveManualCommand,
  SaveManualResult, Shipment, ShipmentField, TareModel, PostalCatalogs,
} from '../contracts/types.ts';
import { allowsGroup, checkEligibility, normalizeSpi, recommendCapacity, samePair, validDate, validSpi } from '../domain/assignment.ts';
import { allowedContents, findDomesticRoutes, manualCatalog, officeDirections, tareRequirements, type PlanCatalog, type TareCatalog } from '../domain/catalog.ts';
import type { PostalDatabase, PostalRead, PostalWrite, StoredCatalog, StoredDeparture, StoredManual } from '../infra/postal-db.ts';
import { isCategory, isShipmentKind, isTransport, type DemoCatalog, type RegistrySource } from './registry-source.ts';

import { createDepartureOperations, invalidateManifest, missingNumberFields, nextNumber, validNumbers, workspaceState } from './departure-operations.ts';
import { catalogUnavailable, fail, fingerprint, invalid, ok, readReceipt, stale, summary, transferred, type Command } from './postal-commands.ts';

const immutableFields = [
  'origin', 'office', 'classification', 'kind', 'group', 'category', 'rank', 'transport', 'storage',
] as const satisfies readonly ShipmentField[];

export function createPostalService(
  db: PostalDatabase, source: RegistrySource, plan: PlanCatalog, tare: TareCatalog, demo: DemoCatalog,
  renderPdf?: (input: DocumentRenderInput) => Promise<Uint8Array>,
): PostalService & { initializeCatalog(): Promise<void> } {
  if (!validDate(demo.asOfDate)) throw new Error('Неверная дата сверки демонабора');
  const asOfDate = demo.asOfDate;
  const catalogVersion = [plan.source.version, tare.source.version, demo.version].join('+');
  const shipped: StoredCatalog = { version: catalogVersion, plan, tare, demo };
  const storedCatalogs = new Map<string, StoredCatalog>();
  const historicalSources = new Map<string, RegistrySource>();

  function sourceFor(catalog: StoredCatalog) {
    if (catalog.demo.version === demo.version) return source;
    let historical = historicalSources.get(catalog.demo.version);
    if (!historical) {
      historical = source.forHistoricalDemo(catalog.demo);
      historicalSources.set(catalog.demo.version, historical);
    }
    return historical;
  }

  async function rulesFor(tx: PostalRead, departure: StoredDeparture) {
    const version = departure.catalogVersion;
    const cached = storedCatalogs.get(version);
    if (cached) return cached;
    const stored = await tx.get('catalogs', version);
    if (stored) storedCatalogs.set(version, stored);
    return stored ?? (version === catalogVersion ? shipped : undefined);
  }

  async function pinShippedCatalog(tx: PostalWrite) {
    if (!(await tx.has('catalogs', catalogVersion))) await tx.add('catalogs', shipped);
  }

  function projectCatalog(departure: StoredDeparture, catalog?: StoredCatalog): PostalCatalogs {
    const tare = catalog?.tare;
    return {
      version: departure.catalogVersion, departureId: departure.id,
      ...(!catalog ? { unavailable: true as const } : {}),
      directions: catalog ? officeDirections(catalog.plan, departure.office) : [],
      manual: manualCatalog,
      tareModels: tare ? (Object.keys(tare.models) as TareModel[]).map(tareModel => ({
        tareModel, containerType: tare.models[tareModel].containerType,
        emptyTareG: tare.models[tareModel].emptyTareG, maxGrossG: tare.models[tareModel].maxGrossG,
        contentsTypes: allowedContents(tare, tareModel), ...tareRequirements(tare, tareModel),
      })) : [],
      ranks: [{ code: 'none', label: 'Без разряда' }, { code: 'government', label: 'Правительственное' },
        { code: 'military', label: 'Воинское' }, { code: 'service', label: 'Служебное' }, { code: 'judicial', label: 'Судебное' }],
      transport: [{ code: 'ground', label: 'Наземный' }, { code: 'air', label: 'Воздушный' },
        { code: 'combined', label: 'Комбинированный' }],
    };
  }

  const scope = 'departure-' + demo.office + '-' + asOfDate;
  const currentDeparture = async (tx: PostalRead): Promise<StoredDeparture> => {
    const active = await tx.get('active', scope);
    return await tx.get('departures', active?.departureId ?? scope) ?? {
      id: scope, office: demo.office, date: asOfDate, status: 'active', revision: 0,
      catalogVersion, sequence: 0, containerSpis: [], currentManifestId: null,
      readyToTransfer: false, reconciled: false, transferredAt: null,
    };
  };

  function blocked(
    reasonCode: Extract<EligibilityResult, { kind: 'blocked' }>['reasonCode'],
    blockingFields: ShipmentField[], asOfDate: string,
  ): EligibilityResult {
    return { kind: 'blocked', reasonCode, blockingFields, asOfDate };
  }

  async function reconcile(tx: PostalRead, draft: Shipment, source: RegistrySource, asOfDate: string) {
    const manual = await tx.get('manual', draft.spi);
    const entry = source.current(draft.spi);

    if (entry.kind === 'source_conflict' && entry.allowedAction === 'retry_lookup') {
      return { eligibility: blocked('source_permission_conflict', entry.fields, asOfDate) };
    }
    if (entry.kind === 'unsupported_record') {
      return { eligibility: blocked('missing_required_fields', ['sourcePermission'], asOfDate) };
    }
    const base = entry.kind === 'found' || entry.kind === 'source_conflict'
      ? entry.shipment
      : entry.kind === 'not_found' ? manual?.shipment : undefined;
    if (!base) return { eligibility: blocked('source_permission_denied', ['sourcePermission'], asOfDate) };

    const shipment: Shipment = { ...base, destination: draft.destination, weightG: draft.weightG };
    const conflicts = entry.kind === 'source_conflict' ? entry.conflicts.filter(conflict =>
      !conflict.options.some(option => fingerprint(option.value) === fingerprint(shipment[conflict.field]))) : [];
    let eligibility = checkEligibility(shipment, asOfDate, conflicts.map(conflict => conflict.field));
    if (eligibility.kind === 'eligible') {
      const changed = immutableFields.filter(field => fingerprint(base[field]) !== fingerprint(draft[field]));
      if (base.sourcePermission !== draft.sourcePermission) {
        eligibility = blocked('source_permission_denied', ['sourcePermission'], asOfDate);
      } else if (changed.length) {
        eligibility = blocked('field_conflict', changed, asOfDate);
      } else if (base.sourceRevision !== draft.sourceRevision || base.source !== draft.source || base.recordVersion !== draft.recordVersion) {
        eligibility = blocked('missing_required_fields', ['sourcePermission'], asOfDate);
      }
    }
    return { base, shipment, eligibility };
  }

  async function evaluate(tx: PostalRead, departure: StoredDeparture, input: EvaluateInput, catalog: StoredCatalog) {
    const { plan, tare } = catalog;
    const asOfDate = departure.date;
    const { shipment: draft, selectedPair } = input;
    const reconciled = await reconcile(tx, draft, sourceFor(catalog), asOfDate);
    const { eligibility, shipment } = reconciled;
    const pairs = eligibility.kind === 'eligible' && shipment ? findDomesticRoutes(plan, shipment) : [];
    const pair = selectedPair ? pairs.find(item => samePair(item, selectedPair)) : pairs.length === 1 ? pairs[0] : undefined;
    const routing: EvaluateResult['routing'] = pairs.length > 1
      ? { kind: 'choose', pairs }
      : pairs[0] ? { kind: 'single', pair: pairs[0] }
        : { kind: 'none', checkFields: ['destination', 'classification'],
          reasonCode: shipment?.classification === 'international' ? 'unclear_international_rule' : 'no_plan_match' };
    const capacities = pair && shipment && departure.status === 'active'
      ? recommendCapacity(shipment, pair, tare, departure.id, await tx.containers(departure.id))
      : { capacityOptions: [], rejectedCapacities: [] };
    const preview: EvaluateResult = {
      spi: draft.spi, eligibility, routing, ...capacities,
      previewId: fingerprint([shipment ?? draft.spi, pair, departure.id, departure.catalogVersion, asOfDate]),
    };
    return { preview, pair, ...reconciled };
  }

  function command<T>(name: string, input: { commandId: string }, operation: Command<T>) {
    if (!input.commandId.trim()) return Promise.resolve(invalid('commandId'));
    const key = fingerprint([name, input]);
    return db.write(async tx => {
      const receipt = await readReceipt<T>(tx, input.commandId, key);
      if (receipt) return receipt;
      const outcome = await operation(tx);
      if (outcome.ok) {
        await pinShippedCatalog(tx);
        await tx.add('receipts', { commandId: input.commandId, fingerprint: key, result: outcome.data });
      }
      return outcome;
    });
  }

  async function saveManual(tx: PostalWrite, input: SaveManualCommand): Promise<CommandResult<SaveManualResult>> {
    const spi = normalizeSpi(input.spi);
    if (!validSpi(spi) || spi !== normalizeSpi(input.shipment.spi)) return invalid('spi');
    if (input.permissionGrounds.operatorConfirmed !== true ||
        !['synthetic_demo_confirmation', 'expired_storage_confirmed', 'permission_document'].includes(input.permissionGrounds.basisCode)) {
      return invalid('permissionGrounds');
    }
    const membership = await tx.get('memberships', spi);
    if (membership) {
      return fail({ code: 'already_assigned', spi, containerSpi: membership.containerSpi, departureId: membership.departureId });
    }
    const departure = await currentDeparture(tx);
    const catalog = await rulesFor(tx, departure);
    if (!catalog) return catalogUnavailable(departure);
    const { tare } = catalog;
    const asOfDate = departure.date;
    const entry = sourceFor(catalog).current(spi);
    if (entry.kind === 'source_conflict' && entry.allowedAction === 'retry_lookup') {
      return fail({ code: 'not_eligible', spi, eligibility: blocked('source_permission_conflict', entry.fields, asOfDate) });
    }
    if (entry.kind !== 'not_found' || await tx.get('manual', spi)) return invalid('spi');

    const draft = input.shipment;
    if (draft.office !== departure.office || !['domestic', 'international'].includes(draft.classification) ||
        !['accepted', 'return', 'redirect'].includes(draft.origin) ||
        !['none', 'government', 'military', 'service', 'judicial'].includes(draft.rank) ||
        !isCategory(draft.category) || !isTransport(draft.transport) ||
        !isShipmentKind(draft.kind) || tare.shipmentKinds.find(item => item.kind === draft.kind)?.group !== draft.group) {
      return invalid('shipment');
    }
    if (input.permissionGrounds.basisCode === 'expired_storage_confirmed' && draft.origin !== 'accepted') {
      return invalid('permissionGrounds');
    }

    const shipment: Shipment = {
      spi, origin: draft.origin, office: departure.office, classification: draft.classification,
      kind: draft.kind, group: draft.group, category: draft.category, rank: draft.rank, transport: draft.transport,
      weightG: draft.weightG, destination: draft.destination,
      source: 'manual_entry', sourcePermission: 'allowed', sourceRevision: 'manual-v1:' + spi, recordVersion: 1,
      ...(draft.storage ? { storage: draft.storage } : {}),
      syntheticFields: input.permissionGrounds.basisCode === 'synthetic_demo_confirmation'
        ? ['origin', 'sourcePermission', 'office', 'classification', 'kind', 'group', 'category', 'rank', 'transport', 'weightG', 'destination',
          ...(draft.storage ? ['storage' as const] : [])]
        : [],
    };
    const eligibility = checkEligibility(shipment, asOfDate, []);
    if (eligibility.kind === 'blocked') return fail({ code: 'not_eligible', spi, eligibility });
    const record: StoredManual = { spi, shipment, permissionGrounds: input.permissionGrounds };
    await tx.add('manual', record);
    return ok({ shipment });
  }

  async function assign(tx: PostalWrite, input: AssignCommand): Promise<CommandResult<AssignResult>> {
    const { shipment: draft, target } = input;
    if (!validSpi(draft.spi)) return invalid('spi');
    const previous = await tx.get('memberships', draft.spi);
    if (previous) {
      return fail({ code: 'already_assigned', spi: previous.spi, containerSpi: previous.containerSpi, departureId: previous.departureId });
    }
    const departure = await currentDeparture(tx);
    if (departure.status !== 'active') return transferred(departure);
    const catalog = await rulesFor(tx, departure);
    if (!catalog) return catalogUnavailable(departure);
    const { plan, tare } = catalog;
    const { preview, pair, base, shipment } = await evaluate(tx, departure, { shipment: draft, selectedPair: input.pair }, catalog);

    if (base && base.sourceRevision !== draft.sourceRevision) return stale('shipment', draft.sourceRevision, base.sourceRevision);
    if (base && base.recordVersion !== draft.recordVersion) return stale('shipment', draft.recordVersion ?? 0, base.recordVersion ?? 0);
    if (preview.eligibility.kind === 'blocked') return fail({ code: 'not_eligible', spi: draft.spi, eligibility: preview.eligibility });
    if (preview.previewId !== input.previewId) return stale('preview', input.previewId, preview.previewId);
    if (!pair || !base || !shipment) return invalid('pair');

    let container: ContainerView;
    let gross: number;
    if (target.kind === 'existing') {
      const existing = await tx.get('containers', target.containerSpi);
      if (!existing) return invalid('containerSpi');
      if (existing.revision !== target.expectedRevision) return stale('container', target.expectedRevision, existing.revision);
      if (existing.departureId !== departure.id) {
        return fail({ code: 'incompatible_container', containerSpi: existing.spi, reasons: ['departure'] });
      }
      const rejected = preview.rejectedCapacities.find(item => item.containerSpi === existing.spi);
      if (rejected?.reasonCode === 'incompatible_container') {
        return fail({ code: 'incompatible_container', containerSpi: existing.spi, reasons: rejected.reasons });
      }
      if (rejected?.reasonCode === 'capacity_exceeded') {
        return fail({ code: 'capacity_exceeded', expectedGrossG: rejected.expectedGrossG,
          maxGrossG: rejected.maxGrossG, alternatives: rejected.alternatives });
      }
      const option = preview.capacityOptions.find(item => item.kind === 'existing' && item.containerSpi === existing.spi);
      if (!option) return invalid('target');
      container = existing;
      gross = option.projectedGrossG;
    } else {
      const option = preview.capacityOptions.find(item => item.kind === 'new_tare' && item.tareModel === target.tareModel &&
        item.containerType === target.containerType && item.contentsType === target.contentsType);
      if (!option) {
        const spec = tare.models[target.tareModel];
        if (spec && spec.containerType === target.containerType && tare.demoContentsTypeByGroup[shipment.group] === target.contentsType &&
            allowsGroup(tare, target.tareModel, shipment) &&
            spec.emptyTareG + shipment.weightG > spec.maxGrossG) {
          return fail({ code: 'capacity_exceeded', expectedGrossG: spec.emptyTareG + shipment.weightG,
            maxGrossG: spec.maxGrossG, alternatives: preview.capacityOptions });
        }
        return invalid('target');
      }
      if (!validNumbers(target)) return invalid('tareNumber', 'sealNumber');
      const missing = missingNumberFields(target, tareRequirements(tare, option.tareModel));
      if (missing.length) return invalid(...missing);
      const spi = nextNumber(departure);
      if (!spi) return invalid('containerSpi');
      container = {
        spi, office: departure.office, departureId: departure.id, status: 'open', revision: 0,
        containerDirection: pair.containerDirection, manifestDirection: pair.manifestDirection,
        contentsType: option.contentsType, containerType: option.containerType, tareModel: option.tareModel,
        emptyTareG: option.emptyTareG, maxGrossG: option.maxGrossG, calculatedGrossG: option.emptyTareG,
        tareNumber: target.tareNumber?.trim() || null, sealNumber: target.sealNumber?.trim() || null, snapshotId: null, measuredGrossG: null, itemSpis: [], itemCount: 0,
      };
      gross = option.projectedGrossG;
      departure.containerSpis.push(spi);
    }

    const membership: Membership = {
      spi: shipment.spi, containerSpi: container.spi, pair, weightG: shipment.weightG,
      planVersion: plan.source.version, assignedAt: new Date().toISOString(),
    };
    container = {
      ...container, revision: container.revision + 1, calculatedGrossG: gross,
      itemSpis: [...container.itemSpis, shipment.spi], itemCount: container.itemCount + 1,
    };
    await invalidateManifest(tx, departure);
    const corrections = {
      ...(fingerprint(base.destination) !== fingerprint(shipment.destination) ? { destination: shipment.destination } : {}),
      ...(base.weightG !== shipment.weightG ? { weightG: shipment.weightG } : {}),
    };
    await tx.add('memberships', { ...membership, departureId: departure.id, sourceShipment: base, corrections });
    if (target.kind === 'new') await tx.add('containers', container);
    else await tx.put('containers', container);
    await tx.put('departures', departure);
    return ok({ membership, container, departure: summary(departure) });
  }

  const lifecycle = createDepartureOperations({ db, command, currentDeparture, scope, catalogVersion, rulesFor, renderPdf });
  return {
    ...lifecycle,
    initializeCatalog: () => db.write(pinShippedCatalog),
    getCatalogs: () => db.read(async tx => {
      const departure = await currentDeparture(tx);
      return structuredClone(projectCatalog(departure, await rulesFor(tx, departure)));
    }),
    getWorkspaceState: () => db.read(async tx => workspaceState(tx, await currentDeparture(tx))),
    async lookup(rawSpi) {
      const spi = normalizeSpi(rawSpi);
      if (!validSpi(spi)) return { kind: 'invalid_format', reasonCode: spi ? 'unsupported_spi_mask' : 'empty_spi' };
      return db.read(async tx => {
        const membership = await tx.get('memberships', spi);
        if (membership) return { kind: 'already_assigned', spi, containerSpi: membership.containerSpi, departureId: membership.departureId };
        const catalog = await rulesFor(tx, await currentDeparture(tx));
        const entry = (catalog ? sourceFor(catalog) : source).lookup(spi);
        if (entry.kind !== 'not_found') return structuredClone(entry);
        const manual = await tx.get('manual', spi);
        return manual ? { kind: 'found', shipment: manual.shipment, issues: [] } : entry;
      });
    },
    evaluate: input => db.read(async tx => {
      const departure = await currentDeparture(tx);
      const catalog = await rulesFor(tx, departure);
      if (catalog) return (await evaluate(tx, departure, input, catalog)).preview;
      return {
        spi: input.shipment.spi,
        eligibility: blocked('catalog_unavailable', [], departure.date),
        routing: { kind: 'none', checkFields: [] },
        capacityOptions: [], rejectedCapacities: [],
        previewId: fingerprint([input.shipment.spi, departure.id, departure.catalogVersion, 'catalog_unavailable']),
      };
    }),
    saveManual: input => command('saveManual', input, tx => saveManual(tx, input)),
    assign: input => command('assign', input, tx => assign(tx, input)),
  };
}
