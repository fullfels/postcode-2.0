import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import 'fake-indexeddb/auto';
import { createPostalWorkspace, type DemoCatalog } from '../src/application/postal.ts';
import { fingerprint } from '../src/application/postal-commands.ts';
import {
  createMockPostalService, demoSpi, type CommandResult, type ContainerView, type PostalService,
  type Shipment,
} from '../src/contracts/index.ts';
import type { PlanCatalog, RegistryCatalog, TareCatalog } from '../src/domain/catalog.ts';
import { openPostalDatabase } from '../src/infra/postal-db.ts';
import { SharedPostalAdapter } from '../src/operator/application/adapter.ts';

function load<T>(name: string): T {
  return JSON.parse(readFileSync(new URL('../public/data/' + name + '.json', import.meta.url), 'utf8')) as T;
}

const registry = load<RegistryCatalog>('registry');
const plan = load<PlanCatalog>('plan');
const tare = load<TareCatalog>('tare');
const demo = load<DemoCatalog>('demo');
const stubPdf = async () => new TextEncoder().encode('%PDF-1.4\n%%EOF\n');

let seq = 0;
const cmd = (prefix = 'reg') => `${prefix}-${++seq}`;

function unwrap<T>(result: CommandResult<T>): T {
  assert(result.ok, result.ok ? '' : JSON.stringify(result.error));
  return result.data;
}

function loseFirstResponse<C extends { commandId: string }, T>(invoke: (input: C) => Promise<CommandResult<T>>) {
  const ids: string[] = [];
  return { ids, call: async (input: C) => {
    ids.push(input.commandId);
    const result = await invoke(input);
    if (ids.length === 1 && result.ok) throw new Error('lost committed response');
    return result;
  } };
}

async function found(service: PostalService, spi: string): Promise<Shipment> {
  const res = await service.lookup(spi);
  assert.equal(res.kind, 'found');
  return res.shipment;
}

function primaryRoute<T extends { containerDirection: string; manifestDirection: string }>(routes: T[]) {
  const match = routes.find(route => route.containerDirection === '101761' && route.manifestDirection === '108970');
  assert(match, 'Expected primary route 101761/108970');
  return match;
}

async function closeAndTransfer(service: PostalService, container: ContainerView) {
  const closed = unwrap(await service.closeContainer({
    commandId: cmd(), containerSpi: container.spi, expectedRevision: container.revision,
    measuredGrossG: null,
    details: {
      contentsType: container.contentsType, containerType: container.containerType, tareModel: container.tareModel,
      tareNumber: container.tareNumber ?? 'T-1', sealNumber: container.sealNumber ?? 'S-1',
    },
  }));
  const state1 = await service.getWorkspaceState();
  assert(state1.departure);
  const manifest = unwrap(await service.ensureManifest({
    commandId: cmd(), departureId: state1.departure.id, expectedRevision: state1.departure.revision,
  })).manifest;
  const docIds = [closed.label.id, manifest.id];
  for (const documentId of docIds) {
    const gen = unwrap(await service.generatePdf({ commandId: cmd(), documentId }));
    assert.equal(gen.document.generation, 'ready');
    const started = unwrap(await service.startPrint({ commandId: cmd(), documentId }));
    unwrap(await service.recordPrintResult({ commandId: cmd(), attemptId: started.attempt.id, outcome: 'confirmed' }));
  }
  const state2 = await service.getWorkspaceState();
  assert(state2.departure);
  unwrap(await service.confirmReconciliation({
    commandId: cmd(), departureId: state2.departure.id, expectedRevision: state2.departure.revision,
    documentVersionIds: docIds, countedPlaces: 1,
  }));
  const transferred = unwrap(await service.transfer({
    commandId: cmd(), departureId: state2.departure.id, expectedRevision: state2.departure.revision,
    documentVersionIds: docIds,
  }));
  return { closed, transferred };
}

async function runCheck(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`PASS: ${name}`);
    return true;
  } catch (error) {
    console.error(`FAIL: ${name}:`, error instanceof Error ? error.message : String(error));
    return false;
  }
}

const results: boolean[] = [];

// 1. Успешная запись и сбой последующего чтения карточки (create, update, move, close, reopen, remove)
results.push(await runCheck('1. Post-write read failure falls back to receipt data across all 6 mutations', async () => {
  const db = await openPostalDatabase('reg-post-write-read-' + Date.now());
  try {
    const { postal } = createPostalWorkspace(registry, plan, tare, demo, db, stubPdf);
    let failReads = false;
    const wrapped: PostalService = {
      ...postal,
      async getContainerContents(query) {
        if (failReads) throw new Error('Simulated read failure');
        return postal.getContainerContents(query);
      },
      async getWorkspaceState() {
        if (failReads) throw new Error('Simulated workspace read failure');
        return postal.getWorkspaceState();
      },
    };
    const adapter = new SharedPostalAdapter(wrapped);
    const catalog = await adapter.getContainerCatalog();
    const route = primaryRoute(catalog.routes);

    // create
    failReads = true;
    const created = await adapter.changeContainer({
      type: 'create', commandId: cmd(),
      draft: { departure: catalog.departure, route, contents: 'Заказные', tareModelId: 'box_standard', tareNumber: 'T-R1' },
    });
    failReads = false;
    assert.equal(created.status, 'ok');
    assert.equal(created.detail.container.tareNumber, 'T-R1');
    assert.equal((await postal.getWorkspaceState()).containers.length, 1);

    // second container for move
    const catalog2 = await adapter.getContainerCatalog();
    const second = await adapter.changeContainer({
      type: 'create', commandId: cmd(),
      draft: { departure: catalog2.departure, route, contents: 'Заказные', tareModelId: 'tray_standard' },
    });
    assert.equal(second.status, 'ok');

    // assign shipment into first container while reads work
    const item = await adapter.lookup(demoSpi.returned);
    assert.equal(item.status, 'found');
    const eval1 = await adapter.evaluate(item.shipment);
    assert(eval1.previewId);
    const assigned = await adapter.assign({
      commandId: cmd(), previewId: eval1.previewId,
      containerSpi: created.detail.container.spi, revision: created.detail.container.revision,
    });
    assert.equal(assigned.status, 'assigned');

    // update with read failure
    failReads = true;
    const updated = await adapter.changeContainer({
      type: 'update', commandId: cmd(), spi: assigned.operation.container.spi,
      revision: assigned.operation.container.revision, sealNumber: 'S-R1',
    });
    failReads = false;
    assert.equal(updated.status, 'ok');
    assert.equal(updated.detail.container.sealNumber, 'S-R1');

    // move with read failure
    failReads = true;
    const moved = await adapter.changeContainer({
      type: 'move', commandId: cmd(), spi: updated.detail.container.spi, revision: updated.detail.container.revision,
      shipmentSpi: demoSpi.returned, target: { spi: second.detail.container.spi, revision: second.detail.container.revision },
    });
    failReads = false;
    assert.equal(moved.status, 'ok');
    assert.equal(moved.detail.shipments.length + (moved.detail.unresolvedShipmentSpis?.length ?? 0), 0);
    assert.equal(moved.target!.shipments.length + (moved.target!.unresolvedShipmentSpis?.length ?? 0), 1);

    // close with read failure
    failReads = true;
    const closed = await adapter.changeContainer({
      type: 'close', commandId: cmd(), spi: moved.target!.container.spi, revision: moved.target!.container.revision,
    });
    failReads = false;
    assert.equal(closed.status, 'ok');
    assert.equal(closed.detail.container.status, 'closed');
    assert(closed.detail.snapshot);

    // reopen with read failure
    failReads = true;
    const reopened = await adapter.changeContainer({
      type: 'reopen', commandId: cmd(), spi: closed.detail.container.spi, revision: closed.detail.container.revision,
    });
    failReads = false;
    assert.equal(reopened.status, 'ok');
    assert.equal(reopened.detail.container.status, 'open');

    // remove with read failure
    failReads = true;
    const removed = await adapter.changeContainer({
      type: 'remove', commandId: cmd(), spi: reopened.detail.container.spi, revision: reopened.detail.container.revision,
      shipmentSpi: demoSpi.returned,
    });
    failReads = false;
    assert.equal(removed.status, 'ok');
    assert.equal(removed.detail.shipments.length + (removed.detail.unresolvedShipmentSpis?.length ?? 0), 0);
  } finally {
    db.close();
  }
}));

// 2. Смена вывоза и гонка двух вкладок
results.push(await runCheck('2. Departure transfer notice flag & two-tab startDeparture stale_state', async () => {
  const dbName = 'reg-two-tabs-' + Date.now();
  const db1 = await openPostalDatabase(dbName);
  const db2 = await openPostalDatabase(dbName);
  try {
    const tab1 = createPostalWorkspace(registry, plan, tare, demo, db1, stubPdf).postal;
    const tab2 = createPostalWorkspace(registry, plan, tare, demo, db2, stubPdf).postal;
    const adapter1 = new SharedPostalAdapter(tab1);

    // Tab 1 opens create form while departure-1 is active
    const catalogBefore = await adapter1.getContainerCatalog();
    assert(catalogBefore.departure);
    const route = primaryRoute(catalogBefore.routes);

    // Tab 2 creates, populates, closes, prints, reconciles, transfers departure-1
    const s = await found(tab2, demoSpi.returned);
    const ev = await tab2.evaluate({ shipment: s });
    assert(ev.routing.kind === 'single');
    const opt = ev.capacityOptions.find(o => o.kind === 'new_tare' && o.tareModel === 'box_standard')!;
    assert(opt.kind === 'new_tare');
    const assigned = unwrap(await tab2.assign({
      commandId: cmd(), shipment: s, previewId: ev.previewId, pair: ev.routing.pair,
      target: { kind: 'new', tareModel: opt.tareModel, containerType: opt.containerType, contentsType: opt.contentsType },
    }));
    await closeAndTransfer(tab2, assigned.container);

    // Case 2A: after transfer (before startDeparture), getContainerCatalog indicates transferred departure
    const transferredCatalog = await adapter1.getContainerCatalog();
    assert.equal(transferredCatalog.departure, undefined);
    assert.equal(transferredCatalog.departureTransferred, true);

    // Case 2B: Tab 2 starts new departure-2; Tab 1 submits old departure-1 ID -> must return stale_state!
    const startedNext = unwrap(await tab2.startDeparture({ commandId: cmd() }));
    assert(startedNext.departure && startedNext.departure.id !== catalogBefore.departure.id);

    const staleAttempt = await tab1.createContainer({
      commandId: cmd(),
      departureId: catalogBefore.departure.id,
      expectedDepartureRevision: catalogBefore.departure.revision,
      pair: { ...route, sourceRows: [4781] },
      contentsType: 'registered', containerType: 'box', tareModel: 'box_standard', tareNumber: 'TAB1-T',
    });
    assert(!staleAttempt.ok && staleAttempt.error.code === 'stale_state' && staleAttempt.error.entity === 'departure');
    assert.equal(staleAttempt.error.actualVersionOrRevision, startedNext.departure.id);

    const refreshedCatalog = await adapter1.getContainerCatalog();
    assert.equal(refreshedCatalog.departure?.id, startedNext.departure.id);
    const reconfirmed = await adapter1.changeContainer({
      type: 'create', commandId: cmd(),
      draft: { departure: refreshedCatalog.departure, route, contents: 'Заказные', tareModelId: 'box_standard', tareNumber: 'TAB1-T' },
    });
    assert.equal(reconfirmed.status, 'ok');
    assert.equal(reconfirmed.detail.container.tareNumber, 'TAB1-T');
  } finally {
    db1.close();
    db2.close();
  }
}));

// 3a. Идемпотентность повторов после неопределённого исхода и обновления ревизии через focus
results.push(await runCheck('3a. Idempotency retries (create/update/discard/saveManual) after uncertain throw + focus revision bump', async () => {
  const db = await openPostalDatabase('reg-idempotency-' + Date.now());
  try {
    const { postal } = createPostalWorkspace(registry, plan, tare, demo, db, stubPdf);
    const calls: Record<string, unknown[]> = { createContainer: [], updateContainerDetails: [], discardEmptyContainer: [], saveManual: [] };
    let failOnce: string | null = null;
    const flaky: PostalService = {
      ...postal,
      async createContainer(c) {
        calls.createContainer!.push(structuredClone(c));
        const res = await postal.createContainer(c);
        if (failOnce === 'createContainer') { failOnce = null; throw new Error('uncertain'); }
        return res;
      },
      async updateContainerDetails(c) {
        calls.updateContainerDetails!.push(structuredClone(c));
        const res = await postal.updateContainerDetails(c);
        if (failOnce === 'updateContainerDetails') { failOnce = null; throw new Error('uncertain'); }
        return res;
      },
      async discardEmptyContainer(c) {
        calls.discardEmptyContainer!.push(structuredClone(c));
        const res = await postal.discardEmptyContainer(c);
        if (failOnce === 'discardEmptyContainer') { failOnce = null; throw new Error('uncertain'); }
        return res;
      },
      async saveManual(c) {
        calls.saveManual!.push(structuredClone(c));
        const res = await postal.saveManual(c);
        if (failOnce === 'saveManual') { failOnce = null; throw new Error('uncertain'); }
        return res;
      },
    };
    const adapter = new SharedPostalAdapter(flaky);
    const cat = await adapter.getContainerCatalog();
    const route = primaryRoute(cat.routes);
    const draft = { departure: cat.departure!, route, contents: 'Заказные', tareModelId: 'box_standard', tareNumber: 'IDEM-1' };

    // createContainer uncertain -> focus bumps departure revision -> retry same intent
    failOnce = 'createContainer';
    await assert.rejects(adapter.changeContainer({ type: 'create', commandId: 'c-1', draft }), /uncertain/);
    const catAfter = await adapter.getContainerCatalog();
    assert.equal(catAfter.departure!.revision, cat.departure!.revision + 1);
    const retryCreate = await adapter.changeContainer({
      type: 'create', commandId: 'c-2-new-click', draft: { ...draft, departure: catAfter.departure! },
    });
    assert.equal(retryCreate.status, 'ok');
    assert.deepEqual(calls.createContainer![1], calls.createContainer![0]);
    assert.equal((await adapter.listContainers()).length, 1);

    // new action after completed command gets new commandId
    const secondCreate = await adapter.changeContainer({
      type: 'create', commandId: 'c-3-distinct', draft: { ...draft, departure: (await adapter.getContainerCatalog()).departure! },
    });
    assert.equal(secondCreate.status, 'ok');
    assert.equal((await adapter.listContainers()).length, 2);

    // new input after uncertain throw gets new commandId
    failOnce = 'createContainer';
    await assert.rejects(adapter.changeContainer({
      type: 'create', commandId: 'c-4-a', draft: { ...draft, tareNumber: 'NEW-INPUT-A', departure: (await adapter.getContainerCatalog()).departure! },
    }), /uncertain/);
    const changedInput = await adapter.changeContainer({
      type: 'create', commandId: 'c-4-b', draft: { ...draft, tareNumber: 'NEW-INPUT-B', departure: (await adapter.getContainerCatalog()).departure! },
    });
    assert.equal(changedInput.status, 'ok');
    assert.notEqual((calls.createContainer!.at(-1) as { commandId: string }).commandId, 'c-4-a');

    // updateContainerDetails uncertain -> revision bumped -> retry same intent
    const spi = retryCreate.detail.container.spi;
    failOnce = 'updateContainerDetails';
    await assert.rejects(adapter.changeContainer({
      type: 'update', commandId: 'u-1', spi, revision: retryCreate.detail.container.revision, sealNumber: 'S-99',
    }), /uncertain/);
    const freshAfterUpdate = (await adapter.getContainer(spi))!;
    assert.equal(freshAfterUpdate.container.revision, retryCreate.detail.container.revision + 1);
    const retryUpdate = await adapter.changeContainer({
      type: 'update', commandId: 'u-2-new-click', spi, revision: freshAfterUpdate.container.revision, sealNumber: 'S-99',
    });
    assert.equal(retryUpdate.status, 'ok');
    assert.deepEqual(calls.updateContainerDetails![1], calls.updateContainerDetails![0]);
    assert.equal(retryUpdate.detail.container.revision, freshAfterUpdate.container.revision);

    // discardEmptyContainer uncertain -> retry even with updated/different revision
    failOnce = 'discardEmptyContainer';
    await assert.rejects(adapter.changeContainer({
      type: 'discard', commandId: 'd-1', spi, revision: retryUpdate.detail.container.revision,
    }), /uncertain/);
    const retryDiscard = await adapter.changeContainer({
      type: 'discard', commandId: 'd-2-new-click', spi, revision: retryUpdate.detail.container.revision + 5,
    });
    assert.equal(retryDiscard.status, 'discarded');
    assert.deepEqual(calls.discardEmptyContainer![1], calls.discardEmptyContainer![0]);

    // saveManual uncertain -> retry same intent
    const manualInput = {
      spi: demoSpi.missing, origin: 'return' as const, kind: 'letter' as const, category: 'declared_value' as const,
      weightG: 24, postalIndex: '101760', countryCode: '643',
      permissionGrounds: { operatorConfirmed: true as const, basisCode: 'synthetic_demo_confirmation' as const },
    };
    failOnce = 'saveManual';
    await assert.rejects(adapter.saveManual(manualInput), /uncertain/);
    const retryManual = await adapter.saveManual(manualInput);
    assert.equal(retryManual.status, 'found');
    assert.deepEqual(calls.saveManual![1], calls.saveManual![0]);

    // command_id_conflict on changed body
    const conflictRes = await postal.createContainer({
      commandId: 'c-1', departureId: cat.departure!.id, expectedDepartureRevision: cat.departure!.revision,
      pair: { ...route, sourceRows: [4781] }, contentsType: 'registered', containerType: 'box', tareModel: 'box_standard', tareNumber: 'OTHER',
    });
    assert(!conflictRes.ok && conflictRes.error.code === 'command_id_conflict');
  } finally {
    db.close();
  }
}));

// 3b. Коллизия null и NaN в fingerprint + совместимость со старыми квитанциями
results.push(await runCheck('3b. Fingerprint separates null vs NaN/Infinity and stays compatible with legacy receipts', async () => {
  const db = await openPostalDatabase('reg-fingerprint-' + Date.now());
  try {
    const { postal } = createPostalWorkspace(registry, plan, tare, demo, db, stubPdf);
    assert.notEqual(fingerprint({ measuredGrossG: null }), fingerprint({ measuredGrossG: NaN }));
    assert.notEqual(fingerprint({ measuredGrossG: null }), fingerprint({ measuredGrossG: Infinity }));
    assert.notEqual(fingerprint({ measuredGrossG: NaN }), fingerprint({ measuredGrossG: 'NaN' }));

    const item = await found(postal, demoSpi.returned);
    const ev = await postal.evaluate({ shipment: item });
    assert(ev.routing.kind === 'single');
    const c = unwrap(await postal.assign({
      commandId: cmd(), shipment: item, previewId: ev.previewId, pair: ev.routing.pair,
      target: { kind: 'new', tareModel: 'box_standard', containerType: 'box', contentsType: 'registered' },
    })).container;
    const closeCmd = {
      commandId: 'close-null-nan', containerSpi: c.spi, expectedRevision: c.revision,
      details: { contentsType: c.contentsType, containerType: c.containerType, tareModel: c.tareModel, tareNumber: null, sealNumber: null },
      measuredGrossG: null as number | null,
    };
    unwrap(await postal.closeContainer(closeCmd));
    const nanConflict = await postal.closeContainer({ ...closeCmd, measuredGrossG: Number.NaN });
    assert(!nanConflict.ok && nanConflict.error.code === 'command_id_conflict');

    // compatibility with legacy JSON.stringify receipt (including discardedContainerSpi-only receipt)
    const legacyDiscardCmd = { commandId: 'legacy-discard-1', containerSpi: '2611301140009999', expectedRevision: 0 };
    const legacyFingerprint = JSON.stringify(['discardEmptyContainer', legacyDiscardCmd], (_, v) =>
      v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
        : v);
    const dep = (await postal.getWorkspaceState()).departure!;
    await db.write(async tx => {
      await tx.add('receipts', {
        commandId: legacyDiscardCmd.commandId,
        fingerprint: legacyFingerprint,
        result: { discardedContainerSpi: legacyDiscardCmd.containerSpi, departure: dep },
      });
    });
    const replayedLegacy = unwrap(await postal.discardEmptyContainer(legacyDiscardCmd));
    assert.equal(replayedLegacy.containerSpi, legacyDiscardCmd.containerSpi);
  } finally {
    db.close();
  }
}));

// 3c. Повтор createContainer после потери ответа: тот же вывоз vs смена вывоза (с draft.departure и без него)
results.push(await runCheck('3c. createContainer retry scopes to target departureId (with and without draft.departure)', async () => {
  // Case 1: same departure after revision bump -> replays original commandId/body without duplicates (with & without draft.departure)
  {
    const dbName = 'reg-create-same-dep-' + Date.now();
    const db1 = await openPostalDatabase(dbName);
    const db2 = await openPostalDatabase(dbName);
    try {
      const postal1 = createPostalWorkspace(registry, plan, tare, demo, db1, stubPdf).postal;
      const postal2 = createPostalWorkspace(registry, plan, tare, demo, db2, stubPdf).postal;
      const calls: { commandId: string; departureId: string; expectedDepartureRevision: number }[] = [];
      let failOnce = false;
      const flaky: PostalService = {
        ...postal1,
        async createContainer(command) {
          calls.push({
            commandId: command.commandId,
            departureId: command.departureId,
            expectedDepartureRevision: command.expectedDepartureRevision,
          });
          const res = await postal1.createContainer(command);
          if (failOnce) {
            failOnce = false;
            throw new Error('lost after IDB commit');
          }
          return res;
        },
      };
      const adapter1 = new SharedPostalAdapter(flaky);
      const cat = await adapter1.getContainerCatalog();
      const route = primaryRoute(cat.routes);
      const dep1 = cat.departure!;

      // With explicit draft.departure
      const baseDraft = { departure: dep1, route, contents: 'Заказные', tareModelId: 'box_standard', tareNumber: 'SAME-1' };
      failOnce = true;
      await assert.rejects(adapter1.changeContainer({ type: 'create', commandId: 'same-exp-1', draft: baseDraft }), /lost after IDB commit/);
      const createdInDb = (await postal2.getWorkspaceState()).containers;
      assert.equal(createdInDb.length, 1);
      const c1Spi = createdInDb[0]!.spi;

      // Bump departure revision in tab 2 via second container create
      const revBeforeBump = (await postal2.getWorkspaceState()).departure!.revision;
      unwrap(await postal2.createContainer({
        commandId: cmd(), departureId: dep1.id, expectedDepartureRevision: revBeforeBump,
        pair: { ...route, sourceRows: [4781] }, contentsType: 'registered', containerType: 'tray', tareModel: 'tray_standard',
      }));
      const refreshedDep1 = (await adapter1.getContainerCatalog()).departure!;
      assert.equal(refreshedDep1.revision, revBeforeBump + 1);

      const retriedExplicit = await adapter1.changeContainer({
        type: 'create', commandId: 'same-exp-2', draft: { ...baseDraft, departure: refreshedDep1 },
      });
      assert.equal(retriedExplicit.status, 'ok');
      assert.equal(retriedExplicit.detail.container.spi, c1Spi);
      assert.deepEqual(calls[1], calls[0]);
      assert.equal(calls[1]!.commandId, 'same-exp-1');
      assert.equal(calls[1]!.expectedDepartureRevision, dep1.revision);
      assert.equal((await postal2.getWorkspaceState()).containers.length, 2);

      // Without draft.departure (implicit target departure from workspace state)
      const implicitDraft = { route, contents: 'Заказные', tareModelId: 'box_standard', tareNumber: 'SAME-IMPLICIT' };
      const revBeforeImplicit = (await postal2.getWorkspaceState()).departure!.revision;
      failOnce = true;
      await assert.rejects(adapter1.changeContainer({ type: 'create', commandId: 'same-imp-1', draft: implicitDraft }), /lost after IDB commit/);
      const containersAfterImp = (await postal2.getWorkspaceState()).containers;
      assert.equal(containersAfterImp.length, 3);
      const c3Spi = containersAfterImp.find(c => c.tareNumber === 'SAME-IMPLICIT')!.spi;

      // Bump departure revision again
      unwrap(await postal2.createContainer({
        commandId: cmd(), departureId: dep1.id, expectedDepartureRevision: (await postal2.getWorkspaceState()).departure!.revision,
        pair: { ...route, sourceRows: [4781] }, contentsType: 'registered', containerType: 'tray', tareModel: 'tray_standard',
      }));
      const retriedImplicit = await adapter1.changeContainer({
        type: 'create', commandId: 'same-imp-2', draft: implicitDraft,
      });
      assert.equal(retriedImplicit.status, 'ok');
      assert.equal(retriedImplicit.detail.container.spi, c3Spi);
      assert.deepEqual(calls.at(-1), calls.at(-2));
      assert.equal(calls.at(-1)!.commandId, 'same-imp-1');
      assert.equal(calls.at(-1)!.expectedDepartureRevision, revBeforeImplicit);
      assert.equal((await postal2.getWorkspaceState()).containers.length, 4);
    } finally {
      db1.close();
      db2.close();
    }
  }

  // Case 2: lost response in dep1 -> tab 2 fills, closes, transfers dep1 and starts dep2 -> tab 1 submits identical details for dep2
  for (const omitDeparture of [false, true]) {
    const dbName = `reg-create-new-dep-${omitDeparture ? 'implicit' : 'explicit'}-${Date.now()}`;
    const db1 = await openPostalDatabase(dbName);
    const db2 = await openPostalDatabase(dbName);
    try {
      const postal1 = createPostalWorkspace(registry, plan, tare, demo, db1, stubPdf).postal;
      const postal2 = createPostalWorkspace(registry, plan, tare, demo, db2, stubPdf).postal;
      const calls: { commandId: string; departureId: string; expectedDepartureRevision: number }[] = [];
      let failOnce = false;
      const flaky: PostalService = {
        ...postal1,
        async createContainer(command) {
          calls.push({
            commandId: command.commandId,
            departureId: command.departureId,
            expectedDepartureRevision: command.expectedDepartureRevision,
          });
          const res = await postal1.createContainer(command);
          if (failOnce) {
            failOnce = false;
            throw new Error('lost after IDB commit');
          }
          return res;
        },
      };
      const adapter1 = new SharedPostalAdapter(flaky);
      const cat1 = await adapter1.getContainerCatalog();
      const route = primaryRoute(cat1.routes);
      const dep1 = cat1.departure!;

      // Step 1: tab 1 writes container to IDB in dep1, loses response (adapter retains uncertain command)
      const sharedFields = { route, contents: 'Заказные', tareModelId: 'box_standard', tareNumber: 'SAME-TARE', sealNumber: 'SAME-SEAL' };
      failOnce = true;
      await assert.rejects(adapter1.changeContainer({
        type: 'create', commandId: 'c-dep1-lost',
        draft: omitDeparture ? sharedFields : { ...sharedFields, departure: dep1 },
      }), /lost after IDB commit/);

      // Step 2: tab 2 fills and closes that container, transfers dep1, and starts dep2
      const dep1State = await postal2.getWorkspaceState();
      assert.equal(dep1State.containers.length, 1);
      const oldContainer = dep1State.containers[0]!;
      const item = await found(postal2, demoSpi.returned);
      const ev = await postal2.evaluate({ shipment: item });
      assert(ev.routing.kind === 'single');
      const assigned = unwrap(await postal2.assign({
        commandId: cmd(), shipment: item, previewId: ev.previewId, pair: ev.routing.pair,
        target: { kind: 'existing', containerSpi: oldContainer.spi, expectedRevision: oldContainer.revision },
      })).container;
      await closeAndTransfer(postal2, assigned);
      const dep2 = unwrap(await postal2.startDeparture({ commandId: cmd() })).departure!;
      assert.notEqual(dep2.id, dep1.id);
      assert.equal((await postal2.getWorkspaceState()).containers.length, 0);

      // Step 3: tab 1 creates a container with the SAME details in dep2 (with or without draft.departure)
      const cat2 = await adapter1.getContainerCatalog();
      const createdInDep2 = await adapter1.changeContainer({
        type: 'create', commandId: 'c-dep2-new',
        draft: omitDeparture ? sharedFields : { ...sharedFields, departure: cat2.departure! },
      });
      assert.equal(createdInDep2.status, 'ok');
      const dep2Containers = (await postal2.getWorkspaceState()).containers;
      assert.equal(dep2Containers.length, 1, 'New departure must contain 1 newly created container');
      const newContainer = dep2Containers[0]!;
      assert.notEqual(newContainer.spi, oldContainer.spi);
      assert.equal(createdInDep2.detail.container.spi, newContainer.spi);
      assert.equal(calls.length, 2);
      assert.equal(calls[1]!.commandId, 'c-dep2-new');
      assert.equal(calls[1]!.departureId, dep2.id);
    } finally {
      db1.close();
      db2.close();
    }
  }
}));

// 4. Архив (точный поиск по полному ID среди двух вывозов одного дня) и прямой архивный ярлык
results.push(await runCheck('4. Archive exact departureId search across 2 same-day departures & direct archived label link', async () => {
  const db = await openPostalDatabase('reg-archive-' + Date.now());
  try {
    const { postal } = createPostalWorkspace(registry, plan, tare, demo, db, stubPdf);
    const adapter = new SharedPostalAdapter(postal);

    // Departure 1: assign, close, reopen (creates superseded v1), close again (v2), transfer
    const s1 = await found(postal, demoSpi.returned);
    const ev1 = await postal.evaluate({ shipment: s1 });
    assert(ev1.routing.kind === 'single');
    const c1 = unwrap(await postal.assign({
      commandId: cmd(), shipment: s1, previewId: ev1.previewId, pair: ev1.routing.pair,
      target: { kind: 'new', tareModel: 'box_standard', containerType: 'box', contentsType: 'registered' },
    })).container;
    const closed1v1 = unwrap(await postal.closeContainer({
      commandId: cmd(), containerSpi: c1.spi, expectedRevision: c1.revision, measuredGrossG: null,
      details: { contentsType: c1.contentsType, containerType: c1.containerType, tareModel: c1.tareModel, tareNumber: 'T1', sealNumber: null },
    }));
    const reopened1 = unwrap(await postal.reopenContainer({
      commandId: cmd(), containerSpi: c1.spi, expectedRevision: closed1v1.container.revision,
    })).container;
    const { transferred: t1 } = await closeAndTransfer(postal, reopened1);
    const dep1Id = t1.departure.id;

    // Departure 2 (same day! ID starts with dep1Id + '-2')
    unwrap(await postal.startDeparture({ commandId: cmd() }));
    const s2 = await found(postal, demoSpi.redirected);
    const ev2 = await postal.evaluate({ shipment: s2 });
    assert(ev2.routing.kind === 'single');
    const c2 = unwrap(await postal.assign({
      commandId: cmd(), shipment: s2, previewId: ev2.previewId, pair: ev2.routing.pair,
      target: { kind: 'new', tareModel: 'bag_standard_10kg', containerType: 'bag', contentsType: 'registered' },
    })).container;
    const { transferred: t2 } = await closeAndTransfer(postal, c2);
    const dep2Id = t2.departure.id;
    assert(dep2Id.startsWith(dep1Id));

    // Departure 3 (active, revision > 0)
    unwrap(await postal.startDeparture({ commandId: cmd() }));
    const cat3 = await adapter.getContainerCatalog();
    await adapter.changeContainer({
      type: 'create', commandId: cmd(),
      draft: { departure: cat3.departure, route: primaryRoute(cat3.routes), contents: 'Заказные', tareModelId: 'box_standard' },
    });

    // Exact search for dep1Id must return ONLY dep1Id
    const exact1 = await adapter.searchArchive({ text: dep1Id, field: 'all' });
    assert.deepEqual(exact1.departures.map(d => d.id), [dep1Id]);
    const exact1Field = await adapter.searchArchive({ text: dep1Id, field: 'departure' });
    assert.deepEqual(exact1Field.departures.map(d => d.id), [dep1Id]);
    const exact2 = await adapter.searchArchive({ text: dep2Id, field: 'all' });
    assert.deepEqual(exact2.departures.map(d => d.id), [dep2Id]);

    // Substring & date search still return both
    const byDate = await adapter.searchArchive({ text: '2026-11-30' });
    assert.equal(byDate.departures.length, 2);
    const byPrefix = await adapter.searchArchive({ text: 'departure-114000' });
    assert.equal(byPrefix.departures.length, 2);
    const byItem = await adapter.searchArchive({ text: demoSpi.returned, field: 'shipment' });
    assert.deepEqual(byItem.departures.map(d => d.id), [dep1Id]);

    // Direct link to archived label (#documents/<c1.spi>) must NOT pollute current departure's versions/history
    const docsForArchived = await adapter.getDocuments(c1.spi);
    assert.equal(docsForArchived.versions.filter(v => v.actuality === 'superseded').length, 0);
    assert.equal(docsForArchived.versions.some(v => v.ownerId === c1.spi), false);
    assert(docsForArchived.extraVersions?.some(v => v.id === closed1v1.label.id && v.actuality === 'superseded'));
    const archiveDetail1 = await adapter.getArchiveDetail(dep1Id);
    assert(archiveDetail1?.history.some(v => v.id === closed1v1.label.id));
  } finally {
    db.close();
  }
}));

// 5. Контракт ёмкостей
results.push(await runCheck('5. Container contract: tareRequirements, required fields from catalog, closed error, empty update, no dep rev bump', async () => {
  const customTare: TareCatalog = structuredClone(tare);
  customTare.models.box_standard.requiresTareNumber = true;
  customTare.models.box_standard.requiresSealNumber = true;
  const db = await openPostalDatabase('reg-contract-' + Date.now());
  try {
    const { postal } = createPostalWorkspace(registry, plan, customTare, demo, db, stubPdf);
    const adapter = new SharedPostalAdapter(postal);

    const catalogs = await postal.getCatalogs();
    const boxModel = catalogs.tareModels.find(m => m.tareModel === 'box_standard')!;
    assert.equal(boxModel.requiresTareNumber, true);
    assert.equal(boxModel.requiresSealNumber, true);
    // Demo catalog keeps optional ('при наличии')
    const demoDb = await openPostalDatabase('reg-demo-tare-' + Date.now());
    try {
      const demoPostal = createPostalWorkspace(registry, plan, tare, demo, demoDb, stubPdf).postal;
      const demoBox = (await demoPostal.getCatalogs()).tareModels.find(m => m.tareModel === 'box_standard')!;
      assert.equal(demoBox.requiresTareNumber, false);
      assert.equal(demoBox.requiresSealNumber, false);
    } finally {
      demoDb.close();
    }

    const pair = primaryRoute(catalogs.directions);
    const depBefore = (await postal.getWorkspaceState()).departure!;

    // createContainer without required tare/seal fails with validation_error
    const missingReq = await postal.createContainer({
      commandId: cmd(), departureId: depBefore.id, expectedDepartureRevision: depBefore.revision,
      pair, contentsType: 'registered', containerType: 'box', tareModel: 'box_standard', tareNumber: '   ', sealNumber: null,
    });
    assert(!missingReq.ok && missingReq.error.code === 'validation_error');
    assert(missingReq.error.fields.includes('tareNumber') && missingReq.error.fields.includes('sealNumber'));

    // assign(new) without required tare/seal fails with validation_error
    const s = await found(postal, demoSpi.returned);
    const ev = await postal.evaluate({ shipment: s });
    assert(ev.routing.kind === 'single');
    const missingAssign = await postal.assign({
      commandId: cmd(), shipment: s, previewId: ev.previewId, pair: ev.routing.pair,
      target: { kind: 'new', containerType: 'box', tareModel: 'box_standard', contentsType: 'registered', tareNumber: null, sealNumber: null },
    });
    assert(!missingAssign.ok && missingAssign.error.code === 'validation_error');

    // valid createContainer
    const created = unwrap(await postal.createContainer({
      commandId: cmd(), departureId: depBefore.id, expectedDepartureRevision: depBefore.revision,
      pair, contentsType: 'registered', containerType: 'box', tareModel: 'box_standard', tareNumber: 'REQ-T', sealNumber: 'REQ-S',
    }));

    // getContainer exposes tareRequirements
    const detail = await adapter.getContainer(created.container.spi);
    assert.deepEqual(detail?.tareRequirements, { requiresTareNumber: true, requiresSealNumber: true });

    // empty updateContainerDetails rejected
    const emptyUpdate = await postal.updateContainerDetails({
      commandId: cmd(), containerSpi: created.container.spi, expectedRevision: created.container.revision, changes: {},
    });
    assert(!emptyUpdate.ok && emptyUpdate.error.code === 'validation_error');
    const emptyUndefUpdate = await postal.updateContainerDetails({
      commandId: cmd(), containerSpi: created.container.spi, expectedRevision: created.container.revision, changes: { tareNumber: undefined },
    });
    assert(!emptyUndefUpdate.ok && emptyUndefUpdate.error.code === 'validation_error');

    // clearing required tareNumber rejected
    const clearRequired = await postal.updateContainerDetails({
      commandId: cmd(), containerSpi: created.container.spi, expectedRevision: created.container.revision, changes: { tareNumber: '' },
    });
    assert(!clearRequired.ok && clearRequired.error.code === 'validation_error');

    // valid updateContainerDetails must NOT bump departure revision
    const depRevBeforeUpdate = (await postal.getWorkspaceState()).departure!.revision;
    const validUpdate = unwrap(await postal.updateContainerDetails({
      commandId: cmd(), containerSpi: created.container.spi, expectedRevision: created.container.revision, changes: { tareNumber: 'REQ-T2' },
    }));
    assert.equal(validUpdate.departure.revision, depRevBeforeUpdate);

    // concurrent createContainer using depRevBeforeUpdate still succeeds!
    const concurrentCreate = await postal.createContainer({
      commandId: cmd(), departureId: depBefore.id, expectedDepartureRevision: depRevBeforeUpdate,
      pair, contentsType: 'registered', containerType: 'tray', tareModel: 'tray_standard',
    });
    assert(concurrentCreate.ok);

    // closed container update / discard via adapter returns 'closed'
    const assigned = unwrap(await postal.assign({
      commandId: cmd(), shipment: s, previewId: ev.previewId, pair: ev.routing.pair,
      target: { kind: 'existing', containerSpi: validUpdate.container.spi, expectedRevision: validUpdate.container.revision },
    })).container;
    const missingCloseReq = await postal.closeContainer({
      commandId: cmd(), containerSpi: assigned.spi, expectedRevision: assigned.revision, measuredGrossG: null,
      details: { contentsType: assigned.contentsType, containerType: assigned.containerType, tareModel: assigned.tareModel, tareNumber: '', sealNumber: 'REQ-S' },
    });
    assert(!missingCloseReq.ok && missingCloseReq.error.code === 'validation_error');

    const closed = unwrap(await postal.closeContainer({
      commandId: cmd(), containerSpi: assigned.spi, expectedRevision: assigned.revision, measuredGrossG: null,
      details: { contentsType: assigned.contentsType, containerType: assigned.containerType, tareModel: assigned.tareModel, tareNumber: 'REQ-T2', sealNumber: 'REQ-S' },
    })).container;

    assert.equal((await adapter.changeContainer({
      type: 'update', commandId: cmd(), spi: closed.spi, revision: closed.revision, tareNumber: 'X',
    })).status, 'closed');
    assert.equal((await adapter.changeContainer({
      type: 'discard', commandId: cmd(), spi: closed.spi, revision: closed.revision,
    })).status, 'closed');
  } finally {
    db.close();
  }
}));

// 6. Чтение состава без snapshotId, параллельное переоткрытие, старые снимки без items
results.push(await runCheck('6. getContainerContents closed without snapshotId, parallel reopen, immutable & legacy closures', async () => {
  const dbName = 'reg-contents-' + Date.now();
  const db1 = await openPostalDatabase(dbName);
  const db2 = await openPostalDatabase(dbName);
  try {
    const postal1 = createPostalWorkspace(registry, plan, tare, demo, db1, stubPdf).postal;
    const postal2 = createPostalWorkspace(registry, plan, tare, demo, db2, stubPdf).postal;
    const adapter1 = new SharedPostalAdapter(postal1);

    const s = await found(postal1, demoSpi.returned);
    const ev = await postal1.evaluate({ shipment: s });
    assert(ev.routing.kind === 'single');
    const c = unwrap(await postal1.assign({
      commandId: cmd(), shipment: s, previewId: ev.previewId, pair: ev.routing.pair,
      target: { kind: 'new', tareModel: 'box_standard', containerType: 'box', contentsType: 'registered' },
    })).container;
    const closed = unwrap(await postal1.closeContainer({
      commandId: cmd(), containerSpi: c.spi, expectedRevision: c.revision, measuredGrossG: 75,
      details: { contentsType: c.contentsType, containerType: c.containerType, tareModel: c.tareModel, tareNumber: 'T', sealNumber: null },
    })).container;

    // getContainerContents without snapshotId on closed container must return ClosedContainerSnapshot
    const contentsWithoutSnapshot = await postal1.getContainerContents({ containerSpi: c.spi });
    assert(contentsWithoutSnapshot);
    assert('closedAt' in contentsWithoutSnapshot.container, 'Expected ClosedContainerSnapshot when snapshotId omitted');
    assert.equal(contentsWithoutSnapshot.container.documentGrossG, 75);
    assert.equal(contentsWithoutSnapshot.items.length, 1);

    // parallel reopen & read must never return torn state
    const [readDetail, reopenRes] = await Promise.all([
      adapter1.getContainer(c.spi),
      postal2.reopenContainer({ commandId: cmd(), containerSpi: c.spi, expectedRevision: closed.revision }),
    ]);
    assert(reopenRes.ok);
    assert(readDetail);
    if (readDetail.container.status === 'closed') {
      assert(readDetail.snapshot && readDetail.snapshot.id === closed.snapshotId);
    } else {
      assert.equal(readDetail.container.status, 'open');
      assert.equal(readDetail.snapshot, undefined);
    }

    // Legacy closure without items field
    const closed2 = unwrap(await postal1.closeContainer({
      commandId: cmd(), containerSpi: c.spi, expectedRevision: reopenRes.data.container.revision, measuredGrossG: null,
      details: { contentsType: c.contentsType, containerType: c.containerType, tareModel: c.tareModel, tareNumber: 'T2', sealNumber: null },
    })).container;
    await db1.write(async tx => {
      const legacy2 = await tx.get('closures', closed2.snapshotId);
      assert(legacy2);
      delete legacy2.items;
      await tx.put('closures', legacy2);
    });
    const legacyReadNoSnap = await postal1.getContainerContents({ containerSpi: c.spi });
    assert(legacyReadNoSnap && 'closedAt' in legacyReadNoSnap.container && legacyReadNoSnap.items.length === 1);
    const reopenedLegacy = unwrap(await postal1.reopenContainer({
      commandId: cmd(), containerSpi: c.spi, expectedRevision: closed2.revision,
    })).container;
    unwrap(await postal1.remove({
      commandId: cmd(), spi: demoSpi.returned, containerSpi: c.spi, expectedRevision: reopenedLegacy.revision,
    }));
    const historicalAfterRemove = await postal1.getContainerContents({ containerSpi: c.spi, snapshotId: closed2.snapshotId });
    assert.equal(historicalAfterRemove?.items.length, 1);
    assert.equal(historicalAfterRemove?.items[0]?.shipment.spi, demoSpi.returned);
  } finally {
    db1.close();
    db2.close();
  }
}));

// 7. Экран «Обработка» (missingFields cleanup) и контрактный мок Phase 06
results.push(await runCheck('7. Processing missingFields cleared after index fix & mock service implements full PostalService', async () => {
  const mock: PostalService = createMockPostalService();
  const mockAdapter = new SharedPostalAdapter(mock);
  const missingLookup = await mockAdapter.lookup('IN261116900008');
  assert.equal(missingLookup.status, 'found');
  assert(missingLookup.shipment.missingFields?.includes('индекс назначения'));
  const fixedEval = await mockAdapter.evaluate({ ...missingLookup.shipment, postalIndex: '101760' });
  assert.equal(fixedEval.status, 'allowed');
  assert.deepEqual(fixedEval.missingFields, []);
  const noRouteEval = await mockAdapter.evaluate({ ...missingLookup.shipment, postalIndex: '000000' });
  assert.equal(noRouteEval.status, 'no_route');
  assert.deepEqual(noRouteEval.missingFields, []);

  // Verify full Phase 06 mock methods work
  const cat = await mock.getCatalogs();
  assert(cat.departureId && cat.directions.length > 0 && cat.tareModels.length > 0);
  const state = await mock.getWorkspaceState();
  const created = unwrap(await mock.createContainer({
    commandId: cmd(), departureId: state.departure!.id, expectedDepartureRevision: state.departure!.revision,
    pair: primaryRoute(cat.directions), contentsType: 'registered', containerType: 'box', tareModel: 'box_standard', tareNumber: 'M-1',
  }));
  const updated = unwrap(await mock.updateContainerDetails({
    commandId: cmd(), containerSpi: created.container.spi, expectedRevision: created.container.revision,
    changes: { sealNumber: 'M-S1' },
  }));
  assert.equal(updated.container.sealNumber, 'M-S1');
  const emptyUpd = await mock.updateContainerDetails({
    commandId: cmd(), containerSpi: updated.container.spi, expectedRevision: updated.container.revision,
    changes: {},
  });
  assert(!emptyUpd.ok && emptyUpd.error.code === 'validation_error');
  const contents = await mock.getContainerContents({ containerSpi: updated.container.spi });
  assert.equal(contents?.container.spi, updated.container.spi);
}));

results.push(await runCheck('8. Container commands at new revisions never replay an undone mutation', async () => {
  const db = await openPostalDatabase(crypto.randomUUID());
  try {
    const { postal } = createPostalWorkspace(registry, plan, tare, demo, db, stubPdf);
    const update = loseFirstResponse(postal.updateContainerDetails);
    const reopen = loseFirstResponse(postal.reopenContainer);
    const remove = loseFirstResponse(postal.remove);
    const move = loseFirstResponse(postal.move);
    const adapter = new SharedPostalAdapter({ ...postal, updateContainerDetails: update.call,
      reopenContainer: reopen.call, remove: remove.call, move: move.call });
    const route = primaryRoute((await adapter.getContainerCatalog()).routes);
    async function createBox() {
      const result = await adapter.changeContainer({ type: 'create', commandId: cmd(),
        draft: { route, contents: 'Заказные', tareModelId: 'box_standard' } });
      assert.equal(result.status, 'ok');
      return result.detail.container.spi;
    }
    const source = await createBox();
    const target = await createBox();
    const spi = demoSpi.returned;
    const revision = async (box: string) => (await adapter.getContainer(box))!.container.revision;
    async function assign() {
      const item = await adapter.lookup(spi);
      assert.equal(item.status, 'found');
      const preview = await adapter.evaluate(item.shipment);
      const result = await adapter.assign({ commandId: cmd(), previewId: preview.previewId!, containerSpi: source, revision: await revision(source) });
      assert.equal(result.status, 'assigned');
    }
    await assign();

    const edit = async () => adapter.changeContainer({ type: 'update', spi: source, revision: await revision(source),
      commandId: cmd(), sealNumber: 'S-2' });
    await assert.rejects(edit(), /lost committed response/);
    unwrap(await postal.updateContainerDetails({ commandId: cmd(), containerSpi: source, expectedRevision: await revision(source),
      changes: { sealNumber: 'S-1' } }));
    assert.equal((await edit()).status, 'ok');
    assert.equal((await adapter.getContainer(source))?.container.sealNumber, 'S-2');
    assert.notEqual(update.ids[0], update.ids[1]);

    const closeBox = async () => adapter.changeContainer({ type: 'close', spi: source, revision: await revision(source), commandId: cmd() });
    const reopenBox = async () => adapter.changeContainer({ type: 'reopen', spi: source, revision: await revision(source), commandId: cmd() });
    assert.equal((await closeBox()).status, 'ok');
    await assert.rejects(reopenBox(), /lost committed response/);
    assert.equal((await closeBox()).status, 'ok');
    assert.equal((await reopenBox()).status, 'ok');
    assert.equal((await adapter.getContainer(source))?.container.status, 'open');
    assert.notEqual(reopen.ids[0], reopen.ids[1]);

    const removeItem = async () => adapter.changeContainer({ type: 'remove', spi: source, revision: await revision(source), shipmentSpi: spi, commandId: cmd() });
    await assert.rejects(removeItem(), /lost committed response/);
    await assign();
    assert.equal((await removeItem()).status, 'ok');
    assert.equal((await postal.lookup(spi)).kind, 'found');
    assert.notEqual(remove.ids[0], remove.ids[1]);

    await assign();
    const moveItem = async (from: string, to: string) => adapter.changeContainer({ type: 'move', spi: from,
      revision: await revision(from), target: { spi: to, revision: await revision(to) }, shipmentSpi: spi, commandId: cmd() });
    await assert.rejects(moveItem(source, target), /lost committed response/);
    assert.equal((await moveItem(target, source)).status, 'ok');
    assert.equal((await moveItem(source, target)).status, 'ok');
    assert.deepEqual((await postal.getContainerContents({ containerSpi: target }))?.items.map(item => item.membership.spi), [spi]);
    assert.notEqual(move.ids[0], move.ids[2]);
  } finally { db.close(); }
}));

results.push(await runCheck('9. Creating or assigning to new tare after undo uses a new command', async () => {
  const db = await openPostalDatabase(crypto.randomUUID());
  try {
    const { postal } = createPostalWorkspace(registry, plan, tare, demo, db, stubPdf);
    const create = loseFirstResponse(postal.createContainer);
    const assign = loseFirstResponse(postal.assign);
    const adapter = new SharedPostalAdapter({ ...postal, createContainer: create.call, assign: assign.call });
    const route = primaryRoute((await adapter.getContainerCatalog()).routes);
    const draft = { route, contents: 'Заказные', tareModelId: 'box_standard' };
    const createBox = () => adapter.changeContainer({ type: 'create', commandId: cmd(), draft });
    await assert.rejects(createBox(), /lost committed response/);
    const [discarded] = await adapter.listContainers();
    assert(discarded);
    assert.equal((await adapter.changeContainer({ type: 'discard', spi: discarded.spi, revision: discarded.revision, commandId: cmd() })).status, 'discarded');
    const replacement = await createBox();
    assert.equal(replacement.status, 'ok');
    assert.notEqual(replacement.detail.container.spi, discarded.spi);
    assert.notEqual(create.ids[0], create.ids.at(-1));
    assert.equal((await adapter.listContainers()).length, 1);

    const spi = demoSpi.returned;
    const assignToNewBox = async () => {
      const item = await adapter.lookup(spi);
      assert.equal(item.status, 'found');
      const preview = await adapter.evaluate(item.shipment);
      return adapter.assign({ commandId: cmd(), previewId: preview.previewId!, create: draft });
    };
    await assert.rejects(assignToNewBox(), /lost committed response/);
    const member = await adapter.lookup(spi);
    assert.equal(member.status, 'already_assigned');
    const original = (await adapter.getContainer(member.containerSpi))!.container;
    assert.equal((await adapter.changeContainer({ type: 'remove', spi: original.spi,
      revision: original.revision, shipmentSpi: spi, commandId: cmd() })).status, 'ok');
    const assigned = await assignToNewBox();
    assert.equal(assigned.status, 'assigned');
    assert.notEqual(assigned.operation.container.spi, original.spi);
    assert.notEqual(assign.ids[0], assign.ids[1]);
    const members = await db.read(tx => tx.all('memberships'));
    assert.deepEqual(members.map(item => [item.spi, item.containerSpi]), [[spi, assigned.operation.container.spi]]);
  } finally { db.close(); }
}));

results.push(await runCheck('10. New manifest, PDF generation and print attempts use current state after a lost response', async () => {
  const db = await openPostalDatabase(crypto.randomUUID());
  try {
    let renderFails = true;
    const { postal } = createPostalWorkspace(registry, plan, tare, demo, db, async () => {
      if (renderFails) throw new Error('render failed');
      return stubPdf();
    });
    const manifest = loseFirstResponse(postal.ensureManifest);
    const pdf = loseFirstResponse(postal.generatePdf);
    const print = loseFirstResponse(postal.startPrint);
    const adapter = new SharedPostalAdapter({ ...postal, ensureManifest: manifest.call, generatePdf: pdf.call, startPrint: print.call });
    const item = await adapter.lookup(demoSpi.returned);
    assert.equal(item.status, 'found');
    const preview = await adapter.evaluate(item.shipment);
    const assigned = await adapter.assign({ commandId: cmd(), previewId: preview.previewId!,
      create: { route: preview.route!, contents: 'Заказные', tareModelId: 'box_standard' } });
    assert.equal(assigned.status, 'assigned');
    const spi = assigned.operation.container.spi;
    const close = async () => adapter.changeContainer({ type: 'close', spi, commandId: cmd(),
      revision: (await adapter.getContainer(spi))!.container.revision });
    assert.equal((await close()).status, 'ok');
    await assert.rejects(adapter.ensureManifest(), /lost committed response/);
    assert.equal((await adapter.changeContainer({ type: 'reopen', spi, commandId: cmd(),
      revision: (await adapter.getContainer(spi))!.container.revision })).status, 'ok');
    assert.equal((await close()).status, 'ok');
    const next = await adapter.ensureManifest();
    assert.equal(next.status, 'ok');
    assert.equal(next.value.version, 2);
    assert.notEqual(manifest.ids[0], manifest.ids[1]);
    const id = next.value.id;

    await assert.rejects(adapter.generatePdf(id), /lost committed response/);
    renderFails = false;
    const ready = await adapter.generatePdf(id);
    assert.equal(ready.status, 'ok');
    assert.equal(ready.value.generation, 'generated');
    assert.notEqual(pdf.ids[0], pdf.ids[1]);

    await assert.rejects(adapter.startPrint(id), /lost committed response/);
    const pending = await adapter.startPrint(id);
    assert.equal(pending.status, 'ok');
    assert.equal(pending.value.id, 'print-' + print.ids[0]);
    assert.equal((await adapter.recordPrintResult(pending.value.id, 'cancelled')).status, 'ok');
    const nextPrint = await adapter.startPrint(id);
    assert.equal(nextPrint.status, 'ok');
    assert.equal(nextPrint.value.id, 'print-' + print.ids[1]);
    assert.notEqual(print.ids[0], print.ids[1]);
    assert.deepEqual((await postal.getWorkspaceState()).printAttempts.map(item => [item.id, item.outcome]).sort(),
      [[pending.value.id, 'cancelled'], [nextPrint.value.id, 'pending']].sort());
  } finally { db.close(); }
}));

results.push(await runCheck('11. Stored departure uses its original plan, tare and demo after a real rule change', async () => {
  const name = crypto.randomUUID();
  let db = await openPostalDatabase(name);
  try {
    const original = createPostalWorkspace(registry, plan, tare, demo, db, stubPdf).postal;
    const shipment = await found(original, demoSpi.returned);
    const first = await original.evaluate({ shipment });
    assert(first.routing.kind === 'single');
    const model = first.capacityOptions.find(item => item.kind === 'new_tare' && item.tareModel === 'box_standard');
    assert(model?.kind === 'new_tare');
    const { container: box } = unwrap(await original.assign({
      commandId: cmd(), previewId: first.previewId, shipment, pair: first.routing.pair,
      target: { kind: 'new', tareModel: model.tareModel, containerType: model.containerType, contentsType: model.contentsType },
    }));
    const oldCatalog = await original.getCatalogs();
    db.close();

    const changedPlan: PlanCatalog = {
      ...plan, source: { ...plan.source, version: 'checked-plan-v2' },
      rules: plan.rules.map(rule => rule.containerDirection === '101761' ? { ...rule, containerDirection: '101799' } : rule),
    };
    const changedTare: TareCatalog = {
      ...tare, source: { ...tare.source, version: 'checked-tare-v2' },
      models: { ...tare.models, box_standard: { ...tare.models.box_standard, emptyTareG: 350, requiresTareNumber: true } },
    };
    const secondSpi = 'IN261116900006';
    const thirdSpi = 'IN261116900010';
    const changedDemo: DemoCatalog = {
      ...demo, version: 'checked-demo-v2',
      scenarios: { ...demo.scenarios,
        [secondSpi]: { action: 'found', templateSpi: demoSpi.returned, postalIndex: '101760', weightG: 500 },
        [thirdSpi]: { action: 'found', templateSpi: demoSpi.returned, postalIndex: '101760', weightG: 750 },
      },
    };
    db = await openPostalDatabase(name);
    const updated = createPostalWorkspace(registry, changedPlan, changedTare, changedDemo, db, stubPdf).postal;
    await updated.initializeCatalog();
    assert.deepEqual(await updated.getCatalogs(), oldCatalog);
    const second = await found(updated, secondSpi);
    assert.equal(second.sourceRevision, demo.version);
    assert.equal(second.weightG, 100);
    assert.equal((await updated.lookup(thirdSpi)).kind, 'not_found');
    const preview = await updated.evaluate({ shipment: second });
    assert(preview.routing.kind === 'single');
    assert.equal(preview.routing.pair.containerDirection, '101761');
    assert(preview.capacityOptions.some(item => item.kind === 'existing' && item.containerSpi === box.spi));
    const assigned = unwrap(await updated.assign({
      commandId: cmd(), previewId: preview.previewId, shipment: second, pair: preview.routing.pair,
      target: { kind: 'existing', containerSpi: box.spi, expectedRevision: box.revision },
    }));
    assert.equal(assigned.membership.planVersion, plan.source.version);
    assert.deepEqual(assigned.container.itemSpis, [shipment.spi, second.spi]);
    assert.equal(assigned.container.calculatedGrossG, 169);
    assert.equal(unwrap(await updated.updateContainerDetails({
      commandId: cmd(), containerSpi: box.spi, expectedRevision: assigned.container.revision,
      changes: { sealNumber: 'OLD-RULES' },
    })).container.tareNumber, null);

    const current = (await updated.getWorkspaceState()).containers.find(item => item.spi === box.spi);
    assert(current);
    const { closed, transferred } = await closeAndTransfer(updated, current);
    assert.equal(closed.container.catalogVersion, oldCatalog.version);
    assert.deepEqual(closed.container.itemSpis, [shipment.spi, second.spi]);
    assert.equal(transferred.departure.status, 'transferred');
    unwrap(await updated.startDeparture({ commandId: cmd() }));

    const nextCatalog = await updated.getCatalogs();
    assert.equal(nextCatalog.version, 'checked-plan-v2+checked-tare-v2+checked-demo-v2');
    assert.notEqual(nextCatalog.departureId, oldCatalog.departureId);
    const third = await found(updated, thirdSpi);
    assert.equal(third.sourceRevision, changedDemo.version);
    const fresh = await updated.evaluate({ shipment: third });
    assert(fresh.routing.kind === 'single');
    assert.equal(fresh.routing.pair.containerDirection, '101799');
    assert(fresh.capacityOptions.some(item => item.kind === 'new_tare' && item.tareModel === 'box_standard' && item.emptyTareG === 350));
    assert.equal(nextCatalog.tareModels.find(item => item.tareModel === 'box_standard')?.requiresTareNumber, true);
    const archived = await updated.searchArchive({ itemSpi: shipment.spi });
    assert.deepEqual(archived.entries[0]?.containers[0]?.itemSpis, [shipment.spi, second.spi]);
  } finally {
    db.close();
  }
}));

results.push(await runCheck('12. Full 11,422-row registry lookup census, unsupported rows, incomplete rows and outage retry', async () => {
  const db = await openPostalDatabase(crypto.randomUUID());
  try {
    const { postal } = createPostalWorkspace(registry, plan, tare, demo, db, stubPdf);
    const adapter = new SharedPostalAdapter(postal);

    let ready = 0;
    let incomplete = 0;
    let unsupported = 0;
    let unavailable = 0;
    let notFound = 0;
    for (const row of registry.records) {
      const res = await postal.lookup(row.spi);
      if (res.kind === 'found') {
        if (res.issues.length === 0) ready++;
        else incomplete++;
      } else if (res.kind === 'unsupported_record') {
        unsupported++;
      } else if (res.kind === 'source_unavailable') {
        unavailable++;
      } else if (res.kind === 'not_found') {
        notFound++;
      } else {
        assert.fail(`Unexpected kind ${res.kind} for ${row.spi}`);
      }
    }
    assert.deepEqual({ total: registry.records.length, ready, incomplete, unsupported, unavailable, notFound }, {
      total: 11422, ready: 3, incomplete: 8599, unsupported: 2820, unavailable: 0, notFound: 0,
    });

    for (const [spi, expectedText] of [
      ['IN261116008985', 'ЕКОМ Маркетплейс'],
      ['IN261116000208', 'не определена группа видов'],
      ['IN261116000007', 'Почтовая карточка'],
      ['IN261116011170', 'некорректная масса (0 г)'],
    ] as const) {
      const first = await adapter.lookup(spi);
      const second = await adapter.lookup(spi);
      assert.equal(first.status, 'unsupported_record');
      assert.equal(second.status, 'unsupported_record');
      assert(first.reason.includes(expectedText), first.reason);
      assert(first.issues.length > 0 && first.fields.length > 0);
    }

    for (const [spi, expectedField] of [
      ['IN261116000002', 'индекс назначения'],
      ['IN261116001730', 'масса'],
    ] as const) {
      const looked = await adapter.lookup(spi);
      assert.equal(looked.status, 'found');
      assert(looked.shipment.missingFields?.includes(expectedField));
      const evaluated = await adapter.evaluate(looked.shipment);
      assert.equal(evaluated.status, 'blocked');
      assert(evaluated.missingFields?.includes(expectedField));
    }

    assert.equal((await adapter.lookup(demoSpi.unavailableOnce)).status, 'source_unavailable');
    assert.equal((await adapter.lookup(demoSpi.unavailableOnce)).status, 'found');
    assert.equal((await adapter.lookup(demoSpi.missing)).status, 'not_found');
  } finally {
    db.close();
  }
}));

results.push(await runCheck('13. Manual save surfaces specific errors for registry duplicates, invalid SPI and eligibility blocks', async () => {
  const db = await openPostalDatabase(crypto.randomUUID());
  try {
    const { postal } = createPostalWorkspace(registry, plan, tare, demo, db, stubPdf);
    const adapter = new SharedPostalAdapter(postal);

    const baseManual = {
      spi: demoSpi.returned,
      origin: 'return' as const,
      kind: 'letter' as const,
      category: 'declared_value' as const,
      weightG: 25,
      postalIndex: '101760',
      countryCode: '643',
      permissionGrounds: { operatorConfirmed: true as const, basisCode: 'synthetic_demo_confirmation' as const },
    };

    await assert.rejects(
      adapter.saveManual(baseManual),
      error => error instanceof Error && error.message.includes(demoSpi.returned) && error.message.includes('уже есть в базе'),
    );
    await assert.rejects(
      adapter.saveManual({ ...baseManual, spi: 'IN261116008985' }),
      error => error instanceof Error && error.message.includes('IN261116008985') && error.message.includes('уже есть в базе'),
    );
    await assert.rejects(
      adapter.saveManual({ ...baseManual, spi: 'BAD' }),
      error => error instanceof Error && error.message.includes('Неверный формат ШИ'),
    );
    await assert.rejects(
      adapter.saveManual({ ...baseManual, spi: demoSpi.conflict }),
      error => error instanceof Error && error.message.includes('Источники расходятся в разрешении на отправку'),
    );
    await assert.rejects(
      adapter.saveManual({ ...baseManual, spi: demoSpi.missing, postalIndex: '12' }),
      error => error instanceof Error && error.message.includes('Заполните недостающие реквизиты'),
    );
  } finally {
    db.close();
  }
}));

results.push(await runCheck('14. Archive text date search matches Europe/Moscow transfer date rather than UTC date', async () => {
  const db = await openPostalDatabase(crypto.randomUUID());
  try {
    const { postal } = createPostalWorkspace(registry, plan, tare, demo, db, stubPdf);
    const adapter = new SharedPostalAdapter(postal);

    const item = await found(postal, demoSpi.returned);
    const ev = await postal.evaluate({ shipment: item });
    assert(ev.routing.kind === 'single');
    const c = unwrap(await postal.assign({
      commandId: cmd(), shipment: item, previewId: ev.previewId, pair: ev.routing.pair,
      target: { kind: 'new', tareModel: 'box_standard', containerType: 'box', contentsType: 'registered' },
    })).container;
    const { transferred } = await closeAndTransfer(postal, c);

    // Patch transferredAt to 2026-11-28T21:30:00.000Z (= 2026-11-29 00:30 Europe/Moscow)
    const utcEveningMskNextDay = '2026-11-28T21:30:00.000Z';
    await db.write(async tx => {
      const dep = await tx.get('departures', transferred.departure.id);
      const tr = await tx.get('transfers', transferred.departure.id);
      assert(dep && tr);
      dep.transferredAt = utcEveningMskNextDay;
      tr.snapshot.transferredAt = utcEveningMskNextDay;
      await tx.put('departures', dep);
      await tx.put('transfers', tr);
    });

    const mskIso = await adapter.searchArchive({ text: '2026-11-29', field: 'departure' });
    const mskRu = await adapter.searchArchive({ text: '29.11.2026', field: 'all' });
    const utcOnly = await adapter.searchArchive({ text: '2026-11-28', field: 'departure' });
    const utcRuOnly = await adapter.searchArchive({ text: '28.11.2026', field: 'all' });
    assert.equal(mskIso.departures.length, 1);
    assert.equal(mskRu.departures.length, 1);
    assert.equal(utcOnly.departures.length, 0);
    assert.equal(utcRuOnly.departures.length, 0);
  } finally {
    db.close();
  }
}));

if (!results.every(Boolean)) {
  process.exitCode = 1;
} else {
  console.log('All targeted regressions: OK');
}
