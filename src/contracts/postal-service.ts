import type {
  ArchiveQuery,
  ArchiveSearchResult,
  AssignCommand,
  AssignResult,
  CloseContainerCommand,
  CloseContainerResult,
  CommandResult,
  ContainerContents,
  ContainerDetailsResult,
  CreateContainerCommand,
  PostalCatalogs,
  UpdateContainerDetailsCommand,
  ConfirmReconciliationCommand,
  ContainerMutationResult,
  DiscardEmptyContainerCommand,
  DiscardEmptyContainerResult,
  EnsureManifestCommand,
  EnsureManifestResult,
  EvaluateInput,
  EvaluateResult,
  GeneratePdfCommand,
  GeneratePdfResult,
  GetPdfResult,
  LookupResult,
  MoveCommand,
  MoveResult,
  ReconciliationResult,
  RecordPrintResultCommand,
  RecordPrintResultResult,
  RemoveCommand,
  ReopenContainerCommand,
  ReopenContainerResult,
  SaveManualCommand,
  SaveManualResult,
  StartPrintCommand,
  StartPrintResult,
  TransferCommand,
  TransferResult,
  WorkspaceState,
} from './types.ts';

/**
 * Единый асинхронный контракт между UI (участник 2) и ядром/хранилищем (участник 1).
 * Сигнатуры одинаковы для мок-адаптера и боевой реализации поверх IndexedDB.
 */
export interface PostalService {
  getCatalogs(): Promise<PostalCatalogs>;
  getContainerContents(query: { containerSpi: string; snapshotId?: string }): Promise<ContainerContents | undefined>;
  createContainer(command: CreateContainerCommand): Promise<CommandResult<ContainerDetailsResult>>;
  updateContainerDetails(command: UpdateContainerDetailsCommand): Promise<CommandResult<ContainerDetailsResult>>;
  getWorkspaceState(): Promise<WorkspaceState>;
  startDeparture(command: { commandId: string }): Promise<CommandResult<WorkspaceState>>;
  lookup(rawSpi: string): Promise<LookupResult>;
  evaluate(input: EvaluateInput): Promise<EvaluateResult>;
  saveManual(command: SaveManualCommand): Promise<CommandResult<SaveManualResult>>;
  assign(command: AssignCommand): Promise<CommandResult<AssignResult>>;
  remove(command: RemoveCommand): Promise<CommandResult<ContainerMutationResult>>;
  move(command: MoveCommand): Promise<CommandResult<MoveResult>>;
  discardEmptyContainer(
    command: DiscardEmptyContainerCommand,
  ): Promise<CommandResult<DiscardEmptyContainerResult>>;
  closeContainer(command: CloseContainerCommand): Promise<CommandResult<CloseContainerResult>>;
  reopenContainer(command: ReopenContainerCommand): Promise<CommandResult<ReopenContainerResult>>;
  ensureManifest(command: EnsureManifestCommand): Promise<CommandResult<EnsureManifestResult>>;
  generatePdf(command: GeneratePdfCommand): Promise<CommandResult<GeneratePdfResult>>;
  startPrint(command: StartPrintCommand): Promise<CommandResult<StartPrintResult>>;
  recordPrintResult(command: RecordPrintResultCommand): Promise<CommandResult<RecordPrintResultResult>>;
  confirmReconciliation(
    command: ConfirmReconciliationCommand,
  ): Promise<CommandResult<ReconciliationResult>>;
  transfer(command: TransferCommand): Promise<CommandResult<TransferResult>>;
  searchArchive(query: ArchiveQuery): Promise<ArchiveSearchResult>;
  getPdf(documentId: string): Promise<GetPdfResult>;
}
