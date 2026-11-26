import fontkit from '@pdf-lib/fontkit';
import bwip from 'bwip-js/generic';
import { PDFDocument, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import type { PdfSource } from '../contracts/Documents';
import fontUrl from './fonts/Onest.ttf?inline';

const ink = rgb(0.09, 0.14, 0.21);
const line = rgb(0.83, 0.86, 0.90);
const black = rgb(0, 0, 0);
const notice = 'Демонстрационный шаблон. Формат заказчиком не подтверждён.';
let fontBytes: Promise<ArrayBuffer> | undefined;

const text = (page: PDFPage, font: PDFFont, value: string, x: number, y: number, size = 11) =>
  page.drawText(value, { x, y, size, font, color: ink });

function barcode(page: PDFPage, spi: string) {
  const [symbol] = bwip.raw({ bcid: 'code128', text: spi });
  if (!symbol || !('sbs' in symbol)) throw new Error('Code 128 encoding failed');
  const moduleWidth = 1;
  const quietModules = 12;
  const totalWidth = (symbol.sbs.reduce((a, b) => a + b, 0) + quietModules * 2) * moduleWidth;
  let x = (page.getWidth() - totalWidth) / 2 + quietModules * moduleWidth;
  symbol.sbs.forEach((modules, index) => {
    const width = modules * moduleWidth;
    if (index % 2 === 0) page.drawRectangle({ x, y: 69, width, height: 48, color: black });
    x += width;
  });
}

function wrap(value: string, font: PDFFont, width: number) {
  const lines: string[] = [];
  let current = '';
  for (const word of value.split(/\s+/)) {
    if (font.widthOfTextAtSize(current ? current + ' ' + word : word, 10) <= width) {
      current = current ? current + ' ' + word : word;
    } else {
      if (current) lines.push(current);
      current = '';
      for (const character of word) {
        if (font.widthOfTextAtSize(current + character, 10) > width) {
          lines.push(current);
          current = '';
        }
        current += character;
      }
    }
  }
  if (current) lines.push(current);
  return lines;
}

export async function renderPostalPdf(source: PdfSource, version: number): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  fontBytes ??= fetch(fontUrl).then(response => {
    if (!response.ok) throw new Error('PDF font unavailable');
    return response.arrayBuffer();
  }).catch(error => { fontBytes = undefined; throw error; });
  const font = await pdf.embedFont(await fontBytes, { subset: true });
  const title = source.kind === 'label' ? 'Ярлык ёмкости' : 'Общая накладная ф.23а';
  pdf.setTitle(title);
  pdf.setLanguage('ru-RU');

  if (source.kind === 'label') {
    const { container, office, grossG, shipmentCount } = source.snapshot;
    const page = pdf.addPage([340, 235]);
    text(page, font, 'ДЕМОНСТРАЦИОННЫЙ ЯРЛЫК', 24, 205, 16);
    text(page, font, 'ОПС ' + office + '  ·  Версия ' + version, 24, 184);
    text(page, font, 'ШИ ёмкости: ' + container.spi, 24, 164, 14);
    text(page, font, 'Направление ёмкости: ' + container.route.containerDirection, 24, 146);
    text(page, font, 'Направление накладной: ' + container.route.manifestDirection, 24, 130);
    barcode(page, container.spi);
    text(page, font, container.spi, (340 - font.widthOfTextAtSize(container.spi, 12)) / 2, 53, 12);
    text(page, font, 'Масса брутто: ' + grossG + ' г  ·  Вложений: ' + shipmentCount, 24, 36);
    text(page, font, container.tare + ' / ' + container.model, 24, 22, 9);
    text(page, font, notice, 24, 9, 7.5);
    return pdf.save();
  }

  const { number, date, office, places } = source.snapshot;
  const cols = [36, 76, 211, 323, 496];
  let page: PDFPage;
  let y: number;
  const nextPage = () => {
    page = pdf.addPage([595, 842]);
    text(page, font, 'Общая накладная ф.23а', 36, 795, 21);
    text(page, font, '№ ' + number + '  ·  Версия ' + version, 36, 770, 13);
    text(page, font, 'Дата: ' + date + '  ·  ОПС ' + office, 36, 752);
    text(page, font, notice, 36, 33, 9);
    const labels = ['Место', 'ШИ ёмкости', 'Направление', 'Вид / модель тары', 'Брутто, г'];
    labels.forEach((label, index) => text(page, font, label, cols[index], 715, 10));
    page.drawLine({ start: { x: 36, y: 705 }, end: { x: 559, y: 705 }, color: line });
    y = 689;
    return page;
  };
  page = nextPage();
  y = 689;
  const counts = new Map<string, number>();
  places.forEach(({ container, grossG }, index) => {
    const rows = wrap(container.tare + ' / ' + container.model, font, 160);
    const height = Math.max(rows.length * 14 + 8, 24);
    if (y - height < 66) nextPage();
    const cells = [String(index + 1), container.spi, container.route.manifestDirection, '', String(grossG)];
    cells.forEach((value, col) => text(page, font, value, cols[col], y, 10));
    rows.forEach((value, row) => text(page, font, value, cols[3], y - row * 14, 10));
    page.drawLine({ start: { x: 36, y: y - height + 8 }, end: { x: 559, y: y - height + 8 }, color: line });
    y -= height;
    counts.set(container.tare, (counts.get(container.tare) ?? 0) + 1);
  });
  if (y - counts.size * 16 < 85) nextPage();
  text(page, font, 'Итого физических мест: ' + places.length, 36, y - 8, 14);
  y -= 29;
  counts.forEach((count, name) => {
    text(page, font, name + ': ' + count, 36, y);
    y -= 16;
  });
  pdf.getPages().forEach((item, index) => text(item, font, 'Стр. ' + (index + 1) + ' / ' + pdf.getPageCount(), 493, 33, 9));
  return pdf.save();
}
