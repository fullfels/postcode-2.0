import { validManual, type ManualRegistration } from '../../contracts/ManualRegistration';
import type { PostalService as SharedService } from '../../contracts/shared/postal-service';
import type * as S from '../../contracts/shared/types';
import type * as U from '../../contracts/PostalService';
import type { DocumentResult, DocumentVersion, PrintAttempt } from '../../contracts/Documents';
import type { ArchiveDetail, ArchiveQuery, ArchiveResults, Departure, DepartureResult } from '../../contracts/Dispatch';
import { attempt, container, documents, models, shipment, snapshot, tares } from './projections';

type NewTare = Extract<S.CapacityOption, { kind: 'new_tare' }>;
const same = (a: U.Route, b: U.Route) => a.containerDirection === b.containerDirection && a.manifestDirection === b.manifestDirection;
const errors = {
  command_id_conflict: 'command_id_conflict', already_assigned: 'already_assigned', stale_state: 'stale_state',
  capacity_exceeded: 'capacity_exceeded', measurement_out_of_range: 'measurement_out_of_range',
  departure_transferred: 'departure_transferred', not_eligible: 'invalid_fields', incompatible_container: 'incompatible',
  container_not_closed: 'invalid_fields', container_empty: 'empty_container', not_ready_to_transfer: 'invalid_fields',
  document_not_found: 'invalid_fields', validation_error: 'invalid_fields',
} satisfies Record<S.PostalServiceError['code'], U.ContainerError>;
const docErrors = (error: S.PostalServiceError) => error.code === 'document_not_found' ? 'not_found' : error.code === 'stale_state' ? 'stale_state' : 'not_ready';
const eligibilityReasons = {
  source_permission_denied: 'Источник не разрешил отправку.',
  storage_active: 'Срок хранения ещё не истёк.',
  storage_unconfirmed: 'Срок хранения не подтверждён источником.',
  storage_conflict: 'Сведения о сроке хранения противоречат друг другу.',
  missing_required_fields: 'В карточке не заполнены обязательные поля.',
  field_conflict: 'Реквизиты отправления противоречат данным источника.',
} satisfies Record<Extract<S.EligibilityResult, { kind: 'blocked' }>['reasonCode'], string>;
const done = <T>(value: T): { status: 'ok'; value: T } => ({ status: 'ok', value });

export class SharedPostalAdapter implements U.PostalService {
  readonly capabilities = { standaloneCreate: false, editOpenContainer: false };
  private readonly shipments = new Map<string, S.Shipment>();
  private readonly options = new Map<string, { shipment: S.Shipment; pair: S.DirectionPair; newTares: NewTare[] }>();
  private latest?: { route: U.Route; tares: NewTare[]; group: string };
  private readonly uncertain = new Map<string, { commandId: string }>();
  private readonly recent = new Map<string, U.Operation>();
  private readonly generated = new Map<string, Promise<DocumentResult<DocumentVersion>>>();
  private workspace?: S.WorkspaceState;

  constructor(private readonly core: SharedService) {}

  async refreshWorkspace() { await this.read(); }

  private async read() {
    this.workspace = await this.core.getWorkspaceState();
    return this.workspace;
  }

  private async run<C extends { commandId: string }, T>(
    name: string, payload: C, invoke: (command: C) => Promise<S.CommandResult<T>>, intent?: string,
  ) {
    const { commandId: _id, ...body } = payload;
    const key = intent ?? JSON.stringify([name, body]);
    // A key identifies one command type and a single UI intent.
    const command = (this.uncertain.get(key) as C | undefined) ?? structuredClone(payload);
    this.uncertain.set(key, command);
    const result = await invoke(structuredClone(command));
    this.uncertain.delete(key);
    if (result.ok || result.error.code === 'stale_state') await this.read().catch(() => {});
    return result;
  }

  async lookup(raw: string): Promise<U.Lookup> {
    const result = await this.core.lookup(raw);
    if (result.kind === 'found') {
      this.shipments.set(result.shipment.spi, result.shipment);
      return { status: 'found', shipment: shipment(result.shipment) };
    }
    if (result.kind === 'already_assigned') return { status: result.kind, containerSpi: result.containerSpi };
    return { status: result.kind, spi: result.kind === 'invalid_format' ? raw : result.spi };
  }

  async evaluate(draft: U.Shipment, selected?: U.Route): Promise<U.Evaluation> {
    const original = this.shipments.get(draft.spi);
    if (!original) return { status: 'blocked', routes: [], candidates: [] };
    const record = { ...original, destination: { ...original.destination, postalIndex: draft.postalIndex || null } };
    const first = await this.core.evaluate({ shipment: record });
    const pairs = first.routing.kind === 'choose' ? first.routing.pairs : first.routing.kind === 'single' ? [first.routing.pair] : [];
    const pair = selected ? pairs.find(item => same(item, selected)) : pairs.length === 1 ? pairs[0] : undefined;
    const result = pair && pairs.length > 1 ? await this.core.evaluate({ shipment: record, selectedPair: pair }) : first;
    const status = result.eligibility.kind === 'blocked' ? 'blocked' : pairs.length ? 'allowed' : 'no_route';
    if (!pair || status !== 'allowed') return { status, routes: pairs, candidates: [],
      reason: result.eligibility.kind === 'blocked' ? eligibilityReasons[result.eligibility.reasonCode] : undefined };
    const newTares = result.capacityOptions.filter((option): option is NewTare => option.kind === 'new_tare');
    this.options.set(result.previewId, { shipment: record, pair, newTares });
    this.latest = { route: pair, tares: newTares, group: draft.group };
    const state = await this.read();
    const existing = new Map(result.capacityOptions.flatMap(option => option.kind === 'existing' ? [[option.containerSpi, option]] : []));
    return {
      status, routes: pairs, route: pair, previewId: result.previewId,
      candidates: state.containers.map(item => ({
        ...container(item, state.departure?.status === 'transferred'),
        compatible: existing.get(item.spi)?.expectedRevision === item.revision,
        reason: existing.get(item.spi)?.expectedRevision === item.revision ? undefined : 'Ёмкость недоступна по результату подбора',
      })),
    };
  }

  async saveManual(input: ManualRegistration): Promise<U.Lookup> {
    const { departure } = await this.read();
    if (!validManual(input) || !departure?.office) throw new Error('Проверьте реквизиты и подтверждение допуска.');
    const record: S.Shipment = {
      spi: input.spi.trim().toUpperCase(), origin: input.origin, source: 'manual_entry',
      sourceRevision: 'manual', sourcePermission: 'allowed', office: departure.office, classification: 'domestic', kind: input.kind,
      category: input.category, group: 'PC', rank: 'none', transport: 'ground', weightG: input.weightG,
      destination: { postalIndex: input.postalIndex, countryCode: input.countryCode },
      syntheticFields: ['office', 'classification', 'group', 'rank', 'transport'],
    };
    const result = await this.run('saveManual', { commandId: crypto.randomUUID(), spi: record.spi, shipment: record,
      permissionGrounds: input.permissionGrounds } satisfies S.SaveManualCommand, call => this.core.saveManual(call));
    if (!result.ok) {
      if (result.error.code === 'already_assigned') return { status: 'already_assigned', containerSpi: result.error.containerSpi };
      throw new Error('Ручная запись отклонена: ' + result.error.code);
    }
    this.shipments.set(record.spi, result.data.shipment);
    return { status: 'found', shipment: shipment(result.data.shipment) };
  }

  async assign(command: U.Assignment): Promise<U.AssignmentResult> {
    const preview = this.options.get(command.previewId);
    if (!preview) return { status: 'stale_state' };
    let target: S.AssignTarget;
    if (command.create) {
      const selected = preview.newTares.find(item => item.tareModel === command.create?.tareModelId);
      if (!selected || command.create.tareNumber || command.create.sealNumber || !same(command.create.route, preview.pair)) return { status: 'invalid_fields' };
      target = { kind: 'new', tareModel: selected.tareModel, containerType: selected.containerType, contentsType: selected.contentsType };
    } else target = { kind: 'existing', containerSpi: command.containerSpi, expectedRevision: command.revision };
    const result = await this.run('assign', { commandId: command.commandId, previewId: command.previewId,
      shipment: preview.shipment, pair: preview.pair, target }, call => this.core.assign(call));
    if (!result.ok) return { status: errors[result.error.code] };
    this.shipments.set(preview.shipment.spi, preview.shipment);
    const operation = { shipment: shipment(preview.shipment), container: container(result.data.container) };
    this.recent.set(preview.shipment.spi, operation);
    return { status: 'assigned', operation };
  }

  async getContainerCatalog() {
    const latest = this.latest;
    return {
      models: latest?.tares.map(option => ({ id: option.tareModel, tare: tares[option.containerType], model: models[option.tareModel],
        emptyTareG: option.emptyTareG, limitG: option.maxGrossG })) ?? [],
      routes: latest ? [latest.route] : [], contents: latest ? [latest.group] : [],
    };
  }

  async listOperations() { return [...this.recent.values()].reverse(); }
  async listContainers() {
    const state = await this.read();
    return state.containers.map(item => container(item, state.departure?.status === 'transferred'));
  }

  private detail(item: S.ContainerView | S.ClosedContainerSnapshot, transferred = false): U.ContainerDetail {
    const records = item.itemSpis.flatMap(spi => {
      const known = this.shipments.get(spi);
      return known ? [shipment(known)] : [];
    });
    return { container: container(item, transferred), shipments: records, unresolvedShipmentSpis: item.itemSpis.filter(spi => !this.shipments.has(spi)),
      snapshot: 'closedAt' in item ? snapshot(item) : undefined };
  }

  async getContainer(spi: string) {
    const state = await this.read();
    const item = state.containers.find(entry => entry.spi === spi);
    if (item) return this.detail(item, state.departure?.status === 'transferred');
    const archive = await this.core.searchArchive({ containerSpi: spi });
    const historic = archive.entries.flatMap(entry => entry.containers).find(entry => entry.spi === spi);
    return historic && this.detail(historic, true);
  }

  async getTransferCandidates(spi: string, shipmentSpi: string) {
    const state = await this.read();
    const source = state.containers.find(item => item.spi === spi && item.status === 'open' && item.itemSpis.includes(shipmentSpi));
    const detail = this.shipments.get(shipmentSpi);
    if (!source || !detail || state.departure?.status !== 'active') return [];
    const first = await this.core.evaluate({ shipment: detail });
    const pairs = first.routing.kind === 'single' ? [first.routing.pair] : first.routing.kind === 'choose' ? first.routing.pairs : [];
    const pair = pairs.find(item => same(item, source));
    if (!pair) return [];
    const options = first.routing.kind === 'choose' ? (await this.core.evaluate({ shipment: detail, selectedPair: pair })).capacityOptions : first.capacityOptions;
    const allowed = new Map(options.flatMap(item => item.kind === 'existing' ? [[item.containerSpi, item.expectedRevision]] : []));
    return state.containers.filter(item => item.spi !== spi).map(item => ({
      ...container(item), compatible: allowed.get(item.spi) === item.revision,
      reason: allowed.get(item.spi) === item.revision ? undefined : 'Ёмкость недоступна по результату подбора',
    }));
  }

  async changeContainer(command: U.ContainerCommand): Promise<U.ContainerResult> {
    if (command.type === 'create' || command.type === 'update') return { status: 'invalid_fields' };
    const item = (await this.read()).containers.find(entry => entry.spi === command.spi);
    if (!item) return { status: 'stale_state' };
    const base = { commandId: command.commandId, containerSpi: command.spi, expectedRevision: command.revision };
    if (command.type === 'move') {
      const result = await this.run('move', {
        commandId: command.commandId, spi: command.shipmentSpi, sourceContainerSpi: command.spi,
        sourceExpectedRevision: command.revision, targetContainerSpi: command.target.spi, targetExpectedRevision: command.target.revision,
      }, call => this.core.move(call));
      return result.ok ? { status: 'ok', detail: this.detail(result.data.sourceContainer), target: this.detail(result.data.targetContainer) } : { status: errors[result.error.code] };
    }
    if (command.type === 'close') {
      const result = await this.run('close', { ...base, measuredGrossG: command.measuredGrossG ?? null,
        details: { tareModel: item.tareModel, containerType: item.containerType, contentsType: item.contentsType,
          tareNumber: command.tareNumber ?? item.tareNumber, sealNumber: command.sealNumber ?? item.sealNumber } }, call => this.core.closeContainer(call));
      return result.ok ? { status: 'ok', detail: this.detail(result.data.container) } : { status: errors[result.error.code] };
    }
    const result = command.type === 'reopen' ? await this.run('reopen', base, call => this.core.reopenContainer(call)) :
      await this.run('remove', { ...base, spi: command.shipmentSpi }, call => this.core.remove(call));
    return result.ok ? { status: 'ok', detail: this.detail(result.data.container) } : { status: errors[result.error.code] };
  }

  async getDocuments(extraSpi?: string) {
    const state = await this.read();
    const view = this.departure(state);
    const extra = extraSpi && !state.containers.some(item => item.spi === extraSpi) ? await this.core.searchArchive({ containerSpi: extraSpi }) : undefined;
    const additional = extra?.entries.flatMap(entry => documents(entry.documents, entry.printAttempts).filter(doc => doc.ownerId === extraSpi)) ?? [];
    return {
      departureId: view.id, transferred: view.status === 'transferred', containers: view.containers,
      manifestEligible: view.status === 'active' && view.totalPlaces > 0 && view.containers.every(item => item.status === 'closed'),
      readyForReconciliation: view.readyForReconciliation, reconciliationRevision: state.departure?.revision ?? 0,
      versions: [...documents(state.documents, state.printAttempts), ...additional],
    };
  }

  async ensureManifest(): Promise<DocumentResult<DocumentVersion>> {
    const { departure } = await this.read();
    if (!departure) return { status: 'not_ready' };
    const result = await this.run('ensureManifest', { commandId: crypto.randomUUID(), departureId: departure.id,
      expectedRevision: departure.revision }, call => this.core.ensureManifest(call), JSON.stringify(['ensureManifest', departure.id]));
    if (!result.ok) return { status: docErrors(result.error) };
    const [version] = documents([result.data.manifest], []);
    return version ? done(version) : { status: 'not_found' };
  }

  generatePdf(id: string): Promise<DocumentResult<DocumentVersion>> {
    const running = this.generated.get(id);
    if (running) return running;
    const request = this.generate(id).finally(() => { this.generated.delete(id); });
    this.generated.set(id, request);
    return request;
  }

  private async generate(id: string): Promise<DocumentResult<DocumentVersion>> {
    const state = await this.read();
    const before = state.documents.find(item => item.id === id);
    if (before && !before.current) return { status: 'superseded' };
    if (before?.generation === 'ready') {
      const [version] = documents([before], state.printAttempts);
      return version ? done(version) : { status: 'not_found' };
    }
    const result = await this.run('generatePdf', { commandId: crypto.randomUUID(), documentId: id }, call => this.core.generatePdf(call));
    if (!result.ok) {
      const after = (await this.read()).documents.find(item => item.id === id);
      return { status: after && !after.current ? 'superseded' : docErrors(result.error) };
    }
    if (result.data.document.generation === 'failed') return { status: 'generation_failed' };
    const [version] = documents([result.data.document], this.workspace?.printAttempts ?? []);
    return version ? done(version) : { status: 'not_found' };
  }

  async getPdf(id: string): Promise<DocumentResult<Uint8Array>> {
    const result = await this.core.getPdf(id);
    return result.ok ? done(result.data.bytes) : { status: docErrors(result.error) };
  }

  private async printState(documentId: string) {
    const state = await this.read();
    const current = state.documents.find(item => item.id === documentId);
    if (current) return { document: current, attempts: state.printAttempts };
    const entry = (await this.core.searchArchive({})).entries.find(item => item.documents.some(doc => doc.id === documentId));
    return { document: entry?.documents.find(item => item.id === documentId), attempts: entry?.printAttempts ?? [] };
  }

  async startPrint(id: string): Promise<DocumentResult<PrintAttempt>> {
    const state = await this.printState(id);
    if (!state.document) return { status: 'not_found' };
    if (!state.document.current) return { status: 'superseded' };
    const pending = state.attempts.find(item => item.documentId === id && item.outcome === 'pending');
    if (pending) return done(attempt(pending));
    const result = await this.run('startPrint', { commandId: crypto.randomUUID(), documentId: id }, call => this.core.startPrint(call));
    return result.ok ? done(attempt(result.data.attempt)) : { status: docErrors(result.error) };
  }

  async recordPrintResult(id: string, status: Exclude<PrintAttempt['status'], 'pending'>, reason?: string): Promise<DocumentResult<PrintAttempt>> {
    const result = await this.run('recordPrintResult', { commandId: crypto.randomUUID(), attemptId: id, outcome: status, failureReason: reason },
      call => this.core.recordPrintResult(call));
    return result.ok ? done(attempt(result.data.attempt)) : { status: result.error.code === 'validation_error' ? 'print_finalized' : docErrors(result.error) };
  }

  private departure(state: S.WorkspaceState): Departure {
    const dep = state.departure;
    const sent = dep?.status === 'transferred';
    const places = state.containers.map(item => container(item, sent));
    const counts = new Map<string, number>();
    for (const item of places) counts.set(item.tare, (counts.get(item.tare) ?? 0) + 1);
    const current = documents(state.documents, state.printAttempts).filter(item => item.actuality === 'current');
    const byDocument = (id: string) => current.find(doc => doc.id === id);
    const blockers = state.blockingReasons.flatMap((item): Departure['blockers'] => {
      if (item.code === 'empty_departure') return [{ kind: 'empty' }];
      if (item.code === 'open_containers') return item.containerSpis.map(ownerId => ({ kind: 'open', ownerId }));
      if (item.code === 'missing_manifest') return [{ kind: 'pdf', ownerId: dep?.id }];
      if (item.code === 'pdf_not_ready' || item.code === 'print_not_confirmed') return item.documentIds.map(versionId => ({
        kind: item.code === 'pdf_not_ready' ? 'pdf' : 'print', ownerId: byDocument(versionId)?.ownerId, versionId,
      }));
      return [];
    });
    return {
      id: dep?.id ?? '', date: dep?.date ?? '', office: dep?.office ?? '', status: dep?.status ?? 'active',
      containers: places, documents: current, places: [...counts].map(([tare, count]) => ({ tare, count })), totalPlaces: places.length,
      readyForReconciliation: !!dep && !sent && !blockers.length, reconciled: dep?.reconciled ?? false,
      readyForTransfer: dep?.readyToTransfer ?? false, blockers, transferredAt: dep?.transferredAt ?? undefined,
      token: JSON.stringify([dep?.id, dep?.revision, current.map(item => item.id).sort()]),
    };
  }

  async getDeparture() { return this.departure(await this.read()); }

  private async departureCommand(command: { commandId: string; token: string; countedPlaces?: number }, method: 'confirmReconciliation' | 'transfer'): Promise<DepartureResult> {
    const intent = JSON.stringify([method, command.token, command.countedPlaces]);
    const pending = this.uncertain.get(intent) as S.TransferCommand | undefined;
    let payload = pending;
    if (!payload) {
      const state = await this.read();
      const view = this.departure(state);
      if (view.token !== command.token || !state.departure) return { status: 'stale_state' };
      if (method === 'confirmReconciliation' && command.countedPlaces !== view.totalPlaces) return { status: 'count_mismatch' };
      payload = { commandId: command.commandId, departureId: state.departure.id, expectedRevision: state.departure.revision,
        documentVersionIds: view.documents.map(item => item.id).sort() };
    }
    const result = method === 'transfer' ? await this.run(method, payload, call => this.core.transfer(call), intent) :
      await this.run(method, payload, call => this.core.confirmReconciliation(call), intent);
    return result.ok ? { status: 'ok', departure: await this.getDeparture() } : { status: this.departureError(result.error) };
  }

  private departureError(error: S.PostalServiceError) {
    if (error.code === 'command_id_conflict' || error.code === 'stale_state') return error.code;
    if (error.code === 'departure_transferred') return 'already_transferred';
    return 'not_ready';
  }

  confirmReconciliation(command: { commandId: string; token: string; countedPlaces: number }) {
    return this.departureCommand(command, 'confirmReconciliation');
  }
  transfer(command: { commandId: string; token: string }) { return this.departureCommand(command, 'transfer'); }

  async createDeparture(command: { commandId: string; departureId: string }): Promise<DepartureResult> {
    const intent = JSON.stringify(['startDeparture', command.departureId]);
    if (!this.uncertain.has(intent) && (await this.read()).departure?.id !== command.departureId) return { status: 'stale_state' };
    const result = await this.run('startDeparture', { commandId: command.commandId }, call => this.core.startDeparture(call), intent);
    return result.ok ? { status: 'ok', departure: this.departure(result.data) } : { status: this.departureError(result.error) };
  }

  async getArchiveForContainer(spi: string) {
    return (await this.core.searchArchive({ containerSpi: spi })).entries.find(item => item.containers.some(place => place.spi === spi))?.departure.id;
  }

  async getArchiveDetail(id: string): Promise<ArchiveDetail | undefined> {
    const entry = (await this.core.searchArchive({})).entries.find(item => item.departure.id === id);
    if (!entry?.departure.transferredAt) return;
    const versions = documents(entry.documents, entry.printAttempts);
    return {
      snapshot: { id, office: entry.departure.office ?? '', transferredAt: entry.departure.transferredAt,
        containers: entry.containers.map(snapshot), versionIds: versions.filter(item => item.actuality === 'current').map(item => item.id),
        historyIds: versions.filter(item => item.actuality === 'superseded').map(item => item.id), token: String(entry.departure.revision) },
      documents: versions.filter(item => item.actuality === 'current'), history: versions.filter(item => item.actuality === 'superseded'),
    };
  }

  async searchArchive(query: ArchiveQuery): Promise<ArchiveResults> {
    // Shared queries match exact values; existing UI supports substring and departure ID.
    const { entries } = await this.core.searchArchive({ dateFrom: query.from, dateTo: query.to });
    const results: ArchiveResults = { departures: [], containers: [], documents: [] };
    const t = query.text?.trim().toLowerCase() ?? '';
    const field = query.field ?? 'all';
    const match = (...values: (string | null | undefined)[]) => values.some(value => value?.toLowerCase().includes(t));
    const allows = (...keys: string[]) => field === 'all' || keys.includes(field);
    for (const entry of entries) {
      const dep = entry.departure;
      if (!dep.transferredAt) continue;
      const versions = documents(entry.documents, entry.printAttempts);
      const general = !t || (allows('departure') && match(dep.id, dep.date, dep.date?.split('-').reverse().join('.'), dep.transferredAt.slice(0, 10)));
      const matchingDoc = versions.filter(doc => t && allows('document') && match(doc.number));
      const places = entry.containers.filter(item => (!query.direction || [item.containerDirection, item.manifestDirection].some(value => value.includes(query.direction!))) &&
        (general || allows('container') && match(item.spi) || allows('shipment') && match(...item.itemSpis) ||
          allows('tare') && match(item.tareNumber) || allows('seal') && match(item.sealNumber) ||
          allows('direction') && match(item.containerDirection, item.manifestDirection) ||
          matchingDoc.some(doc => doc.ownerId === item.spi || doc.kind === 'manifest')));
      const docs = versions.filter(doc => places.some(place => place.spi === doc.ownerId || doc.kind === 'manifest'));
      if (!places.length) continue;
      const manifest = versions.find(doc => doc.kind === 'manifest' && doc.actuality === 'current');
      results.departures.push({ id: dep.id, office: dep.office ?? '', totalPlaces: entry.containers.length,
        transferredAt: dep.transferredAt, manifest: manifest && { number: manifest.number, version: manifest.version } });
      results.containers.push(...places.map(item => ({ departureId: dep.id, transferredAt: dep.transferredAt!, snapshot: snapshot(item) })));
      results.documents.push(...docs.map(version => ({ departureId: dep.id, transferredAt: dep.transferredAt!, version })));
    }
    return results;
  }
}
