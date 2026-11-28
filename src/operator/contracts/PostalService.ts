import type { ManualRegistration } from './ManualRegistration';
import type { DispatchOperations } from './Dispatch';
import type { DocumentOperations } from './Documents';

// Предварительный контракт UI до согласования с участником №1.
export interface Route {
  containerDirection: string;
  manifestDirection: string;
}

export interface Shipment {
  spi: string;
  source: 'test_registry' | 'manual';
  origin: 'return' | 'forwarding' | 'accepted';
  kind: string;
  group: string;
  category: string;
  weightG: number;
  postalIndex: string;
  admission: 'allowed' | 'blocked';
  synthetic?: boolean;
  missingFields?: string[];
  conflictOptions?: { postalIndex: string; sourceLabel: string }[];
  storageExpired?: boolean | undefined;
  classificationLabel?: string | undefined;
  rankLabel?: string | undefined;
  transportLabel?: string | undefined;
}

export interface Container {
  spi: string;
  route: Route;
  tare: string;
  model: string;
  grossG: number;
  limitG: number;
  revision: number;
  status: 'open' | 'closed' | 'transferred';
  contents: string;
  emptyTareG: number;
  tareNumber?: string | undefined;
  sealNumber?: string | undefined;
  measuredGrossG?: number | undefined;
  snapshotId?: string | undefined;
}

export type Lookup =
  | { status: 'found'; shipment: Shipment }
  | { status: 'already_assigned'; containerSpi: string }
  | { status: 'invalid_format' | 'not_found' | 'source_conflict' | 'source_unavailable'; spi: string }
  | {
      status: 'unsupported_record';
      spi: string;
      reason: string;
      issues: string[];
      fields: string[];
      record?: {
        sourceRow: number;
        origin: 'return' | 'forwarding' | 'accepted';
        kindLabel: string;
        group: string | null;
        categoryLabel: string;
        transportLabel: string;
        weightG: number;
      };
    };

export interface Evaluation {
  status: 'allowed' | 'blocked' | 'no_route';
  routes: Route[];
  candidates: ContainerCandidate[];
  route?: Route | undefined;
  previewId?: string | undefined;
  reason?: string | undefined;
  missingFields?: string[] | undefined;
  rejections?: { spi: string; currentGrossG: number; expectedGrossG: number; maxGrossG: number }[];
  canCreate?: boolean;
}

export interface Operation {
  shipment: Shipment;
  container: Container;
}

export interface ContainerCandidate extends Container {
  compatible: boolean;
  reason?: string | undefined;
}

export interface TareModel {
  contents?: string[];
  requiresTareNumber?: boolean;
  requiresSealNumber?: boolean;
  id: string;
  tare: string;
  model: string;
  emptyTareG: number;
  limitG: number;
}

export interface ContainerDraft {
  departure?: { id: string; revision: number } | undefined;
  route: Route;
  contents: string;
  tareModelId: string;
  tareNumber?: string | undefined;
  sealNumber?: string | undefined;
}

export interface ContainerSnapshot {
  readonly id: string;
  readonly container: Readonly<Omit<Container, 'route'> & { route: Readonly<Route> }>;
  readonly shipments: readonly Readonly<Shipment>[];
  readonly shipmentCount: number;
  readonly grossG: number;
  readonly catalogVersion: string;
  readonly office: string;
  readonly closedAt: string;
}

export interface ContainerDetail {
  container: Container;
  shipments: Shipment[];
  unresolvedShipmentSpis?: string[];
  tareRequirements?: Pick<TareModel, 'requiresTareNumber' | 'requiresSealNumber'> | undefined;
  snapshot?: ContainerSnapshot | undefined;
}

export type Assignment = { commandId: string; previewId: string } & (
  { containerSpi: string; revision: number; create?: never } |
  { create: ContainerDraft; containerSpi?: never; revision?: never }
);

export type ContainerError =
  | 'catalog_unavailable' | 'stale_state' | 'already_assigned' | 'capacity_exceeded' | 'incompatible'
  | 'command_id_conflict' | 'invalid_fields' | 'closed' | 'departure_transferred'
  | 'empty_container' | 'container_not_empty' | 'measurement_out_of_range';

export type AssignmentResult = { status: 'assigned'; operation: Operation } | { status: ContainerError };

type ExistingContainer = { spi: string; revision: number };
export type ContainerCommand = { commandId: string } & (
  { type: 'create'; draft: ContainerDraft } |
  (ExistingContainer & (
    { type: 'update'; tareNumber?: string | undefined; sealNumber?: string | undefined } |
    { type: 'close'; measuredGrossG?: number | undefined; tareNumber?: string | undefined; sealNumber?: string | undefined } |
    { type: 'reopen' } |
    { type: 'discard' } |
    { type: 'remove'; shipmentSpi: string } |
    { type: 'move'; shipmentSpi: string; target: ExistingContainer }
  ))
);

export type ContainerResult =
  | { status: 'ok'; detail: ContainerDetail; target?: ContainerDetail;
      affected?: { labelContainerSpi: string; manifestDirection: string; reconciliationResetRequired: true } }
  | { status: 'discarded' }
  | { status: ContainerError };

export interface PostalViewService extends DocumentOperations, DispatchOperations {
  refreshWorkspace?(): Promise<void>;
  lookup(rawSpi: string): Promise<Lookup>;
  evaluate(shipment: Shipment, route?: Route): Promise<Evaluation>;
  saveManual(registration: ManualRegistration): Promise<Lookup>;
  assign(command: Assignment): Promise<AssignmentResult>;
  getContainerCatalog(context?: Route): Promise<{ models: TareModel[]; routes: Route[]; contents: string[]; departure?: { id: string; revision: number }; departureTransferred?: boolean; unavailable?: string }>;
  getManualCatalog(): Promise<import('../../contracts/types.ts').PostalCatalogs['manual']>;
  listContainers(): Promise<Container[]>;
  getContainer(spi: string): Promise<ContainerDetail | undefined>;
  getTransferCandidates(spi: string, shipmentSpi: string): Promise<ContainerCandidate[]>;
  changeContainer(command: ContainerCommand): Promise<ContainerResult>;
  listOperations(): Promise<Operation[]>;
}
