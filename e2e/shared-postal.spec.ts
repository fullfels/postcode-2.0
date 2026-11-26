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
  await expect(dialog.getByLabel('Номер пломбы — при наличии')).toBeDisabled();
  await dialog.getByRole('button', { name: 'Создать и подтвердить вложение' }).click();
  await page.getByRole('link', { name: 'Просмотреть состав ёмкости' }).click();
  await expect(page.getByRole('button', { name: 'Изменить реквизиты' })).toBeDisabled();
  await page.getByRole('button', { name: 'Закрыть ёмкость', exact: true }).click();
  await dialog.getByLabel('Номер пломбы — при наличии').fill('ДЕМО-23');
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
  await page.getByLabel('Фактическое количество мест').fill('2');
  await page.getByRole('checkbox', { name: /Подтверждаю сверку/ }).check();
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
