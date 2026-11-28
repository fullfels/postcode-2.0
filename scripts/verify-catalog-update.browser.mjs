import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { chromium } from 'playwright';

const legacyDist = process.argv[2];
assert(legacyDist, 'Pass the dist directory built from stage 1 (before catalog snapshots)');
const dist = resolve('dist');
const site = 'http://127.0.0.1:4174/';
const first = 'IN261116000001';
const second = 'IN261116900006';
const third = 'IN261116000004';
const box = '2611301140000001';
const types = { '.html': 'text/html', '.js': 'application/javascript', '.mjs': 'application/javascript',
  '.css': 'text/css', '.json': 'application/json', '.woff2': 'font/woff2' };
const button = (scope, name) => scope.getByRole('button', { name, exact: true });
const see = (scope, message) => scope.getByText(message, { exact: typeof message === 'string' }).filter({ visible: true }).first().waitFor();
const dialog = page => page.getByRole('dialog');
const heading = (page, name) => page.getByRole('heading', { name, exact: true }).waitFor();
const hash = (page, view) => page.evaluate(value => { location.hash = value; }, view);

async function scan(page, spi) {
  const input = page.getByRole('textbox', { name: 'Штриховой идентификатор', exact: true });
  await input.fill(spi);
  await input.press('Enter');
}

async function createBox(page) {
  await scan(page, first);
  await button(page, 'Открыть новую ёмкость').click();
  const form = dialog(page);
  await form.getByLabel('Вид тары', { exact: true }).selectOption({ label: 'Коробка' });
  await form.getByLabel('Модель тары', { exact: true }).selectOption({ label: 'Стандартная' });
  await button(form, 'Создать и подтвердить вложение').click();
  await see(page, /вложено в ёмкость/);
}

async function openBox(page) {
  await hash(page, '#containers/' + box);
  await heading(page, 'Ёмкость ' + box);
  await page.getByRole('table', { name: 'Состав ёмкости' }).waitFor();
}

async function closeBox(page) {
  await openBox(page);
  await button(page, 'Закрыть ёмкость').click();
  await button(dialog(page), 'Закрыть ёмкость').click();
}

async function stored(page) {
  return page.evaluate(async () => {
    function result(request) {
      return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    }
    const db = await result(indexedDB.open('outgoing-post-office'));
    try {
      const stores = Array.from(db.objectStoreNames);
      const tx = db.transaction(stores);
      const values = await Promise.all(stores.map(async name => {
        const store = tx.objectStore(name);
        return [name, await result(name === 'catalogs' ? store.getAllKeys() : store.getAll())];
      }));
      return { schema: db.version, tables: Object.fromEntries(values) };
    } finally {
      db.close();
    }
  });
}

async function finish(page) {
  await hash(page, '#documents');
  const table = page.getByRole('table', { name: 'Комплект текущего вывоза' });
  for (const title of ['Ярлык ёмкости №1', 'Накладная ф.23а']) {
    const row = table.getByRole('row').filter({ hasText: title });
    await button(row, 'Сформировать PDF').click();
    await see(row, 'PDF сформирован');
    const popup = page.waitForEvent('popup', { timeout: 3500 }).catch(() => undefined);
    await button(row, 'Печать').click();
    await button(dialog(page), 'Подтвердить успешную печать').click();
    await (await popup)?.close();
    await see(row, 'Напечатано');
  }
  await hash(page, '#dispatch');
  await page.getByLabel('Фактическое количество мест').fill('1');
  await page.getByRole('checkbox', { name: 'Подтверждаю сверку мест и актуальных документов' }).check();
  await button(page, 'Подтвердить сверку').click();
  await see(page, 'Сверка завершена');
  await button(page, 'Подтвердить передачу').click();
  await button(dialog(page), 'Передать водителю').click();
  await heading(page, 'Вывоз передан водителю');
}

const browser = await chromium.launch({ channel: 'chrome' });
console.log('Chrome', browser.version());
async function run(name, callback) {
  const context = await browser.newContext({ viewport: { width: 1365, height: 900 } });
  let release;
  let page;
  const errors = [];
  await context.route(site + '**', async route => {
    const pathname = new URL(route.request().url()).pathname;
    const file = resolve(release.dist, '.' + (pathname === '/' ? '/index.html' : pathname));
    const body = await readFile(file).catch(() => undefined);
    if (!body) return route.fulfill({ status: 404 });
    if (release.v2 && pathname === '/data/demo.json') {
      return route.fulfill({ json: { ...JSON.parse(body), version: 'demo-114000-v2' } });
    }
    await route.fulfill({ body, contentType: types[extname(file)] ?? 'application/octet-stream' });
  });
  try {
    await callback(async (directory, v2 = false) => {
      await page?.close();
      release = { dist: directory, v2 };
      page = await context.newPage();
      page.setDefaultTimeout(9000);
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(site);
      await heading(page, 'Обработка отправлений');
      return page;
    });
    assert.deepEqual(errors, []);
    console.log('PASS', name);
  } finally {
    await context.close();
  }
}

try {
  await run('v1 → v2 on one browser database, then transfer and start v2', async open => {
    let page = await open(dist);
    await createBox(page);
    const v1 = await stored(page);
    const oldVersion = v1.tables.departures[0].catalogVersion;
    const newVersion = oldVersion.replace(/demo-114000-v1$/, 'demo-114000-v2');
    assert.notEqual(oldVersion, newVersion);
    assert.deepEqual(v1.tables.catalogs, [oldVersion]);
    page = await open(dist, true);
    assert.deepEqual((await stored(page)).tables.memberships, v1.tables.memberships);
    await scan(page, second);
    await see(page.locator('.recommendation'), '101761');
    await button(page, 'Подтвердить вложение').click();
    await see(page, /вложено в ёмкость/);
    await closeBox(page);
    await see(page, 'Ёмкость успешно закрыта.');
    const closed = (await stored(page)).tables;
    assert.deepEqual(closed.closures[0].itemSpis, [first, second]);
    assert.equal(closed.closures[0].catalogVersion, oldVersion);
    assert.equal(closed.closures[0].documentGrossG, 169);
    assert.deepEqual(closed.documents[0].input.container.itemSpis, [first, second]);
    await finish(page);
    await button(page, 'Начать новый вывоз').click();
    await see(page, 'Физических мест пока нет');
    await hash(page, '#processing');
    await scan(page, third);
    await button(page, 'Открыть новую ёмкость').waitFor();
    const { tables } = await stored(page);
    assert.deepEqual(tables.departures.map(({ status, catalogVersion }) => [status, catalogVersion]),
      [['transferred', oldVersion], ['active', newVersion]]);
    assert.deepEqual(tables.catalogs, [oldVersion, newVersion]);
    assert.deepEqual(tables.departures[0].containerSpis, [box]);
    assert.deepEqual(tables.containers[0].itemSpis, [first, second]);
    assert.deepEqual(tables.transfers[0].snapshot.containerSpis, [box]);
  });

  await run('real schema 2 open box: fail closed on v2, recover on matching v1, reopen on v2', async open => {
    let page = await open(legacyDist);
    await createBox(page);
    const old = await stored(page);
    assert.equal(old.schema, 2);
    assert.deepEqual(Object.keys(old.tables), [
      'active', 'attempts', 'closures', 'containers', 'departures', 'documents',
      'manual', 'memberships', 'pdfs', 'receipts', 'transfers',
    ]);
    assert.equal(old.tables.memberships[0].spi, first);
    assert.equal(typeof old.tables.memberships[0].planVersion, 'string');
    assert.equal(old.tables.containers[0].maxGrossG, 10000);
    const oldVersion = old.tables.departures[0].catalogVersion;
    console.log('Legacy v2 records', JSON.stringify({
      tables: Object.keys(old.tables),
      departure: old.tables.departures[0],
      membership: old.tables.memberships[0],
      container: old.tables.containers[0],
    }));
    page = await open(dist, true);
    await scan(page, second);
    await see(page, /Правила активного вывоза.*недоступны/);
    assert.equal(await button(page, 'Подтвердить вложение').and(page.locator(':enabled')).count(), 0);
    await closeBox(page);
    await see(page, /Правила активного вывоза.*недоступны/);
    const blocked = await stored(page);
    assert.equal(blocked.schema, 3);
    const { catalogs, ...domainTables } = blocked.tables;
    assert.equal(catalogs.length, 1);
    assert(!catalogs.includes(oldVersion));
    assert.deepEqual(domainTables, old.tables);
    page = await open(dist);
    assert.deepEqual((await stored(page)).tables.catalogs, [oldVersion, ...catalogs]);
    page = await open(dist, true);
    await scan(page, second);
    await button(page, 'Подтвердить вложение').click();
    await see(page, /вложено в ёмкость/);
    await closeBox(page);
    await see(page, 'Ёмкость успешно закрыта.');
    const { tables } = await stored(page);
    assert.deepEqual(tables.closures[0].itemSpis, [first, second]);
    assert.equal(tables.closures[0].catalogVersion, oldVersion);
  });

  await run('real schema 2 closed box: transfer from frozen records without archived rules', async open => {
    let page = await open(legacyDist);
    await createBox(page);
    await closeBox(page);
    await see(page, 'Ёмкость успешно закрыта.');
    const old = await stored(page);
    page = await open(dist, true);
    const migrated = await stored(page);
    assert(!migrated.tables.catalogs.includes(old.tables.departures[0].catalogVersion));
    assert.deepEqual(migrated.tables.closures, old.tables.closures);
    await finish(page);
    const { tables } = await stored(page);
    assert.equal(tables.departures[0].status, 'transferred');
    assert.deepEqual(tables.closures, old.tables.closures);
    assert.deepEqual(tables.memberships, old.tables.memberships);
    assert.deepEqual(tables.transfers[0].snapshot.containerSpis, [box]);
  });
} finally {
  await browser.close();
}
