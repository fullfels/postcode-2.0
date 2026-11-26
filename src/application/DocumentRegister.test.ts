import { expect, it, vi } from 'vitest';
import type { DocumentResult, PdfSource } from '../contracts/Documents';
import type { Container } from '../contracts/PostalService';
import { MockPostalService } from './MockPostalService';

function unwrap<T>(result: DocumentResult<T>): T {
  if (result.status !== 'ok') throw new Error(result.status);
  return result.value;
}

const raw = Uint8Array.of(37, 80, 68, 70);
const firstSpi = '2611301140000001';
const secondSpi = '2611301140000002';

async function create(service: MockPostalService, index: 1 | 2) {
  const spi = index === 1 ? 'IN261116000001' : 'IN261116000004';
  const result = await service.lookup(spi);
  if (result.status !== 'found') throw new Error(result.status);
  const preview = await service.evaluate(result.shipment);
  const assigned = await service.assign({ commandId: 'assign-' + index, previewId: preview.previewId!, create: {
    route: preview.route!, contents: 'ПК', tareModelId: index === 1 ? 'box' : 'bag',
  } });
  if (assigned.status !== 'assigned') throw new Error(assigned.status);
  return assigned.operation.container;
}

async function close(service: MockPostalService, container: Container) {
  const result = await service.changeContainer({ type: 'close', commandId: 'close-' + container.spi + '-' + container.revision,
    spi: container.spi, revision: container.revision });
  if (result.status !== 'ok') throw new Error(result.status);
  return result.detail.container;
}

async function reopen(service: MockPostalService, container: Container) {
  const result = await service.changeContainer({ type: 'reopen', commandId: 'reopen-' + container.spi + '-' + container.revision,
    spi: container.spi, revision: container.revision });
  if (result.status !== 'ok') throw new Error(result.status);
  return result.detail.container;
}

it('пустой или открытый вывоз блокирует ф.23а, ярлык отдельной закрытой ёмкости доступен', async () => {
  const render = vi.fn(async () => raw);
  const service = new MockPostalService(false, render);
  expect(await service.ensureManifest()).toEqual({ status: 'not_ready' });
  await close(service, await create(service, 1));
  const second = await create(service, 2);
  expect(await service.ensureManifest()).toEqual({ status: 'not_ready' });
  const [label] = (await service.getDocuments()).versions;
  unwrap(await service.generatePdf(label.id));
  unwrap(await service.generatePdf(label.id));
  expect(render).toHaveBeenCalledTimes(1);
  await close(service, second);
  const manifest = unwrap(await service.ensureManifest());
  expect(unwrap(await service.ensureManifest())).toEqual(manifest);
  expect((await service.getDocuments()).versions).toHaveLength(3);
});

it('параллельная генерация объединяется, ошибка сохраняется, повтор использует ту же версию', async () => {
  const success = async (_source: PdfSource, _version: number) => raw;
  const render = vi.fn(success).mockRejectedValueOnce(new Error('demo'));
  const service = new MockPostalService(false, render);
  await close(service, await create(service, 1));
  const [label] = (await service.getDocuments()).versions;
  const results = await Promise.all([service.generatePdf(label.id), service.generatePdf(label.id)]);
  expect(results).toEqual([{ status: 'generation_failed' }, { status: 'generation_failed' }]);
  expect(render).toHaveBeenCalledTimes(1);
  expect((await service.getDocuments()).versions[0].generation).toBe('generation_failed');
  expect(unwrap(await service.generatePdf(label.id))).toMatchObject({ id: label.id, number: label.number, version: label.version });
  expect(render.mock.calls[0]).toEqual(render.mock.calls[1]);
});

it('запоздавшая генерация заменённой версии не записывает PDF', async () => {
  let settle: (bytes: Uint8Array) => void = () => {};
  const service = new MockPostalService(false, () => new Promise(resolve => { settle = resolve; }));
  const closed = await close(service, await create(service, 1));
  const [version] = (await service.getDocuments()).versions;
  const generation = service.generatePdf(version.id);
  await reopen(service, closed);
  settle(raw);
  expect(await generation).toEqual({ status: 'superseded' });
  expect(await service.getPdf(version.id)).toEqual({ status: 'not_ready' });
  expect((await service.getDocuments()).versions[0].actuality).toBe('superseded');
});

it('печать подтверждает оператор, повторы и сбои сохраняются без замены PDF', async () => {
  const service = new MockPostalService(false, async () => raw);
  await close(service, await create(service, 1));
  const [label] = (await service.getDocuments()).versions;
  expect(await service.startPrint(label.id)).toEqual({ status: 'not_ready' });
  unwrap(await service.generatePdf(label.id));
  const first = unwrap(await service.startPrint(label.id));
  expect(first.status).toBe('pending');
  expect(unwrap(await service.startPrint(label.id)).id).toBe(first.id);
  unwrap(await service.recordPrintResult(first.id, 'cancelled'));
  const second = unwrap(await service.startPrint(label.id));
  unwrap(await service.recordPrintResult(second.id, 'confirmed'));
  expect(await service.recordPrintResult(second.id, 'failed')).toEqual({ status: 'print_finalized' });
  const third = unwrap(await service.startPrint(label.id));
  unwrap(await service.recordPrintResult(third.id, 'failed', 'Демонстрационный сбой'));
  const [latest] = (await service.getDocuments()).versions;
  expect(latest.attempts.map(attempt => attempt.status)).toEqual(['cancelled', 'confirmed', 'failed']);
  expect(latest).toMatchObject({ id: label.id, version: label.version, number: label.number });
  expect(unwrap(await service.getPdf(label.id))).toEqual(raw);
});

it('переоткрытие заменяет одну пару документов и сбрасывает готовность даже при поздней печати', async () => {
  const service = new MockPostalService(false, async () => raw);
  const first = await close(service, await create(service, 1));
  await close(service, await create(service, 2));
  const manifest = unwrap(await service.ensureManifest());
  const before = await service.getDocuments();
  for (const version of before.versions) {
    unwrap(await service.generatePdf(version.id));
    const attempt = unwrap(await service.startPrint(version.id));
    unwrap(await service.recordPrintResult(attempt.id, 'confirmed'));
  }
  const late = unwrap(await service.startPrint(manifest.id));
  expect((await service.getDocuments()).readyForReconciliation).toBe(true);
  const reopened = await reopen(service, first);
  unwrap(await service.recordPrintResult(late.id, 'confirmed'));
  const after = await service.getDocuments();
  expect(after.reconciliationRevision).toBe(before.reconciliationRevision + 1);
  expect(after.readyForReconciliation).toBe(false);
  expect(after.versions.filter(version => version.actuality === 'current').map(version => version.ownerId)).toEqual([secondSpi]);
  expect(unwrap(await service.getPdf(manifest.id))).toEqual(raw);
  expect(await service.startPrint(manifest.id)).toEqual({ status: 'superseded' });
  await close(service, reopened);
  const renewed = unwrap(await service.ensureManifest());
  expect(renewed).toMatchObject({ number: manifest.number, version: 2 });
  expect((await service.getDocuments()).versions.find(version => version.actuality === 'current' && version.ownerId === firstSpi))
    .toMatchObject({ number: firstSpi, version: 2 });
  expect((await service.getDocuments()).readyForReconciliation).toBe(false);
  const inserted = await service.changeContainer({ type: 'create', commandId: 'new-place', draft: {
    route: first.route, contents: 'ПК', tareModelId: 'box',
  } });
  expect(inserted.status).toBe('ok');
  expect(await service.ensureManifest()).toEqual({ status: 'not_ready' });
  expect((await service.getDocuments()).versions.find(version => version.id === renewed.id)?.actuality).toBe('superseded');
});
