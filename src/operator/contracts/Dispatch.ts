import type { Container, ContainerSnapshot } from './PostalService';
import type { DocumentVersion } from './Documents';

export interface Departure {
  id: string;
  date: string;
  office: string;
  status: 'active' | 'transferred';
  containers: Container[];
  documents: DocumentVersion[];
  places: { tare: string; count: number }[];
  totalPlaces: number;
  readyForReconciliation: boolean;
  reconciled: boolean;
  readyForTransfer: boolean;
  token: string;
  blockers: { kind: 'empty' | 'open' | 'empty_container' | 'pdf' | 'print'; ownerId?: string | undefined; versionId?: string | undefined }[];
  transferredAt?: string | undefined;
}

export interface TransferSnapshot {
  id: string;
  office: string;
  transferredAt: string;
  containers: readonly ContainerSnapshot[];
  versionIds: readonly string[];
  historyIds: readonly string[];
  token: string;
}

export interface ArchiveDetail {
  snapshot: TransferSnapshot;
  documents: DocumentVersion[];
  history: DocumentVersion[];
}

export type ArchiveField = 'all' | 'departure' | 'container' | 'document' | 'shipment' | 'tare' | 'seal' | 'direction';

export interface ArchiveQuery {
  text?: string | undefined;
  field?: ArchiveField | undefined;
  direction?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
}

export interface ArchiveResults {
  departures: { id: string; date: string; transferredAt: string; totalPlaces: number; office: string; manifest?: { number: string; version: number } | undefined }[];
  containers: { departureId: string; transferredAt: string; snapshot: ContainerSnapshot }[];
  documents: { departureId: string; transferredAt: string; version: DocumentVersion }[];
}

export type DepartureCommand =
  | { commandId: string; token: string; countedPlaces: number }
  | { commandId: string; token: string };

export type DepartureResult = { status: 'ok'; departure: Departure } |
  { status: 'count_mismatch'; expectedPlaces?: number; countedPlaces?: number } |
  { status: 'not_ready' | 'stale_state' | 'already_transferred' | 'command_id_conflict' };

export interface DispatchOperations {
  getDeparture(): Promise<Departure>;
  confirmReconciliation(command: Extract<DepartureCommand, { countedPlaces: number }>): Promise<DepartureResult>;
  transfer(command: { commandId: string; token: string }): Promise<DepartureResult>;
  createDeparture(command: { commandId: string; departureId: string }): Promise<DepartureResult>;
  searchArchive(query: ArchiveQuery): Promise<ArchiveResults>;
  getArchiveDetail(id: string): Promise<ArchiveDetail | undefined>;
  getArchiveForContainer(spi: string): Promise<string | undefined>;
}
