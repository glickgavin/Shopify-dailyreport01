import { NextRequest, NextResponse } from 'next/server';
import { realDeps } from '@/lib/support/deps';
import { hourly, openMissed, rehearse, slackReady } from '@/lib/support/flow';
import { findNewlyReachable } from '@/lib/support/retry-missing';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

// Works the VIP credit cases in Slack once an hour. While support_config.enabled is false, or the Slack
// app lacks a permission or is not in the channel, it only notes that and rehearses waiting cases.
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get('authorization') !== `Bearer ${secret}`) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const deps = realDeps(), cfg = await deps.config();
  let ready = false;
  try { const check = await deps.slack.check(cfg.channels); ready = slackReady(check, cfg.channels); await deps.setConfig({ slack_check: { ...check, ready } }); } catch (e) { await deps.setConfig({ slack_check: { at: new Date().toISOString(), error: String((e as any).data?.error ?? 'failed') } }); }
  if (!cfg.enabled || !ready) return NextResponse.json({ status: cfg.enabled ? 'waiting for Slack access' : 'off', rehearsed: await rehearse(deps) });
  const did = await hourly(deps);
  const opened = new Date().getUTCHours() === 7 ? await openMissed(deps, findNewlyReachable) : 0; // once a day, and only while retry_missing is on
  return NextResponse.json({ ...did, opened });
}
