import { expect, test, type Locator, type Page } from '@playwright/test';

const first = '2611301140000001';
const second = '2611301140000002';
const full = '2611301140000003';
const shipment = 'IN261116000001';

async function scan(page: Page, spi = shipment) {
  const field = page.getByLabel('Штриховой идентификатор');
  await field.fill(spi);
  await field.press('Enter');
}

async function openRegistry(page: Page) {
  await page.getByRole('navigation', { name: 'Рабочее место' }).getByRole('link', { name: 'Ёмкости', exact: true }).click();
}

async function openCard(page: Page, spi: string) {
  await page.getByRole('link', { name: 'Подробнее о ёмкости ' + spi }).click();
}

async function chooseModel(scope: Page | Locator) {
  await scope.getByLabel('Вид тары').selectOption('Коробка');
  await scope.getByLabel('Модель тары').selectOption('box_standard');
}

async function action(page: Page, spi: string, name: string) {
  await page.getByRole('button', { name: 'Действия с ' + spi }).click();
  await page.getByRole('button', { name, exact: true }).click();
}

test('выбор текстом строки и блокировка несовместимой ёмкости', async ({ page }) => {
  await page.goto('/?postal=fixture-registry');
  await scan(page, 'IN261116000225');
  await page.getByRole('button', { name: 'Выбрать другую ёмкость' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('checkbox').uncheck();
  const unavailable = dialog.getByRole('row').filter({ hasText: full });
  await unavailable.getByText(full, { exact: true }).click();
  await expect(unavailable.getByRole('radio')).toBeDisabled();
  await expect(unavailable.getByText('Превышен предел брутто')).toBeVisible();
  await expect(dialog.getByRole('radio', { name: 'Выбрать ' + first })).toBeChecked();
  const available = dialog.getByRole('row').filter({ hasText: second });
  await available.getByText(second, { exact: true }).click();
  await expect(available.getByRole('radio')).toBeChecked();
  await expect(available).toHaveCSS('background-color', 'rgb(234, 240, 255)');
  await dialog.getByRole('button', { name: 'Выбрать ёмкость', exact: true }).click();
  await expect(page.getByText(second, { exact: true })).toBeVisible();
  await expect(page.getByText('Операций пока нет')).toBeVisible();
});

test('радиогруппа поддерживает клавиши и не выполняет вложение', async ({ page }) => {
  await page.goto('/?postal=fixture-registry');
  await scan(page);
  await page.getByRole('button', { name: 'Выбрать другую ёмкость' }).click();
  const dialog = page.getByRole('dialog');
  const firstRadio = dialog.getByRole('radio', { name: 'Выбрать ' + first });
  const secondRadio = dialog.getByRole('radio', { name: 'Выбрать ' + second });
  await firstRadio.focus();
  await page.keyboard.press('ArrowDown');
  await expect(secondRadio).toBeChecked();
  await expect(secondRadio).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByText('Операций пока нет')).toBeVisible();
});

test('реестр, создание, реквизиты и запрет закрытия пустой', async ({ page }, info) => {
  await page.goto('/?postal=fixture-registry');
  await openRegistry(page);
  await expect(page.getByRole('table')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(info.project.use.viewport?.width);
  await page.screenshot({ path: info.outputPath('C01.png') });
  const search = page.getByLabel('Поиск по ШИ или направлению');
  await search.fill('9999999999');
  await expect(page.getByText('Ёмкости не найдены')).toBeVisible();
  await page.getByRole('button', { name: 'Сбросить фильтры' }).click();
  await page.getByLabel('Вид тары').selectOption('Мешок');
  await expect(page.getByRole('row')).toHaveCount(2);
  await page.getByRole('link', { name: 'Новая ёмкость' }).click();
  await expect(page.getByRole('heading', { name: 'Новая ёмкость' })).toBeVisible();
  await chooseModel(page);
  await expect(page.getByLabel('Номер тары — при наличии', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Номер пломбы — при наличии', { exact: true })).toBeVisible();
  await page.getByLabel('Направление ёмкости').selectOption('101761');
  await page.getByLabel('Направление накладной').selectOption('108970');
  await page.getByLabel('Вид вложения').selectOption('Заказные');
  await page.getByRole('button', { name: 'Создать ёмкость', exact: true }).click();
  await expect(page.getByText('В ёмкости пока нет отправлений')).toBeVisible();
  await page.getByRole('button', { name: 'Изменить реквизиты' }).click();
  await page.getByLabel('Номер пломбы').fill('PL-100');
  await page.getByRole('button', { name: 'Сохранить реквизиты' }).click();
  await expect(page.getByText('PL-100', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Закрыть ёмкость' })).toBeDisabled();
  await expect(page.getByText('Сначала вложите отправление')).toBeVisible();
  const next = page.getByRole('link', { name: 'Обработка', exact: true }).last();
  await next.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByLabel('Штриховой идентификатор')).toBeVisible();
});

test('обработка, состав, перенос, закрытие, переоткрытие и исключение', async ({ page }, info) => {
  await page.goto('/?postal=fixture-registry');
  await scan(page);
  await page.getByRole('button', { name: 'Подтвердить вложение' }).click();
  await expect(page.getByText('Вложено', { exact: true })).toBeVisible();
  await openRegistry(page);
  await openCard(page, first);
  const table = page.getByRole('table', { name: 'Состав ёмкости' });
  await expect(table.getByText(shipment, { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(info.project.use.viewport?.width);
  await page.screenshot({ path: info.outputPath('C03.png') });
  const filter = page.getByRole('textbox', { name: 'Найти отправление по ШИ' });
  await filter.fill('no-match');
  await expect(table.getByText('Отправления не найдены')).toBeVisible();
  await filter.fill(shipment);
  await action(page, shipment, 'Перенести');
  const dialog = page.getByRole('dialog');
  await dialog.getByText(second, { exact: true }).click();
  await expect(dialog.getByText(/Физически переместите отправление/)).toBeVisible();
  await page.screenshot({ path: info.outputPath('C05.png') });
  await dialog.getByRole('button', { name: 'Подтвердить перенос' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Отправление перенесено' })).toBeVisible();
  await expect(table.getByText(shipment, { exact: true })).toHaveCount(0);
  await openRegistry(page);
  await openCard(page, second);
  await expect(table.getByText(shipment, { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Закрыть ёмкость' }).click();
  const measured = dialog.getByLabel('Измеренное брутто, г — необязательно', { exact: true });
  await measured.fill('68');
  await dialog.getByRole('button', { name: 'Закрыть ёмкость' }).click();
  await expect(dialog.getByRole('alert')).toContainText('Измеренная масса должна');
  await expect(measured).toHaveValue('68');
  await measured.fill('70');
  await dialog.getByRole('button', { name: 'Закрыть ёмкость' }).click();
  await expect(page.getByText('Закрыта', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Переоткрыть ёмкость' }).click();
  await dialog.getByRole('button', { name: 'Переоткрыть ёмкость' }).click();
  await expect(page.getByText('Не указана', { exact: true })).toBeVisible();
  await action(page, shipment, 'Исключить');
  await dialog.getByRole('button', { name: 'Исключить отправление' }).click();
  await expect(page.getByText('В ёмкости пока нет отправлений')).toBeVisible();
  await page.getByRole('navigation', { name: 'Рабочее место' }).getByRole('link', { name: 'Обработка', exact: true }).click();
  await scan(page);
  await expect(page.getByText('Сведения об отправлении')).toBeVisible();
});

test('новая ёмкость из обработки создаётся вместе с первым вложением', async ({ page }) => {
  await page.goto('/?postal=fixture-registry');
  await scan(page);
  await page.getByRole('button', { name: 'Выбрать другую ёмкость' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Открыть новую ёмкость' }).click();
  const dialog = page.getByRole('dialog');
  await chooseModel(dialog);
  await expect(dialog.getByLabel('Направление ёмкости')).toHaveValue('101761');
  const create = dialog.getByRole('button', { name: 'Создать и подтвердить вложение' });
  await create.click();
  await expect(page.getByText('Вложено', { exact: true })).toBeVisible();
  const spi = await page.getByRole('table').getByRole('row').nth(1).getByRole('cell').nth(3).innerText();
  await openRegistry(page);
  await openCard(page, spi);
  await expect(page.getByRole('table').getByText(shipment)).toBeVisible();
});

test('перенос без подходящей цели заблокирован, переданная ёмкость неизменяема', async ({ page }) => {
  await page.goto('/?postal=fixture-registry');
  const forwarding = 'IN261116000004';
  await scan(page, forwarding);
  await page.getByRole('button', { name: 'Подтвердить вложение' }).click();
  await openRegistry(page);
  await openCard(page, '2611301140000004');
  await action(page, forwarding, 'Перенести');
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText(/Перенос недоступен/)).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Подтвердить перенос' })).toBeDisabled();
  await dialog.getByRole('button', { name: 'Отмена' }).click();
  await expect(page.getByRole('table').getByText(forwarding)).toBeVisible();
  await openRegistry(page);
  await expect(page.getByRole('link', { name: 'Подробнее о ёмкости 2611301140000009' })).toHaveCount(0);
  await page.getByRole('navigation', { name: 'Рабочее место' }).getByRole('link', { name: 'Архив' }).click();
  await page.getByRole('navigation', { name: 'Раздел архива' }).getByRole('link', { name: 'Ёмкости' }).click();
  await page.getByRole('link', { name: 'Открыть состав' }).click();
  await expect(page.getByText('Передана', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /Реквизиты|Переоткрыть|Действия с/ })).toHaveCount(0);
});
