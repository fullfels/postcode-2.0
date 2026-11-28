import type {
  FieldConflict, LookupResult, Shipment, ShipmentIssue, UnsupportedRecordIssue,
} from '../contracts/types.ts';
import type { RegistryCatalog, RegistryRecord } from '../domain/catalog.ts';

type Scenario = {
  action: 'found' | 'unavailable_once' | 'editable_conflict' | 'missing_field';
  templateSpi?: string;
  postalIndex: string | null;
  origin?: Shipment['origin'];
  storage?: Shipment['storage'];
  weightG?: number;
} | { action: 'source_permission_conflict' | 'not_found' };

export interface DemoCatalog {
  version: string;
  office: string;
  asOfDate: string;
  timeZone: string;
  defaults: Pick<Shipment, 'classification' | 'rank' | 'sourcePermission'> & { countryCode: string };
  scenarios: Record<string, Scenario>;
}

const cardKinds: readonly string[] = ['letter', 'letter_1class', 'banderol', 'parcel', 'ems', 'courier_online'];
const cardCategories: readonly string[] = ['simple', 'registered', 'declared_value', 'ordinary', 'cash_on_delivery'];
const cardTransport: readonly string[] = ['ground', 'air', 'combined'];

export function isShipmentKind(kind: string): kind is Shipment['kind'] {
  return cardKinds.includes(kind);
}

export function isCategory(category: string): category is Shipment['category'] {
  return cardCategories.includes(category);
}

export function isTransport(transport: string): transport is Shipment['transport'] {
  return cardTransport.includes(transport);
}

const destinationConflict = {
  field: 'destination',
  messageCode: 'conflicting_destination_index',
  options: [
    { sourceLabel: 'Реестр ОПС (строка 4781)', value: { postalIndex: '101760', countryCode: '643' } },
    { sourceLabel: 'Адресная сверка (строка 4774)', value: { postalIndex: '140000', countryCode: '643' } },
  ],
} satisfies FieldConflict;

type SourceLookup = Extract<LookupResult, { kind: 'found' | 'not_found' | 'source_conflict' | 'source_unavailable' | 'unsupported_record' }>;

function materialize(record: RegistryRecord, demo: DemoCatalog): Shipment | undefined {
  if (!isShipmentKind(record.kind) || !record.group || !isCategory(record.category) || !isTransport(record.transport)) return;
  return {
    spi: record.spi, source: 'test_registry', sourceRevision: '',
    office: demo.office, origin: record.origin, kind: record.kind, group: record.group,
    category: record.category, transport: record.transport, weightG: record.weightG,
    classification: demo.defaults.classification, rank: demo.defaults.rank, sourcePermission: 'unknown',
    destination: { postalIndex: null, countryCode: null }, syntheticFields: [],
  };
}

type BasicShipmentIssue = Extract<ShipmentIssue, { kind: 'missing' | 'invalid' }>;

const issue = (field: BasicShipmentIssue['field'], messageCode: string): BasicShipmentIssue => ({
  field, kind: 'missing', messageCode,
});

function registrationIssues(origin: RegistryRecord['origin'], weightG: number): BasicShipmentIssue[] {
  const issues: BasicShipmentIssue[] = [
    issue('sourcePermission', 'missing_source_permission'), issue('classification', 'missing_classification'),
    issue('rank', 'missing_rank'), issue('destination', 'missing_destination'),
  ];
  if (origin === 'accepted') issues.push(issue('storage', 'missing_storage'));
  if (weightG <= 0) issues.push({ field: 'weightG', kind: 'invalid', messageCode: 'invalid_weight' });
  return issues;
}

function unsupportedRecord(record: RegistryRecord): Extract<SourceLookup, { kind: 'unsupported_record' }> {
  const issues: UnsupportedRecordIssue[] = [];
  if (!isShipmentKind(record.kind)) {
    issues.push({ field: 'kind', kind: 'unsupported', messageCode: 'unsupported_kind', actualValue: record.kindLabel || record.kind });
  }
  if (!record.group) {
    issues.push({ field: 'group', kind: 'missing', messageCode: 'missing_mail_group', actualValue: null });
  }
  if (!isCategory(record.category)) {
    issues.push({ field: 'category', kind: 'unsupported', messageCode: 'unsupported_category', actualValue: record.category });
  }
  if (!isTransport(record.transport)) {
    issues.push({ field: 'transport', kind: 'unsupported', messageCode: 'unsupported_transport', actualValue: record.transport });
  }
  for (const item of registrationIssues(record.origin, record.weightG)) {
    issues.push(item.kind === 'invalid' ? { ...item, actualValue: record.weightG } : item);
  }
  return {
    kind: 'unsupported_record',
    spi: record.spi,
    sourceRow: record.sourceRow,
    origin: record.origin,
    kindLabel: record.kindLabel,
    group: record.group,
    category: record.category,
    transport: record.transport,
    weightG: record.weightG,
    issues,
    allowedAction: 'none',
  };
}

export interface RegistrySource {
  records: Map<string, RegistryRecord>;
  current(spi: string): SourceLookup;
  lookup(spi: string): SourceLookup;
  forHistoricalDemo(demo: DemoCatalog): RegistrySource;
}

export function createRegistrySource(registry: RegistryCatalog, demo: DemoCatalog): RegistrySource {
  const records = new Map(registry.records.map(record => [record.spi, record]));
  return sourceWithDemo(records, registry.source.version, demo);
}

function sourceWithDemo(
  records: RegistrySource['records'], registryVersion: string, demo: DemoCatalog, historical = false,
): RegistrySource {
  const fixtures = new Map<string, SourceLookup>();
  const unavailable = new Set<string>();

  function unavailableFixture(spi: string, reason: string) {
    if (!historical) throw new Error(reason + spi);
    fixtures.set(spi, { kind: 'source_unavailable', spi, allowedAction: 'retry_lookup' });
  }

  for (const [spi, scenario] of Object.entries(demo.scenarios)) {
    if (scenario.action === 'source_permission_conflict' || scenario.action === 'not_found') {
      if (records.has(spi)) {
        unavailableFixture(spi, 'Демо-ШИ совпал с записью базы: ');
        continue;
      }
      if (scenario.action === 'source_permission_conflict') {
        fixtures.set(spi, { kind: 'source_conflict', spi, fields: ['sourcePermission'], allowedAction: 'retry_lookup' });
      }
      continue;
    }
    if (!('postalIndex' in scenario)) throw new Error('Нет сценария сверки для ШИ ' + spi);
    if (scenario.templateSpi && records.has(spi)) {
      unavailableFixture(spi, 'Синтетический ШИ совпал с записью базы: ');
      continue;
    }
    const record = records.get(scenario.templateSpi ?? spi);
    const base = record && materialize(record, demo);
    if (!base || base.weightG <= 0) {
      unavailableFixture(spi, 'Неподдерживаемая контрольная запись ');
      continue;
    }

    const syntheticFields: Shipment['syntheticFields'] = scenario.templateSpi
      ? ['origin', 'office', 'sourcePermission', 'classification', 'kind', 'group', 'category', 'rank', 'transport', 'weightG', 'destination']
      : ['office', 'sourcePermission', 'classification', 'rank', 'destination'];
    if (scenario.storage) syntheticFields.push('storage');
    const shipment: Shipment = {
      ...base, spi,
      sourceRevision: scenario.templateSpi ? demo.version : registryVersion + ':row-' + record.sourceRow + '+' + demo.version,
      origin: scenario.origin ?? base.origin,
      weightG: scenario.weightG ?? base.weightG,
      sourcePermission: demo.defaults.sourcePermission,
      destination: { postalIndex: scenario.postalIndex, countryCode: demo.defaults.countryCode },
      ...(scenario.storage ? { storage: scenario.storage } : {}),
      syntheticFields,
    };
    if (scenario.action === 'editable_conflict') {
      fixtures.set(spi, {
        kind: 'source_conflict', spi, fields: ['destination'], allowedAction: 'resolve_conflict',
        shipment, conflicts: [destinationConflict],
      });
    } else {
      fixtures.set(spi, {
        kind: 'found', shipment, issues: scenario.action === 'missing_field' ? [issue('destination', 'missing_postal_index')] : [],
      });
    }
    if (scenario.action === 'unavailable_once') unavailable.add(spi);
  }

  function current(spi: string): SourceLookup {
    const fixture = fixtures.get(spi);
    if (fixture) return fixture;
    const record = records.get(spi);
    if (!record) return { kind: 'not_found', spi, allowedAction: 'manual_entry' };
    const shipment = materialize(record, demo);
    if (!shipment) return unsupportedRecord(record);

    shipment.sourceRevision = registryVersion + ':row-' + record.sourceRow;
    return { kind: 'found', shipment, issues: registrationIssues(record.origin, shipment.weightG) };
  }

  return {
    records,
    current,
    forHistoricalDemo(demo) {
      return sourceWithDemo(records, registryVersion, demo, true);
    },
    lookup(spi: string): SourceLookup {
      return unavailable.delete(spi) ? { kind: 'source_unavailable', spi, allowedAction: 'retry_lookup' } : current(spi);
    },
  };
}
