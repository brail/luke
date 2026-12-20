/**
 * Keyset paging for cursor lists (#108). The cursor carries the last row's sort values, not a
 * reference to the row: the next page starts strictly after those values, so a cursor row deleted
 * between two pages, or rows tying on the sort value across the boundary, change nothing. Prisma's
 * own `cursor` needs the row to exist and, without `skip: 1`, repeated it.
 *
 * Limit: a row whose sort value changes during a walk (a brand edited under `updatedAt desc`) can
 * move across the boundary and be seen twice or missed until the list is reloaded.
 */

import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { CalendarInstantSchema } from '@luke/core';

/**
 * A list's sort, most significant field first, ending with a unique one (`id` as the tie-breaker,
 * or a field unique by itself). Every field must be non-null: a keyset comparison has no place for null.
 */
export type KeysetOrder = ReadonlyArray<{ field: string; direction: 'asc' | 'desc'; kind: 'date' | 'string' | 'id' }>;

/** A page of a keyset list, the shape every cursor list returns. */
export interface KeysetPage<T> {
  items: T[];
  nextCursor: string | null;
  hasMore: boolean;
}

const VALUE_SCHEMAS = {
  date: CalendarInstantSchema.transform(value => new Date(value)),
  string: z.string(),
  id: z.uuid(),
} as const;

/** The cursor past `row`: its sort values, in order, as base64url JSON (dates as ISO instants). */
export function encodeCursor(order: KeysetOrder, row: Record<string, unknown>): string {
  const values = order.map(({ field }) => {
    const value = row[field];
    return value instanceof Date ? value.toISOString() : value;
  });
  return Buffer.from(JSON.stringify(values)).toString('base64url');
}

function decodeCursor(order: KeysetOrder, cursor: string): unknown[] {
  try {
    const raw: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (Array.isArray(raw) && raw.length === order.length) {
      return order.map(({ kind }, i) => VALUE_SCHEMAS[kind].parse(raw[i]));
    }
  } catch {
    // Not base64url JSON, or a value of the wrong kind: refused below, as any other malformed cursor.
  }
  throw new TRPCError({ code: 'BAD_REQUEST', message: 'Cursore di paginazione non valido' });
}

/**
 * The rows strictly after the cursor: equal on every field before one, past it on that one, for
 * each field in turn — `(a > x) OR (a = x AND id > y)` for an ascending `(a, id)`. The leading bound
 * `a >= x`, implied by the OR, is stated too: the database does not derive it, and without it an
 * index on `a` is read from the first row instead of from the cursor.
 */
function afterCursor(order: KeysetOrder, values: unknown[]): Array<Record<string, unknown>> {
  const past = (direction: 'asc' | 'desc', strict: boolean) =>
    direction === 'asc' ? (strict ? 'gt' : 'gte') : strict ? 'lt' : 'lte';
  return [
    { [order[0].field]: { [past(order[0].direction, false)]: values[0] } },
    {
      OR: order.map(({ field, direction }, i) => ({
        ...Object.fromEntries(order.slice(0, i).map((o, j) => [o.field, values[j]])),
        [field]: { [past(direction, true)]: values[i] },
      })),
    },
  ];
}

/**
 * One page of a keyset list: the rows of `where` past the cursor, in `order`. `read` runs the query
 * with the arguments it receives, spread as they are (`findMany({ ...query, select })`). A malformed
 * cursor is refused as BAD_REQUEST.
 */
export async function keysetPage<T extends Record<string, unknown>, Where extends object>(
  order: KeysetOrder,
  input: { cursor?: string; limit: number },
  where: Where,
  read: (query: { where: Where; orderBy: Array<Record<string, 'asc' | 'desc'>>; take: number }) => Promise<T[]>,
): Promise<KeysetPage<T>> {
  // Cast: every Prisma `WhereInput` takes `AND` of its own kind, and the cursor's conditions name
  // fields of the model `order` sorts. AND keeps `where` whole: spread, its own `OR` would be replaced.
  const paged = input.cursor
    ? ({ AND: [where, ...afterCursor(order, decodeCursor(order, input.cursor))] } as unknown as Where)
    : where;
  const orderBy = order.map(({ field, direction }) => ({ [field]: direction }));
  const rows = await read({ where: paged, orderBy, take: input.limit + 1 });
  const hasMore = rows.length > input.limit;
  const items = hasMore ? rows.slice(0, input.limit) : rows;
  return { items, nextCursor: hasMore ? encodeCursor(order, items[items.length - 1]) : null, hasMore };
}
