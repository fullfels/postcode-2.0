import type { ArchiveDetail, ArchiveQuery, ArchiveResults, Departure, DepartureResult, TransferSnapshot } from '../contracts/Dispatch';
import type { Container, ContainerSnapshot } from '../contracts/PostalService';
import type { DocumentRegister } from './DocumentRegister';

const clone = <T>(value: T): T => structuredClone(value);
const office = '114000';
const date = '30.11.2026';
const confirmed = (version: Departure['documents'][number]) => version.attempts.some(attempt => attempt.status === 'confirmed');
const moscow = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit' });
const localDate = (iso: string) => {
  const parts = new Map(moscow.formatToParts(new Date(iso)).map(part => [part.type, part.value]));
  return [parts.get('year'), parts.get('month'), parts.get('day')].join('-');
};
const searchText = (value: string) => value.trim().toLocaleLowerCase('ru-RU').replace(/ё/g, 'е');

export class DispatchRegister {
  private reconciledToken?: string;
  private number = 1;
  private currentTransfer?: TransferSnapshot;
  private archive = new Map<string, TransferSnapshot>();
  private receipts = new Map<string, { request: string; result: DepartureResult }>();

  constructor(
    private readonly documents: DocumentRegister,
    private readonly lookupSnapshot: (id: string) => ContainerSnapshot | undefined,
    private readonly markTransferred: (containers: readonly ContainerSnapshot[]) => void,
    private readonly resetContainers: () => void,
  ) {}

  metadata() {
    return {
      id: 'ВЫВ-' + String(this.number).padStart(4, '0'),
      number: '261130114000' + String(100 + this.number).padStart(4, '0'),
      date, transferred: !!this.currentTransfer,
    };
  }

  seedArchive(snapshot: ContainerSnapshot) {
    const id = 'ВЫВ-0000';
    this.archive.set(id, { id, office, transferredAt: '2026-11-29T12:00:00.000Z',
      containers: [clone(snapshot)], versionIds: [], historyIds: [], token: 'demo' });
  }

  view(): Departure {
    const register = this.documents.currentSet();
    const { containers } = register;
    const docs = register.versions.filter(version => version.actuality === 'current');
    const blockers: Departure['blockers'] = [];
    if (!this.currentTransfer) {
      if (!containers.length) blockers.push({ kind: 'empty' });
      for (const container of containers) if (container.status !== 'closed') blockers.push({ kind: 'open', ownerId: container.spi });
      if (!blockers.length) {
        for (const ownerId of [...containers.map(item => item.spi), register.departureId]) {
          const version = docs.find(item => item.ownerId === ownerId);
          if (!version || version.generation !== 'generated') blockers.push({ kind: 'pdf', ownerId, versionId: version?.id });
          else if (!confirmed(version)) blockers.push({ kind: 'print', ownerId, versionId: version.id });
        }
      }
    }
    const places = new Map<string, number>();
    for (const item of containers) places.set(item.tare, (places.get(item.tare) ?? 0) + 1);
    const token = JSON.stringify([register.departureId, register.reconciliationRevision,
      containers.map(container => [container.spi, container.revision]), docs.map(version => version.id)]);
    const eligible = !this.currentTransfer && register.readyForReconciliation;
    const reconciled = !!this.currentTransfer || (eligible && this.reconciledToken === token);
    return {
      id: register.departureId, date, office, status: this.currentTransfer ? 'transferred' : 'active',
      containers, documents: docs, totalPlaces: containers.length, places: [...places].map(([tare, count]) => ({ tare, count })),
      readyForReconciliation: eligible, reconciled, readyForTransfer: eligible && reconciled, token, blockers,
      transferredAt: this.currentTransfer?.transferredAt,
    };
  }

  private once(commandId: string, request: unknown, execute: () => DepartureResult): DepartureResult {
    const signature = JSON.stringify(request);
    const previous = this.receipts.get(commandId);
    if (previous) return previous.request === signature ? clone(previous.result) : { status: 'command_id_conflict' };
    const result = execute();
    this.receipts.set(commandId, { request: signature, result: clone(result) });
    return result;
  }

  reconcile(command: { commandId: string; token: string; countedPlaces: number }): DepartureResult {
    return this.once(command.commandId, ['reconcile', command.token, command.countedPlaces], () => {
      const view = this.view();
      if (view.status === 'transferred') return { status: 'already_transferred' };
      if (view.token !== command.token) return { status: 'stale_state' };
      if (!view.readyForReconciliation) return { status: 'not_ready' };
      if (command.countedPlaces !== view.totalPlaces) return { status: 'count_mismatch' };
      this.reconciledToken = command.token;
      return { status: 'ok', departure: this.view() };
    });
  }

  transfer(command: { commandId: string; token: string }): DepartureResult {
    return this.once(command.commandId, ['transfer', command.token], () => {
      const view = this.view();
      if (view.status === 'transferred') return { status: 'already_transferred' };
      if (view.token !== command.token) return { status: 'stale_state' };
      if (!view.readyForTransfer) return { status: 'not_ready' };
      const containers = view.containers.map(item => item.snapshotId && this.lookupSnapshot(item.snapshotId));
      if (!containers.every((item): item is ContainerSnapshot => !!item)) return { status: 'not_ready' };
      const frozen = clone({
        id: view.id, office, transferredAt: new Date().toISOString(), containers,
        versionIds: view.documents.map(version => version.id),
        historyIds: this.documents.currentSet().versions.filter(version => version.actuality === 'superseded').map(version => version.id),
        token: view.token,
      });
      this.markTransferred(containers);
      this.currentTransfer = frozen;
      this.archive.set(frozen.id, frozen);
      return { status: 'ok', departure: this.view() };
    });
  }

  create(command: { commandId: string; departureId: string }): DepartureResult {
    return this.once(command.commandId, ['create', command.departureId], () => {
      if (this.metadata().id !== command.departureId) return { status: 'stale_state' };
      if (!this.currentTransfer || this.number >= 9899) return { status: 'not_ready' };
      this.number += 1;
      this.currentTransfer = undefined;
      this.reconciledToken = undefined;
      this.resetContainers();
      this.documents.departureChanged();
      return { status: 'ok', departure: this.view() };
    });
  }

  archiveId(spi: string) {
    return [...this.archive.values()].find(item => item.containers.some(place => place.container.spi === spi))?.id;
  }

  detail(id: string): ArchiveDetail | undefined {
    const snapshot = this.archive.get(id);
    if (!snapshot) return;
    return { snapshot: clone(snapshot), documents: this.documents.versionsByIds(snapshot.versionIds), history: this.documents.versionsByIds(snapshot.historyIds) };
  }

  search(query: ArchiveQuery): ArchiveResults {
    const results: ArchiveResults = { departures: [], containers: [], documents: [] };
    const value = searchText(query.text ?? '');
    const matches = (...fields: string[]) => !value || fields.some(field => searchText(field).includes(value));
    for (const snapshot of [...this.archive.values()].reverse()) {
      const { id, transferredAt } = snapshot;
      const day = localDate(transferredAt);
      if ((query.from && day < query.from) || (query.to && day > query.to)) continue;
      const detail = this.detail(id)!;
      const allDocs = [...detail.documents, ...detail.history];
      const field = query.field ?? 'all';
      const allows = (...fields: typeof field[]) => field === 'all' || fields.includes(field);
      const matchesDocument = (number: string) => allows('document') && matches(number);
      const general = !value || (allows('departure') && matches(id, day, day.split('-').reverse().join('.')));
      const direction = query.direction?.trim();
      const directionPlaces = snapshot.containers.filter(({ container }) =>
        !direction || [container.route.containerDirection, container.route.manifestDirection].some(item => item.includes(direction)));
      const pickedContainers = directionPlaces.filter(({ container, shipments }) => general ||
        (allows('container') && matches(container.spi)) ||
        (allows('direction') && matches(container.route.containerDirection, container.route.manifestDirection)) ||
        (allows('tare') && matches(container.tareNumber ?? '')) ||
        (allows('seal') && matches(container.sealNumber ?? '')) ||
        (allows('shipment') && matches(...shipments.map(shipment => shipment.spi))) ||
        allDocs.some(doc => (doc.ownerId === container.spi || doc.kind === 'manifest') && matchesDocument(doc.number)));
      const pickedDocuments = allDocs.filter(doc => {
        const associated = directionPlaces.some(place => place.container.spi === doc.ownerId || doc.kind === 'manifest');
        return associated && (general || matchesDocument(doc.number) ||
          pickedContainers.some(place => place.container.spi === doc.ownerId || doc.kind === 'manifest'));
      });
      if (pickedContainers.length || pickedDocuments.length) {
        const manifest = detail.documents.find(doc => doc.kind === 'manifest');
        results.departures.push({
          id, transferredAt, totalPlaces: snapshot.containers.length, office: snapshot.office,
          manifest: manifest && { number: manifest.number, version: manifest.version },
        });
      }
      results.containers.push(...pickedContainers.map(item => ({ departureId: id, transferredAt, snapshot: clone(item) })));
      results.documents.push(...pickedDocuments.map(version => ({ departureId: id, transferredAt, version })));
    }
    return results;
  }
}
