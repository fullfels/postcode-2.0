import { useEffect, useRef, useState } from 'react';
import { Drawer } from '../../components/Drawer';

export function CameraScanner({ close, detected }: { close(): void; detected(spi: string): void }) {
  const video = useRef<HTMLVideoElement>(null);
  const onDetected = useRef(detected);
  onDetected.current = detected;
  const [status, setStatus] = useState('Запрашиваем доступ к камере…');
  const [error, setError] = useState(false);
  const dismiss = () => {
    video.current?.closest('dialog')?.close();
    close();
  };

  useEffect(() => {
    const player = video.current;
    let active = true;
    let stream: MediaStream | undefined;
    let timer: number | undefined;
    const stop = () => {
      active = false;
      window.clearTimeout(timer);
      stream?.getTracks().forEach(track => track.stop());
      stream = undefined;
      if (player) player.srcObject = null;
    };

    void (async () => {
      if (!player || !navigator.mediaDevices?.getUserMedia) throw new Error('no_camera_api');
      const next = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' } } });
      if (!active) { next.getTracks().forEach(track => track.stop()); return; }
      stream = next;
      player.srcObject = stream;
      await player.play();
      const { BinaryBitmap, Code128Reader, HybridBinarizer, RGBLuminanceSource } = await import('@zxing/library');
      if (!active) return;
      const reader = new Code128Reader();
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) throw new Error('no_canvas');
      setStatus('Наведите камеру на штрихкод Code 128.');
      const scan = () => {
        if (!active) return;
        if (player.readyState >= 2 && player.videoWidth && player.videoHeight) {
          canvas.width = Math.min(960, player.videoWidth);
          canvas.height = Math.max(1, Math.round(player.videoHeight * canvas.width / player.videoWidth));
          try {
            ctx.drawImage(player, 0, 0, canvas.width, canvas.height);
            const rgba = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
            const luminance = new Uint8ClampedArray(canvas.width * canvas.height);
            for (let i = 0, j = 0; i < luminance.length; i++, j += 4) luminance[i] = ((rgba[j] ?? 0) + 2 * (rgba[j + 1] ?? 0) + (rgba[j + 2] ?? 0)) / 4;
            const spi = reader.decode(new BinaryBitmap(new HybridBinarizer(new RGBLuminanceSource(luminance, canvas.width, canvas.height)))).getText().trim();
            if (spi) {
              stop();
              player.closest('dialog')?.close();
              onDetected.current(spi);
              return;
            }
          } catch {
            // Ordinary frames with no readable barcode are expected.
          }
        }
        timer = window.setTimeout(scan, 125);
      };
      scan();
    })().catch(() => {
      if (!active) return;
      stop();
      setError(true);
      setStatus('Камера недоступна. Проверьте разрешение браузера или введите ШИ вручную.');
    });
    const onHidden = () => {
      if (!document.hidden || !active) return;
      stop();
      setError(true);
      setStatus('Камера остановлена. Откройте сканер повторно для продолжения.');
    };
    document.addEventListener('visibilitychange', onHidden);
    return () => { stop(); document.removeEventListener('visibilitychange', onHidden); };
  }, []);

  return <Drawer modal title="Сканирование камерой" close={dismiss}>
    <div className="stack">
      <video ref={video} autoPlay muted playsInline aria-label="Изображение с камеры" hidden={error} className="camera-video" />
      <p role={error ? 'alert' : 'status'}>{status}</p>
      <button type="button" onClick={dismiss}>Закрыть сканер</button>
    </div>
  </Drawer>;
}
