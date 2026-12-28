import { NextRequest, NextResponse } from 'next/server';
import { realDeps } from '@/lib/support/deps';
import { due, hourly, openMissed, slackReady } from '@/lib/support/flow';
import { findNewlyReachable } from '@/lib/support/retry-missing';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store'; // without this Next.js may answer a repeated read, or a repeated write, from its own store
export const maxDuration = 300;

// Works the VIP credit cases in Slack once an hour. It is called every ten minutes, so the first run comes
// soon after Slack access is given; in between it does nothing. While support_config.enabled is false, or the Slack
// app lacks a permission or is not in the channel, it only notes that.
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get('authorization') !== `Bearer ${secret}`) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const deps = realDeps(), cfg = await deps.config();
  if (cfg.enabled && !due(cfg, Date.now())) return NextResponse.json({ status: 'not due' });
  let ready = false;
  try { const check = await deps.slack.check(cfg.channels); ready = slackReady(check, cfg.channels); await deps.setConfig({ slack_check: { ...check, ready } }); } catch (e) { await deps.setConfig({ slack_check: { at: new Date().toISOString(), error: String((e as any).data?.error ?? 'failed') } }); }
  if (!cfg.enabled || !ready) return NextResponse.json({ status: cfg.enabled ? 'waiting for Slack access' : 'off' });
  const did = await hourly(deps);
  await deps.setConfig({ worked_at: new Date().toISOString() });
  const opened = new Date().getUTCHours() === 7 ? await openMissed(deps, findNewlyReachable) : 0; // once a day, and only while retry_missing is on
  return NextResponse.json({ ...did, opened });
}
