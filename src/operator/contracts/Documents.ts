import type { Container, ContainerSnapshot } from './PostalService';

export interface ManifestSnapshot {
  id: string;
  departureId: string;
  number: string;
  date: string;
  office: string;
  places: readonly ContainerSnapshot[];
}

export type PdfSource =
  | { kind: 'label'; snapshot: ContainerSnapshot }
  | { kind: 'manifest'; snapshot: ManifestSnapshot };

export interface PrintAttempt {
  id: string;
  status: 'pending' | 'confirmed' | 'cancelled' | 'failed';
  startedAt: string;
  finishedAt?: string | undefined;
  reason?: string | undefined;
}

export interface DocumentVersion {
  id: string;
  ownerId: string;
  sourceId: string;
  kind: PdfSource['kind'];
  number: string;
  version: number;
  date: string;
  actuality: 'current' | 'superseded';
  generation: 'pending' | 'generating' | 'generated' | 'generation_failed';
  attempts: PrintAttempt[];
}

export interface DocumentSet {
  departureId: string;
  transferred: boolean;
  containers: Container[];
  manifestEligible: boolean;
  readyForReconciliation: boolean;
  reconciliationRevision: number;
  versions: DocumentVersion[];
  extraVersions?: DocumentVersion[] | undefined;
}

export type DocumentError = 'not_found' | 'not_ready' | 'superseded' | 'generation_failed' | 'print_finalized' | 'stale_state';
export type DocumentResult<T> = { status: 'ok'; value: T } | { status: DocumentError };

export interface DocumentOperations {
  getDocuments(containerSpi?: string): Promise<DocumentSet>;
  ensureManifest(): Promise<DocumentResult<DocumentVersion>>;
  generatePdf(versionId: string): Promise<DocumentResult<DocumentVersion>>;
  getPdf(versionId: string): Promise<DocumentResult<Uint8Array>>;
  startPrint(versionId: string): Promise<DocumentResult<PrintAttempt>>;
  recordPrintResult(attemptId: string, status: Exclude<PrintAttempt['status'], 'pending'>, reason?: string): Promise<DocumentResult<PrintAttempt>>;
}
