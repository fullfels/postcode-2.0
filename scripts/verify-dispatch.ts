import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { verifyPdf } from './check-pdf.mjs';
import 'fake-indexeddb/auto';
import { createPostalWorkspace, type DemoCatalog } from '../src/application/postal.ts';
import type { PostalService } from '../src/contracts/postal-service.ts';
import type { CommandResult, ContainerView, DocumentSummary, PrintOutcome, TareModel } from '../src/contracts/types.ts';
import type { PlanCatalog, RegistryCatalog, TareCatalog } from '../src/domain/catalog.ts';
import { renderPostalPdf } from '../src/documents/generate-pdf.ts';
import { openPostalDatabase } from '../src/infra/postal-db.ts';

const [registry, plan, tare, demo] = await Promise.all(['registry', 'plan', 'tare', 'demo'].map(name =>
  readFile(new URL('../public/data/' + name + '.json', import.meta.url), 'utf8').then(JSON.parse))) as
  [RegistryCatalog, PlanCatalog, TareCatalog, DemoCatalog];
const font = await readFile(new URL('../src/documents/fonts/Onest.ttf', import.meta.url));
const databaseName = 'dispatch-verify';
const database = await openPostalDatabase(databaseName);
let failFirstPdf = true;
const { postal } = createPostalWorkspace(registry, plan, tare, demo, database, async input => {
  if (failFirstPdf) {
    failFirstPdf = false;
    throw new Error('forced failure');
  }
  return renderPostalPdf(input, font);
});

let seed = 0;
const id = () => ({ commandId: 'dispatch-' + ++seed });
function get<T>(result: CommandResult<T>): T {
  assert(result.ok, result.ok ? '' : JSON.stringify(result.error));
  return result.data;
}

async function assign(service: PostalService, spi: string, tareModel: TareModel) {
  const found = await service.lookup(spi);
  assert(found.kind === 'found');
  const preview = await service.evaluate({ shipment: found.shipment });
  assert(preview.routing.kind === 'single');
  const choice = preview.capacityOptions.find(item => item.kind === 'new_tare' && item.tareModel === tareModel);
  assert(choice?.kind === 'new_tare');
  return get(await service.assign({
    ...id(), shipment: found.shipment, previewId: preview.previewId, pair: preview.routing.pair,
    target: { kind: 'new', tareModel, containerType: choice.containerType, contentsType: choice.contentsType },
  })).container;
}

async function move(spi: string, from: ContainerView, target: ContainerView) {
  return postal.move({
    ...id(), spi, sourceContainerSpi: from.spi, sourceExpectedRevision: from.revision,
    targetContainerSpi: target.spi, targetExpectedRevision: target.revision,
  });
}

async function remove(spi: string, container: ContainerView) {
  return get(await postal.remove({ ...id(), spi, containerSpi: container.spi, expectedRevision: container.revision })).container;
}

async function close(container: ContainerView, measuredGrossG: number | null = null) {
  return postal.closeContainer({
    ...id(), containerSpi: container.spi, expectedRevision: container.revision, measuredGrossG,
    details: {
      tareModel: container.tareModel, containerType: container.containerType, contentsType: container.contentsType,
      tareNumber: 'Т-' + container.spi.slice(-2), sealNumber: 'П-' + container.spi.slice(-2),
    },
  });
}

async function transferInput() {
  const state = await postal.getWorkspaceState();
  assert(state.departure);
  return { ...id(), departureId: state.departure.id, expectedRevision: state.departure.revision, countedPlaces: state.containers.length,
    documentVersionIds: state.documents.filter(doc => doc.current).map(doc => doc.id) };
}

async function ensure() {
  const input = await transferInput();
  return postal.ensureManifest({ commandId: input.commandId, departureId: input.departureId, expectedRevision: input.expectedRevision });
}

async function generate(doc: DocumentSummary) {
  const result = get(await postal.generatePdf({ ...id(), documentId: doc.id }));
  assert.equal(result.document.generation, 'ready');
  return get(await postal.getPdf(doc.id)).bytes;
}

async function print(service: PostalService, doc: DocumentSummary, outcome: Exclude<PrintOutcome, 'pending'>) {
  const { attempt } = get(await service.startPrint({ ...id(), documentId: doc.id }));
  const command = { ...id(), attemptId: attempt.id, outcome };
  const recorded = get(await service.recordPrintResult(command));
  assert.equal(recorded.attempt.outcome, outcome);
  assert.deepEqual(get(await service.recordPrintResult(command)), recorded);
}

// Separate connections exercise the same IndexedDB transaction boundary as two tabs.
const catalogDb = await openPostalDatabase('dispatch-catalog-verify');
const otherDb = await openPostalDatabase('dispatch-catalog-verify');
const catalogPostal = createPostalWorkspace(registry, plan, tare, demo, catalogDb).postal;
const otherPostal = createPostalWorkspace(registry, plan, tare, demo, otherDb).postal;
const initial = await catalogPostal.getWorkspaceState();
const catalog = await catalogPostal.getCatalogs();
assert(initial.departure && catalog.departureId === initial.departure.id);
const pair = catalog.directions.find(item => item.containerDirection === '101761' && item.manifestDirection === '108970');
assert(pair?.sourceRows.includes(4781));
const opening = {
  ...id(), departureId: catalog.departureId, expectedDepartureRevision: initial.departure.revision,
  pair, contentsType: 'registered', containerType: 'box', tareModel: 'box_standard', tareNumber: '  T-1  ',
} as const;
const bogus = await catalogPostal.createContainer({ ...opening, ...id(), pair: { ...pair, manifestDirection: '000000' } });
assert(!bogus.ok && bogus.error.code === 'validation_error');
const [openResult, parallel] = await Promise.all([
  catalogPostal.createContainer(opening), otherPostal.createContainer({ ...opening, ...id() }),
]);
const opened = get(openResult).container;
assert(!parallel.ok && parallel.error.code === 'stale_state');
assert.equal(opened.tareNumber, 'T-1');
assert.deepEqual(await otherPostal.createContainer(opening), openResult);
const conflicting = await otherPostal.createContainer({ ...opening, sealNumber: 'different' });
assert(!conflicting.ok && conflicting.error.code === 'command_id_conflict');
const editing = { ...id(), containerSpi: opened.spi, expectedRevision: opened.revision, changes: { sealNumber: ' S-1 ' } };
const updated = get(await catalogPostal.updateContainerDetails(editing)).container;
assert.equal(updated.sealNumber, 'S-1');
assert.equal(updated.tareNumber, 'T-1');
assert.deepEqual(get(await otherPostal.updateContainerDetails(editing)).container, updated);
const staleEdit = await otherPostal.updateContainerDetails({ ...editing, ...id() });
assert(!staleEdit.ok && staleEdit.error.code === 'stale_state');

const scanned = await catalogPostal.lookup('IN261116000001');
assert(scanned.kind === 'found');
const preview = await catalogPostal.evaluate({ shipment: scanned.shipment });
const assigned = get(await catalogPostal.assign({ ...id(), shipment: scanned.shipment, pair, previewId: preview.previewId,
  target: { kind: 'existing', containerSpi: updated.spi, expectedRevision: updated.revision },
})).container;
const closed = get(await catalogPostal.closeContainer({ ...id(), containerSpi: assigned.spi, expectedRevision: assigned.revision,
  measuredGrossG: null, details: { ...assigned },
})).container;
const immutable = await otherPostal.updateContainerDetails({ ...editing, ...id(), expectedRevision: closed.revision });
assert(!immutable.ok && immutable.error.code === 'incompatible_container');
const reopenedCatalog = get(await catalogPostal.reopenContainer({
  ...id(), containerSpi: assigned.spi, expectedRevision: closed.revision,
})).container;
const cleared = get(await catalogPostal.remove({ ...id(), spi: scanned.shipment.spi,
  containerSpi: assigned.spi, expectedRevision: reopenedCatalog.revision })).container;
const discard = { ...id(), containerSpi: cleared.spi, expectedRevision: cleared.revision };
assert.equal(get(await catalogPostal.discardEmptyContainer(discard)).containerSpi, cleared.spi);
assert.equal(get(await otherPostal.discardEmptyContainer(discard)).containerSpi, cleared.spi);
assert.equal(await otherPostal.getContainerContents({ containerSpi: cleared.spi }), undefined);
assert.equal(await otherPostal.getContainerContents({ containerSpi: 'wrong', snapshotId: closed.snapshotId }), undefined);
const historicalContents = await otherPostal.getContainerContents({ containerSpi: cleared.spi, snapshotId: closed.snapshotId });
assert.equal(historicalContents?.items[0]?.shipment.spi, scanned.shipment.spi);
assert.equal(historicalContents?.items[0]?.membership.containerSpi, cleared.spi);
catalogDb.close();
otherDb.close();

const heavy = await assign(postal, 'IN261116900005', 'box_standard');
const returned = await assign(postal, 'IN261116000001', 'tray_standard');
const extra = await assign(postal, 'IN261116900006', 'tray_standard');
const redirect = await assign(postal, 'IN261116000004', 'bag_standard_10kg');
const list = await postal.getWorkspaceState();
const openManifest = await ensure();
assert(!openManifest.ok && openManifest.error.code === 'container_not_closed');
const wrong = await move('IN261116000001', returned, redirect);
assert(!wrong.ok && wrong.error.code === 'incompatible_container');
const overflow = await move('IN261116900006', extra, heavy);
assert(!overflow.ok && overflow.error.code === 'capacity_exceeded' && overflow.error.expectedGrossG === 10050);
assert.deepEqual(await postal.getWorkspaceState(), list);

const moved = get(await move('IN261116000001', returned, heavy));
assert.equal(moved.sourceContainer.itemCount, 0);
assert.equal(moved.targetContainer.calculatedGrossG, 9969);
const box = await remove('IN261116900005', moved.targetContainer);
const empty = await remove('IN261116900006', extra);
assert.equal((await postal.lookup('IN261116900005')).kind, 'found');
const invalidGross = await close(box, 68);
assert(!invalidGross.ok && invalidGross.error.code === 'measurement_out_of_range');
const firstLabel = get(await close(box, 75)).label;
const bagLabel = get(await close(redirect, 250)).label;
const emptyManifest = await ensure();
assert(!emptyManifest.ok && emptyManifest.error.code === 'container_empty');
for (const container of [moved.sourceContainer, empty]) {
  const input = { ...id(), containerSpi: container.spi, expectedRevision: container.revision };
  const removed = get(await postal.discardEmptyContainer(input));
  assert(!removed.departure.containerSpis.includes(container.spi));
  assert.deepEqual(get(await postal.discardEmptyContainer(input)), removed);
}
const manifest = get(await ensure()).manifest;
assert.deepEqual(get(await ensure()).manifest, manifest);
assert.equal(manifest.number, '2611301140000005');

const beforePdfs = await postal.transfer(await transferInput());
assert(!beforePdfs.ok && beforePdfs.error.code === 'not_ready_to_transfer' &&
  beforePdfs.error.reasons.some(reason => reason.code === 'pdf_not_ready'));
const firstGenerate = { ...id(), documentId: firstLabel.id };
const failure = get(await postal.generatePdf(firstGenerate));
assert(failure.retryable && failure.document.generation === 'failed');
assert.deepEqual(get(await postal.generatePdf(firstGenerate)), failure);
const firstBytes = await generate(firstLabel);
const bagBytes = await generate(bagLabel);
await generate(manifest);

const pending = get(await postal.startPrint({ ...id(), documentId: firstLabel.id })).attempt;
assert.equal(pending.outcome, 'pending');
assert.equal(get(await postal.startPrint({ ...id(), documentId: firstLabel.id })).attempt.id, pending.id);
const beforePrint = await postal.confirmReconciliation(await transferInput());
assert(!beforePrint.ok && beforePrint.error.code === 'not_ready_to_transfer' &&
  beforePrint.error.reasons.some(reason => reason.code === 'print_not_confirmed'));
get(await postal.recordPrintResult({ ...id(), attemptId: pending.id, outcome: 'cancelled' }));
await print(postal, firstLabel, 'failed');
await print(postal, firstLabel, 'confirmed');
assert.deepEqual(get(await postal.getPdf(firstLabel.id)).bytes, firstBytes);
await print(postal, bagLabel, 'confirmed');
await print(postal, manifest, 'confirmed');
const beforeReconcile = await postal.transfer(await transferInput());
assert(!beforeReconcile.ok && beforeReconcile.error.code === 'not_ready_to_transfer');
const oldInput = await transferInput();
const incorrectCount = await postal.confirmReconciliation({ ...oldInput, ...id(), countedPlaces: 1 });
assert.deepEqual(incorrectCount, { ok: false, error: { code: 'count_mismatch', expectedPlaces: 2, countedPlaces: 1 } });
assert.equal((await postal.getWorkspaceState()).departure?.reconciled, false);
assert.equal(get(await postal.confirmReconciliation(oldInput)).countedPlaces, 2);
assert((await postal.getWorkspaceState()).departure?.readyToTransfer);
const late = get(await postal.startPrint({ ...id(), documentId: firstLabel.id })).attempt;

const closedBox = (await postal.getWorkspaceState()).containers.find(item => item.spi === box.spi);
assert(closedBox);
const reopened = get(await postal.reopenContainer({ ...id(), containerSpi: box.spi, expectedRevision: closedBox.revision }));
assert.equal(reopened.container.measuredGrossG, null);
assert.deepEqual(reopened.supersededDocumentIds.toSorted(), [firstLabel.id, manifest.id].toSorted());
const lateResult = get(await postal.recordPrintResult({ ...id(), attemptId: late.id, outcome: 'confirmed' }));
assert(!lateResult.departure.readyToTransfer);
assert.deepEqual(get(await postal.getPdf(firstLabel.id)).bytes, firstBytes);
const blocked = await postal.transfer({ ...oldInput, commandId: id().commandId });
assert(!blocked.ok && blocked.error.code === 'stale_state');

const currentLabel = get(await close(reopened.container)).label;
const currentManifest = get(await ensure()).manifest;
assert.equal(currentLabel.number, firstLabel.number);
assert.equal(currentManifest.number, manifest.number);
assert.equal(currentLabel.version, 2);
assert.equal(currentManifest.version, 2);
const labelBytes = await generate(currentLabel);
const manifestBytes = await generate(currentManifest);

await print(postal, currentLabel, 'confirmed');
await print(postal, currentManifest, 'confirmed');
const afterConfirm = get(await postal.confirmReconciliation(await transferInput()));
assert(afterConfirm.departure.readyToTransfer);
const transfer = await transferInput();
const sent = get(await postal.transfer(transfer));
assert.deepEqual(get(await postal.transfer(transfer)), sent);
assert.deepEqual(sent.snapshot.containerSpis, [box.spi, redirect.spi]);
assert.equal(sent.snapshot.documentVersionIds.length, 3);
const edit = await postal.reopenContainer({ ...id(), containerSpi: box.spi, expectedRevision: reopened.container.revision + 1 });
assert(!edit.ok && edit.error.code === 'departure_transferred');

const next = get(await postal.startDeparture(id()));
assert(next.departure && next.departure.id !== sent.departure.id);
const nextTare = await assign(postal, 'IN261116900005', 'box_standard');
assert.equal(nextTare.spi, '2611301140000006');
const nextLabel = get(await close(nextTare)).label;
const renderStarted = Promise.withResolvers<void>();
const release = Promise.withResolvers<Uint8Array>();
const { postal: slow } = createPostalWorkspace(registry, plan, tare, demo, database, () => {
  renderStarted.resolve();
  return release.promise;
});
const generation = slow.generatePdf({ ...id(), documentId: nextLabel.id });
await renderStarted.promise;
const nextClosed = (await postal.getWorkspaceState()).containers.find(item => item.spi === nextTare.spi);
assert(nextClosed);
get(await postal.reopenContainer({ ...id(), containerSpi: nextTare.spi, expectedRevision: nextClosed.revision }));
release.resolve(labelBytes);
const latePdf = await generation;
assert(!latePdf.ok);
assert(!(await postal.getPdf(nextLabel.id)).ok);

database.close();
const restoredDb = await openPostalDatabase(databaseName);
const { postal: restored } = createPostalWorkspace(registry, plan, tare, demo, restoredDb);
for (const query of [
  { departureId: sent.snapshot.departureId }, { containerSpi: box.spi }, { direction: '140984' }, { documentNumber: currentManifest.number },
  { dateFrom: '2026-11-30', dateTo: '2026-11-30' }, { itemSpi: ' in261116000001 ' },
  { tareNumber: 'Т-01', sealNumber: 'П-01' },
]) {
  const { entries } = await restored.searchArchive(query);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.departure.id, sent.snapshot.departureId);
  assert.equal(entries[0]?.containers.length, 2);
  assert.equal(entries[0]?.documents.filter(doc => doc.current).length, 3);
}
assert.equal((await restored.searchArchive({ dateTo: '2026-11-29' })).entries.length, 0);
assert.equal((await restored.searchArchive({ containerSpi: box.spi, direction: '140984' })).entries.length, 0);
assert.equal((await restored.lookup('IN261116000001')).kind, 'already_assigned');
assert.deepEqual(get(await restored.getPdf(currentLabel.id)).bytes, labelBytes);
assert.deepEqual(get(await restored.getPdf(currentManifest.id)).bytes, manifestBytes);
const historical = get(await restored.getPdf(firstLabel.id));
assert(!historical.document.current);
assert.deepEqual(historical.bytes, firstBytes);
const beforeReprint = (await restored.searchArchive({})).entries[0]!;
await print(restored, currentLabel, 'confirmed');
const afterReprint = (await restored.searchArchive({})).entries[0]!;
assert.equal(afterReprint.printAttempts.length, beforeReprint.printAttempts.length + 1);
assert.deepEqual(afterReprint.departure, beforeReprint.departure);
assert.deepEqual(afterReprint.containers, beforeReprint.containers);
assert.deepEqual(get(await restored.getPdf(currentLabel.id)).bytes, labelBytes);
assert.deepEqual(await restoredDb.read(tx => tx.get('transfers', sent.departure.id)).then(result => result?.snapshot), sent.snapshot);
restoredDb.close();

const legacyName = 'dispatch-migrate-v1';
await new Promise<void>((resolve, reject) => {
  const open = indexedDB.open(legacyName, 1);
  open.onerror = () => reject(open.error);
  open.onupgradeneeded = () => {
    const db = open.result;
    const departures = db.createObjectStore('departures', { keyPath: 'id' });
    const containers = db.createObjectStore('containers', { keyPath: 'spi' });
    containers.createIndex('departureId', 'departureId');
    db.createObjectStore('memberships', { keyPath: 'spi' }).createIndex('containerSpi', 'containerSpi');
    db.createObjectStore('manual', { keyPath: 'spi' });
    const receipts = db.createObjectStore('receipts', { keyPath: 'commandId' });
    departures.add({
      ...list.departure, containerSpis: [heavy.spi], sequence: 1,
      catalogVersion: [plan.source.version, tare.source.version, demo.version].join('+'),
    });
    containers.add(heavy);
    receipts.add({ commandId: 'legacy-receipt', fingerprint: 'test', result: { existing: true } });
  };
  open.onsuccess = () => { open.result.close(); resolve(); };
});
const migratedDb = await openPostalDatabase(legacyName);
const { postal: migrated } = createPostalWorkspace(registry, plan, tare, demo, migratedDb);
await migrated.initializeCatalog();
const legacyCatalog = await migrated.getCatalogs();
assert.equal(legacyCatalog.version, [plan.source.version, tare.source.version, demo.version].join('+'));
assert.equal(legacyCatalog.unavailable, undefined);
assert.deepEqual(await migratedDb.read(tx => tx.get('catalogs', legacyCatalog.version)),
  { version: legacyCatalog.version, plan, tare, demo });
assert.deepEqual((await migrated.getWorkspaceState()).containers, [heavy]);
assert.deepEqual((await migratedDb.read(tx => tx.get('receipts', 'legacy-receipt')))?.result, { existing: true });
migratedDb.close();

await verifyPdf('label-box-v2', labelBytes, ['ДЕМОНСТРАЦИОННЫЙ ЯРЛЫК', 'ОПС 114000', 'Версия 2', box.spi,
  'Направление ёмкости: 101761', 'Направление накладной: 108970', 'Масса брутто: 69 г'], box.spi);
await verifyPdf('label-bag-v1', bagBytes, ['ОПС 114000', redirect.spi, 'Направление ёмкости: 140984',
  'Направление накладной: 108970', 'Масса брутто: 250 г'], redirect.spi);
await verifyPdf('manifest-v2', manifestBytes, ['Общая накладная ф.23а', 'Версия 2', 'Дата: 30.11.2026', 'ОПС 114000',
  currentManifest.number, box.spi, redirect.spi, '108970', 'Итого физических мест: 2', 'Коробка: 1', 'Мешок: 1']);

console.log('Dispatch: v1 migration, move/remove/discard, close/reopen, two decoded Code 128 labels, f23a, PDF retry and late result, print outcomes, gated transfer, persisted archive and byte-identical repeat print: OK');
