import type { ManualRegistration } from '../contracts/ManualRegistration.ts';
import type { PostalService as SharedService } from '../../contracts/postal-service.ts';
import type * as S from '../../contracts/types.ts';
import type * as U from '../contracts/PostalService.ts';
import type { DocumentResult, DocumentVersion, PrintAttempt } from '../contracts/Documents.ts';
import type { ArchiveDetail, ArchiveQuery, ArchiveResults, Departure, DepartureResult } from '../contracts/Dispatch.ts';
import { attempt, categories, container, contents, documents, groups, models, shipment, snapshot, tares, transport } from './projections.ts';

const WORKSPACE_SYNC_CHANNEL = 'outgoing-post-office-sync';
const moscowPartsFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit',
});

function moscowDateIso(value: string): string | undefined {
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) return undefined;
  const parts = Object.fromEntries(moscowPartsFormatter.formatToParts(parsed).map(part => [part.type, part.value]));
  return parts.year && parts.month && parts.day ? `${parts.year}-${parts.month}-${parts.day}` : undefined;
}

function canonical(value: unknown): string | undefined {
  if (value !== null && typeof value === 'object' && 'toJSON' in value && typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    return canonical((value as { toJSON: () => unknown }).toJSON());
  }
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'NaN';
    if (value === Infinity) return 'Infinity';
    if (value === -Infinity) return '-Infinity';
    return JSON.stringify(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(item => canonical(item) ?? 'null').join(',') + ']';
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .flatMap(([k, v]) => {
        const encoded = canonical(v);
        return encoded === undefined ? [] : [JSON.stringify(k) + ':' + encoded];
      });
    return '{' + entries.join(',') + '}';
  }
  return undefined;
}
const canonicalKey = (value: unknown) => canonical(value) ?? '';
const commandKey = <C extends { commandId: string }>(name: string, { commandId: _id, ...body }: C) => canonicalKey([name, body]);

type NewTare = Extract<S.CapacityOption, { kind: 'new_tare' }>;
const same = (a: U.Route, b: U.Route) => a.containerDirection === b.containerDirection && a.manifestDirection === b.manifestDirection;
const errors = {
  catalog_unavailable: 'catalog_unavailable',
  command_id_conflict: 'command_id_conflict', already_assigned: 'already_assigned', stale_state: 'stale_state',
  capacity_exceeded: 'capacity_exceeded', measurement_out_of_range: 'measurement_out_of_range',
  departure_transferred: 'departure_transferred', not_eligible: 'invalid_fields', incompatible_container: 'incompatible',
  container_not_closed: 'invalid_fields', container_empty: 'empty_container', container_not_empty: 'container_not_empty', not_ready_to_transfer: 'invalid_fields',
  count_mismatch: 'invalid_fields', document_not_found: 'invalid_fields', validation_error: 'invalid_fields',
} satisfies Record<S.PostalServiceError['code'], U.ContainerError>;
const docErrors = (error: S.PostalServiceError) => error.code === 'document_not_found' ? 'not_found' : error.code === 'stale_state' ? 'stale_state' : 'not_ready';
const catalogUnavailable = (version?: string) =>
  'Правила активного вывоза' + (version ? ' (' + version + ')' : '') +
  ' недоступны. Восстановите каталог этой версии, чтобы продолжить обработку.';
const eligibilityReasons = {
  catalog_unavailable: catalogUnavailable(),
  source_permission_denied: 'Нет разрешения источника. Сверьте сведения с источником и повторите поиск.',
  source_permission_conflict: 'Источники расходятся в разрешении на отправку. Уточните разрешение у источника и повторите поиск.',
  storage_active: 'Срок хранения ещё не истёк. Вернитесь к отправлению после его окончания.',
  storage_unconfirmed: 'Срок хранения не подтверждён. Уточните сведения у источника и повторите поиск.',
  storage_conflict: 'Дата и признак окончания хранения расходятся. Сверьте их с источником.',
  missing_required_fields: 'Заполните недостающие реквизиты и повторите сверку.',
  field_conflict: 'Выберите согласованное значение поля и повторите сверку.',
} satisfies Record<Extract<S.EligibilityResult, { kind: 'blocked' }>['reasonCode'], string>;
const fieldLabels: Partial<Record<S.UnsupportedRecordField, string>> = {
  kind: 'вид отправления', group: 'группа видов', category: 'категория', transport: 'способ пересылки',
  destination: 'индекс назначения', sourcePermission: 'разрешение источника', classification: 'классификация',
  rank: 'разряд', storage: 'срок хранения', weightG: 'масса',
};
const extraCategories: Record<string, string> = {
  ...categories,
  combined_declared_value: 'Комбинированное с объявленной ценностью',
  combined_ordinary: 'Комбинированное обыкновенное',
  combined_required_payment: 'Комбинированное с объявленной ценностью и обязательным платежом',
  required_payment: 'С обязательным платежом',
  declared_required_payment: 'С объявленной ценностью и обязательным платежом',
  undefined: 'Не определена',
};
const extraTransports: Record<string, string> = {
  ...transport,
  express: 'Системой ускоренной почты',
  electronic: 'Электронный',
  standard: 'Стандарт',
};

function describeUnsupportedIssue(
  issue: S.UnsupportedRecordIssue,
  record: Extract<S.LookupResult, { kind: 'unsupported_record' }>,
): string {
  switch (issue.messageCode) {
    case 'unsupported_kind':
      return `неподдерживаемый вид отправления «${record.kindLabel || String(issue.actualValue ?? '')}»`;
    case 'missing_mail_group':
      return 'не определена группа видов (ПК/ПО/EMS)';
    case 'unsupported_category':
      return `неподдерживаемая категория «${extraCategories[record.category] ?? record.category}»`;
    case 'unsupported_transport':
      return `неподдерживаемый способ пересылки «${extraTransports[record.transport] ?? record.transport}»`;
    case 'invalid_weight':
      return `некорректная масса (${record.weightG} г)`;
    case 'missing_source_permission':
      return 'отсутствует разрешение источника';
    case 'missing_classification':
      return 'отсутствует классификация';
    case 'missing_rank':
      return 'отсутствует разряд';
    case 'missing_destination':
      return 'отсутствует индекс назначения';
    case 'missing_storage':
      return 'отсутствуют сведения о сроке хранения';
    default:
      return fieldLabels[issue.field] ?? issue.field;
  }
}

function candidate(item: S.ContainerView, result: S.EvaluateResult, state: S.WorkspaceState): U.ContainerCandidate {
  const accepted = result.capacityOptions.some(option => option.kind === 'existing' &&
    option.containerSpi === item.spi && option.expectedRevision === item.revision);
  const rejection = result.rejectedCapacities.find(option => option.containerSpi === item.spi);
  return {
    ...container(item, state.departure?.status === 'transferred'),
    compatible: accepted,
    reason: accepted ? undefined : rejection?.reasonCode === 'capacity_exceeded'
      ? 'Превышен предел брутто' : 'Проверьте статус, направления и вид вложения',
  };
}
const done = <T>(value: T): { status: 'ok'; value: T } => ({ status: 'ok', value });

export class SharedPostalAdapter implements U.PostalViewService {
  private readonly core: SharedService;
  private readonly shipments = new Map<string, S.Shipment>();
  private readonly lookupIssues = new Map<string, S.ShipmentIssue[]>();
  private readonly options = new Map<string, { corePreviewId: string; shipment: S.Shipment; pair: S.DirectionPair; newTares: NewTare[] }>();
  private latest?: { route: U.Route; tares: NewTare[]; group: string };
  private readonly uncertain = new Map<string, { commandId: string }>();
  private readonly recent = new Map<string, U.Operation>();
  private readonly generated = new Map<string, Promise<DocumentResult<DocumentVersion>>>();
  private readonly knownContainers = new Map<string, S.ContainerView>();
  private workspace?: S.WorkspaceState;
  private catalog?: S.PostalCatalogs;
  private readonly channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(WORKSPACE_SYNC_CHANNEL) : undefined;

  constructor(core: SharedService) {
    this.core = core;
    (this.channel as unknown as { unref?: () => void } | undefined)?.unref?.();
  }

  close() {
    this.channel?.close();
  }

  private notifyWorkspaceChange() {
    this.channel?.postMessage({ type: 'workspace-updated' });
  }

  async refreshWorkspace() { await this.read(); }

  private async read() {
    this.workspace = await this.core.getWorkspaceState();
    for (const item of this.workspace.containers) this.knownContainers.set(item.spi, item);
    return this.workspace;
  }

  private async catalogs() {
    const value = await this.core.getCatalogs();
    this.catalog = value;
    return value;
  }

  private clearUncertain(prefix: string) {
    for (const key of this.uncertain.keys()) {
      if (key.startsWith(prefix)) this.uncertain.delete(key);
    }
  }

  private async run<C extends { commandId: string }, T>(
    name: string, payload: C, invoke: (command: C) => Promise<S.CommandResult<T>>, intent?: string,
  ) {
    const key = intent ?? commandKey(name, payload);
    // A retry keeps the original payload as well as its command ID.
    const command = (this.uncertain.get(key) as C | undefined) ?? structuredClone(payload);
    this.uncertain.set(key, command);
    const result = await invoke(structuredClone(command));
    if (this.uncertain.get(key) === command) this.uncertain.delete(key);
    if (result.ok || result.error.code === 'stale_state') await this.read().catch(() => {});
    if (result.ok) this.notifyWorkspaceChange();
    return result;
  }

  async lookup(raw: string): Promise<U.Lookup> {
    const result = await this.core.lookup(raw);
    if (result.kind === 'found') {
      this.shipments.set(result.shipment.spi, result.shipment);
      this.lookupIssues.set(result.shipment.spi, result.issues);
      return { status: 'found', shipment: { ...shipment(result.shipment),
        missingFields: result.issues.map(issue => fieldLabels[issue.field] ?? issue.field) } };
    }
    if (result.kind === 'unsupported_record') {
      const issues = result.issues.map(issue => describeUnsupportedIssue(issue, result));
      const fields = [...new Set(result.issues.map(issue => fieldLabels[issue.field] ?? issue.field))];
      return {
        status: 'unsupported_record',
        spi: result.spi,
        reason: `Запись найдена в тестовой базе (строка ${result.sourceRow}), но непригодна к обработке: ${issues.join('; ')}.`,
        issues,
        fields,
        record: {
          sourceRow: result.sourceRow,
          origin: result.origin === 'redirect' ? 'forwarding' : result.origin,
          kindLabel: result.kindLabel,
          group: result.group ? groups[result.group] : null,
          categoryLabel: extraCategories[result.category] ?? result.category,
          transportLabel: extraTransports[result.transport] ?? result.transport,
          weightG: result.weightG,
        },
      };
    }
    if (result.kind === 'source_conflict' && result.allowedAction === 'resolve_conflict') {
      this.shipments.set(result.spi, result.shipment);
      this.lookupIssues.delete(result.spi);
      const conflictOptions = result.conflicts.flatMap(field => field.field === 'destination' ? field.options.flatMap(option =>
        option.value.postalIndex ? [{ postalIndex: option.value.postalIndex, sourceLabel: option.sourceLabel }] : []) : []);
      return { status: 'found', shipment: { ...shipment(result.shipment), conflictOptions } };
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
    const lookupFields = (this.lookupIssues.get(draft.spi) ?? [])
      .filter(item => !(item.field === 'destination' && /^[0-9]{6}$/.test(record.destination.postalIndex ?? '')))
      .map(item => item.field);
    const blockingFields = result.eligibility.kind === 'blocked'
      ? result.eligibility.reasonCode === 'source_permission_denied' || result.eligibility.reasonCode === 'missing_required_fields'
        ? [...new Set([...(result.eligibility.blockingFields ?? []), ...lookupFields])]
        : result.eligibility.reasonCode === 'field_conflict'
          ? (result.eligibility.blockingFields ?? [])
          : []
      : [];
    const missingFields = blockingFields.map(field => fieldLabels[field] ?? field);
    const reason = result.eligibility.kind === 'blocked'
      ? result.eligibility.reasonCode === 'source_permission_denied' && missingFields.length > 1
        ? `Запись найдена с неполными или некорректными реквизитами (${missingFields.join(', ')}). ${eligibilityReasons.source_permission_denied}`
        : eligibilityReasons[result.eligibility.reasonCode]
      : result.eligibility.reasonCode === 'storage_expired' ? 'Срок хранения истёк. Выберите направление.' : undefined;
    if (!pair || status !== 'allowed') return { status, routes: pairs, candidates: [], reason, missingFields };
    const newTares = result.capacityOptions.filter((option): option is NewTare => option.kind === 'new_tare');
    const state = await this.read();
    const previewId = canonicalKey([result.previewId, state.departure?.id, state.departure?.revision]);
    this.options.set(previewId, { corePreviewId: result.previewId, shipment: record, pair, newTares });
    this.latest = { route: pair, tares: newTares, group: newTares[0] ? contents[newTares[0].contentsType] : draft.group };
    const candidates = new Map(state.containers.map(item => [item.spi, item]));
    const preferred = result.capacityOptions.flatMap(option => {
      const item = option.kind === 'existing' ? candidates.get(option.containerSpi) : undefined;
      if (!item || option.kind !== 'existing' || item.revision !== option.expectedRevision) return [];
      candidates.delete(item.spi);
      return [candidate(item, result, state)];
    });
    return {
      status, routes: pairs, route: pair, reason, missingFields, previewId, canCreate: newTares.length > 0,
      candidates: [...preferred, ...[...candidates.values()].map(item => candidate(item, result, state))],
      rejections: result.rejectedCapacities.flatMap(rejection => rejection.reasonCode === 'capacity_exceeded' ? [{
        spi: rejection.containerSpi, currentGrossG: rejection.currentGrossG,
        expectedGrossG: rejection.expectedGrossG, maxGrossG: rejection.maxGrossG,
      }] : []),
    };
  }

  async saveManual(input: ManualRegistration): Promise<U.Lookup> {
    const spi = input.spi.trim().toUpperCase();
    const normalized: ManualRegistration = { ...input, spi };
    const intent = canonicalKey(['saveManual', normalized]);
    let payload = this.uncertain.get(intent) as S.SaveManualCommand | undefined;
    if (!payload) {
      const [{ departure }, catalog] = await Promise.all([this.read(), this.getManualCatalog()]);
      if (!departure?.office || !catalog.origin.some(item => item.code === input.origin) ||
          !catalog.kind.some(item => item.code === input.kind) || !catalog.category.some(item => item.code === input.category) ||
          !catalog.countryCode.some(item => item.code === input.countryCode) ||
          !catalog.basisCode.some(item => item.code === input.permissionGrounds.basisCode)) {
        throw new Error('Карточку сохранить не удалось. Проверьте реквизиты и подтверждение допуска.');
      }
      const record: S.Shipment = {
        spi, origin: input.origin, source: 'manual_entry',
        sourceRevision: 'manual', sourcePermission: 'allowed', office: departure.office, classification: 'domestic', kind: input.kind,
        category: input.category, group: 'PC', rank: 'none', transport: 'ground', weightG: input.weightG,
        destination: { postalIndex: input.postalIndex, countryCode: input.countryCode },
        syntheticFields: ['office', 'classification', 'group', 'rank', 'transport'],
      };
      payload = { commandId: crypto.randomUUID(), spi, shipment: record, permissionGrounds: input.permissionGrounds };
    }
    const result = await this.run('saveManual', payload, call => this.core.saveManual(call), intent);
    if (!result.ok) {
      if (result.error.code === 'catalog_unavailable') throw new Error(catalogUnavailable(result.error.catalogVersion));
      if (result.error.code === 'already_assigned') return { status: 'already_assigned', containerSpi: result.error.containerSpi };
      if (result.error.code === 'not_eligible') {
        if (result.error.eligibility.kind === 'blocked') {
          const baseReason = eligibilityReasons[result.error.eligibility.reasonCode];
          const fields = (result.error.eligibility.blockingFields ?? [])
            .map(field => fieldLabels[field] ?? field);
          throw new Error(fields.length ? `${baseReason} Поля: ${fields.join(', ')}.` : baseReason);
        }
      }
      if (result.error.code === 'command_id_conflict') {
        throw new Error('Конфликт повторной отправки команды. Закройте и повторите сохранение.');
      }
      if (result.error.code === 'validation_error') {
        if (result.error.fields.includes('spi')) {
          const existing = await this.core.lookup(spi).catch(() => undefined);
          if (existing?.kind === 'invalid_format') {
            throw new Error('Неверный формат ШИ. Допустимы IN + 12 цифр или 2 латинские буквы + 10 цифр + 2 латинские буквы.');
          }
          if (existing && existing.kind !== 'not_found') {
            throw new Error(`ШИ ${spi} уже есть в базе или зарегистрирован вручную. Выполните поиск этого ШИ.`);
          }
          throw new Error('Некорректный ШИ отправления.');
        }
        if (result.error.fields.includes('permissionGrounds')) {
          throw new Error('Подтвердите основание допуска для сохранения ручной карточки.');
        }
        if (result.error.fields.includes('shipment')) {
          throw new Error('Проверьте обязательные реквизиты отправления (происхождение, вид, категорию, массу и индекс).');
        }
      }
      throw new Error('Карточку сохранить не удалось. Проверьте ШИ, реквизиты и подтвердите основание допуска.');
    }
    this.clearUncertain('["saveManual",');
    this.shipments.set(spi, result.data.shipment);
    return { status: 'found', shipment: shipment(result.data.shipment) };
  }

  async assign(command: U.Assignment): Promise<U.AssignmentResult> {
    const preview = this.options.get(command.previewId);
    if (!preview) return { status: 'stale_state' };
    let target: S.AssignTarget;
    if (command.create) {
      const selected = preview.newTares.find(item => item.tareModel === command.create?.tareModelId);
      if (!selected || command.create.contents !== contents[selected.contentsType] || !same(command.create.route, preview.pair)) return { status: 'invalid_fields' };
      target = { kind: 'new', tareModel: selected.tareModel, containerType: selected.containerType, contentsType: selected.contentsType,
        tareNumber: command.create.tareNumber ?? null, sealNumber: command.create.sealNumber ?? null };
    } else target = { kind: 'existing', containerSpi: command.containerSpi, expectedRevision: command.revision };
    const payload = { commandId: command.commandId, previewId: preview.corePreviewId, shipment: preview.shipment, pair: preview.pair, target };
    // New tare has no container revision. Use the departure revision from the operator's preview.
    const intent = target.kind === 'new' ? canonicalKey(['assign', command.previewId, target]) : commandKey('assign', payload);
    const retry = this.uncertain.has(intent);
    const result = await this.run('assign', payload, call => this.core.assign(call), intent);
    if (!result.ok) return { status: errors[result.error.code] };
    if (retry) {
      // Processing can retain its previous preview while an operator visits another screen.
      const current = await this.core.lookup(preview.shipment.spi).catch(() => undefined);
      if (current && (current.kind !== 'already_assigned' || current.containerSpi !== result.data.container.spi)) {
        return { status: 'stale_state' };
      }
    }
    this.shipments.set(preview.shipment.spi, preview.shipment);
    this.knownContainers.set(result.data.container.spi, result.data.container);
    const operation = { shipment: shipment(preview.shipment), container: container(result.data.container) };
    this.recent.set(preview.shipment.spi, operation);
    return { status: 'assigned', operation };
  }

  async getManualCatalog() {
    const catalog = await this.catalogs();
    if (catalog.unavailable) throw new Error(catalogUnavailable(catalog.version));
    return catalog.manual;
  }

  async getContainerCatalog(context?: U.Route): ReturnType<U.PostalViewService['getContainerCatalog']> {
    const [catalog, state] = await Promise.all([this.catalogs(), this.read()]);
    const latest = context && this.latest && same(context, this.latest.route) ? this.latest : undefined;
    const available = context ? catalog.tareModels.filter(model => latest?.tares.some(option => option.tareModel === model.tareModel)) : catalog.tareModels;
    const departure = !catalog.unavailable && !context && state.departure?.status === 'active' && state.departure.id === catalog.departureId
      ? { id: state.departure.id, revision: state.departure.revision } : undefined;
    const departureTransferred = !context && state.departure?.status === 'transferred';
    return {
      models: available.map(model => ({
        id: model.tareModel, tare: tares[model.containerType], model: models[model.tareModel],
        emptyTareG: model.emptyTareG, limitG: model.maxGrossG,
        contents: latest ? [latest.group] : model.contentsTypes.map(code => contents[code]),
        requiresTareNumber: model.requiresTareNumber, requiresSealNumber: model.requiresSealNumber,
      })),
      routes: context ? [context] : catalog.directions,
      contents: latest ? [latest.group] : [...new Set(available.flatMap(model => model.contentsTypes.map(code => contents[code])))],
      ...(catalog.unavailable ? { unavailable: catalogUnavailable(catalog.version) } : {}),
      ...(departure ? { departure } : {}),
      ...(departureTransferred ? { departureTransferred: true } : {}),
    };
  }

  async listOperations() {
    const state = await this.read();
    const remembered = new Map(this.recent);
    const stored = await Promise.all(state.containers.map(async item => {
      const composition = await this.core.getContainerContents({ containerSpi: item.spi });
      for (const entry of composition?.items ?? []) this.shipments.set(entry.membership.spi, entry.shipment);
      return (composition?.items ?? []).map(({ shipment: record }) => ({
        shipment: shipment(record), container: container(item, state.departure?.status === 'transferred'),
      }));
    }));
    const committed = new Map(stored.flat().map(item => [item.shipment.spi, item]));
    const ordered = [...remembered.keys()].reverse().flatMap(spi => {
      const item = committed.get(spi);
      if (!item) return [];
      committed.delete(spi);
      return [item];
    });
    return [...ordered, ...committed.values()];
  }

  async listContainers() {
    const state = await this.read();
    return state.containers.map(item => container(item, state.departure?.status === 'transferred'));
  }

  private tareRequirementsFor(place: S.ContainerView | S.ClosedContainerSnapshot, transferred?: boolean, catalog?: S.PostalCatalogs) {
    if (transferred || !('status' in place) || place.status !== 'open') return undefined;
    const model = catalog?.tareModels.find(entry => entry.tareModel === place.tareModel);
    return model && { requiresTareNumber: model.requiresTareNumber, requiresSealNumber: model.requiresSealNumber };
  }

  private projectDetail(
    item: S.ContainerView | S.ClosedContainerSnapshot,
    stored?: S.ContainerContents,
    catalog?: S.PostalCatalogs,
  ): U.ContainerDetail {
    for (const entry of stored?.items ?? []) this.shipments.set(entry.membership.spi, entry.shipment);
    const records = new Map(stored?.items.map(entry => [entry.membership.spi, entry.shipment]));
    const shipments = item.itemSpis.flatMap(spi => {
      const known = records.get(spi);
      return known ? [shipment(known)] : [];
    });
    const closed = stored?.container && 'closedAt' in stored.container ? stored.container : 'closedAt' in item ? item : undefined;
    return {
      container: container(item, stored?.transferred),
      shipments,
      unresolvedShipmentSpis: item.itemSpis.filter(spi => !records.has(spi)),
      tareRequirements: this.tareRequirementsFor(item, stored?.transferred, catalog),
      snapshot: closed ? { ...snapshot(closed), shipments } : undefined,
    };
  }

  private fallbackDetail(item: S.ContainerView | S.ClosedContainerSnapshot, transferred = false): U.ContainerDetail {
    const records = item.itemSpis.flatMap(spi => {
      const known = this.shipments.get(spi);
      return known ? [shipment(known)] : [];
    });
    const closed = 'closedAt' in item ? item : undefined;
    return {
      container: container(item, transferred),
      shipments: records,
      unresolvedShipmentSpis: item.itemSpis.filter(spi => !this.shipments.has(spi)),
      tareRequirements: this.tareRequirementsFor(item, transferred, this.catalog),
      snapshot: closed ? { ...snapshot(closed), shipments: records } : undefined,
    };
  }

  private async readAfterMutation(place: S.ContainerView | S.ClosedContainerSnapshot): Promise<U.ContainerDetail> {
    if (!('closedAt' in place)) this.knownContainers.set(place.spi, place);
    // The command has already committed. A failed follow-up read must not turn it into a retry or write error.
    return await this.getContainer(place.spi).catch(() => undefined) ?? this.fallbackDetail(place);
  }

  async getContainer(spi: string) {
    const current = await this.core.getContainerContents({ containerSpi: spi });
    if (!current) return;
    const open = !current.transferred && 'status' in current.container && current.container.status === 'open';
    const catalog = open ? await this.catalogs().catch(() => this.catalog) : undefined;
    return this.projectDetail(current.container, current, catalog);
  }

  async getTransferCandidates(spi: string, shipmentSpi: string) {
    const state = await this.read();
    const source = state.containers.find(item => item.spi === spi && item.status === 'open' && item.itemSpis.includes(shipmentSpi));
    if (!source || state.departure?.status !== 'active') return [];
    const composition = await this.core.getContainerContents({ containerSpi: spi });
    for (const entry of composition?.items ?? []) this.shipments.set(entry.membership.spi, entry.shipment);
    const detail = composition?.items.find(item => item.membership.spi === shipmentSpi)?.shipment;
    if (!detail) return [];
    const first = await this.core.evaluate({ shipment: detail });
    const pairs = first.routing.kind === 'single' ? [first.routing.pair] : first.routing.kind === 'choose' ? first.routing.pairs : [];
    const pair = pairs.find(item => same(item, source));
    if (!pair) return [];
    const result = first.routing.kind === 'choose' ? await this.core.evaluate({ shipment: detail, selectedPair: pair }) : first;
    return state.containers.filter(item => item.spi !== spi).map(item => candidate(item, result, state));
  }

  private containerError(error: S.PostalServiceError, forOpenContainer = false): U.ContainerError {
    if (forOpenContainer && error.code === 'incompatible_container' && error.reasons.includes('status')) {
      return 'closed';
    }
    return errors[error.code];
  }

  private async createPayload(
    command: Extract<U.ContainerCommand, { type: 'create' }>,
    currentDeparture: { id: string; revision: number },
  ): Promise<S.CreateContainerCommand | 'catalog_unavailable' | undefined> {
    const { draft, commandId } = command;
    const catalog = await this.catalogs();
    if (catalog.unavailable) return 'catalog_unavailable';
    const pair = catalog.directions.find(item => same(item, draft.route));
    const model = catalog.tareModels.find(item => item.tareModel === draft.tareModelId);
    const contentsType = model?.contentsTypes.find(code => contents[code] === draft.contents);
    if (!pair || !model || !contentsType) return;
    return {
      commandId,
      departureId: currentDeparture.id,
      expectedDepartureRevision: currentDeparture.revision,
      pair,
      contentsType,
      containerType: model.containerType,
      tareModel: model.tareModel,
      tareNumber: draft.tareNumber ?? null,
      sealNumber: draft.sealNumber ?? null,
    };
  }

  async changeContainer(command: U.ContainerCommand): Promise<U.ContainerResult> {
    if (command.type === 'create') {
      const currentDeparture = command.draft.departure ?? (await this.read()).departure;
      if (!currentDeparture) return { status: 'invalid_fields' };
      const { departure: _departure, ...fields } = command.draft;
      const intent = canonicalKey(['createContainer', currentDeparture.id, {
        ...fields,
        tareNumber: fields.tareNumber ?? null,
        sealNumber: fields.sealNumber ?? null,
      }]);
      const pending = this.uncertain.get(intent) as S.CreateContainerCommand | undefined;
      const payload = pending ?? await this.createPayload(command, currentDeparture);
      if (payload === 'catalog_unavailable') return { status: payload };
      if (!payload) return { status: 'invalid_fields' };
      let result = await this.run('createContainer', payload, call => this.core.createContainer(call), intent);
      if (pending && result.ok && currentDeparture.revision !== pending.expectedDepartureRevision) {
        // The departure can advance while a form is open. A discarded result cannot satisfy a fresh create.
        const created = result.data.container.spi;
        const state = await this.read().catch(() => undefined);
        if (state?.departure?.id === currentDeparture.id && !state.containers.some(item => item.spi === created)) {
          const fresh = await this.createPayload(command, currentDeparture);
          if (fresh === 'catalog_unavailable') return { status: fresh };
          if (!fresh) return { status: 'invalid_fields' };
          result = await this.run('createContainer', fresh, call => this.core.createContainer(call), intent);
        }
      }
      if (!result.ok) return { status: this.containerError(result.error) };
      this.clearUncertain('["createContainer",');
      return { status: 'ok', detail: await this.readAfterMutation(result.data.container) };
    }
    const base = { commandId: command.commandId, containerSpi: command.spi, expectedRevision: command.revision };
    if (command.type === 'update') {
      const changes = {
        ...(command.tareNumber !== undefined ? { tareNumber: command.tareNumber } : {}),
        ...(command.sealNumber !== undefined ? { sealNumber: command.sealNumber } : {}),
      };
      const intent = canonicalKey(['updateContainerDetails', command.spi, command.revision, changes]);
      const previous = canonicalKey(['updateContainerDetails', command.spi, command.revision - 1, changes]);
      let retryIntent: string | undefined;
      if (!this.uncertain.has(intent) && this.uncertain.has(previous)) {
        const item = (await this.read().catch(() => undefined))?.containers.find(entry => entry.spi === command.spi);
        // A refreshed card can show the revision and fields written by the unacknowledged update.
        if (item?.status === 'open' && item.revision === command.revision &&
            (changes.tareNumber === undefined || item.tareNumber === (changes.tareNumber?.trim() || null)) &&
            (changes.sealNumber === undefined || item.sealNumber === (changes.sealNumber?.trim() || null))) retryIntent = previous;
      }
      const payload = { ...base, changes };
      let result = await this.run('updateContainerDetails', payload, call => this.core.updateContainerDetails(call), retryIntent ?? intent);
      if (retryIntent && !result.ok && result.error.code === 'stale_state') {
        result = await this.run('updateContainerDetails', payload, call => this.core.updateContainerDetails(call), intent);
      }
      if (!result.ok) return { status: this.containerError(result.error, true) };
      this.clearUncertain('["updateContainerDetails",' + JSON.stringify(command.spi) + ',');
      return { status: 'ok', detail: await this.readAfterMutation(result.data.container) };
    }
    if (command.type === 'discard') {
      const intent = canonicalKey(['discardEmptyContainer', command.spi]);
      const result = await this.run('discardEmptyContainer', base, call => this.core.discardEmptyContainer(call), intent);
      return result.ok ? { status: 'discarded' } : { status: this.containerError(result.error, true) };
    }
    if (command.type === 'move') {
      const result = await this.run('move', {
        commandId: command.commandId, spi: command.shipmentSpi, sourceContainerSpi: command.spi,
        sourceExpectedRevision: command.revision, targetContainerSpi: command.target.spi, targetExpectedRevision: command.target.revision,
      }, call => this.core.move(call));
      return result.ok
        ? { status: 'ok', detail: await this.readAfterMutation(result.data.sourceContainer), target: await this.readAfterMutation(result.data.targetContainer) }
        : { status: this.containerError(result.error) };
    }
    if (command.type === 'close') {
      const intent = canonicalKey([
        'close', command.spi, command.revision, command.measuredGrossG ?? null, command.tareNumber ?? null, command.sealNumber ?? null,
      ]);
      let payload = this.uncertain.get(intent) as S.CloseContainerCommand | undefined;
      if (!payload) {
        const state = await this.read().catch(() => undefined);
        const item = state?.containers.find(entry => entry.spi === command.spi) ?? this.knownContainers.get(command.spi);
        if (!item) return { status: 'stale_state' };
        payload = {
          ...base,
          measuredGrossG: command.measuredGrossG ?? null,
          details: {
            tareModel: item.tareModel,
            containerType: item.containerType,
            contentsType: item.contentsType,
            tareNumber: command.tareNumber ?? item.tareNumber,
            sealNumber: command.sealNumber ?? item.sealNumber,
          },
        };
      }
      const result = await this.run('close', payload, call => this.core.closeContainer(call), intent);
      if (!result.ok) return { status: this.containerError(result.error, true) };
      const detail = await this.readAfterMutation(result.data.container);
      return detail.container.status === 'open' ? { status: 'stale_state' } : { status: 'ok', detail };
    }
    if (command.type === 'reopen') {
      const result = await this.run('reopen', base, call => this.core.reopenContainer(call));
      return result.ok ? { status: 'ok', detail: await this.readAfterMutation(result.data.container) } : { status: this.containerError(result.error) };
    }
    const result = await this.run('remove', { ...base, spi: command.shipmentSpi }, call => this.core.remove(call));
    return result.ok ? { status: 'ok', detail: await this.readAfterMutation(result.data.container) } : { status: this.containerError(result.error, true) };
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
      versions: documents(state.documents, state.printAttempts),
      ...(additional.length ? { extraVersions: additional } : {}),
    };
  }

  async ensureManifest(): Promise<DocumentResult<DocumentVersion>> {
    const { departure } = await this.read();
    if (!departure) return { status: 'not_ready' };
    const result = await this.run('ensureManifest', { commandId: crypto.randomUUID(), departureId: departure.id,
      expectedRevision: departure.revision }, call => this.core.ensureManifest(call));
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
    const intent = canonicalKey(['generatePdf', id, before?.generation]);
    const result = await this.run('generatePdf', { commandId: crypto.randomUUID(), documentId: id }, call => this.core.generatePdf(call), intent);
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
    const attempts = state.attempts.filter(item => item.documentId === id);
    const pending = attempts.find(item => item.outcome === 'pending');
    if (pending) return done(attempt(pending));
    const intent = canonicalKey(['startPrint', id, attempts.length]);
    const result = await this.run('startPrint', { commandId: crypto.randomUUID(), documentId: id }, call => this.core.startPrint(call), intent);
    return result.ok ? done(attempt(result.data.attempt)) : { status: docErrors(result.error) };
  }

  async recordPrintResult(id: string, status: Exclude<PrintAttempt['status'], 'pending'>, reason?: string): Promise<DocumentResult<PrintAttempt>> {
    const result = await this.run('recordPrintResult', { commandId: crypto.randomUUID(), attemptId: id, outcome: status, failureReason: reason ?? null },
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
      if (item.code === 'open_containers' || item.code === 'empty_containers') return item.containerSpis.map(ownerId => ({
        kind: item.code === 'open_containers' ? 'open' : 'empty_container', ownerId,
      }));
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

  private async departureCommand(command: { commandId: string; token: string; countedPlaces?: number }): Promise<DepartureResult> {
    const method = command.countedPlaces === undefined ? 'transfer' : 'confirmReconciliation';
    const intent = JSON.stringify([method, command.token, command.countedPlaces]);
    const pending = this.uncertain.get(intent) as S.TransferCommand | undefined;
    let payload = pending;
    if (!payload) {
      const state = await this.read();
      const view = this.departure(state);
      if (view.token !== command.token || !state.departure) return { status: 'stale_state' };
      payload = { commandId: command.commandId, departureId: state.departure.id, expectedRevision: state.departure.revision,
        documentVersionIds: view.documents.map(item => item.id).sort() };
    }
    const result = command.countedPlaces === undefined ? await this.run(method, payload, call => this.core.transfer(call), intent) :
      await this.run(method, { ...payload, countedPlaces: command.countedPlaces }, call => this.core.confirmReconciliation(call), intent);
    if (!result.ok && result.error.code === 'count_mismatch') {
      return { status: 'count_mismatch', expectedPlaces: result.error.expectedPlaces, countedPlaces: result.error.countedPlaces };
    }
    return result.ok ? { status: 'ok', departure: await this.getDeparture() } : { status: this.departureError(result.error) };
  }

  private departureError(error: S.PostalServiceError) {
    if (error.code === 'command_id_conflict' || error.code === 'stale_state') return error.code;
    if (error.code === 'departure_transferred') return 'already_transferred';
    return 'not_ready';
  }

  confirmReconciliation(command: { commandId: string; token: string; countedPlaces: number }) {
    return this.departureCommand(command);
  }
  transfer(command: { commandId: string; token: string }) { return this.departureCommand(command); }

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
    const entry = (await this.core.searchArchive({ departureId: id })).entries[0];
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
    const { entries } = await this.core.searchArchive({ ...(query.from ? { dateFrom: query.from } : {}), ...(query.to ? { dateTo: query.to } : {}) });
    const results: ArchiveResults = { departures: [], containers: [], documents: [] };
    const rawText = query.text?.trim() ?? '';
    const t = rawText.toLowerCase();
    const field = query.field ?? 'all';
    const match = (...values: (string | null | undefined)[]) => values.some(value => value?.toLowerCase().includes(t));
    const allows = (...keys: string[]) => field === 'all' || keys.includes(field);
    let exactDeparture = Boolean(t && allows('departure') && entries.some(entry => entry.departure.transferredAt && entry.departure.id.toLowerCase() === t));
    if (!exactDeparture && t && allows('departure') && (query.from || query.to)) {
      const byId = await this.core.searchArchive({ departureId: rawText });
      exactDeparture = byId.entries.some(entry => Boolean(entry.departure.transferredAt));
    }
    for (const entry of entries) {
      const dep = entry.departure;
      if (!dep.transferredAt) continue;
      if (exactDeparture && dep.id.toLowerCase() !== t) continue;
      const versions = documents(entry.documents, entry.printAttempts);
      const moscowIso = moscowDateIso(dep.transferredAt);
      const moscowRu = moscowIso ? moscowIso.split('-').reverse().join('.') : undefined;
      const general = !t || (allows('departure') && (exactDeparture
        ? dep.id.toLowerCase() === t
        : match(dep.id, dep.date, dep.date?.split('-').reverse().join('.'), moscowIso, moscowRu)));
      const matchingDoc = versions.filter(doc => t && allows('document') && match(doc.number));
      const places = entry.containers.filter(item => (!query.direction || [item.containerDirection, item.manifestDirection].some(value => value.includes(query.direction!))) &&
        (general || allows('container') && match(item.spi) || allows('shipment') && match(...item.itemSpis) ||
          allows('tare') && match(item.tareNumber) || allows('seal') && match(item.sealNumber) ||
          allows('direction') && match(item.containerDirection, item.manifestDirection) ||
          matchingDoc.some(doc => doc.ownerId === item.spi || doc.kind === 'manifest')));
      const related = t && field === 'document' ? matchingDoc : versions;
      const docs = related.filter(doc => places.some(place => place.spi === doc.ownerId || doc.kind === 'manifest'));
      if (!places.length) continue;
      const manifest = versions.find(doc => doc.kind === 'manifest' && doc.actuality === 'current');
      results.departures.push({ id: dep.id, date: dep.date ?? '', office: dep.office ?? '', totalPlaces: entry.containers.length,
        transferredAt: dep.transferredAt, manifest: manifest && { number: manifest.number, version: manifest.version } });
      results.containers.push(...places.map(item => ({ departureId: dep.id, transferredAt: dep.transferredAt!, snapshot: snapshot(item) })));
      results.documents.push(...docs.map(version => ({ departureId: dep.id, transferredAt: dep.transferredAt!, version })));
    }
    return results;
  }
}
