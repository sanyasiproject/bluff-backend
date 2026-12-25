import type { IncomingHttpHeaders } from 'node:http';

/** one home or phone network on IPv6 is a /64 with endless addresses: they count as one; IPv4 (also written inside IPv6) stays whole */
export function networkOf(ip: string): string {
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (v4) return v4[1];
  if (!ip.includes(':')) return ip;
  const [head, tail = ''] = ip.split('%')[0].toLowerCase().split('::');
  const first = head ? head.split(':') : [];
  const last = tail ? tail.split(':') : [];
  const full = ip.includes('::') ? [...first, ...Array<string>(Math.max(0, 8 - first.length - last.length)).fill('0'), ...last] : first;
  return `${full.slice(0, 4).map((h) => h.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

/** the caller's network address: Cloudflare's header on Render, else the last proxy hop (earlier ones can be forged) */
export function clientIpOf(headers: IncomingHttpHeaders, fallback: string): string {
  const cf = headers['cf-connecting-ip'];
  if (typeof cf === 'string' && cf.trim()) return networkOf(cf.trim());
  const xff = Array.isArray(headers['x-forwarded-for']) ? headers['x-forwarded-for'].join(',') : (headers['x-forwarded-for'] ?? '');
  return networkOf(xff.split(',').map((s) => s.trim()).filter(Boolean).pop() || fallback);
}
