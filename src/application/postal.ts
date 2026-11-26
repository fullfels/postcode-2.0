import { demoSpi } from '../contracts/index.ts';
import type { DocumentRenderInput, LookupResult } from '../contracts/types.ts';
import { normalizeSpi } from '../domain/assignment.ts';
import type { PlanCatalog, RegistryCatalog, RegistryRecord, TareCatalog } from '../domain/catalog.ts';
import type { PostalDatabase } from '../infra/postal-db.ts';
import { createPostalService } from './postal-service.ts';
import { createRegistrySource, type DemoCatalog } from './registry-source.ts';

export type { DemoCatalog } from './registry-source.ts';

export type SearchResult =
  | { kind: 'registry_incomplete'; record: RegistryRecord }
  | { kind: 'postal'; result: LookupResult; sourceRecord?: RegistryRecord };

export function createPostalWorkspace(
  registry: RegistryCatalog, plan: PlanCatalog, tare: TareCatalog, demo: DemoCatalog, database: PostalDatabase,
  renderPdf?: (input: DocumentRenderInput) => Promise<Uint8Array>,
) {
  const source = createRegistrySource(registry, demo);
  const postal = createPostalService(database, source, plan, tare, demo, renderPdf);

  async function search(rawSpi: string): Promise<SearchResult> {
    const spi = normalizeSpi(rawSpi);
    const result = await postal.lookup(rawSpi);
    const sourceRecord = source.records.get(spi);
    if (sourceRecord && !Object.hasOwn(demo.scenarios, spi) && result.kind !== 'already_assigned') {
      return { kind: 'registry_incomplete', record: sourceRecord };
    }
    return sourceRecord ? { kind: 'postal', result, sourceRecord } : { kind: 'postal', result };
  }

  // The operator UI needs a read model for composition. Mutations use PostalService only.
  const inspectContainer = (containerSpi: string, snapshotId?: string | null) => database.read(async tx => {
    const [contents, snapshot] = await Promise.all([
      tx.contents(containerSpi), snapshotId ? tx.get('closures', snapshotId) : undefined,
    ]);
    const shipments = contents.map(item => ({ ...item.sourceShipment, ...item.corrections, weightG: item.weightG }));
    return { shipments, snapshot };
  });

  return { postal, search, registry, plan, tare, demo, demoSpi, inspectContainer, close: database.close };
}
