'use client';

import { useCallback, useEffect, useState } from 'react';
import type { LeaveSummary } from '@/lib/leaveBalance';

export interface LeaveFiguresReply {
  figures: LeaveSummary;
  range: { min: string; max: string };
  today: string;
}

/**
 * What to keep on screen when a fetch starts for `date`: a reply is kept only while it answers for that same date and
 * is being reloaded. Moving to another date drops it, so returning to an earlier date never revives its old reply
 * before the fresh one arrives.
 */
export function keepReplyForFetch<T extends { forDate: string }>(prev: T | null, date: string): T | null {
  return prev && prev.forDate === date ? prev : null;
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
  // Moving to another date drops the old reply during render (not in an effect), so no frame shows it for the new date.
  const [seenDate, setSeenDate] = useState(date);
  if (seenDate !== date) {
    setSeenDate(date);
    setData((prev) => keepReplyForFetch(prev, date));
  }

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

/** "5 days, use by 31 Mar 2027": how carried days are described. */
export function carriedText(days: number, expiresOn: string | null): string {
  const d = `${days} day${days === 1 ? '' : 's'}`;
  if (!expiresOn) return d;
  const label = new Date(`${expiresOn}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  return `${d}, use by ${label}`;
}
