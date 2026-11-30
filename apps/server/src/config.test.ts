import { describe, expect, it } from 'vitest';
import { loadConfig } from './config';

/** 本番で必須の環境変数を、すべて満たした設定 */
const PRODUCTION_ENV = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgres://user:pass@db.example.com:5432/raisechat',
  ALLOWED_ORIGIN: 'https://chat.example.com',
  STORAGE_DIR: '/var/lib/raisechat/storage',
};

describe('loadConfig', () => {
  it('何も設定しなくても、開発用の既定値で読み込める', () => {
    const config = loadConfig({});
    expect(config.nodeEnv).toBe('development');
    expect(config.port).toBe(3000);
    expect(config.allowedOrigins).toEqual(['http://localhost:5173']);
    expect(config.trustedProxies).toEqual([]);
    expect(config.isProduction).toBe(false);
    expect(config.registerRateLimit).toBe(10);
  });

  it('登録の回数の上限は、環境変数で変えられる(E2E 用)。1 未満は、エラー', () => {
    expect(loadConfig({ REGISTER_RATE_LIMIT: '1000' }).registerRateLimit).toBe(1000);
    expect(() => loadConfig({ REGISTER_RATE_LIMIT: '0' })).toThrow();
  });

  it('レート制限の倍率は、既定 1。環境変数で上げられる(E2E 用)。1 未満は、エラー', () => {
    expect(loadConfig({}).rateLimitFactor).toBe(1);
    expect(loadConfig({ RATE_LIMIT_FACTOR: '1000' }).rateLimitFactor).toBe(1000);
    expect(() => loadConfig({ RATE_LIMIT_FACTOR: '0' })).toThrow();
    // 本番では、制限を弱める倍率を、受け付けない
    expect(() => loadConfig({ ...PRODUCTION_ENV, RATE_LIMIT_FACTOR: '10' })).toThrow(
      'RATE_LIMIT_FACTOR',
    );
    expect(loadConfig({ ...PRODUCTION_ENV, RATE_LIMIT_FACTOR: '1' }).rateLimitFactor).toBe(1);
  });

  it('許可するオリジンは、カンマ区切りで複数指定でき、正規化される', () => {
    const config = loadConfig({
      ALLOWED_ORIGIN: 'https://chat.example.com/, http://localhost:5173/path',
    });
    expect(config.allowedOrigins).toEqual(['https://chat.example.com', 'http://localhost:5173']);
  });

  it('信頼するプロキシは、カンマ区切りで読み込む', () => {
    const config = loadConfig({ TRUSTED_PROXIES: '10.0.0.1, 192.168.0.0/16' });
    expect(config.trustedProxies).toEqual(['10.0.0.1', '192.168.0.0/16']);
  });

  it('NODE_ENV が production のとき、isProduction が true', () => {
    expect(loadConfig(PRODUCTION_ENV).isProduction).toBe(true);
  });

  it('不正な値は、起動時にエラーにする', () => {
    expect(() => loadConfig({ PORT: 'abc' })).toThrow('環境変数が不正です');
    expect(() => loadConfig({ PORT: '70000' })).toThrow('環境変数が不正です');
    expect(() => loadConfig({ NODE_ENV: 'staging' })).toThrow('環境変数が不正です');
    expect(() => loadConfig({ ALLOWED_ORIGIN: 'not a url' })).toThrow('ALLOWED_ORIGIN');
    expect(() => loadConfig({ ALLOWED_ORIGIN: 'ftp://example.com' })).toThrow('ALLOWED_ORIGIN');
    expect(() => loadConfig({ ALLOWED_ORIGIN: ' , ' })).toThrow('ALLOWED_ORIGIN');
  });

  it('エラーの文面に、接続文字列などの値を含めない', () => {
    const secret = 'postgres://user:SuperSecret@host/db';
    try {
      loadConfig({ DATABASE_URL: secret, PORT: 'abc' });
      expect.unreachable();
    } catch (e) {
      expect((e as Error).message).not.toContain('SuperSecret');
    }
  });

  describe('本番の環境変数(設計書 §13 T44)', () => {
    it('必須のものが、すべてあれば、読み込める。WEB_DIST_DIR は、任意', () => {
      const config = loadConfig(PRODUCTION_ENV);
      expect(config.isProduction).toBe(true);
      expect(config.databaseUrl).toBe(PRODUCTION_ENV.DATABASE_URL);
      expect(config.storageDir).toBe('/var/lib/raisechat/storage');
      expect(config.webDistDir).toBeUndefined();
      expect(loadConfig({ ...PRODUCTION_ENV, WEB_DIST_DIR: '/srv/web' }).webDistDir).toBe(
        '/srv/web',
      );
    });

    it.each(['DATABASE_URL', 'ALLOWED_ORIGIN', 'STORAGE_DIR'])(
      '%s が欠けていたら、起動時に、分かりやすいエラー(開発用の既定値に、頼らない)',
      (name) => {
        const env: Record<string, string | undefined> = { ...PRODUCTION_ENV };
        delete env[name];
        expect(() => loadConfig(env)).toThrow(`環境変数が不足しています(本番で必須): ${name}`);
        // 空の値も、欠けているのと同じ
        expect(() => loadConfig({ ...env, [name]: '  ' })).toThrow(name);
      },
    );

    it('欠けているものは、まとめて知らせる。値は、エラーの文面に含めない', () => {
      try {
        loadConfig({ NODE_ENV: 'production', TRUSTED_PROXIES: '10.9.8.7' });
        expect.unreachable();
      } catch (e) {
        const message = (e as Error).message;
        expect(message).toContain('DATABASE_URL, ALLOWED_ORIGIN, STORAGE_DIR');
        expect(message).toContain('README');
        expect(message).not.toContain('10.9.8.7');
      }
    });

    it('ALLOWED_ORIGIN は、https のオリジン(手元の確認用の localhost だけ、http でもよい)', () => {
      expect(() =>
        loadConfig({ ...PRODUCTION_ENV, ALLOWED_ORIGIN: 'http://chat.example.com' }),
      ).toThrow('https');
      expect(() =>
        loadConfig({
          ...PRODUCTION_ENV,
          ALLOWED_ORIGIN: 'https://a.example.com, http://b.example.com',
        }),
      ).toThrow('https');
      expect(
        loadConfig({ ...PRODUCTION_ENV, ALLOWED_ORIGIN: 'http://localhost:3000' }).allowedOrigins,
      ).toEqual(['http://localhost:3000']);
      // 開発では、制限しない
      expect(loadConfig({ ALLOWED_ORIGIN: 'http://chat.example.com' }).allowedOrigins).toEqual([
        'http://chat.example.com',
      ]);
    });
  });
});
