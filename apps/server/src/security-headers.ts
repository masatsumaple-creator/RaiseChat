import type { Config } from './config';

/**
 * Content-Security-Policy(設計書 §13 T43)。生の HTML・インラインのスクリプトを、実行させない。
 * スクリプト・画像・動画・接続(WebSocket を含む)は、同じオリジンだけ。フレームへの埋め込み・<base>・フォームの送信先も、同じオリジンだけ。
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "media-src 'self'",
  "connect-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

/**
 * 不要なブラウザの機能を、無効にする。通知(Notification API)は、許可の対象として残す(FR-402)ので、列挙しない。
 */
export const PERMISSIONS_POLICY = [
  'camera=()',
  'microphone=()',
  'geolocation=()',
  'payment=()',
  'usb=()',
  'serial=()',
  'bluetooth=()',
  'accelerometer=()',
  'gyroscope=()',
  'magnetometer=()',
  'display-capture=()',
  'interest-cohort=()',
].join(', ');

/** HTTPS の本番だけ付ける(開発の http://localhost に、付けると、以後、http で開けなくなるため) */
const HSTS = 'max-age=31536000';

/**
 * 全応答(画面の HTML・API・ファイル)に付けるセキュリティヘッダ。
 * すでに、ルートが設定したヘッダ(添付・アバターの、より厳しい Content-Security-Policy)は、上書きしない。
 */
export function securityHeaders(
  config: Pick<Config, 'isProduction'>,
  existing: (name: string) => unknown,
): Record<string, string> {
  const headers: Record<string, string> = {
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'same-origin',
    'permissions-policy': PERMISSIONS_POLICY,
    'content-security-policy': CONTENT_SECURITY_POLICY,
  };
  if (config.isProduction) headers['strict-transport-security'] = HSTS;
  for (const name of Object.keys(headers)) {
    if (name !== 'x-content-type-options' && existing(name) !== undefined) delete headers[name];
  }
  return headers;
}
