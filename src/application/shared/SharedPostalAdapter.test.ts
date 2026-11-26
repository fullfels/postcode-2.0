import { expect, test } from 'vitest';
import { createMockPostalService } from '../../contracts/shared/mock-service';
import type { Assignment, AssignmentResult, Container, Lookup, Route } from '../../contracts/PostalService';
import { SharedPostalAdapter } from './SharedPostalAdapter';
import { renderSharedPdf } from './projections';

const primary = { containerDirection: '101761', manifestDirection: '108970' };
const box = 'box_standard';
const bag = 'bag_standard_10kg';
const spec = (item: Lookup) => { if (item.status !== 'found') throw new Error(item.status); return item.shipment; };
const assigned = (item: AssignmentResult) => { if (item.status !== 'assigned') throw new Error(item.status); return item.operation.container; };

async function plan(service: SharedPostalAdapter, spi: string, route?: Route) {
  return service.evaluate(spec(await service.lookup(spi)), route);
}

async function insert(service: SharedPostalAdapter, spi: string, tareModelId = box) {
  const view = await plan(service, spi);
  return assigned(await service.assign({ commandId: crypto.randomUUID(), previewId: view.previewId!,
    create: { route: view.route!, tareModelId, contents: 'ПК' } }));
}

async function shut(service: SharedPostalAdapter, place: Container) {
  const result = await service.changeContainer({ type: 'close', spi: place.spi, revision: place.revision, commandId: crypto.randomUUID() });
  if (result.status !== 'ok') throw new Error(result.status);
  return result.detail;
}

test('контрольные ШИ общего пакета и правка маршрута', async () => {
  const service = new SharedPostalAdapter(createMockPostalService());
  const returned = spec(await service.lookup('IN261116000001'));
  expect(returned.weightG).toBe(19);
  expect((await service.evaluate(returned)).route).toMatchObject(primary);
  expect((await service.evaluate({ ...returned, postalIndex: '140000' })).route?.containerDirection).toBe('108980');
  expect((await plan(service, 'IN261116000004')).route?.containerDirection).toBe('140984');
  const choice = await plan(service, 'IN261116000219');
  expect(choice.routes).toHaveLength(2);
  expect(choice.route).toBeUndefined();
  expect((await plan(service, 'IN261116000219', choice.routes[1])).route).toEqual(choice.routes[1]);
  expect((await plan(service, 'IN261116900001')).status).toBe('blocked');
  expect((await plan(service, 'IN261116900002')).status).toBe('no_route');
  expect((await service.lookup('IN261116900003')).status).toBe('source_conflict');
  expect((await service.lookup('IN261116900004')).status).toBe('source_unavailable');
  expect((await service.lookup('IN261116900004')).status).toBe('found');
  expect((await service.lookup('IN261116999999')).status).toBe('not_found');
  expect((await service.saveManual({ spi: 'IN261116999999', origin: 'return', kind: 'letter', category: 'declared_value',
    weightG: 19, postalIndex: '101760', countryCode: '643',
    permissionGrounds: { operatorConfirmed: true, basisCode: 'synthetic_demo_confirmation' } })).status).toBe('found');
  expect((await service.lookup('abc')).status).toBe('invalid_format');
});

test('переполнение, перенос и отказ неподдерживаемой записи', async () => {
  const service = new SharedPostalAdapter(createMockPostalService());
  const heavy = await insert(service, 'IN261116900005');
  expect(heavy.grossG).toBe(9950);
  const fresh = await plan(service, 'IN261116900006');
  expect(fresh.candidates.find(item => item.spi === heavy.spi)?.compatible).toBe(false);
  expect(await service.assign({ commandId: 'overflow', previewId: fresh.previewId!, containerSpi: heavy.spi, revision: heavy.revision })).toEqual({ status: 'capacity_exceeded' });
  const light = await insert(service, 'IN261116900006');
  const target = await insert(service, 'IN261116000001');
  expect((await service.getTransferCandidates(light.spi, 'IN261116900006')).some(item => item.spi === target.spi && item.compatible)).toBe(true);
  expect((await service.changeContainer({ type: 'move', commandId: 'move', spi: light.spi, revision: light.revision,
    shipmentSpi: 'IN261116900006', target: { spi: target.spi, revision: target.revision } })).status).toBe('ok');
  expect(await service.lookup('IN261116900006')).toEqual({ status: 'already_assigned', containerSpi: target.spi });
  expect((await service.changeContainer({ type: 'create', commandId: 'none', draft: { route: primary, contents: 'ПК', tareModelId: box } })).status).toBe('invalid_fields');
  expect((await service.changeContainer({ type: 'update', commandId: 'none', spi: target.spi, revision: target.revision })).status).toBe('invalid_fields');
});

test('PDF рендерится через общий сервис, повтор сохраняет байты, архив связан с вывозом', async () => {
  const service = new SharedPostalAdapter(createMockPostalService({ renderPdf: renderSharedPdf, failFirstPdf: true }));
  const returned = await insert(service, 'IN261116000001');
  await shut(service, returned);
  await shut(service, await insert(service, 'IN261116000004', bag));
  const { versions } = await service.getDocuments();
  const label = versions.find(item => item.ownerId === returned.spi)!;
  expect((await service.generatePdf(label.id)).status).toBe('generation_failed');
  const retry = await service.generatePdf(label.id);
  expect(retry).toMatchObject({ status: 'ok', value: { id: label.id, version: 1, generation: 'generated' } });
  const before = await service.getPdf(label.id);
  if (before.status !== 'ok') throw new Error(before.status);
  expect(new TextDecoder().decode(before.value.subarray(0, 5))).toBe('%PDF-');
  const manifest = await service.ensureManifest();
  expect(manifest.status).toBe('ok');
  const printed = (await service.getDocuments()).versions;
  for (const item of printed) {
    expect((await service.generatePdf(item.id)).status).toBe('ok');
    const start = await service.startPrint(item.id);
    if (start.status !== 'ok') throw new Error(start.status);
    expect((await service.recordPrintResult(start.value.id, 'confirmed')).status).toBe('ok');
  }
  const view = await service.getDeparture();
  expect(view.readyForReconciliation).toBe(true);
  expect((await service.confirmReconciliation({ token: view.token, commandId: 'wrong', countedPlaces: 1 })).status).toBe('count_mismatch');
  expect((await service.confirmReconciliation({ token: view.token, commandId: 'right', countedPlaces: 2 })).status).toBe('ok');
  expect((await service.transfer({ token: view.token, commandId: 'transfer' })).status).toBe('ok');
  expect((await service.createDeparture({ departureId: view.id, commandId: 'next' })).status).toBe('ok');
  const detail = await service.getArchiveDetail(view.id);
  expect(detail?.documents).toHaveLength(3);
  expect((await service.searchArchive({ field: 'shipment', text: 'IN261116000001' })).containers).toHaveLength(1);
  const reprint = await service.startPrint(label.id);
  expect(reprint.status).toBe('ok');
  expect(await service.getPdf(label.id)).toEqual(before);
});

test('после неопределённого ответа повтор вложения отправляет тот же ID и DTO', async () => {
  const core = createMockPostalService();
  const calls: Parameters<typeof core.assign>[0][] = [];
  const service = new SharedPostalAdapter({ ...core, async assign(command) {
    calls.push(structuredClone(command));
    const answer = await core.assign(command);
    if (calls.length === 1) throw new Error('Ответ потерян');
    return answer;
  } });
  const preview = await plan(service, 'IN261116000001');
  const command: Assignment = { commandId: 'first', previewId: preview.previewId!, create: { route: primary, contents: 'ПК', tareModelId: box } };
  await expect(service.assign(command)).rejects.toThrow('Ответ потерян');
  expect((await service.assign({ ...command, commandId: 'from-next-click' })).status).toBe('assigned');
  expect(calls[1]).toEqual(calls[0]);
  expect(await service.listContainers()).toHaveLength(1);
});

test('переоткрытие заменяет ярлык, завершившийся поздно рендер не сохраняется', async () => {
  let release!: (bytes: Uint8Array) => void;
  let notify!: () => void;
  const started = new Promise<void>(resolve => { notify = resolve; });
  const render = () => new Promise<Uint8Array>(resolve => { release = resolve; notify(); });
  const service = new SharedPostalAdapter(createMockPostalService({ renderPdf: render }));
  const first = await shut(service, await insert(service, 'IN261116000001'));
  const label = (await service.getDocuments()).versions[0];
  const rendering = service.generatePdf(label.id);
  await started;
  const opened = await service.changeContainer({ type: 'reopen', spi: first.container.spi, revision: first.container.revision, commandId: 'reopen' });
  if (opened.status !== 'ok') throw new Error(opened.status);
  release(new TextEncoder().encode('%PDF-'));
  expect(await rendering).toEqual({ status: 'superseded' });
  expect((await service.getPdf(label.id)).status).not.toBe('ok');
  await shut(service, opened.detail.container);
  const versions = (await service.getDocuments()).versions;
  expect(versions.find(item => item.actuality === 'current')).toMatchObject({ version: 2, number: label.number });
  expect(versions.find(item => item.id === label.id)?.actuality).toBe('superseded');
});
