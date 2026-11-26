import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';

const box = '2611301140000001';
const bag = '2611301140000004';
const waybill = '2611301140000101';

async function assignAndClose(page: Page, shipment: string, container: string) {
  await page.getByRole('navigation', { name: 'Рабочее место' }).getByRole('link', { name: 'Обработка', exact: true }).click();
  const scan = page.getByLabel('Штриховой идентификатор');
  await scan.fill(shipment);
  await scan.press('Enter');
  await page.getByRole('button', { name: 'Подтвердить вложение' }).click();
  await expect(page.getByRole('row').filter({ hasText: shipment }).getByText('Вложено', { exact: true })).toBeVisible();
  await page.getByRole('navigation', { name: 'Рабочее место' }).getByRole('link', { name: 'Ёмкости', exact: true }).click();
  await page.getByRole('link', { name: 'Подробнее о ёмкости ' + container }).click();
  await page.getByRole('button', { name: 'Закрыть ёмкость', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Закрыть ёмкость' }).click();
  await expect(page.getByText('Закрыта', { exact: true })).toBeVisible();
}

async function documents(page: Page) {
  await page.getByRole('navigation', { name: 'Рабочее место' }).getByRole('link', { name: 'Документы', exact: true }).click();
  await expect(page.getByRole('table', { name: 'Комплект текущего вывоза' })).toBeVisible();
}

const row = (page: Page, title: string) =>
  page.getByRole('table', { name: 'Комплект текущего вывоза' }).getByRole('row').filter({ hasText: title });

async function generate(page: Page, title: string) {
  const document = row(page, title);
  await document.getByRole('button', { name: 'Сформировать PDF' }).click();
  await expect(document.getByText('PDF сформирован', { exact: true })).toBeVisible();
}

test('сквозной ярлык, предпросмотр, скачивание PDF и явное подтверждение печати', async ({ page }, info) => {
  await page.goto('/?postal=fixture-two-places');
  await assignAndClose(page, 'IN261116000001', box);
  await page.getByRole('link', { name: 'Ярлык и печать' }).click();
  const label = 'Ярлык ёмкости №1';
  await expect(row(page, 'Накладная ф.23а').getByRole('button', { name: 'Сформировать PDF' })).toBeDisabled();
  await generate(page, label);
  await page.screenshot({ path: info.outputPath('D01.png') });
  await row(page, label).getByRole('button', { name: label }).click();
  await expect(page.getByRole('img', { name: 'PDF: Ярлык ёмкости, страница 1' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(info.project.use.viewport?.width);
  await page.screenshot({ path: info.outputPath('D03.png') });
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: 'Скачать PDF' }).click()]);
  expect(download.suggestedFilename()).toBe(box + '-v1.pdf');
  const path = await download.path();
  expect((await readFile(path)).subarray(0, 5).toString()).toBe('%PDF-');
  await page.getByRole('button', { name: 'Печать', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Результат печати' });
  await expect(dialog).toBeVisible();
  await page.screenshot({ path: info.outputPath('D06.png') });
  await dialog.getByRole('button', { name: 'Закрыть без подтверждения' }).click();
  await page.getByRole('button', { name: 'Закрыть предпросмотр' }).click();
  await expect(row(page, label).getByText('Ожидает подтверждения')).toBeVisible();
  await row(page, label).getByRole('button', { name: 'Подтвердить печать' }).click();
  await dialog.getByRole('button', { name: 'Подтвердить успешную печать' }).click();
  await expect(row(page, label).getByText('Напечатано', { exact: true })).toBeVisible();
});

test('две ёмкости, накладная и повторный выпуск после переоткрытия', async ({ page }, info) => {
  await page.goto('/?postal=fixture-two-places');
  await assignAndClose(page, 'IN261116000001', box);
  await assignAndClose(page, 'IN261116000004', bag);
  await documents(page);
  await expect(row(page, 'Накладная ф.23а').getByRole('button', { name: 'Сформировать PDF' })).toBeEnabled();
  await page.screenshot({ path: info.outputPath('D01b.png') });
  await generate(page, 'Ярлык ёмкости №1');
  await generate(page, 'Ярлык ёмкости №2');
  await generate(page, 'Накладная ф.23а');
  await expect(page.getByText('2 физических места', { exact: false })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(info.project.use.viewport?.width);
  await page.screenshot({ path: info.outputPath('D02.png') });
  await row(page, 'Накладная ф.23а').getByRole('button', { name: 'Накладная ф.23а' }).click();
  await expect(page.getByRole('img', { name: 'PDF: Накладная ф.23а, страница 1' })).toBeVisible();
  await page.screenshot({ path: info.outputPath('D04.png') });
  await page.getByRole('navigation', { name: 'Рабочее место' }).getByRole('link', { name: 'Ёмкости', exact: true }).click();
  await page.getByRole('link', { name: 'Подробнее о ёмкости ' + box }).click();
  await page.getByRole('button', { name: 'Переоткрыть ёмкость' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Переоткрыть ёмкость' }).click();
  await expect(page.getByText('Открыта', { exact: true })).toBeVisible();
  await documents(page);
  const history = page.getByRole('table', { name: 'История заменённых версий' });
  await expect(history.getByRole('row')).toHaveCount(3);
  await expect(row(page, 'Ярлык ёмкости №2').getByText('Версия 1', { exact: true })).toBeVisible();
  await expect(page.getByText(/Готовность к передаче сброшена/)).toBeVisible();
  await page.screenshot({ path: info.outputPath('D07.png') });
  await history.getByRole('row').filter({ hasText: waybill }).getByRole('button', { name: 'Просмотреть PDF' }).click();
  await expect(page.getByText(/Заменённая версия/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Печать', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Закрыть предпросмотр' }).click();
  await row(page, 'Ярлык ёмкости №1').getByRole('link', { name: 'Закрыть ёмкость' }).click();
  await page.getByRole('button', { name: 'Закрыть ёмкость', exact: true }).click();
  await dialog.getByRole('button', { name: 'Закрыть ёмкость' }).click();
  await expect(page.getByText('Закрыта', { exact: true })).toBeVisible();
  await documents(page);
  await generate(page, 'Ярлык ёмкости №1');
  await generate(page, 'Накладная ф.23а');
  await expect(row(page, 'Ярлык ёмкости №1')).toContainText(box);
  await expect(row(page, 'Ярлык ёмкости №1')).toContainText('Версия 2');
  await expect(row(page, 'Накладная ф.23а')).toContainText(waybill);
  await expect(row(page, 'Накладная ф.23а')).toContainText('Версия 2');
});

test('блокировка окна, демонстрационный сбой и отмена не меняют версию PDF', async ({ page }, info) => {
  await page.addInitScript(() => { window.open = () => null; });
  await page.goto('/?postal=fixture-two-places');
  await assignAndClose(page, 'IN261116000001', box);
  await documents(page);
  const title = 'Ярлык ёмкости №1';
  await generate(page, title);
  const label = row(page, title);
  const dialog = page.getByRole('dialog');
  await label.getByRole('button', { name: 'Печать', exact: true }).click();
  await expect(dialog.getByText(/Окно PDF не открылось/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Имитировать сбой печати' }).click();
  await expect(label.getByText('Демонстрационный сбой печати')).toBeVisible();
  await page.screenshot({ path: info.outputPath('D05.png') });
  await label.getByRole('button', { name: 'Повторить печать' }).click();
  await dialog.getByRole('button', { name: 'Печать отменена' }).click();
  await expect(label.getByText('Отмена', { exact: true })).toBeVisible();
  await expect(label.getByText('Версия 1', { exact: true })).toBeVisible();
  await expect(label.getByText(box, { exact: true })).toBeVisible();
});
