import type { DemoCatalog } from '../application/registry-source.ts';
import type { PlanCatalog, TareCatalog } from '../domain/catalog.ts';
import type {
  ClosedContainerSnapshot, CommandReceipt, ContainerContents, ContainerView, DepartureSummary, DocumentRenderInput,
  DocumentSummary, ManualPermissionGrounds, Membership, PrintAttempt, Shipment, TransferSnapshot,
} from '../contracts/types.ts';

export interface StoredDeparture extends DepartureSummary {
  office: string;
  date: string;
  catalogVersion: string;
  sequence: number;
  run?: number;
  reconciliation?: { revision: number; documentVersionIds: string[]; reconciledAt: string; countedPlaces?: number };
}

export interface StoredCatalog {
  version: string;
  plan: PlanCatalog;
  tare: TareCatalog;
  demo: DemoCatalog;
}

export interface StoredManual {
  spi: string;
  shipment: Shipment;
  permissionGrounds: ManualPermissionGrounds;
}

export interface StoredMembership extends Membership {
  departureId: string;
  sourceShipment: Shipment;
  corrections: Partial<Pick<Shipment, 'destination' | 'weightG'>>;
}

export interface StoredDocument {
  id: string;
  departureId: string;
  summary: DocumentSummary;
  input: DocumentRenderInput;
}

export interface StoredPrintAttempt extends PrintAttempt {
  departureId: string;
}

interface Tables {
  departures: StoredDeparture;
  catalogs: StoredCatalog;
  containers: ContainerView;
  memberships: StoredMembership;
  manual: StoredManual;
  receipts: CommandReceipt;
  active: { scope: string; departureId: string };
  closures: ClosedContainerSnapshot & { items?: ContainerContents['items'] };
  documents: StoredDocument;
  pdfs: { documentId: string; bytes: Uint8Array };
  attempts: StoredPrintAttempt;
  transfers: { departureId: string; snapshot: TransferSnapshot; closureIds: string[] };
}

type Table = keyof Tables;
const departureIndices = ['containers', 'documents', 'attempts'] as const;
type DepartureTable = (typeof departureIndices)[number];
export type PostalRead = {
  get<K extends Table>(table: K, key: string): Promise<Tables[K] | undefined>;
  all<K extends Table>(table: K): Promise<Tables[K][]>;
  forDeparture<K extends DepartureTable>(table: K, departureId: string): Promise<Tables[K][]>;
  containers(departureId: string): Promise<ContainerView[]>;
  contents(containerSpi: string): Promise<StoredMembership[]>;
};

export type PostalWrite = PostalRead & {
  has(table: Table, key: string): Promise<boolean>;
  put<K extends Table>(table: K, value: Tables[K]): Promise<void>;
  add<K extends Table>(table: K, value: Tables[K]): Promise<void>;
  remove(table: Table, key: string): Promise<void>;
};

const tableNames: Table[] = ['departures', 'containers', 'memberships', 'manual', 'receipts',
  'active', 'closures', 'documents', 'pdfs', 'attempts', 'transfers', 'catalogs'];

function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Ошибка запроса IndexedDB'));
  });
}

export interface OpenDatabaseOptions {
  onBlocked?: () => void;
  onVersionChange?: () => void;
}

export async function openPostalDatabase(name = 'outgoing-post-office', options?: OpenDatabaseOptions) {
  const request = indexedDB.open(name, 3);
  request.onblocked = () => options?.onBlocked?.();
  request.onupgradeneeded = event => {
    const db = request.result;
    if (event.oldVersion < 1) {
      db.createObjectStore('departures', { keyPath: 'id' });
      db.createObjectStore('containers', { keyPath: 'spi' }).createIndex('departureId', 'departureId');
      db.createObjectStore('memberships', { keyPath: 'spi' }).createIndex('containerSpi', 'containerSpi');
      db.createObjectStore('manual', { keyPath: 'spi' });
      db.createObjectStore('receipts', { keyPath: 'commandId' });
    }
    if (event.oldVersion < 2) {
      db.createObjectStore('active', { keyPath: 'scope' });
      db.createObjectStore('closures', { keyPath: 'snapshotId' });
      db.createObjectStore('documents', { keyPath: 'id' }).createIndex('departureId', 'departureId');
      db.createObjectStore('pdfs', { keyPath: 'documentId' });
      db.createObjectStore('attempts', { keyPath: 'id' }).createIndex('departureId', 'departureId');
      db.createObjectStore('transfers', { keyPath: 'departureId' });
    }
    if (event.oldVersion < 3) db.createObjectStore('catalogs', { keyPath: 'version' });
  };
  const db = await result(request);
  let closed = false;
  db.onversionchange = () => {
    if (closed) return;
    closed = true;
    db.close();
    options?.onVersionChange?.();
  };

  async function transact<T>(mode: 'readonly' | 'readwrite', operation: (access: PostalWrite) => Promise<T>): Promise<T> {
    const transaction = db.transaction(tableNames, mode);
    const finished = new Promise<DOMException | null>(resolve => {
      transaction.oncomplete = () => resolve(null);
      transaction.onabort = () => resolve(transaction.error ?? new DOMException('Транзакция IndexedDB отменена', 'AbortError'));
    });
    const access: PostalWrite = {
      async has(table, key) {
        return (await result(transaction.objectStore(table).getKey(key))) !== undefined;
      },
      get<K extends Table>(table: K, key: string) {
        return result(transaction.objectStore(table).get(key)) as Promise<Tables[K] | undefined>;
      },
      all<K extends Table>(table: K) {
        return result(transaction.objectStore(table).getAll()) as Promise<Tables[K][]>;
      },
      forDeparture<K extends DepartureTable>(table: K, departureId: string) {
        return result(transaction.objectStore(table).index('departureId').getAll(departureId)) as Promise<Tables[K][]>;
      },
      containers(departureId) {
        return result(transaction.objectStore('containers').index('departureId').getAll(departureId)) as Promise<ContainerView[]>;
      },
      contents(containerSpi) {
        return result(transaction.objectStore('memberships').index('containerSpi').getAll(containerSpi)) as Promise<StoredMembership[]>;
      },
      async put(table, value) {
        await result(transaction.objectStore(table).put(value));
      },
      async add(table, value) {
        await result(transaction.objectStore(table).add(value));
      },
      async remove(table, key) {
        await result(transaction.objectStore(table).delete(key));
      },
    };
    try {
      const value = await operation(access);
      const failure = await finished;
      if (failure) throw failure;
      return value;
    } catch (error) {
      try {
        transaction.abort();
      } catch {
        // IndexedDB may already have aborted on a request error.
      }
      await finished;
      throw error;
    }
  }

  return {
    read<T>(operation: (access: PostalRead) => Promise<T>) {
      return transact('readonly', operation);
    },
    write<T>(operation: (access: PostalWrite) => Promise<T>) {
      return transact('readwrite', operation);
    },
    close: () => {
      closed = true;
      db.close();
    },
  };
}

export type PostalDatabase = Awaited<ReturnType<typeof openPostalDatabase>>;
