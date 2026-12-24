import type { AdminUsage } from '../types.js';

export interface RenderKey {
  apiKey: string;
  serviceId: string;
}
export interface RenderUsage {
  state: AdminUsage['render'];
  /** bytes sent by UTC day */
  days: Map<string, number>;
}

const DAY_MS = 86_400_000;
/** Render keeps 7 days on the free plan; today and the 5 days before it are always whole */
const DAYS_BACK = 5;
const UNIT: Record<string, number> = { b: 1, bytes: 1, kb: 1e3, mb: 1e6, gb: 1e9 };

interface Series {
  labels?: { field?: string; value?: string }[];
  values?: { timestamp?: string; value?: number }[];
  unit?: string;
}

/** hourly points added up by day; only the series with every kind of traffic */
export function sumByDay(body: unknown): Map<string, number> {
  const days = new Map<string, number>();
  if (!Array.isArray(body)) throw new Error('unexpected answer');
  for (const s of body as Series[]) {
    if (s.labels?.find((l) => l.field === 'trafficSource')?.value !== 'total') continue;
    const unit = UNIT[(s.unit ?? 'GB').toLowerCase()];
    if (!unit) throw new Error('unexpected unit');
    for (const v of s.values ?? []) {
      const day = String(v.timestamp).slice(0, 10);
      if (/^\d{4}-\d\d-\d\d$/.test(day) && Number.isFinite(v.value)) days.set(day, (days.get(day) ?? 0) + Number(v.value) * unit);
    }
  }
  return days;
}

/** data sent out over the last days, from Render's API; never throws and never logs the key */
export async function readRenderUsage(key: RenderKey | null, now = Date.now(), get: typeof fetch = fetch): Promise<RenderUsage> {
  if (!key?.apiKey || !key.serviceId) return { state: 'missing', days: new Map() };
  const start = new Date((Math.floor(now / DAY_MS) - DAYS_BACK) * DAY_MS).toISOString();
  const q = new URLSearchParams({ resource: key.serviceId, startTime: start, endTime: new Date(now).toISOString() });
  try {
    const res = await get(`https://api.render.com/v1/metrics/bandwidth-sources?${q}`, { headers: { Authorization: `Bearer ${key.apiKey}`, Accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
    if (res.status === 401 || res.status === 403) return { state: 'refused', days: new Map() };
    if (!res.ok) throw new Error(`status ${res.status}`);
    return { state: 'ok', days: sumByDay(await res.json()) };
  } catch (err) {
    console.warn('[usage] could not read Render:', (err as Error).message);
    return { state: 'failed', days: new Map() };
  }
}
