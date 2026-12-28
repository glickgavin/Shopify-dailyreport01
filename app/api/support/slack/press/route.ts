import { NextRequest, NextResponse } from 'next/server';
import { afterwards, fromSlack } from '@/lib/support/slack';
import { realDeps } from '@/lib/support/deps';
import { press, saveEdit } from '@/lib/support/flow';

export const runtime = 'nodejs';
export const maxDuration = 120;

// Button presses and the saved email form. Who pressed comes from Slack's signed request.
export async function POST(req: NextRequest) {
  const raw = await req.text();
  if (!fromSlack(raw, req.headers)) return NextResponse.json({ error: 'not signed by Slack' }, { status: 401 });
  const p = JSON.parse(new URLSearchParams(raw).get('payload') ?? '{}'), deps = realDeps();
  if (p.type === 'view_submission' && p.view?.callback_id === 'support_edit') {
    const wrong = await saveEdit(deps, { meta: p.view.private_metadata, text: p.view.state?.values?.reply?.text?.value ?? '', user: p.user.id });
    return wrong ? NextResponse.json({ response_action: 'errors', errors: { reply: wrong } }) : new NextResponse(null, { status: 200 });
  }
  const a = p.type === 'block_actions' && p.actions?.[0];
  if (a && String(a.action_id).startsWith('support_') && p.channel?.id) {
    await afterwards(press(deps, { action: a.action_id, value: String(a.value ?? ''), user: p.user.id, channel: p.channel.id, trigger: p.trigger_id }));
  }
  return new NextResponse(null, { status: 200 });
}
