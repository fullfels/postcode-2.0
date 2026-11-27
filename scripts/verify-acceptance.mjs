import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import bwip from 'bwip-js/generic';
import { chromium, firefox, webkit } from 'playwright';
import { verifyPdf } from './check-pdf.mjs';

const address = process.env.POSTCODE_URL ?? 'http://127.0.0.1:4174/';
const names = process.argv.slice(2);
const engines = {
  chrome: [chromium, { channel: 'chrome' }],
  firefox: [firefox, {}],
  webkit: [webkit, {}],
  edge: [chromium, { channel: 'msedge' }],
};
const screenshotDir = process.env.POSTCODE_ACCEPTANCE_OUTPUT;
const spis = { returned: 'IN261116000001', redirect: 'IN261116000004', accepted: 'IN261116000219',
  storage: 'IN261116900001', noRoute: 'IN261116900002', outage: 'IN261116900004', heavy: 'IN261116900005',
  extra: 'IN261116900006', manual: 'IN261116999999' };
const containerSpi = number => '261130114000' + String(number).padStart(4, '0');

function see(scope, text) {
  return scope.getByText(text, { exact: typeof text === 'string' }).first().waitFor();
}
async function activate(locator) {
  await locator.and(locator.page().locator(':not(:disabled)')).press('Enter');
}
async function button(scope, name) {
  await activate(scope.getByRole('button', { name, exact: typeof name === 'string' }));
}
async function hash(page, target) {
  await page.evaluate(value => { window.location.hash = value; }, target);
}
async function scan(page, spi) {
  const input = page.getByRole('textbox', { name: 'Штриховой идентификатор', exact: true });
  await input.focus();
  await input.fill(spi);
  await page.keyboard.press('Enter');
  return input;
}
async function checkRoute(page, first, second) {
  const direction = page.locator('.recommendation .directions');
  await see(direction, first);
  await see(direction, second);
}
async function newTare(page, tare, model) {
  await button(page, 'Открыть новую ёмкость');
  const dialog = page.getByRole('dialog', { name: 'Новая ёмкость' });
  await dialog.getByLabel('Вид тары', { exact: true }).selectOption({ label: tare });
  await dialog.getByLabel('Модель тары', { exact: true }).selectOption({ label: model });
  await button(dialog, 'Создать и подтвердить вложение');
  await see(page, /вложено в ёмкость/);
}
async function create(page, spi, tare, model) {
  await scan(page, spi);
  await newTare(page, tare, model);
}
async function openContainer(page, id) {
  await hash(page, '#containers/' + id);
  await page.getByRole('heading', { name: 'Ёмкость ' + id }).waitFor();
  await page.getByRole('table', { name: 'Состав ёмкости' }).waitFor();
}
async function closeContainer(page, id, measured) {
  await openContainer(page, id);
  await button(page, 'Закрыть ёмкость');
  const dialog = page.getByRole('dialog', { name: 'Закрыть ёмкость?' });
  await dialog.getByLabel(/Номер тары/).fill('Т-' + id.slice(-2));
  await dialog.getByLabel(/Номер пломбы/).fill('П-' + id.slice(-2));
  if (measured) await dialog.getByLabel(/Измеренное брутто/).fill(measured);
  await button(dialog, 'Закрыть ёмкость');
  await see(page, 'Ёмкость успешно закрыта.');
}

const docTitle = (index) => index === 0 ? 'Накладная ф.23а' : 'Ярлык ёмкости №' + index;
function docRow(page, index) {
  return page.getByRole('table', { name: 'Комплект текущего вывоза' }).getByRole('row').filter({ hasText: docTitle(index) });
}
async function generate(page, index, retry = false) {
  await button(docRow(page, index), retry ? 'Повторить формирование' : 'Сформировать PDF');
  await see(docRow(page, index), 'PDF сформирован');
}
async function openPdf(page, index) {
  await button(docRow(page, index), docTitle(index));
  await page.getByRole('img', { name: /страница 1/ }).waitFor();
}
async function downloadPdf(page) {
  const event = page.waitForEvent('download');
  await activate(page.getByRole('link', { name: /Скачать PDF/ }));
  const download = await event;
  const bytes = await readFile(await download.path());
  assert.equal(bytes.subarray(0, 5).toString('ascii'), '%PDF-');
  return bytes;
}
async function leavePdf(page) {
  await button(page, /К реестру|К документам|К комплекту|Назад/);
}
async function print(page, scope, label, outcome = 'Подтвердить успешную печать', leavePending = false) {
  const pending = label === 'Подтвердить печать';
  const popup = pending ? undefined : page.waitForEvent('popup', { timeout: 3500 }).catch(() => undefined);
  await button(scope, label);
  const dialog = page.getByRole('dialog');
  await dialog.waitFor();
  const viewer = await popup;
  await viewer?.close().catch(() => {});
  if (leavePending) {
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    return;
  }
  await button(dialog, outcome);
  await dialog.waitFor({ state: 'hidden' });
}
async function reconcile(page, count = '2') {
  await page.getByLabel('Фактическое количество мест').fill(count);
  await page.getByRole('checkbox', { name: 'Подтверждаю сверку мест и актуальных документов' }).check();
  await button(page, 'Подтвердить сверку');
}
async function assertHealthy(errors) {
  assert.deepEqual(errors, []);
}

async function testBrowser(name) {
  const [engine, options] = engines[name];
  const browser = await engine.launch({ ...options, headless: true });
  let context;
  const results = [];
  let fileLabel;
  let fileManifest;
  let flow;
  let currentPage;
  async function fresh(failPdf = false) {
    await context?.close();
    context = await browser.newContext({ viewport: { width: 1365, height: 900 }, acceptDownloads: true });
    const page = await context.newPage();
    currentPage = page;
    page.setDefaultTimeout(9000);
    const errors = [];
    const json = new Set();
    page.on('pageerror', error => errors.push(error.message));
    page.on('requestfailed', request => {
      if (!request.url().startsWith('blob:') && !/aborted|cancel|interrupted/i.test(request.failure()?.errorText ?? '')) {
        errors.push(request.url() + ' ' + request.failure()?.errorText);
      }
    });
    page.on('response', response => {
      const responseUrl = new URL(response.url());
      if (/\/data\/(registry|plan|tare|demo)\.json$/.test(responseUrl.pathname) && response.ok()) json.add(responseUrl.pathname.split('/').at(-1));
    });
    const start = new URL(address);
    if (failPdf) start.searchParams.set('pdf', 'fail-once');
    await page.goto(start.href);
    await page.getByRole('heading', { name: 'Обработка отправлений' }).waitFor();
    assert.deepEqual([...json].sort(), ['demo.json', 'plan.json', 'registry.json', 'tare.json']);
    return { page, errors };
  }

  async function test(number, callback) {
    try {
      await callback();
      results.push({ number, status: 'PASS' });
      console.log(name + ' №' + number + ' PASS');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      results.push({ number, status: 'FAIL' });
      console.error(name + ' №' + number + ' FAIL ' + message);
      if (screenshotDir) {
        await mkdir(screenshotDir, { recursive: true });
        await currentPage?.screenshot({ path: join(screenshotDir, name + '-' + number + '-failed.png'), fullPage: true }).catch(() => {});
      }
    }
  }

  try {
    await test(1, async () => {
      const { page, errors } = await fresh();
      const input = await scan(page, spis.returned);
      for (const text of ['Возвращаемое', 'Письмо', 'С объявленной ценностью', 'Без разряда', 'Наземный', '19 г']) {
        await see(page.locator('.fields'), text);
      }
      await checkRoute(page, '101761', '108970');
      await newTare(page, 'Коробка', 'Стандартная');
      await page.waitForFunction(() => document.activeElement?.id === 'spi');
      assert.equal(await input.inputValue(), '');
      await assertHealthy(errors);
    });
    await test(2, async () => {
      const { page, errors } = await fresh();
      await scan(page, spis.redirect);
      for (const text of ['Досылаемое', 'Бандероль', '135 г', '420000']) await see(page.locator('.fields'), text);
      await checkRoute(page, '140984', '108970');
      await assertHealthy(errors);
    });
    await test(3, async () => {
      const { page, errors } = await fresh();
      await scan(page, spis.accepted);
      await see(page.locator('.admission'), /Срок хранения истёк/);
      await scan(page, spis.storage);
      await see(page, /Срок хранения ещё не истёк/);
      assert.equal(await page.getByRole('button', { name: 'Открыть новую ёмкость' }).count(), 0);
      await assertHealthy(errors);
    });
    await test(4, async () => {
      const { page, errors } = await fresh();
      await scan(page, spis.returned);
      await checkRoute(page, '101761', '108970');
      await button(page, 'Изменить реквизиты');
      const dialog = page.getByRole('dialog', { name: 'Изменить реквизиты' });
      await dialog.getByLabel('Индекс назначения').fill('140000');
      await dialog.getByLabel('Индекс назначения').press('Enter');
      await checkRoute(page, '108980', '108970');
      await newTare(page, 'Коробка', 'Стандартная');
      await openContainer(page, containerSpi(1));
      await see(page.locator('.summary-fields'), '108980');
      assert.equal(await page.locator('.summary-fields').getByText('101761', { exact: true }).count(), 0);
      await assertHealthy(errors);
    });
    await test(5, async () => {
      const { page, errors } = await fresh();
      await scan(page, spis.accepted);
      const pairs = page.getByLabel('Пара направлений');
      await pairs.waitFor();
      assert.deepEqual(await pairs.locator('option').allTextContents(), [
        'Выберите пару направлений', '130211 / 130211', '108979 / 108979',
      ]);
      assert.equal(await page.getByRole('button', { name: 'Открыть новую ёмкость' }).count(), 0);
      await pairs.selectOption({ label: '108979 / 108979' });
      await checkRoute(page, '108979', '108979');
      await newTare(page, 'Коробка', 'Стандартная');
      await assertHealthy(errors);
    });
    await test(6, async () => {
      const { page, errors } = await fresh();
      await scan(page, 'abc');
      await see(page, /Неверный формат ШИ/);
      await scan(page, spis.manual.toLowerCase());
      await see(page, /Отправление не найдено/);
      await button(page, 'Зарегистрировать вручную');
      const manual = page.getByRole('dialog', { name: 'Ручная регистрация' });
      assert.equal(await manual.getByLabel('ШИ отправления').inputValue(), spis.manual);
      await manual.getByLabel('Вид', { exact: true }).selectOption('letter');
      await manual.getByLabel('Категория').selectOption('declared_value');
      await manual.getByLabel('Масса, г').fill('24');
      await manual.getByLabel('Индекс назначения').fill('101760');
      await manual.getByLabel('Основание допуска', { exact: true }).selectOption('synthetic_demo_confirmation');
      await manual.getByRole('checkbox', { name: 'Подтверждаю основание допуска' }).check();
      await button(manual, 'Сохранить');
      await see(page.locator('.fields'), 'Ручная регистрация');
      await newTare(page, 'Коробка', 'Стандартная');
      await openContainer(page, containerSpi(1));
      await see(page.getByRole('table', { name: 'Состав ёмкости' }), spis.manual);
      await assertHealthy(errors);
    });
    await test(7, async () => {
      const { page, errors } = await fresh();
      await create(page, spis.returned, 'Коробка', 'Стандартная');
      await scan(page, spis.returned);
      await see(page, /Отправление уже вложено/);
      await page.reload();
      await scan(page, spis.returned);
      await see(page, /Отправление уже вложено/);
      await activate(page.getByRole('link', { name: 'Открыть ёмкость', exact: true }));
      const composition = page.getByRole('table', { name: 'Состав ёмкости' });
      await see(composition, spis.returned);
      assert.equal(await composition.getByText(spis.returned, { exact: true }).count(), 1);
      await see(composition, '19 г');
      await assertHealthy(errors);
    });
    await test(8, async () => {
      const { page, errors } = await fresh();
      await create(page, spis.heavy, 'Коробка', 'Стандартная');
      await scan(page, spis.extra);
      await see(page, /9\s950 г → 10\s050 г при пределе 10\s000 г/);
      await button(page, 'Выбрать другую ёмкость');
      let dialog = page.getByRole('dialog', { name: 'Выбрать ёмкость' });
      await dialog.getByLabel('Только совместимые ёмкости').uncheck();
      const rejected = dialog.getByRole('radio', { name: 'Выбрать ' + containerSpi(1) });
      await rejected.waitFor();
      assert(await rejected.isDisabled());
      await button(dialog, 'Открыть новую ёмкость');
      dialog = page.getByRole('dialog', { name: 'Новая ёмкость' });
      await dialog.getByLabel('Вид тары', { exact: true }).selectOption({ label: 'Ящик' });
      await dialog.getByLabel('Модель тары', { exact: true }).selectOption({ label: 'Стандартный' });
      await button(dialog, 'Создать и подтвердить вложение');
      await see(page, /вложено в ёмкость/);
      await create(page, spis.returned, 'Мешок', 'Стандартный, 10 кг');

      await openContainer(page, containerSpi(2));
      await button(page, 'Действия с ' + spis.extra);
      await button(page, 'Перенести');
      dialog = page.getByRole('dialog', { name: 'Перенос отправления' });
      await dialog.getByRole('radio', { name: 'Выбрать ' + containerSpi(3) }).check();
      await button(dialog, /Подтвердить перенос|Перенести отправление/);
      await see(page, 'Отправление перенесено');
      await see(page, /1\s900 г \/ 10\s000 г/);
      await openContainer(page, containerSpi(3));
      await see(page, /229 г \/ 10\s000 г/);
      await assertHealthy(errors);
    });

    await test(9, async () => {
      flow = await fresh(true);
      const { page, errors } = flow;
      await create(page, spis.returned, 'Коробка', 'Стандартная');
      await create(page, spis.redirect, 'Мешок', 'Стандартный, 10 кг');
      await closeContainer(page, containerSpi(1));
      await hash(page, '#documents');
      await docRow(page, 0).waitFor();
      assert(await docRow(page, 0).getByRole('button', { name: 'Сформировать PDF' }).isDisabled());
      await closeContainer(page, containerSpi(2), '250');
      await hash(page, '#documents');

      await button(docRow(page, 1), 'Сформировать PDF');
      await see(docRow(page, 1), 'Ошибка PDF');
      await generate(page, 1, true);
      await generate(page, 2);
      await generate(page, 0);

      await openPdf(page, 1);
      fileLabel = await downloadPdf(page);
      await verifyPdf(name + '-label-box-v1', fileLabel, ['Масса брутто: 69 г', 'Направление ёмкости: 101761'], containerSpi(1));
      await leavePdf(page);
      await openPdf(page, 2);
      await verifyPdf(name + '-label-bag-v1', await downloadPdf(page), ['Масса брутто: 250 г', 'Направление ёмкости: 140984'], containerSpi(2));
      await leavePdf(page);
      await openPdf(page, 0);
      fileManifest = await downloadPdf(page);
      await verifyPdf(name + '-f23a-v1', fileManifest, [
        'Общая накладная ф.23а', 'ОПС 114000', 'Дата: 30.11.2026', 'Итого физических мест: 2', 'Коробка: 1', 'Мешок: 1',
        containerSpi(1), containerSpi(2), containerSpi(3),
      ]);
      await leavePdf(page);
      await assertHealthy(errors);
    });

    await test(10, async () => {
      const { page, errors } = flow;
      currentPage = page;
      await print(page, docRow(page, 1), 'Печать', 'Подтвердить успешную печать', true);
      await see(docRow(page, 1), /Ожидает подтверждения/);
      await print(page, docRow(page, 1), 'Подтвердить печать', 'Имитировать сбой печати');
      await see(docRow(page, 1), /Сбой печати|Ошибка печати/);
      await print(page, docRow(page, 1), 'Повторить печать', 'Подтвердить успешную печать');
      await see(docRow(page, 1), 'Версия 1');
      await openPdf(page, 1);
      assert.deepEqual(await downloadPdf(page), fileLabel);
      await leavePdf(page);
      await hash(page, '#dispatch');
      assert(await page.getByRole('button', { name: 'Подтвердить передачу' }).isDisabled());
      assert(await page.getByRole('button', { name: 'Подтвердить сверку' }).isDisabled());
      await hash(page, '#documents');
      await print(page, docRow(page, 2), 'Печать');
      await print(page, docRow(page, 0), 'Печать');
      await hash(page, '#dispatch');
      await reconcile(page, '1');
      await see(page, /Фактическое количество мест не совпадает/);
      await reconcile(page);
      await see(page, 'Сверка завершена');
      assert(await page.getByRole('button', { name: 'Подтвердить передачу' }).isEnabled());
      await assertHealthy(errors);
    });

    await test(11, async () => {
      const { page, errors } = flow;
      currentPage = page;
      await openContainer(page, containerSpi(1));
      await button(page, 'Переоткрыть ёмкость');
      await button(page.getByRole('dialog', { name: 'Переоткрыть ёмкость?' }), 'Переоткрыть ёмкость');
      await see(page, 'Ёмкость переоткрыта');
      await hash(page, '#processing');
      await scan(page, spis.extra);
      await button(page, 'Подтвердить вложение');
      await see(page, /вложено в ёмкость/);
      await closeContainer(page, containerSpi(1));
      await hash(page, '#documents');
      await see(docRow(page, 1), 'Версия 2');
      await see(docRow(page, 2), 'Напечатано');
      await see(page, /Заменён|Замененные/);
      await generate(page, 1);
      await generate(page, 0);
      await see(docRow(page, 0), 'Версия 2');
      await openPdf(page, 1);
      const newLabel = await downloadPdf(page);
      assert.notDeepEqual(newLabel, fileLabel);
      await verifyPdf(name + '-label-box-v2', newLabel, ['Версия 2', 'Масса брутто: 169 г', 'Вложений: 2'], containerSpi(1));
      fileLabel = newLabel;
      await leavePdf(page);
      await openPdf(page, 0);
      const newManifest = await downloadPdf(page);
      assert.notDeepEqual(newManifest, fileManifest);
      await verifyPdf(name + '-f23a-v2', newManifest, ['Версия 2', 'Итого физических мест: 2', '169', '250', containerSpi(3)]);
      fileManifest = newManifest;
      await leavePdf(page);

      await hash(page, '#dispatch');
      assert(await page.getByRole('button', { name: 'Подтвердить передачу' }).isDisabled());
      await hash(page, '#documents');
      await print(page, docRow(page, 1), 'Печать');
      await print(page, docRow(page, 0), 'Печать');
      await hash(page, '#dispatch');
      assert(await page.getByRole('button', { name: 'Подтвердить передачу' }).isDisabled());
      await reconcile(page);
      await button(page, 'Подтвердить передачу');
      await button(page.getByRole('dialog', { name: 'Подтвердить передачу' }), 'Передать водителю');
      await page.getByRole('heading', { name: 'Вывоз передан водителю' }).waitFor();
      await assertHealthy(errors);
    });

    await test(12, async () => {
      const { page, errors } = flow;
      currentPage = page;
      await page.reload();
      await hash(page, '#archive');
      await page.getByLabel('Плановая дата от').fill('2026-11-30');
      await page.getByLabel('Плановая дата до').fill('2026-11-30');
      await button(page, 'Найти');
      await see(page, 'Показано: 1');
      await see(page.getByRole('row').filter({ hasText: '114000' }), '2026-11-30');
      await hash(page, '#archive?tab=containers');
      await page.getByLabel('Ключ поиска').selectOption('container');
      await page.getByPlaceholder('ШИ, номер документа или вывоза').fill(containerSpi(2));
      await page.getByPlaceholder('Все направления').fill('140984');
      await button(page, 'Найти');
      await see(page, 'Показано: 1');
      await see(page, containerSpi(2));
      await hash(page, '#archive?tab=documents');
      await page.getByLabel('Ключ поиска').selectOption('document');
      await page.getByPlaceholder('ШИ, номер документа или вывоза').fill(containerSpi(3));
      await button(page, 'Найти');
      await see(page, 'Показано: 2');
      let version = page.getByRole('row').filter({ hasText: 'Версия 2' }).filter({ hasText: containerSpi(3) });
      await activate(version.getByRole('link', { name: 'Просмотреть PDF' }));
      assert.deepEqual(await downloadPdf(page), fileManifest);
      await print(page, page, 'Повторить печать');
      await button(page, /К поиску в архиве/);
      await see(version, 'Попыток: 2');
      await page.getByPlaceholder('ШИ, номер документа или вывоза').fill(containerSpi(1));
      await button(page, 'Найти');
      await see(page, 'Показано: 2');
      version = page.getByRole('row').filter({ hasText: 'Версия 2' }).filter({ hasText: containerSpi(1) });
      await activate(version.getByRole('link', { name: 'Просмотреть PDF' }));
      assert.deepEqual(await downloadPdf(page), fileLabel);
      await print(page, page, 'Повторить печать');
      await button(page, /К поиску в архиве/);
      await see(version, 'Попыток: 2');
      await assertHealthy(errors);
    });
    await test(13, async () => {
      const { page, errors } = await fresh();
      const input = await scan(page, spis.noRoute);
      await see(page, /Маршрут не найден. Сверьте индекс/);
      await scan(page, spis.outage);
      await see(page, /Источник временно недоступен. Повторите поиск/);
      assert.equal(await page.getByText(/Отправление не найдено/).count(), 0);
      await input.press('Enter');
      await checkRoute(page, '101761', '108970');
      await assertHealthy(errors);
    });
    // Invoke this suite against the production preview created by npm ci && npm run build.
    await test(14, async () => {
      const { page, errors } = await fresh();
      await page.locator('script[type="module"][src^="/assets/"]').waitFor({ state: 'attached' });
      await create(page, spis.returned, 'Коробка', 'Стандартная');
      await page.reload();
      await scan(page, spis.returned);
      await see(page, /Отправление уже вложено/);
      await assertHealthy(errors);
    });
    await test(15, async () => {
      const { page, errors } = await fresh();
      await hash(page, '#containers/new');
      await page.getByLabel('Вид тары', { exact: true }).selectOption({ label: 'Коробка' });
      await page.getByLabel('Модель тары', { exact: true }).selectOption({ label: 'Стандартная' });
      await page.getByLabel('Направление ёмкости', { exact: true }).selectOption('101761');
      await page.getByLabel('Направление накладной', { exact: true }).selectOption('108970');
      await page.getByLabel('Вид вложения', { exact: true }).selectOption({ label: 'Заказные' });
      await page.getByLabel(/Номер тары/).fill('TEST-TARE');
      await button(page, 'Создать ёмкость');
      await page.getByRole('heading', { name: 'Ёмкость ' + containerSpi(1) }).waitFor();
      assert(await page.getByRole('button', { name: 'Закрыть ёмкость' }).isDisabled());
      await see(page, 'TEST-TARE');
      await button(page, 'Изменить реквизиты');
      const edit = page.getByRole('dialog', { name: 'Реквизиты тары' });
      await edit.getByLabel(/Номер пломбы/).fill('TEST-SEAL');
      await button(edit, 'Сохранить реквизиты');
      await see(page, 'Реквизиты сохранены');
      await page.reload();
      await see(page, 'TEST-SEAL');
      await button(page, 'Убрать пустую ёмкость');
      await button(page.getByRole('dialog', { name: 'Убрать пустую ёмкость?' }), 'Убрать пустую ёмкость');
      await page.getByRole('heading', { name: 'Ёмкостей пока нет' }).waitFor();
      await hash(page, '#processing');
      await scan(page, spis.returned);
      await button(page, 'Открыть новую ёмкость');
      const assignment = page.getByRole('dialog', { name: 'Новая ёмкость' });
      await assignment.getByLabel('Вид тары', { exact: true }).selectOption({ label: 'Коробка' });
      await assignment.getByLabel('Модель тары', { exact: true }).selectOption({ label: 'Стандартная' });
      await assignment.getByLabel(/Номер тары/).fill('ASSIGN-TARE');
      await button(assignment, 'Создать и подтвердить вложение');
      await see(page, /вложено в ёмкость/);
      await openContainer(page, containerSpi(2));
      await see(page, 'ASSIGN-TARE');
      await see(page.getByRole('table', { name: 'Состав ёмкости' }), spis.returned);
      await button(page, 'Изменить реквизиты');
      await edit.getByLabel(/Номер тары/).fill('');
      await edit.getByLabel(/Номер пломбы/).fill('ASSIGN-SEAL');
      await button(edit, 'Сохранить реквизиты');
      await see(page, 'ASSIGN-SEAL');
      await see(page.getByRole('table', { name: 'Состав ёмкости' }), spis.returned);
      assert.equal(await page.getByText('ASSIGN-TARE', { exact: true }).count(), 0);
      await assertHealthy(errors);
    });
    if (name === 'chrome') await test(16, async () => {
      const { page, errors } = await fresh();
      const svg = bwip.toSVG({
        bcid: 'code128', text: spis.outage, scale: 3, height: 24, paddingwidth: 15, backgroundcolor: 'FFFFFF',
      });
      await page.evaluate(svg => {
        const state = { ended: false, requests: 0 };
        window.postcodeCameraTest = state;
        Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { value: async () => {
          state.requests++;
          const image = new Image();
          image.src = 'data:image/svg+xml,' + encodeURIComponent(svg);
          await image.decode();
          const canvas = document.createElement('canvas');
          canvas.width = 760;
          canvas.height = 360;
          const ctx = canvas.getContext('2d');
          const stream = canvas.captureStream(0);
          const [track] = stream.getVideoTracks();
          const timer = setInterval(() => {
            ctx.fillStyle = '#fff';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.drawImage(image, 80, 100, 600, 150);
            track.requestFrame();
          }, 33);
          const stop = track.stop.bind(track);
          track.stop = () => { state.ended = true; clearInterval(timer); stop(); };
          return stream;
        } });
      }, svg);
      await button(page, 'Сканировать камерой');
      await see(page, /Источник временно недоступен/);
      const input = page.getByRole('textbox', { name: 'Штриховой идентификатор', exact: true });
      assert.equal(await input.inputValue(), spis.outage);
      await page.waitForFunction(() => document.activeElement?.id === 'spi');
      assert.deepEqual(await page.evaluate(() => window.postcodeCameraTest), { ended: true, requests: 1 });
      await input.press('Enter');
      await checkRoute(page, '101761', '108970');
      await assertHealthy(errors);
    });
    await test(17, async () => {
      const { page, errors } = await fresh();
      await page.evaluate(() => {
        window.__armReadFail = false;
        window.__failReadonly = false;
        const orig = IDBDatabase.prototype.transaction;
        window.__origIdbTransaction = orig;
        IDBDatabase.prototype.transaction = function (storeNames, mode, options) {
          if (window.__failReadonly && mode === 'readonly') {
            throw new DOMException('Simulated post-write read failure', 'UnknownError');
          }
          const tx = orig.call(this, storeNames, mode, options);
          if (window.__armReadFail && mode === 'readwrite') {
            tx.addEventListener('complete', () => {
              window.__armReadFail = false;
              window.__failReadonly = true;
            });
          }
          return tx;
        };
      });
      await hash(page, '#containers/new');
      await page.getByLabel('Вид тары', { exact: true }).selectOption({ label: 'Коробка' });
      await page.getByLabel('Модель тары', { exact: true }).selectOption({ label: 'Стандартная' });
      await page.getByLabel('Направление ёмкости', { exact: true }).selectOption('101761');
      await page.getByLabel('Направление накладной', { exact: true }).selectOption('108970');
      await page.getByLabel('Вид вложения', { exact: true }).selectOption({ label: 'Заказные' });
      await page.getByLabel(/Номер тары/).fill('POST-WRITE-17');
      await page.evaluate(() => { window.__armReadFail = true; });
      await button(page, 'Создать ёмкость');
      await page.getByRole('heading', { name: 'Ёмкость ' + containerSpi(1) }).waitFor();
      await see(page, 'Ёмкость создана');
      await see(page, 'POST-WRITE-17');
      assert.equal(await page.getByRole('alert').count(), 0);
      const countAfterCreate = await page.evaluate(() => new Promise((resolve, reject) => {
        window.__failReadonly = false;
        const req = indexedDB.open('outgoing-post-office');
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const db = req.result;
          try {
            const tx = db.transaction('containers', 'readonly');
            const countReq = tx.objectStore('containers').count();
            countReq.onsuccess = () => { db.close(); resolve(countReq.result); };
            countReq.onerror = () => { db.close(); reject(countReq.error); };
          } catch (error) {
            db.close();
            reject(error);
          }
        };
      }));
      assert.equal(countAfterCreate, 1);
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await button(page, 'Изменить реквизиты');
      const edit = page.getByRole('dialog', { name: 'Реквизиты тары' });
      await edit.getByLabel(/Номер пломбы/).fill('SEAL-WRITE-17');
      await page.evaluate(() => { window.__armReadFail = true; });
      await button(edit, 'Сохранить реквизиты');
      await see(page, 'Реквизиты сохранены');
      await see(page, 'SEAL-WRITE-17');
      await page.evaluate(() => { window.__failReadonly = false; });
      await page.reload();
      await see(page, 'POST-WRITE-17');
      await see(page, 'SEAL-WRITE-17');
      await hash(page, '#containers');
      await see(page, 'Найдено: 1');
      assert.equal(await page.locator('.containers-page tbody tr').count(), 1);
      await assertHealthy(errors);
    });
    await test(18, async () => {
      const { page, errors } = await fresh();
      await create(page, spis.returned, 'Коробка', 'Стандартная');
      await closeContainer(page, containerSpi(1));
      await hash(page, '#documents');
      await generate(page, 1);
      await print(page, docRow(page, 1), 'Печать');
      await generate(page, 0);
      await print(page, docRow(page, 0), 'Печать');

      const tab2 = await context.newPage();
      tab2.setDefaultTimeout(9000);
      tab2.on('pageerror', error => errors.push(error.message));
      try {
        await tab2.goto(new URL('#dispatch', address).href);
        await tab2.getByRole('heading', { name: 'Вывоз', exact: true }).waitFor();
        await reconcile(tab2, '1');
        await button(tab2, 'Подтвердить передачу');
        await button(tab2.getByRole('dialog', { name: 'Подтвердить передачу' }), 'Передать водителю');
        await see(tab2, 'Вывоз передан водителю');

        // 18a: after transfer, create form explains new departure must be started and disables submit
        await hash(page, '#containers/new');
        await see(page, /Текущий вывоз передан\. Чтобы создать ёмкость, начните новый вывоз/);
        assert(await page.getByRole('button', { name: 'Создать ёмкость' }).isDisabled());

        // Start dep 2 in tab2, open form in tab1 and fill fields without submitting
        await button(tab2, 'Начать новый вывоз');
        await see(tab2, 'Физических мест пока нет');
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await see(page, /Текущий вывоз:/);
        const oldDepId = await page.locator('.containers-page strong.mono').first().textContent();
        assert(oldDepId);
        await page.getByLabel('Вид тары', { exact: true }).selectOption({ label: 'Коробка' });
        await page.getByLabel('Модель тары', { exact: true }).selectOption({ label: 'Стандартная' });
        await page.getByLabel('Направление ёмкости', { exact: true }).selectOption('101761');
        await page.getByLabel('Направление накладной', { exact: true }).selectOption('108970');
        await page.getByLabel('Вид вложения', { exact: true }).selectOption({ label: 'Заказные' });
        await page.getByLabel(/Номер тары/).fill('TAB1-TARE');
        await page.getByLabel(/Номер пломбы/).fill('TAB1-SEAL');

        // 18b: tab2 completes & transfers dep 2 and starts dep 3 while tab1 holds oldDepId
        await hash(tab2, '#processing');
        await create(tab2, spis.redirect, 'Коробка', 'Стандартная');
        await closeContainer(tab2, containerSpi(3));
        await hash(tab2, '#documents');
        await generate(tab2, 1);
        await print(tab2, docRow(tab2, 1), 'Печать');
        await generate(tab2, 0);
        await print(tab2, docRow(tab2, 0), 'Печать');
        await hash(tab2, '#dispatch');
        await reconcile(tab2, '1');
        await button(tab2, 'Подтвердить передачу');
        await button(tab2.getByRole('dialog', { name: 'Подтвердить передачу' }), 'Передать водителю');
        await see(tab2, 'Вывоз передан водителю');
        await button(tab2, 'Начать новый вывоз');
        await see(tab2, 'Физических мест пока нет');

        // Tab1 submits with old departure -> stale_state, preserves fields, updates current departure, retries cleanly
        await button(page, 'Создать ёмкость');
        await see(page, 'Данные изменились. Проверьте актуальное состояние и повторите действие.');
        assert.equal(await page.getByLabel(/Номер тары/).inputValue(), 'TAB1-TARE');
        assert.equal(await page.getByLabel(/Номер пломбы/).inputValue(), 'TAB1-SEAL');
        await page.waitForFunction(prev => {
          const text = document.querySelector('.containers-page strong.mono')?.textContent;
          return Boolean(text && text !== prev);
        }, oldDepId);
        await button(page, 'Создать ёмкость');
        await page.getByRole('heading', { name: 'Ёмкость ' + containerSpi(5) }).waitFor();
        await see(page, 'TAB1-TARE');
        await see(page, 'TAB1-SEAL');
      } finally {
        await tab2.close();
      }
      await assertHealthy(errors);
    });
    await test(19, async () => {
      const { page, errors } = await fresh();
      await create(page, spis.returned, 'Коробка', 'Стандартная');
      await closeContainer(page, containerSpi(1));
      await hash(page, '#documents');
      await generate(page, 1);
      await openContainer(page, containerSpi(1));
      await button(page, 'Переоткрыть ёмкость');
      await button(page.getByRole('dialog', { name: 'Переоткрыть ёмкость?' }), 'Переоткрыть ёмкость');
      await see(page, 'Ёмкость переоткрыта');
      await closeContainer(page, containerSpi(1));
      await hash(page, '#documents');
      await generate(page, 1);
      await print(page, docRow(page, 1), 'Печать');
      await generate(page, 0);
      await print(page, docRow(page, 0), 'Печать');
      await hash(page, '#dispatch');
      await page.locator('.summary-fields dd.mono').first().waitFor();
      const dep1 = (await page.locator('.summary-fields dd.mono').first().textContent()).trim();
      await reconcile(page, '1');
      await button(page, 'Подтвердить передачу');
      await button(page.getByRole('dialog', { name: 'Подтвердить передачу' }), 'Передать водителю');
      await see(page, 'Вывоз передан водителю');
      await button(page, 'Начать новый вывоз');
      await see(page, 'Физических мест пока нет');

      await hash(page, '#processing');
      await create(page, spis.redirect, 'Коробка', 'Стандартная');
      await closeContainer(page, containerSpi(3));
      await hash(page, '#documents');
      await generate(page, 1);
      await print(page, docRow(page, 1), 'Печать');
      await generate(page, 0);
      await print(page, docRow(page, 0), 'Печать');
      await hash(page, '#dispatch');
      await page.locator('.summary-fields dd.mono').first().waitFor();
      const dep2 = (await page.locator('.summary-fields dd.mono').first().textContent()).trim();
      assert(dep2.startsWith(dep1) && dep2 !== dep1);
      await reconcile(page, '1');
      await button(page, 'Подтвердить передачу');
      await button(page.getByRole('dialog', { name: 'Подтвердить передачу' }), 'Передать водителю');
      await see(page, 'Вывоз передан водителю');
      await button(page, 'Начать новый вывоз');
      await see(page, 'Физических мест пока нет');

      await hash(page, '#processing');
      await scan(page, spis.accepted);
      await page.getByLabel('Пара направлений').selectOption({ label: '108979 / 108979' });
      await newTare(page, 'Коробка', 'Стандартная');
      await closeContainer(page, containerSpi(5));

      await hash(page, '#archive');
      await see(page, 'Показано: 2');
      await page.getByLabel('Поиск', { exact: true }).fill(dep1);
      await button(page, 'Найти');
      await see(page, 'Показано: 1');
      await see(page.locator('.archive-page tbody'), dep1);
      assert.equal(await page.locator('.archive-page tbody').getByText(dep2, { exact: true }).count(), 0);
      await page.getByLabel('Поиск', { exact: true }).fill('2026-11-30');
      await button(page, 'Найти');
      await see(page, 'Показано: 2');

      await hash(page, '#documents/' + containerSpi(1));
      await page.getByRole('img', { name: /страница 1/ }).waitFor();
      await button(page, 'Закрыть предпросмотр');
      await page.getByRole('table', { name: 'Комплект текущего вывоза' }).waitFor();
      assert.equal(await page.getByRole('table', { name: 'История заменённых версий' }).count(), 0);
      assert.equal(await page.getByText(/Готовность к передаче сброшена/).count(), 0);

      await hash(page, '#archive/' + encodeURIComponent(dep1));
      const archiveDocs = page.getByRole('table', { name: 'Архивные документы' });
      await see(archiveDocs, 'Версия 1');
      await see(archiveDocs, 'Заменён');
      await see(archiveDocs, 'Версия 2');
      await see(archiveDocs, 'При передаче');
      await assertHealthy(errors);
    });
    await test(20, async () => {
      const { page, errors } = await fresh();
      // Missing index hint clears after fix + Cancel clears form error
      await scan(page, 'IN261116900008');
      await see(page, 'Уточните поля: индекс назначения.');
      await button(page, 'Изменить реквизиты');
      const edit = page.getByRole('dialog', { name: 'Изменить реквизиты' });
      await edit.getByLabel('Индекс назначения').fill('101760');
      await button(edit, 'Сохранить');
      await see(page, 'Разрешено к отправке');
      assert.equal(await page.getByText(/Уточните поля:/).count(), 0);

      await button(page, 'Изменить реквизиты');
      await edit.getByLabel('Индекс назначения').fill('12');
      await button(edit, 'Сохранить');
      await see(edit, 'Проверьте обязательные поля, целую массу и формат индекса.');
      await button(edit, 'Отмена');
      await button(page, 'Изменить реквизиты');
      assert.equal(await edit.getByRole('alert').count(), 0);
      await page.keyboard.press('Escape');
      await edit.waitFor({ state: 'hidden' });

      // Lowercase SPI direct manual registration open
      await page.reload();
      await page.getByRole('heading', { name: 'Обработка отправлений' }).waitFor();
      const input = page.getByRole('textbox', { name: 'Штриховой идентификатор', exact: true });
      await input.fill(spis.manual.toLowerCase());
      await button(page, 'Зарегистрировать вручную');
      const manual = page.getByRole('dialog', { name: 'Ручная регистрация' });
      assert.equal(await manual.getByLabel('ШИ отправления').inputValue(), spis.manual);
      await manual.getByLabel('Вид', { exact: true }).selectOption('letter');
      await manual.getByLabel('Категория').selectOption('declared_value');
      await manual.getByLabel('Масса, г').fill('24');
      await manual.getByLabel('Индекс назначения').fill('101760');
      await manual.getByLabel('Основание допуска', { exact: true }).selectOption('synthetic_demo_confirmation');
      await manual.getByRole('checkbox', { name: 'Подтверждаю основание допуска' }).check();
      await button(manual, 'Сохранить');
      await see(page, 'Ручная регистрация · сведения сохранены');

      // Focus refreshes operations table after second tab assigns
      const tab2 = await context.newPage();
      tab2.setDefaultTimeout(9000);
      tab2.on('pageerror', error => errors.push(error.message));
      try {
        await tab2.goto(address);
        await tab2.getByRole('heading', { name: 'Обработка отправлений' }).waitFor();
        await create(tab2, spis.redirect, 'Коробка', 'Стандартная');
      } finally {
        await tab2.close();
      }
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await see(page.locator('.history'), spis.redirect);

      // Keyboard-only flow
      await input.focus();
      await input.fill(spis.returned);
      await input.press('Enter');
      await checkRoute(page, '101761', '108970');
      await newTare(page, 'Коробка', 'Стандартная');
      await page.waitForFunction(() => document.activeElement?.id === 'spi');
      await assertHealthy(errors);
    });
  } finally {
    await context?.close();
    console.log(JSON.stringify({ browser: name, version: browser.version(), viewport: '1365x900', results }));
    await browser.close();
  }
  return results.every(result => result.status === 'PASS');
}

for (const name of names.length ? names : ['chrome']) {
  if (!engines[name]) throw new Error('Unknown browser ' + name);
  try {
    if (!await testBrowser(name)) process.exitCode = 1;
  } catch (error) {
    console.error(name, error);
    process.exitCode = 1;
  }
}
