import { expect, test } from 'vitest';
import { MockPostalService } from './MockPostalService';
import type { ContainerDraft, Shipment } from '../contracts/PostalService';

const draft: ContainerDraft = {
  route: { containerDirection: '101761', manifestDirection: '108970' },
  tareModelId: 'box', contents: 'ПК', tareNumber: 'BOX-01',
};

async function getShipment(service: MockPostalService, spi = 'IN261116000001'): Promise<Shipment> {
  const lookup = await service.lookup(spi);
  if (lookup.status !== 'found') throw new Error(lookup.status);
  return lookup.shipment;
}

test('создание валидируется и повтор команды не создаёт дубль', async () => {
  const service = new MockPostalService(false);
  expect(await service.listContainers()).toEqual([]);
  expect((await service.changeContainer({ commandId: 'bad', type: 'create', draft: { ...draft, tareModelId: '' } })).status).toBe('invalid_fields');
  const create = { commandId: 'create', type: 'create', draft } as const;
  const result = await service.changeContainer(create);
  expect(result).toMatchObject({ status: 'ok', detail: { container: { grossG: 50, status: 'open' }, shipments: [] } });
  expect(await service.changeContainer(create)).toEqual(result);
  expect((await service.changeContainer({ ...create, draft: { ...draft, tareNumber: 'OTHER' } })).status).toBe('command_id_conflict');
  expect(await service.listContainers()).toHaveLength(1);
});

test('создание и первое вложение атомарны и идемпотентны', async () => {
  const service = new MockPostalService(false);
  const shipment = await getShipment(service);
  const evaluated = await service.evaluate(shipment);
  const command = { commandId: 'create-assign', previewId: evaluated.previewId!, create: draft };
  const wrongRoute = { ...draft, route: { containerDirection: '108980', manifestDirection: '108970' } };
  expect((await service.assign({ ...command, commandId: 'reject', create: wrongRoute })).status).toBe('incompatible');
  expect(await service.listContainers()).toEqual([]);
  const result = await service.assign(command);
  expect(result.status).toBe('assigned');
  if (result.status !== 'assigned') return;
  expect(await service.assign(command)).toEqual(result);
  expect((await service.assign({ ...command, commandId: 'once-more' })).status).toBe('already_assigned');
  expect(await service.listContainers()).toHaveLength(1);
  expect(await service.getContainer(result.operation.container.spi)).toMatchObject({ shipments: [shipment], container: { grossG: 69 } });
});

test('неудачный перенос сохраняет обе ёмкости, успешный обновляет массу и членство', async () => {
  const service = new MockPostalService();
  const shipment = await getShipment(service, 'IN261116000225');
  const selection = await service.evaluate(shipment);
  const [first, second, full] = selection.candidates;
  const assigned = await service.assign({ commandId: 'assign', previewId: selection.previewId!, containerSpi: first.spi, revision: first.revision });
  if (assigned.status !== 'assigned') throw new Error(assigned.status);
  const source = assigned.operation.container;
  const command = { commandId: 'move', type: 'move', spi: source.spi, revision: source.revision, shipmentSpi: shipment.spi, target: full } as const;
  expect((await service.changeContainer(command)).status).toBe('capacity_exceeded');
  expect((await service.getContainer(source.spi))?.container.grossG).toBe(3300);
  expect((await service.getContainer(full.spi))?.container.grossG).toBe(9950);
  const moved = await service.changeContainer({ ...command, commandId: 'ok', target: second });
  expect(moved).toMatchObject({ status: 'ok', detail: { container: { grossG: 3200 } }, target: { container: { grossG: 150 }, shipments: [shipment] } });
  expect(await service.lookup(shipment.spi)).toEqual({ status: 'already_assigned', containerSpi: second.spi });
  expect((await service.changeContainer({ ...command, commandId: 'stale', target: second })).status).toBe('stale_state');
  const target = (await service.getContainer(second.spi))!.container;
  expect((await service.changeContainer({ type: 'remove', commandId: 'remove', spi: target.spi, revision: target.revision, shipmentSpi: shipment.spi })).status).toBe('ok');
  expect((await service.lookup(shipment.spi)).status).toBe('found');
  expect((await service.getContainer(target.spi))?.container.grossG).toBe(50);
});

test('закрытие, снимок, переоткрытие, пустая и переданная ёмкости', async () => {
  const service = new MockPostalService();
  const [source, empty] = await service.listContainers();
  const close = { type: 'close', commandId: 'close', spi: source.spi, revision: source.revision } as const;
  expect((await service.changeContainer({ ...close, commandId: 'empty', spi: empty.spi })).status).toBe('empty_container');
  for (const measuredGrossG of [3199, 10001, 3500.5]) {
    expect((await service.changeContainer({ ...close, commandId: String(measuredGrossG), measuredGrossG })).status).toBe('measurement_out_of_range');
  }
  const closed = await service.changeContainer({ ...close, measuredGrossG: 3300 });
  expect(closed).toMatchObject({ status: 'ok', detail: { snapshot: { grossG: 3300, shipmentCount: 1, office: '114000', catalogVersion: 'mock-v5' } } });
  if (closed.status !== 'ok') return;
  const snapshot = closed.detail.snapshot!;
  const revision = closed.detail.container.revision;
  expect((await service.changeContainer({ type: 'update', commandId: 'closed', spi: source.spi, revision })).status).toBe('closed');
  const opened = await service.changeContainer({ type: 'reopen', commandId: 'open', spi: source.spi, revision });
  expect(opened).toMatchObject({ status: 'ok', affected: { labelContainerSpi: source.spi, reconciliationResetRequired: true } });
  if (opened.status !== 'ok') return;
  expect(opened.detail.container.measuredGrossG).toBeUndefined();
  expect(opened.detail.container.revision).toBe(revision + 1);
  expect(snapshot.grossG).toBe(3300);
  const implicit = await service.changeContainer({ ...close, commandId: 'implicit', revision: opened.detail.container.revision });
  expect(implicit).toMatchObject({ status: 'ok', detail: { snapshot: { grossG: 3200 } } });
  const transferred = (await service.listContainers()).find(item => item.status === 'transferred')!;
  expect((await service.changeContainer({ type: 'reopen', commandId: 'transferred', spi: transferred.spi, revision: transferred.revision })).status).toBe('departure_transferred');
});
