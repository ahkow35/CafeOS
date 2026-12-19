'use client';

import { useCallback, useEffect, useState } from 'react';
import type { LeaveSummary } from '@/lib/leaveBalance';

export interface LeaveFiguresReply {
  figures: LeaveSummary;
  range: { min: string; max: string };
  today: string;
}

/**
 * The signed-in person's own leave figures for a request starting on `date` (today when empty), from the server,
 * which is also what the submit checks against. A late reply for an older date is dropped, never shown.
 * `date` is the date the figures answer for, so callers can tell when what is on screen is for a different date.
 */
export function useLeaveFigures(date: string) {
  const [data, setData] = useState<(LeaveFiguresReply & { forDate: string }) | null>(null);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/api/leave-figures${date ? `?date=${encodeURIComponent(date)}` : ''}`);
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(typeof body?.error === 'string' ? body.error : `Request failed (${res.status})`);
        if (!cancelled) { setData({ ...(body as LeaveFiguresReply), forDate: date }); setError(''); }
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : 'Could not load your leave figures');
      }
    })();
    return () => { cancelled = true; };
  }, [date, tick]);

  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { data, error, reload };
}

/** "5 days, until 31 Mar 2027": how carried days are described. */
export function carriedText(days: number, expiresOn: string | null): string {
  const d = `${days} carried day${days === 1 ? '' : 's'}`;
  if (!expiresOn) return d;
  const label = new Date(`${expiresOn}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  return `${d}, use by ${label}`;
}
