import {
  createMockPostalService, demoSpi,
  type AssignTarget, type CommandResult, type ContainerView, type DocumentSummary,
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
async function found(spi: string) {
  const result = await service.lookup(spi);
  check(result.kind === 'found', `Lookup failed for ${spi}`);
  return result.shipment;
}
async function assignNew(spi: string, tareModel = 'box_standard') {
  const shipment = await found(spi);
  const preview = await service.evaluate({ shipment });
  check(preview.routing.kind === 'single', 'Expected one route');
  const option = preview.capacityOptions.find(o => o.kind === 'new_tare' && o.tareModel === tareModel);
  check(option?.kind === 'new_tare', 'Expected matching new tare');
  const target: AssignTarget = {
    kind: 'new', containerType: option.containerType, tareModel: option.tareModel, contentsType: option.contentsType,
  };
  const command = { ...id(), shipment, previewId: preview.previewId, pair: preview.routing.pair, target };
  const result = get(await service.assign(command));
  check(get(await service.assign(command)).membership.containerSpi === result.container.spi, 'Duplicate command');
  return result.container;
}

async function close(c: ContainerView) {
  return get(await service.closeContainer({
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

check((await service.lookup('invalid')).kind === 'invalid_format', 'Invalid barcode');
check((await service.lookup(demoSpi.conflict)).kind === 'source_conflict', 'Source conflict');
check((await service.lookup(demoSpi.unavailableOnce)).kind === 'source_unavailable', 'Source outage');
await found(demoSpi.unavailableOnce);
check((await service.lookup(demoSpi.missing)).kind === 'not_found', 'Missing SPI');
const base = await found(demoSpi.returned);
const manual = get(await service.saveManual({
  ...id(), spi: demoSpi.missing, shipment: { ...base, spi: demoSpi.missing },
  permissionGrounds: { operatorConfirmed: true, basisCode: 'synthetic_demo_confirmation' },
}));
check(manual.shipment.source === 'manual_entry', 'Manual source');
const routed = await service.evaluate({ shipment: await found(demoSpi.twoRoutes) });
check(routed.routing.kind === 'choose' && routed.routing.pairs.length === 2 && !routed.capacityOptions.length, 'Route selection');
const choice = routed.routing.pairs[0];
check(choice, 'Missing route option');
check((await service.evaluate({ shipment: await found(demoSpi.twoRoutes), selectedPair: choice })).capacityOptions.length, 'No capacity after selection');
check((await service.evaluate({ shipment: await found(demoSpi.activeStorage) })).eligibility.kind === 'blocked', 'Active storage');
check((await service.evaluate({ shipment: await found(demoSpi.noRoute) })).routing.kind === 'none', 'Missing route');

const first = await assignNew(demoSpi.heavy);
const overflowItem = await found(demoSpi.overflow);
const overflowPreview = await service.evaluate({ shipment: overflowItem });
check(overflowPreview.routing.kind === 'single', 'Expected overflow route');
const overflow = await service.assign({
  ...id(), shipment: overflowItem, previewId: overflowPreview.previewId, pair: overflowPreview.routing.pair,
  target: { kind: 'existing', containerSpi: first.spi, expectedRevision: first.revision },
});
check(!overflow.ok && overflow.error.code === 'capacity_exceeded' && overflow.error.expectedGrossG === 10050, 'Overflow not reported');
const second = await assignNew(demoSpi.overflow, 'tray_standard');
const returned = await found(demoSpi.returned);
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
const reconciled = get(await service.confirmReconciliation({ ...id(), ...transferOptions }));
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
console.log('Mock workflow: lookup → manual / routing → assign / move / remove → PDF retry → reopen → print / transfer → archive: OK');
