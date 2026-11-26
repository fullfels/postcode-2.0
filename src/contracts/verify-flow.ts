import {
  createMockPostalService, demoSpi,
  type AssignTarget, type CommandResult, type ContainerView, type DocumentSummary, type Shipment,
} from './index.ts';

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function get<T>(result: CommandResult<T>): T {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.data;
}

const service = createMockPostalService({ failFirstPdf: true });
let sequence = 0;
const id = () => ({ commandId: `check-${++sequence}` });

async function found(spi: string, postal = service) {
  const result = await postal.lookup(spi);
  check(result.kind === 'found', `Lookup failed for ${spi}`);
  return result;
}

async function assignNew(shipment: Shipment, tareModel = 'box_standard', postal = service) {
  const preview = await postal.evaluate({ shipment });
  check(preview.routing.kind === 'single', 'Expected one route');
  const option = preview.capacityOptions.find(o => o.kind === 'new_tare' && o.tareModel === tareModel);
  check(option?.kind === 'new_tare', 'Expected matching new tare');
  const target: AssignTarget = {
    kind: 'new', containerType: option.containerType, tareModel: option.tareModel, contentsType: option.contentsType,
  };
  const command = { ...id(), shipment, previewId: preview.previewId, pair: preview.routing.pair, target };
  const result = get(await postal.assign(command));
  check(get(await postal.assign(command)).membership.containerSpi === result.container.spi, 'Duplicate command');
  return result.container;
}

async function close(c: ContainerView, postal = service) {
  return get(await postal.closeContainer({
    ...id(), containerSpi: c.spi, expectedRevision: c.revision,
    details: {
      contentsType: c.contentsType, containerType: c.containerType, tareModel: c.tareModel,
      tareNumber: 'T-01', sealNumber: 'P-01',
    },
    measuredGrossG: null,
  }));
}

async function buildManifest() {
  const { departure } = await service.getWorkspaceState();
  check(departure, 'Expected active departure');
  return get(await service.ensureManifest({ ...id(), departureId: departure.id, expectedRevision: departure.revision })).manifest;
}

async function print(doc: DocumentSummary, outcome: 'confirmed' | 'failed') {
  const printAction = get(await service.startPrint({ ...id(), documentId: doc.id }));
  const result = get(await service.recordPrintResult({ ...id(), attemptId: printAction.attempt.id, outcome }));
  check(result.attempt.outcome === outcome, 'Print result was not recorded');
}

// 1. Базовые исходы поиска, ручной ввод, маршрутизация и блокировка разрешения источника
check((await service.lookup('invalid')).kind === 'invalid_format', 'Invalid barcode');

const sourceConflict = await service.lookup(demoSpi.conflict);
check(
  sourceConflict.kind === 'source_conflict' &&
    sourceConflict.allowedAction === 'retry_lookup' &&
    sourceConflict.fields.includes('sourcePermission'),
  'Expected retry-only sourcePermission conflict',
);
check((await service.lookup(demoSpi.conflict)).kind === 'source_conflict', 'Retry still reports source_conflict');

check((await service.lookup(demoSpi.unavailableOnce)).kind === 'source_unavailable', 'Source outage');
await found(demoSpi.unavailableOnce);
check((await service.lookup(demoSpi.missing)).kind === 'not_found', 'Missing SPI');

const base = (await found(demoSpi.returned)).shipment;
const blockedConflictEval = await service.evaluate({
  shipment: { ...base, spi: demoSpi.conflict, sourcePermission: 'allowed' },
});
check(
  blockedConflictEval.eligibility.kind === 'blocked' &&
    blockedConflictEval.eligibility.reasonCode === 'source_permission_conflict' &&
    !blockedConflictEval.capacityOptions.length,
  'Source permission conflict must stay blocked on evaluate',
);
const blockedManual = await service.saveManual({
  ...id(), spi: demoSpi.conflict, shipment: { ...base, spi: demoSpi.conflict },
  permissionGrounds: { operatorConfirmed: true, basisCode: 'synthetic_demo_confirmation' },
});
check(
  !blockedManual.ok && blockedManual.error.code === 'not_eligible' &&
    blockedManual.error.eligibility.reasonCode === 'source_permission_conflict',
  'Source conflict must block saveManual',
);
const blockedAssign = await service.assign({
  ...id(),
  shipment: { ...base, spi: demoSpi.conflict, sourcePermission: 'allowed' },
  previewId: blockedConflictEval.previewId,
  pair: { containerDirection: '101761', manifestDirection: '108970', sourceRows: [4781] },
  target: { kind: 'new', containerType: 'box', tareModel: 'box_standard', contentsType: 'registered' },
});
check(
  !blockedAssign.ok && blockedAssign.error.code === 'not_eligible' &&
    blockedAssign.error.eligibility.reasonCode === 'source_permission_conflict',
  'Source conflict must block assign',
);
check((await service.getWorkspaceState()).containers.length === 0, 'Blocked commands must leave the departure empty');
check((await service.lookup(demoSpi.conflict)).kind === 'source_conflict', 'Blocked commands must preserve the source conflict');

const manual = get(await service.saveManual({
  ...id(), spi: demoSpi.missing, shipment: { ...base, spi: demoSpi.missing },
  permissionGrounds: { operatorConfirmed: true, basisCode: 'synthetic_demo_confirmation' },
}));
check(manual.shipment.source === 'manual_entry', 'Manual source');

// 2. Исправляемый конфликт с вариантами значений и повторной сверкой
const editable = await service.lookup(demoSpi.editableConflict);
check(
  editable.kind === 'source_conflict' &&
    editable.allowedAction === 'resolve_conflict' &&
    editable.conflicts.length === 1 &&
    editable.conflicts[0]?.field === 'destination' &&
    editable.conflicts[0].options.length === 2,
  'Expected resolvable conflict with field options',
);
const beforeConflictEdit = await service.evaluate({ shipment: editable.shipment });
check(
  beforeConflictEdit.eligibility.kind === 'blocked' &&
    beforeConflictEdit.eligibility.reasonCode === 'field_conflict' &&
    beforeConflictEdit.eligibility.blockingFields?.includes('destination'),
  'Unresolved field conflict must block eligibility',
);
const conflictOpt1 = editable.conflicts[0].options[0]!;
const conflictOpt2 = editable.conflicts[0].options[1]!;
const resolvedPreview1 = await service.evaluate({
  shipment: { ...editable.shipment, destination: conflictOpt1.value },
});
const resolvedPreview2 = await service.evaluate({
  shipment: { ...editable.shipment, destination: conflictOpt2.value },
});
check(
  resolvedPreview1.eligibility.kind === 'eligible' &&
    resolvedPreview1.routing.kind === 'single' &&
    resolvedPreview1.routing.pair.containerDirection === '101761' &&
    resolvedPreview2.eligibility.kind === 'eligible' &&
    resolvedPreview2.routing.kind === 'single' &&
    resolvedPreview2.routing.pair.containerDirection === '108980' &&
    beforeConflictEdit.previewId !== resolvedPreview1.previewId &&
    resolvedPreview1.previewId !== resolvedPreview2.previewId,
  'Resolving editable conflict must produce updated evaluate results',
);

// 3. Опубликованная запись с недостающим полем и повторной сверкой
const missingFieldLookup = await found(demoSpi.missingField);
check(
  missingFieldLookup.issues.some(issue => issue.field === 'destination' && issue.kind === 'missing'),
  'Expected missing destination issue',
);
const beforeMissingFix = await service.evaluate({ shipment: missingFieldLookup.shipment });
check(
  beforeMissingFix.eligibility.kind === 'blocked' &&
    beforeMissingFix.eligibility.reasonCode === 'missing_required_fields' &&
    beforeMissingFix.eligibility.blockingFields?.includes('destination'),
  'Missing field must block eligibility',
);
const resolvedMissingShipment: Shipment = {
  ...missingFieldLookup.shipment,
  destination: { postalIndex: '101760', countryCode: '643' },
};
const afterMissingFix = await service.evaluate({ shipment: resolvedMissingShipment });
check(
  afterMissingFix.eligibility.kind === 'eligible' &&
    afterMissingFix.routing.kind === 'single' &&
    afterMissingFix.routing.pair.containerDirection === '101761' &&
    afterMissingFix.previewId !== beforeMissingFix.previewId &&
    afterMissingFix.capacityOptions.length > 0,
  'Filling missing destination must unblock evaluate',
);

// 4. Маршрутизация с двумя парами, действующий срок хранения, отсутствие маршрута
const twoRoutesShipment = (await found(demoSpi.twoRoutes)).shipment;
const routed = await service.evaluate({ shipment: twoRoutesShipment });
check(routed.routing.kind === 'choose' && routed.routing.pairs.length === 2 && !routed.capacityOptions.length, 'Route selection');
const choice = routed.routing.pairs[0];
check(choice, 'Missing route option');
check((await service.evaluate({ shipment: twoRoutesShipment, selectedPair: choice })).capacityOptions.length, 'No capacity after selection');
check((await service.evaluate({ shipment: (await found(demoSpi.activeStorage)).shipment })).eligibility.kind === 'blocked', 'Active storage');
check((await service.evaluate({ shipment: (await found(demoSpi.noRoute)).shipment })).routing.kind === 'none', 'Missing route');

// 5. Отклонение ёмкости при переполнении в evaluate (9 950 -> 10 050 г) и в assign
const first = await assignNew((await found(demoSpi.heavy)).shipment);
const overflowItem = (await found(demoSpi.overflow)).shipment;
const overflowPreview = await service.evaluate({ shipment: overflowItem });
check(overflowPreview.routing.kind === 'single', 'Expected overflow route');
const rejectedBox = overflowPreview.rejectedCapacities.find(
  item => item.containerSpi === first.spi,
);
check(
  rejectedBox?.reasonCode === 'capacity_exceeded' &&
    rejectedBox.currentGrossG === 9950 &&
    rejectedBox.expectedGrossG === 10050 &&
    rejectedBox.maxGrossG === 10000 &&
    rejectedBox.alternatives.length > 0 &&
    !rejectedBox.alternatives.some(opt => opt.kind === 'existing' && opt.containerSpi === first.spi),
  'Evaluate did not report typed overflow rejection 9950 -> 10050 g with alternatives',
);
const overflow = await service.assign({
  ...id(), shipment: overflowItem, previewId: overflowPreview.previewId, pair: overflowPreview.routing.pair,
  target: { kind: 'existing', containerSpi: first.spi, expectedRevision: first.revision },
});
check(!overflow.ok && overflow.error.code === 'capacity_exceeded' && overflow.error.expectedGrossG === 10050, 'Overflow not reported on assign');

// 6. Перенос, исключение, опустевшая ёмкость (после move и remove) и снятие блокировки ф.23а
const alternative = rejectedBox.alternatives.find(option => option.kind === 'new_tare' && option.tareModel === 'tray_standard');
check(alternative?.kind === 'new_tare', 'Expected a compatible standard tray');
const { container: second } = get(await service.assign({
  ...id(), shipment: overflowItem, previewId: overflowPreview.previewId, pair: overflowPreview.routing.pair,
  target: {
    kind: 'new', tareModel: alternative.tareModel, containerType: alternative.containerType,
    contentsType: alternative.contentsType,
  },
}));
check(second.calculatedGrossG === alternative.projectedGrossG, 'Alternative must accept the shipment at the projected weight');
const returned = (await found(demoSpi.returned)).shipment;
const preview = await service.evaluate({ shipment: returned });
check(preview.routing.kind === 'single', 'Return route');
const addition = get(await service.assign({
  ...id(), shipment: returned, previewId: preview.previewId, pair: preview.routing.pair,
  target: { kind: 'existing', containerSpi: second.spi, expectedRevision: second.revision },
}));
const moved = get(await service.move({
  ...id(), spi: returned.spi, sourceContainerSpi: second.spi, sourceExpectedRevision: addition.container.revision,
  targetContainerSpi: first.spi, targetExpectedRevision: first.revision,
}));
check(moved.sourceContainer.itemCount === 1 && moved.targetContainer.itemCount === 2, 'Move did not update both containers');
const removed = get(await service.remove({
  ...id(), spi: returned.spi, containerSpi: first.spi, expectedRevision: moved.targetContainer.revision,
}));
check(removed.container.calculatedGrossG === 9950, 'Removal did not restore weight');

const firstClose = await close(removed.container);
const secondClose = await close(moved.sourceContainer);

// Создаём две временные ёмкости, чтобы проверить опустошение и через move, и через remove последнего отправления
const bagA = await assignNew(returned, 'bag_standard_10kg');
const bagB = await assignNew(resolvedMissingShipment, 'bag_standard_10kg');
const emptiedByMove = get(await service.move({
  ...id(), spi: returned.spi, sourceContainerSpi: bagA.spi, sourceExpectedRevision: bagA.revision,
  targetContainerSpi: bagB.spi, targetExpectedRevision: bagB.revision,
}));
check(
  emptiedByMove.sourceContainer.status === 'open' &&
    emptiedByMove.sourceContainer.itemCount === 0 &&
    emptiedByMove.sourceContainer.calculatedGrossG === emptiedByMove.sourceContainer.emptyTareG,
  'Move of last item must leave container open and empty',
);
const nonEmptyDiscard = await service.discardEmptyContainer({
  ...id(), containerSpi: emptiedByMove.targetContainer.spi, expectedRevision: emptiedByMove.targetContainer.revision,
});
check(!nonEmptyDiscard.ok && nonEmptyDiscard.error.code === 'container_not_empty', 'Cannot discard non-empty container');

const discardedA = get(await service.discardEmptyContainer({
  ...id(), containerSpi: emptiedByMove.sourceContainer.spi, expectedRevision: emptiedByMove.sourceContainer.revision,
}));
check(!discardedA.departure.containerSpis.includes(bagA.spi), 'Discarded container must leave departure');

const bagBAfterFirstRemove = get(await service.remove({
  ...id(), spi: returned.spi, containerSpi: bagB.spi, expectedRevision: emptiedByMove.targetContainer.revision,
}));
const emptiedByRemove = get(await service.remove({
  ...id(), spi: resolvedMissingShipment.spi, containerSpi: bagB.spi, expectedRevision: bagBAfterFirstRemove.container.revision,
}));
check(
  emptiedByRemove.container.status === 'open' && emptiedByRemove.container.itemCount === 0,
  'Remove of last item must leave container open and empty',
);
const closeEmpty = await service.closeContainer({
  ...id(), containerSpi: bagB.spi, expectedRevision: emptiedByRemove.container.revision,
  details: {
    contentsType: emptiedByRemove.container.contentsType, containerType: emptiedByRemove.container.containerType,
    tareModel: emptiedByRemove.container.tareModel, tareNumber: null, sealNumber: null,
  },
  measuredGrossG: null,
});
check(!closeEmpty.ok && closeEmpty.error.code === 'container_empty', 'Empty container cannot be closed');

const wsWithEmpty = await service.getWorkspaceState();
check(
  wsWithEmpty.departure &&
    wsWithEmpty.blockingReasons.some(r => r.code === 'empty_containers' && r.containerSpis.includes(bagB.spi)),
  'Workspace must report empty_containers blocker',
);
const blockedManifest = await service.ensureManifest({
  ...id(), departureId: wsWithEmpty.departure.id, expectedRevision: wsWithEmpty.departure.revision,
});
check(!blockedManifest.ok && blockedManifest.error.code === 'container_empty', 'Empty container blocks f.23a before discard');

const discardedB = get(await service.discardEmptyContainer({
  ...id(), containerSpi: bagB.spi, expectedRevision: emptiedByRemove.container.revision,
}));
check(discardedB.departure.containerSpis.length === 2, 'Only two closed containers should remain in departure');

// 7. Выпуск ф.23а (больше не блокируется убранной пустой ёмкостью), PDF, печать, переоткрытие, передача и архив
const initialManifest = await buildManifest();
const failed = get(await service.generatePdf({ ...id(), documentId: firstClose.label.id }));
check(failed.retryable && failed.document.generation === 'failed', 'PDF failure simulation');
const recovered = get(await service.generatePdf({ ...id(), documentId: firstClose.label.id }));
check(recovered.document.id === failed.document.id && recovered.document.generation === 'ready', 'PDF retry changed version');
await print(firstClose.label, 'failed');
await print(firstClose.label, 'confirmed');
const reopened = get(await service.reopenContainer({
  ...id(), containerSpi: firstClose.container.spi, expectedRevision: firstClose.container.revision,
}));
check(reopened.supersededDocumentIds.includes(initialManifest.id) && reopened.supersededDocumentIds.includes(firstClose.label.id), 'Obsolete documents');
const finalClose = await close(reopened.container);
const finalManifest = await buildManifest();
check(finalClose.label.version === 2 && finalManifest.version === 2 && finalManifest.number === initialManifest.number, 'Document versions');
const documentIds = [finalClose.label, secondClose.label, finalManifest].map(d => d.id);
for (const d of [finalClose.label, secondClose.label, finalManifest]) {
  const ready = get(await service.generatePdf({ ...id(), documentId: d.id }));
  check(ready.document.generation === 'ready', 'Missing generated PDF');
  await print(d, 'confirmed');
}
const workspace = await service.getWorkspaceState();
check(workspace.departure && workspace.blockingReasons.some(r => r.code === 'reconciliation_required'), 'Reconciliation gate');
const transferOptions = {
  departureId: workspace.departure.id, expectedRevision: workspace.departure.revision, documentVersionIds: documentIds,
};
const reconciled = get(await service.confirmReconciliation({ ...id(), ...transferOptions, countedPlaces: 2 }));
check(reconciled.departure.readyToTransfer, 'Expected ready to transfer');
get(await service.transfer({ ...id(), ...transferOptions }));
const entry = (await service.searchArchive({ itemSpi: demoSpi.heavy, documentNumber: finalManifest.number, dateFrom: '2026-11-30' })).entries[0];
check(entry?.containers.length === 2 && entry.documents.length === 5, 'Archive contents');
const pdf = get(await service.getPdf(finalManifest.id));
check(new TextDecoder().decode(pdf.bytes).startsWith('%PDF-1.4'), 'PDF header');
await print(finalManifest, 'confirmed');
const pdfAgain = get(await service.getPdf(finalManifest.id));
check(pdfAgain.bytes.every((byte, i) => byte === pdf.bytes[i]), 'Archive changed PDF');
get(await service.startDeparture(id()));
check((await service.lookup(demoSpi.heavy)).kind === 'already_assigned', 'Duplicate after transfer');
const manifestCheck = createMockPostalService({
  renderPdf(input) {
    check(input.kind === 'f23a', 'Expected a manifest snapshot');
    check(input.containers.length === 1 && input.containers[0]?.spi === remaining.spi, 'Manifest must include only the remaining closed container');
    return new TextEncoder().encode('%PDF-1.4');
  },
});
const remaining = await assignNew((await found(demoSpi.returned, manifestCheck)).shipment, 'box_standard', manifestCheck);
await close(remaining, manifestCheck);
const temporary = await assignNew((await found(demoSpi.redirected, manifestCheck)).shipment, 'box_standard', manifestCheck);
const { container: empty, departure: beforeDiscard } = get(await manifestCheck.remove({
  ...id(), spi: demoSpi.redirected, containerSpi: temporary.spi, expectedRevision: temporary.revision,
}));
const singlePlaceBlocked = await manifestCheck.ensureManifest({
  ...id(), departureId: beforeDiscard.id, expectedRevision: beforeDiscard.revision,
});
check(
  !singlePlaceBlocked.ok && singlePlaceBlocked.error.code === 'container_empty' &&
    singlePlaceBlocked.error.containerSpi === empty.spi,
  'The empty container must block the single-place manifest',
);
const { departure: afterDiscard } = get(await manifestCheck.discardEmptyContainer({
  ...id(), containerSpi: empty.spi, expectedRevision: empty.revision,
}));
const { manifest: singlePlaceManifest } = get(await manifestCheck.ensureManifest({
  ...id(), departureId: afterDiscard.id, expectedRevision: afterDiscard.revision,
}));
const singlePlacePdf = get(await manifestCheck.generatePdf({ ...id(), documentId: singlePlaceManifest.id }));
check(singlePlacePdf.document.generation === 'ready', 'Single-place manifest snapshot failed validation');

console.log('Mock workflow: lookup -> conflicts/missing -> overflow alternative -> move/remove/discardEmptyContainer -> single-place f23a -> PDF retry -> reopen -> print/transfer -> archive: OK');
