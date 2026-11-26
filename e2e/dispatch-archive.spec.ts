import { expect, test, type Page } from '@playwright/test';

const box = '2611301140000001';
const bag = '2611301140000004';
const scannerLabel = 'Штриховой идентификатор';
const appLink = (page: Page, name: string) => page.getByRole('navigation', { name: 'Рабочее место' }).getByRole('link', { name, exact: true });
const archiveTab = (page: Page, name: string) => page.getByRole('navigation', { name: 'Раздел архива' }).getByRole('link', { name, exact: true });

async function sendToContainer(page: Page, spi: string, expected: string) {
  await appLink(page, 'Обработка').click();
  const field = page.getByLabel(scannerLabel);
  await field.fill(spi);
  await field.press('Enter');
  await expect(page.getByText('Сведения об отправлении')).toBeVisible();
  await page.getByRole('button', { name: 'Подтвердить вложение' }).click();
  const result = page.getByRole('status').filter({ hasText: 'Просмотреть состав ёмкости' });
  await expect(result).toContainText(expected);
  await result.getByRole('link', { name: 'Просмотреть состав ёмкости' }).click();
  await expect(page.getByRole('heading', { name: 'Ёмкость ' + expected })).toBeVisible();
  await page.getByRole('button', { name: 'Закрыть ёмкость', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Закрыть ёмкость', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Ёмкость успешно закрыта' }).getByRole('link', { name: 'Документы' })).toHaveAttribute('href', '#documents/' + expected);
}

test('контекстная навигация сохраняет ШИ, реестр исключает переданную ёмкость', async ({ page }) => {
  await page.goto('/?postal=fixture-registry');
  await page.getByLabel(scannerLabel).fill('IN261116000001');
  await appLink(page, 'Ёмкости').click();
  await expect(page.getByRole('button', { name: 'Все 8', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Открытые 7', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Закрытые 1', exact: true })).toBeVisible();
  await page.getByLabel('Поиск по ШИ или направлению').fill('0008');
  await expect(page.getByRole('button', { name: 'Все 1', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Открытые 0', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Закрытые 1', exact: true })).toBeVisible();
  await appLink(page, 'Обработка').click();
  await expect(page.getByLabel(scannerLabel)).toHaveValue('IN261116000001');
});

test('сканирование → документы → сверка → вывоз → архивная перепечать', async ({ page }, info) => {
  await page.goto('/?postal=fixture-two-places');
  await appLink(page, 'Вывоз').click();
  await expect(page.getByText('Не готов к вывозу')).toBeVisible();
  const transfer = page.getByRole('button', { name: 'Подтвердить передачу' });
  await expect(transfer).toBeDisabled();
  await page.screenshot({ path: info.outputPath('V01.png') });

  await sendToContainer(page, 'IN261116000001', box);
  await sendToContainer(page, 'IN261116000004', bag);
  await page.getByRole('status').filter({ hasText: 'Ёмкость успешно закрыта' }).getByRole('link', { name: 'Документы' }).click();
  const list = page.getByRole('table', { name: 'Комплект текущего вывоза' });
  await expect(page.getByText(/Для сверки физических мест перейдите/)).toHaveCount(0);
  for (const title of ['Ярлык ёмкости №1', 'Ярлык ёмкости №2', 'Накладная ф.23а']) {
    const row = list.getByRole('row').filter({ hasText: title });
    await row.getByRole('button', { name: 'Сформировать PDF' }).click();
    await row.getByRole('button', { name: title, exact: true }).click();
    await expect(page.getByRole('img', { name: /PDF: .*страница 1/ })).toBeVisible();
    await page.getByRole('button', { name: 'Печать', exact: true }).click();
    await page.getByRole('button', { name: 'Подтвердить успешную печать' }).click();
    await page.getByRole('button', { name: 'Закрыть предпросмотр' }).click();
    await expect(row.getByText('Напечатано', { exact: true })).toBeVisible();
  }
  await page.getByText(/Для сверки физических мест перейдите/).getByRole('link', { name: 'Вывоз' }).click();
  await expect(page.getByText('Итого: 2 места')).toBeVisible();
  await expect(transfer).toBeDisabled();
  await page.getByLabel('Фактическое количество мест').fill('1');
  await page.getByRole('checkbox', { name: 'Подтверждаю сверку мест и актуальных документов' }).check();
  await page.getByRole('button', { name: 'Подтвердить сверку' }).click();
  await expect(page.getByRole('alert')).toContainText('не совпадает');
  await page.getByLabel('Фактическое количество мест').fill('2');
  await page.getByRole('button', { name: 'Подтвердить сверку' }).click();
  await expect(page.getByRole('heading', { name: 'Сверка завершена' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(info.project.use.viewport?.width);
  await page.screenshot({ path: info.outputPath('V02.png') });
  await transfer.click();
  const confirmation = page.getByRole('dialog', { name: 'Подтвердить передачу' });
  await expect(confirmation.getByText(/Отменить передачу нельзя/)).toBeVisible();
  await page.screenshot({ path: info.outputPath('V03.png') });
  await confirmation.getByRole('button', { name: 'Передать водителю' }).click();
  await expect(page.getByRole('heading', { name: 'Вывоз передан водителю' })).toBeVisible();
  await page.screenshot({ path: info.outputPath('V04.png') });
  await page.getByText(/Для просмотра ёмкостей и документов перейдите/).getByRole('link', { name: 'Архив' }).click();
  await expect(page.getByRole('heading', { name: 'Вывоз ВЫВ-0001' })).toBeVisible();
  await expect(page.getByRole('table', { name: 'Архивные документы' }).getByRole('row')).toHaveCount(4);
  await page.screenshot({ path: info.outputPath('A04.png') });

  await page.getByRole('link', { name: /Все вывозы/ }).click();
  await page.getByLabel('Поиск', { exact: true }).fill('ВЫВ-0001');
  await page.getByRole('button', { name: 'Найти', exact: true }).click();
  await expect(page.getByRole('row').filter({ hasText: 'ВЫВ-0001' })).toHaveCount(1);
  await page.screenshot({ path: info.outputPath('A01.png') });
  await archiveTab(page, 'Ёмкости').click();
  await expect(page.getByRole('row').filter({ hasText: box })).toHaveCount(1);
  await page.screenshot({ path: info.outputPath('A02.png') });
  await archiveTab(page, 'Документы').click();
  const label = page.getByRole('row').filter({ hasText: box });
  await expect(label).toContainText('Попыток: 1');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(info.project.use.viewport?.width);
  await page.screenshot({ path: info.outputPath('A03.png') });
  await label.getByRole('link', { name: 'Просмотреть PDF' }).click();
  await expect(page.getByRole('img', { name: /PDF: Ярлык ёмкости/ })).toBeVisible();
  await page.getByRole('button', { name: 'Повторить печать', exact: true }).click();
  await page.getByRole('button', { name: 'Подтвердить успешную печать' }).click();
  await page.getByRole('button', { name: 'Закрыть предпросмотр' }).click();
  await expect(label).toContainText('Попыток: 2');
  await expect(label).toContainText('Версия 1');
  await expect(page.getByLabel('Поиск', { exact: true })).toHaveValue('ВЫВ-0001');

  await appLink(page, 'Вывоз').click();
  await page.getByRole('button', { name: 'Начать новый вывоз' }).click();
  await expect(page.getByText('ВЫВ-0002', { exact: true })).toBeVisible();
  await expect(transfer).toBeDisabled();
  await appLink(page, 'Архив').click();
  await expect(page.getByRole('row').filter({ hasText: 'ВЫВ-0001' })).toHaveCount(1);
});

test('переход с несохранённой формы требует подтверждения', async ({ page }) => {
  await page.goto('/?postal=fixture-two-places#containers/new');
  const tare = page.getByLabel('Номер тары — при наличии');
  await tare.fill('черновик');
  const rejected = new Promise<string>(resolve => {
    page.once('dialog', async dialog => { resolve(dialog.message()); await dialog.dismiss(); });
  });
  await appLink(page, 'Вывоз').click();
  expect(await rejected).toContain('несохранённые изменения');
  await expect(tare).toHaveValue('черновик');
  page.once('dialog', dialog => { void dialog.accept(); });
  await appLink(page, 'Вывоз').click();
  await expect(page.getByRole('heading', { name: 'Вывоз', exact: true })).toBeVisible();
});

test('контекстные ссылки ведут к открытому месту, конкретному ярлыку и составу дубликата', async ({ page }) => {
  await page.goto('/?postal=fixture-two-places#documents');
  await page.getByRole('link', { name: 'Открытые ёмкости', exact: true }).click();
  await expect(page.getByRole('button', { name: /^Открытые / })).toHaveAttribute('aria-pressed', 'true');

  await sendToContainer(page, 'IN261116000001', box);
  await appLink(page, 'Обработка').click();
  const scanner = page.getByLabel(scannerLabel);
  await scanner.fill('IN261116000001');
  await scanner.press('Enter');
  const duplicate = page.getByRole('alert').getByRole('link', { name: 'Открыть ёмкость', exact: true });
  await expect(duplicate).toHaveAttribute('href', '#containers/' + box);
  await duplicate.click();
  await expect(page.getByRole('heading', { name: 'Ёмкость ' + box })).toBeVisible();

  await sendToContainer(page, 'IN261116000004', bag);
  await appLink(page, 'Вывоз').click();
  const blocker = page.getByRole('list').filter({ hasText: box }).getByRole('link', { name: 'Документы', exact: true }).first();
  await expect(blocker).toHaveAttribute('href', '#documents/' + box);
  await blocker.click();
  await expect(page.getByRole('row').filter({ hasText: box })).toHaveAttribute('data-scoped', 'true');
});
