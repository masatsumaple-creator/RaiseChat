import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Config } from './config';
import type { Db } from './db/client';
import { AppError, frameworkErrorBody, registerErrorHandling } from './errors';
import { RateLimiter } from './rate-limit';
import { registerAuthRoutes } from './routes/auth';
import { registerAttachmentFileRoutes } from './routes/attachment-files';
import { registerChannelRoutes } from './routes/channels';
import { registerKickRoutes } from './routes/kick';
import { registerInvitationRoutes } from './routes/invitations';
import { registerMessageRoutes } from './routes/messages';
import { registerReadRoutes } from './routes/read';
import { registerSearchRoutes } from './routes/search';
import { registerThreadRoutes } from './routes/threads';
import { registerReactionRoutes } from './routes/reactions';
import { registerProfileRoutes } from './routes/profile';
import { registerWorkspaceRoutes } from './routes/workspaces';
import { Realtime, type RealtimeOptions } from './realtime/realtime';
import { processStorageDeletions } from './storage/deletion-queue';
import { createStaticHandler } from './static';
import { serializeError, serializeRequest } from './log-serializers';
import { securityHeaders } from './security-headers';
import { LocalDiskStorage, type Storage } from './storage/storage';

/** 状態を変えない(CSRF の対象にならない)メソッド */
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export interface BuildAppOptions {
  config: Config;
  db: Db;
  /** ファイルの保存先。未指定なら、config.storageDir のローカルディスク */
  storage?: Storage;
  /** false でログを止める(テスト用)。既定は、本番とそれ以外で、レベルを変える */
  logger?: boolean;
  /** ログの出力先(テストで、ログの内容を確かめるため)。未指定なら標準出力 */
  logStream?: { write(message: string): void };
  /** WebSocket の設定(テストで、上限や確認の間隔を変えるため) */
  realtime?: Pick<RealtimeOptions, 'maxConnectionsPerUser' | 'sessionCheckIntervalMs'>;
  /** 画面のビルド(apps/web の dist)の場所。指定すると、同じオリジンで配信する(本番。設計書 §13 T44) */
  webDistDir?: string;
}

declare module 'fastify' {
  interface FastifyInstance {
    /** WebSocket(Socket.IO)の基盤。REST の処理から、ルームの更新と通知を行う(設計書 §6) */
    realtime: Realtime;
    /** 登録されたルートの一覧(HEAD は除く)。網羅のテストが、実際のルートを機械的に確かめるために使う */
    registeredRoutes: Array<{ method: string; url: string }>;
  }
}

/**
 * Fastify のアプリを組み立てる(起動はしない)。
 * - エラー形式(§4.3)、404
 * - Origin の検証(§4.1): 状態を変えるリクエスト(GET・HEAD・OPTIONS 以外)は、許可するオリジンと一致しなければ 403。ヘッダがない場合も拒否
 * - Cookie の読み書き、nosniff ヘッダ
 * - trustProxy(§4.1): 信頼するプロキシが設定されたときだけ、X-Forwarded-For を使う
 * - ログから、Cookie などの秘密を除く
 */
export function buildApp({
  config,
  db,
  storage = new LocalDiskStorage(config.storageDir),
  logger,
  logStream,
  realtime: realtimeOptions,
  webDistDir,
}: BuildAppOptions): FastifyInstance {
  const app = Fastify({
    logger:
      logger === false
        ? false
        : {
            level: config.isProduction ? 'info' : 'debug',
            redact: {
              paths: [
                'req.headers.cookie',
                'req.headers.authorization',
                'res.headers["set-cookie"]',
              ],
              censor: '[redacted]',
            },
            serializers: { req: serializeRequest, err: serializeError },
            ...(logStream ? { stream: logStream } : {}),
          },
    frameworkErrors: (error, _request, reply) => {
      const { status, body } = frameworkErrorBody(error);
      // ルーティングの段階のエラーは、フック(onSend)を通らないため、セキュリティヘッダを、ここで付ける
      const r = reply as {
        header(name: string, value: string): unknown;
        code(c: number): { send(b: never): unknown };
      };
      for (const [name, value] of Object.entries(securityHeaders(config, () => undefined))) {
        r.header(name, value);
      }
      return r.code(status).send(body as never);
    },
    // 未設定なら false(ヘッダを無視して、接続元のアドレスを使う)
    trustProxy: config.trustedProxies.length > 0 ? config.trustedProxies : false,
  });

  // 登録されたルートを記録する(ルートを足して、セキュリティの網羅のテストに入れ忘れると、そのテストが失敗する)
  const registeredRoutes: Array<{ method: string; url: string }> = [];
  app.decorate('registeredRoutes', registeredRoutes);
  app.addHook('onRoute', (route) => {
    for (const method of [route.method].flat()) {
      if (method !== 'HEAD') registeredRoutes.push({ method, url: route.url });
    }
  });

  registerErrorHandling(app, webDistDir ? createStaticHandler(webDistDir) : undefined);
  void app.register(cookie);
  // ファイルの上限は、ルートごとに指定する(アバターは 2MB。FR-004)
  void app.register(multipart);

  app.addHook('onRequest', async (request) => {
    if (SAFE_METHODS.has(request.method)) return;
    const origin = request.headers.origin;
    if (origin === undefined || !config.allowedOrigins.includes(origin)) {
      throw new AppError(403, 'forbidden_origin', 'この操作は許可されていません。');
    }
  });

  // セキュリティヘッダ(設計書 §13 T43)。全応答に付ける
  app.addHook('onSend', async (_request, reply) => {
    for (const [name, value] of Object.entries(
      securityHeaders(config, (name) => reply.getHeader(name)),
    )) {
      void reply.header(name, value);
    }
  });

  app.get('/health', async () => ({ status: 'ok' }));

  // WebSocket は、HTTP サーバーに相乗りする(同じポート・同じ Origin の検証)
  const realtime = new Realtime(app.server, { db, config, logger: app.log, ...realtimeOptions });
  app.decorate('realtime', realtime);
  // 終了のとき、先に全接続を閉じる(開いたままの接続で、終了が止まらないように)
  app.addHook('preClose', async () => {
    realtime.io.disconnectSockets(true);
  });
  app.addHook('onClose', async () => {
    await realtime.close();
  });

  registerAuthRoutes(app, {
    db,
    config,
    realtime,
    // 登録は、同じ接続元から、15 分に 10 回まで(設計書 §4.1。回数は T5 で決めた。E2E だけ、環境変数で引き上げる)
    registerLimiter: new RateLimiter({ limit: config.registerRateLimit, windowMs: 15 * 60 * 1000 }),
    // ログインは、同じ接続元とユーザー名の組で 15 分に 5 回、同じ接続元全体で 15 分に 30 回まで(FR-005 と同じ基準)
    loginPairLimiter: new RateLimiter({
      limit: 5 * config.rateLimitFactor,
      windowMs: 15 * 60 * 1000,
    }),
    loginIpLimiter: new RateLimiter({
      limit: 30 * config.rateLimitFactor,
      windowMs: 15 * 60 * 1000,
    }),
    // 再設定も、同じ基準(FR-005): 接続元とユーザー名の組で 15 分に 5 回、接続元の全体で 15 分に 30 回まで
    recoverPairLimiter: new RateLimiter({
      limit: 5 * config.rateLimitFactor,
      windowMs: 15 * 60 * 1000,
    }),
    recoverIpLimiter: new RateLimiter({
      limit: 30 * config.rateLimitFactor,
      windowMs: 15 * 60 * 1000,
    }),
  });

  // 実体の削除を、すぐに試す。失敗しても、削除キューに残り、定期処理で再試行される
  const kickStorageDeletions = () => {
    processStorageDeletions(db, storage, {
      onError: (error, key) => app.log.error({ err: error, storageKey: key }, '実体の削除に失敗'),
    }).catch((error) => app.log.error({ err: error }, '削除キューの処理に失敗'));
  };

  registerProfileRoutes(app, {
    db,
    config,
    storage,
    realtime,
    // 旧アバターの実体の削除を、すぐに試す
    onAvatarReplaced: kickStorageDeletions,
  });

  registerWorkspaceRoutes(app, { db, realtime });
  registerChannelRoutes(app, { db, realtime, onStorageDeletionQueued: kickStorageDeletions });
  registerKickRoutes(app, { db, realtime });
  registerReadRoutes(app, { db, realtime });
  registerMessageRoutes(app, {
    db,
    realtime,
    storage,
    onStorageDeletionQueued: kickStorageDeletions,
  });
  registerThreadRoutes(app, { db, realtime });
  registerSearchRoutes(app, { db });
  registerAttachmentFileRoutes(app, { db, storage });
  registerReactionRoutes(app, { db, realtime });
  registerInvitationRoutes(app, {
    db,
    realtime,
    // 無効なトークンの試行だけを数える。ユーザー単位で 15 分に 10 回、接続元の全体で 15 分に 30 回まで(設計書 §4.1)
    failureUserLimiter: new RateLimiter({
      limit: 10 * config.rateLimitFactor,
      windowMs: 15 * 60 * 1000,
    }),
    failureIpLimiter: new RateLimiter({
      limit: 30 * config.rateLimitFactor,
      windowMs: 15 * 60 * 1000,
    }),
  });

  return app;
}
