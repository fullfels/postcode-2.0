import {
  mockCloseContainerResult,
  mockEvaluateTwoPairs,
  mockLookupOutcomes,
  type LookupResult,
  type PostalService,
} from './index.ts';

function assertEqual<T>(actual: T, expected: T, label: string): void {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${String(expected)}, got ${String(actual)}`);
  }
}

function assertDeepEqual(actual: unknown, expected: unknown, label: string): void {
  const actualJson = JSON.stringify(actual);
  const expectedJson = JSON.stringify(expected);
  if (actualJson !== expectedJson) {
    throw new Error(`${label}: expected ${expectedJson}, got ${actualJson}`);
  }
}

function assertNever(value: never): never {
  throw new Error(`Unexpected variant: ${JSON.stringify(value)}`);
}

function describeLookupKind(result: LookupResult): LookupResult['kind'] {
  switch (result.kind) {
    case 'found':
      assertEqual(result.shipment.spi, 'IN261116000001', 'found.spi');
      assertEqual(result.shipment.weightG, 19, 'found.weightG');
      return result.kind;
    case 'invalid_format':
      assertEqual(result.reasonCode, 'unsupported_spi_mask', 'invalid_format.reasonCode');
      return result.kind;
    case 'not_found':
      assertEqual(result.allowedAction, 'manual_entry', 'not_found.allowedAction');
      return result.kind;
    case 'source_conflict':
      if (result.allowedAction === 'retry_lookup') {
        assertDeepEqual(result.fields, ['sourcePermission'], 'source_conflict.fields');
      } else {
        assertEqual(result.conflicts.length > 0, true, 'source_conflict.conflicts');
      }
      return result.kind;
    case 'source_unavailable':
      assertEqual(result.allowedAction, 'retry_lookup', 'source_unavailable.allowedAction');
      return result.kind;
    case 'already_assigned':
      assertEqual(result.containerSpi, '2611301140000001', 'already_assigned.containerSpi');
      return result.kind;
    case 'unsupported_record':
      assertEqual(result.allowedAction, 'none', 'unsupported_record.allowedAction');
      assertEqual(result.issues.length > 0, true, 'unsupported_record.issues');
      return result.kind;
    default:
      return assertNever(result);
  }
}

// 1. Проверка шести исходов lookup
assertEqual(mockLookupOutcomes.length, 6, 'mockLookupOutcomes.length');
const observedKinds = mockLookupOutcomes.map(describeLookupKind);
assertDeepEqual(
  observedKinds,
  ['found', 'invalid_format', 'not_found', 'source_conflict', 'source_unavailable', 'already_assigned'],
  'lookupKinds',
);

// 2. Проверка ответа evaluate с двумя парами направлений
assertEqual(mockEvaluateTwoPairs.previewId, 'mock-preview-219', 'evaluate.previewId');
assertEqual(mockEvaluateTwoPairs.eligibility.kind, 'eligible', 'evaluate.eligibility.kind');
assertEqual(mockEvaluateTwoPairs.routing.kind, 'choose', 'evaluate.routing.kind');
if (mockEvaluateTwoPairs.routing.kind === 'choose') {
  assertEqual(mockEvaluateTwoPairs.routing.pairs.length, 2, 'evaluate.routing.pairs.length');
  assertDeepEqual(
    mockEvaluateTwoPairs.routing.pairs.map((p) => `${p.containerDirection}/${p.manifestDirection}`),
    ['130211/130211', '108979/108979'],
    'evaluate.routing.pairs',
  );
}
assertDeepEqual(mockEvaluateTwoPairs.capacityOptions, [], 'evaluate.capacityOptions');
assertDeepEqual(mockEvaluateTwoPairs.rejectedCapacities, [], 'evaluate.rejectedCapacities');

// 3. Проверка снимка closeContainer с версией ярлыка
assertEqual(mockCloseContainerResult.container.snapshotId, 'closure-1', 'close.snapshotId');
assertEqual(mockCloseContainerResult.container.calculatedGrossG, 69, 'close.calculatedGrossG');
assertEqual(mockCloseContainerResult.container.documentGrossG, 69, 'close.documentGrossG');
assertEqual(mockCloseContainerResult.label.id, 'label-1-v1', 'close.label.id');
assertEqual(mockCloseContainerResult.label.version, 1, 'close.label.version');
assertEqual(mockCloseContainerResult.label.generation, 'pending', 'close.label.generation');
assertEqual(mockCloseContainerResult.label.current, true, 'close.label.current');
assertEqual(mockCloseContainerResult.departure.readyToTransfer, false, 'close.departure.readyToTransfer');

// Компиляционная проверка совместимости сигнатур интерфейса PostalService
const _contractSignatureCheck: Pick<PostalService, 'lookup' | 'evaluate' | 'closeContainer'> = {
  async lookup(rawSpi) {
    const match = mockLookupOutcomes.find((item) => 'spi' in item && item.spi === rawSpi);
    return match ?? mockLookupOutcomes[0]!;
  },
  async evaluate() {
    return mockEvaluateTwoPairs;
  },
  async closeContainer() {
    return { ok: true, data: mockCloseContainerResult };
  },
};

void _contractSignatureCheck;
console.log(
  JSON.stringify({
    lookupKinds: observedKinds,
    evaluateRoutingKind: mockEvaluateTwoPairs.routing.kind,
    evaluatePairsCount:
      mockEvaluateTwoPairs.routing.kind === 'choose'
        ? mockEvaluateTwoPairs.routing.pairs.length
        : 0,
    closeContainerLabelId: mockCloseContainerResult.label.id,
    closeContainerLabelVersion: mockCloseContainerResult.label.version,
  }),
);
