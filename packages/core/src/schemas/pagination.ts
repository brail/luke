import { z } from 'zod';

/**
 * The cursor of a keyset-paged list (#108): opaque to the client, which sends back the `nextCursor`
 * the last page returned; the API decodes and checks it. The cap leaves room for the longest sort
 * value (a 255-character vendor name, JSON-escaped, then base64url).
 */
export const ListCursorSchema = z.string().min(1).max(4096);

/** A list's page size: a whole number from 1 to `max` (Prisma's `take` refuses a fraction), `fallback` when absent. */
export const listLimit = (max: number, fallback: number) => z.number().int().min(1).max(max).default(fallback);

/**
 * The most elements an input list takes (#363; OWASP API4:2023, Unrestricted Resource Consumption), by
 * what it lists: each at least ten times what production held in December 2026. A list over a closed
 * set takes the set's size instead.
 */
export const INPUT_LIST_MAX = {
  /**
   * Collection layout or merchandising plan rows: a reorder writes each in one transaction. Nothing caps
   * the rows a layout holds, so past this a group cannot be reordered nor a full selection copied or
   * exported: accepted, at ten times the largest layout.
   */
  rows: 1000,
  /** Brands, users, vendor closures, pricing parameter sets. */
  records: 1000,
  /** Specsheet components. */
  components: 500,
  /** Quotations of one row: one write each, in one transaction. */
  quotations: 100,
  /** Company functions, planning groups. */
  functions: 200,
  countries: 250,
  configItems: 1000,
  /** Codes of a NAV sync filter, one SQL parameter each: SQL Server takes 2,100 per request. */
  navCodes: 2000,
  /** Criticality bands of one scope. */
  alertBands: 50,
} as const;

/** An array with an upper bound. Every list a procedure accepts has one, from this or its own `.max()` (`inputArrayBounds.spec.ts`). */
export const boundedArray = <T extends z.core.SomeType>(item: T, max: number) => z.array(item).max(max, `Massimo ${max} elementi`);
