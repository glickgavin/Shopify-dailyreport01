import { createHash } from 'crypto';
import type { Case, Deps, Plan, Talk } from './types';
import { card, editForm, esc, findings } from './card';

// From a question in Slack to an approved credit and email. Two separate approvals; nothing
// changes in Shopify and nothing is sent without one. The database functions decide who goes
// first, so repeated presses, repeated Slack events and two threads cannot do anything twice.

const Desk = require('./engine.js');
const usd: (c: number) => string = Desk.usd;

/** The one customer email in a VIP question, or null when the message is not one. */
export function question(text: string): string | null {
  const plain = text.replace(/<mailto:([^|>]+)(\|[^>]*)?>/g, ' $1 ');
  const mails = Array.from(new Set((plain.match(/[a-z0-9][a-z0-9._%+-]*@[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi) ?? []).map((m) => m.toLowerCase().replace(/\.+$/, ''))))
    .filter((m) => !/@(storyboards\.io|magicportraits\.\w+)$/.test(m));
  return mails.length === 1 && /\bvip\b|credit|credt|member|subscri|charged|payment/i.test(plain) ? mails[0] : null;
}

export async function makePlan(d: Deps, email: string): Promise<Plan> {
  const r = Desk.analyse(await d.read(email)), f = r.facts, c = r.credit;
  const by = (s: string) => r.paid.filter((p: any) => p.source === s);
  const paidIn = ['Stripe', 'PayPal', 'Shopify'].filter((s) => by(s).length).map((s) => `${by(s).length} on ${s}`).join(', ');
  const says: string[] = [];
  if (r.paid.length) says.push(`Paid: ${r.paid.length} VIP payment${r.paid.length === 1 ? '' : 's'}, ${usd(r.total)}, ${r.span} (${paidIn}).`);
  else says.push(r.headline + '.');
  if (r.paid.length) {
    const sum = (a: any[]) => a.reduce((n, p) => n + p.net, 0), moved = r.paid.filter((p: any) => p.state === 'moved'), back = r.paid.filter((p: any) => p.refunded);
    says.push(`Became store credit: ${r.credited.length ? `${r.credited.length} payment${r.credited.length === 1 ? '' : 's'}, ${usd(sum(r.credited))}` : 'none'}.`);
    if (moved.length) says.push(`Settled in the move from the old credit system: ${moved.length} payment${moved.length === 1 ? '' : 's'}.`);
    if (back.length) says.push(`Refunded: ${usd(back.reduce((n: number, p: any) => n + p.refunded, 0))}.`);
  }
  if (r.missing.length && r.whys[0]?.why !== 'unknown') says.push(`Why it was missed: ${r.whys.map((w: any) => w.text).join('; ')}.`);
  if (r.flags.includes('active')) says.push('Membership: active.'); else if (r.flags.includes('cancelled')) says.push('Membership: cancelled.');
  if (f.gaps.length) says.push(`Could not read: ${f.gaps.join(', ')}.`);

  const pending = (f.toolCredits ?? []).some((k: any) => k.state !== 'done');
  if (pending) says.push('A credit approved in another thread is not confirmed yet, so nothing more is proposed here.');

  // The email goes into the customer's own newest conversation, or nowhere.
  const doubts: string[] = [...c.doubts];
  let talk: Talk | null = null;
  const newest = f.conversations.find((x: any) => x.email?.toLowerCase() === f.email);
  if (newest) { try { talk = await d.mail.talk(newest.id); } catch { says.push('Could not open their Intercom conversation.'); } }
  if (talk && talk.email.toLowerCase() !== f.email) talk = null;
  const gid = c.to ? String(c.to.id).replace(/\D/g, '') : '';
  if (talk && gid && /^\d+$/.test(talk.shopifyId) && talk.shopifyId !== gid) doubts.push('Intercom links this conversation to a different Shopify customer.');

  const plan: Omit<Plan, 'print'> = {
    customerId: c.to?.id ?? null, name: f.name || '', email: f.email, to: c.to?.email ?? '', emails: f.emails, cents: c.cents, reason: c.reason, lines: c.lines,
    missing: r.missing.map((p: any) => ({ source: p.source, date: p.date, cents: p.cents })), old: !!r.old, block: c.cents ? c.block : '', doubts: c.cents ? doubts : [], findings: says,
    points: r.who.points.map((p: any) => ({ state: p.state, safe: p.safe })), reply: pending ? '' : r.customerDraft, replyTo: talk?.email ?? '', conversationId: talk?.id ?? '', customerWroteAt: talk?.customerWroteAt ?? 0,
  };
  // What an approval stands for. If any of it differs at the press, the press does nothing.
  const print = createHash('sha256').update(JSON.stringify([plan.customerId, plan.to, plan.email, plan.cents, plan.missing, plan.block, plan.doubts, r.moves.length, plan.conversationId])).digest('hex');
  return { ...plan, print };
}

async function draw(d: Deps, c: Case) {
  const { live } = await d.config(), m = card(c, live);
  if (c.card_ts) return d.slack.update(c.channel, c.card_ts, m.text, m.blocks);
  await d.store.set(c.id, { card_ts: await d.slack.post(c.channel, c.thread_ts, m.text, m.blocks) });
}
async function redraw(d: Deps, id: string) { const c = await d.store.get(id); if (c?.plan) await draw(d, c); return c; }
const say = (d: Deps, c: Case, t: string) => d.slack.post(c.channel, c.thread_ts, t);

/** New findings go in as a new message; the older card is closed so only one can be pressed. */
async function show(d: Deps, c: Case, plan: Plan, why: string) {
  const old = c.card_ts, next = await d.store.rpc<Case>('support_save_plan', { p_case: c.id, p_plan: plan, p_why: why });
  if (old) await d.slack.update(c.channel, old, 'Replaced by a newer check below.', [{ type: 'context', elements: [{ type: 'mrkdwn', text: 'Replaced by a newer check below.' }] }]);
  const f = findings(plan);
  await d.slack.post(c.channel, c.thread_ts, f.text, f.blocks);
  await draw(d, { ...next, card_ts: null });
}

/** Records the question. Answers false when this thread already has a case, or the tool is off. */
export async function receive(d: Deps, m: { channel: string; ts: string; user: string; text: string }): Promise<string | null> {
  const email = question(m.text);
  if (!email || !(await d.config()).enabled) return null;
  return (await d.store.open({ channel: m.channel, thread_ts: m.ts, email, asked_by: m.user }))?.id ?? null;
}

/** Customers the credit job missed who now have a Shopify account. Each becomes a case to approve; nothing is added here. */
export async function openMissed(d: Deps, channel: string, found: () => Promise<{ email: string }[]>, most = 3): Promise<number> {
  const cfg = await d.config();
  if (!cfg.enabled || !cfg.retry_missing || !channel) return 0;
  let n = 0;
  for (const { email } of await found()) {
    if (n >= most) break;
    if (await d.store.asked(email)) continue;
    const ts = await d.slack.post(channel, null, `${esc(email)} paid for VIP before they had a Shopify account, and has one now. I am checking what is due.`);
    const c = await d.store.open({ channel, thread_ts: ts, email, asked_by: 'tool' });
    if (c) { n++; await answer(d, c.id); }
  }
  return n;
}

export async function answer(d: Deps, id: string) {
  const c = await d.store.startReading(id);
  if (!c) return;
  try { await show(d, c, await makePlan(d, c.email), 'proposed'); } catch (e) {
    console.error(`[support] ${id} read failed: ${(e as Error).message}`);
    await d.store.set(id, { status: 'failed' });
    await say(d, c, 'I could not finish checking this customer, so nothing is proposed. Please check them by hand, or ask again in a new message.');
  }
}

const REFUSED: Record<string, string> = {
  changed: 'This changed since it was shown, so nothing was done. Please look at the newest card.',
  taken: 'This was already approved, so nothing more was done.',
  blocked: 'This cannot be approved as it stands.',
  unsettled: 'The open points have to be settled first.',
  other_case: 'A credit for this customer was just approved in another thread. Nothing more was added.',
  job_running: 'The automatic credit job is working on these payments right now. Please check again in a few minutes.',
  off: 'The tool is switched off, so nothing was done.',
};

export interface Press { action: string; value: string; user: string; channel: string; trigger: string }
export async function press(d: Deps, b: Press) {
  const [id, v] = b.value.split(':'), version = Number(v), c = await d.store.get(id);
  if (!c || !c.plan || c.channel !== b.channel) return;
  const tell = (t: string) => d.slack.only(c.channel, c.thread_ts, b.user, t);
  if (!d.approvers.includes(b.user)) return tell(`Only ${d.approvers.map((u) => `<@${u}>`).join(', ')} can do this.`);
  const { enabled, live } = await d.config();
  if (!enabled) return tell(REFUSED.off);
  if (b.action !== 'support_look' && version !== c.version) { await draw(d, c); return tell(REFUSED.changed); }

  switch (b.action) {
    case 'support_edit': return d.slack.form(b.trigger, editForm(c));
    case 'support_again': {
      if (['adding', 'unsure', 'done'].includes(c.credit_state) || ['sending', 'sent', 'unsure'].includes(c.reply_state)) return tell(REFUSED.taken);
      return show(d, c, await makePlan(d, c.email), 'checked again');
    }
    case 'support_settle': {
      const ok = await d.store.rpc<boolean>('support_settle', { p_case: id, p_version: version, p_by: b.user });
      await redraw(d, id);
      return ok ? undefined : tell(REFUSED.changed);
    }
    case 'support_credit': {
      // Read everything again at the press: somebody may have added the credit by hand.
      const readAt = new Date().toISOString(), now = await makePlan(d, c.email);
      if (now.print !== c.plan.print) {
        await show(d, c, now, 'changed at approval');
        return say(d, c, 'Something changed since the first check, so the credit was not added. The new figures are above and need a new approval.');
      }
      if (!live) return say(d, c, `Practice run: <@${b.user}> approved ${usd(c.plan.cents)} for ${c.plan.to}. Nothing was changed in Shopify.`);
      const got = await d.store.rpc<string>('support_claim_credit', { p_case: id, p_version: version, p_by: b.user, p_read: readAt });
      if (got !== 'ok') { await redraw(d, id); return tell(REFUSED[got] ?? REFUSED.blocked); }
      const mine = (await redraw(d, id))!;
      const out = await d.shopify.credit(mine.plan!.customerId!, mine.plan!.cents);
      if (out.state === 'unsure') await d.store.rpc('support_finish_credit', { p_case: id, p_state: 'unsure', p_ref: null, p_detail: out.detail });
      return settleCredit(d, id, out.state === 'refused' ? out.detail : null);
    }
    case 'support_reply': {
      if (!live) return say(d, c, `Practice run: <@${b.user}> approved the email to ${c.plan.replyTo}. Nothing was sent.`);
      const got = await d.store.rpc<string>('support_claim_reply', { p_case: id, p_version: version, p_by: b.user });
      await redraw(d, id);
      if (got === 'send') return send(d, id);
      return got === 'queued' ? undefined : tell(REFUSED[got] ?? REFUSED.blocked);
    }
    case 'support_look': {
      if (c.credit_state === 'unsure') return settleCredit(d, id, null);
      if (c.reply_state === 'unsure') return settleReply(d, id);
      return tell(REFUSED.taken);
    }
  }
}

/** Reads Shopify itself for the credit. Only what Shopify shows counts as done, and only then does the email go. */
async function settleCredit(d: Deps, id: string, refused: string | null) {
  const c = (await d.store.get(id))!, p = c.plan!;
  if (refused !== null) {
    await d.store.rpc('support_finish_credit', { p_case: id, p_state: 'refused', p_ref: null, p_detail: refused });
    await redraw(d, id);
    return say(d, c, `Shopify did not add the ${usd(p.cents)} for ${p.to}, so nothing changed and no email went out. Its reason: ${refused.replace(/[<>&]/g, ' ').slice(0, 200)}`);
  }
  let seen: { id: string; cents: number }[] | null = null;
  try { seen = (await d.shopify.creditsSince(p.customerId!, c.credit_at!)).filter((x) => x.cents === p.cents); } catch (e) { console.error(`[support] ${id} confirm failed: ${(e as Error).message}`); }
  // Shopify adds credit at once, so one that is still absent after ten minutes was never added.
  if (seen?.length === 0 && Date.now() - new Date(c.credit_at!).getTime() > 10 * 60_000) {
    await d.store.rpc('support_finish_credit', { p_case: id, p_state: 'refused', p_ref: null, p_detail: 'not in Shopify after ten minutes' });
    await redraw(d, id);
    return say(d, c, `Shopify shows no ${usd(p.cents)} credit for ${p.to}, so it was not added and no email went out. Check again to propose it afresh.`);
  }
  if (seen?.length === 1) {
    await d.store.rpc('support_finish_credit', { p_case: id, p_state: 'done', p_ref: seen[0].id, p_detail: null });
    await say(d, c, `Done: ${usd(p.cents)} in store credit is in Shopify for ${p.to}. Approved by <@${c.credit_by}>.`);
    const next = await d.store.rpc<string>('support_claim_reply', { p_case: id, p_version: c.version, p_by: null });
    await redraw(d, id);
    return next === 'send' ? send(d, id) : undefined;
  }
  await d.store.rpc('support_finish_credit', { p_case: id, p_state: 'unsure', p_ref: null, p_detail: seen ? `${seen.length} matching credits seen` : 'Shopify could not be read' });
  await redraw(d, id);
  return say(d, c, seen && seen.length > 1
    ? `Shopify shows ${usd(p.cents)} added ${seen.length} times for ${p.to}. No email went out. Please check the customer in Shopify.`
    : `Shopify has not confirmed the ${usd(p.cents)} for ${p.to}. I have not tried again and no email went out. Please look again in a few minutes before adding anything by hand.`);
}

const plain = (s: string) => s.replace(/<[^>]+>/g, ' ').replace(/&[a-z#0-9]+;/gi, ' ').replace(/[\s!-\/:-@\[-`{-~\u2010-\u2027]+/g, '').toLowerCase();

/** Sends the approved email once, into the customer's own conversation, unless they have written again since. */
async function send(d: Deps, id: string) {
  const c = (await d.store.get(id))!, p = c.plan!;
  const stop = async (why: string, seen?: number) => {
    await d.store.rpc('support_finish_reply', { p_case: id, p_state: 'proposed', p_ref: null, p_detail: why });
    if (seen) await d.store.rpc('support_edit_reply', { p_case: id, p_version: c.version, p_text: p.reply, p_seen: seen, p_by: null });
    await redraw(d, id);
    return say(d, c, why);
  };
  let talk: Talk;
  try { talk = await d.mail.talk(p.conversationId); } catch { return stop('I could not open their Intercom conversation, so the email was not sent. It can be approved again.'); }
  if (talk.email.toLowerCase() !== p.replyTo.toLowerCase()) return stop('The conversation now belongs to a different email address, so nothing was sent.');
  if (talk.customerWroteAt > p.customerWroteAt) return stop('The customer has written again since this email was proposed, so it was not sent. Please read their message, then approve or change the email.', talk.customerWroteAt);
  const out = await d.mail.reply(p.conversationId, p.reply);
  if (out.state === 'refused') {
    await d.store.rpc('support_finish_reply', { p_case: id, p_state: 'refused', p_ref: null, p_detail: out.detail });
    await redraw(d, id);
    return say(d, c, `Intercom did not send the email to ${p.replyTo}. Nothing went out.`);
  }
  if (out.state === 'unsure') await d.store.rpc('support_finish_reply', { p_case: id, p_state: 'unsure', p_ref: null, p_detail: out.detail });
  return settleReply(d, id);
}

async function settleReply(d: Deps, id: string) {
  const c = (await d.store.get(id))!, p = c.plan!, since = new Date(c.reply_at!).getTime() / 1000 - 60;
  let ref: string | null = null;
  try { ref = (await d.mail.talk(p.conversationId)).replies.find((r) => r.at >= since && plain(r.text) === plain(esc(p.reply)))?.id ?? null; } catch (e) { console.error(`[support] ${id} email confirm failed: ${(e as Error).message}`); }
  await d.store.rpc('support_finish_reply', { p_case: id, p_state: ref ? 'sent' : 'unsure', p_ref: ref, p_detail: ref ? null : 'not seen in the conversation' });
  await redraw(d, id);
  return say(d, c, ref ? `Done: the email to ${p.replyTo} was sent from Intercom. Approved by <@${c.reply_by}>.` : `Intercom has not confirmed the email to ${p.replyTo}. I have not sent it again. Please check the conversation first.`);
}

export async function saveEdit(d: Deps, e: { meta: string; text: string; user: string }): Promise<string | null> {
  const [id, v] = e.meta.split(':'), body = e.text.trim();
  if (!d.approvers.includes(e.user)) return 'You cannot change this email.';
  if (!body) return 'The email cannot be empty.';
  const ok = await d.store.rpc<boolean>('support_edit_reply', { p_case: id, p_version: Number(v), p_text: body, p_seen: null, p_by: e.user });
  if (!ok) return 'This changed while you were writing. Copy your text, close this and open it again.';
  await redraw(d, id);
  return null;
}

/** Picks up work a stopped server left half done. It only reads and reports; it never repeats a credit or an email. */
export async function sweep(d: Deps) {
  if (!(await d.config()).enabled) return 0;
  const stuck = await d.store.stuck();
  for (const c of stuck) {
    if (c.status === 'new' || c.status === 'reading') await answer(d, c.id);
    else if (c.credit_state === 'adding') await settleCredit(d, c.id, null);
    else if (c.reply_state === 'sending') await settleReply(d, c.id);
    else if (c.reply_state === 'queued' && c.credit_state === 'done') { if (await d.store.rpc<string>('support_claim_reply', { p_case: c.id, p_version: c.version, p_by: null }) === 'send') await send(d, c.id); }
  }
  return stuck.length;
}
