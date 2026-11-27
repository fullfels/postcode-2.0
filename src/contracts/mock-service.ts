import type { PostalService } from './postal-service.ts';
import { mockEvaluateTwoPairs, mockLookupOutcomes } from './mocks.ts';
import type {
  CapacityOption, ClosedContainerSnapshot, CommandResult, ContainerContents, ContainerView,
  DepartureSummary, DirectionPair, DocumentRenderInput, DocumentSummary, EvaluateInput, EvaluateResult,
  FieldConflict, Membership, PostalCatalogs, PostalServiceError, PrintAttempt, RejectedCapacity,
  Shipment, ShipmentField, TareModel, TransferBlockingReason, WorkspaceState,
} from './types.ts';

const office = '114000';
const defaultTare: Record<TareModel, Pick<ContainerView, 'containerType' | 'emptyTareG' | 'maxGrossG'> & {
  requiresTareNumber?: boolean;
  requiresSealNumber?: boolean;
}> = {
  box_standard: { containerType: 'box', emptyTareG: 50, maxGrossG: 10000 },
  tray_standard: { containerType: 'tray', emptyTareG: 1900, maxGrossG: 10000 },
  bag_standard_10kg: { containerType: 'bag', emptyTareG: 110, maxGrossG: 10000 },
  bag_standard_32kg: { containerType: 'bag', emptyTareG: 110, maxGrossG: 32000 },
  kps5_large: { containerType: 'kps5', emptyTareG: 150000, maxGrossG: 500000 },
};

const manualCatalog: PostalCatalogs['manual'] = {
  origin: [{ code: 'return', label: 'Возвращаемое' }, { code: 'redirect', label: 'Досылаемое' }],
  kind: [{ code: 'letter', label: 'Письмо' }, { code: 'banderol', label: 'Бандероль' }],
  category: [{ code: 'declared_value', label: 'С объявленной ценностью' }],
  countryCode: [{ code: '643', label: 'Россия · 643' }],
  basisCode: [{ code: 'synthetic_demo_confirmation', label: 'Подтверждение оператора (демо)' }],
};
const modelsByContents: Record<'registered' | 'ems', TareModel[]> = {
  registered: ['box_standard', 'tray_standard', 'bag_standard_10kg', 'kps5_large'],
  ems: ['bag_standard_32kg', 'kps5_large'],
};
const routeOptions: Record<string, DirectionPair[]> = {
  '101760': [{ containerDirection: '101761', manifestDirection: '108970', sourceRows: [4781] }],
  '140000': [{ containerDirection: '108980', manifestDirection: '108970', sourceRows: [4774] }],
  '420000': [{ containerDirection: '140984', manifestDirection: '108970', sourceRows: [880] }],
};
const validNumber = (value: unknown) => value == null || typeof value === 'string';
const numberOrNull = (value?: string | null) => value?.trim() || null;

export const demoSpi = {
  returned: 'IN261116000001', redirected: 'IN261116000004', twoRoutes: 'IN261116000219',
  activeStorage: 'IN261116900001', noRoute: 'IN261116900002',
  conflict: 'IN261116900003', unavailableOnce: 'IN261116900004', missing: 'IN261116999999',
  heavy: 'IN261116900005', overflow: 'IN261116900006',
  editableConflict: 'IN261116900007', missingField: 'IN261116900008',
} as const;

const editableConflicts: FieldConflict[] = [
  {
    field: 'destination',
    messageCode: 'conflicting_destination_index',
    options: [
      { sourceLabel: 'Реестр ОПС (строка 4781)', value: { postalIndex: '101760', countryCode: '643' } },
      { sourceLabel: 'Адресная сверка (строка 4774)', value: { postalIndex: '140000', countryCode: '643' } },
    ],
  },
];

const ok = <T>(data: T): CommandResult<T> => ({ ok: true, data });
const fail = (error: PostalServiceError): CommandResult<never> => ({ ok: false, error });
const invalid = (...fields: string[]) => fail({ code: 'validation_error', fields });
const normalize = (spi: string) => spi.trim().toUpperCase();
const validSpi = (spi: string) => /^(?:IN\d{12}|[A-Z]{2}\d{10}[A-Z]{2})$/.test(spi);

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

function fingerprint(value: unknown): string {
  return canonical(value) ?? '';
}

function samePair(a: DirectionPair, b: DirectionPair) {
  return a.containerDirection === b.containerDirection && a.manifestDirection === b.manifestDirection;
}

// Standalone PDF for browser preview. Pass renderPdf to try the team's printable forms.
function placeholderPdf(input: DocumentRenderInput): Uint8Array {
  const title = input.kind === 'label'
    ? `Label ${input.document.number} / ${input.container.documentGrossG} g`
    : `F.23a ${input.document.number} / ${input.containers.length} containers`;
  const stream = `BT /F1 18 Tf 36 144 Td (${title}) Tj ET\n`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 420 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}endstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((body, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.map(n => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}

export interface MockPostalOptions {
  renderPdf?: (input: DocumentRenderInput) => Uint8Array | Promise<Uint8Array>;
  failFirstPdf?: boolean;
  fixture?: 'registry' | 'two-places';
  fixtures?: readonly Shipment[];
  registeredSpis?: ReadonlySet<string>;
  resolveRoutes?: (shipment: Shipment) => DirectionPair[];
  catalogVersion?: string;
  asOfDate?: string;
  tare?: Record<TareModel, Pick<ContainerView, 'containerType' | 'emptyTareG' | 'maxGrossG'> & {
    requiresTareNumber?: boolean;
    requiresSealNumber?: boolean;
  }>;
}

export function createMockPostalService(options: MockPostalOptions = {}): PostalService {
  const catalogVersion = options.catalogVersion ?? 'demo-v1';
  const date = options.asOfDate ?? '2026-11-30';
  const time = date + 'T09:12:00Z';
  const tare = options.tare ?? defaultTare;
  const found = mockLookupOutcomes.find(entry => entry.kind === 'found');
  if (!found) throw new Error('Missing return fixture');
  const base = found.shipment;
  const fixtures = options.fixtures ?? [
    base,
    { ...base, spi: demoSpi.redirected, origin: 'redirect', kind: 'banderol', weightG: 135, destination: { postalIndex: '420000', countryCode: '643' } },
    { ...base, spi: demoSpi.twoRoutes, origin: 'accepted', kind: 'courier_online', group: 'PO', weightG: 3962, destination: { postalIndex: '420000', countryCode: '643' }, storage: { confirmed: true, expiresAt: '2026-11-29' } },
    { ...base, spi: demoSpi.activeStorage, origin: 'accepted', storage: { confirmed: true, expiresAt: date } },
    { ...base, spi: demoSpi.noRoute, destination: { postalIndex: '999999', countryCode: '643' } },
    { ...base, spi: demoSpi.unavailableOnce },
    { ...base, spi: demoSpi.heavy, weightG: 9900 },
    { ...base, spi: demoSpi.overflow, weightG: 100 },
    { ...base, spi: demoSpi.editableConflict, destination: { postalIndex: null, countryCode: '643' }, syntheticFields: ['sourcePermission', 'classification', 'rank'] },
    { ...base, spi: demoSpi.missingField, destination: { postalIndex: null, countryCode: '643' }, syntheticFields: ['sourcePermission', 'classification', 'rank'] },
  ];
  const shipments = new Map(fixtures.map(item => [item.spi, item]));
  const containers = new Map<string, ContainerView>();
  const memberships = new Map<string, Membership>();
  const closures = new Map<string, ClosedContainerSnapshot>();
  const closedContents = new Map<string, ContainerContents>();
  const documents = new Map<string, { summary: DocumentSummary; input: DocumentRenderInput; departureId: string; bytes?: Uint8Array }>();
  const attempts = new Map<string, PrintAttempt>();
  const archive = new Map<string, DepartureSummary>();
  const receipts = new Map<string, { fingerprint: string; result: Promise<CommandResult<unknown>> }>();
  let sequence = 0;
  let departureSequence = 0;
  let unavailable = true;
  let pdfFailure = options.failFirstPdf ?? false;
  let departure: DepartureSummary;
  let reconciledIds: string[] = [];

  function newDeparture() {
    departure = {
      id: `departure-${++departureSequence}`, status: 'active', revision: 0,
      containerSpis: [], currentManifestId: null, readyToTransfer: false,
      office, date, reconciled: false, transferredAt: null,
    };
    reconciledIds = [];
  }
  newDeparture();

  const nextNumber = () => date.slice(2).replaceAll('-', '') + office + String(++sequence).padStart(4, '0');
  const activeContainers = () => [...containers.values()].filter(c => c.departureId === departure.id);
  const departureDocuments = (id: string) => [...documents.values()].filter(d => d.departureId === id);
  const currentDocs = () => departureDocuments(departure.id).map(d => d.summary).filter(d => d.current);
  const sameIds = (a: string[], b: string[]) => fingerprint([...a].sort()) === fingerprint([...b].sort());
  const transferredError = () => fail({ code: 'departure_transferred', departureId: departure.id, transferredAt: departure.transferredAt ?? time });
  const stale = (entity: 'container' | 'departure' | 'preview', expected: string | number, actual: string | number) =>
    fail({ code: 'stale_state', entity, expectedVersionOrRevision: expected, actualVersionOrRevision: actual });

  const allPairs = [
    ...Object.values(routeOptions).flat(),
    ...(mockEvaluateTwoPairs.routing.kind === 'choose' ? mockEvaluateTwoPairs.routing.pairs : []),
    ...(options.resolveRoutes ? fixtures.flatMap(options.resolveRoutes) : []),
  ];
  const directions: DirectionPair[] = [];
  for (const pair of allPairs) {
    if (!directions.some(existing => samePair(existing, pair))) directions.push(pair);
  }
  const tareModels: PostalCatalogs['tareModels'] = (Object.keys(tare) as TareModel[]).map(tareModel => {
    const spec = tare[tareModel];
    return {
      tareModel,
      containerType: spec.containerType,
      emptyTareG: spec.emptyTareG,
      maxGrossG: spec.maxGrossG,
      requiresTareNumber: Boolean(spec.requiresTareNumber),
      requiresSealNumber: Boolean(spec.requiresSealNumber),
      contentsTypes: (Object.keys(modelsByContents) as (keyof typeof modelsByContents)[])
        .filter(contents => modelsByContents[contents].some(model => model === tareModel)),
    };
  });

  function missingRequired(values: { tareNumber?: string | null; sealNumber?: string | null }, tareModel: TareModel) {
    const spec = tare[tareModel];
    const missing: string[] = [];
    if (spec?.requiresTareNumber && !numberOrNull(values.tareNumber)) missing.push('tareNumber');
    if (spec?.requiresSealNumber && !numberOrNull(values.sealNumber)) missing.push('sealNumber');
    return missing;
  }

  function createOpen(
    pair: DirectionPair,
    contentsType: ContainerView['contentsType'],
    model: TareModel,
    tareNumber?: string | null,
    sealNumber?: string | null,
  ): ContainerView {
    const { containerType, emptyTareG, maxGrossG } = tare[model];
    const container: ContainerView = {
      spi: nextNumber(), office, departureId: departure.id, status: 'open', revision: 0,
      containerDirection: pair.containerDirection, manifestDirection: pair.manifestDirection,
      contentsType, tareModel: model, containerType, emptyTareG, maxGrossG,
      tareNumber: numberOrNull(tareNumber), sealNumber: numberOrNull(sealNumber),
      itemSpis: [], itemCount: 0, calculatedGrossG: emptyTareG, measuredGrossG: null, snapshotId: null,
    };
    containers.set(container.spi, container);
    departure.containerSpis.push(container.spi);
    return container;
  }

  function contentsOf(container: ContainerContents['container']): ContainerContents {
    return {
      container,
      transferred: archive.has(container.departureId),
      items: container.itemSpis.map(spi => ({ membership: memberships.get(spi)!, shipment: shipments.get(spi)! })),
    };
  }

  if (options.fixture) {
    const primary = routeOptions['101760']![0]!;
    const redirect = routeOptions['420000']![0]!;
    const cut = (place: ContainerView, pair: DirectionPair, weightG: number) => {
      const spi = 'IN26111680' + place.spi.slice(-4);
      const record = { ...base, spi, weightG };
      shipments.set(spi, record);
      memberships.set(spi, { spi, containerSpi: place.spi, weightG, pair, planVersion: catalogVersion, assignedAt: time });
      syncContainer(place);
    };
    cut(createOpen(primary, 'registered', 'box_standard'), primary, 3150);
    if (options.fixture === 'two-places') sequence = 3;
    else {
      createOpen(primary, 'registered', 'box_standard');
      cut(createOpen(primary, 'registered', 'box_standard'), primary, 9900);
    }
    createOpen(redirect, 'registered', 'bag_standard_10kg');
    if (options.fixture === 'registry') {
      for (const pair of directions.filter(pair => !samePair(pair, primary) && !samePair(pair, redirect))) {
        createOpen(pair, 'registered', 'box_standard');
      }
      const closeFixture = (archived: boolean) => {
        const place = createOpen(primary, 'registered', 'box_standard');
        cut(place, primary, 200);
        if (archived) {
          place.departureId = 'departure-0';
          departure.containerSpis = departure.containerSpis.filter(spi => spi !== place.spi);
        }
        place.snapshotId = `closure-${place.spi}-${++place.revision}`;
        place.status = 'closed';
        const snapshot: ClosedContainerSnapshot = {
          ...place, snapshotId: place.snapshotId, closedAt: time, catalogVersion, documentGrossG: place.calculatedGrossG,
        };
        closures.set(place.spi, snapshot);
        closedContents.set(snapshot.snapshotId, structuredClone(contentsOf(snapshot)));
        if (archived) {
          archive.set(place.departureId, {
            ...departure, id: place.departureId, status: 'transferred', containerSpis: [place.spi], transferredAt: time,
          });
        }
      };
      closeFixture(false);
      closeFixture(true);
    }
  }

  function blockers(): TransferBlockingReason[] {
    const current = currentDocs();
    const openAll = activeContainers().filter(c => c.status === 'open');
    const empty = openAll.filter(c => c.itemCount === 0);
    const open = openAll.filter(c => c.itemCount > 0);
    const pending = current.filter(d => d.generation !== 'ready').map(d => d.id);
    const unprinted = current.filter(d => ![...attempts.values()].some(a => a.documentId === d.id && a.outcome === 'confirmed')).map(d => d.id);
    const reasons: TransferBlockingReason[] = [];
    if (!departure.containerSpis.length) reasons.push({ code: 'empty_departure' });
    if (empty.length) reasons.push({ code: 'empty_containers', containerSpis: empty.map(c => c.spi) });
    if (open.length) reasons.push({ code: 'open_containers', containerSpis: open.map(c => c.spi) });
    if (!departure.currentManifestId) reasons.push({ code: 'missing_manifest' });
    if (pending.length) reasons.push({ code: 'pdf_not_ready', documentIds: pending });
    if (unprinted.length) reasons.push({ code: 'print_not_confirmed', documentIds: unprinted });
    if (!departure.reconciled) reasons.push({ code: 'reconciliation_required' });
    return reasons;
  }

  function departureView(): DepartureSummary {
    return { ...departure, readyToTransfer: departure.status === 'active' && !blockers().length };
  }

  function workspace(): WorkspaceState {
    const docs = departureDocuments(departure.id).map(d => d.summary);
    return structuredClone({
      departure: departureView(), containers: activeContainers(), documents: docs,
      printAttempts: [...attempts.values()].filter(a => docs.some(d => d.id === a.documentId)),
      blockingReasons: departure.status === 'active' ? blockers() : [],
    });
  }

  function command<T>(name: string, payload: { commandId: string }, run: () => CommandResult<T> | Promise<CommandResult<T>>): Promise<CommandResult<T>> {
    const key = fingerprint([name, payload]);
    const previous = receipts.get(payload.commandId);
    if (previous) {
      if (previous.fingerprint !== key) return Promise.resolve(fail({ code: 'command_id_conflict', commandId: payload.commandId }));
      return (previous.result as Promise<CommandResult<T>>).then(result => structuredClone(result));
    }
    const result = Promise.resolve().then(run).then(value => {
      if (!value.ok) receipts.delete(payload.commandId);
      return structuredClone(value);
    }, (error: unknown) => {
      receipts.delete(payload.commandId);
      throw error;
    });
    receipts.set(payload.commandId, { fingerprint: key, result });
    return result.then(value => structuredClone(value));
  }

  function invalidateManifest() {
    const oldId = departure.currentManifestId;
    if (oldId) {
      documents.get(oldId)!.summary.current = false;
      departure.currentManifestId = null;
    }
    departure.revision++;
    departure.reconciled = false;
    reconciledIds = [];
    return oldId ? [oldId] : [];
  }

  function syncContainer(container: ContainerView) {
    const items = [...memberships.values()].filter(m => m.containerSpi === container.spi);
    container.itemSpis = items.map(m => m.spi);
    container.itemCount = items.length;
    container.calculatedGrossG = container.emptyTareG + items.reduce((sum, item) => sum + item.weightG, 0);
    container.revision++;
  }

  function eligible(shipment: Shipment): EvaluateResult['eligibility'] {
    const asOfDate = date;
    if (shipment.spi === demoSpi.conflict) {
      return { kind: 'blocked', asOfDate, reasonCode: 'source_permission_conflict', blockingFields: ['sourcePermission'] };
    }
    if (shipment.sourcePermission !== 'allowed') {
      return { kind: 'blocked', asOfDate, reasonCode: 'source_permission_denied', blockingFields: ['sourcePermission'] };
    }
    if (shipment.spi === demoSpi.editableConflict && !shipment.destination.postalIndex) {
      return { kind: 'blocked', asOfDate, reasonCode: 'field_conflict', blockingFields: ['destination'] };
    }
    const missingFields: ShipmentField[] = [];
    if (!Number.isInteger(shipment.weightG) || shipment.weightG <= 0) missingFields.push('weightG');
    const missingDestination = shipment.classification === 'domestic'
      ? !shipment.destination.postalIndex
      : !shipment.destination.countryCode && !shipment.destination.postalIndex;
    if (missingDestination) missingFields.push('destination');
    if (missingFields.length) {
      return { kind: 'blocked', asOfDate, reasonCode: 'missing_required_fields', blockingFields: missingFields };
    }
    if (shipment.origin === 'accepted') {
      const storage = shipment.storage;
      const expiredByDate = storage?.expiresAt ? storage.expiresAt < date : null;
      if (!storage?.confirmed || expiredByDate === null && storage.expired == null) return { kind: 'blocked', asOfDate, reasonCode: 'storage_unconfirmed' };
      if (expiredByDate !== null && storage.expired != null && storage.expired !== expiredByDate) return { kind: 'blocked', asOfDate, reasonCode: 'storage_conflict' };
      return (storage.expired ?? expiredByDate)
        ? { kind: 'eligible', asOfDate, reasonCode: 'storage_expired' }
        : { kind: 'blocked', asOfDate, reasonCode: 'storage_active' };
    }
    return { kind: 'eligible', asOfDate, reasonCode: shipment.source === 'manual_entry' ? 'manual_confirmed' : 'permission_allowed' };
  }

  function routes(shipment: Shipment): DirectionPair[] {
    if (options.resolveRoutes) return options.resolveRoutes(shipment);
    if (shipment.office !== office || shipment.classification !== 'domestic') return [];
    switch (shipment.destination.postalIndex) {
      case '101760': return [{ containerDirection: '101761', manifestDirection: '108970', sourceRows: [4781] }];
      case '140000': return [{ containerDirection: '108980', manifestDirection: '108970', sourceRows: [4774] }];
      case '420000': return shipment.kind === 'courier_online' && mockEvaluateTwoPairs.routing.kind === 'choose'
        ? mockEvaluateTwoPairs.routing.pairs
        : [{ containerDirection: '140984', manifestDirection: '108970', sourceRows: [880] }];
      default: return [];
    }
  }

  const contentsFor = (shipment: Shipment) => shipment.group === 'EMS' ? 'ems' : 'registered';

  function capacityAndRejections(shipment: Shipment, pair: DirectionPair): {
    capacityOptions: CapacityOption[];
    rejectedCapacities: RejectedCapacity[];
  } {
    if (departure.status !== 'active') return { capacityOptions: [], rejectedCapacities: [] };
    const contentsType = contentsFor(shipment);
    const existing: Extract<CapacityOption, { kind: 'existing' }>[] = [];
    const rejected: Array<
      | {
          reasonCode: 'capacity_exceeded';
          containerSpi: string;
          containerType: ContainerView['containerType'];
          tareModel: TareModel;
          currentGrossG: number;
          expectedGrossG: number;
          maxGrossG: number;
        }
      | {
          reasonCode: 'incompatible_container';
          containerSpi: string;
          containerType: ContainerView['containerType'];
          tareModel: TareModel;
          reasons: Array<'office' | 'departure' | 'direction' | 'contents_type' | 'tare_group' | 'status'>;
        }
    > = [];
    for (const c of activeContainers()) {
      if (c.status !== 'open' || c.office !== shipment.office ||
        c.containerDirection !== pair.containerDirection || c.manifestDirection !== pair.manifestDirection) continue;
      if (c.contentsType !== contentsType) {
        rejected.push({
          reasonCode: 'incompatible_container', containerSpi: c.spi, containerType: c.containerType,
          tareModel: c.tareModel, reasons: ['contents_type'],
        });
        continue;
      }
      const projectedGrossG = c.calculatedGrossG + shipment.weightG;
      if (projectedGrossG <= c.maxGrossG) {
        existing.push({
          kind: 'existing', containerSpi: c.spi, expectedRevision: c.revision, containerType: c.containerType,
          tareModel: c.tareModel, contentsType, emptyTareG: c.emptyTareG, currentItemsWeightG: c.calculatedGrossG - c.emptyTareG,
          maxGrossG: c.maxGrossG, projectedGrossG, remainingAfterG: c.maxGrossG - projectedGrossG,
        });
      } else {
        rejected.push({
          reasonCode: 'capacity_exceeded', containerSpi: c.spi, containerType: c.containerType,
          tareModel: c.tareModel, currentGrossG: c.calculatedGrossG, expectedGrossG: projectedGrossG, maxGrossG: c.maxGrossG,
        });
      }
    }
    const models: TareModel[] = shipment.group === 'EMS'
      ? ['bag_standard_32kg', 'kps5_large']
      : ['box_standard', 'tray_standard', 'bag_standard_10kg', 'kps5_large'];
    const fresh: CapacityOption[] = models.flatMap(tareModel => {
      const spec = tare[tareModel];
      const projectedGrossG = spec.emptyTareG + shipment.weightG;
      return projectedGrossG <= spec.maxGrossG
        ? [{ kind: 'new_tare', tareModel, contentsType, ...spec, projectedGrossG, remainingAfterG: spec.maxGrossG - projectedGrossG }]
        : [];
    });
    const capacityOptions: CapacityOption[] = [
      ...existing.sort((a, b) => a.remainingAfterG - b.remainingAfterG || a.containerSpi.localeCompare(b.containerSpi)),
      ...fresh,
    ];
    const rejectedCapacities: RejectedCapacity[] = rejected.map(item => ({
      ...item,
      alternatives: structuredClone(capacityOptions),
    }));
    return { capacityOptions, rejectedCapacities };
  }

  function evaluate(input: EvaluateInput): EvaluateResult {
    const { shipment, selectedPair } = input;
    const eligibility = eligible(shipment);
    const pairs = eligibility.kind === 'eligible' ? routes(shipment) : [];
    const chosen = selectedPair ? pairs.find(pair => samePair(selectedPair, pair)) : pairs.length === 1 ? pairs[0] : undefined;
    const routing: EvaluateResult['routing'] = pairs.length > 1
      ? { kind: 'choose', pairs }
      : pairs[0] ? { kind: 'single', pair: pairs[0] }
        : { kind: 'none', checkFields: ['destination', 'classification'], reasonCode: shipment.classification === 'international' ? 'unclear_international_rule' : 'no_plan_match' };
    const { capacityOptions, rejectedCapacities } = chosen
      ? capacityAndRejections(shipment, chosen)
      : { capacityOptions: [], rejectedCapacities: [] };
    return {
      previewId: fingerprint([shipment, chosen, departure.id, catalogVersion, date]),
      spi: shipment.spi, eligibility, routing, capacityOptions, rejectedCapacities,
    };
  }

  function containerFor(spi: string, revision: number) {
    const container = containers.get(spi);
    if (!container) return invalid('containerSpi');
    if (container.departureId !== departure.id || departure.status !== 'active') {
      return fail({ code: 'departure_transferred', departureId: container.departureId, transferredAt: archive.get(container.departureId)?.transferredAt ?? time });
    }
    if (container.revision !== revision) return stale('container', revision, container.revision);
    return ok(container);
  }

  function reserveDocument(input: DocumentRenderInput) {
    documents.set(input.document.id, { summary: input.document, input: structuredClone(input), departureId: departure.id });
    return input.document;
  }

  function nextDocument(kind: 'label' | 'f23a', ownerId: string, snapshotId: string): DocumentSummary {
    const versions = [...documents.values()].map(d => d.summary).filter(d => d.kind === kind && d.ownerId === ownerId);
    const number = versions[0]?.number ?? (kind === 'label' ? ownerId : nextNumber());
    const version = versions.length + 1;
    return { id: `${kind}-${number}-v${version}`, number, version, generation: 'pending', current: true, kind, date, ownerId, snapshotId };
  }

  return {
    async getCatalogs() {
      return structuredClone({
        version: catalogVersion,
        departureId: departure.status === 'active' ? departure.id : null,
        directions,
        tareModels,
        manual: manualCatalog,
        transport: [
          { code: 'ground', label: 'Наземный' },
          { code: 'air', label: 'Воздушный' },
          { code: 'combined', label: 'Комбинированный' },
        ],
        ranks: [
          { code: 'none', label: 'Без разряда' },
          { code: 'government', label: 'Правительственное' },
          { code: 'military', label: 'Воинское' },
          { code: 'service', label: 'Служебное' },
          { code: 'judicial', label: 'Судебное' },
        ],
      });
    },
    async getContainerContents({ containerSpi, snapshotId }) {
      const current = containers.get(containerSpi);
      const historical = snapshotId || current?.snapshotId;
      const saved = historical ? closedContents.get(historical) : undefined;
      if (historical) {
        return saved?.container.spi === containerSpi
          ? structuredClone({ ...saved, transferred: archive.has(saved.container.departureId) })
          : undefined;
      }
      return current ? structuredClone(contentsOf(current)) : undefined;
    },
    createContainer: c => command('createContainer', c, () => {
      if (departure.id !== c.departureId) {
        return archive.has(c.departureId) ? stale('departure', c.departureId, departure.id) : invalid('departureId');
      }
      if (departure.status !== 'active') return transferredError();
      if (departure.revision !== c.expectedDepartureRevision) return stale('departure', c.expectedDepartureRevision, departure.revision);
      if (!c.pair || !directions.some(pair => samePair(pair, c.pair) && sameIds(pair.sourceRows.map(String), c.pair.sourceRows?.map(String) ?? []))) {
        return invalid('pair');
      }
      const model = tareModels.find(item => item.tareModel === c.tareModel && item.containerType === c.containerType);
      if (!model?.contentsTypes.includes(c.contentsType)) return invalid('tareModel', 'contentsType', 'containerType');
      if (!validNumber(c.tareNumber) || !validNumber(c.sealNumber)) return invalid('tareNumber', 'sealNumber');
      const missing = missingRequired(c, c.tareModel);
      if (missing.length) return invalid(...missing);
      const container = createOpen(c.pair, c.contentsType, c.tareModel, c.tareNumber, c.sealNumber);
      invalidateManifest();
      return ok({ container, departure: departureView() });
    }),
    updateContainerDetails: c => command('updateContainerDetails', c, () => {
      const result = containerFor(c.containerSpi, c.expectedRevision);
      if (!result.ok) return result;
      const container = result.data;
      if (container.status !== 'open') return fail({ code: 'incompatible_container', containerSpi: container.spi, reasons: ['status'] });
      const changes = c.changes;
      const keys = changes ? Object.keys(changes) : [];
      const hasUpdate = Boolean(changes && (changes.tareNumber !== undefined || changes.sealNumber !== undefined));
      if (!changes || !keys.length || !hasUpdate || keys.some(field => field !== 'tareNumber' && field !== 'sealNumber') ||
        !validNumber(changes.tareNumber) || !validNumber(changes.sealNumber)) return invalid('changes');
      const nextTare = changes.tareNumber !== undefined ? numberOrNull(changes.tareNumber) : container.tareNumber;
      const nextSeal = changes.sealNumber !== undefined ? numberOrNull(changes.sealNumber) : container.sealNumber;
      const missing = missingRequired({ tareNumber: nextTare, sealNumber: nextSeal }, container.tareModel);
      if (missing.length) return invalid(...missing);
      container.tareNumber = nextTare;
      container.sealNumber = nextSeal;
      container.revision++;
      return ok({ container, departure: departureView() });
    }),
    async getWorkspaceState() { return workspace(); },
    startDeparture: c => command('startDeparture', c, () => {
      if (departure.status === 'active') return invalid('activeDeparture');
      newDeparture();
      return ok(workspace());
    }),
    async lookup(rawSpi) {
      const spi = normalize(rawSpi);
      if (!validSpi(spi)) return { kind: 'invalid_format', reasonCode: spi ? 'unsupported_spi_mask' : 'empty_spi' };
      const member = memberships.get(spi);
      if (member) return { kind: 'already_assigned', spi, containerSpi: member.containerSpi, departureId: containers.get(member.containerSpi)!.departureId };
      if (spi === demoSpi.conflict) return { kind: 'source_conflict', spi, fields: ['sourcePermission'], allowedAction: 'retry_lookup' };
      if (spi === demoSpi.unavailableOnce && unavailable) {
        unavailable = false;
        return { kind: 'source_unavailable', spi, allowedAction: 'retry_lookup' };
      }
      const shipment = shipments.get(spi);
      if (!shipment) return { kind: 'not_found', spi, allowedAction: 'manual_entry' };
      if (spi === demoSpi.editableConflict) {
        return {
          kind: 'source_conflict',
          spi,
          fields: ['destination'],
          allowedAction: 'resolve_conflict',
          shipment: structuredClone(shipment),
          conflicts: structuredClone(editableConflicts),
        };
      }
      if (spi === demoSpi.missingField) {
        return {
          kind: 'found',
          shipment: structuredClone(shipment),
          issues: [{ field: 'destination', kind: 'missing', messageCode: 'missing_postal_index' }],
        };
      }
      return { kind: 'found', shipment: structuredClone(shipment), issues: [] };
    },
    async evaluate(input) { return structuredClone(evaluate(input)); },
    saveManual: c => command('saveManual', c, () => {
      if (c.spi === demoSpi.conflict) return fail({ code: 'not_eligible', spi: c.spi, eligibility: eligible({ ...c.shipment, spi: c.spi }) });
      if (!validSpi(c.spi) || c.spi !== c.shipment.spi || shipments.has(c.spi) || options.registeredSpis?.has(c.spi)) return invalid('spi');
      if (!c.permissionGrounds.operatorConfirmed) return invalid('permissionGrounds');
      const shipment: Shipment = {
        ...c.shipment, source: 'manual_entry', sourcePermission: 'allowed',
        sourceRevision: 'manual-v1', recordVersion: 1,
      };
      const eligibility = eligible(shipment);
      if (eligibility.kind === 'blocked') return fail({ code: 'not_eligible', spi: c.spi, eligibility });
      shipments.set(c.spi, structuredClone(shipment));
      return ok({ shipment });
    }),
    assign: c => command('assign', c, () => {
      if (departure.status !== 'active') return transferredError();
      const previous = memberships.get(c.shipment.spi);
      if (previous) return fail({ code: 'already_assigned', spi: previous.spi, containerSpi: previous.containerSpi, departureId: containers.get(previous.containerSpi)!.departureId });
      const preview = evaluate({ shipment: c.shipment, selectedPair: c.pair });
      if (preview.eligibility.kind === 'blocked') return fail({ code: 'not_eligible', spi: c.shipment.spi, eligibility: preview.eligibility });
      if (!shipments.has(c.shipment.spi)) return invalid('shipment');
      if (preview.previewId !== c.previewId) return stale('preview', c.previewId, preview.previewId);
      if (!routes(c.shipment).some(pair => samePair(pair, c.pair))) return invalid('pair');

      let container: ContainerView;
      const target = c.target;
      if (target.kind === 'existing') {
        const result = containerFor(target.containerSpi, target.expectedRevision);
        if (!result.ok) return result;
        container = result.data;
        const incompatibleReasons: Array<'office' | 'direction' | 'contents_type' | 'status'> = [
          ...(container.status !== 'open' ? ['status' as const] : []),
          ...(container.office !== c.shipment.office ? ['office' as const] : []),
          ...(container.containerDirection !== c.pair.containerDirection || container.manifestDirection !== c.pair.manifestDirection ? ['direction' as const] : []),
          ...(container.contentsType !== contentsFor(c.shipment) ? ['contents_type' as const] : []),
        ];
        if (incompatibleReasons.length) {
          return fail({ code: 'incompatible_container', containerSpi: container.spi, reasons: incompatibleReasons });
        }
        const gross = container.calculatedGrossG + c.shipment.weightG;
        if (gross > container.maxGrossG) return fail({ code: 'capacity_exceeded', maxGrossG: container.maxGrossG, expectedGrossG: gross, alternatives: preview.capacityOptions });
        if (!preview.capacityOptions.some(option => option.kind === 'existing' && option.containerSpi === container.spi)) {
          return invalid('target');
        }
      } else {
        const option = preview.capacityOptions.find(option => option.kind === 'new_tare' && option.tareModel === target.tareModel && option.containerType === target.containerType && option.contentsType === target.contentsType);
        if (!option) return invalid('target');
        if (!validNumber(target.tareNumber) || !validNumber(target.sealNumber)) return invalid('tareNumber', 'sealNumber');
        const missing = missingRequired(target, option.tareModel);
        if (missing.length) return invalid(...missing);
        container = createOpen(c.pair, option.contentsType, option.tareModel, target.tareNumber, target.sealNumber);
      }
      const membership = { spi: c.shipment.spi, containerSpi: container.spi, weightG: c.shipment.weightG, pair: structuredClone(c.pair), planVersion: catalogVersion, assignedAt: time };
      memberships.set(membership.spi, membership);
      shipments.set(membership.spi, structuredClone(c.shipment));
      syncContainer(container);
      invalidateManifest();
      return ok({ membership, container, departure: departureView() });
    }),
    remove: c => command('remove', c, () => {
      const result = containerFor(c.containerSpi, c.expectedRevision);
      if (!result.ok) return result;
      const container = result.data;
      if (container.status !== 'open' || memberships.get(c.spi)?.containerSpi !== container.spi) return invalid('containerSpi', 'spi');
      memberships.delete(c.spi);
      syncContainer(container);
      invalidateManifest();
      return ok({ container, departure: departureView() });
    }),
    move: c => command('move', c, () => {
      const source = containerFor(c.sourceContainerSpi, c.sourceExpectedRevision);
      if (!source.ok) return source;
      const target = containerFor(c.targetContainerSpi, c.targetExpectedRevision);
      if (!target.ok) return target;
      const a = source.data;
      const b = target.data;
      const item = memberships.get(c.spi);
      if (a.spi === b.spi || a.status !== 'open' || !item || item.containerSpi !== a.spi) return invalid('spi', 'sourceContainerSpi', 'targetContainerSpi');
      const reasons: Array<'status' | 'direction' | 'contents_type'> = [];
      if (b.status !== 'open') reasons.push('status');
      if (b.containerDirection !== a.containerDirection || b.manifestDirection !== a.manifestDirection) reasons.push('direction');
      if (b.contentsType !== a.contentsType) reasons.push('contents_type');
      if (reasons.length) return fail({ code: 'incompatible_container', containerSpi: b.spi, reasons });
      const gross = b.calculatedGrossG + item.weightG;
      if (gross > b.maxGrossG) return fail({ code: 'capacity_exceeded', maxGrossG: b.maxGrossG, expectedGrossG: gross, alternatives: [] });
      item.containerSpi = b.spi;
      syncContainer(a);
      syncContainer(b);
      invalidateManifest();
      return ok({ membership: item, sourceContainer: a, targetContainer: b, departure: departureView() });
    }),
    discardEmptyContainer: c => command('discardEmptyContainer', c, () => {
      const result = containerFor(c.containerSpi, c.expectedRevision);
      if (!result.ok) return result;
      const container = result.data;
      if (container.status !== 'open') return fail({ code: 'incompatible_container', containerSpi: container.spi, reasons: ['status'] });
      if (container.itemCount > 0 || [...memberships.values()].some(m => m.containerSpi === container.spi)) {
        return fail({ code: 'container_not_empty', containerSpi: container.spi, itemCount: container.itemCount });
      }
      containers.delete(container.spi);
      departure.containerSpis = departure.containerSpis.filter(spi => spi !== container.spi);
      invalidateManifest();
      return ok({ containerSpi: container.spi, discardedContainerSpi: container.spi, departure: departureView() });
    }),
    closeContainer: c => command('closeContainer', c, () => {
      const result = containerFor(c.containerSpi, c.expectedRevision);
      if (!result.ok) return result;
      const container = result.data;
      if (container.status !== 'open') return invalid('status');
      if (!container.itemCount) return fail({ code: 'container_empty', containerSpi: container.spi });
      const { tareModel, contentsType, containerType, tareNumber, sealNumber } = c.details;
      if (tareModel !== container.tareModel || contentsType !== container.contentsType || containerType !== container.containerType) return invalid('details');
      if (!validNumber(tareNumber) || !validNumber(sealNumber)) return invalid('tareNumber', 'sealNumber');
      const missing = missingRequired({ tareNumber, sealNumber }, container.tareModel);
      if (missing.length) return invalid(...missing);
      const measured = c.measuredGrossG;
      if (measured !== null && (!Number.isInteger(measured) || measured < container.calculatedGrossG || measured > container.maxGrossG)) {
        return fail({ code: 'measurement_out_of_range', minGrossG: container.calculatedGrossG, maxGrossG: container.maxGrossG, measuredGrossG: measured });
      }
      container.status = 'closed';
      container.revision++;
      container.snapshotId = `closure-${container.spi}-${container.revision}`;
      Object.assign(container, { tareNumber: numberOrNull(tareNumber), sealNumber: numberOrNull(sealNumber), measuredGrossG: measured });
      const snapshot: ClosedContainerSnapshot = {
        ...structuredClone(container), snapshotId: container.snapshotId, closedAt: time,
        documentGrossG: measured ?? container.calculatedGrossG, catalogVersion,
      };
      closures.set(container.spi, snapshot);
      closedContents.set(snapshot.snapshotId, structuredClone(contentsOf(snapshot)));
      invalidateManifest();
      const doc = nextDocument('label', container.spi, snapshot.snapshotId);
      const label = reserveDocument({ kind: 'label', document: doc, container: snapshot });
      return ok({ container: snapshot, label, departure: departureView() });
    }),
    reopenContainer: c => command('reopenContainer', c, () => {
      const result = containerFor(c.containerSpi, c.expectedRevision);
      if (!result.ok) return result;
      const container = result.data;
      if (container.status !== 'closed') return fail({ code: 'container_not_closed', containerSpi: container.spi, status: container.status });
      const ids = invalidateManifest();
      const label = currentDocs().find(d => d.kind === 'label' && d.ownerId === container.spi);
      if (label) { label.current = false; ids.push(label.id); }
      Object.assign(container, { status: 'open', revision: container.revision + 1, measuredGrossG: null, snapshotId: null });
      closures.delete(container.spi);
      return ok({ container, departure: departureView(), supersededDocumentIds: ids, reconciled: false });
    }),
    ensureManifest: c => command('ensureManifest', c, () => {
      if (c.departureId !== departure.id) return invalid('departureId');
      if (departure.status !== 'active') return transferredError();
      if (departure.revision !== c.expectedRevision) return stale('departure', c.expectedRevision, departure.revision);
      const empty = activeContainers().find(container => container.status === 'open' && container.itemCount === 0);
      if (empty) return fail({ code: 'container_empty', containerSpi: empty.spi });
      const open = activeContainers().find(container => container.status !== 'closed');
      if (open) return fail({ code: 'container_not_closed', containerSpi: open.spi, status: open.status });
      if (!departure.containerSpis.length) return invalid('containerSpis');
      const current = departure.currentManifestId ? documents.get(departure.currentManifestId) : undefined;
      if (current) return ok({ manifest: current.summary, departure: departureView() });
      const doc = nextDocument('f23a', departure.id, `manifest-snapshot-${departure.id}-${departure.revision}`);
      const manifest = reserveDocument({
        kind: 'f23a', document: doc, departure: departureView(), containers: activeContainers().map(c => closures.get(c.spi)!),
      });
      departure.currentManifestId = manifest.id;
      return ok({ manifest, departure: departureView() });
    }),
    generatePdf: c => command('generatePdf', c, async () => {
      const doc = documents.get(c.documentId);
      if (!doc) return fail({ code: 'document_not_found', documentId: c.documentId });
      if (doc.bytes) return ok({ document: doc.summary, retryable: false });
      if (!doc.summary.current) return invalid('documentId');
      try {
        if (pdfFailure) { pdfFailure = false; throw new Error('demo_pdf_failure'); }
        const bytes = await (options.renderPdf ?? placeholderPdf)(structuredClone(doc.input));
        if (!doc.summary.current) return invalid('documentId');
        doc.bytes ??= bytes.slice();
        doc.summary.generation = 'ready';
        doc.summary.failureReason = null;
      } catch {
        if (!doc.summary.current) return invalid('documentId');
        if (!doc.bytes) {
          doc.summary.generation = 'failed';
          doc.summary.failureReason = 'pdf_generation_failed';
        }
      }
      return ok({ document: doc.summary, retryable: doc.summary.generation === 'failed' });
    }),
    async getPdf(documentId) {
      const doc = documents.get(documentId);
      return doc?.bytes ? ok({ document: structuredClone(doc.summary), bytes: doc.bytes.slice(), mimeType: 'application/pdf' }) : fail({ code: 'document_not_found', documentId });
    },
    startPrint: c => command('startPrint', c, () => {
      const doc = documents.get(c.documentId);
      if (!doc?.bytes) return fail({ code: 'document_not_found', documentId: c.documentId });
      if (!doc.summary.current) return invalid('documentId');
      const attempt: PrintAttempt = { id: `attempt-${attempts.size + 1}`, documentId: c.documentId, attemptedAt: time, outcome: 'pending' };
      attempts.set(attempt.id, attempt);
      return ok({ attempt, document: doc.summary });
    }),
    recordPrintResult: c => command('recordPrintResult', c, () => {
      const attempt = attempts.get(c.attemptId);
      if (!attempt || attempt.outcome !== 'pending') return invalid('attemptId');
      attempt.outcome = c.outcome;
      attempt.failureReason = c.failureReason ?? null;
      const owner = documents.get(attempt.documentId)!.departureId;
      return ok({ attempt, departure: archive.get(owner) ?? departureView(), blockingReasons: archive.has(owner) ? [] : blockers() });
    }),
    confirmReconciliation: c => command('confirmReconciliation', c, () => {
      if (departure.id !== c.departureId) return invalid('departureId');
      if (departure.status !== 'active') return transferredError();
      if (departure.revision !== c.expectedRevision) return stale('departure', c.expectedRevision, departure.revision);
      const reasons = blockers().filter(reason => reason.code !== 'reconciliation_required');
      if (reasons.length) return fail({ code: 'not_ready_to_transfer', departureId: c.departureId, reasons });
      if (!sameIds(c.documentVersionIds, currentDocs().map(d => d.id))) return invalid('documentVersionIds');
      const expectedPlaces = departure.containerSpis.length;
      if (!Number.isSafeInteger(c.countedPlaces) || c.countedPlaces < 0) return invalid('countedPlaces');
      if (c.countedPlaces !== expectedPlaces) return fail({ code: 'count_mismatch', expectedPlaces, countedPlaces: c.countedPlaces });
      departure.reconciled = true;
      reconciledIds = [...c.documentVersionIds];
      return ok({ departure: departureView(), reconciledAt: time, countedPlaces: c.countedPlaces, documentVersionIds: [...reconciledIds] });
    }),
    transfer: c => command('transfer', c, () => {
      if (departure.id !== c.departureId) return invalid('departureId');
      if (departure.status !== 'active') return transferredError();
      if (departure.revision !== c.expectedRevision) return stale('departure', c.expectedRevision, departure.revision);
      const reasons = blockers();
      if (reasons.length) return fail({ code: 'not_ready_to_transfer', departureId: c.departureId, reasons });
      if (!sameIds(c.documentVersionIds, reconciledIds)) return invalid('documentVersionIds');
      departure.status = 'transferred';
      departure.transferredAt = time;
      archive.set(departure.id, structuredClone(departureView()));
      return ok({ departure: departureView(), snapshot: {
        departureId: departure.id, office, transferredAt: time, containerSpis: [...departure.containerSpis], documentVersionIds: [...reconciledIds],
      } });
    }),
    async searchArchive(query) {
      const entries = [...archive.values()].flatMap(departure => {
        const docs = departureDocuments(departure.id).map(d => d.summary);
        const snapshots = departure.containerSpis.map(spi => closures.get(spi)!);
        const hasContainerFilter = query.containerSpi || query.direction || query.itemSpi || query.tareNumber || query.sealNumber;
        if (query.departureId && query.departureId !== departure.id || query.dateFrom && query.dateFrom > date || query.dateTo && query.dateTo < date ||
          query.documentNumber && !docs.some(d => d.number === query.documentNumber)) return [];
        if (hasContainerFilter && !snapshots.some(c =>
          (!query.containerSpi || c.spi === query.containerSpi) &&
          (!query.direction || c.containerDirection === query.direction || c.manifestDirection === query.direction) &&
          (!query.itemSpi || c.itemSpis.includes(normalize(query.itemSpi))) &&
          (!query.tareNumber || c.tareNumber === query.tareNumber) &&
          (!query.sealNumber || c.sealNumber === query.sealNumber))) return [];
        return [{
          departure, containers: snapshots, documents: docs,
          printAttempts: [...attempts.values()].filter(a => docs.some(d => d.id === a.documentId)),
        }];
      });
      return structuredClone({ entries });
    },
  };
}
