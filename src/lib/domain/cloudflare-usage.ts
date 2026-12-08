export const cloudflarePlanModes = ['auto', 'free', 'paid'] as const;
export type CloudflarePlanMode = (typeof cloudflarePlanModes)[number];
export type WorkersPlan = Exclude<CloudflarePlanMode, 'auto'>;

export const d1StorageLimit = { free: 500_000_000, paid: 10_000_000_000 };
export const d1FreeLimits = { reads: 5_000_000, writes: 100_000 };
export const r2StandardIncludedBytes = 10_000_000_000;

export function usageLevel(used: number, limit: number) {
  if (used >= limit) return 'limit';
  if (used >= limit * 0.9) return 'critical';
  if (used >= limit * 0.8) return 'warning';
  return 'normal';
}

export type D1RowUsage = { reads: number; writes: number };

export interface CloudflareUsage {
  mode: CloudflarePlanMode;
  plan: WorkersPlan | null;
  checkedAt: string;
  resetsAt: string;
  d1Bytes: number | null;
  d1Account: D1RowUsage | null;
  d1Database: D1RowUsage | null;
  analytics: 'available' | 'unconfigured' | 'unavailable';
  r2: {
    bytes: number;
    measuredAt: string;
    partial: boolean;
    source: 'analytics' | 'binding';
  } | null;
}
