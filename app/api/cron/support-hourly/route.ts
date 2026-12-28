import { NextRequest, NextResponse } from 'next/server';
import { realDeps } from '@/lib/support/deps';
import { hourly, openMissed } from '@/lib/support/flow';
import { findNewlyReachable } from '@/lib/support/retry-missing';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

// Works the VIP credit cases in Slack once an hour. While support_config.enabled is false it only
// notes what the Slack app may do, so a missing permission shows before anything is switched on.
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get('authorization') !== `Bearer ${secret}`) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const deps = realDeps(), cfg = await deps.config();
  try { await deps.setConfig({ slack_check: await deps.slack.check(cfg.channels) }); } catch (e) { await deps.setConfig({ slack_check: { at: new Date().toISOString(), error: String((e as any).data?.error ?? 'failed') } }); }
  const did = await hourly(deps);
  const opened = new Date().getUTCHours() === 7 ? await openMissed(deps, findNewlyReachable) : 0; // once a day, and only while retry_missing is on
  return NextResponse.json({ ...did, opened });
}
