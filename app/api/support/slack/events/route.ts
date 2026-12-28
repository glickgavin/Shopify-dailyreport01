import { NextRequest, NextResponse } from 'next/server';
import { afterwards, fromSlack } from '@/lib/support/slack';
import { channels, realDeps } from '@/lib/support/deps';
import { answer, receive } from '@/lib/support/flow';

export const runtime = 'nodejs';
export const maxDuration = 120;

// A new question in the support channel starts a case. Replies, edits and bots are ignored.
export async function POST(req: NextRequest) {
  const raw = await req.text();
  if (!fromSlack(raw, req.headers)) return NextResponse.json({ error: 'not signed by Slack' }, { status: 401 });
  const body = JSON.parse(raw), e = body.event ?? {};
  if (body.type === 'url_verification') return NextResponse.json({ challenge: body.challenge });
  const isQuestion = e.type === 'message' && !e.subtype && !e.bot_id && e.user && e.ts && (!e.thread_ts || e.thread_ts === e.ts) && channels().includes(e.channel);
  if (!isQuestion) return NextResponse.json({ ok: true });
  const deps = realDeps(), id = await receive(deps, { channel: e.channel, ts: e.ts, user: e.user, text: String(e.text ?? '') });
  if (id) await afterwards(answer(deps, id));
  return NextResponse.json({ ok: true });
}
