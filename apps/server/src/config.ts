import { z } from 'zod';
import { DEFAULT_DATABASE_URL } from './db/client';

/** カンマ区切りの文字列を、空要素を除いた配列にする */
function splitList(value: string): string[] {
  return value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** 本番で、必ず設定する環境変数(開発用の既定値を、本番に持ち込まないため) */
export const PRODUCTION_REQUIRED = ['DATABASE_URL', 'ALLOWED_ORIGIN', 'STORAGE_DIR'] as const;

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.string().min(1).default(DEFAULT_DATABASE_URL),
  /** 許可するオリジン(Origin ヘッダの検証に使う。カンマ区切りで複数可。設計書 §4.1) */
  ALLOWED_ORIGIN: z.string().default('http://localhost:5173'),
  /**
   * 信頼するプロキシのアドレス(カンマ区切り。CIDR 可)。設計書 §4.1。
   * 未設定なら、X-Forwarded-For を無視して、接続元のアドレスを使う(ヘッダの偽装で、レート制限を回避されないため)。
   */
  TRUSTED_PROXIES: z.string().default(''),
  /** アップロードされたファイルの保存先(ローカルディスク。設計書 §1)。相対パスは、起動した場所から */
  STORAGE_DIR: z.string().min(1).default('./storage'),
  /** 画面のビルド(apps/web の dist)の場所。未設定なら、本番だけ、既定の場所(apps/web/dist)から配信する */
  WEB_DIST_DIR: z.string().min(1).optional(),
  /** ログイン・再設定・招待のレート制限の上限に掛ける倍率。既定は 1。E2E テストが、同じ接続元から何度も試すために、引き上げる(本番では、1 以外は拒否する) */
  RATE_LIMIT_FACTOR: z.coerce.number().int().min(1).default(1),
  /** 登録の回数の上限(同じ接続元から、15 分あたり)。既定は 10。E2E テストが、多くのユーザーを作るために、引き上げる */
  REGISTER_RATE_LIMIT: z.coerce.number().int().min(1).default(10),
});

export interface Config {
  nodeEnv: 'development' | 'test' | 'production';
  port: number;
  databaseUrl: string;
  /** 正規化したオリジン(例: http://localhost:5173)の一覧 */
  allowedOrigins: string[];
  trustedProxies: string[];
  storageDir: string;
  registerRateLimit: number;
  /** レート制限の上限の倍率(RATE_LIMIT_FACTOR) */
  rateLimitFactor: number;
  /** 画面のビルドの場所(WEB_DIST_DIR)。未設定なら undefined */
  webDistDir: string | undefined;
  isProduction: boolean;
}

/**
 * 環境変数から、設定を読み込む。不正な値は、起動時に、エラーにする。
 * エラーの文面に、値は含めない(接続文字列などの、秘密を、ログに出さないため)。
 */
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('; ');
    throw new Error(`環境変数が不正です: ${problems}`);
  }
  const e = parsed.data;

  // 本番では、開発用の既定値に頼らない。必須のものが欠けていたら、まとめて、分かりやすく知らせる
  if (e.NODE_ENV === 'production') {
    const missing = PRODUCTION_REQUIRED.filter((name) => !env[name]?.trim());
    if (missing.length > 0) {
      throw new Error(
        `環境変数が不足しています(本番で必須): ${missing.join(', ')}。README の「本番の環境変数」を参照してください`,
      );
    }
  }

  const allowedOrigins = splitList(e.ALLOWED_ORIGIN).map((origin) => {
    let url: URL;
    try {
      url = new URL(origin);
    } catch {
      throw new Error('環境変数が不正です: ALLOWED_ORIGIN に、URL でない値があります');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error(
        '環境変数が不正です: ALLOWED_ORIGIN は、http か https のオリジンにしてください',
      );
    }
    return url.origin;
  });
  if (e.NODE_ENV === 'production' && e.RATE_LIMIT_FACTOR !== 1) {
    // レート制限(FR-005)を弱めてしまうため、本番では、E2E 用の倍率を、受け付けない
    throw new Error('環境変数が不正です: 本番では、RATE_LIMIT_FACTOR を 1 以外にできません');
  }
  if (e.NODE_ENV === 'production') {
    // Cookie の Secure 属性・HSTS は、HTTPS を前提とする。http は、手元の確認(localhost)だけ
    const insecure = allowedOrigins.filter((origin) => {
      const url = new URL(origin);
      return (
        url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      );
    });
    if (insecure.length > 0) {
      throw new Error(
        '環境変数が不正です: 本番の ALLOWED_ORIGIN は、https のオリジンにしてください',
      );
    }
  }
  if (allowedOrigins.length === 0) {
    throw new Error('環境変数が不正です: ALLOWED_ORIGIN が空です');
  }

  return {
    nodeEnv: e.NODE_ENV,
    port: e.PORT,
    databaseUrl: e.DATABASE_URL,
    allowedOrigins,
    trustedProxies: splitList(e.TRUSTED_PROXIES),
    storageDir: e.STORAGE_DIR,
    registerRateLimit: e.REGISTER_RATE_LIMIT,
    rateLimitFactor: e.RATE_LIMIT_FACTOR,
    webDistDir: e.WEB_DIST_DIR,
    isProduction: e.NODE_ENV === 'production',
  };
}
