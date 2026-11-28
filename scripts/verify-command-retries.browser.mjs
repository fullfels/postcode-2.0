// Run after npm run build. Playwright serves dist without a local HTTP server.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { chromium } from 'playwright';

const site = 'http://127.0.0.1:4174';
const first = 'IN261116000001';
const second = 'IN261116900006';
const box = '2611301140000001';
const types = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.json': 'application/json' };
const browser = await chromium.launch({ channel: 'chrome' });
const button = (scope, name) => scope.getByRole('button', { name, exact: true });
const see = (page, message) => page.getByText(message, { exact: typeof message === 'string' }).first().waitFor();
const dialog = page => page.getByRole('dialog');

async function scan(page, spi) {
  const input = page.getByRole('textbox', { name: 'Штриховой идентификатор', exact: true });
  await input.fill(spi);
  await input.press('Enter');
}

async function openBox(page) {
  await page.evaluate(spi => { location.hash = '#containers/' + spi; }, box);
  await page.getByRole('table', { name: 'Состав ёмкости' }).waitFor();
}

async function openCase() {
  const page = await browser.newPage({ viewport: { width: 1365, height: 900 } });
  page.setDefaultTimeout(6000);
  await page.route(site + '/**', async route => {
    const path = new URL(route.request().url()).pathname;
    const file = new URL('../dist' + (path === '/' ? '/index.html' : path), import.meta.url);
    await route.fulfill({ body: await readFile(file), contentType: types[extname(file.pathname)] ?? 'application/octet-stream' });
  });
  await page.addInitScript(() => {
    window.coreCommandIds = [];
    const get = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function (key) {
      if (this.name === 'receipts' && this.transaction.mode === 'readwrite') window.coreCommandIds.push(key);
      return get.call(this, key);
    };
  });
  await page.goto(site);
  await scan(page, first);
  await button(page, 'Открыть новую ёмкость').click();
  await dialog(page).getByLabel('Вид тары', { exact: true }).selectOption({ label: 'Коробка' });
  await dialog(page).getByLabel('Модель тары', { exact: true }).selectOption({ label: 'Стандартная' });
  await button(dialog(page), 'Создать и подтвердить вложение').click();
  await see(page, /вложено в ёмкость/);
  return page;
}

async function loseNextResponse(page) {
  await page.evaluate(() => {
    const transaction = IDBDatabase.prototype.transaction;
    const completion = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, 'oncomplete');
    IDBDatabase.prototype.transaction = function (...args) {
      const tx = transaction.apply(this, args);
      if (tx.mode !== 'readwrite') return tx;
      IDBDatabase.prototype.transaction = transaction;
      // The database commits normally. Only its acknowledgement is replaced.
      Object.defineProperty(tx, 'oncomplete', { set() {
        completion.set.call(tx, () => tx.onabort(new Event('abort')));
      } });
      return tx;
    };
  });
}

const lastCommand = page => page.evaluate(() => window.coreCommandIds.at(-1));

function stored(page) {
  return page.evaluate(async spi => {
    const result = request => new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const db = await result(indexedDB.open('outgoing-post-office'));
    try {
      const tx = db.transaction(['containers', 'documents', 'memberships', 'receipts']);
      const store = name => tx.objectStore(name);
      const [container, documents, members, receipt] = await Promise.all([
        result(store('containers').get(spi)), result(store('documents').getAll()),
        result(store('memberships').index('containerSpi').getAll(spi)),
        result(store('receipts').get(window.coreCommandIds.at(-1))),
      ]);
      const labels = documents.map(item => item.summary).filter(item => item.kind === 'label' && item.ownerId === spi);
      return {
        status: container.status, revision: container.revision, items: container.itemSpis,
        members: members.map(item => item.spi).sort(), labels: labels.map(item => [item.version, item.current]),
        currentSnapshot: labels.find(item => item.current)?.snapshotId ?? null, snapshot: container.snapshotId,
        receipt: { revision: receipt?.result.container?.revision, status: receipt?.result.container?.status },
      };
    } finally { db.close(); }
  }, box);
}

async function closeWithLostResponse(page) {
  await openBox(page);
  await button(page, 'Закрыть ёмкость').click();
  await loseNextResponse(page);
  await button(dialog(page), 'Закрыть ёмкость').click();
  await see(page, 'Не удалось выполнить операцию. Повторите попытку.');
  const state = await stored(page);
  assert.deepEqual([state.status, state.labels, state.receipt], ['closed', [[1, true]], { status: 'closed', revision: state.revision }]);
  return lastCommand(page);
}

try {
  const retry = await openCase();
  const original = await closeWithLostResponse(retry);
  await retry.evaluate(() => window.dispatchEvent(new Event('focus')));
  await button(dialog(retry), 'Закрыть ёмкость').click();
  await see(retry, 'Ёмкость успешно закрыта.');
  await retry.getByRole('link', { name: 'Ярлык и печать' }).waitFor();
  assert.equal(await lastCommand(retry), original);
  assert.deepEqual((await stored(retry)).labels, [[1, true]]);
  await retry.close();

  const reclose = await openCase();
  const previousClose = await closeWithLostResponse(reclose);
  await reclose.keyboard.press('Escape');
  await button(reclose, 'Переоткрыть ёмкость').click();
  await button(dialog(reclose), 'Переоткрыть ёмкость').click();
  await see(reclose, 'Ёмкость переоткрыта');
  assert.deepEqual((await stored(reclose)).labels, [[1, false]]);
  await button(reclose, 'Закрыть ёмкость').click();
  await button(dialog(reclose), 'Закрыть ёмкость').click();
  await see(reclose, 'Ёмкость успешно закрыта.');
  await reclose.getByRole('link', { name: 'Ярлык и печать' }).waitFor();
  const closed = await stored(reclose);
  assert.notEqual(await lastCommand(reclose), previousClose);
  assert.deepEqual([closed.status, closed.labels, closed.currentSnapshot, closed.receipt], [
    'closed', [[1, false], [2, true]], closed.snapshot, { status: 'closed', revision: closed.revision },
  ]);
  await reclose.close();

  const reassign = await openCase();
  await scan(reassign, second);
  await loseNextResponse(reassign);
  await button(reassign, 'Подтвердить вложение').click();
  await see(reassign, 'Операцию не удалось выполнить. Проверьте данные и повторите попытку.');
  const previousAssign = await lastCommand(reassign);
  assert.deepEqual((await stored(reassign)).members, [first, second]);
  await openBox(reassign);
  await button(reassign, 'Действия с ' + second).click();
  await button(reassign, 'Исключить').click();
  await button(dialog(reassign), 'Исключить отправление').click();
  await see(reassign, 'Отправление исключено');
  assert.deepEqual((await stored(reassign)).members, [first]);
  await reassign.evaluate(() => { location.hash = '#processing'; });
  await scan(reassign, second);
  await button(reassign, 'Подтвердить вложение').click();
  await see(reassign, /вложено в ёмкость/);
  const assigned = await stored(reassign);
  assert.notEqual(await lastCommand(reassign), previousAssign);
  assert.deepEqual([assigned.items, assigned.members, assigned.receipt], [[first, second], [first, second],
    { status: 'open', revision: assigned.revision }]);
  await scan(reassign, second);
  await see(reassign, /Отправление уже вложено в ёмкость/);
  await openBox(reassign);
  assert.equal(await reassign.getByRole('table', { name: 'Состав ёмкости' }).getByText(second, { exact: true }).count(), 1);
  await reassign.close();
  console.log(`Chrome ${browser.version()}: close retry, close after reopen, and assignment after removal: OK`);
} finally {
  await browser.close();
}
