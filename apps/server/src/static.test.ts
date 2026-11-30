import type { FastifyInstance } from 'fastify';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app';
import { loadConfig } from './config';
import { safeSegments } from './static';
import { createTestDatabase } from './test/db';

const ORIGIN = 'http://localhost:5173';
const INDEX =
  '<!doctype html><html><body><div id="root"></div><script type="module" src="/assets/app-abc123.js"></script></body></html>';
const SECRET = 'TOP-SECRET-OUTSIDE-THE-DIST';

let testDb: Awaited<ReturnType<typeof createTestDatabase>>;
let base: string; // 一時ディレクトリ(この下に、dist と、その外の秘密のファイルを置く)
let dist: string;
const apps: FastifyInstance[] = [];

beforeAll(async () => {
  testDb = await createTestDatabase();
  base = await mkdtemp(path.join(os.tmpdir(), 'raisechat-static-'));
  dist = path.join(base, 'dist');
  await mkdir(path.join(dist, 'assets'), { recursive: true });
  await mkdir(path.join(dist, 'sub'), { recursive: true });
  await writeFile(path.join(dist, 'index.html'), INDEX);
  await writeFile(path.join(dist, 'assets', 'app-abc123.js'), 'console.log("app");');
  await writeFile(path.join(dist, 'assets', 'app-abc123.css'), 'body{margin:0}');
  await writeFile(path.join(dist, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  await writeFile(path.join(dist, 'sub', 'file.txt'), 'hello');
  // dist の外(親ディレクトリ)の秘密のファイル。トラバーサルで、読まれてはならない
  await writeFile(path.join(base, 'secret.txt'), SECRET);
  await writeFile(path.join(base, 'dist-evil.txt'), SECRET); // 「dist」で始まる、兄弟のファイル
});
afterAll(async () => {
  await testDb.close();
  await rm(base, { recursive: true, force: true });
});
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

function makeApp(webDistDir: string | undefined = dist) {
  const app = buildApp({
    config: loadConfig({ ALLOWED_ORIGIN: ORIGIN }),
    db: testDb.db,
    logger: false,
    webDistDir,
  });
  apps.push(app);
  return app;
}
const get = (app: FastifyInstance, url: string, headers: Record<string, string> = {}) =>
  app.inject({ method: 'GET', url, headers });

describe('画面の配信(設計書 §13 T44 (1))', () => {
  it('存在するファイルを、そのまま返す(種類ごとの Content-Type)', async () => {
    const app = makeApp();
    const js = await get(app, '/assets/app-abc123.js');
    expect(js.statusCode).toBe(200);
    expect(js.body).toBe('console.log("app");');
    expect(js.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect((await get(app, '/assets/app-abc123.css')).headers['content-type']).toBe(
      'text/css; charset=utf-8',
    );
    expect((await get(app, '/favicon.svg')).headers['content-type']).toBe('image/svg+xml');
    const txt = await get(app, '/sub/file.txt');
    expect(txt.body).toBe('hello');
    expect(txt.headers['content-length']).toBe('5');
  });

  it('ハッシュつきのファイル(/assets)は、長くキャッシュさせる。index.html とそれ以外は、毎回確認させる', async () => {
    const app = makeApp();
    expect((await get(app, '/assets/app-abc123.js')).headers['cache-control']).toBe(
      'public, max-age=31536000, immutable',
    );
    expect((await get(app, '/assets/app-abc123.css')).headers['cache-control']).toBe(
      'public, max-age=31536000, immutable',
    );
    expect((await get(app, '/index.html')).headers['cache-control']).toBe('no-cache');
    expect((await get(app, '/')).headers['cache-control']).toBe('no-cache');
    expect((await get(app, '/favicon.svg')).headers['cache-control']).toBe('no-cache');
  });

  it('ETag つきで、変わっていなければ 304(index.html の確認が、軽くなる)', async () => {
    const app = makeApp();
    const first = await get(app, '/');
    const etag = first.headers.etag as string;
    expect(etag).toMatch(/^W\/"/);
    const second = await get(app, '/', { 'if-none-match': etag });
    expect(second.statusCode).toBe(304);
    expect(second.body).toBe('');
    expect((await get(app, '/', { 'if-none-match': 'W/"other"' })).statusCode).toBe(200);
    // 複数の値・* も、扱う
    expect((await get(app, '/', { 'if-none-match': `W/"x", ${etag}` })).statusCode).toBe(304);
    expect((await get(app, '/', { 'if-none-match': '*' })).statusCode).toBe(304);
  });

  it('/ と、存在しない画面の経路(SPA のルーティング)は、index.html を返す', async () => {
    const app = makeApp();
    for (const url of [
      '/',
      '/w/abc/c/def',
      '/login',
      '/recover',
      '/w/abc/search?q=x',
      '/no-such-dir/',
      '/sub/',
    ]) {
      const res = await get(app, url);
      expect(res.statusCode, url).toBe(200);
      expect(res.body, url).toBe(INDEX);
      expect(res.headers['content-type'], url).toBe('text/html; charset=utf-8');
    }
  });

  it('HEAD も、同じ(本文なし)', async () => {
    const app = makeApp();
    const res = await app.inject({ method: 'HEAD', url: '/w/abc' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('');
    expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
  });

  it('存在しない /api の経路は、404 の JSON のまま(画面を返さない)。/health と、その下も', async () => {
    const app = makeApp();
    for (const url of [
      '/api/no-such',
      '/api',
      '/api/',
      '/api/workspaces/x/y/z',
      '/health/x',
      '/socket.io/x/y',
      '/API/../api/x',
    ]) {
      const res = await get(app, url);
      expect(res.statusCode, url).toBe(404);
      expect(res.json(), url).toEqual({ code: 'not_found', message: '見つかりません。' });
    }
    expect((await get(app, '/health')).json()).toEqual({ status: 'ok' });
    // エンコードで迂回できない
    for (const url of ['/%61pi/no-such', '/%2Fapi/x', '/api%2Fx']) {
      const res = await get(app, url);
      expect(res.headers['content-type'], url).not.toContain('text/html');
    }
  });

  it('存在しないハッシュつきのファイル(/assets)は、画面の HTML ではなく、404', async () => {
    const res = await get(makeApp(), '/assets/old-hash-999.js');
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('not_found');
  });

  it('GET・HEAD 以外は、画面を返さない(404。Origin が不正なら 403)', async () => {
    const app = makeApp();
    const post = await app.inject({
      method: 'POST',
      url: '/some/page',
      headers: { origin: ORIGIN },
    });
    expect(post.statusCode).toBe(404);
    expect(post.json().code).toBe('not_found');
    expect((await app.inject({ method: 'POST', url: '/some/page' })).statusCode).toBe(403);
  });

  it('セキュリティヘッダ(CSP など)が、画面の応答にも付く', async () => {
    const res = await get(makeApp(), '/');
    expect(res.headers['content-security-policy']).toContain("script-src 'self'");
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('webDistDir を指定しなければ、画面は配信しない(404 の JSON)', async () => {
    const res = await get(makeApp(''), '/');
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('not_found');
  });

  it('index.html がなければ、404(500 にならない)', async () => {
    const empty = await mkdtemp(path.join(os.tmpdir(), 'raisechat-empty-'));
    try {
      expect((await get(makeApp(empty), '/x')).statusCode).toBe(404);
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  });
});

describe('パスのトラバーサルを、受け付けない', () => {
  const attempts = [
    '/../secret.txt',
    '/..%2fsecret.txt',
    '/..%2Fsecret.txt',
    '/%2e%2e/secret.txt',
    '/%2e%2e%2fsecret.txt',
    '/%2E%2E%2Fsecret.txt',
    '/assets/../../secret.txt',
    '/assets/%2e%2e/%2e%2e/secret.txt',
    '/sub/../../secret.txt',
    '/..\\secret.txt',
    '/..%5csecret.txt',
    '/%5c..%5csecret.txt',
    '/%252e%252e/secret.txt',
    '/....//secret.txt',
    '/..;/secret.txt',
    '/secret.txt%00.html',
    '/%00/../secret.txt',
    '/../dist-evil.txt',
    '/%2e%2e/dist-evil.txt',
    '//secret.txt',
    '/./../secret.txt',
    '/' + '..%2f'.repeat(20) + 'etc/passwd',
    '/C:/Windows/win.ini',
    '/C%3A%5CWindows%5Cwin.ini',
  ];

  it.each(attempts)('%s: 秘密のファイルの内容を返さない', async (url) => {
    const res = await get(makeApp(), url);
    expect(res.statusCode).toBeLessThan(500);
    expect(res.body).not.toContain(SECRET);
    expect(res.body).not.toContain('root:');
    expect(res.body).not.toContain('[fonts]');
  });

  it('エンコードされた脱出は、404。URL の正規化で脱出に見えなくなるもの(/../x)は、画面の HTML になるだけで、秘密は返さない', async () => {
    const app = makeApp();
    for (const url of ['/..%2fsecret.txt', '/..%5csecret.txt', '/secret.txt%00.html']) {
      const res = await get(app, url);
      expect(res.statusCode, url).toBe(404);
    }
    // クライアントや Fastify が、/../ を畳むもの: 画面の HTML(秘密ではない)か、404
    for (const url of ['/../secret.txt', '/%2e%2e/secret.txt', '/assets/../../secret.txt']) {
      const folded = await get(app, url);
      expect([200, 404], url).toContain(folded.statusCode);
      expect(folded.body, url).not.toContain(SECRET);
    }
  });

  it('壊れたエンコード(%E0%A4%A)は、404(500 にならない)', async () => {
    expect([400, 404]).toContain((await get(makeApp(), '/%E0%A4%A')).statusCode);
  });

  it('safeSegments: 不正なら null。正しければ、区切りを返す', () => {
    expect(safeSegments('/a/b/c.js')).toEqual(['a', 'b', 'c.js']);
    expect(safeSegments('/')).toEqual([]);
    expect(safeSegments('/a//b/./c')).toEqual(['a', 'b', 'c']);
    for (const bad of [
      '/..',
      '/a/../b',
      '/%2e%2e/x',
      '/a%2f..%2fb',
      '/a\\b',
      '/a%5Cb',
      '/a%00b',
      '/%',
    ]) {
      expect(safeSegments(bad), bad).toBeNull();
    }
  });
});
