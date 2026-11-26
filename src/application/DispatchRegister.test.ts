import { expect, test, vi } from 'vitest';
import { MockPostalService } from './MockPostalService';
import type { Container } from '../contracts/PostalService';

const box = '2611301140000001';
const bag = '2611301140000002';
const manifest = '2611301140000101';
const sender = 'IN261116000001';
const bytes = new Uint8Array([37, 80, 68, 70, 45, 49]);
const mock = () => new MockPostalService(false, async () => bytes);

async function append(service: MockPostalService, spi = sender) {
  const found = await service.lookup(spi);
  if (found.status !== 'found') throw Error(found.status);
  const plan = await service.evaluate(found.shipment);
  const result = await service.assign({ commandId: 'assign-' + spi, previewId: plan.previewId!, create: {
    route: plan.route!, contents: 'ПК', tareModelId: spi === sender ? 'box' : 'bag', tareNumber: 'Номер-' + spi, sealNumber: 'Пломба-' + spi,
  } });
  if (result.status !== 'assigned') throw Error(result.status);
  return result.operation.container;
}

async function seal(service: MockPostalService, container: Container) {
  const result = await service.changeContainer({ type: 'close', commandId: 'close-' + container.spi + '-' + container.revision, spi: container.spi, revision: container.revision });
  if (result.status !== 'ok') throw Error(result.status);
  return result.detail.container;
}

async function printAll(service: MockPostalService) {
  expect((await service.ensureManifest()).status).toBe('ok');
  const view = await service.getDeparture();
  for (const version of view.documents) {
    expect((await service.generatePdf(version.id)).status).toBe('ok');
    const attempt = await service.startPrint(version.id);
    if (attempt.status !== 'ok') throw Error(attempt.status);
    expect((await service.recordPrintResult(attempt.value.id, 'confirmed')).status).toBe('ok');
  }
  return service.getDeparture();
}

test('пустой состав, открытая ёмкость, отсутствие PDF и печати блокируют разные этапы', async () => {
  const service = mock();
  const empty = await service.getDeparture();
  expect(empty.blockers).toEqual([{ kind: 'empty' }]);
  expect((await service.transfer({ token: empty.token, commandId: 'empty' })).status).toBe('not_ready');
  const open = await append(service);
  expect((await service.getDeparture()).blockers).toEqual([{ kind: 'open', ownerId: open.spi }]);
  await seal(service, open);
  const noPdf = await service.getDeparture();
  expect(noPdf.blockers.map(item => item.kind)).toEqual(['pdf', 'pdf']);
  await service.ensureManifest();
  for (const doc of (await service.getDeparture()).documents) await service.generatePdf(doc.id);
  const unprinted = await service.getDeparture();
  expect(unprinted.blockers.map(item => item.kind)).toEqual(['print', 'print']);
  expect((await service.confirmReconciliation({ token: unprinted.token, countedPlaces: 1, commandId: 'unprinted' })).status).toBe('not_ready');
});

test('сверка двух мест явная, несоответствие блокирует, новая версия делает сверку устаревшей', async () => {
  const service = mock();
  const first = await seal(service, await append(service));
  await seal(service, await append(service, 'IN261116000004'));
  const printed = await printAll(service);
  expect(printed).toMatchObject({ totalPlaces: 2, readyForReconciliation: true, reconciled: false, readyForTransfer: false,
    places: [{ tare: 'Коробка', count: 1 }, { tare: 'Мешок', count: 1 }] });
  expect((await service.transfer({ token: printed.token, commandId: 'unsynced' })).status).toBe('not_ready');
  const command = { token: printed.token, countedPlaces: 2 };
  expect((await service.confirmReconciliation({ ...command, countedPlaces: 1, commandId: 'wrong-count' })).status).toBe('count_mismatch');
  expect(await service.confirmReconciliation({ ...command, commandId: 'good-count' })).toMatchObject({ departure: { readyForTransfer: true } });
  const reopened = await service.changeContainer({ type: 'reopen', commandId: 'reopen', spi: first.spi, revision: first.revision });
  if (reopened.status !== 'ok') throw Error(reopened.status);
  expect((await service.getDeparture()).reconciled).toBe(false);
  await seal(service, reopened.detail.container);
  const renewed = await printAll(service);
  expect(renewed.documents.find(item => item.ownerId === first.spi)?.version).toBe(2);
  expect(renewed.readyForTransfer).toBe(false);
  expect((await service.transfer({ token: printed.token, commandId: 'stale' })).status).toBe('stale_state');
  expect((await service.transfer({ token: renewed.token, commandId: 'still-unreconciled' })).status).toBe('not_ready');
});

test('передача фиксирует архив, защищает от повторов, а архивный поиск и печать переживают новый вывоз в сессии', async () => {
  const service = mock();
  await seal(service, await append(service));
  await seal(service, await append(service, 'IN261116000004'));
  const printed = await printAll(service);
  await service.confirmReconciliation({ token: printed.token, countedPlaces: 2, commandId: 'count' });
  const command = { token: printed.token, commandId: 'handover' };
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-30T21:30:00Z'));
  try {
    const delivered = await service.transfer(command);
    expect(delivered).toMatchObject({ status: 'ok', departure: { status: 'transferred' } });
    expect(await service.transfer(command)).toEqual(delivered);
    expect((await service.transfer({ ...command, commandId: 'again' })).status).toBe('already_transferred');
  } finally { vi.useRealTimers(); }
  expect(await service.getArchiveForContainer(box)).toBe(printed.id);
  const frozen = await service.getArchiveDetail(printed.id);
  expect(frozen?.snapshot.versionIds).toHaveLength(3);
  expect(frozen?.snapshot.containers.map(item => item.container.spi)).toEqual([box, bag]);
  const live = await service.getContainer(box);
  expect(live?.container.status).toBe('transferred');
  expect((await service.changeContainer({ type: 'reopen', commandId: 'denied', spi: box, revision: live!.container.revision })).status).toBe('departure_transferred');
  const after = await service.createDeparture({ commandId: 'next', departureId: printed.id });
  expect(after).toMatchObject({ status: 'ok', departure: { id: 'ВЫВ-0002', totalPlaces: 0 } });
  expect(await service.getArchiveDetail(printed.id)).toEqual(frozen);
  for (const [field, text] of [
    ['departure', printed.id], ['container', bag], ['document', manifest], ['direction', '101761'], ['direction', '108970'],
    ['shipment', sender], ['tare', 'Номер-' + sender], ['seal', 'Пломба-' + sender], ['departure', '01.12.2026'],
  ] as const) expect((await service.searchArchive({ field, text })).departures.map(item => item.id)).toEqual([printed.id]);
  expect((await service.searchArchive({ from: '2026-12-01', to: '2026-12-01', direction: '140984' })).containers.map(item => item.snapshot.container.spi)).toEqual([bag]);
  expect((await service.searchArchive({ from: '2026-11-30', to: '2026-11-30' })).departures).toEqual([]);
  const label = frozen!.documents.find(item => item.ownerId === box)!;
  const saved = await service.getPdf(label.id);
  const reprint = await service.startPrint(label.id);
  if (reprint.status !== 'ok') throw Error(reprint.status);
  await service.recordPrintResult(reprint.value.id, 'confirmed');
  const archivedLabel = (await service.getArchiveDetail(printed.id))!.documents.find(item => item.id === label.id);
  expect(archivedLabel).toMatchObject({ version: label.version, number: label.number });
  expect(archivedLabel?.attempts).toHaveLength(2);
  expect(await service.getPdf(label.id)).toEqual(saved);
  expect((await service.getArchiveDetail(printed.id))?.snapshot).toEqual(frozen?.snapshot);
});
