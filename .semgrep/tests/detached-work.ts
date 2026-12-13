declare function f(): Promise<void>;
declare function g(n: number): Promise<number>;
declare function log(err: unknown): void;
declare function afterCommit(effects: (() => unknown)[]): Promise<void>;
declare function runInBackground(kind: string, task: () => Promise<unknown>): void;
declare const prisma: { row: { update(args: object): Promise<void> } };
declare const upload: { done(): Promise<void> };
declare const hashed: Promise<void>;

async function detached() {
  // ruleid: luke-detached-work
  void f();
  // ruleid: luke-detached-work
  f().catch(err => log(err));
  // ruleid: luke-detached-work
  await afterCommit([() => void f()]);
  // ruleid: luke-detached-work
  setTimeout(() => void f(), 0);
  // ruleid: luke-detached-work
  await Promise.all([void f()]);
  // ruleid: luke-detached-work
  runInBackground('kind', async () => { void f(); });
}

async function consumed() {
  // ok: luke-detached-work
  await f().catch(() => null);
  // ok: luke-detached-work
  await prisma.row.update({}).catch(() => {});
  // ok: luke-detached-work
  const x = f().catch(() => null);
  // ok: luke-detached-work
  const y = await g(1).catch(() => 0);
  // ok: luke-detached-work
  runInBackground('kind', () => f().catch(log));
  // ok: luke-detached-work
  const [p, q] = await Promise.all([
    g(1).catch(() => 1),
    g(2),
  ]);
  // ok: luke-detached-work
  await Promise.all([hashed, upload.done().catch((err: Error) => { throw err; })]);
  // ok: luke-detached-work
  await Promise.allSettled([g(3).catch(() => 3)]);
  // ok: luke-detached-work
  await Promise.race([g(4).catch(() => 4), g(5)]);
  // ok: luke-detached-work
  const all = Promise.all([g(6).catch(() => 6)]);
  return [x, y, p, q, await all];
}

function returned() {
  // ok: luke-detached-work
  return f().catch(() => null);
}
