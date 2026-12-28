import { NextRequest, NextResponse } from 'next/server';
import { channels, realDeps } from '@/lib/support/deps';
import { openMissed, sweep } from '@/lib/support/flow';
import { findNewlyReachable } from '@/lib/support/retry-missing';

export const runtime = 'nodejs';
export const maxDuration = 120;

// Reports on support cases a stopped server left half done. Never repeats a credit or an email.
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get('authorization') !== `Bearer ${secret}`) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const deps = realDeps(), picked_up = await sweep(deps), now = new Date();
  // Once a day, and only while retry_missing is on.
  const opened = now.getUTCHours() === 7 && now.getUTCMinutes() < 5 ? await openMissed(deps, channels()[0] ?? '', findNewlyReachable) : 0;
  return NextResponse.json({ status: 'ok', picked_up, opened });
}
