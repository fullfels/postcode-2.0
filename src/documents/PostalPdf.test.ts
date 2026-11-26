import { createCanvas } from '@napi-rs/canvas';
import { BinaryBitmap, Code128Reader, HybridBinarizer, RGBLuminanceSource } from '@zxing/library';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { afterEach, expect, test } from 'vitest';
import { SharedPostalAdapter } from '../application/shared/SharedPostalAdapter';
import { renderSharedPdf } from '../application/shared/projections';
import { createMockPostalService } from '../contracts/shared/mock-service';
import { MockPostalService } from '../application/MockPostalService';
import type { PdfSource } from '../contracts/Documents';
import type { ContainerDraft, ContainerSnapshot } from '../contracts/PostalService';
import { renderPostalPdf } from './generatePdf';

const initialRoute = { containerDirection: '101761', manifestDirection: '108970' };

async function createClosed(service: MockPostalService, spi: string, draft: ContainerDraft, measuredGrossG?: number) {
  const found = await service.lookup(spi);
  if (found.status !== 'found') throw new Error(found.status);
  const preview = await service.evaluate(found.shipment);
  const assigned = await service.assign({ commandId: 'assign-' + spi, previewId: preview.previewId!, create: draft });
  if (assigned.status !== 'assigned') throw new Error(assigned.status);
  const container = assigned.operation.container;
  const closed = await service.changeContainer({ type: 'close', commandId: 'close-' + spi, spi: container.spi, revision: container.revision, measuredGrossG });
  if (closed.status !== 'ok' || !closed.detail.snapshot) throw new Error(closed.status);
  return closed.detail.snapshot;
}

const loadingTasks: ReturnType<typeof getDocument>[] = [];
const load = (bytes: Uint8Array) => {
  const task = getDocument({ data: bytes.slice(), useSystemFonts: false });
  loadingTasks.push(task);
  return task.promise;
};
afterEach(async () => { await Promise.all(loadingTasks.splice(0).map(task => task.destroy())); });
const pageText = async (page: Awaited<ReturnType<Awaited<ReturnType<typeof load>>['getPage']>>) =>
  (await page.getTextContent()).items.map(item => 'str' in item ? item.str : '').join(' ');

async function exportPdf(name: string, bytes: Uint8Array) {
  const folder = process.env.POSTCODE_PDF_OUTPUT;
  if (folder) {
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, name), bytes);
  }
}

async function generate(service: MockPostalService, id: string) {
  const result = await service.generatePdf(id);
  if (result.status !== 'ok') throw new Error(result.status);
  const pdf = await service.getPdf(id);
  if (pdf.status !== 'ok') throw new Error(pdf.status);
  return pdf.value;
}

async function checkBarcode(page: Parameters<typeof pageText>[0], spi: string) {
  const viewport = page.getViewport({ scale: 3 });
  const canvas = createCanvas(viewport.width, viewport.height);
  await page.render({ canvas: canvas as unknown as HTMLCanvasElement, viewport }).promise;
  const pixels = canvas.getContext('2d').getImageData(0, 118 * 3, canvas.width, 48 * 3).data;
  const width = canvas.width, height = 48 * 3;
  const grayscale = Uint8ClampedArray.from({ length: width * height }, (_, index) => pixels[index * 4]);
  const image = new BinaryBitmap(new HybridBinarizer(new RGBLuminanceSource(grayscale, width, height)));
  const decoded = new Code128Reader().decode(image).getText();
  expect(decoded).toBe(spi);
  const scanline = grayscale.slice(width * 40, width * 41);
  const first = scanline.findIndex(pixel => pixel < 80);
  const rightQuietZone = scanline.slice().reverse().findIndex(pixel => pixel < 80);
  expect(first).toBeGreaterThanOrEqual(36);
  expect(rightQuietZone).toBeGreaterThanOrEqual(36);
}

test('ярлык 69 г содержит кириллицу и декодируемый Code 128 из PDF', async () => {
  const service = new MockPostalService(false);
  const snapshot = await createClosed(service, 'IN261116000001', { route: initialRoute, contents: 'ПК', tareModelId: 'box' });
  expect(snapshot).toMatchObject({ office: '114000', grossG: 69, shipmentCount: 1, container: { emptyTareG: 50, spi: '2611301140000001' } });
  const [version] = (await service.getDocuments()).versions;
  const bytes = await generate(service, version.id);
  expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe('%PDF-');
  const pdf = await load(bytes);
  const page = await pdf.getPage(1);
  const extracted = await pageText(page);
  for (const field of ['ДЕМОНСТРАЦИОННЫЙ ЯРЛЫК', 'ОПС 114000', 'ШИ ёмкости: 2611301140000001', 'Направление ёмкости: 101761', 'Направление накладной: 108970', 'Масса брутто: 69 г']) {
    expect(extracted).toContain(field);
  }
  await checkBarcode(page, snapshot.container.spi);
  await exportPdf('label-2611301140000001-69g.pdf', bytes);
});

test('два ярлыка и одна ф.23а для двух видов тары и измеренной массы', async () => {
  const service = new MockPostalService(false);
  const first = await createClosed(service, 'IN261116000001', { route: initialRoute, contents: 'ПК', tareModelId: 'box' });
  const second = await createClosed(service, 'IN261116000004', { route: { ...initialRoute, containerDirection: '140984' }, contents: 'ПК', tareModelId: 'bag' }, 250);
  const manifest = await service.ensureManifest();
  if (manifest.status !== 'ok') throw new Error(manifest.status);
  const docs = (await service.getDocuments()).versions;
  expect(docs.filter(item => item.actuality === 'current').map(item => item.kind)).toEqual(['label', 'label', 'manifest']);
  expect(manifest.value.number).toMatch(/^\d{16}$/);
  const measuredBytes = await generate(service, docs.find(item => item.ownerId === second.container.spi)!.id);
  const measured = await load(measuredBytes);
  expect(await pageText(await measured.getPage(1))).toContain('Масса брутто: 250 г');
  const bytes = await generate(service, manifest.value.id);
  const pdf = await load(bytes);
  const extracted = await pageText(await pdf.getPage(1));
  for (const field of ['Общая накладная ф.23а', 'Дата: 30.11.2026', 'ОПС 114000', first.container.spi, second.container.spi,
    '108970', 'Коробка: 1', 'Мешок: 1', 'Итого физических мест: 2', '250']) expect(extracted).toContain(field);
  await exportPdf('label-2611301140000002-250g.pdf', measuredBytes);
  await exportPdf('manifest-2611301140000101-two-places.pdf', bytes);
});

test('длинные строки переносятся и накладная продолжает таблицу на второй странице', async () => {
  const service = new MockPostalService(false);
  const base = await createClosed(service, 'IN261116000001', { route: initialRoute, contents: 'ПК', tareModelId: 'box' });
  const places: ContainerSnapshot[] = Array.from({ length: 36 }, (_, index) => ({
    ...base, id: String(index), container: { ...base.container, spi: '261130114000' + String(index + 1).padStart(4, '0'),
      model: 'Стандартная модель тары для длинной строки накладной' },
  }));
  const source: PdfSource = { kind: 'manifest', snapshot: { id: 'pagination', departureId: 'тест', office: '114000',
    date: '30.11.2026', number: '2611301140000101', places } };
  const bytes = await renderPostalPdf(source, 1);
  const pdf = await load(bytes);
  expect(pdf.numPages).toBeGreaterThan(1);
  const last = await pageText(await pdf.getPage(pdf.numPages));
  expect(last).toContain('ШИ ёмкости');
  expect(last).toContain('Итого физических мест: 36');
  const contents = (await Promise.all(Array.from({ length: pdf.numPages }, async (_, index) => pageText(await pdf.getPage(index + 1))))).join(' ');
  for (const place of places) expect(contents).toContain(place.container.spi);
  await exportPdf('manifest-pagination-36-places.pdf', bytes);
});

test('штрихкод и кириллица в PDF, сохранённом общим пакетом', async () => {
  const service = new SharedPostalAdapter(createMockPostalService({ renderPdf: renderSharedPdf }));
  const found = await service.lookup('IN261116000001');
  if (found.status !== 'found') throw new Error(found.status);
  const idea = await service.evaluate(found.shipment);
  const assigned = await service.assign({ commandId: 'shared-assign', previewId: idea.previewId!,
    create: { route: initialRoute, contents: 'ПК', tareModelId: 'box_standard' } });
  if (assigned.status !== 'assigned') throw new Error(assigned.status);
  const { spi, revision } = assigned.operation.container;
  const closed = await service.changeContainer({ type: 'close', commandId: 'shared-close', spi, revision });
  if (closed.status !== 'ok') throw new Error(closed.status);
  const [version] = (await service.getDocuments()).versions;
  expect((await service.generatePdf(version.id)).status).toBe('ok');
  const bytes = await service.getPdf(version.id);
  if (bytes.status !== 'ok') throw new Error(bytes.status);
  const pdf = await load(bytes.value);
  const page = await pdf.getPage(1);
  expect(await pageText(page)).toContain('Масса брутто: 69 г');
  await checkBarcode(page, spi);
  await exportPdf('shared-label-69g.pdf', bytes.value);
});
