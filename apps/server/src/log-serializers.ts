import type { FastifyError, FastifyRequest } from 'fastify';

/**
 * ログから、秘密を除く(設計書 §13 T43)。
 * Cookie・Authorization は、pino の redact で除く。本文(パスワード・リカバリーコード)は、もともと出さない。
 * ここでは、URL に入る秘密(招待のトークン)と、エラーに入りうる値(クエリのパラメータ)を除く。
 */

/** 招待のトークンを、URL から除く(/api/invitations/<token> と /api/invitations/<token>/accept) */
export function redactUrl(url: string): string {
  return url.replace(/^(\/api\/invitations\/)[^/?#]+/, '$1[redacted]');
}

/** Drizzle が、エラーの文面に付ける SQL のパラメータ(ユーザー名・ハッシュなど)を、除く */
function stripParams(text: string): string {
  return text.replace(/\nparams:[^\n]*/g, '\nparams: [omitted]');
}

/** リクエストのログ: メソッド・URL(秘密を除く)・ホスト・接続元だけ。ヘッダ全体は出さない */
export function serializeRequest(request: FastifyRequest) {
  return {
    method: request.method,
    url: redactUrl(request.url ?? ''),
    host: request.headers?.host ?? '',
    remoteAddress: request.ip,
    remotePort: request.socket?.remotePort,
  };
}

/** エラーのログ: 種類・文面・スタック(SQL のパラメータは除く)。クエリ・パラメータそのものは出さない */
export function serializeError(error: FastifyError) {
  const code = (error as { code?: unknown }).code;
  return {
    type: error.constructor.name,
    message: stripParams(String(error.message)),
    stack: stripParams(error.stack ?? ''),
    ...(typeof code === 'string' ? { code } : {}),
  };
}
