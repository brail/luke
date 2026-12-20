import { z } from 'zod';

/**
 * The cursor of a keyset-paged list (#108): opaque to the client, which sends back the `nextCursor`
 * the last page returned; the API decodes and checks it. The cap leaves room for the longest sort
 * value (a 255-character vendor name, JSON-escaped, then base64url).
 */
export const ListCursorSchema = z.string().min(1).max(4096);

/** A list's page size: a whole number from 1 to `max` (Prisma's `take` refuses a fraction), `fallback` when absent. */
export const listLimit = (max: number, fallback: number) => z.number().int().min(1).max(max).default(fallback);
