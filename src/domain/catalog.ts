import type { ContainerView, ContentsType, DirectionPair, MailGroup, Origin, PostalCatalogs, Shipment, TareModel } from '../contracts/index.ts';

export interface SourceVersion {
  file: string;
  sha256: string;
  version: string;
  sheet?: string;
}

export interface RegistryRecord {
  spi: string;
  sourceRow: number;
  kind: string;
  kindLabel: string;
  group: MailGroup | null;
  weightG: number;
  abbreviation: string;
  category: string;
  transport: string;
  origin: Origin;
}

export interface RegistryCatalog {
  source: SourceVersion;
  records: RegistryRecord[];
}

interface PlanRule {
  sourceRow: number;
  office: string;
  classification: 'domestic' | 'international';
  kind: string;
  category: string;
  rank: string;
  transport: string;
  countries: string[] | null;
  indexSet: number;
  containerDirection: string;
  manifestDirection: string;
}

export interface PlanCatalog {
  source: SourceVersion;
  rules: PlanRule[];
  indexSets: { singles: string[]; ranges: [string, string][] }[];
}

export type TareNumberRequirement = 'required' | 'optional' | 'unconfirmed';

export interface TareCatalog {
  source: SourceVersion;
  demoContentsTypeByGroup: Record<MailGroup, ContentsType>;
  shipmentKinds: { kind: string; group: MailGroup }[];
  tareNumberRequirement?: TareNumberRequirement;
  sealRequirement?: TareNumberRequirement;
  models: Record<TareModel, Pick<ContainerView, 'containerType' | 'emptyTareG' | 'maxGrossG'> & {
    name: string;
    groups: MailGroup[];
    requiresTareNumber?: boolean;
    requiresSealNumber?: boolean;
  }>;
}

export function tareRequirements(tare: TareCatalog, tareModel: TareModel) {
  const model = tare.models[tareModel];
  return {
    requiresTareNumber: model?.requiresTareNumber ?? tare.tareNumberRequirement === 'required',
    requiresSealNumber: model?.requiresSealNumber ?? tare.sealRequirement === 'required',
  };
}

export function findDomesticRoutes(plan: PlanCatalog, shipment: Shipment): DirectionPair[] {
  const { postalIndex, countryCode } = shipment.destination;
  if (shipment.classification !== 'domestic' || !postalIndex || !/^[0-9]{6}$/.test(postalIndex)) return [];

  const pairs = new Map<string, DirectionPair>();
  for (const rule of plan.rules) {
    if (rule.office !== shipment.office || rule.classification !== shipment.classification ||
        rule.kind !== shipment.kind || rule.category !== shipment.category ||
        rule.rank !== shipment.rank || rule.transport !== shipment.transport) continue;
    if (countryCode && rule.countries?.length && !rule.countries.includes(countryCode)) continue;
    const indices = plan.indexSets[rule.indexSet];
    if (!indices || (!indices.singles.includes(postalIndex) &&
        !indices.ranges.some(([start, end]) => start <= postalIndex && postalIndex <= end))) continue;
    const { containerDirection, manifestDirection, sourceRow } = rule;
    const id = containerDirection + '/' + manifestDirection;
    let pair = pairs.get(id);
    if (!pair) {
      pair = { containerDirection, manifestDirection, sourceRows: [] };
      pairs.set(id, pair);
    }
    pair.sourceRows.push(sourceRow);
  }
  return [...pairs.values()];
}

export const manualCatalog = {
  origin: [{ code: 'return', label: 'Возвращаемое' }, { code: 'redirect', label: 'Досылаемое' }],
  kind: [{ code: 'letter', label: 'Письмо' }, { code: 'banderol', label: 'Бандероль' }],
  category: [{ code: 'declared_value', label: 'С объявленной ценностью' }],
  countryCode: [{ code: '643', label: 'Россия · 643' }],
  basisCode: [{ code: 'synthetic_demo_confirmation', label: 'Подтверждение оператора (демо)' }],
} satisfies PostalCatalogs['manual'];

export function officeDirections(plan: PlanCatalog, office: string): DirectionPair[] {
  const pairs = new Map<string, DirectionPair>();
  for (const rule of plan.rules) {
    if (rule.office !== office || rule.classification !== 'domestic') continue;
    const { containerDirection, manifestDirection, sourceRow } = rule;
    const key = containerDirection + '/' + manifestDirection;
    const pair = pairs.get(key);
    if (pair) pair.sourceRows.push(sourceRow);
    else pairs.set(key, { containerDirection, manifestDirection, sourceRows: [sourceRow] });
  }
  return [...pairs.values()];
}

export function allowedContents(tare: TareCatalog, model: TareModel): ContentsType[] {
  const groups = tare.models[model]?.groups ?? [];
  return [...new Set(groups.filter(group => model !== 'bag_standard_32kg' || group === 'EMS')
    .map(group => tare.demoContentsTypeByGroup[group]))];
}
