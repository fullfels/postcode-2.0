import { expect, test } from 'vitest';
import { createMockPostalService, demoSpi } from './mock-service';
import type { PostalService } from './postal-service';
import type { CommandResult, CreateContainerCommand, Shipment } from './types';

function data<T>(result: CommandResult<T>): T {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.data;
}

async function draft(service: PostalService): Promise<CreateContainerCommand> {
  const { departure } = await service.getWorkspaceState();
  const catalog = await service.getCatalogs();
  return {
    commandId: 'create', departureId: departure!.id, expectedDepartureRevision: departure!.revision,
    pair: catalog.directions[0], tareModel: 'box_standard', containerType: 'box', contentsType: 'registered',
  };
}

async function populated(service: PostalService) {
  const place = data(await service.createContainer(await draft(service))).container;
  const record = await service.lookup(demoSpi.returned);
  if (record.kind !== 'found') throw new Error(record.kind);
  const plan = await service.evaluate({ shipment: record.shipment });
  if (plan.routing.kind !== 'single') throw new Error(plan.routing.kind);
  return data(await service.assign({ commandId: 'assign', previewId: plan.previewId,
    shipment: record.shipment, pair: plan.routing.pair,
    target: { kind: 'existing', containerSpi: place.spi, expectedRevision: place.revision },
  })).container;
}

test('создание, конкурирующая ревизия, повтор, конфликт ID и удаление пустого места', async () => {
  const service = createMockPostalService();
  const command = await draft(service);
  const [left, right] = await Promise.all([
    service.createContainer({ ...command, tareNumber: ' T-1 ' }),
    service.createContainer({ ...command, commandId: 'other' }),
  ]);
  const { container } = data(left);
  expect(container).toMatchObject({ itemCount: 0, status: 'open', tareNumber: 'T-1' });
  expect(right).toMatchObject({ ok: false, error: { code: 'stale_state', entity: 'departure' } });
  expect(await service.createContainer({ ...command, tareNumber: ' T-1 ' })).toEqual(left);
  expect(await service.createContainer({ ...command, tareNumber: 'T-2' })).toEqual({
    ok: false, error: { code: 'command_id_conflict', commandId: 'create' },
  });
  const discard = { commandId: 'discard', containerSpi: container.spi, expectedRevision: container.revision };
  const removed = await service.discardEmptyContainer(discard);
  expect(data(removed).departure.containerSpis).toEqual([]);
  expect(await service.discardEmptyContainer(discard)).toEqual(removed);
  expect(await service.getContainerContents({ containerSpi: container.spi })).toBeUndefined();
  expect(await service.createContainer({ ...command, commandId: 'other' })).toEqual(right);
});

test('справочник связан с вывозом и ограничивает ручную регистрацию и выбор тары', async () => {
  const service = createMockPostalService();
  const command = await draft(service);
  const catalog = await service.getCatalogs();
  expect(catalog).toMatchObject({ version: 'demo-v1', departureId: command.departureId });
  expect(await service.createContainer({ ...command, tareModel: 'bag_standard_32kg', containerType: 'bag' })).toMatchObject({
    ok: false, error: { code: 'validation_error' },
  });
  const record = await service.lookup(demoSpi.returned);
  if (record.kind !== 'found') throw new Error(record.kind);
  const shipment: Shipment = { ...record.shipment, spi: demoSpi.missing,
    origin: catalog.manual.origin[0].code, kind: catalog.manual.kind[0].code,
    category: catalog.manual.category[0].code,
    destination: { postalIndex: '101760', countryCode: catalog.manual.countryCode[0].code },
  };
  expect(data(await service.saveManual({ commandId: 'manual', spi: shipment.spi, shipment,
    permissionGrounds: { operatorConfirmed: true, basisCode: catalog.manual.basisCode[0].code },
  })).shipment).toMatchObject({ spi: demoSpi.missing, source: 'manual_entry' });
});

test('реквизиты меняются с сохранением состава, закрытый снимок остаётся неизменяемым', async () => {
  const service = createMockPostalService();
  const place = await populated(service);
  const ref = { containerSpi: place.spi, expectedRevision: place.revision };
  expect(await service.discardEmptyContainer({ ...ref, commandId: 'not-empty' })).toMatchObject({
    ok: false, error: { code: 'container_not_empty' },
  });
  expect(await service.updateContainerDetails({ ...ref, commandId: 'bad', changes: { ...{ tareModel: 'tray_standard' }, tareNumber: 'T-2' } })).toMatchObject({
    ok: false, error: { code: 'validation_error' },
  });
  const updated = data(await service.updateContainerDetails({ ...ref, commandId: 'edit', changes: { sealNumber: 'P-1' } })).container;
  expect(updated).toMatchObject({ itemSpis: [demoSpi.returned], sealNumber: 'P-1', tareNumber: null, revision: place.revision + 1 });
  expect(await service.updateContainerDetails({ ...ref, commandId: 'stale', changes: { sealNumber: null } })).toMatchObject({
    ok: false, error: { code: 'stale_state', entity: 'container' },
  });
  const result = data(await service.closeContainer({ ...ref, commandId: 'close', expectedRevision: updated.revision, measuredGrossG: 70, details: updated }));
  const closed = { containerSpi: place.spi, expectedRevision: result.container.revision };
  expect(await service.discardEmptyContainer({ ...closed, commandId: 'cannot-delete' })).toMatchObject({
    ok: false, error: { code: 'incompatible_container', reasons: ['status'] },
  });
  expect(await service.updateContainerDetails({ ...closed, commandId: 'cannot-edit', changes: { sealNumber: null } })).toMatchObject({
    ok: false, error: { code: 'incompatible_container', reasons: ['status'] },
  });
  const open = data(await service.reopenContainer({ ...closed, commandId: 'open' })).container;
  data(await service.remove({ containerSpi: place.spi, expectedRevision: open.revision, spi: demoSpi.returned, commandId: 'remove' }));
  expect((await service.getContainerContents({ containerSpi: place.spi }))?.items).toEqual([]);
  expect((await service.getContainerContents({ containerSpi: place.spi, snapshotId: result.container.snapshotId }))?.items).toMatchObject([
    { shipment: { spi: demoSpi.returned, weightG: 19 }, membership: { containerSpi: place.spi } },
  ]);
});

test('сверка хранит физическое число и версии, передача и архив проверяют актуальность', async () => {
  const service = createMockPostalService();
  const place = await populated(service);
  const close = async (revision: number, id: string) => data(await service.closeContainer({
    commandId: 'close-' + id, containerSpi: place.spi, expectedRevision: revision, measuredGrossG: null, details: place,
  }));
  const pack = async (id: string) => {
    const state = await service.getWorkspaceState();
    const dep = state.departure!;
    const manifest = data(await service.ensureManifest({ commandId: 'manifest-' + id, departureId: dep.id, expectedRevision: dep.revision }));
    const documentVersionIds = [...state.documents.filter(doc => doc.current).map(doc => doc.id), manifest.manifest.id];
    for (const documentId of documentVersionIds) {
      data(await service.generatePdf({ documentId, commandId: 'pdf-' + documentId }));
      const attempt = data(await service.startPrint({ documentId, commandId: 'print-' + documentId })).attempt;
      data(await service.recordPrintResult({ attemptId: attempt.id, outcome: 'confirmed', commandId: 'confirm-' + documentId }));
    }
    return { departureId: dep.id, expectedRevision: dep.revision, documentVersionIds };
  };
  const initial = await close(place.revision, '1');
  const before = await pack('1');
  expect(await service.confirmReconciliation({ ...before, commandId: 'bad-count', countedPlaces: 3 })).toEqual({
    ok: false, error: { code: 'count_mismatch', expectedPlaces: 1, countedPlaces: 3 },
  });
  expect(await service.transfer({ ...before, commandId: 'denied' })).toMatchObject({
    ok: false, error: { code: 'not_ready_to_transfer', reasons: [{ code: 'reconciliation_required' }] },
  });
  expect(data(await service.confirmReconciliation({ ...before, commandId: 'count-1', countedPlaces: 1 })))
    .toMatchObject({ countedPlaces: 1, documentVersionIds: before.documentVersionIds, departure: { readyToTransfer: true } });
  const open = data(await service.reopenContainer({ commandId: 'reopen', containerSpi: place.spi, expectedRevision: initial.container.revision })).container;
  expect(await service.transfer({ ...before, commandId: 'stale-transfer' })).toMatchObject({ ok: false, error: { code: 'stale_state' } });
  const closed = await close(open.revision, '2');
  const after = await pack('2');
  expect(after.documentVersionIds).not.toEqual(before.documentVersionIds);
  expect(await service.transfer({ ...after, commandId: 'needs-new-count' })).toMatchObject({
    ok: false, error: { code: 'not_ready_to_transfer', reasons: [{ code: 'reconciliation_required' }] },
  });
  data(await service.confirmReconciliation({ ...after, commandId: 'count-2', countedPlaces: 1 }));
  data(await service.transfer({ ...after, commandId: 'transfer' }));
  const ref = { containerSpi: place.spi, expectedRevision: closed.container.revision };
  expect(await service.discardEmptyContainer({ ...ref, commandId: 'sent-discard' })).toMatchObject({
    ok: false, error: { code: 'departure_transferred' },
  });
  expect(await service.updateContainerDetails({ ...ref, commandId: 'sent-edit', changes: { sealNumber: null } })).toMatchObject({
    ok: false, error: { code: 'departure_transferred' },
  });
  data(await service.startDeparture({ commandId: 'next' }));
  expect((await service.getCatalogs()).departureId).not.toBe(after.departureId);
  const archive = await service.searchArchive({ departureId: before.departureId });
  expect(archive.entries).toHaveLength(1);
  expect(archive.entries[0].documents.filter(doc => doc.current).map(doc => doc.id)).toEqual(after.documentVersionIds);
  expect((await service.getContainerContents({ containerSpi: place.spi }))?.transferred).toBe(true);
});
