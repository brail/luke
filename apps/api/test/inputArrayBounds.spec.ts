/**
 * Every array a procedure's `.input(...)` accepts has an upper bound (#363; OWASP API4:2023,
 * Unrestricted Resource Consumption). Walks the schemas the router really holds, so an array nested in a
 * schema imported from `@luke/core` counts too. An array inside a JSON-encoded config value is not
 * visible here (`config.test.ts` in core).
 *
 * Not `z.toJSONSchema`, which walks too: it also visits the unbounded schema `.max()` was called on.
 */

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { appRouter } from '../src/routers';

/** Kinds that hold no other schema. */
const LEAVES = new Set(['string', 'number', 'boolean', 'bigint', 'date', 'enum', 'literal', 'null', 'undefined', 'void', 'any', 'unknown', 'never', 'transform', 'custom']);

/** The paths of the arrays without a maximum in a schema, wrappers (optional, default, pipe, lazy) included. */
function unboundedArrays(schema: z.core.$ZodType, path: string, seen = new Set<z.core.$ZodType>()): string[] {
  if (seen.has(schema)) return [];
  seen.add(schema);
  // Zod's own definition union: the cast from the base type narrows on `type` below.
  const def = (schema as z.core.$ZodTypes)._zod.def;
  const walk = (inner: z.core.$ZodType, at = path) => unboundedArrays(inner, at, seen);
  switch (def.type) {
    case 'array': {
      const bounded = def.checks?.some(check => ['max_length', 'length_equals'].includes(check._zod.def.check));
      return [...(bounded ? [] : [path]), ...walk(def.element, `${path}[]`)];
    }
    case 'object':
      return Object.entries(def.shape).flatMap(([key, value]) => walk(value, `${path}.${key}`));
    case 'union':
      return def.options.flatMap(option => walk(option));
    case 'intersection':
      return [...walk(def.left), ...walk(def.right)];
    case 'record':
      return walk(def.valueType, `${path}{}`);
    case 'pipe':
      return [...walk(def.in), ...walk(def.out)];
    case 'lazy':
      return walk(def.getter());
    case 'optional':
    case 'nullable':
    case 'default':
    case 'prefault':
      return walk(def.innerType);
    default:
      // A kind this walk does not know could hide an array: name it instead of passing.
      if (!LEAVES.has(def.type)) throw new Error(`${path}: teach this walk the '${def.type}' schema`);
      return [];
  }
}

describe('procedure inputs', () => {
  it('bound every array they accept', () => {
    // tRPC types a procedure's parsers as `unknown`; every input in this API is a Zod schema.
    const procedures = Object.entries(appRouter._def.procedures as unknown as Record<string, { _def: { inputs: z.core.$ZodType[] } }>);
    expect(procedures.length).toBeGreaterThan(200);

    expect(procedures.flatMap(([name, procedure]) => procedure._def.inputs.flatMap(input => unboundedArrays(input, name)))).toEqual([]);
  });

  it('are walked through every wrapper, and an unknown one fails', () => {
    const list = () => z.array(z.string());
    const input = z.object({
      optional: list().optional(), piped: list().transform(v => v.length), preprocessed: z.preprocess(v => v, list()),
      lazy: z.lazy(list), record: z.record(z.string(), list()), union: z.union([z.string(), list()]), bounded: list().max(3),
    });

    expect(unboundedArrays(input, 'i')).toEqual(['i.optional', 'i.piped', 'i.preprocessed', 'i.lazy', 'i.record{}', 'i.union']);
    expect(() => unboundedArrays(z.tuple([list()]), 'i')).toThrow("teach this walk the 'tuple' schema");
  });
});
