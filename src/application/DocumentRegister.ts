import type { DocumentOperations, DocumentResult, DocumentSet, DocumentVersion, PdfSource, PrintAttempt } from '../contracts/Documents';
import type { Container, ContainerSnapshot } from '../contracts/PostalService';

interface RecordVersion { version: DocumentVersion; source: PdfSource; bytes?: Uint8Array }
type Renderer = (source: PdfSource, version: number) => Promise<Uint8Array>;
const clone = <T>(value: T): T => structuredClone(value);

export class DocumentRegister implements DocumentOperations {
  private versions = new Map<string, RecordVersion>();
  private active = new Map<string, RecordVersion>();
  private running = new Map<string, Promise<DocumentResult<DocumentVersion>>>();
  private attempts = new Map<string, PrintAttempt>();
  private reconciliationRevision = 0;

  constructor(
    private readonly departure: () => { id: string; number: string; date: string; transferred: boolean; containers: Container[] },
    private readonly snapshot: (id: string) => ContainerSnapshot | undefined,
    private readonly render: Renderer = async (source, version) => {
      const { renderPostalPdf } = await import('../documents/generatePdf');
      return renderPostalPdf(source, version);
    },
  ) {}

  closed(snapshot: ContainerSnapshot) {
    this.register(snapshot.container.spi, snapshot.container.spi, { kind: 'label', snapshot });
  }

  reopened(container: Container, inDeparture: boolean) {
    this.supersede(container.spi);
    if (inDeparture) this.departureChanged();
  }

  departureChanged() {
    this.supersede(this.departure().id);
    this.reconciliationRevision += 1;
  }

  private supersede(owner: string) {
    const record = this.active.get(owner);
    if (!record) return;
    record.version.actuality = 'superseded';
    if (record.version.generation === 'generating') record.version.generation = 'pending';
    this.active.delete(owner);
  }

  private register(ownerId: string, number: string, source: PdfSource) {
    const current = this.active.get(ownerId);
    if (current?.source.snapshot.id === source.snapshot.id) return current;
    this.supersede(ownerId);
    const version = [...this.versions.values()].filter(item => item.version.ownerId === ownerId).length + 1;
    const id = ownerId + ':' + version;
    const record: RecordVersion = { source: clone(source), version: {
      id, ownerId, sourceId: source.snapshot.id, kind: source.kind, number, version,
      date: new Date().toISOString(), actuality: 'current', generation: 'pending', attempts: [],
    } };
    this.active.set(ownerId, record);
    this.versions.set(id, record);
    return record;
  }

  private eligible(containers: Container[]) {
    return containers.length > 0 && containers.every(container => container.status === 'closed' && !!container.snapshotId);
  }

  async getDocuments(containerSpi?: string): Promise<DocumentSet> { return this.currentSet(containerSpi); }

  versionsByIds(ids: readonly string[]) {
    return ids.flatMap(id => {
      const record = this.versions.get(id);
      return record ? [clone(record.version)] : [];
    });
  }

  currentSet(containerSpi?: string): DocumentSet {
    const { id: departureId, containers, transferred } = this.departure();
    const owners = new Set(containers.map(item => item.spi));
    owners.add(departureId);
    if (containerSpi) owners.add(containerSpi);
    const manifestEligible = this.eligible(containers);
    const expected = [...containers.map(item => item.spi), departureId];
    return clone({
      departureId, transferred, containers, manifestEligible, reconciliationRevision: this.reconciliationRevision,
      readyForReconciliation: manifestEligible && expected.every(owner => {
        const record = this.active.get(owner);
        return record?.version.generation === 'generated' && record.version.attempts.some(attempt => attempt.status === 'confirmed');
      }),
      versions: [...this.versions.values()].map(item => item.version).filter(version => owners.has(version.ownerId)),
    });
  }

  async ensureManifest(): Promise<DocumentResult<DocumentVersion>> {
    const { id: departureId, number: manifestNumber, containers, date } = this.departure();
    if (!this.eligible(containers)) return { status: 'not_ready' };
    const places = containers.map(item => this.snapshot(item.snapshotId!));
    if (!places.every(place => place !== undefined)) return { status: 'not_ready' };
    const id = places.map(place => place.id).join('|');
    const record = this.register(departureId, manifestNumber, { kind: 'manifest', snapshot: {
      id, departureId, number: manifestNumber, date, office: '114000', places,
    } });
    return { status: 'ok', value: clone(record.version) };
  }

  generatePdf(versionId: string): Promise<DocumentResult<DocumentVersion>> {
    const record = this.versions.get(versionId);
    if (!record) return Promise.resolve({ status: 'not_found' });
    if (record.version.actuality !== 'current') return Promise.resolve({ status: 'superseded' });
    if (record.bytes) return Promise.resolve({ status: 'ok', value: clone(record.version) });
    const existing = this.running.get(versionId);
    if (existing) return existing;
    record.version.generation = 'generating';
    const pending = Promise.resolve().then(() => this.render(clone(record.source), record.version.version)).then<DocumentResult<DocumentVersion>, DocumentResult<DocumentVersion>>(bytes => {
      if (record.version.actuality !== 'current') return { status: 'superseded' };
      record.bytes = bytes.slice();
      record.version.generation = 'generated';
      return { status: 'ok', value: clone(record.version) };
    }, () => {
      if (record.version.actuality !== 'current') return { status: 'superseded' };
      record.version.generation = 'generation_failed';
      return { status: 'generation_failed' };
    }).finally(() => this.running.delete(versionId));
    this.running.set(versionId, pending);
    return pending;
  }

  async getPdf(versionId: string): Promise<DocumentResult<Uint8Array>> {
    const record = this.versions.get(versionId);
    if (!record) return { status: 'not_found' };
    return record.bytes ? { status: 'ok', value: record.bytes.slice() } : { status: 'not_ready' };
  }

  async startPrint(versionId: string): Promise<DocumentResult<PrintAttempt>> {
    const record = this.versions.get(versionId);
    if (!record) return { status: 'not_found' };
    if (record.version.actuality !== 'current') return { status: 'superseded' };
    if (!record.bytes) return { status: 'not_ready' };
    const previous = record.version.attempts.find(attempt => attempt.status === 'pending');
    if (previous) return { status: 'ok', value: clone(previous) };
    const attempt: PrintAttempt = {
      id: versionId + '/print/' + (record.version.attempts.length + 1), status: 'pending', startedAt: new Date().toISOString(),
    };
    this.attempts.set(attempt.id, attempt);
    record.version.attempts.push(attempt);
    return { status: 'ok', value: clone(attempt) };
  }

  async recordPrintResult(attemptId: string, status: Exclude<PrintAttempt['status'], 'pending'>, reason?: string): Promise<DocumentResult<PrintAttempt>> {
    const attempt = this.attempts.get(attemptId);
    if (!attempt) return { status: 'not_found' };
    if (attempt.status === status) return { status: 'ok', value: clone(attempt) };
    if (attempt.status !== 'pending') return { status: 'print_finalized' };
    Object.assign(attempt, { status, reason, finishedAt: new Date().toISOString() });
    return { status: 'ok', value: clone(attempt) };
  }
}
