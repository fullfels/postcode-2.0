// Run with node --experimental-transform-types --test scripts/verify-review-regressions.mjs.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import test from 'node:test';
import 'fake-indexeddb/auto';
import { createPostalWorkspace } from '../src/application/postal.ts';
import { openPostalDatabase } from '../src/infra/postal-db.ts';

// Vite resolves the adapter's extensionless import in the application.
const adapterUrl = new URL('../src/operator/application/adapter.ts', import.meta.url);
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL === adapterUrl.href && specifier === './projections') {
      return nextResolve('./projections.ts', context);
    }
    return nextResolve(specifier, context);
  },
});
const { SharedPostalAdapter } = await import(adapterUrl.href);
hooks.deregister();

const [registry, plan, tare, demo] = await Promise.all(['registry', 'plan', 'tare', 'demo'].map(async name =>
  JSON.parse(await readFile(new URL('../public/data/' + name + '.json', import.meta.url), 'utf8'))));
const firstSpi = 'IN261116000001';
const secondSpi = 'IN261116900006';
const command = () => ({ commandId: crypto.randomUUID() });
const lostResponse = new Error('Lost response after commit');

async function open(t, name = crypto.randomUUID(), catalog = demo) {
  const db = await openPostalDatabase(name);
  t.after(db.close);
  return { ...createPostalWorkspace(registry, plan, tare, catalog, db), db };
}

function ok(result) {
  assert(result.ok, JSON.stringify(result.error));
  return result.data;
}

async function previewFor(postal, spi) {
  const found = await postal.lookup(spi);
  assert.equal(found.kind, 'found');
  const { shipment } = found;
  const preview = await postal.evaluate({ shipment });
  assert.equal(preview.routing.kind, 'single');
  return { shipment, ...preview };
}

async function fill(postal) {
  const { shipment, previewId, routing, capacityOptions } = await previewFor(postal, firstSpi);
  const box = capacityOptions.find(option => option.kind === 'new_tare' && option.tareModel === 'box_standard');
  assert.ok(box);
  const { containerType, tareModel, contentsType } = box;
  return ok(await postal.assign({
    ...command(), shipment, previewId, pair: routing.pair, target: { kind: 'new', containerType, tareModel, contentsType },
  })).container;
}

function adapterLosingFirstResponse({ postal, inspectContainer }, method) {
  const ids = [];
  const adapter = new SharedPostalAdapter({ ...postal, [method]: async input => {
    const result = await postal[method](input);
    ids.push(input.commandId);
    if (ids.length === 1 && result.ok) throw lostResponse;
    return result;
  } }, inspectContainer);
  return { adapter, ids };
}

async function storedBox(db, spi) {
  return db.read(async tx => {
    const box = await tx.get('containers', spi);
    assert.ok(box);
    const memberships = (await tx.contents(spi)).map(item => item.spi).sort();
    const labels = (await tx.forDeparture('documents', box.departureId))
      .map(doc => doc.summary)
      .filter(doc => doc.kind === 'label' && doc.ownerId === spi)
      .sort((a, b) => a.version - b.version);
    const snapshot = box.snapshotId ? await tx.get('closures', box.snapshotId) : undefined;
    return { box, memberships, labels, snapshot };
  });
}

function composition({ box, memberships, labels }) {
  return {
    status: box.status, revision: box.revision, items: box.itemSpis, memberships,
    labels: labels.map(doc => [doc.version, doc.current]),
  };
}

test('1. A close after reopening commits a new revision and a new current label', async t => {
  const workspace = await open(t);
  const { db, postal } = workspace;
  const { spi, revision } = await fill(postal);
  const { adapter, ids } = adapterLosingFirstResponse(workspace, 'closeContainer');
  const readBox = () => storedBox(db, spi);
  const close = revision => adapter.changeContainer({ ...command(), type: 'close', spi, revision });
  const contents = { items: [firstSpi], memberships: [firstSpi] };

  await assert.rejects(close(revision), lostResponse);
  const first = await readBox();
  assert.deepEqual(composition(first), { ...contents, status: 'closed', revision: revision + 1, labels: [[1, true]] });
  const reopened = await adapter.changeContainer({ ...command(), type: 'reopen', spi, revision: first.box.revision });
  const openBox = await readBox();
  assert.deepEqual([reopened.status, reopened.detail?.container.revision, composition(openBox)], [
    'ok', revision + 2, { ...contents, status: 'open', revision: revision + 2, labels: [[1, false]] },
  ]);

  const result = await close(openBox.box.revision);
  const after = await readBox();
  const actual = {
    response: [result.status, result.detail?.container.status, result.detail?.container.revision],
    stored: composition(after),
    currentLabelSnapshotRevision: after.labels.find(doc => doc.current)?.snapshotId === after.snapshot?.snapshotId
      ? after.snapshot?.revision : undefined,
    reusedCommand: ids[0] === ids[1],
  };
  t.diagnostic(JSON.stringify({ first: composition(first), reopened: composition(openBox), ...actual }));
  assert.deepEqual(actual, {
    response: ['ok', 'closed', revision + 3],
    stored: { ...contents, status: 'closed', revision: revision + 3, labels: [[1, false], [2, true]] },
    currentLabelSnapshotRevision: revision + 3, reusedCommand: false,
  });
});

test('2. An assignment after removal restores exactly one membership', async t => {
  const workspace = await open(t);
  const { db, postal } = workspace;
  const { spi, revision } = await fill(postal);
  const { adapter, ids } = adapterLosingFirstResponse(workspace, 'assign');
  const readBox = async () => composition(await storedBox(db, spi));
  async function assign() {
    const found = await adapter.lookup(secondSpi);
    assert.equal(found.status, 'found');
    const preview = await adapter.evaluate(found.shipment);
    const target = preview.candidates.find(candidate => candidate.spi === spi && candidate.compatible);
    assert.ok(target && preview.previewId);
    return adapter.assign({ ...command(), previewId: preview.previewId, containerSpi: spi, revision: target.revision });
  }

  await assert.rejects(assign(), lostResponse);
  const first = await readBox();
  const bothSpis = [firstSpi, secondSpi];
  assert.deepEqual(first, { status: 'open', revision: revision + 1, items: bothSpis, memberships: bothSpis, labels: [] });
  const firstLookup = await postal.lookup(secondSpi);
  assert.deepEqual([firstLookup.kind, firstLookup.containerSpi], ['already_assigned', spi]);

  const removed = await adapter.changeContainer({ ...command(), type: 'remove', spi, revision: first.revision, shipmentSpi: secondSpi });
  const afterRemoval = await readBox();
  assert.deepEqual([removed.status, removed.detail?.container.revision, afterRemoval], [
    'ok', revision + 2, { status: 'open', revision: revision + 2, items: [firstSpi], memberships: [firstSpi], labels: [] },
  ]);
  assert.equal((await postal.lookup(secondSpi)).kind, 'found');

  const result = await assign();
  const lookup = await postal.lookup(secondSpi);
  const actual = {
    response: [result.status, result.operation?.container.spi, result.operation?.container.revision],
    lookup: [lookup.kind, lookup.containerSpi], stored: await readBox(), reusedCommand: ids[0] === ids[1],
  };
  t.diagnostic(JSON.stringify({ first, afterRemoval, ...actual }));
  assert.deepEqual(actual, {
    response: ['assigned', spi, revision + 3], lookup: ['already_assigned', spi],
    stored: { status: 'open', revision: revision + 3, items: bothSpis, memberships: bothSpis, labels: [] },
    reusedCommand: false,
  });
});

test('3. An active v1 departure is operable after loading the v2 catalog on the same database', async t => {
  const name = crypto.randomUUID();
  const v1 = { ...demo, version: 'demo-114000-v1' };
  const v2 = { ...demo, version: 'demo-114000-v2' };
  const old = await open(t, name, v1);
  const { spi, departureId } = await fill(old.postal);
  const pinnedVersion = (await old.db.read(tx => tx.get('departures', departureId))).catalogVersion;
  const before = await previewFor(old.postal, secondSpi);
  assert.ok(before.capacityOptions.some(option => option.kind === 'existing' && option.containerSpi === spi));
  old.close();

  const clean = await open(t, crypto.randomUUID(), v2);
  const cleanBox = await fill(clean.postal);
  const cleanVersion = (await clean.db.read(tx => tx.get('departures', cleanBox.departureId))).catalogVersion;
  assert.notEqual(cleanVersion, pinnedVersion);
  assert.ok((await previewFor(clean.postal, secondSpi)).capacityOptions.length);

  const next = await open(t, name, v2);
  const restored = await storedBox(next.db, spi);
  const restoredDeparture = await next.db.read(tx => tx.get('departures', departureId));
  assert.deepEqual([restoredDeparture.status, restoredDeparture.catalogVersion, restored.box.departureId,
    restored.box.itemSpis, restored.memberships], ['active', pinnedVersion, departureId, [firstSpi], [firstSpi]]);
  const { shipment, previewId, routing, capacityOptions } = await previewFor(next.postal, secondSpi);
  const assign = await next.postal.assign({
    ...command(), shipment, previewId, pair: routing.pair,
    target: { kind: 'existing', containerSpi: spi, expectedRevision: restored.box.revision },
  });
  const { box } = await storedBox(next.db, spi);
  const { containerType, tareModel, contentsType, tareNumber, sealNumber } = box;
  const close = await next.postal.closeContainer({
    ...command(), containerSpi: spi, expectedRevision: box.revision, measuredGrossG: null,
    details: { containerType, tareModel, contentsType, tareNumber, sealNumber },
  });
  const after = await storedBox(next.db, spi);
  const start = await next.postal.startDeparture(command());
  const actual = {
    compatibleBox: capacityOptions.some(option => option.kind === 'existing' && option.containerSpi === spi),
    assign: assign.ok ? 'ok' : assign.error,
    close: close.ok ? 'ok' : close.error,
    stored: composition(after),
    responseCatalogVersion: close.ok ? close.data.container.catalogVersion : null,
    snapshotCatalogVersion: after.snapshot?.catalogVersion ?? null,
    labelSnapshotMatches: Boolean(after.snapshot && after.labels.find(doc => doc.current)?.snapshotId === after.snapshot.snapshotId),
  };
  t.diagnostic(JSON.stringify({ departureId, pinnedVersion, previousOptions: before.capacityOptions.length,
    options: capacityOptions.length, start: start.ok ? 'ok' : start.error, ...actual }));
  assert.deepEqual(actual, {
    compatibleBox: true, assign: 'ok', close: 'ok',
    stored: { status: 'closed', revision: restored.box.revision + 2, items: [firstSpi, secondSpi],
      memberships: [firstSpi, secondSpi], labels: [[1, true]] },
    responseCatalogVersion: pinnedVersion, snapshotCatalogVersion: pinnedVersion, labelSnapshotMatches: true,
  });
});

function reportedDataIssue(result) {
  if (result.status === 'found') return result.shipment.missingFields?.[0];
  if (['source_unavailable', 'not_found', 'invalid_format', 'already_assigned'].includes(result.status)) return;
  return result.issues?.[0] ?? result.fields?.[0] ?? result.reason;
}

test('4. Existing unsupported rows surface a data issue on both lookups', async t => {
  const { postal, inspectContainer } = await open(t);
  const adapter = new SharedPostalAdapter(postal, inspectContainer);
  const controlRows = [['IN261116008985', 8986], ['IN261116000208', 209], ['IN261116000007', 8]];
  const observations = [];
  for (const [spi, sourceRow] of controlRows) {
    const row = registry.records.find(record => record.spi === spi);
    assert.equal(row?.sourceRow, sourceRow);
    const results = [await adapter.lookup(spi), await adapter.lookup(spi)];
    const core = await postal.lookup(spi);
    t.diagnostic(JSON.stringify({ spi, sourceRow, kind: row.kindLabel, group: row.group,
      core: core.kind, operator: results.map(result => result.status) }));
    for (const result of results) {
      const evaluation = result.status === 'found' ? await adapter.evaluate(result.shipment) : undefined;
      observations.push({ spi, hasDataIssue: Boolean(reportedDataIssue(result)), blocked: evaluation?.status !== 'allowed' });
    }
  }
  assert.deepEqual(observations, controlRows.flatMap(([spi]) => Array.from({ length: 2 }, () =>
    ({ spi, hasDataIssue: true, blocked: true }))));
});

test('Control. A temporary outage recovers on retry and an absent SPI is distinct', async t => {
  const { postal, inspectContainer } = await open(t);
  const adapter = new SharedPostalAdapter(postal, inspectContainer);
  const outageSpi = 'IN261116900004';
  const results = [(await adapter.lookup(outageSpi)).status, (await adapter.lookup(outageSpi)).status,
    (await adapter.lookup('IN261116999999')).status];
  t.diagnostic(JSON.stringify(results));
  assert.deepEqual(results, ['source_unavailable', 'found', 'not_found']);
});

test('Control. Retrying the same close leaves only the original label', async t => {
  const workspace = await open(t);
  const { spi, revision } = await fill(workspace.postal);
  const { adapter, ids } = adapterLosingFirstResponse(workspace, 'closeContainer');
  const close = () => adapter.changeContainer({ ...command(), type: 'close', spi, revision });
  await assert.rejects(close(), lostResponse);
  const result = await close();
  const after = composition(await storedBox(workspace.db, spi));
  t.diagnostic(JSON.stringify({ response: result.status, ...after }));
  assert.equal(result.status, 'ok');
  assert.equal(ids.length, 2);
  assert.equal(ids[1], ids[0]);
  assert.deepEqual(after, { status: 'closed', revision: revision + 1, items: [firstSpi], memberships: [firstSpi], labels: [[1, true]] });
});

test('Census. Count public lookup outcomes for all distinct SPI in the shipped registry', async t => {
  const { postal } = await open(t);
  const spis = new Set(registry.records.map(row => row.spi));
  const counts = new Map();
  for (const spi of spis) {
    const { kind } = await postal.lookup(spi);
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  t.diagnostic(JSON.stringify({ rows: registry.records.length, unique: spis.size, ...Object.fromEntries(counts) }));
  assert.equal(spis.size, registry.records.length);
});
