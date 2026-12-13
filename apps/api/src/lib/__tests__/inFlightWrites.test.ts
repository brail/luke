import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';


import { countRawWrites, trackWrite, writesSettled } from '../inFlightWrites';

afterEach(() => {
  vi.useRealTimers();
});

describe('writes in flight (#311)', () => {
  it('settles at once with none running, and once the last one ends', async () => {
    expect(await writesSettled(1_000)).toBe(true);

    let release!: () => void;
    const write = trackWrite(() => new Promise<void>(resolve => { release = resolve; }));
    const settled = writesSettled(1_000);
    release();
    await write;
    expect(await settled).toBe(true);
  });

  it('answers false after its bound while a write still runs, and the write still counts until it ends', async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const write = trackWrite(() => new Promise<void>(resolve => { release = resolve; }));

    const settled = writesSettled(60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await settled).toBe(false);

    release();
    await write;
    expect(await writesSettled(60_000)).toBe(true);
  });

  it('ends a count whose write throws', async () => {
    await expect(trackWrite(() => Promise.reject(new Error('failed')))).rejects.toThrow('failed');
    expect(await writesSettled(1_000)).toBe(true);
  });

  it('counts a raw non-GET route registered after the hook, and neither GET nor the backup import', async () => {
    const app = Fastify();
    countRawWrites(app);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const hold = async () => { await held; return 'ok'; };
    app.post('/upload/held', hold);
    app.post('/upload/backup-import', hold);
    app.get('/read', hold);
    await app.ready();

    const uncounted = [app.inject({ method: 'GET', url: '/read' }), app.inject({ method: 'POST', url: '/upload/backup-import' })];
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(await writesSettled(10)).toBe(true);

    const upload = app.inject({ method: 'POST', url: '/upload/held' });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(await writesSettled(10)).toBe(false);

    release();
    await Promise.all([upload, ...uncounted]);
    expect(await writesSettled(10)).toBe(true);
    await app.close();
  });
});
