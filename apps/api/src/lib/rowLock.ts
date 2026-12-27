import { Prisma } from '@luke/db';

/** The tables `lockRow` may lock, all with an `id` primary key. */
type LockableTable =
  | 'brands'
  | 'calendar_events'
  | 'collection_layout_rows'
  | 'collection_layouts'
  | 'company_functions'
  | 'company_profile'
  | 'company_teams'
  | 'merchandising_plan_rows'
  | 'merchandising_specsheets'
  | 'milestone_template_items'
  | 'seasons';

/**
 * Holds one row until the transaction commits, so what the transaction reads from it stays true.
 * Raw SQL exception (CLAUDE.md): a row lock, which the ORM cannot express, inside an interactive
 * transaction.
 *
 * `NO KEY UPDATE`, the default, conflicts with every write to the row without blocking a child's
 * foreign key check. `UPDATE` blocks that check too: for a row about to be deleted, or whose new
 * children must wait.
 *
 * A lock that also reads a column, shares the row, or takes several rows is written where it is used.
 *
 * @returns Whether the row exists; a missing one locks nothing.
 */
export async function lockRow(
  tx: Prisma.TransactionClient,
  table: LockableTable,
  id: string,
  mode: 'NO KEY UPDATE' | 'UPDATE' = 'NO KEY UPDATE'
): Promise<boolean> {
  const strength = mode === 'UPDATE' ? Prisma.sql`FOR UPDATE` : Prisma.sql`FOR NO KEY UPDATE`;
  // nosemgrep: luke-prisma-raw-fragment -- the table is one of the literals its type allows
  const rows = await tx.$queryRaw<unknown[]>(Prisma.sql`SELECT 1 FROM ${Prisma.raw(`"${table}"`)} WHERE id = ${id} ${strength}`);
  return rows.length > 0;
}
