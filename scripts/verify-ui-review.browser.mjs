// Run after npm run build. Playwright serves dist without a local HTTP server.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { chromium } from 'playwright';

const site = 'http://127.0.0.1:4174/';
const dist = resolve('dist');
const types = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.mjs': 'application/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

const spis = {
  returned: 'IN261116000001',
  redirect: 'IN261116000004',
  heavy: 'IN261116900005',
  extra: 'IN261116900006',
  outage: 'IN261116900004',
  missing: 'IN261116999999',
  unsupported: 'IN261116008985',
};
const box1 = '2611301140000001';

const button = (scope, name) => scope.getByRole('button', { name, exact: true });
const see = (scope, text) => scope.getByText(text, { exact: typeof text === 'string' }).filter({ visible: true }).first().waitFor();
const dialog = page => page.getByRole('dialog');
const hash = (page, value) => page.evaluate(next => { window.location.hash = next; }, value);

async function scan(page, spi) {
  const input = page.getByRole('textbox', { name: 'Штриховой идентификатор', exact: true });
  await input.fill(spi);
  await input.press('Enter');
}

async function openServedContext(browser) {
  const context = await browser.newContext({ viewport: { width: 1365, height: 900 }, acceptDownloads: true });
  await context.route(site + '**', async route => {
    const pathname = new URL(route.request().url()).pathname;
    const file = resolve(dist, '.' + (pathname === '/' ? '/index.html' : pathname));
    const body = await readFile(file).catch(() => undefined);
    if (!body) return route.fulfill({ status: 404 });
    await route.fulfill({ body, contentType: types[extname(file)] ?? 'application/octet-stream' });
  });
  return context;
}

async function openPage(context, pageErrors) {
  const page = await context.newPage();
  page.setDefaultTimeout(9000);
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto(site);
  await page.getByRole('heading', { name: 'Обработка отправлений' }).waitFor();
  return page;
}

const browser = await chromium.launch({ channel: 'chrome', headless: true });
console.log('Chrome', browser.version());

try {
  // 1. Registry lookup differentiation in browser UI
  {
    const errors = [];
    const context = await openServedContext(browser);
    try {
      const page = await openPage(context, errors);
      await scan(page, spis.unsupported);
      await see(page, 'Запись найдена в базе, но непригодна к обработке');
      await see(page, /ЕКОМ Маркетплейс/);
      assert.equal(await page.getByText(/Источник временно недоступен/).count(), 0);
      assert.equal(await page.getByRole('button', { name: 'Зарегистрировать вручную' }).count(), 0);

      await scan(page, spis.outage);
      await see(page, /Источник временно недоступен/);
      await page.getByRole('textbox', { name: 'Штриховой идентификатор', exact: true }).press('Enter');
      await see(page.locator('.recommendation .directions'), '101761');

      await scan(page, spis.missing);
      await see(page, /Отправление не найдено/);
      await page.getByRole('button', { name: 'Зарегистрировать вручную' }).waitFor();
      assert.deepEqual(errors, []);
      console.log('PASS UI-1: Registry unsupported row, temporary outage retry & missing SPI in browser');
    } finally {
      await context.close();
    }
  }

  // 2. Two live tabs: live capacity update, stale_state recovery, superseded preview close & IndexedDB versionchange
  {
    const errors = [];
    const context = await openServedContext(browser);
    try {
      const tab1 = await openPage(context, errors);
      const tab2 = await openPage(context, errors);

      // Tab 1 creates box1 with 19 g -> total 69 g
      await scan(tab1, spis.returned);
      await button(tab1, 'Открыть новую ёмкость').click();
      await dialog(tab1).getByLabel('Вид тары', { exact: true }).selectOption({ label: 'Коробка' });
      await dialog(tab1).getByLabel('Модель тары', { exact: true }).selectOption({ label: 'Стандартная' });
      await button(dialog(tab1), 'Создать и подтвердить вложение').click();
      await see(tab1, /вложено в ёмкость/);

      // Tab 1 scans extra (100 g) and sees box1 at 69 g -> 169 g compatible
      await scan(tab1, spis.extra);
      await see(tab1.locator('.recommendation'), '69 г');

      // Tab 2 (without focusing Tab 1) assigns heavy (9 900 g) into box1 -> box1 becomes 9 969 g
      await scan(tab2, spis.heavy);
      await button(tab2, 'Подтвердить вложение').click();
      await see(tab2, /вложено в ёмкость/);

      // Tab 1 updates LIVE via BroadcastChannel -> rejects box1 (9 969 -> 10 069 > 10 000)
      await see(tab1.locator('.recommendation'), /9\s969 г → 10\s069 г при пределе 10\s000 г/);
      assert.equal(await tab1.getByRole('button', { name: 'Подтвердить вложение' }).count(), 0);

      // Tab 1 opens ContainerCard for box1 and opens 'Закрыть ёмкость' dialog (holds revision before Tab 2 mutates)
      await hash(tab1, '#containers/' + box1);
      await pageHeading(tab1, 'Ёмкость ' + box1);
      await button(tab1, 'Закрыть ёмкость').click();
      await dialog(tab1).waitFor();

      // Tab 2 removes heavy (9 900 g) from box1 -> revision bumps, weight becomes 69 g
      await hash(tab2, '#containers/' + box1);
      await pageHeading(tab2, 'Ёмкость ' + box1);
      await button(tab2, 'Действия с ' + spis.heavy).click();
      await button(tab2, 'Исключить').click();
      await button(dialog(tab2), 'Исключить отправление').click();
      await see(tab2, 'Отправление исключено');

      // Tab 1 submits stale close -> sees stale_state message, refreshes card weight to 69 g, retries and succeeds
      await button(dialog(tab1), 'Закрыть ёмкость').click();
      await see(dialog(tab1), 'Данные изменились. Проверьте актуальное состояние и повторите действие.');
      await see(tab1.locator('.summary-mass'), /69 г/);
      await button(dialog(tab1), 'Закрыть ёмкость').click();
      await see(tab1, 'Ёмкость успешно закрыта.');

      // Tab 1 generates PDF & opens DocumentPreview; Tab 2 reopens box1 -> Tab 1 closes superseded preview live!
      await hash(tab1, '#documents');
      const labelRow = tab1.getByRole('table', { name: 'Комплект текущего вывоза' }).getByRole('row').filter({ hasText: 'Ярлык ёмкости №1' });
      await button(labelRow, 'Сформировать PDF').click();
      await see(labelRow, 'PDF сформирован');
      await button(labelRow, 'Ярлык ёмкости №1').click();
      await tab1.getByRole('img', { name: /страница 1/ }).waitFor();

      await button(tab2, 'Переоткрыть ёмкость').click();
      await button(dialog(tab2), 'Переоткрыть ёмкость').click();
      await see(tab2, 'Ёмкость переоткрыта');

      // Tab 1 closes DocumentPreview automatically, alerts superseded, and avoids body focus
      await see(tab1, 'Документ заменён. Откройте актуальную версию.');
      await tab1.getByRole('table', { name: 'Комплект текущего вывоза' }).waitFor();
      assert.equal(await tab1.getByRole('img', { name: /страница 1/ }).count(), 0);
      assert.notEqual(await tab1.evaluate(() => document.activeElement?.tagName), 'BODY');

      // Tab 2 triggers IndexedDB version upgrade -> Tab 1 yields without blocking and shows reload banner
      const upgradedVersion = await tab2.evaluate(() => new Promise((resolve, reject) => {
        const req = indexedDB.open('outgoing-post-office', 4);
        req.onupgradeneeded = () => {};
        req.onsuccess = () => {
          const v = req.result.version;
          req.result.close();
          resolve(v);
        };
        req.onerror = () => reject(req.error);
        req.onblocked = () => reject(new Error('IndexedDB upgrade blocked by Tab 1'));
      }));
      assert.equal(upgradedVersion, 4);
      await see(tab1, /Локальная база данных обновлена или очищена в другой вкладке/);
      assert.deepEqual(errors, []);
      console.log('PASS UI-2: Two live tabs, capacity sync, stale_state, superseded preview auto-close & IDB versionchange');
    } finally {
      await context.close();
    }
  }

  // 3. Manual draft protection on exit, specific save error, keyboard focus restoration & Moscow date archive search
  {
    const errors = [];
    const context = await openServedContext(browser);
    try {
      const page = await openPage(context, errors);

      // Manual card draft protection + specific error + focus restoration
      await scan(page, spis.missing);
      await button(page, 'Зарегистрировать вручную').click();
      const manual = dialog(page);
      await manual.getByLabel('Масса, г').fill('24');
      await manual.getByLabel('Индекс назначения').fill('101760');

      // Dismiss confirm on Escape -> manual card stays open with draft intact
      let confirmCount = 0;
      page.once('dialog', async d => {
        confirmCount++;
        assert(d.message().includes('несохранённые изменения'));
        await d.dismiss();
      });
      await page.keyboard.press('Escape');
      assert.equal(confirmCount, 1);
      assert.equal(await manual.isVisible(), true);
      assert.equal(await manual.getByLabel('Масса, г').inputValue(), '24');

      // Submit with existing registry SPI -> shows concrete error
      await manual.getByLabel('ШИ отправления').fill(spis.returned);
      await manual.getByLabel('Вид', { exact: true }).selectOption('letter');
      await manual.getByLabel('Категория').selectOption('declared_value');
      await manual.getByLabel('Основание допуска', { exact: true }).selectOption('synthetic_demo_confirmation');
      await manual.getByRole('checkbox', { name: 'Подтверждаю основание допуска' }).check();
      await button(manual, 'Сохранить').click();
      await see(manual, `ШИ ${spis.returned} уже есть в базе или зарегистрирован вручную. Выполните поиск этого ШИ.`);
      assert.equal(await manual.getByLabel('Масса, г').inputValue(), '24');

      // Accept confirm on cancel -> closes and restores focus to trigger button
      page.once('dialog', async d => d.accept());
      await button(manual, 'Отмена').click();
      await manual.waitFor({ state: 'hidden' });
      assert.equal(
        await page.evaluate(() => document.activeElement?.textContent?.trim()),
        'Зарегистрировать вручную',
      );

      // ContainerCard menu + dialog focus restoration
      await scan(page, spis.returned);
      await button(page, 'Открыть новую ёмкость').click();
      await dialog(page).getByLabel('Вид тары', { exact: true }).selectOption({ label: 'Коробка' });
      await dialog(page).getByLabel('Модель тары', { exact: true }).selectOption({ label: 'Стандартная' });
      await button(dialog(page), 'Создать и подтвердить вложение').click();
      await see(page, /вложено в ёмкость/);

      await hash(page, '#containers/' + box1);
      await pageHeading(page, 'Ёмкость ' + box1);

      // Menu Escape restores focus to row actions trigger button
      await button(page, 'Действия с ' + spis.returned).click();
      await page.keyboard.press('Escape');
      assert.equal(
        await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
        'Действия с ' + spis.returned,
      );

      // Remove dialog Escape restores focus to row actions trigger button
      await button(page, 'Действия с ' + spis.returned).click();
      await button(page, 'Исключить').click();
      await dialog(page).waitFor();
      await page.keyboard.press('Escape');
      await dialog(page).waitFor({ state: 'hidden' });
      assert.equal(
        await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
        'Действия с ' + spis.returned,
      );

      // Close, generate, print, reconcile, transfer -> check Dispatch focus restore
      await button(page, 'Закрыть ёмкость').click();
      await button(dialog(page), 'Закрыть ёмкость').click();
      await see(page, 'Ёмкость успешно закрыта.');
      await hash(page, '#documents');
      const table = page.getByRole('table', { name: 'Комплект текущего вывоза' });
      for (const title of ['Ярлык ёмкости №1', 'Накладная ф.23а']) {
        const row = table.getByRole('row').filter({ hasText: title });
        await button(row, 'Сформировать PDF').click();
        await see(row, 'PDF сформирован');
        const popup = page.waitForEvent('popup', { timeout: 3500 }).catch(() => undefined);
        await button(row, 'Печать').click();
        await (await popup)?.close().catch(() => {});
        await button(dialog(page), 'Подтвердить успешную печать').click();
        await dialog(page).waitFor({ state: 'hidden' });
      }
      await hash(page, '#dispatch');
      await page.getByLabel('Фактическое количество мест').fill('1');
      await page.getByRole('checkbox', { name: 'Подтверждаю сверку мест и актуальных документов' }).check();
      await button(page, 'Подтвердить сверку').click();
      await see(page, 'Сверка завершена');
      await button(page, 'Подтвердить передачу').click();
      await page.keyboard.press('Escape');
      await dialog(page).waitFor({ state: 'hidden' });
      assert.equal(
        await page.evaluate(() => document.activeElement?.textContent?.trim()),
        'Подтвердить передачу',
      );
      await button(page, 'Подтвердить передачу').click();
      await button(dialog(page), 'Передать водителю').click();
      await page.getByRole('heading', { name: 'Вывоз передан водителю' }).waitFor();

      // Patch transferredAt to 2026-12-01T21:30:00Z (= 02.12.2026 00:30 Europe/Moscow) and verify archive search
      await page.evaluate(() => new Promise((resolve, reject) => {
        const req = indexedDB.open('outgoing-post-office');
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction(['departures', 'transfers'], 'readwrite');
          const dStore = tx.objectStore('departures');
          const tStore = tx.objectStore('transfers');
          const getAll = dStore.getAll();
          getAll.onsuccess = () => {
            for (const dep of getAll.result) {
              dep.transferredAt = '2026-12-01T21:30:00.000Z';
              dStore.put(dep);
            }
          };
          const tAll = tStore.getAll();
          tAll.onsuccess = () => {
            for (const tr of tAll.result) {
              tr.snapshot.transferredAt = '2026-12-01T21:30:00.000Z';
              tStore.put(tr);
            }
          };
          tx.oncomplete = () => { db.close(); resolve(); };
          tx.onerror = () => { db.close(); reject(tx.error); };
        };
      }));

      await hash(page, '#archive');
      await see(page, 'Показано: 1');
      await page.getByLabel('Поиск', { exact: true }).fill('02.12.2026');
      await button(page, 'Найти').click();
      await page.waitForFunction(() => window.location.hash.includes('q=02.12.2026'));
      await page.getByText('Поиск в архиве…').waitFor({ state: 'hidden' });
      await see(page, 'Показано: 1');
      await see(page.locator('.archive-page tbody'), /02\.12\.2026/);

      await page.getByLabel('Поиск', { exact: true }).fill('01.12.2026');
      await button(page, 'Найти').click();
      await page.waitForFunction(() => window.location.hash.includes('q=01.12.2026'));
      await page.getByText('Поиск в архиве…').waitFor({ state: 'hidden' });
      await see(page, 'Показано: 0');

      // Enter the next date before the first hashchange can reach the app.
      // Both actions run in one browser task to reproduce the original timing.
      await hash(page, '#archive');
      await see(page, 'Показано: 1');
      await page.evaluate(() => {
        const form = document.querySelector('.archive-filters');
        const search = form.elements.namedItem('q');
        const submissions = [];
        window.archiveSubmissions = submissions;
        document.addEventListener('submit', event => {
          if (event.target.matches('.archive-filters')) submissions.push(new FormData(event.target).get('q'));
        }, true);
        function edit(value) {
          search.value = value;
          search.dispatchEvent(new Event('input', { bubbles: true }));
        }
        edit('02.12.2026');
        form.querySelector('button').click();
        edit('01.12.2026');
      });

      const search = page.getByLabel('Поиск', { exact: true });
      await page.locator('.archive-tabs a[href$="q=02.12.2026"]').first().waitFor();
      await button(page, 'Найти').click();
      assert.deepEqual(await page.evaluate(() => window.archiveSubmissions), ['02.12.2026', '01.12.2026']);
      await page.waitForFunction(() => window.location.hash.includes('q=01.12.2026'));
      await see(page, 'Показано: 0');
      assert.equal(await search.inputValue(), '01.12.2026');
      console.log('PASS Archive race: submitted 02.12.2026 then 01.12.2026; final result 0');

      await search.fill('02.12.2026');
      await search.press('Enter');
      await page.waitForFunction(() => window.location.hash.includes('q=02.12.2026'));
      await see(page, 'Показано: 1');
      await see(page.locator('.archive-page tbody'), /02\.12\.2026/);

      await page.goBack();
      await see(page, 'Показано: 0');
      assert.equal(await search.inputValue(), '01.12.2026');
      assert.deepEqual(errors, []);
      console.log('PASS UI-3: Manual draft guard, specific save errors, focus restoration & Moscow date archive search');
    } finally {
      await context.close();
    }
  }
} finally {
  await browser.close();
}

async function pageHeading(page, name) {
  await page.getByRole('heading', { name }).waitFor();
}
