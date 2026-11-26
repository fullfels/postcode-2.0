import type { FieldConflict, LookupResult, Shipment, ShipmentIssue } from '../contracts/types.ts';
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

type SourceLookup = Extract<LookupResult, { kind: 'found' | 'not_found' | 'source_conflict' | 'source_unavailable' }>;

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

const issue = (field: ShipmentIssue['field'], messageCode: string): ShipmentIssue => ({ field, kind: 'missing', messageCode });

export function createRegistrySource(registry: RegistryCatalog, demo: DemoCatalog) {
  const records = new Map(registry.records.map(record => [record.spi, record]));
  const fixtures = new Map<string, SourceLookup>();
  const unavailable = new Set<string>();

  for (const [spi, scenario] of Object.entries(demo.scenarios)) {
    if (scenario.action === 'source_permission_conflict' || scenario.action === 'not_found') {
      if (records.has(spi)) throw new Error('Демо-ШИ совпал с записью базы: ' + spi);
      if (scenario.action === 'source_permission_conflict') {
        fixtures.set(spi, { kind: 'source_conflict', spi, fields: ['sourcePermission'], allowedAction: 'retry_lookup' });
      }
      continue;
    }
    if (!('postalIndex' in scenario)) throw new Error('Нет сценария сверки для ШИ ' + spi);
    if (scenario.templateSpi && records.has(spi)) throw new Error('Синтетический ШИ совпал с записью базы: ' + spi);
    const record = records.get(scenario.templateSpi ?? spi);
    const base = record && materialize(record, demo);
    if (!base || base.weightG <= 0) throw new Error('Неподдерживаемая контрольная запись ' + spi);

    const syntheticFields: Shipment['syntheticFields'] = scenario.templateSpi
      ? ['origin', 'office', 'sourcePermission', 'classification', 'kind', 'group', 'category', 'rank', 'transport', 'weightG', 'destination']
      : ['office', 'sourcePermission', 'classification', 'rank', 'destination'];
    if (scenario.storage) syntheticFields.push('storage');
    const shipment: Shipment = {
      ...base, spi,
      sourceRevision: scenario.templateSpi ? demo.version : registry.source.version + ':row-' + record.sourceRow + '+' + demo.version,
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
    if (!shipment) return { kind: 'source_unavailable', spi, allowedAction: 'retry_lookup' };

    shipment.sourceRevision = registry.source.version + ':row-' + record.sourceRow;
    const issues = [
      issue('sourcePermission', 'missing_source_permission'), issue('classification', 'missing_classification'),
      issue('rank', 'missing_rank'), issue('destination', 'missing_destination'),
    ];
    if (shipment.origin === 'accepted') issues.push(issue('storage', 'missing_storage'));
    if (shipment.weightG <= 0) issues.push({ field: 'weightG', kind: 'invalid', messageCode: 'invalid_weight' });
    return { kind: 'found', shipment, issues };
  }

  return {
    records,
    current,
    lookup(spi: string): SourceLookup {
      return unavailable.delete(spi) ? { kind: 'source_unavailable', spi, allowedAction: 'retry_lookup' } : current(spi);
    },
  };
}

export type RegistrySource = ReturnType<typeof createRegistrySource>;
