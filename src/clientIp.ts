import type { IncomingHttpHeaders } from 'node:http';

/** the caller's network address: Cloudflare's header on Render, else the last proxy hop (earlier ones can be forged) */
export function clientIpOf(headers: IncomingHttpHeaders, fallback: string): string {
  const cf = headers['cf-connecting-ip'];
  if (typeof cf === 'string' && cf.trim()) return cf.trim();
  const xff = Array.isArray(headers['x-forwarded-for']) ? headers['x-forwarded-for'].join(',') : (headers['x-forwarded-for'] ?? '');
  return xff.split(',').map((s) => s.trim()).filter(Boolean).pop() || fallback;
}
