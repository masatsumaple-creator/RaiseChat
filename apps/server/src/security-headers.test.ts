/**
 * セキュリティの確認 2(T43。設計書 §13): ヘッダ・Cookie・ログ・エラーの内容。
 */
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app';
import { loadConfig } from './config';
import { redactUrl, serializeError, serializeRequest } from './log-serializers';
import { CONTENT_SECURITY_POLICY } from './security-headers';
import { SESSION_COOKIE_NAME } from './session-cookie';
import { LocalDiskStorage } from './storage/storage';
import { createTestDatabase } from './test/db';
import { fileOfSize, makeTempDir, multipart, PNG_HEADER } from './test/files';

const ORIGIN = 'http://localhost:5173';
const PASSWORD = 'correct-horse-battery-staple';

let testDb: Awaited<ReturnType<typeof createTestDatabase>>;
let temp: Awaited<ReturnType<typeof makeTempDir>>;
const apps: FastifyInstance[] = [];
let counter = 0;

beforeAll(async () => {
  testDb = await createTestDatabase();
  temp = await makeTempDir();
});
afterAll(async () => {
  await testDb.close();
  await temp.close();
});
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

function makeApp(env: Record<string, string> = {}, logStream?: { write(m: string): void }) {
  const config = loadConfig({ ALLOWED_ORIGIN: ORIGIN, ...env });
  const app = buildApp({
    config,
    db: testDb.db,
    storage: new LocalDiskStorage(temp.dir),
    logger: logStream ? undefined : false,
    logStream,
  });
  apps.push(app);
  return app;
}

const ip = () => {
  counter += 1;
  return `10.77.${Math.floor(counter / 250)}.${counter % 250}`;
};

function call(
  app: FastifyInstance,
  o: {
    method?: string;
    url: string;
    token?: string;
    origin?: string | null;
    payload?: string | Buffer | object;
    headers?: Record<string, string>;
  },
) {
  const headers: Record<string, string> = { ...o.headers };
  if (o.origin !== null) headers.origin = o.origin ?? ORIGIN;
  return app.inject({
    method: (o.method ?? 'GET') as 'GET',
    url: o.url,
    headers,
    cookies: o.token === undefined ? {} : { [SESSION_COOKIE_NAME]: o.token },
    remoteAddress: ip(),
    ...(o.payload === undefined ? {} : { payload: o.payload as string }),
  });
}

async function register(app: FastifyInstance, prefix = 'hdr') {
  counter += 1;
  const username = `${prefix}_${counter}_${Date.now().toString(36)}`;
  const res = await call(app, {
    method: 'POST',
    url: '/api/auth/register',
    payload: { username, password: PASSWORD },
  });
  expect(res.statusCode, res.body).toBe(201);
  return {
    username,
    id: res.json().user.id as string,
    recoveryCode: res.json().recoveryCode as string,
    token: res.cookies.find((c) => c.name === SESSION_COOKIE_NAME)!.value,
    response: res,
  };
}

// ---------------------------------------------------------------------------
// (1) セキュリティヘッダ
// ---------------------------------------------------------------------------

function expectSecurityHeaders(res: LightMyRequestResponse, context: string, production = false) {
  const h = res.headers;
  expect(h['x-content-type-options'], context).toBe('nosniff');
  expect(h['x-frame-options'], context).toBe('DENY');
  expect(h['referrer-policy'], context).toBe('same-origin');
  expect(h['permissions-policy'], context).toContain('camera=()');
  const csp = String(h['content-security-policy']);
  expect(csp, context).toMatch(/default-src /);
  if (production) expect(h['strict-transport-security'], context).toMatch(/^max-age=\d{7,}/);
  else expect(h['strict-transport-security'], context).toBeUndefined();
}

describe('(1) セキュリティヘッダ: 全応答に付く', () => {
  it('Content-Security-Policy: 同じオリジンだけ。インラインのスクリプト・eval・外部のスクリプト・フレームへの埋め込みを許さない', () => {
    const directives = new Map(
      CONTENT_SECURITY_POLICY.split(';').map((d) => {
        const [name, ...values] = d.trim().split(/\s+/);
        return [name!, values] as const;
      }),
    );
    expect(directives.get('default-src')).toEqual(["'self'"]);
    expect(directives.get('script-src')).toEqual(["'self'"]);
    for (const name of ['img-src', 'media-src', 'connect-src', 'style-src']) {
      expect(directives.get(name), name).toEqual(["'self'"]);
    }
    expect(directives.get('frame-ancestors')).toEqual(["'none'"]);
    expect(directives.get('object-src')).toEqual(["'none'"]);
    expect(directives.get('base-uri')).toEqual(["'self'"]);
    expect(directives.get('form-action')).toEqual(["'self'"]);
    // インラインのスクリプト・スタイル・eval・どこからでも・データ URL・blob を、許さない
    expect(CONTENT_SECURITY_POLICY).not.toMatch(/unsafe-inline|unsafe-eval|\*|data:|blob:|https?:/);
  });

  it('登録済みの全ルートの応答(未ログインの 401・不正な入力の 400 など)・404・403(Origin)・414 に付く', async () => {
    const app = makeApp();
    await app.ready();
    for (const route of app.registeredRoutes) {
      const url = route.url
        .replace(':ws', '00000000-0000-4000-8000-000000000000')
        .replace(':ch', '00000000-0000-4000-8000-000000000000')
        .replace(':userId', '00000000-0000-4000-8000-000000000000')
        .replace(':emoji', encodeURIComponent('👍'))
        .replace(/:[a-z]+/gi, '1');
      const res = await call(app, {
        method: route.method,
        url,
        payload: route.method === 'GET' ? undefined : {},
      });
      expectSecurityHeaders(res, `${route.method} ${route.url} → ${res.statusCode}`);
    }
    expectSecurityHeaders(await call(app, { url: '/api/no-such-route' }), '404');
    expectSecurityHeaders(
      await call(app, {
        method: 'POST',
        url: '/api/auth/login',
        origin: 'http://evil.example',
        payload: {},
      }),
      '403',
    );
    expectSecurityHeaders(await call(app, { url: `/api/workspaces/${'a'.repeat(300)}` }), '414');
    expectSecurityHeaders(
      await call(app, {
        method: 'POST',
        url: '/api/auth/login',
        payload: '{',
        headers: { 'content-type': 'application/json' },
      }),
      '壊れた JSON',
    );
  });

  it('ログイン後の成功応答・添付・アバターにも付く。添付・アバターは、より厳しい CSP のまま', async () => {
    const app = makeApp();
    const user = await register(app);
    expectSecurityHeaders(await call(app, { url: '/api/me', token: user.token }), 'GET /api/me');
    expectSecurityHeaders(await call(app, { url: '/health' }), 'GET /health');

    const file = multipart([
      {
        name: 'file',
        filename: 'a.png',
        contentType: 'image/png',
        data: fileOfSize(PNG_HEADER, 100),
      },
    ]);
    const put = await app.inject({
      method: 'PUT',
      url: '/api/me/avatar',
      headers: { origin: ORIGIN, 'content-type': file.contentType },
      cookies: { [SESSION_COOKIE_NAME]: user.token },
      payload: file.payload,
    });
    expect(put.statusCode, put.body).toBe(200);
    const avatar = await call(app, { url: `/api/users/${user.id}/avatar`, token: user.token });
    expect(avatar.statusCode).toBe(200);
    expectSecurityHeaders(avatar, 'avatar');
    expect(avatar.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
  });

  it('Strict-Transport-Security: 本番だけ。Cookie の Secure と同じ条件', async () => {
    const dev = makeApp();
    expect(
      (await call(dev, { url: '/health' })).headers['strict-transport-security'],
    ).toBeUndefined();
    const prod = makeApp({
      NODE_ENV: 'production',
      DATABASE_URL: 'postgres://unused',
      STORAGE_DIR: './unused',
    });
    const res = await call(prod, { url: '/health' });
    expectSecurityHeaders(res, 'production', true);
    // エラーの応答にも付く
    expectSecurityHeaders(await call(prod, { url: '/api/me' }), 'production 401', true);
  });

  it('Permissions-Policy: 不要な機能は無効。通知は、許可の対象として残す(列挙しない)', async () => {
    const res = await call(makeApp(), { url: '/health' });
    const policy = String(res.headers['permissions-policy']);
    for (const feature of ['camera', 'microphone', 'geolocation', 'payment', 'usb']) {
      expect(policy).toContain(`${feature}=()`);
    }
    expect(policy).not.toMatch(/notifications/);
  });
});

// ---------------------------------------------------------------------------
// (2) Cookie
// ---------------------------------------------------------------------------

describe('(2) セッション Cookie の属性', () => {
  const sessionCookie = (res: LightMyRequestResponse) => {
    const raw = ([] as string[])
      .concat(res.headers['set-cookie'] ?? [])
      .find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`));
    expect(raw, 'set-cookie').toBeDefined();
    return raw!;
  };

  it('本番: 登録・ログインで、HttpOnly・Secure・SameSite=Lax・Path=/ が付く', async () => {
    const app = makeApp({
      NODE_ENV: 'production',
      DATABASE_URL: 'postgres://unused',
      STORAGE_DIR: './unused',
    });
    const user = await register(app);
    for (const res of [
      user.response,
      await call(app, {
        method: 'POST',
        url: '/api/auth/login',
        payload: { username: user.username, password: PASSWORD },
      }),
    ]) {
      const cookie = sessionCookie(res);
      expect(cookie).toMatch(/; HttpOnly/i);
      expect(cookie).toMatch(/; Secure/i);
      expect(cookie).toMatch(/; SameSite=Lax/i);
      expect(cookie).toMatch(/; Path=\//i);
      expect(cookie).toMatch(/; Max-Age=\d+/i);
      expect(cookie).not.toMatch(/Domain=/i);
    }
  });

  it('本番: ログアウト・パスワードの再設定で消すときも、同じ属性が付く', async () => {
    const app = makeApp({
      NODE_ENV: 'production',
      DATABASE_URL: 'postgres://unused',
      STORAGE_DIR: './unused',
    });
    const user = await register(app);
    const recoverRes = await call(app, {
      method: 'POST',
      url: '/api/auth/recover',
      token: user.token,
      payload: {
        username: user.username,
        recoveryCode: user.recoveryCode,
        newPassword: `${PASSWORD}-2`,
      },
    });
    expect(recoverRes.statusCode, recoverRes.body).toBe(200);
    const login = await call(app, {
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: user.username, password: `${PASSWORD}-2` },
    });
    const token = login.cookies.find((c) => c.name === SESSION_COOKIE_NAME)!.value;
    const logout = await call(app, { method: 'POST', url: '/api/auth/logout', token });
    expect(logout.statusCode).toBe(204);
    for (const res of [recoverRes, logout]) {
      const cookie = sessionCookie(res);
      expect(cookie).toMatch(/^raisechat_session=;/);
      expect(cookie).toMatch(/; HttpOnly/i);
      expect(cookie).toMatch(/; Secure/i);
      expect(cookie).toMatch(/; SameSite=Lax/i);
      expect(cookie).toMatch(/; Expires=/i);
    }
  });

  it('開発(http://localhost): HttpOnly・SameSite=Lax は付き、Secure は付かない', async () => {
    const cookie = sessionCookie((await register(makeApp())).response);
    expect(cookie).toMatch(/; HttpOnly/i);
    expect(cookie).toMatch(/; SameSite=Lax/i);
    expect(cookie).not.toMatch(/; Secure/i);
  });

  it('セッションのトークンは、応答の本文に出ない(Cookie でだけ渡す)', async () => {
    const user = await register(makeApp());
    expect(user.response.body).not.toContain(user.token);
  });
});

// ---------------------------------------------------------------------------
// (3) ログ
// ---------------------------------------------------------------------------

describe('(3) ログに、秘密が出ない', () => {
  it('パスワード・リカバリーコード・セッションのトークン・招待のトークン・Cookie・Authorization が、全ルートの要求のあとも、ログに出ない', async () => {
    const lines: string[] = [];
    const app = makeApp({}, { write: (m) => void lines.push(m) });
    const owner = await register(app, 'logo');
    const guest = await register(app, 'logg');
    const AUTH = 'Bearer authorization-secret-token-xyz';
    const NEW_PASSWORD = 'brand-new-password-for-logs-1';

    const ws = (
      await call(app, {
        method: 'POST',
        url: '/api/workspaces',
        token: owner.token,
        payload: { name: 'ログの部屋' },
      })
    ).json().id as string;
    const inv = (
      await call(app, {
        method: 'POST',
        url: `/api/workspaces/${ws}/invitations`,
        token: owner.token,
        payload: {},
      })
    ).json();
    const invitationToken = inv.token as string;
    const secrets = [
      PASSWORD,
      NEW_PASSWORD,
      owner.recoveryCode,
      owner.recoveryCode.replace(/-/g, ''),
      guest.recoveryCode,
      owner.token,
      guest.token,
      invitationToken,
      'authorization-secret-token-xyz',
    ];
    const extra = { headers: { authorization: AUTH } };

    // 招待のトークンが、URL に入る 2 つのルート(有効・無効)
    await call(app, { url: `/api/invitations/${invitationToken}`, token: guest.token, ...extra });
    await call(app, {
      url: `/api/invitations/not-a-valid-${invitationToken}-x`,
      token: guest.token,
      ...extra,
    });
    await call(app, {
      method: 'POST',
      url: `/api/invitations/${invitationToken}/accept`,
      token: guest.token,
      ...extra,
    });
    // ログイン(成功・失敗)・パスワードの再設定(成功・失敗)・ログアウト
    await call(app, {
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: owner.username, password: PASSWORD },
      ...extra,
    });
    await call(app, {
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: owner.username, password: `${PASSWORD}-wrong` },
      ...extra,
    });
    await call(app, {
      method: 'POST',
      url: '/api/auth/recover',
      token: owner.token,
      payload: {
        username: owner.username,
        recoveryCode: `${owner.recoveryCode}-wrong`,
        newPassword: NEW_PASSWORD,
      },
      ...extra,
    });
    const recovered = await call(app, {
      method: 'POST',
      url: '/api/auth/recover',
      token: owner.token,
      payload: {
        username: owner.username,
        recoveryCode: owner.recoveryCode,
        newPassword: NEW_PASSWORD,
      },
      ...extra,
    });
    expect(recovered.statusCode, recovered.body).toBe(200);
    secrets.push(recovered.json().recoveryCode as string);
    // 登録済みの全ルートも、Cookie・Authorization つきで、呼ぶ
    for (const route of app.registeredRoutes) {
      const url = route.url
        .replace(':token', invitationToken)
        .replace(/:(ws|ch|userId)/g, ws)
        .replace(':emoji', encodeURIComponent('👍'))
        .replace(/:[a-z]+/gi, '1');
      await call(app, {
        method: route.method,
        url,
        token: guest.token,
        payload:
          route.method === 'GET'
            ? undefined
            : { password: PASSWORD, recoveryCode: guest.recoveryCode },
        ...extra,
      });
    }

    const log = lines.join('');
    expect(log.length).toBeGreaterThan(1000); // ちゃんと、ログが捕捉されている
    expect(log).toContain('/api/invitations/[redacted]');
    for (const secret of secrets) {
      expect(log, `ログに秘密が出ている: ${secret.slice(0, 8)}…`).not.toContain(secret);
    }
    expect(log).not.toMatch(/raisechat_session=/);
    expect(log.toLowerCase()).not.toContain('bearer ');
  });

  it('URL の招待のトークンだけを伏せる(ほかの URL は、そのまま)', () => {
    expect(redactUrl('/api/invitations/abc123')).toBe('/api/invitations/[redacted]');
    expect(redactUrl('/api/invitations/abc123/accept')).toBe('/api/invitations/[redacted]/accept');
    expect(redactUrl('/api/invitations/abc123?x=1')).toBe('/api/invitations/[redacted]?x=1');
    expect(redactUrl('/api/workspaces/ws1/invitations')).toBe('/api/workspaces/ws1/invitations');
    expect(redactUrl('/api/me')).toBe('/api/me');
  });

  it('リクエストのログには、ヘッダ(Cookie・Authorization)を出さない', () => {
    const logged = serializeRequest({
      method: 'GET',
      url: '/api/invitations/tok',
      ip: '1.2.3.4',
      headers: { host: 'x', cookie: 'raisechat_session=SECRET', authorization: 'Bearer SECRET' },
      socket: { remotePort: 99 },
    } as never);
    expect(JSON.stringify(logged)).not.toContain('SECRET');
    expect(logged.url).toBe('/api/invitations/[redacted]');
  });

  it('エラーのログには、SQL のパラメータ(ユーザー名・ハッシュなど)を出さない', () => {
    const error = new Error(
      'Failed query: select * from "users" where "username" = $1\nparams: alice,$argon2id$secret-hash',
    );
    const logged = JSON.stringify(serializeError(error as never));
    expect(logged).toContain('Failed query');
    expect(logged).not.toContain('secret-hash');
    expect(logged).not.toContain('alice');
  });
});

// ---------------------------------------------------------------------------
// (4) エラーの内容
// ---------------------------------------------------------------------------

describe('(4) 想定外のエラーの応答に、内部の情報が出ない', () => {
  it('スタックトレース・SQL・内部のパス・パラメータが、応答(本文・ヘッダ)に出ず、ログにも、パラメータは出ない', async () => {
    const lines: string[] = [];
    const config = loadConfig({ ALLOWED_ORIGIN: ORIGIN });
    const internal = new Error(
      'Failed query: select "id" from "users" where "username" = $1\nparams: alice,$argon2id$leaked-hash\n    at C:\\Users\\dev\\RaiseChat\\apps\\server\\src\\db.ts:12:3',
    );
    // DB を使うと、必ず失敗する(想定外のエラーを、起こす)
    const brokenDb = new Proxy(
      {},
      {
        get: () => () => {
          throw internal;
        },
      },
    );
    const app = buildApp({
      config,
      db: brokenDb as never,
      logStream: { write: (m) => void lines.push(m) },
    });
    apps.push(app);

    for (const [method, url, payload] of [
      ['GET', '/api/me', undefined],
      ['POST', '/api/auth/login', { username: 'alice', password: PASSWORD }],
      ['POST', '/api/auth/register', { username: 'alice_x', password: PASSWORD }],
    ] as const) {
      const res = await call(app, { method, url, token: 'some-token', payload });
      expect(res.statusCode, url).toBe(500);
      expect(res.json()).toEqual({
        code: 'internal_error',
        message: 'サーバーでエラーが起きました。',
      });
      const everything = res.body + JSON.stringify(res.headers);
      for (const leak of [
        'Failed query',
        'select',
        'params',
        'argon2id',
        'leaked-hash',
        'at C:',
        'RaiseChat',
        '.ts:',
        'stack',
        'Error:',
      ]) {
        expect(everything, `${url}: ${leak}`).not.toContain(leak);
      }
      expectSecurityHeaders(res, '500');
    }
    const log = lines.join('');
    expect(log).toContain('unhandled error'); // ログには、原因が残る
    expect(log).not.toContain('leaked-hash');
    expect(log).not.toContain('some-token');
  });

  it('4xx のエラーも、内部の文面を返さない(壊れた JSON・大きすぎる本文・414)', async () => {
    const app = makeApp();
    const user = await register(app);
    const cases = [
      await call(app, {
        method: 'PATCH',
        url: '/api/me',
        token: user.token,
        payload: '{"a":',
        headers: { 'content-type': 'application/json' },
      }),
      await call(app, {
        method: 'PATCH',
        url: '/api/me',
        token: user.token,
        payload: JSON.stringify({ pad: 'x'.repeat(2_000_000) }),
        headers: { 'content-type': 'application/json' },
      }),
      await call(app, { url: `/api/workspaces/${'a'.repeat(300)}`, token: user.token }),
    ];
    for (const res of cases) {
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expect(Object.keys(res.json()).sort()).toEqual(['code', 'message']);
      expect(res.body).not.toMatch(/FST_|Unexpected token|JSON\.parse|at .*\.js|node_modules/);
    }
  });
});
