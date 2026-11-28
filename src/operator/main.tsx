import { useEffect, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/onest';
import '@fontsource/ibm-plex-mono/400.css';
import type { PostalViewService } from './contracts/PostalService';
import { loadPostalWorkspace } from '../infra/load-data.ts';
import { SharedPostalAdapter } from './application/adapter.ts';
import { AppShell } from './ui/app/AppShell';
import { Processing } from './ui/pages/processing/Processing';
import { Containers } from './ui/pages/containers/Containers';
import { Dispatch } from './ui/pages/dispatch/Dispatch';
import { Archive } from './ui/pages/archive/Archive';
import { Documents } from './ui/pages/documents/Documents';
import './ui/styles/tokens.css';
import './ui/styles/base.css';
import './ui/styles/containers.css';
import './ui/styles/documents.css';
import './ui/styles/dispatch-archive.css';

const hasUnsavedForm = () => !!document.querySelector('form[data-unsaved="true"]');
const subscribe = (listener: () => void) => {
  const navigate = (event: HashChangeEvent) => {
    if (hasUnsavedForm() && !window.confirm('В форме есть несохранённые изменения. Покинуть раздел?')) {
      window.history.replaceState(window.history.state, '', event.oldURL);
      return;
    }
    listener();
  };
  const unload = (event: BeforeUnloadEvent) => {
    if (hasUnsavedForm()) event.preventDefault();
  };
  window.addEventListener('hashchange', navigate);
  window.addEventListener('beforeunload', unload);
  return () => {
    window.removeEventListener('hashchange', navigate);
    window.removeEventListener('beforeunload', unload);
  };
};
const getHash = () => window.location.hash;

function App({ service, dbVersionChanged }: { service: PostalViewService; dbVersionChanged?: boolean }) {
  const [office, setOffice] = useState<string>();
  useEffect(() => {
    let active = true;
    void service.getDeparture().then(value => { if (active) setOffice(value.office); }, () => {});
    return () => { active = false; };
  }, [service]);
  const hash = useSyncExternalStore(subscribe, getHash);
  const [pathname, params = ''] = hash.slice(1).split('?');
  const [section, item, version] = (pathname ?? '').split('/');
  const active = section === 'containers' || section === 'documents' || section === 'dispatch' || section === 'archive' ? section : 'processing';
  const decode = (value?: string) => {
    try { return value && decodeURIComponent(value); } catch { return value; }
  };
  return <AppShell section={active} office={office}>
    {dbVersionChanged && <div className="notice error" role="alert">
      <span>Локальная база данных обновлена или очищена в другой вкладке. Перезагрузите страницу для продолжения работы.</span>
      <button type="button" onClick={() => window.location.reload()}>Обновить страницу</button>
    </div>}
    <Processing service={service} active={active === 'processing'} />
    {active === 'documents' && <Documents key={item} service={service} scope={item} office={office} />}
    {active === 'containers' && <Containers service={service} page={item} office={office} />}
    {active === 'dispatch' && <Dispatch service={service} />}
    {active === 'archive' && <Archive service={service} id={decode(item)} versionId={decode(version)} params={params} />}
  </AppShell>;
}

function ConnectedApp() {
  const [service, setService] = useState<PostalViewService>();
  const [error, setError] = useState('');
  const [blocked, setBlocked] = useState(false);
  const [dbVersionChanged, setDbVersionChanged] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    let close: (() => void) | undefined;
    setBlocked(false);
    setDbVersionChanged(false);
    void loadPostalWorkspace({
      onBlocked: () => { if (active) setBlocked(true); },
      onVersionChange: () => { if (active) setDbVersionChanged(true); },
    }).then(workspace => {
      if (!active) { workspace.close(); return; }
      const adapter = new SharedPostalAdapter(workspace.postal);
      close = () => {
        adapter.close();
        workspace.close();
      };
      setBlocked(false);
      setService(adapter);
    }, () => {
      if (active) setError('Не удалось открыть рабочее место. Проверьте доступ к локальному хранилищу и повторите загрузку.');
    });
    return () => { active = false; close?.(); };
  }, [attempt]);
  return service ? <App service={service} dbVersionChanged={dbVersionChanged} /> : <main>
    <h1>Исходящая почта</h1>
    {error ? <><p role="alert">{error}</p><button onClick={() => { setError(''); setAttempt(value => value + 1); }}>Повторить загрузку</button></>
      : <p role="status">{blocked ? 'Ожидается закрытие или обновление других вкладок для обновления базы данных…' : 'Загрузка каталогов и состояния ОПС…'}</p>}
  </main>;
}

createRoot(document.getElementById('root')!).render(<ConnectedApp />);
