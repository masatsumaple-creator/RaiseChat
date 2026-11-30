import type { FastifyReply, FastifyRequest } from 'fastify';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { sendNotFound } from './errors';

/**
 * 画面のビルド(apps/web の dist)を、同じオリジンで配信する(設計書 §13 T44)。
 * /api・/socket.io・/health 以外の GET・HEAD で、ファイルがあれば返し、なければ index.html を返す(SPA のフォールバック)。
 * 存在しない /api の経路は、404 の JSON のまま。パスのトラバーサルは、受け付けない。
 */

const API_PREFIXES = ['/api', '/socket.io', '/health'];

const isApiPath = (pathname: string) =>
  API_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

/** ハッシュつきのファイル名(Vite が /assets に出力する)は、内容が変わらないので、長くキャッシュさせる */
const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable';
/** それ以外(index.html など)は、毎回、確認させる(ETag で、変わっていなければ 304) */
const REVALIDATE_CACHE = 'no-cache';

/** URL のパスを、デコードして、安全な区切りに分ける。不正なら null(トラバーサル・NUL・バックスラッシュ・壊れたエンコード) */
export function safeSegments(rawPath: string): string[] | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (decoded.includes('\u0000') || decoded.includes('\\')) return null;
  const segments = decoded.split('/').filter((s) => s !== '' && s !== '.');
  if (segments.some((s) => s === '..')) return null;
  return segments;
}

/** root の中の、ファイルへのパス。root の外に出るなら null(念のための二重の確認) */
function resolveInside(root: string, segments: string[]): string | null {
  const target = path.resolve(root, ...segments);
  return target === root || target.startsWith(root + path.sep) ? target : null;
}

async function fileInfo(file: string) {
  try {
    const info = await stat(file);
    return info.isFile() ? info : null;
  } catch {
    return null;
  }
}

/** If-None-Match(カンマ区切りの複数の値・*)に、ETag が当たるか(弱い比較) */
function matchesEtag(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const strip = (v: string) => v.trim().replace(/^W\//, '');
  return header.split(',').some((v) => v.trim() === '*' || strip(v) === strip(etag));
}

function sendFile(
  request: FastifyRequest,
  reply: FastifyReply,
  file: string,
  info: { size: number; mtimeMs: number },
  cache: string,
) {
  const etag = `W/"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`;
  void reply.header('etag', etag).header('cache-control', cache);
  if (matchesEtag(request.headers['if-none-match'], etag)) return reply.status(304).send();
  void reply
    .header(
      'content-type',
      CONTENT_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
    )
    .header('content-length', info.size);
  return reply.send(createReadStream(file));
}

/** 未登録のパス(setNotFoundHandler)で、画面のファイルを返すハンドラ */
export function createStaticHandler(webDistDir: string) {
  const root = path.resolve(webDistDir);

  return async function handleStatic(request: FastifyRequest, reply: FastifyReply) {
    const url = request.raw.url ?? '/';
    const queryAt = url.indexOf('?');
    const rawPath = queryAt < 0 ? url : url.slice(0, queryAt);

    if ((request.method !== 'GET' && request.method !== 'HEAD') || isApiPath(rawPath)) {
      return sendNotFound(reply);
    }
    const segments = safeSegments(rawPath);
    if (segments === null) return sendNotFound(reply);
    // /api などを、エンコードで迂回されない(デコード後にも確認する)
    if (isApiPath(`/${segments.join('/')}`)) return sendNotFound(reply);

    const target = resolveInside(root, segments);
    if (target === null) return sendNotFound(reply);

    const info = segments.length > 0 ? await fileInfo(target) : null;
    if (info) {
      return sendFile(
        request,
        reply,
        target,
        info,
        segments[0] === 'assets' ? IMMUTABLE_CACHE : REVALIDATE_CACHE,
      );
    }
    // 存在しないハッシュつきのファイルは、画面の HTML ではなく、404 にする(読み込みの失敗を、はっきりさせる)
    if (segments[0] === 'assets') return sendNotFound(reply);

    // SPA のフォールバック
    const indexFile = path.join(root, 'index.html');
    const indexInfo = await fileInfo(indexFile);
    if (!indexInfo) return sendNotFound(reply);
    return sendFile(request, reply, indexFile, indexInfo, REVALIDATE_CACHE);
  };
}
