/** Происхождение исходящего отправления в ОПС 114000. */
export type Origin = 'accepted' | 'return' | 'redirect';

/** Источник регистрационных сведений отправления. */
export type ShipmentSource = 'test_registry' | 'manual_entry';

/** Разрешение на отправку со стороны источника. */
export type SourcePermission = 'allowed' | 'forbidden' | 'unknown';

/** Классификация отправления. */
export type Classification = 'domestic' | 'international';

/** Вид отправления по справочнику и демонабору. */
export type ShipmentKind =
  | 'letter'
  | 'letter_1class'
  | 'banderol'
  | 'parcel'
  | 'ems'
  | 'courier_online';

/** Группа видов отправлений по справочнику. */
export type MailGroup = 'PC' | 'PO' | 'EMS';

/** Категория отправления. */
export type MailCategory =
  | 'simple'
  | 'registered'
  | 'declared_value'
  | 'ordinary'
  | 'cash_on_delivery';

/** Разряд отправления. */
export type MailRank = 'none' | 'government' | 'military' | 'service' | 'judicial';

/** Способ пересылки. */
export type TransportMode = 'ground' | 'air' | 'combined';

/** Вид ёмкости. */
export type ContainerType = 'box' | 'tray' | 'bag' | 'kps5';

/** Модель тары (определяет массу пустой тары и предел брутто). */
export type TareModel =
  | 'box_standard'
  | 'tray_standard'
  | 'bag_standard_10kg'
  | 'bag_standard_32kg'
  | 'kps5_large';

/** Вид вложения ёмкости (мок-коды до финализации справочника). */
export type ContentsType = 'registered' | 'ordinary' | 'declared_value' | 'ems';

/** Статус физической ёмкости. */
export type ContainerStatus = 'open' | 'closed';

/** Статус вывоза. */
export type DepartureStatus = 'active' | 'transferred';

/** Вид формируемого документа. */
export type DocumentKind = 'label' | 'f23a';

/** Фаза генерации PDF-документа. */
export type DocumentGenerationState = 'pending' | 'ready' | 'failed';

/** Исход попытки печати документа. */
export type PrintOutcome = 'pending' | 'confirmed' | 'cancelled' | 'failed';

/** Назначение отправления после нормализации и сверки. */
export interface Destination {
  postalIndex: string | null;
  countryCode: string | null;
}

/** Сведения о сроке хранения для принятых отправлений. */
export interface StorageStatus {
  expiresAt?: string | null;
  expired?: boolean | null;
  confirmed?: boolean;
}

/** Поля карточки отправления, участвующие в сверке и маркировке синтетики. */
export type ShipmentField =
  | 'origin'
  | 'sourcePermission'
  | 'office'
  | 'classification'
  | 'kind'
  | 'group'
  | 'category'
  | 'rank'
  | 'transport'
  | 'weightG'
  | 'destination'
  | 'storage';

/** Запись отправления (нормализованные реквизиты источника и правки сверки). */
export interface Shipment {
  spi: string;
  origin: Origin;
  source: ShipmentSource;
  sourcePermission: SourcePermission;
  sourceRevision: string;
  office: string;
  classification: Classification;
  kind: ShipmentKind;
  group: MailGroup;
  category: MailCategory;
  rank: MailRank;
  transport: TransportMode;
  weightG: number;
  destination: Destination;
  storage?: StorageStatus;
  syntheticFields: ShipmentField[];
  recordVersion?: number;
}

/** Черновик карточки отправления, передаваемый из UI в evaluate/assign/saveManual. */
export type ShipmentDraft = Shipment;

/** Карта редактируемых полей карточки и их типизированных значений для разрешения конфликтов. */
export interface EditableFieldValueMap {
  origin: Origin;
  office: string;
  classification: Classification;
  kind: ShipmentKind;
  group: MailGroup;
  category: MailCategory;
  rank: MailRank;
  transport: TransportMode;
  weightG: number;
  destination: Destination;
  storage: StorageStatus;
}

/** Вариант значения от одного из источников при исправляемом конфликте. */
export interface FieldConflictOption<
  K extends keyof EditableFieldValueMap = keyof EditableFieldValueMap,
> {
  sourceLabel: string;
  value: EditableFieldValueMap[K];
}

/** Описание исправляемого конфликта поля с вариантами значений для UI. */
export type FieldConflict = {
  [K in keyof EditableFieldValueMap]: {
    field: K;
    messageCode: string;
    options: FieldConflictOption<K>[];
  };
}[keyof EditableFieldValueMap];

export type UnsupportedRecordField = ShipmentField | 'kind' | 'group' | 'category' | 'transport';

export interface UnsupportedRecordIssue {
  field: UnsupportedRecordField;
  kind: 'missing' | 'invalid' | 'unsupported';
  messageCode: string;
  actualValue?: string | number | null;
}

/** Замечание к карточке отправления при поиске. */
export type ShipmentIssue =
  | {
      field: ShipmentField;
      kind: 'missing' | 'invalid';
      messageCode: string;
    }
  | {
      field: keyof EditableFieldValueMap;
      kind: 'conflict';
      messageCode: string;
      options: FieldConflictOption[];
    };

/** Допустимые исходы lookup (базовые 6 вариантов из §4 и неподдерживаемая запись реестра). */
export type LookupResult =
  | {
      kind: 'found';
      shipment: Shipment;
      issues: ShipmentIssue[];
    }
  | {
      kind: 'unsupported_record';
      spi: string;
      sourceRow: number;
      origin: Origin;
      kindLabel: string;
      group: MailGroup | null;
      category: string;
      transport: string;
      weightG: number;
      issues: UnsupportedRecordIssue[];
      allowedAction: 'none';
    }
  | {
      kind: 'invalid_format';
      reasonCode: 'empty_spi' | 'unsupported_spi_mask';
    }
  | {
      kind: 'not_found';
      spi: string;
      allowedAction: 'manual_entry';
    }
  | {
      kind: 'source_conflict';
      spi: string;
      fields: ShipmentField[];
      allowedAction: 'retry_lookup';
    }
  | {
      kind: 'source_conflict';
      spi: string;
      fields: Array<keyof EditableFieldValueMap>;
      allowedAction: 'resolve_conflict';
      shipment: Shipment;
      conflicts: FieldConflict[];
    }
  | {
      kind: 'source_unavailable';
      spi: string;
      allowedAction: 'retry_lookup';
    }
  | {
      kind: 'already_assigned';
      spi: string;
      containerSpi: string;
      departureId: string;
    };

/** Пара «направление ёмкости / направление накладной» из плана ОПС. */
export interface DirectionPair {
  containerDirection: string;
  manifestDirection: string;
  sourceRows: number[];
}

/** Результат проверки допуска отправления. */
export type EligibilityResult =
  | {
      kind: 'eligible';
      reasonCode: 'permission_allowed' | 'storage_expired' | 'manual_confirmed';
      asOfDate: string;
    }
  | {
      kind: 'blocked';
      reasonCode:
        | 'catalog_unavailable'
        | 'source_permission_denied'
        | 'source_permission_conflict'
        | 'storage_active'
        | 'storage_unconfirmed'
        | 'storage_conflict'
        | 'missing_required_fields'
        | 'field_conflict';
      asOfDate: string;
      blockingFields?: ShipmentField[];
    };

/** Результат определения маршрута по плану ОПС. */
export type RoutingResult =
  | {
      kind: 'single';
      pair: DirectionPair;
    }
  | {
      kind: 'choose';
      pairs: DirectionPair[];
    }
  | {
      kind: 'none';
      checkFields: ShipmentField[];
      reasonCode?: 'no_plan_match' | 'unclear_international_rule';
    };

/** Допустимый вариант ёмкости или новой тары при подборе. */
export type CapacityOption =
  | {
      kind: 'existing';
      containerSpi: string;
      expectedRevision: number;
      containerType: ContainerType;
      tareModel: TareModel;
      contentsType: ContentsType;
      emptyTareG: number;
      currentItemsWeightG: number;
      maxGrossG: number;
      projectedGrossG: number;
      remainingAfterG: number;
    }
  | {
      kind: 'new_tare';
      containerType: ContainerType;
      tareModel: TareModel;
      contentsType: ContentsType;
      emptyTareG: number;
      maxGrossG: number;
      projectedGrossG: number;
      remainingAfterG: number;
    };

/** Причина отклонения существующей открытой ёмкости при evaluate. */
export type RejectedCapacity =
  | {
      reasonCode: 'capacity_exceeded';
      containerSpi: string;
      containerType: ContainerType;
      tareModel: TareModel;
      currentGrossG: number;
      expectedGrossG: number;
      maxGrossG: number;
      alternatives: CapacityOption[];
    }
  | {
      reasonCode: 'incompatible_container';
      containerSpi: string;
      containerType: ContainerType;
      tareModel: TareModel;
      reasons: Array<'office' | 'departure' | 'direction' | 'contents_type' | 'tare_group' | 'status'>;
      alternatives: CapacityOption[];
    };

/** Вход операции evaluate. */
export interface EvaluateInput {
  shipment: ShipmentDraft;
  selectedPair?: DirectionPair;
}

/** Результат операции evaluate. */
export interface EvaluateResult {
  previewId: string;
  spi: string;
  eligibility: EligibilityResult;
  routing: RoutingResult;
  capacityOptions: CapacityOption[];
  rejectedCapacities: RejectedCapacity[];
}

/** Членство отправления в ёмкости (§3 Membership). */
export interface Membership {
  spi: string;
  containerSpi: string;
  weightG: number;
  pair: DirectionPair;
  planVersion: string;
  assignedAt: string;
}

/** Представление открытой или закрытой ёмкости для рабочего места. */
export interface ContainerView {
  spi: string;
  office: string;
  departureId: string;
  status: ContainerStatus;
  revision: number;
  containerDirection: string;
  manifestDirection: string;
  contentsType: ContentsType;
  containerType: ContainerType;
  tareModel: TareModel;
  tareNumber: string | null;
  sealNumber: string | null;
  itemSpis: string[];
  itemCount: number;
  emptyTareG: number;
  maxGrossG: number;
  calculatedGrossG: number;
  measuredGrossG: number | null;
  snapshotId: string | null;
}

/** Неизменяемый снимок закрытой ёмкости (§3–4). */
export interface ClosedContainerSnapshot {
  spi: string;
  office: string;
  departureId: string;
  revision: number;
  snapshotId: string;
  closedAt: string;
  containerDirection: string;
  manifestDirection: string;
  contentsType: ContentsType;
  containerType: ContainerType;
  tareModel: TareModel;
  tareNumber: string | null;
  sealNumber: string | null;
  itemSpis: string[];
  itemCount: number;
  emptyTareG: number;
  maxGrossG: number;
  calculatedGrossG: number;
  measuredGrossG: number | null;
  documentGrossG: number;
  catalogVersion: string;
}

/** Метаданные версии документа (ярлык или ф.23а). */
export interface DocumentSummary {
  id: string;
  number: string;
  version: number;
  generation: DocumentGenerationState;
  current: boolean;
  kind?: DocumentKind;
  date?: string;
  ownerId?: string;
  snapshotId?: string;
  failureReason?: string | null;
}

/** Попытка печати конкретной версии документа (§3 PrintAttempt). */
export interface PrintAttempt {
  id: string;
  documentId: string;
  attemptedAt: string;
  outcome: PrintOutcome;
  failureReason?: string | null;
}

/** Краткое состояние вывоза (§3–4). */
export interface DepartureSummary {
  id: string;
  status: DepartureStatus;
  revision: number;
  containerSpis: string[];
  currentManifestId: string | null;
  readyToTransfer: boolean;
  office?: string;
  date?: string;
  reconciled?: boolean;
  transferredAt?: string | null;
}

/** Основание допуска для ручной карточки (§2–4). */
export interface ManualPermissionGrounds {
  operatorConfirmed: true;
  basisCode: 'synthetic_demo_confirmation' | 'expired_storage_confirmed' | 'permission_document';
  note?: string;
}

/** Команда сохранения ручной карточки. */
export interface SaveManualCommand {
  commandId: string;
  spi: string;
  shipment: ShipmentDraft;
  permissionGrounds: ManualPermissionGrounds;
}

export interface SaveManualResult {
  shipment: Shipment;
}

/** Целевая ёмкость при вложении. */
export type AssignTarget =
  | {
      kind: 'existing';
      containerSpi: string;
      expectedRevision: number;
    }
  | {
      kind: 'new';
      tareNumber?: string | null;
      sealNumber?: string | null;
      containerType: ContainerType;
      tareModel: TareModel;
      contentsType: ContentsType;
    };

/** Команда вложения отправления в ёмкость. */
export interface AssignCommand {
  commandId: string;
  shipment: ShipmentDraft;
  previewId: string;
  pair: DirectionPair;
  target: AssignTarget;
}

export interface AssignResult {
  membership: Membership;
  container: ContainerView;
  departure: DepartureSummary;
}

/** Команда исключения отправления из открытой ёмкости. */
export interface RemoveCommand {
  commandId: string;
  spi: string;
  containerSpi: string;
  expectedRevision: number;
}

export interface ContainerMutationResult {
  container: ContainerView;
  departure: DepartureSummary;
}

/** Команда переноса отправления между совместимыми открытыми ёмкостями. */
export interface MoveCommand {
  commandId: string;
  spi: string;
  sourceContainerSpi: string;
  sourceExpectedRevision: number;
  targetContainerSpi: string;
  targetExpectedRevision: number;
}

export interface MoveResult {
  membership: Membership;
  sourceContainer: ContainerView;
  targetContainer: ContainerView;
  departure: DepartureSummary;
}

/** Команда удаления опустевшей открытой ёмкости из активного вывоза. */
export interface CreateContainerCommand {
  commandId: string;
  departureId: string;
  expectedDepartureRevision: number;
  pair: DirectionPair;
  contentsType: ContentsType;
  containerType: ContainerType;
  tareModel: TareModel;
  tareNumber?: string | null;
  sealNumber?: string | null;
}

export interface ContainerRevisionCommand {
  commandId: string;
  containerSpi: string;
  expectedRevision: number;
}

export type DiscardEmptyContainerCommand = ContainerRevisionCommand;

export interface DiscardEmptyContainerResult {
  containerSpi: string;
  discardedContainerSpi: string;
  departure: DepartureSummary;
}

/** Реквизиты тары при закрытии ёмкости. */
export interface ContainerClosureDetails {
  contentsType: ContentsType;
  containerType: ContainerType;
  tareModel: TareModel;
  tareNumber: string | null;
  sealNumber: string | null;
}

/** Команда закрытия ёмкости и резервирования версии ярлыка. */
export interface CloseContainerCommand {
  commandId: string;
  containerSpi: string;
  expectedRevision: number;
  details: ContainerClosureDetails;
  measuredGrossG: number | null;
}

/** Результат закрытия ёмкости (пример 3 из §4). */
export interface CloseContainerResult {
  container: ClosedContainerSnapshot;
  label: DocumentSummary;
  departure: DepartureSummary;
}

/** Команда переоткрытия закрытой ёмкости до передачи вывоза. */
export interface ReopenContainerCommand {
  commandId: string;
  containerSpi: string;
  expectedRevision: number;
}

export interface ReopenContainerResult {
  container: ContainerView;
  departure: DepartureSummary;
  supersededDocumentIds: string[];
  reconciled: false;
}

/** Команда резервирования/получения актуальной ф.23а для вывоза. */
export interface EnsureManifestCommand {
  commandId: string;
  departureId: string;
  expectedRevision: number;
}

export interface EnsureManifestResult {
  manifest: DocumentSummary;
  departure: DepartureSummary;
}

/** Команда рендера/повторной генерации PDF по ID версии документа. */
export interface GeneratePdfCommand {
  commandId: string;
  documentId: string;
}

export interface GeneratePdfResult {
  document: DocumentSummary;
  retryable: boolean;
}

/** Команда запуска попытки печати документа. */
export interface StartPrintCommand {
  commandId: string;
  documentId: string;
}

export interface StartPrintResult {
  attempt: PrintAttempt;
  document: DocumentSummary;
}

/** Команда фиксации результата печати, подтверждённого оператором. */
export interface RecordPrintResultCommand {
  commandId: string;
  attemptId: string;
  outcome: Exclude<PrintOutcome, 'pending'>;
  failureReason?: string | null;
}

export interface RecordPrintResultResult {
  attempt: PrintAttempt;
  departure: DepartureSummary;
  blockingReasons: TransferBlockingReason[];
}

export interface UpdateContainerDetailsCommand extends ContainerRevisionCommand {
  changes: { tareNumber?: string | null; sealNumber?: string | null };
}

export interface ContainerDetailsResult {
  container: ContainerView;
  departure: DepartureSummary;
}

export interface CatalogValue<T extends string = string> { code: T; label: string }

export interface PostalCatalogs {
  version: string;
  unavailable?: true;
  departureId: string | null;
  directions: DirectionPair[];
  tareModels: {
    tareModel: TareModel;
    containerType: ContainerType;
    emptyTareG: number;
    maxGrossG: number;
    contentsTypes: ContentsType[];
    requiresTareNumber: boolean;
    requiresSealNumber: boolean;
  }[];
  manual: {
    origin: CatalogValue<Origin>[];
    kind: CatalogValue<ShipmentKind>[];
    category: CatalogValue<MailCategory>[];
    countryCode: CatalogValue[];
    basisCode: CatalogValue<ManualPermissionGrounds['basisCode']>[];
  };
  transport: CatalogValue<TransportMode>[];
  ranks: CatalogValue<MailRank>[];
}

export interface ContainerContents {
  container: ContainerView | ClosedContainerSnapshot;
  items: { membership: Membership; shipment: Shipment }[];
  transferred: boolean;
}

/** Команда подтверждения сверки состава и версий документов с водителем. */
export interface ConfirmReconciliationCommand {
  countedPlaces: number;
  commandId: string;
  departureId: string;
  expectedRevision: number;
  documentVersionIds: string[];
}

export interface ReconciliationResult {
  countedPlaces: number;
  departure: DepartureSummary;
  reconciledAt: string;
  documentVersionIds: string[];
}

/** Команда финальной передачи вывоза водителю. */
export interface TransferCommand {
  commandId: string;
  departureId: string;
  expectedRevision: number;
  documentVersionIds: string[];
}

export interface TransferSnapshot {
  departureId: string;
  office: string;
  transferredAt: string;
  containerSpis: string[];
  documentVersionIds: string[];
}

export interface TransferResult {
  departure: DepartureSummary;
  snapshot: TransferSnapshot;
}

/** Фильтры поиска по архиву (§5 п.7 и FR-11). */
export interface ArchiveQuery {
  departureId?: string;
  containerSpi?: string;
  documentNumber?: string;
  dateFrom?: string;
  dateTo?: string;
  direction?: string;
  itemSpi?: string;
  tareNumber?: string;
  sealNumber?: string;
}

export interface ArchiveEntry {
  departure: DepartureSummary;
  containers: ClosedContainerSnapshot[];
  documents: DocumentSummary[];
  printAttempts: PrintAttempt[];
}

export interface ArchiveSearchResult {
  entries: ArchiveEntry[];
}

/** Двоичные данные PDF для предпросмотра и повторной печати. */
export interface PdfPayload {
  document: DocumentSummary;
  bytes: Uint8Array;
  mimeType: 'application/pdf';
}

export type GetPdfResult =
  | { ok: true; data: PdfPayload }
  | { ok: false; error: PostalServiceError };

/** Причина неготовности вывоза к передаче. */
export type TransferBlockingReason =
  | { code: 'empty_departure' }
  | { code: 'empty_containers'; containerSpis: string[] }
  | { code: 'open_containers'; containerSpis: string[] }
  | { code: 'missing_manifest' }
  | { code: 'pdf_not_ready'; documentIds: string[] }
  | { code: 'print_not_confirmed'; documentIds: string[] }
  | { code: 'reconciliation_required' };

/** Квитанция идемпотентности команды (§3 CommandReceipt). */
export interface CommandReceipt<TResult = unknown> {
  commandId: string;
  fingerprint: string;
  result: TResult;
}

/** Типизированные ошибки команд PostalService с контекстом для UI (§3–4). */
export type PostalServiceError =
  | { code: 'catalog_unavailable'; departureId: string; catalogVersion: string }
  | { code: 'count_mismatch'; expectedPlaces: number; countedPlaces: number }
  | {
      code: 'command_id_conflict';
      commandId: string;
    }
  | {
      code: 'already_assigned';
      spi: string;
      containerSpi: string;
      departureId: string;
    }
  | {
      code: 'stale_state';
      entity: 'shipment' | 'container' | 'departure' | 'preview';
      expectedVersionOrRevision: string | number;
      actualVersionOrRevision: string | number;
    }
  | {
      code: 'capacity_exceeded';
      maxGrossG: number;
      expectedGrossG: number;
      alternatives: CapacityOption[];
    }
  | {
      code: 'measurement_out_of_range';
      minGrossG: number;
      maxGrossG: number;
      measuredGrossG: number;
    }
  | {
      code: 'departure_transferred';
      departureId: string;
      transferredAt: string;
    }
  | {
      code: 'not_eligible';
      spi: string;
      eligibility: EligibilityResult;
    }
  | {
      code: 'incompatible_container';
      containerSpi: string;
      reasons: Array<'office' | 'departure' | 'direction' | 'contents_type' | 'tare_group' | 'status'>;
    }
  | {
      code: 'container_not_closed';
      containerSpi: string;
      status: ContainerStatus;
    }
  | {
      code: 'container_empty';
      containerSpi: string;
    }
  | {
      code: 'container_not_empty';
      containerSpi: string;
      itemCount: number;
    }
  | {
      code: 'not_ready_to_transfer';
      departureId: string;
      reasons: TransferBlockingReason[];
    }
  | {
      code: 'document_not_found';
      documentId: string;
    }
  | {
      code: 'validation_error';
      fields: string[];
    };

/** Единая обёртка ответа мутирующих команд. */
export type CommandResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: PostalServiceError };

export type DocumentRenderInput =
  | { kind: 'label'; document: DocumentSummary; container: ClosedContainerSnapshot }
  | { kind: 'f23a'; document: DocumentSummary; departure: DepartureSummary; containers: ClosedContainerSnapshot[] };

export interface WorkspaceState {
  departure: DepartureSummary | null;
  containers: ContainerView[];
  documents: DocumentSummary[];
  printAttempts: PrintAttempt[];
  blockingReasons: TransferBlockingReason[];
}
