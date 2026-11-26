import { expect, test } from '@playwright/test';

test('поиск, выбор ёмкости, вложение и защита от дубликата', async ({ page }, info) => {
  await page.goto('/?postal=fixture-registry');
  const scanner = page.getByLabel('Штриховой идентификатор');
  await expect(page.getByText('Ожидание сканирования')).toBeVisible();
  await page.screenshot({ path: info.outputPath('S01.png') });
  await scanner.fill('IN261116000001');
  await scanner.press('Enter');
  await expect(page.getByText('Сведения об отправлении', { exact: true })).toBeVisible();
  await expect(page.getByText('19 г', { exact: true })).toBeVisible();
  await expect(page.getByText('101761', { exact: true })).toBeVisible();
  await expect(page.getByText('108970', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(info.project.use.viewport?.width);
  await page.screenshot({ path: info.outputPath('S03.png') });
  await page.getByRole('button', { name: 'Выбрать другую ёмкость' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('checkbox')).toBeChecked();
  await dialog.getByLabel('Поиск по ШИ ёмкости').fill('0002');
  await dialog.getByRole('radio', { name: /0002/ }).check();
  await dialog.getByRole('button', { name: 'Выбрать ёмкость', exact: true }).click();
  await page.getByRole('button', { name: 'Подтвердить вложение' }).click();
  await expect(page.getByText('Вложено', { exact: true })).toBeVisible();
  await expect(scanner).toBeFocused();
  await scanner.fill('IN261116000001');
  await scanner.press('Enter');
  await expect(page.getByRole('alert')).toContainText('Отправление уже вложено');
});

test('маршрут пересчитывается после изменения индекса', async ({ page }) => {
  await page.goto('/?postal=fixture-registry');
  await page.getByLabel('Штриховой идентификатор').fill('IN261116000001');
  await page.getByRole('button', { name: 'Найти' }).click();
  await page.getByRole('button', { name: 'Изменить реквизиты' }).click();
  await page.getByRole('dialog').getByLabel('Индекс назначения').fill('140000');
  await page.getByRole('button', { name: 'Сохранить' }).click();
  await expect(page.getByText('108980', { exact: true })).toBeVisible();
  await expect(page.getByText('101761', { exact: true })).toHaveCount(0);
});

test('отсутствующий ШИ сохраняется при ручной регистрации', async ({ page }) => {
  await page.goto('/?postal=fixture-registry');
  const scanner = page.getByLabel('Штриховой идентификатор');
  await scanner.fill('IN261116999999');
  await scanner.press('Enter');
  await page.getByRole('button', { name: 'Зарегистрировать вручную' }).click();
  await expect(page.getByRole('dialog').getByLabel('ШИ отправления')).toHaveValue('IN261116999999');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(scanner).toHaveValue('IN261116999999');
});
