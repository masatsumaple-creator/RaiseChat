import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError, type ZodType } from 'zod';
import { isForeignKeyViolation } from './db/errors';

/**
 * API のエラー(設計書 §4.3)。HTTP ステータスと、code と message を持つ JSON で返す。
 * message には、内部情報や、存在の有無を含めない。
 */
export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly headers: Record<string, string> = {},
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export interface ErrorBody {
  code: string;
  message: string;
}

const STATUS_DEFAULTS: Record<number, ErrorBody> = {
  400: { code: 'bad_request', message: 'リクエストが正しくありません。' },
  401: { code: 'unauthorized', message: 'ログインが必要です。' },
  403: { code: 'forbidden', message: 'この操作は許可されていません。' },
  404: { code: 'not_found', message: '見つかりません。' },
  413: { code: 'payload_too_large', message: 'リクエストが大きすぎます。' },
  414: { code: 'uri_too_long', message: 'リクエストの URL が長すぎます。' },
  429: { code: 'rate_limited', message: 'しばらくしてから、もう一度お試しください。' },
};

/** 入力に、NUL 文字(U+0000)が含まれるか。PostgreSQL の文字列に入れられず、500 になるため、先に拒否する */
function containsNul(value: unknown, depth = 0): boolean {
  if (typeof value === 'string') return value.includes('\u0000');
  if (depth > 8 || value === null || typeof value !== 'object') return false;
  return Object.entries(value).some(
    ([key, v]) => key.includes('\u0000') || containsNul(v, depth + 1),
  );
}

/** zod で検証する。失敗したら、400(validation_error)。どの項目かは返すが、入力値は返さない。 */
export function parseWith<T>(schema: ZodType<T>, data: unknown): T {
  if (containsNul(data)) {
    throw new AppError(400, 'validation_error', '入力が正しくありません。');
  }
  const result = schema.safeParse(data);
  if (!result.success) {
    throw validationError(result.error);
  }
  return result.data;
}

function validationError(error: ZodError): AppError {
  const fields = [...new Set(error.issues.map((i) => i.path.join('.')).filter((p) => p !== ''))];
  const message =
    fields.length > 0 ? `入力が正しくありません: ${fields.join(', ')}` : '入力が正しくありません。';
  return new AppError(400, 'validation_error', message);
}

/** Fastify 自身が、ルーティングの段階で出すエラー(URL のパラメータが長すぎる、など)を、同じ形式にする */
export function frameworkErrorBody(error: { statusCode?: number }): {
  status: number;
  body: ErrorBody;
} {
  const status =
    error.statusCode !== undefined && error.statusCode >= 400 && error.statusCode < 500
      ? error.statusCode
      : 400;
  return { status, body: STATUS_DEFAULTS[status] ?? STATUS_DEFAULTS[400]! };
}

/** 404(存在を隠す、共通の本文)を返す */
export function sendNotFound(reply: FastifyReply) {
  return reply.status(404).send(STATUS_DEFAULTS[404]);
}

/** multipart の解析(busboy)が、壊れた入力に対して投げる Error の文面 */
const MALFORMED_MULTIPART =
  /^(Multipart: |Unexpected end of (multipart data|form)|Malformed part header|Part terminated early|Malformed urlencoded form|Missing Content-Type)/;

/** Fastify に、エラー形式(§4.3)と、404 の応答を設定する */
export function registerErrorHandling(
  app: FastifyInstance,
  notFoundHandler?: (request: FastifyRequest, reply: FastifyReply) => unknown,
): void {
  app.setNotFoundHandler((request, reply) => {
    return notFoundHandler ? notFoundHandler(request, reply) : sendNotFound(reply);
  });

  app.setErrorHandler((error: FastifyError | AppError | ZodError, request, reply) => {
    if (error instanceof AppError) {
      for (const [name, value] of Object.entries(error.headers)) {
        void reply.header(name, value);
      }
      return reply.status(error.status).send({ code: error.code, message: error.message });
    }

    if (error instanceof ZodError) {
      const e = validationError(error);
      return reply.status(e.status).send({ code: e.code, message: e.message });
    }

    // 削除と同時の操作で、参照先(チャンネル・メッセージ)が、すでにない: 存在しないものとして 404 にする
    if (isForeignKeyViolation(error)) {
      return reply.status(404).send(STATUS_DEFAULTS[404]);
    }

    // Fastify 自身が出す 4xx(不正な JSON、大きすぎる本文など)。内部の文面は返さない
    const status = 'statusCode' in error ? error.statusCode : undefined;
    if (status !== undefined && status >= 400 && status < 500) {
      const body = STATUS_DEFAULTS[status] ?? STATUS_DEFAULTS[400]!;
      return reply.status(status).send(body);
    }

    // 壊れた multipart(境界がない、途中で終わっている、など)。ライブラリが、状態のない Error を投げるため、文面で見分ける
    if (error instanceof Error && MALFORMED_MULTIPART.test(error.message)) {
      return reply.status(400).send(STATUS_DEFAULTS[400]);
    }

    // 想定外のエラー。詳細は、ログにだけ出し(秘密は redact される)、応答には出さない
    request.log.error({ err: error }, 'unhandled error');
    return reply.status(500).send({
      code: 'internal_error',
      message: 'サーバーでエラーが起きました。',
    });
  });
}
