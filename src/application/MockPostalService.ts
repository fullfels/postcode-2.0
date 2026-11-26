import { manualCatalog, validManual, type ManualRegistration } from '../contracts/ManualRegistration';
import { DispatchRegister } from './DispatchRegister';
import type { DispatchOperations } from '../contracts/Dispatch';
import { DocumentRegister } from './DocumentRegister';
import type { DocumentOperations, PdfSource } from '../contracts/Documents';
import type { Assignment, AssignmentResult, Container, ContainerCommand, ContainerDetail, ContainerDraft, ContainerResult, ContainerSnapshot, TareModel, ContainerError, Evaluation, Lookup, Operation, PostalViewService, Route, Shipment } from '../contracts/PostalService';

const route = (containerDirection: string, manifestDirection = '108970'): Route => ({ containerDirection, manifestDirection });
const mainRoute = route('101761');
const routesForCourier = [route('130211', '130211'), route('108979', '108979')];
const sameRoute = (a: Route, b: Route) => a.containerDirection === b.containerDirection && a.manifestDirection === b.manifestDirection;
const normalize = (raw: string) => raw.trim().toUpperCase();
const valid = (spi: string) => /^(?:IN\d{12}|\d{14}|[A-Z]{2}\d{9}[A-Z]{2})$/.test(spi);
const letter: Shipment = {
  spi: 'IN261116000001', source: 'test_registry', origin: 'return', kind: 'Письмо', group: 'ПК',
  category: 'С объявленной ценностью', weightG: 19, postalIndex: '101760', admission: 'allowed',
};

const models: TareModel[] = [
  { id: 'box', tare: 'Коробка', model: 'Стандартная', emptyTareG: 50, limitG: 10000 },
  { id: 'crate', tare: 'Ящик', model: 'Стандартная', emptyTareG: 1900, limitG: 10000 },
  { id: 'bag', tare: 'Мешок', model: 'Стандартная', emptyTareG: 110, limitG: 10000 },
  { id: 'kps5', tare: 'Контейнер', model: 'КПС-5', emptyTareG: 150000, limitG: 500000 },
];
const catalogRoutes = [mainRoute, route('140984'), route('108980'), ...routesForCourier];
const contents = ['ПК', 'ПО'];
const copy = <T>(value: T): T => structuredClone(value);
const compatibility = (container: Container, shipment: Shipment, pair: Route): ContainerError | undefined => {
  if (container.status === 'transferred') return 'departure_transferred';
  if (container.status === 'closed') return 'closed';
  if (!sameRoute(container.route, pair) || container.contents !== shipment.group) return 'incompatible';
  if (container.grossG + shipment.weightG > container.limitG) return 'capacity_exceeded';
};
const reasons: Partial<Record<ContainerError, string>> = {
  departure_transferred: 'Ёмкость передана', closed: 'Ёмкость закрыта',
  incompatible: 'Пара направлений или вид вложения не совпадает',
  capacity_exceeded: 'Превышен предел брутто',
};

export class MockPostalService implements PostalViewService {
  private records = new Map<string, Shipment>([
    [letter.spi, letter],
    ['IN261116000004', { ...letter, spi: 'IN261116000004', origin: 'forwarding', kind: 'Бандероль', weightG: 135, postalIndex: '420000' }],
    ['IN261116000219', { ...letter, spi: 'IN261116000219', origin: 'accepted', kind: 'Курьер онлайн', weightG: 3962, postalIndex: '420000', storageExpired: true }],
    ['IN261116000220', { ...letter, spi: 'IN261116000220', origin: 'accepted', storageExpired: false }],
    ['IN261116000221', { ...letter, spi: 'IN261116000221', postalIndex: '999999' }],
    ['IN261116000225', { ...letter, spi: 'IN261116000225', weightG: 100 }],
  ]);

  private containers: Container[];
  private departureSpis = new Set<string>();
  private documents: DocumentRegister;
  private dispatch: DispatchRegister;
  private sequence = 0;
  private memberships = new Map<string, { shipment: Shipment; containerSpi: string }>();
  private operations: Operation[] = [];
  private snapshots = new Map<string, ContainerSnapshot>();
  private previews = new Map<string, { shipment: Shipment; route: Route }>();
  private receipts = new Map<string, { signature: string; result: AssignmentResult | ContainerResult }>();
  private previewSequence = 0;

  constructor(seed = true, render?: (source: PdfSource, version: number) => Promise<Uint8Array>) {
    this.documents = new DocumentRegister(
      () => ({ ...this.dispatch.metadata(), containers: this.containers.filter(item => this.departureSpis.has(item.spi)) }),
      id => this.snapshots.get(id),
      render,
    );
    this.dispatch = new DispatchRegister(this.documents, id => this.snapshots.get(id), places => {
      for (const place of places) {
        const container = this.find(place.container.spi)!;
        container.status = 'transferred';
        container.revision += 1;
      }
    }, () => this.departureSpis.clear());
    this.containers = seed ? [mainRoute, mainRoute, mainRoute, ...catalogRoutes.slice(1), mainRoute, mainRoute].map((pair, index) => {
      const tareModelId = index === 3 ? 'bag' : index === 4 ? 'crate' : 'box';
      const container = this.makeContainer({ route: pair, contents: 'ПК', tareModelId })!;
      this.sequence += 1;
      if (index === 0 || index === 3) this.departureSpis.add(container.spi);
      const mass = index === 0 ? 3150 : index === 2 ? 9900 : index >= 7 ? 200 : 0;
      if (mass) {
        const shipment = { ...letter, spi: 'IN26111690' + String(index).padStart(4, '0'), weightG: mass };
        this.records.set(shipment.spi, shipment);
        this.memberships.set(shipment.spi, { shipment, containerSpi: container.spi });
        container.grossG += mass;
      }
      if (index >= 7) {
        container.status = index === 8 ? 'transferred' : 'closed';
        this.snapshot(container);
        if (container.status === 'transferred') this.dispatch.seedArchive(this.snapshots.get(container.snapshotId!)!);
      }
      return container;
    }) : [];
  }

  async getManualCatalog() {
    const options = <T extends string>(values: Record<T, string>) =>
      (Object.entries(values) as [T, string][]).map(([code, label]) => ({ code, label }));
    return {
      origin: options(manualCatalog.origin), kind: options(manualCatalog.kind),
      category: options(manualCatalog.category), countryCode: options(manualCatalog.countryCode),
      basisCode: options(manualCatalog.basisCode),
    };
  }

  async lookup(raw: string): Promise<Lookup> {
    const spi = normalize(raw);
    if (!valid(spi)) return { status: 'invalid_format', spi };
    if (spi === 'IN261116000222') return { status: 'source_conflict', spi };
    if (spi === 'IN261116000223') return { status: 'source_unavailable', spi };
    const placed = this.memberships.get(spi);
    if (placed) return { status: 'already_assigned', containerSpi: placed.containerSpi };
    const record = this.records.get(spi);
    return record ? { status: 'found', shipment: { ...record } } : { status: 'not_found', spi };
  }

  async evaluate(shipment: Shipment, requested?: Route): Promise<Evaluation> {
    if (shipment.admission === 'blocked' || (shipment.origin === 'accepted' && !shipment.storageExpired)) {
      return { status: 'blocked', routes: [], candidates: [] };
    }
    const { postalIndex } = shipment;
    const routes = shipment.spi === 'IN261116000219' && postalIndex === '420000' ? routesForCourier :
      postalIndex === '101760' ? [mainRoute] :
      postalIndex === '140000' ? [route('108980')] :
      postalIndex === '420000' && shipment.origin === 'forwarding' ? [route('140984')] : [];
    if (!routes.length) return { status: 'no_route', routes, candidates: [] };
    const selected = requested ? routes.find(pair => sameRoute(pair, requested)) : routes.length === 1 ? routes[0] : undefined;
    if (!selected) return { status: 'allowed', routes, candidates: [] };
    const previewId = String(++this.previewSequence);
    this.previews.set(previewId, { shipment: { ...shipment }, route: selected });
    return { status: 'allowed', routes, route: selected, previewId, candidates: this.getCandidates(shipment, selected) };
  }

  private getCandidates(shipment: Shipment, selected: Route): Evaluation['candidates'] {
    return this.containers.map(container => {
      const failure = compatibility(container, shipment, selected);
      return { ...copy(container), compatible: !failure, reason: failure && reasons[failure] };
    });
  }

  async saveManual(input: ManualRegistration): Promise<Lookup> {
    const result = await this.lookup(input.spi);
    if (result.status !== 'not_found') return result;
    if (!validManual(input)) throw new Error('Проверьте реквизиты и подтверждение допуска.');
    if (this.records.has(result.spi)) return this.lookup(result.spi);
    const record: Shipment = { ...letter, spi: result.spi, source: 'manual', weightG: input.weightG, postalIndex: input.postalIndex,
      origin: input.origin === 'redirect' ? 'forwarding' : 'return', kind: manualCatalog.kind[input.kind as keyof typeof manualCatalog.kind], category: manualCatalog.category[input.category as keyof typeof manualCatalog.category] };
    this.records.set(record.spi, record);
    return { status: 'found', shipment: { ...record } };
  }

  private once<T extends AssignmentResult | ContainerResult>(
    command: Assignment | ContainerCommand, apply: () => T,
  ): T | { status: 'command_id_conflict' } {
    const { commandId, ...payload } = command;
    const signature = JSON.stringify(payload);
    const previous = this.receipts.get(commandId);
    if (previous) return previous.signature === signature ? copy(previous.result) as T : { status: 'command_id_conflict' };
    const result = apply();
    this.receipts.set(commandId, { signature, result: copy(result) });
    return copy(result);
  }

  async assign(command: Assignment): Promise<AssignmentResult> {
    return this.once(command, () => this.applyAssignment(command));
  }

  private applyAssignment(command: Assignment): AssignmentResult {
    const preview = this.previews.get(command.previewId);
    if (!preview) return { status: 'stale_state' };
    if (this.memberships.has(preview.shipment.spi)) return { status: 'already_assigned' };
    if (command.create && this.dispatch.metadata().transferred) return { status: 'departure_transferred' };
    const container = command.create ? this.makeContainer(command.create) : this.find(command.containerSpi);
    if (!container) return { status: command.create ? 'invalid_fields' : 'stale_state' };
    if (!command.create && container.revision !== command.revision) return { status: 'stale_state' };
    const failure = compatibility(container, preview.shipment, preview.route);
    if (failure) return { status: failure };
    if (command.create) this.insert(container);
    this.add(container, preview.shipment);
    const operation = { shipment: copy(preview.shipment), container: copy(container) };
    this.operations.unshift(operation);
    return { status: 'assigned', operation };
  }

  private makeContainer(draft: ContainerDraft): Container | undefined {
    const model = models.find(item => item.id === draft.tareModelId);
    if (!model || !contents.includes(draft.contents) || !catalogRoutes.some(pair => sameRoute(pair, draft.route))) return;
    if (this.sequence >= 9999) return;
    return {
      spi: '261130114000' + String(this.sequence + 1).padStart(4, '0'),
      route: copy(draft.route), contents: draft.contents, tare: model.tare, model: model.model,
      emptyTareG: model.emptyTareG, grossG: model.emptyTareG, limitG: model.limitG, revision: 1, status: 'open',
      tareNumber: draft.tareNumber?.trim(), sealNumber: draft.sealNumber?.trim(),
    };
  }

  private insert(container: Container) {
    this.sequence += 1;
    this.containers.push(container);
    this.departureSpis.add(container.spi);
    this.documents.departureChanged();
  }

  private add(container: Container, shipment: Shipment) {
    container.grossG += shipment.weightG;
    container.revision += 1;
    this.memberships.set(shipment.spi, { shipment: copy(shipment), containerSpi: container.spi });
  }

  private find(spi: string) {
    return this.containers.find(item => item.spi === spi);
  }

  private shipments(spi: string) {
    return [...this.memberships.values()].filter(item => item.containerSpi === spi).map(item => item.shipment);
  }

  private detail(container: Container): ContainerDetail {
    return copy({
      container, shipments: this.shipments(container.spi),
      snapshot: container.snapshotId ? this.snapshots.get(container.snapshotId) : undefined,
    });
  }

  private snapshot(container: Container) {
    const id = container.spi + '/' + container.revision;
    container.snapshotId = id;
    const shipments = this.shipments(container.spi);
    const snapshot = copy({
      id, container, shipments, shipmentCount: shipments.length, grossG: container.measuredGrossG ?? container.grossG,
      catalogVersion: 'mock-v5', office: '114000', closedAt: new Date().toISOString(),
    });
    this.snapshots.set(id, snapshot);
    if (container.status === 'closed') this.documents.closed(snapshot);
  }

  async getContainerCatalog() { return copy({ models, contents, routes: catalogRoutes }); }
  async listContainers() { return copy(this.containers); }
  async getContainer(spi: string) {
    const container = this.find(spi);
    return container && this.detail(container);
  }
  async getTransferCandidates(spi: string, shipmentSpi: string) {
    const source = this.find(spi);
    const member = this.memberships.get(shipmentSpi);
    if (!source || source.status !== 'open' || member?.containerSpi !== spi) return [];
    return this.getCandidates(member.shipment, source.route).filter(item => item.spi !== spi);
  }

  async changeContainer(command: ContainerCommand): Promise<ContainerResult> {
    return this.once(command, () => this.applyContainerCommand(command));
  }

  private applyContainerCommand(command: ContainerCommand): ContainerResult {
    if (command.type === 'create') {
      if (this.dispatch.metadata().transferred) return { status: 'departure_transferred' };
      const created = this.makeContainer(command.draft);
      if (!created) return { status: 'invalid_fields' };
      this.insert(created);
      return { status: 'ok', detail: this.detail(created) };
    }

    const container = this.find(command.spi);
    if (!container || container.revision !== command.revision) return { status: 'stale_state' };
    if (container.status === 'transferred') return { status: 'departure_transferred' };
    if (command.type === 'reopen') {
      if (container.status !== 'closed') return { status: 'stale_state' };
      this.documents.reopened(container, this.departureSpis.has(container.spi));
      container.status = 'open';
      delete container.measuredGrossG;
      delete container.snapshotId;
      container.revision += 1;
      return { status: 'ok', detail: this.detail(container), affected: {
        labelContainerSpi: container.spi, manifestDirection: container.route.manifestDirection,
        reconciliationResetRequired: true,
      } };
    }
    if (container.status !== 'open') return { status: 'closed' };

    if (command.type === 'update') {
      container.tareNumber = command.tareNumber?.trim();
      container.sealNumber = command.sealNumber?.trim();
      container.revision += 1;
      return { status: 'ok', detail: this.detail(container) };
    }
    if (command.type === 'close') {
      if (!this.shipments(container.spi).length) return { status: 'empty_container' };
      const gross = command.measuredGrossG ?? container.grossG;
      if (!Number.isInteger(gross) || gross < container.grossG || gross > container.limitG) return { status: 'measurement_out_of_range' };
      container.status = 'closed';
      container.measuredGrossG = command.measuredGrossG;
      container.revision += 1;
      this.snapshot(container);
      return { status: 'ok', detail: this.detail(container) };
    }

    const member = this.memberships.get(command.shipmentSpi);
    if (!member || member.containerSpi !== container.spi) return { status: 'stale_state' };
    const target = command.type === 'move' ? this.find(command.target.spi) : undefined;
    if (command.type === 'move') {
      if (!target || target.revision !== command.target.revision) return { status: 'stale_state' };
      if (target.spi === container.spi) return { status: 'incompatible' };
      const failure = compatibility(target, member.shipment, container.route);
      if (failure) return { status: failure };
    }
    container.grossG -= member.shipment.weightG;
    container.revision += 1;
    if (target) this.add(target, member.shipment);
    else this.memberships.delete(member.shipment.spi);
    return { status: 'ok', detail: this.detail(container), target: target && this.detail(target) };
  }

  getDocuments(...args: Parameters<DocumentOperations['getDocuments']>) { return this.documents.getDocuments(...args); }
  ensureManifest() { return this.documents.ensureManifest(); }
  generatePdf(id: string) { return this.documents.generatePdf(id); }
  getPdf(id: string) { return this.documents.getPdf(id); }
  startPrint(id: string) { return this.documents.startPrint(id); }
  recordPrintResult(...args: Parameters<DocumentOperations['recordPrintResult']>) { return this.documents.recordPrintResult(...args); }

  async getDeparture() { return this.dispatch.view(); }
  async confirmReconciliation(command: Parameters<DispatchOperations['confirmReconciliation']>[0]) { return this.dispatch.reconcile(command); }
  async transfer(command: Parameters<DispatchOperations['transfer']>[0]) { return this.dispatch.transfer(command); }
  async createDeparture(command: Parameters<DispatchOperations['createDeparture']>[0]) { return this.dispatch.create(command); }
  async searchArchive(query: Parameters<DispatchOperations['searchArchive']>[0]) { return this.dispatch.search(query); }
  async getArchiveDetail(id: string) { return this.dispatch.detail(id); }
  async getArchiveForContainer(spi: string) { return this.dispatch.archiveId(spi); }

  async listOperations(): Promise<Operation[]> { return copy(this.operations); }
}
