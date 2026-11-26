import { expect, test, type Page } from '@playwright/test';
import bwip from 'bwip-js/generic';

async function openManual(page: Page) {
  const input = page.getByLabel('Штриховой идентификатор');
  await input.fill('IN261116999999');
  await input.press('Enter');
  await page.getByRole('button', { name: 'Зарегистрировать вручную' }).click();
  return page.getByRole('dialog', { name: 'Ручная регистрация' });
}

for (const shared of [false, true]) {
  const mode = shared ? '@shared' : '@default';
  const route = shared ? '/?postal=fixture-registry#processing' : '/#processing';
  test(mode + ' UX-008 сохраняет значения при ошибке и строит маршрут ручной карточки', async ({ page }) => {
    await page.goto(route);
    const form = await openManual(page);
    await expect(form.getByLabel('ШИ отправления')).toHaveValue('IN261116999999');
    await form.getByRole('combobox', { name: 'Происхождение' }).selectOption('return');
    await form.getByRole('combobox', { name: 'Вид', exact: true }).selectOption({ label: 'Письмо' });
    await form.getByRole('combobox', { name: 'Категория' }).selectOption({ label: 'С объявленной ценностью' });
    await expect(form.getByRole('combobox', { name: 'Код страны' })).toHaveValue('643');
    await form.getByRole('combobox', { name: 'Основание допуска' }).selectOption('synthetic_demo_confirmation');
    await form.getByRole('checkbox', { name: 'Подтверждаю основание допуска' }).check();
    await form.getByLabel('Масса, г').fill('19.5');
    await form.getByLabel('Индекс назначения').fill('101760');
    await form.getByRole('button', { name: 'Сохранить' }).click();
    await expect(form.getByRole('alert')).toContainText('целую массу');
    await expect(form.getByRole('combobox', { name: 'Вид', exact: true })).toHaveValue('letter');
    await expect(form.getByLabel('Индекс назначения')).toHaveValue('101760');
    await form.getByLabel('Масса, г').fill('19');
    await form.getByRole('button', { name: 'Сохранить' }).click();
    await expect(form).toHaveCount(0);
    await expect(page.getByText('101761', { exact: true })).toBeVisible();
    await expect(page.getByText('108970', { exact: true })).toBeVisible();
    await expect(page.getByText('С объявленной ценностью', { exact: true })).toBeVisible();
    await expect(page.getByText('19 г', { exact: true })).toBeVisible();
    await page.getByRole('navigation', { name: 'Рабочее место' }).getByRole('link', { name: 'Ёмкости' }).click();
    await page.getByRole('navigation', { name: 'Рабочее место' }).getByRole('link', { name: 'Обработка' }).click();
    await expect(page.getByLabel('Штриховой идентификатор')).toHaveValue('IN261116999999');
    expect(new URL(page.url()).searchParams.get('postal')).toBe(shared ? 'fixture-registry' : null);
  });

  test(mode + ' Code 128 из имитации камеры заполняет ШИ и останавливает трек', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'Имитация CanvasCaptureMediaStreamTrack проверяется в Chromium.');
    const spi = shared ? 'IN261116900004' : 'IN261116000001';
    const svg = bwip.toSVG({ bcid: 'code128', text: spi, scale: 3, height: 24, paddingwidth: 15, backgroundcolor: 'FFFFFF' });
    await page.addInitScript(({ svg }) => {
      const state = { ended: false, requests: 0 };
      Object.defineProperty(window, '__cameraTestState', { value: state });
      Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { value: async () => {
        state.requests += 1;
        const image = new Image();
        image.src = 'data:image/svg+xml,' + encodeURIComponent(svg);
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = 760;
        canvas.height = 360;
        const ctx = canvas.getContext('2d')!;
        const stream = canvas.captureStream(0);
        const track = stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack;
        const interval = window.setInterval(() => {
          ctx.fillStyle = '#fff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(image, 80, 100, 600, 150);
          track.requestFrame();
        }, 33);
        const stop = track.stop.bind(track);
        track.stop = () => { state.ended = true; window.clearInterval(interval); stop(); };
        return stream;
      } });
    }, { svg });
    await page.goto(route);
    await page.getByRole('button', { name: 'Сканировать камерой' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 12000 });
    const field = page.getByLabel('Штриховой идентификатор');
    await expect(field).toHaveValue(spi);
    await expect(field).toBeFocused();
    if (shared) {
      // The shared fixture only fails its first lookup. An extra lookup would replace this error.
      await expect(page.getByRole('alert')).toContainText('Источник временно недоступен');
      await expect(page.getByText('Сведения об отправлении', { exact: true })).toHaveCount(0);
      await field.press('Enter');
    }
    await expect(page.getByText('Сведения об отправлении', { exact: true })).toBeVisible();
    expect(await page.evaluate(() => (window as unknown as { __cameraTestState: { ended: boolean; requests: number } }).__cameraTestState)).toEqual({ ended: true, requests: 1 });
  });
}
