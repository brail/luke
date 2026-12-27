/** `lockRow`: whether the row exists, and what each mode makes wait. */

import { randomUUID } from 'crypto';

import { beforeEach, describe, expect, it } from 'vitest';

import type { PrismaClient } from '@luke/db';

import { lockRow } from '../src/lib/rowLock';

import { setupTestDb } from './helpers';

let prisma: PrismaClient;
let brandId: string;
let seasonId: string;

beforeEach(async () => {
  prisma = await setupTestDb();
  brandId = (await prisma.brand.create({ data: { code: 'LOCK', name: 'Lock' } })).id;
  seasonId = (await prisma.season.create({ data: { code: 'L26', name: 'Lock 26', year: 2026 } })).id;
});

it('says whether the row exists', async () => {
  await prisma.$transaction(async tx => {
    expect(await lockRow(tx, 'brands', brandId)).toBe(true);
    expect(await lockRow(tx, 'brands', randomUUID())).toBe(false);
  });
});

describe('while the row is locked', () => {
  /** Whether `write`, in a transaction that gives up after 200 ms of waiting, went through. */
  const passes = (write: (tx: Parameters<Parameters<PrismaClient['$transaction']>[0]>[0]) => Promise<unknown>) =>
    prisma.$transaction(async tx => {
      await tx.$executeRaw`SET LOCAL lock_timeout = '200ms'`;
      await write(tx);
    }).then(() => true, () => false);

  it.each([
    { mode: 'NO KEY UPDATE', childInsert: true },
    { mode: 'UPDATE', childInsert: false },
  ] as const)('$mode makes a write wait; a new child goes through: $childInsert', async ({ mode, childInsert }) => {
    await prisma.$transaction(async tx => {
      await lockRow(tx, 'brands', brandId, mode);

      expect(await passes(other => other.brand.update({ where: { id: brandId }, data: { name: 'Changed' } }))).toBe(false);
      expect(await passes(other => other.merchandisingPlan.create({ data: { brandId, seasonId } }))).toBe(childInsert);
    });
  });
});
