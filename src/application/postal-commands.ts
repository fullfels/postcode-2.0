import type { CommandResult, DepartureSummary, PostalServiceError } from '../contracts/types.ts';
import type { PostalRead, PostalWrite, StoredDeparture } from '../infra/postal-db.ts';

export const ok = <T>(data: T): CommandResult<T> => ({ ok: true, data });
export const fail = (error: PostalServiceError): CommandResult<never> => ({ ok: false, error });
export const invalid = (...fields: string[]) => fail({ code: 'validation_error', fields });

function canonical(value: unknown): string | undefined {
  if (value !== null && typeof value === 'object' && 'toJSON' in value && typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    return canonical((value as { toJSON: () => unknown }).toJSON());
  }
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'NaN';
    if (value === Infinity) return 'Infinity';
    if (value === -Infinity) return '-Infinity';
    return JSON.stringify(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return '[' + value.map(item => canonical(item) ?? 'null').join(',') + ']';
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .flatMap(([key, item]) => {
        const encoded = canonical(item);
        return encoded === undefined ? [] : [JSON.stringify(key) + ':' + encoded];
      });
    return '{' + entries.join(',') + '}';
  }
  return undefined;
}

export function fingerprint(value: unknown) {
  return canonical(value) ?? '';
}

export function stale(entity: 'departure' | 'shipment' | 'preview' | 'container', expected: string | number, actual: string | number) {
  return fail({ code: 'stale_state', entity, expectedVersionOrRevision: expected, actualVersionOrRevision: actual });
}

export function catalogUnavailable(departure: StoredDeparture) {
  return fail({ code: 'catalog_unavailable', departureId: departure.id, catalogVersion: departure.catalogVersion });
}

export function transferred(departure: StoredDeparture) {
  return fail({
    code: 'departure_transferred', departureId: departure.id, transferredAt: departure.transferredAt ?? departure.date ?? '',
  });
}

export function summary({ catalogVersion: _version, sequence: _sequence, run: _run, reconciliation: _reconciliation,
  ...departure }: StoredDeparture): DepartureSummary {
  return departure;
}

export type Command<T> = (tx: PostalWrite) => Promise<CommandResult<T>>;
export type CommandRunner = <T>(name: string, input: { commandId: string }, operation: Command<T>) => Promise<CommandResult<T>>;

export async function readReceipt<T>(tx: PostalRead, commandId: string, key: string): Promise<CommandResult<T> | undefined> {
  const receipt = await tx.get('receipts', commandId);
  if (!receipt) return;
  return receipt.fingerprint === key ? ok(receipt.result as T) : fail({ code: 'command_id_conflict', commandId });
}
