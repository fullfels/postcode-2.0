import { useEffect, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/onest';
import '@fontsource/ibm-plex-mono/400.css';
import type { PostalService } from './contracts/shared';
import type { PostalViewService } from './contracts/PostalService';
import { createMockPostalService as createSharedMock } from './contracts/shared/mock-service';
import { SharedPostalAdapter } from './application/shared/SharedPostalAdapter';
import { renderSharedPdf } from './application/shared/projections';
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

const mode = new URLSearchParams(window.location.search).get('postal');
const fixture = import.meta.env.DEV && (mode === 'fixture-registry' || mode === 'fixture-two-places')
  ? mode === 'fixture-registry' ? 'registry' : 'two-places'
  : undefined;
const postalService: PostalService = createSharedMock({
  renderPdf: renderSharedPdf, failFirstPdf: import.meta.env.DEV && mode === 'shared-pdf-retry', fixture,
});
const service = new SharedPostalAdapter(postalService);
window.addEventListener('focus', () => { void service.refreshWorkspace?.().catch(() => {}); });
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

function App({ service }: { service: PostalViewService }) {
  const [office, setOffice] = useState<string>();
  useEffect(() => {
    let active = true;
    void service.getDeparture().then(value => { if (active) setOffice(value.office); }, () => {});
    return () => { active = false; };
  }, [service]);
  const hash = useSyncExternalStore(subscribe, getHash);
  const [pathname, params = ''] = hash.slice(1).split('?');
  const [section, item, version] = pathname.split('/');
  const active = section === 'containers' || section === 'documents' || section === 'dispatch' || section === 'archive' ? section : 'processing';
  const decode = (value?: string) => {
    try { return value && decodeURIComponent(value); } catch { return value; }
  };
  return <AppShell section={active} office={office}>
    <Processing service={service} active={active === 'processing'} />
    {active === 'documents' && <Documents key={item} service={service} scope={item} office={office} />}
    {active === 'containers' && <Containers service={service} page={item} office={office} />}
    {active === 'dispatch' && <Dispatch service={service} />}
    {active === 'archive' && <Archive service={service} id={decode(item)} versionId={decode(version)} params={params} />}
  </AppShell>;
}

createRoot(document.getElementById('root')!).render(<App service={service} />);
