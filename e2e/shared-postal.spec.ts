import { expect, test, type Page } from '@playwright/test';

const nav = (page: Page, name: string) => page.getByRole('navigation', { name: 'Рабочее место' }).getByRole('link', { name, exact: true });

async function place(page: Page, spi: string, tare: string, model: string) {
  const scanner = page.getByLabel('Штриховой идентификатор');
  await scanner.fill(spi);
  await scanner.press('Enter');
  await page.getByRole('button', { name: 'Открыть новую ёмкость', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Вид тары').selectOption(tare);
  await dialog.getByLabel('Модель тары').selectOption(model);
  await dialog.getByLabel('Номер пломбы — при наличии').fill('ДЕМО-23');
  await dialog.getByRole('button', { name: 'Создать и подтвердить вложение' }).click();
  await page.getByRole('link', { name: 'Просмотреть состав ёмкости' }).click();
  await expect(page.getByRole('button', { name: 'Изменить реквизиты' })).toBeEnabled();
  await expect(page.getByText('ДЕМО-23', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Закрыть ёмкость', exact: true }).click();
  await dialog.getByRole('button', { name: 'Закрыть ёмкость', exact: true }).click();
  await expect(page.getByText('Ёмкость успешно закрыта.')).toBeVisible();
}

test('@shared два ярлыка, ф.23а, сверка и архивная перепечать через общий контракт', async ({ page }) => {
  await page.goto('/?postal=shared-pdf-retry#processing');
  await place(page, 'IN261116000001', 'Коробка', 'box_standard');
  await nav(page, 'Обработка').click();
  await place(page, 'IN261116000004', 'Мешок', 'bag_standard_10kg');
  await nav(page, 'Документы').click();
  const table = page.getByRole('table', { name: 'Комплект текущего вывоза' });
  for (const name of ['Ярлык ёмкости №1', 'Ярлык ёмкости №2', 'Накладная ф.23а']) {
    const row = table.getByRole('row').filter({ hasText: name });
    await row.getByRole('button', { name: 'Сформировать PDF' }).click();
    if (name.endsWith('№1')) {
      await expect(row.getByText('Ошибка PDF', { exact: true })).toBeVisible();
      await row.getByRole('button', { name: 'Повторить формирование' }).click();
    }
    await row.getByRole('button', { name, exact: true }).click();
    await expect(page.getByRole('img', { name: /^PDF:/ })).toBeVisible();
    await page.getByRole('button', { name: 'Печать', exact: true }).click();
    await page.getByRole('button', { name: 'Подтвердить успешную печать' }).click();
    await page.getByRole('button', { name: 'Закрыть предпросмотр' }).click();
    await expect(row.getByText('Напечатано', { exact: true })).toBeVisible();
  }
  await page.getByText(/Для сверки физических мест перейдите/).getByRole('link', { name: 'Вывоз' }).click();
  await page.getByLabel('Фактическое количество мест').fill('3');
  await page.getByRole('checkbox', { name: /Подтверждаю сверку/ }).check();
  await page.getByRole('button', { name: 'Подтвердить сверку' }).click();
  await expect(page.getByRole('alert')).toContainText('Количество мест не совпадает. Ожидалось: 2. Указано: 3.');
  await expect(page.getByRole('button', { name: 'Подтвердить передачу' })).toBeDisabled();
  await page.getByLabel('Фактическое количество мест').fill('2');
  await page.getByRole('button', { name: 'Подтвердить сверку' }).click();
  await page.getByRole('button', { name: 'Подтвердить передачу' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Передать водителю' }).click();
  await page.getByText(/Для просмотра ёмкостей и документов перейдите/).getByRole('link', { name: 'Архив' }).click();
  const archive = page.getByRole('table', { name: 'Архивные документы' });
  await expect(archive.getByRole('row')).toHaveCount(4);
  await archive.getByRole('row').filter({ hasText: 'Накладная ф.23а' }).getByRole('link', { name: 'Просмотреть PDF' }).click();
  await expect(page.getByRole('img', { name: /^PDF:/ })).toBeVisible();
  await page.getByRole('button', { name: 'Повторить печать', exact: true }).click();
  await page.getByRole('button', { name: 'Подтвердить успешную печать' }).click();
  await page.getByRole('button', { name: 'Закрыть предпросмотр' }).click();
  await expect(archive.getByRole('row').filter({ hasText: 'Накладная ф.23а' })).toContainText('Попыток: 2');
});

test('общий сервис по умолчанию создаёт, редактирует и удаляет пустую ёмкость', async ({ page }) => {
  await page.goto('/#containers');
  await page.getByRole('link', { name: 'Новая ёмкость' }).click();
  await page.getByLabel('Вид тары').selectOption('Коробка');
  await page.getByLabel('Модель тары').selectOption('box_standard');
  await page.getByLabel('Направление ёмкости').selectOption('101761');
  await page.getByLabel('Направление накладной').selectOption('108970');
  await page.getByLabel('Вид вложения').selectOption('Заказные');
  await page.getByRole('button', { name: 'Создать ёмкость', exact: true }).click();
  await expect(page.getByText('В ёмкости пока нет отправлений')).toBeVisible();
  await expect(page.getByRole('table', { name: 'Состав ёмкости' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Закрыть ёмкость' })).toBeDisabled();
  await page.getByRole('button', { name: 'Изменить реквизиты' }).click();
  await page.getByRole('dialog').getByLabel('Номер пломбы — при наличии').fill('PL-100');
  await page.getByRole('button', { name: 'Сохранить реквизиты' }).click();
  await expect(page.getByText('PL-100', { exact: true })).toBeVisible();
  const heading = await page.getByRole('heading', { level: 1 }).innerText();
  await page.getByRole('button', { name: 'Удалить пустую ёмкость' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Отмена' }).click();
  await expect(page.getByRole('heading', { name: heading })).toBeVisible();
  await page.getByRole('button', { name: 'Удалить пустую ёмкость' }).click();
  await dialog.getByRole('button', { name: 'Удалить ёмкость', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Ёмкости', exact: true })).toBeVisible();
  await expect(page.getByText(heading.split(' ').at(-1)!, { exact: true })).toHaveCount(0);
});
