import type { CloseContainerResult, EvaluateResult, LookupResult } from './types.ts';

/**
 * Пример 1 из §4: все шесть допустимых исходов lookup.
 * В UI используется одна запись за раз.
 */
export const mockLookupOutcomes: readonly LookupResult[] = [
  {
    kind: 'found',
    shipment: {
      spi: 'IN261116000001',
      origin: 'return',
      source: 'test_registry',
      sourcePermission: 'allowed',
      sourceRevision: 'registry-v1:A2',
      office: '114000',
      classification: 'domestic',
      kind: 'letter',
      group: 'PC',
      category: 'declared_value',
      rank: 'none',
      transport: 'ground',
      weightG: 19,
      destination: {
        postalIndex: '101760',
        countryCode: '643',
      },
      syntheticFields: ['sourcePermission', 'classification', 'rank', 'destination'],
    },
    issues: [],
  },
  {
    kind: 'invalid_format',
    reasonCode: 'unsupported_spi_mask',
  },
  {
    kind: 'not_found',
    spi: 'IN261116999999',
    allowedAction: 'manual_entry',
  },
  {
    kind: 'source_conflict',
    spi: 'IN261116000001',
    fields: ['sourcePermission'],
    allowedAction: 'retry_lookup',
  },
  {
    kind: 'source_unavailable',
    spi: 'IN261116000001',
    allowedAction: 'retry_lookup',
  },
  {
    kind: 'already_assigned',
    spi: 'IN261116000001',
    containerSpi: '2611301140000001',
    departureId: 'departure-1',
  },
];

/**
 * Пример 2 из §4: допуск принятого отправления с истёкшим хранением
 * и выбор из двух различных пар направлений до выбора пары.
 */
export const mockEvaluateTwoPairs: EvaluateResult = {
  previewId: 'mock-preview-219',
  spi: 'IN261116000219',
  eligibility: {
    kind: 'eligible',
    reasonCode: 'storage_expired',
    asOfDate: '2026-11-30',
  },
  routing: {
    kind: 'choose',
    pairs: [
      {
        containerDirection: '130211',
        manifestDirection: '130211',
        sourceRows: [2680],
      },
      {
        containerDirection: '108979',
        manifestDirection: '108979',
        sourceRows: [2709],
      },
    ],
  },
  capacityOptions: [],
  rejectedCapacities: [],
};

/**
 * Пример 3 из §4: неизменяемый снимок закрытой ёмкости,
 * зарезервированная версия ярлыка и состояние вывоза.
 */
export const mockCloseContainerResult: CloseContainerResult = {
  container: {
    spi: '2611301140000001',
    office: '114000',
    departureId: 'departure-1',
    revision: 3,
    snapshotId: 'closure-1',
    closedAt: '2026-11-30T09:12:00Z',
    containerDirection: '101761',
    manifestDirection: '108970',
    contentsType: 'registered',
    containerType: 'box',
    tareModel: 'box_standard',
    tareNumber: null,
    sealNumber: null,
    itemSpis: ['IN261116000001'],
    itemCount: 1,
    emptyTareG: 50,
    maxGrossG: 10000,
    calculatedGrossG: 69,
    measuredGrossG: null,
    documentGrossG: 69,
    catalogVersion: 'demo-v1',
  },
  label: {
    id: 'label-1-v1',
    number: '2611301140000001',
    version: 1,
    generation: 'pending',
    current: true,
  },
  departure: {
    id: 'departure-1',
    status: 'active',
    revision: 4,
    containerSpis: ['2611301140000001'],
    currentManifestId: null,
    readyToTransfer: false,
  },
};
