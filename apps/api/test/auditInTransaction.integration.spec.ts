/**
 * An audit row written inside a transaction fails the change with it (#304, owner #114 a).
 *
 * A failed INSERT aborts the PostgreSQL transaction: swallowing the error let the callback return,
 * Prisma sent COMMIT, and PostgreSQL answered it with a rollback and no error — the change was lost
 * while the caller answered success. The insert is made to fail for real, by a test-only trigger on
 * `audit_logs` that refuses the rows of the targets listed in `test_audit_fail` (each worker has its
 * own database), so the transaction aborts exactly as it would in production.
 */

import { randomUUID } from 'crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { PrismaClient } from '@luke/db';

import { logAudit, logAuditMany } from '../src/lib/auditLog';

import { createCalendarFixture, createCallerWithSession, createTestUser, setupTestDb } from './helpers';

let prisma: PrismaClient;

beforeAll(async () => {
  prisma = await setupTestDb();
  await prisma.$executeRawUnsafe('CREATE TABLE IF NOT EXISTS test_audit_fail (target text PRIMARY KEY)');
  await prisma.$executeRawUnsafe(`
    CREATE OR REPLACE FUNCTION test_audit_fail_refuse() RETURNS trigger AS $$
    BEGIN
      IF EXISTS (SELECT 1 FROM test_audit_fail WHERE target = NEW."targetId") THEN
        RAISE EXCEPTION 'audit insert refused by the test';
      END IF;
      RETURN NEW;
    END $$ LANGUAGE plpgsql`);
  await prisma.$executeRawUnsafe(`
    CREATE OR REPLACE TRIGGER test_audit_fail BEFORE INSERT ON audit_logs
    FOR EACH ROW EXECUTE FUNCTION test_audit_fail_refuse()`);
});

afterAll(async () => {
  await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS test_audit_fail ON audit_logs');
  await prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS test_audit_fail_refuse()');
  await prisma.$executeRawUnsafe('DROP TABLE IF EXISTS test_audit_fail');
});

/** The trigger's error: a test that rejects must reject for this reason. */
const REFUSED = /audit insert refused by the test/;

/** A target whose audit rows the trigger refuses. */
async function failingTarget(): Promise<string> {
  const target = randomUUID();
  await prisma.$executeRaw`INSERT INTO test_audit_fail (target) VALUES (${target})`;
  return target;
}

/** A write inside the same transaction as the audit row, to see whether it committed. */
const brandWrite = (tx: Parameters<Parameters<PrismaClient['$transaction']>[0]>[0], code: string) =>
  tx.brand.create({ data: { code, name: `Audit ${code}` } });

describe('an audit row that cannot be written inside a transaction', () => {
  it('logAudit: the transaction fails and its change is not committed', async () => {
    const targetId = await failingTarget();
    const code = `AT${randomUUID().slice(0, 6)}`;

    await expect(prisma.$transaction(async tx => {
      await brandWrite(tx, code);
      await logAudit({ prisma }, { action: 'BRAND_CREATE', targetType: 'Brand', targetId }, { tx });
    })).rejects.toThrow(REFUSED);

    expect(await prisma.brand.findUnique({ where: { code } })).toBeNull();
  });

  it('logAuditMany: the same', async () => {
    const targetId = await failingTarget();
    const code = `AM${randomUUID().slice(0, 6)}`;

    await expect(prisma.$transaction(async tx => {
      await brandWrite(tx, code);
      await logAuditMany({ prisma }, [{ action: 'BRAND_CREATE', targetType: 'Brand', targetId }], { tx });
    })).rejects.toThrow(REFUSED);

    expect(await prisma.brand.findUnique({ where: { code } })).toBeNull();
  });

  it('outside a transaction a non-critical failure is still only logged (until #301)', async () => {
    const targetId = await failingTarget();

    await expect(logAudit({ prisma }, { action: 'BRAND_CREATE', targetType: 'Brand', targetId })).resolves.toBeUndefined();
  });

  it('a procedure whose audit row fails answers an error and keeps the event as it was', async () => {
    const admin = (await createTestUser('admin')).session;
    const calendar = await createCalendarFixture(prisma, { prefix: 'AIT' });
    const event = await prisma.calendarEvent.create({
      data: {
        calendarId: calendar.calendarId, planningGroupId: calendar.planningGroupId, title: 'Cancelled',
        startAt: new Date('2032-03-01'), allDay: true, cancelledAt: new Date(), cancelReason: 'test',
      },
    });
    await prisma.$executeRaw`INSERT INTO test_audit_fail (target) VALUES (${event.id})`;

    // The audit insert is the cause, not an earlier refusal (lock, access, functions).
    await expect(createCallerWithSession(admin).seasonCalendar.uncancelMilestone({ id: event.id }))
      .rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR', cause: { message: expect.stringMatching(REFUSED) } });

    expect((await prisma.calendarEvent.findUniqueOrThrow({ where: { id: event.id } })).cancelledAt).not.toBeNull();
  });
});
