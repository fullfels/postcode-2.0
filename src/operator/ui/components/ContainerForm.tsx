import { useEffect, useState } from 'react';
import type { ContainerDraft, PostalViewService, Route } from '../../contracts/PostalService';
import { grams } from './ContainerPicker';

export function ContainerForm({ service, fixedRoute, fixedContents, submit, cancel, busy, error, label = 'Создать ёмкость', refresh = 0 }: {
  service: PostalViewService; fixedRoute?: Route; fixedContents?: string; submit(draft: ContainerDraft, markSaved: () => void): void;
  cancel(): void; busy: boolean; error: string; label?: string; refresh?: number;
}) {
  const [catalog, setCatalog] = useState<Awaited<ReturnType<PostalViewService['getContainerCatalog']>>>();
  const [catalogError, setCatalogError] = useState(false);
  const [focusRefresh, setFocusRefresh] = useState(0);
  const [tare, setTare] = useState('');
  const [modelId, setModelId] = useState('');
  const [direction, setDirection] = useState('');
  useEffect(() => {
    let active = true;
    void service.getContainerCatalog(fixedRoute).then(value => { if (active) setCatalog(value); }, () => { if (active) setCatalogError(true); });
    return () => { active = false; };
  }, [service, fixedRoute, refresh, focusRefresh]);
  const missingActiveDeparture = Boolean(!fixedRoute && catalog && !catalog.departure);
  useEffect(() => {
    if (!missingActiveDeparture) return;
    const onFocus = () => setFocusRefresh(value => value + 1);
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [missingActiveDeparture]);
  const contents = fixedContents ?? (fixedRoute && catalog?.contents.length === 1 ? catalog.contents[0] : undefined);
  const models = catalog?.models.filter(model => model.tare === tare) ?? [];
  const model = models.find(item => item.id === modelId);
  if (!catalog) return <p role={catalogError ? 'alert' : 'status'}>{catalogError ? 'Не удалось загрузить справочник. Откройте форму повторно.' : 'Загрузка справочника…'}</p>;
  if (catalog.unavailable) return <p className="notice warning" role="alert">{catalog.unavailable}</p>;
  const transferred = !fixedRoute && (catalog.departureTransferred || !catalog.departure);

  return <form className="stack" onChange={event => { event.currentTarget.dataset.unsaved = 'true'; }} onSubmit={event => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    submit({
      departure: catalog.departure,
      route: fixedRoute ?? { containerDirection: direction, manifestDirection: String(data.get('manifest')) },
      contents: contents ?? String(data.get('contents')),
      tareModelId: modelId, tareNumber: data.get('tareNumber')?.toString(), sealNumber: data.get('sealNumber')?.toString(),
    }, () => { delete form.dataset.unsaved; });
  }}>
    <h3>ШИ присвоится автоматически</h3>
    {!fixedRoute && catalog.departure && <p>Текущий вывоз: <strong className="mono">{catalog.departure.id}</strong></p>}
    {transferred && <p className="notice warning" role="status">
      Текущий вывоз передан. Чтобы создать ёмкость, начните новый вывоз в разделе <a className="context-link" href="#dispatch">Вывоз</a>.
    </p>}
    <label className="form-field">Вид тары<select aria-label="Вид тары" required value={tare} onChange={event => { setTare(event.target.value); setModelId(''); }}>
      <option value="">Выберите вид тары</option>{[...new Set(catalog.models.map(item => item.tare))].map(item => <option key={item}>{item}</option>)}
    </select></label>
    <label className="form-field">Модель тары<select aria-label="Модель тары" required value={modelId} onChange={event => setModelId(event.target.value)}>
      <option value="">Выберите модель</option>{models.map(item => <option value={item.id} key={item.id}>{item.model}</option>)}
    </select></label>
    {model && <p>Пустая тара: <b>{grams(model.emptyTareG)}</b> · предел брутто: <b>{grams(model.limitG)}</b></p>}
    <label className="form-field">Направление ёмкости<select aria-label="Направление ёмкости" required disabled={!!fixedRoute} value={fixedRoute?.containerDirection ?? direction} onChange={event => setDirection(event.target.value)}>
      <option value="">Выберите направление</option>{[...new Set(catalog.routes.map(pair => pair.containerDirection))].map(item => <option key={item}>{item}</option>)}
    </select></label>
    <label className="form-field">Направление накладной<select aria-label="Направление накладной" required disabled={!!fixedRoute} defaultValue={fixedRoute?.manifestDirection ?? ''} key={direction} name="manifest">
      <option value="">Выберите направление</option>{catalog.routes.filter(pair => pair.containerDirection === (fixedRoute?.containerDirection ?? direction)).map(pair => <option key={pair.manifestDirection}>{pair.manifestDirection}</option>)}
    </select></label>
    <label className="form-field">Вид вложения<select aria-label="Вид вложения" required disabled={!!contents} name="contents" key={modelId} defaultValue={contents ?? ''}>
      <option value="">Выберите вид вложения</option>{(fixedContents ? catalog.contents : model?.contents ?? catalog.contents).map(item => <option key={item}>{item}</option>)}
    </select></label>
    <label className="form-field">Номер тары{!model?.requiresTareNumber && ' — при наличии'}<input required={model?.requiresTareNumber} name="tareNumber" /></label>
    <label className="form-field">Номер пломбы{!model?.requiresSealNumber && ' — при наличии'}<input required={model?.requiresSealNumber} name="sealNumber" /></label>
    {error && <p className="notice error" role="alert">{error}</p>}
    <footer className="actions"><button type="button" onClick={event => { if (event.currentTarget.form) delete event.currentTarget.form.dataset.unsaved; cancel(); }} disabled={busy}>Отмена</button><button className="primary" disabled={busy || transferred}>{label}</button></footer>
  </form>;
}
