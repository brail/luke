import type { Prisma, PrismaClient } from '@luke/db';

type GuardedTx = Prisma.TransactionClient & { readonly guarded: true };
declare const prisma: PrismaClient;
declare const ctx: { prisma: PrismaClient };
declare const guard: { entityType: 'SEASON_CALENDAR'; entityIds: string[]; userId: string };
declare function guardedTransaction<T>(p: PrismaClient, g: typeof guard, w: (tx: GuardedTx) => Promise<T>, o?: object): Promise<T>;
declare function exemptTransaction<T>(p: PrismaClient, r: string, w: (tx: GuardedTx) => Promise<T>, o?: object): Promise<T>;
declare function guardedOrExempt<T>(p: PrismaClient, g: typeof guard | null, r: string, w: (tx: GuardedTx) => Promise<T>, o?: object): Promise<T>;
declare function inLayoutTransaction<T>(p: PrismaClient, l: string, e: object, w: (tx: GuardedTx) => Promise<T>): Promise<T>;

export async function refused(id: string) {
  // ruleid: luke-planning-write-guarded
  await ctx.prisma.calendarEvent.update({ where: { id }, data: { title: 'x' } });
  await prisma.$transaction(async tx => {
    // ruleid: luke-planning-write-guarded
    await tx.planningGroup.delete({ where: { id } });
  });
  await guardedTransaction(prisma, guard, async tx => {
    void tx;
    // ruleid: luke-planning-write-guarded
    await ctx.prisma.collectionLayoutRow.delete({ where: { id } });
  });
  await prisma.$transaction([
    // ruleid: luke-planning-write-guarded
    prisma.collectionGroup.delete({ where: { id } }),
  ]);
}

export async function widened(tx: Prisma.TransactionClient, id: string) {
  // ruleid: luke-planning-write-guarded
  await tx.seasonCalendar.delete({ where: { id } });
}

export async function rootInsideGuardedHelper(tx: GuardedTx, id: string) {
  void tx;
  // ruleid: luke-planning-write-guarded
  await prisma.calendarEventVisibility.deleteMany({ where: { eventId: id } });
}

export async function nested(calendarId: string, brandId: string, seasonId: string) {
  // ruleid: luke-planning-write-guarded
  await prisma.seasonCalendar.update({ where: { id: calendarId }, data: { planningGroups: { create: { name: 'G' } } } });
  // ruleid: luke-planning-write-guarded
  await prisma.brand.update({ where: { id: brandId }, data: { calendars: { create: { seasonId, events: { create: [] } } } } });
  // ruleid: luke-planning-write-guarded
  await prisma.collectionLayout.create({ data: { brandId, seasonId, groups: { create: [{ name: 'G', order: 0 }] } } });
  // ruleid: luke-planning-write-guarded
  await prisma.planningGroup.update({ where: { id: calendarId }, data: { rows: { connect: [{ id: brandId }] } } });
}

export async function allowed(id: string, calendarId: string) {
  await guardedTransaction(prisma, guard, async tx => {
    // ok: luke-planning-write-guarded
    await tx.calendarEvent.update({ where: { id }, data: { title: 'x' } });
  });
  // ok: luke-planning-write-guarded
  await guardedTransaction(prisma, guard, tx => tx.planningGroup.create({ data: { calendarId, name: 'G' } }));
  await exemptTransaction(prisma, 'catalog-purge', async tx => {
    // ok: luke-planning-write-guarded
    await tx.seasonCalendar.deleteMany({ where: { id: calendarId } });
  });
  await guardedOrExempt(prisma, null, 'create-if-absent', async tx => {
    // ok: luke-planning-write-guarded
    await tx.seasonCalendar.create({ data: { brandId: id, seasonId: calendarId } });
  });
  await inLayoutTransaction(prisma, id, { userId: 'u' }, async tx => {
    // ok: luke-planning-write-guarded
    await tx.collectionGroup.create({ data: { collectionLayoutId: id, name: 'G', order: 0 } });
  });
}

export async function guardedHelper(tx: GuardedTx, id: string) {
  // ok: luke-planning-write-guarded
  await tx.collectionLayoutRow.delete({ where: { id } });
}

export const guardedArrow = async (tx: GuardedTx, id: string) => {
  // ok: luke-planning-write-guarded
  await tx.planningGroup.delete({ where: { id } });
};

export async function notPlanning(id: string) {
  // ok: luke-planning-write-guarded
  await prisma.calendarEventPersonalNote.deleteMany({ where: { eventId: id } });
}
