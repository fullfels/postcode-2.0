import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import 'fake-indexeddb/auto';
import { createPostalWorkspace, type DemoCatalog } from '../src/application/postal.ts';
import { demoSpi, type AssignCommand, type DirectionPair, type Shipment } from '../src/contracts/index.ts';
import type { PlanCatalog, RegistryCatalog, TareCatalog } from '../src/domain/catalog.ts';
import { openPostalDatabase, type PostalDatabase } from '../src/infra/postal-db.ts';

function load<T>(name: string): T {
  return JSON.parse(readFileSync(new URL('../public/data/' + name + '.json', import.meta.url), 'utf8')) as T;
}

const registry = load<RegistryCatalog>('registry');
const plan = load<PlanCatalog>('plan');
const tare = load<TareCatalog>('tare');
const demo = load<DemoCatalog>('demo');
const databaseName = 'postcode-verify';
const database = await openPostalDatabase(databaseName);
const { postal, search } = createPostalWorkspace(registry, plan, tare, demo, database);

assert.equal(registry.records.length, 11422);
assert.equal(new Set(registry.records.map(record => record.spi)).size, 11422);
assert.equal(registry.records.filter(record => /^IN[0-9]{12}$/.test(record.spi)).length, 11179);
assert.equal(registry.records.filter(record => /^[A-Z]{2}[0-9]{10}[A-Z]{2}$/.test(record.spi)).length, 243);
assert.equal(plan.rules.length, 8711);
assert.equal(new Set(plan.rules.map(rule => rule.sourceRow)).size, 8711);
const international = plan.rules.filter(rule => rule.classification === 'international');
assert.equal(international.length, 358);
assert.equal(international.filter(rule => Array.isArray(rule.countries)).length, 40);
assert.equal(international.filter(rule => rule.countries === null).length, 318);
assert.equal(international.filter(rule => rule.countries?.includes('51')).length, 28);
assert(international.every(rule => {
  const indices = plan.indexSets[rule.indexSet];
  return indices && indices.singles.length + indices.ranges.length > 0;
}));
for (const [model, spec] of Object.entries(tare.models)) {
  const weights: Record<string, [number, number]> = {
    box_standard: [50, 10000], tray_standard: [1900, 10000], bag_standard_10kg: [110, 10000],
    bag_standard_32kg: [110, 32000], kps5_large: [150000, 500000],
  };
  assert.deepEqual([spec.emptyTareG, spec.maxGrossG], weights[model]);
}
assert.equal(Object.keys(tare.models).length, 5);

async function found(spi: string): Promise<Shipment> {
  const result = await postal.lookup(spi);
  assert(result.kind === 'found', spi);
  return result.shipment;
}

async function routes(shipment: Shipment) {
  const routing = (await postal.evaluate({ shipment })).routing;
  return routing.kind === 'single' ? [routing.pair] : routing.kind === 'choose' ? routing.pairs : [];
}

const returnSearch = await search(demoSpi.returned);
assert(returnSearch.kind === 'postal' && returnSearch.sourceRecord?.sourceRow === 2);
const returned = await found(demoSpi.returned);
assert.equal(returned.weightG, 19);
assert(returned.sourceRevision.includes(registry.source.version));
const returnedRoute = await postal.evaluate({ shipment: returned });
assert(returnedRoute.routing.kind === 'single');
assert.deepEqual(returnedRoute.routing.pair, { containerDirection: '101761', manifestDirection: '108970', sourceRows: [4781] });
assert.deepEqual(await routes({ ...returned, destination: { ...returned.destination, postalIndex: '140000' } }),
  [{ containerDirection: '108980', manifestDirection: '108970', sourceRows: [4774] }]);
const redirected = await found(demoSpi.redirected);
assert.equal(redirected.weightG, 135);
for (const postalIndex of ['420000', '423999']) {
  assert.deepEqual(await routes({ ...redirected, destination: { ...redirected.destination, postalIndex } }),
    [{ containerDirection: '140984', manifestDirection: '108970', sourceRows: [880] }]);
}
const accepted = await found(demoSpi.twoRoutes);
assert.equal(accepted.weightG, 3962);
assert.deepEqual(await routes(accepted), [
  { containerDirection: '130211', manifestDirection: '130211', sourceRows: [2680] },
  { containerDirection: '108979', manifestDirection: '108979', sourceRows: [2709] },
]);
const containerOption = returnedRoute.capacityOptions.find(option => option.tareModel === 'box_standard');
assert(containerOption?.kind === 'new_tare' && containerOption.projectedGrossG === 69);
const returnCommand: AssignCommand = {
  commandId: 'data-check', shipment: returned, previewId: returnedRoute.previewId, pair: returnedRoute.routing.pair,
  target: { kind: 'new', containerType: containerOption.containerType, tareModel: containerOption.tareModel, contentsType: containerOption.contentsType },
};
const changed = { ...returned, destination: { ...returned.destination, postalIndex: '140000' } };
const changedPreview = await postal.evaluate({ shipment: changed });
assert(changedPreview.routing.kind === 'single' && changedPreview.previewId !== returnedRoute.previewId);
const stalePreview = await postal.assign({ ...returnCommand, shipment: changed, pair: changedPreview.routing.pair });
assert(!stalePreview.ok && stalePreview.error.code === 'stale_state' && stalePreview.error.entity === 'preview');
const staleSource = await postal.assign({ ...returnCommand, shipment: { ...returned, sourceRevision: 'older-version' } });
assert(!staleSource.ok && staleSource.error.code === 'stale_state' && staleSource.error.entity === 'shipment');
const assigned = await postal.assign(returnCommand);
assert(assigned.ok && assigned.data.container.calculatedGrossG === 69);
assert.deepEqual(await postal.assign(returnCommand), assigned);
const changedCommand = await postal.assign({ ...returnCommand, shipment: changed });
assert(!changedCommand.ok && changedCommand.error.code === 'command_id_conflict');
const duplicate = await postal.assign({ ...returnCommand, commandId: 'data-check-duplicate' });
assert(!duplicate.ok && duplicate.error.code === 'already_assigned');
assert.equal((await postal.lookup(demoSpi.returned)).kind, 'already_assigned');

const zero = await search('IN261116001730');
assert(zero.kind === 'registry_incomplete' && zero.record.weightG === 0 && zero.record.sourceRow === 1731);
assert.equal((await postal.evaluate({ shipment: await found(demoSpi.activeStorage) })).eligibility.reasonCode, 'storage_active');
assert.equal((await postal.evaluate({ shipment: await found(demoSpi.noRoute) })).routing.kind, 'none');
assert.equal((await postal.lookup(demoSpi.missing)).kind, 'not_found');
assert.equal((await postal.lookup(demoSpi.unavailableOnce)).kind, 'source_unavailable');
await found(demoSpi.unavailableOnce);
const blocked = await postal.lookup(demoSpi.conflict);
assert(blocked.kind === 'source_conflict' && blocked.allowedAction === 'retry_lookup');
const editable = await postal.lookup(demoSpi.editableConflict);
assert(editable.kind === 'source_conflict' && editable.allowedAction === 'resolve_conflict');
const missing = await postal.lookup(demoSpi.missingField);
assert(missing.kind === 'found' && missing.issues.some(issue => issue.kind === 'missing'));
const manual = await postal.saveManual({
  commandId: 'data-check-manual', spi: 'IN261116000002', shipment: { ...returned, spi: 'IN261116000002' },
  permissionGrounds: { operatorConfirmed: true, basisCode: 'synthetic_demo_confirmation' },
});
assert(!manual.ok && manual.error.code === 'validation_error');

async function newBox(shipment: Shipment, commandId: string, selectedPair?: DirectionPair): Promise<AssignCommand> {
  const preview = await postal.evaluate(selectedPair ? { shipment, selectedPair } : { shipment });
  const pair = selectedPair ?? (preview.routing.kind === 'single' ? preview.routing.pair : undefined);
  assert(pair);
  const box = preview.capacityOptions.find(option => option.kind === 'new_tare' && option.tareModel === 'box_standard');
  assert(box?.kind === 'new_tare');
  return {
    commandId, shipment, pair, previewId: preview.previewId,
    target: { kind: 'new', containerType: box.containerType, tareModel: box.tareModel, contentsType: box.contentsType },
  };
}

const redirectAssign = await postal.assign(await newBox(redirected, 'redirect'));
assert(redirectAssign.ok && redirectAssign.data.container.calculatedGrossG === 185);
assert.equal((await postal.evaluate({ shipment: accepted })).capacityOptions.length, 0);
const selectedPair = (await routes(accepted))[1];
assert(selectedPair);
const acceptCommand = await newBox(accepted, 'accepted', selectedPair);
const acceptAssign = await postal.assign(acceptCommand);
assert(acceptAssign.ok && acceptAssign.data.membership.pair.containerDirection === '108979');
assert.equal(acceptAssign.data.container.calculatedGrossG, 4012);

const activeStorage = await found(demoSpi.activeStorage);
const forged = { ...activeStorage, origin: 'return' as const, storage: { confirmed: true, expiresAt: '2026-11-29' } };
assert.equal((await postal.evaluate({ shipment: forged })).eligibility.reasonCode, 'storage_active');
const denied = await postal.assign({ ...returnCommand, commandId: 'forged-storage', shipment: forged });
assert(!denied.ok && denied.error.code === 'not_eligible' && denied.error.eligibility.reasonCode === 'storage_active');
const sourceDenied = await postal.assign({
  ...returnCommand, commandId: 'forged-permission', shipment: { ...returned, spi: demoSpi.conflict },
});
assert(!sourceDenied.ok && sourceDenied.error.code === 'not_eligible' && sourceDenied.error.eligibility.reasonCode === 'source_permission_conflict');

const manualCommand = {
  commandId: 'manual-save', spi: demoSpi.missing,
  shipment: { ...returned, spi: demoSpi.missing, weightG: 24 },
  permissionGrounds: { operatorConfirmed: true, basisCode: 'synthetic_demo_confirmation' },
} as const;
const incomplete = await postal.saveManual({
  ...manualCommand, shipment: { ...manualCommand.shipment, destination: { postalIndex: null, countryCode: '643' } },
});
assert(!incomplete.ok && incomplete.error.code === 'not_eligible');
const saved = await postal.saveManual(manualCommand);
assert(saved.ok && saved.data.shipment.source === 'manual_entry');
assert.deepEqual(await postal.saveManual(manualCommand), saved);
assert.deepEqual(await found(demoSpi.missing), saved.data.shipment);
assert.equal((await postal.evaluate({ shipment: saved.data.shipment })).eligibility.reasonCode, 'manual_confirmed');

const heavyCommand = await newBox(await found(demoSpi.heavy), 'heavy');
const heavy = await postal.assign(heavyCommand);
assert(heavy.ok && heavy.data.container.calculatedGrossG === 9950);
const overflow = await found(demoSpi.overflow);
const overflowPreview = await postal.evaluate({ shipment: overflow });
assert(overflowPreview.routing.kind === 'single');
const rejectedBox = overflowPreview.rejectedCapacities.find(item => item.containerSpi === heavy.data.container.spi);
assert(rejectedBox?.reasonCode === 'capacity_exceeded');
assert.deepEqual([rejectedBox.currentGrossG, rejectedBox.expectedGrossG, rejectedBox.maxGrossG], [9950, 10050, 10000]);
const overflowCommand: AssignCommand = {
  commandId: 'overflow', shipment: overflow, previewId: overflowPreview.previewId, pair: overflowPreview.routing.pair,
  target: { kind: 'existing', containerSpi: heavy.data.container.spi, expectedRevision: heavy.data.container.revision },
};
const rejected = await postal.assign(overflowCommand);
assert(!rejected.ok && rejected.error.code === 'capacity_exceeded' && rejected.error.expectedGrossG === 10050);
const staleTarget = await postal.assign({
  ...overflowCommand, target: { ...overflowCommand.target, expectedRevision: 0 },
});
assert(!staleTarget.ok && staleTarget.error.code === 'stale_state' && staleTarget.error.entity === 'container');
const wrongDirection = await postal.assign({
  ...overflowCommand, target: {
    kind: 'existing', containerSpi: redirectAssign.data.container.spi, expectedRevision: redirectAssign.data.container.revision,
  },
});
assert(!wrongDirection.ok && wrongDirection.error.code === 'incompatible_container' && wrongDirection.error.reasons.includes('direction'));
const tray = rejectedBox.alternatives.find(option => option.kind === 'new_tare' && option.tareModel === 'tray_standard');
assert(tray?.kind === 'new_tare');
const alternative = await postal.assign({
  ...overflowCommand, target: { kind: 'new', tareModel: tray.tareModel, containerType: tray.containerType, contentsType: tray.contentsType },
});
assert(alternative.ok && alternative.data.container.calculatedGrossG === 2000);

const resolved = { ...editable.shipment, destination: { postalIndex: '140000', countryCode: '643' } };
const rollbackCommand = await newBox(resolved, 'rollback');
const failingDatabase: PostalDatabase = {
  ...database,
  write(operation) {
    return database.write(tx => operation({
      ...tx,
      add(table, value) {
        if (table === 'receipts') throw new Error('simulated receipt write failure');
        return tx.add(table, value);
      },
    }));
  },
};
const { postal: failing } = createPostalWorkspace(registry, plan, tare, demo, failingDatabase);
const before = await postal.getWorkspaceState();
await assert.rejects(failing.assign(rollbackCommand), /simulated receipt write failure/);
assert.deepEqual(await postal.getWorkspaceState(), before);
assert.equal((await postal.lookup(resolved.spi)).kind, 'source_conflict');
const retried = await postal.assign(rollbackCommand);
assert(retried.ok);
assert.equal(retried.data.container.spi.slice(-4), String(before.containers.length + 1).padStart(4, '0'));

const missingFixed = { ...missing.shipment, destination: { postalIndex: '101760', countryCode: '643' } };
const racing = await newBox(missingFixed, 'race-1');
const otherDatabase = await openPostalDatabase(databaseName);
const { postal: other } = createPostalWorkspace(registry, plan, tare, demo, otherDatabase);
const crossed = await Promise.all([postal.assign(racing), other.assign({ ...racing, commandId: 'race-2' })]);
assert.equal(crossed.filter(result => result.ok).length, 1);
assert.equal(crossed.filter(result => !result.ok && result.error.code === 'already_assigned').length, 1);
const finalState = await postal.getWorkspaceState();
assert.equal(finalState.containers.flatMap(container => container.itemSpis).filter(spi => spi === missingFixed.spi).length, 1);
database.close();
otherDatabase.close();

const restoredDatabase = await openPostalDatabase(databaseName);
const { postal: restored } = createPostalWorkspace(registry, plan, tare, demo, restoredDatabase);
assert.deepEqual(await restored.getWorkspaceState(), finalState);
assert.equal((await restored.lookup('  in261116000001\r\n')).kind, 'already_assigned');
assert.equal((await restored.lookup(demoSpi.missing)).kind, 'found');
assert.deepEqual(await restored.assign(returnCommand), assigned);
assert.deepEqual(await restored.getWorkspaceState(), finalState);
restoredDatabase.close();

console.log('Postal core: catalogs, control routes, manual card, eligibility, stale state, overflow, rollback, concurrent assign, durable receipts and reload: OK');
