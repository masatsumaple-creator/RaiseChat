import type { FastifyInstance } from 'fastify';
import type { AddressInfo } from 'node:net';
import { io as connectIo } from 'socket.io-client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from './app';
import { loadConfig } from './config';
import { createShutdown } from './shutdown';
import { SESSION_COOKIE_NAME } from './session-cookie';
import { createTestDatabase } from './test/db';

const ORIGIN = 'http://localhost:5173';
let testDb: Awaited<ReturnType<typeof createTestDatabase>>;
const apps: FastifyInstance[] = [];

beforeAll(async () => {
  testDb = await createTestDatabase();
});
afterAll(async () => {
  await testDb.close();
});
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(apps.splice(0).map((a) => a.close().catch(() => undefined)));
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 本物のサーバーを起動し、応答の遅いルートを足す */
async function start() {
  const app = buildApp({
    config: loadConfig({ ALLOWED_ORIGIN: ORIGIN }),
    db: testDb.db,
    logger: false,
  });
  apps.push(app);
  app.get('/slow', async () => {
    await sleep(400);
    return { done: true };
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  return { app, url };
}

function fakes() {
  const calls: string[] = [];
  const exit = vi.fn((code: number) => void calls.push(`exit:${code}`));
  const deletionWorker = { stop: vi.fn(() => void calls.push('worker.stop')) };
  const closeDb = vi.fn(async () => void calls.push('db.close'));
  return { calls, exit, deletionWorker, closeDb };
}

describe('終了の処理(設計書 §13 T44 (4))', () => {
  it('SIGTERM: 新しい接続を止め、処理中のリクエストを終え、WebSocket を閉じ、DB を閉じてから、終了コード 0 で終わる', async () => {
    const { app, url } = await start();
    // WebSocket を、1 つつなぐ(登録して、セッションの Cookie で)
    const reg = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      headers: { origin: ORIGIN },
      payload: { username: 'shutdown_user', password: 'correct-horse-battery' },
      remoteAddress: '10.88.0.1',
    });
    const token = reg.cookies.find((c) => c.name === SESSION_COOKIE_NAME)!.value;
    const socket = connectIo(url, {
      transports: ['websocket'],
      extraHeaders: { origin: ORIGIN, cookie: `${SESSION_COOKIE_NAME}=${token}` },
      reconnection: false,
      forceNew: true,
    });
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve());
      socket.once('connect_error', reject);
    });
    const disconnected = new Promise<string>((resolve) => socket.once('disconnect', resolve));

    // 処理中のリクエスト(終了の合図が来た時点で、まだ終わっていない)
    const inFlight = fetch(`${url}/slow`);
    await sleep(100);

    const f = fakes();
    const shutdown = createShutdown({
      app,
      closeIdleConnections: () => app.server.closeIdleConnections(),
      ...f,
    });
    const done = shutdown('SIGTERM');
    await sleep(50);

    // 新しい接続は、すぐに受け付けなくなる(処理中のものが、終わるのを待たずに)
    await expect(fetch(`${url}/health`, { signal: AbortSignal.timeout(2000) })).rejects.toThrow();

    // 処理中のリクエストは、最後まで処理される
    const res = await inFlight;
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ done: true });

    await done;
    // WebSocket は、閉じられた
    expect(await disconnected).toBeTruthy();
    expect(socket.connected).toBe(false);
    // 順序: 削除キューの停止 → サーバーを閉じる → DB を閉じる → 終了(0)
    expect(f.calls).toEqual(['worker.stop', 'db.close', 'exit:0']);
    expect(f.exit).toHaveBeenCalledTimes(1);
  });

  it('合図が重ねて届いても、終了の処理は 1 回だけ', async () => {
    const { app } = await start();
    const f = fakes();
    const shutdown = createShutdown({
      app,
      closeIdleConnections: () => app.server.closeIdleConnections(),
      ...f,
    });
    await Promise.all([shutdown('SIGTERM'), shutdown('SIGINT'), shutdown('SIGTERM')]);
    expect(f.deletionWorker.stop).toHaveBeenCalledTimes(1);
    expect(f.closeDb).toHaveBeenCalledTimes(1);
    expect(f.exit).toHaveBeenCalledTimes(1);
    expect(f.exit).toHaveBeenCalledWith(0);
  });

  it('途中で失敗したら、終了コード 1(失敗を、成功にしない)。失敗しても、終了する', async () => {
    const { app } = await start();
    const f = fakes();
    f.closeDb.mockRejectedValueOnce(new Error('接続を閉じられません'));
    await createShutdown({
      app,
      closeIdleConnections: () => app.server.closeIdleConnections(),
      ...f,
    })('SIGTERM');
    expect(f.exit).toHaveBeenCalledTimes(1);
    expect(f.exit).toHaveBeenCalledWith(1);
  });

  it('時間内に終わらなければ、強制的に終了する(終了コード 1)', async () => {
    const f = fakes();
    const logged: string[] = [];
    const hung = {
      close: () => new Promise<void>(() => undefined), // いつまでも、終わらない
      log: {
        info: () => undefined,
        error: (_o: unknown, msg?: string) => void logged.push(msg ?? ''),
      },
    };
    void createShutdown({ app: hung, ...f, timeoutMs: 50 })('SIGTERM');
    await vi.waitFor(() => expect(f.exit).toHaveBeenCalledWith(1), { timeout: 2000 });
    expect(f.exit).toHaveBeenCalledTimes(1);
    expect(logged.some((m) => m.includes('強制終了'))).toBe(true);
    expect(f.closeDb).not.toHaveBeenCalled();
  });
});
