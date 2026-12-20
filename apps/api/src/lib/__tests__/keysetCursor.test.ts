import { describe, expect, it } from 'vitest';

import { encodeCursor, keysetPage, type KeysetOrder } from '../keysetCursor';

const BY_CREATED: KeysetOrder = [
  { field: 'createdAt', direction: 'desc', kind: 'date' },
  { field: 'id', direction: 'desc', kind: 'id' },
];
const BY_NAME: KeysetOrder = [
  { field: 'name', direction: 'asc', kind: 'string' },
  { field: 'id', direction: 'asc', kind: 'id' },
];

const ID_A = '11111111-1111-4111-8111-111111111111';
const ID_B = '22222222-2222-4222-8222-222222222222';

type Args = { where: object; orderBy: unknown[]; take: number };

/** A fetch that records what it was asked and hands back `rows`. */
function recording<T>(rows: T[]) {
  const calls: Args[] = [];
  return { calls, fetch: async (args: Args) => (calls.push(args), rows) };
}

const base64url = (s: string) => Buffer.from(s).toString('base64url');

describe('keysetPage', () => {
  it('asks for one row past the page and orders by every field', async () => {
    const { calls, fetch } = recording([{ id: ID_A, name: 'a' }]);
    const page = await keysetPage(BY_NAME, { limit: 2 }, { isActive: true }, fetch);

    expect(calls).toEqual([{ where: { isActive: true }, orderBy: [{ name: 'asc' }, { id: 'asc' }], take: 3 }]);
    expect(page).toEqual({ items: [{ id: ID_A, name: 'a' }], nextCursor: null, hasMore: false });
  });

  it('cuts the extra row and hands back a cursor past the last one kept', async () => {
    const rows = [
      { id: ID_A, name: 'a' },
      { id: ID_B, name: 'b' },
    ];
    const page = await keysetPage(BY_NAME, { limit: 1 }, {}, recording(rows).fetch);

    expect(page.items).toEqual([rows[0]]);
    expect(page.hasMore).toBe(true);
    expect(page.nextCursor).toBe(encodeCursor(BY_NAME, rows[0]));
  });

  it('continues strictly after the cursor within the list filter, ties broken by id (descending)', async () => {
    const at = new Date('2026-06-01T08:00:00.000Z');
    const { calls, fetch } = recording([]);
    const cursor = encodeCursor(BY_CREATED, { id: ID_A, createdAt: at });
    await keysetPage(BY_CREATED, { limit: 2, cursor }, { OR: [{ isRead: false }] }, fetch);

    expect(calls[0].where).toEqual({
      AND: [
        { OR: [{ isRead: false }] },
        { createdAt: { lte: at } },
        { OR: [{ createdAt: { lt: at } }, { createdAt: at, id: { lt: ID_A } }] },
      ],
    });
  });

  it('continues strictly after the cursor (ascending)', async () => {
    const { calls, fetch } = recording([]);
    await keysetPage(BY_NAME, { limit: 2, cursor: encodeCursor(BY_NAME, { id: ID_A, name: 'Rossi "R"' }) }, {}, fetch);

    expect(calls[0].where).toEqual({
      AND: [
        {},
        { name: { gte: 'Rossi "R"' } },
        { OR: [{ name: { gt: 'Rossi "R"' } }, { name: 'Rossi "R"', id: { gt: ID_A } }] },
      ],
    });
  });

  it.each([
    ['not base64url JSON', BY_NAME, '%%%'],
    ['JSON that is not an array', BY_NAME, base64url('{"a":1}')],
    ['the wrong number of values', BY_NAME, base64url(JSON.stringify(['x']))],
    ['a value of the wrong type', BY_NAME, base64url(JSON.stringify([1, ID_A]))],
    ['an id that is not a uuid', BY_NAME, base64url(JSON.stringify(['x', 'nope']))],
    ['a date that is not an instant', BY_CREATED, base64url(JSON.stringify(['yesterday', ID_A]))],
  ])('refuses a cursor with %s as BAD_REQUEST', async (_name, order, cursor) => {
    await expect(keysetPage(order, { limit: 2, cursor }, {}, recording([]).fetch)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
  });
});
