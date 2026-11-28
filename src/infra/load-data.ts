import { createPostalWorkspace, type DemoCatalog } from '../application/postal.ts';
import { openPostalDatabase, type OpenDatabaseOptions } from './postal-db.ts';
import type { PlanCatalog, RegistryCatalog, TareCatalog } from '../domain/catalog.ts';

async function loadCatalog<T>(file: string): Promise<T> {
  const response = await fetch(import.meta.env.BASE_URL + 'data/' + file);
  if (!response.ok) throw new Error('Не удалось загрузить ' + file + ' (HTTP ' + response.status + ')');
  return response.json() as Promise<T>;
}

export async function loadPostalWorkspace(options?: OpenDatabaseOptions) {
  const [registry, plan, tare, demo] = await Promise.all([
    loadCatalog<RegistryCatalog>('registry.json'),
    loadCatalog<PlanCatalog>('plan.json'),
    loadCatalog<TareCatalog>('tare.json'),
    loadCatalog<DemoCatalog>('demo.json'),
  ]);
  const database = await openPostalDatabase(undefined, options);
  try {
    let failNext = new URLSearchParams(window.location.search).get('pdf') === 'fail-once';
    const workspace = createPostalWorkspace(registry, plan, tare, demo, database, async input => {
      if (failNext) {
        failNext = false;
        throw new Error('demo_pdf_failure');
      }
      const { renderPdf } = await import('./render-pdf.ts');
      return renderPdf(input);
    });
    await workspace.postal.initializeCatalog();
    return workspace;
  } catch (error) {
    database.close();
    throw error;
  }
}
