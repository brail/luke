import { PrismaClient, Prisma } from '@prisma/client';

declare function sanitizeCompany(company: string): string;
declare const mssqlPool: { request: () => { query: <T>(q: string) => Promise<T> } };

async function badPrisma(prisma: PrismaClient, id: string) {
  // ruleid: luke-prisma-raw-unsafe
  await prisma.$queryRawUnsafe(`SELECT * FROM users WHERE id = '${id}'`);
}

async function badPrismaExecute(prisma: PrismaClient, id: string) {
  // ruleid: luke-prisma-raw-unsafe
  await prisma.$executeRawUnsafe(`DELETE FROM users WHERE id = '${id}'`);
}

async function badPrismaTyped(prisma: PrismaClient, id: string) {
  // ruleid: luke-prisma-raw-unsafe
  await prisma.$queryRawUnsafe<{ id: string }[]>(`SELECT * FROM users WHERE id = '${id}'`);
}

async function badPrismaExecuteTyped(prisma: PrismaClient, id: string) {
  // ruleid: luke-prisma-raw-unsafe
  await prisma.$executeRawUnsafe<number>(`DELETE FROM users WHERE id = '${id}'`);
}

async function goodPrisma(prisma: PrismaClient, id: string) {
  // ok: luke-prisma-raw-unsafe
  await prisma.$queryRaw(Prisma.sql`SELECT * FROM users WHERE id = ${id}`);
}

function badRawFragment(schema: string) {
  // ruleid: luke-prisma-raw-fragment
  return Prisma.raw(`"${schema}"`);
}

function goodSqlFragment(id: string) {
  // ok: luke-prisma-raw-fragment
  return Prisma.sql`SELECT * FROM users WHERE id = ${id}`;
}

async function badNavQuery(company: string) {
  const req = mssqlPool.request();
  // ruleid: luke-nav-query-interpolation
  await req.query(`SELECT * FROM [${company}$Vendor]`);
}

async function goodNavQueryInline(config: { company: string }) {
  const req = mssqlPool.request();
  const tableName = `[${sanitizeCompany(config.company)}$Vendor]`;
  // ok: luke-nav-query-interpolation
  await req.query(`SELECT * FROM ${tableName}`);
}

async function goodNavQueryLocal(company: string) {
  const req = mssqlPool.request();
  const co = sanitizeCompany(company);
  // ok: luke-nav-query-interpolation
  await req.query(`SELECT 1 FROM [${co}$Sales Line]`);
}

async function rowLocks(tx: any, id: string, table: string) {
  // ruleid: luke-row-lock-by-hand
  await tx.$executeRaw`SELECT 1 FROM brands WHERE id = ${id} FOR NO KEY UPDATE`;
  // ruleid: luke-row-lock-by-hand
  await tx.$queryRaw(Prisma.sql`SELECT id FROM "brands" WHERE id = ${id} FOR UPDATE`);
  // ok: luke-row-lock-by-hand
  await lockRow(tx, 'brands', id);
  // ok: luke-row-lock-by-hand
  await tx.$queryRaw(Prisma.sql`SELECT email FROM users WHERE id = ${id} FOR UPDATE`);
  // ok: luke-row-lock-by-hand
  await tx.$queryRaw(Prisma.sql`SELECT id FROM brands WHERE id = ${id} FOR SHARE`);
  // ok: luke-row-lock-by-hand
  await tx.$executeRaw`SELECT 1 FROM brands WHERE id = ANY(${[id]}::text[]) ORDER BY id FOR UPDATE`;
}
