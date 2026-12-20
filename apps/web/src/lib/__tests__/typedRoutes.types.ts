/**
 * Type-only guard, compiled by `typecheck:test`, never run: with `typedRoutes`, `Route<T>` (what `<Link>`
 * infers from its `href`) admits only the app's routes once `next typegen` has written them. Without
 * them it is any string, this directive is unused and the typecheck fails — so the check cannot pass
 * on routes it never saw (#358).
 */
import type { Route } from 'next';

// @ts-expect-error — not a route of the app.
export const missingRoute: Route<'/does-not-exist'> = '/does-not-exist';
export const homeRoute: Route<'/'> = '/';
