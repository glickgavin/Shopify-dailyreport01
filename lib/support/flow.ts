import { createHash } from 'crypto';
import type { Case, Config, Deps, Plan, Talk } from './types';
import { anyQuestions, showRules, subject } from './any';
import { blockedMessage, creditMessage, emailMessage, esc, findings, settleMessage } from './card';

// From a question in Slack to an approved credit and email. Each has its own message and its own ✅;
// nothing changes in Shopify and nothing is sent without one. The database functions decide who goes
// first, so repeated runs and two threads about one customer cannot do anything twice.

const Desk = require('./engine.js');
const usd: (c: number) => string = Desk.usd;

/** The one customer email in a question about missing credit, or null when the message is not one. Price and membership questions are left to people. */
export function question(text: string): string | null {
  const plain = text.replace(/<mailto:([^|>]+)(\|[^>]*)?>/g, ' $1 ');
  const mails = Array.from(new Set((plain.match(/[a-z0-9][a-z0-9._%+-]*@[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi) ?? []).map((m) => m.toLowerCase().replace(/\.+$/, ''))))
    .filter((m) => !/@(storyboards\.io|magicportraits\.\w+)$/.test(m));
  return mails.length === 1 && /cred[ie]?t(?!\s*card)|balance/i.test(plain) ? mails[0] : null;
}
/** An order number in the message, or null when there is none or more than one. */
export function orderIn(text: string): string | null {
  const plain = text.replace(/<[^>]*>/g, ' ').replace(/\S+@\S+|https?:\S+/g, ' ');
  const found = Array.from(new Set(Array.from(plain.matchAll(/(?<![\d$.,+-])#?(\d{6})(?![\d.,-]*\d)/g), (m) => m[1])));
  return found.length === 1 ? found[0] : null;
}
/** People mistype emails. When the message also names an order, the order's own email decides, and the thread says so. */
async function whose(d: Deps, email: string, text: string): Promise<{ email: string; note: string }> {
  const order = orderIn(text);
  if (!order) return { email, note: '' };
  try {
    const real = (await d.shopify.orderEmail(order))?.toLowerCase();
    if (!real || real === email) return { email, note: '' };
    return { email: real, note: `The email in the question does not match order ${order}. That order is under ${esc(real)}, so I am checking that one.` };
  } catch { return { email, note: `I could not look up order ${order}, so please check that it belongs to ${esc(email)}.` }; }
}

export async function makePlan(d: Deps, email: string, seen?: Case['seen']): Promise<Plan> {
  const facts = await d.read(email), noMail = facts.gaps.includes('Intercom');
  // Until Intercom is connected, a person can put what the customer wrote on the case.
  if (noMail && seen) { facts.conversations = seen.conversations; facts.gaps = facts.gaps.filter((g: string) => g !== 'Intercom'); }
  const r = Desk.analyse(facts), f = r.facts, c = r.credit;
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
  if (r.missing.length && r.whys[0]?.why !== 'unknown') says.push(`Why it was missed: ${Array.from(new Set(r.whys.map((w: any) => w.text))).join('; ')}.`);
  if (r.flags.includes('active')) says.push('Membership: active.'); else if (r.flags.includes('cancelled')) says.push('Membership: cancelled.');
  const gaps = f.gaps.filter((g: string) => g !== 'Old store mail'); // never readable here; the identity check says what that leaves open
  if (gaps.length) says.push(`Could not read: ${gaps.join(', ')}.`);

  const pending = (f.toolCredits ?? []).some((k: any) => k.state !== 'done');
  if (pending) says.push('A credit approved in another thread is not confirmed yet, so nothing more is proposed here.');

  // The email goes into the customer's own newest conversation, or nowhere.
  const doubts: string[] = c.doubts.filter((x: string) => !c.asks.includes(x));
  const asks: string[] = c.asks.map((x: string) => x.replace('Settle refund or credit first.', 'Approving means credit, not a refund.'));
  if (f.gaps.includes('Intercom')) asks.push('I could not read their emails. Look in Intercom for a complaint or a refund request first.');
  let talk: Talk | null = null;
  const newest = f.conversations.find((x: any) => x.email?.toLowerCase() === f.email);
  if (newest && !noMail) { try { talk = await d.mail.talk(newest.id); } catch { says.push('Could not open their Intercom conversation.'); } }
  if (talk && talk.email.toLowerCase() !== f.email) talk = null;
  const gid = c.to ? String(c.to.id).replace(/\D/g, '') : '';
  if (talk && gid && /^\d+$/.test(talk.shopifyId) && talk.shopifyId !== gid) doubts.push('Intercom links this conversation to a different Shopify customer.');

  const plan: Omit<Plan, 'print'> = {
    customerId: c.to?.id ?? null, name: f.name || '', email: f.email, to: c.to?.email ?? '', emails: f.emails, cents: c.cents, reason: c.reason, lines: c.lines,
    missing: r.missing.map((p: any) => ({ source: p.source, date: p.date, cents: p.cents })), old: !!r.old, block: c.cents ? c.block : '', doubts: c.cents ? doubts : [], asks: c.cents ? asks : [], findings: says,
    points: r.who.points.map((p: any) => ({ state: p.state, safe: p.safe })), reply: pending ? '' : r.customerDraft, replyTo: talk?.email ?? '', conversationId: talk?.id ?? '', customerWroteAt: talk?.customerWroteAt ?? 0,
  };
  // What an approval stands for. If any of it differs at the press, the press does nothing.
  const print = createHash('sha256').update(JSON.stringify([plan.customerId, plan.to, plan.email, plan.cents, plan.missing, plan.block, plan.doubts, plan.asks, r.moves.length, plan.conversationId])).digest('hex');
  return { ...plan, print };
}

const say = (d: Deps, c: Case, t: string) => d.slack.post(c.channel, c.thread_ts, t);

/** Posts what can be approved now, and remembers which message each ✅ belongs to. */
async function offer(d: Deps, c: Case) {
  const p = c.plan!, { approvers, live } = await d.config();
  const post = (m: { text: string; blocks: unknown[] }) => d.slack.post(c.channel, c.thread_ts, m.text, m.blocks);
  if (c.credit_state === 'proposed') {
    if (p.block) { await post(blockedMessage(p)); return; }
    if (p.doubts.length && !c.settled_by) return d.store.set(c.id, { settle_ts: await post(settleMessage(p, approvers, live)) });
    await d.store.set(c.id, { credit_ts: await post(creditMessage(p, approvers, live)) });
  }
  if (c.reply_state === 'proposed') await d.store.set(c.id, { reply_ts: await post(emailMessage(p, live)) });
}

/** New findings go in as new messages. A ✅ on the older ones no longer counts, and they say so. */
async function show(d: Deps, c: Case, plan: Plan, why: string) {
  const next = await d.store.rpc<Case>('support_save_plan', { p_case: c.id, p_plan: plan, p_why: why });
  await retire(d, c);
  const f = findings(plan);
  await d.slack.post(c.channel, c.thread_ts, f.text, f.blocks);
  await offer(d, next);
}
async function retire(d: Deps, c: Case) {
  const t = 'Replaced by a newer message below. A ✅ here does nothing.';
  for (const ts of [c.settle_ts, c.credit_ts, c.reply_ts]) if (ts) await d.slack.update(c.channel, ts, t, [{ type: 'context', elements: [{ type: 'mrkdwn', text: t }] }]);
}

export async function answer(d: Deps, c: Case) {
  await d.store.set(c.id, { status: 'reading', attempts: c.attempts + 1 });
  try { await show(d, c, await makePlan(d, c.email, c.seen), 'proposed'); } catch (e) {
    console.error(`[support] ${c.id} read failed: ${(e as Error).message}`);
    if (c.attempts + 1 < 3) return; // the next run tries again
    await d.store.set(c.id, { status: 'failed' });
    await say(d, c, 'I could not finish checking this customer, so nothing is proposed. Please check them by hand, or ask again in a new message.');
  }
}

/** Customers the credit job missed who now have a Shopify account. Each becomes a case to approve; nothing is added here. */
export async function openMissed(d: Deps, found: () => Promise<{ email: string }[]>, most = 3): Promise<number> {
  const cfg = await d.config(), channel = cfg.channels[0];
  if (!cfg.enabled || !cfg.retry_missing || !channel) return 0;
  let n = 0;
  for (const { email } of await found()) {
    if (n >= most) break;
    if (await d.store.asked(email)) continue;
    const ts = await d.slack.post(channel, null, `${esc(email)} paid for VIP before they had a Shopify account, and has one now. I am checking what is due.`);
    const c = await d.store.open({ channel, thread_ts: ts, email, asked_by: 'tool' });
    if (c) { n++; await answer(d, c); }
  }
  return n;
}

/** Acts on the ✅ of a named approver, on the exact message it was put on. Anybody else's, and any other emoji, does nothing. */
async function act(d: Deps, c: Case, cfg: Config) {
  const p = c.plan!, marks = await d.slack.marks(c.channel, c.thread_ts);
  const mark = (ts: string | null) => (ts ? marks[ts] : undefined), by = (ts: string | null) => mark(ts)?.by.find((u) => cfg.approvers.includes(u));
  if ([c.settle_ts, c.credit_ts, c.reply_ts].some((ts) => mark(ts)?.edited) && c.reply_state !== 'queued' && c.credit_state !== 'done') {
    await show(d, c, await makePlan(d, c.email, c.seen), 'message was edited');
    await say(d, c, 'A message here was changed after I posted it, so its ✅ does not count. The new ones above need a new ✅.');
    return;
  }

  const settler = by(c.settle_ts);
  if (settler && c.credit_state === 'proposed' && !c.settled_by) {
    if (await d.store.rpc<boolean>('support_settle', { p_case: c.id, p_version: c.version, p_by: settler })) {
      await say(d, c, `<@${settler}> checked the open points.`);
      await offer(d, (await d.store.get(c.id))!);
    }
    return;
  }

  const mailer = by(c.reply_ts);
  if (mailer && c.reply_state === 'proposed' && p.conversationId) {
    const got = await d.store.rpc<string>('support_claim_reply', { p_case: c.id, p_version: c.version, p_by: mailer });
    if (got === 'send') await send(d, c.id);
  }

  const payer = by(c.credit_ts);
  if (!payer || c.credit_state !== 'proposed') return;
  // Read everything again now: somebody may have added the credit by hand since.
  const readAt = new Date().toISOString(), now = await makePlan(d, c.email, c.seen);
  if (now.print !== p.print) {
    await show(d, c, now, 'changed at approval');
    await say(d, c, 'Something changed since the first check, so the credit was not added. The new figures are above and need a new ✅.');
    return;
  }
  const got = await d.store.rpc<string>('support_claim_credit', { p_case: c.id, p_version: c.version, p_by: payer, p_read: readAt });
  if (got !== 'ok') { console.log(`[support] ${c.id} credit waits: ${got}`); return; } // tried again on the next run
  const out = await d.shopify.credit(p.customerId!, p.cents);
  await settleCredit(d, c.id, out.state === 'refused' ? out.detail : null);
}

/** Reads Shopify itself for the credit. Only what Shopify shows counts as done, and only then does the email go. */
async function settleCredit(d: Deps, id: string, refused: string | null) {
  const c = (await d.store.get(id))!, p = c.plan!, finish = (state: string, ref: string | null, detail: string | null) => d.store.rpc('support_finish_credit', { p_case: id, p_state: state, p_ref: ref, p_detail: detail });
  if (refused !== null) {
    await finish('refused', null, refused);
    await say(d, c, `Shopify did not add the ${usd(p.cents)} for ${p.to}, so nothing changed and no email went out. Its reason: ${refused.replace(/[<>&]/g, ' ').slice(0, 200)}. Ask again in a new message to try afresh.`);
    return;
  }
  let seen: { id: string; cents: number }[] | null = null;
  try { seen = (await d.shopify.creditsSince(p.customerId!, c.credit_at!)).filter((x) => x.cents === p.cents); } catch (e) { console.error(`[support] ${id} confirm failed: ${(e as Error).message}`); }
  // Shopify adds credit at once, so one that is still absent after ten minutes was never added.
  if (seen?.length === 0 && Date.now() - new Date(c.credit_at!).getTime() > 10 * 60_000) {
    await finish('refused', null, 'not in Shopify after ten minutes');
    await say(d, c, `Shopify shows no ${usd(p.cents)} credit for ${p.to}, so it was not added and no email went out. I am checking again.`);
    await show(d, (await d.store.get(id))!, await makePlan(d, c.email, c.seen), 'not added, proposed again');
    return;
  }
  if (seen?.length === 1) {
    await finish('done', seen[0].id, null);
    await say(d, c, `Done: ${usd(p.cents)} in store credit is in Shopify for ${p.to}. Approved by <@${c.credit_by}>.${p.reply && !p.conversationId ? ' The email above can go out by hand now.' : ''}`);
    if (await d.store.rpc<string>('support_claim_reply', { p_case: id, p_version: c.version, p_by: null }) === 'send') await send(d, id);
    return;
  }
  await finish('unsure', null, seen ? `${seen.length} matching credits seen` : 'Shopify could not be read');
  if (c.credit_state === 'unsure') return; // already said
  await say(d, c, seen && seen.length > 1
    ? `Shopify shows ${usd(p.cents)} added ${seen.length} times for ${p.to}. No email went out. Please check the customer in Shopify.`
    : `Shopify has not confirmed the ${usd(p.cents)} for ${p.to}. I have not tried again and no email went out. I will look again in an hour, so please do not add it by hand.`);
}

const plain = (s: string) => s.replace(/<[^>]+>/g, ' ').replace(/&[a-z#0-9]+;/gi, ' ').replace(/[\s!-\/:-@\[-`{-~\u2010-\u2027]+/g, '').toLowerCase();

/** Sends the approved email once, into the customer's own conversation, unless they have written again since. */
async function send(d: Deps, id: string) {
  const c = (await d.store.get(id))!, p = c.plan!;
  const stop = async (why: string, seen?: number) => {
    await d.store.rpc('support_finish_reply', { p_case: id, p_state: 'proposed', p_ref: null, p_detail: why });
    if (seen) await d.store.rpc('support_edit_reply', { p_case: id, p_version: c.version, p_text: p.reply, p_seen: seen, p_by: null });
    const n = (await d.store.get(id))!;
    await say(d, c, why);
    if (n.reply_ts) await retire(d, { ...n, settle_ts: null, credit_ts: null });
    const m = emailMessage(n.plan!, true);
    await d.store.set(id, { reply_ts: await d.slack.post(c.channel, c.thread_ts, m.text, m.blocks) });
  };
  let talk: Talk;
  try { talk = await d.mail.talk(p.conversationId); } catch { return stop('I could not open their Intercom conversation, so the email was not sent. It needs a new ✅ to try again.'); }
  if (talk.email.toLowerCase() !== p.replyTo.toLowerCase()) {
    await d.store.rpc('support_finish_reply', { p_case: id, p_state: 'refused', p_ref: null, p_detail: 'conversation belongs to another address' });
    await say(d, c, 'The conversation now belongs to a different email address, so nothing was sent. Please send this one by hand.');
    return;
  }
  if (talk.customerWroteAt > p.customerWroteAt) return stop('The customer has written again since this email was proposed, so it was not sent. Please read their message. If the email below still fits, it needs a new ✅.', talk.customerWroteAt);
  const out = await d.mail.reply(p.conversationId, p.reply);
  if (out.state === 'refused') {
    await d.store.rpc('support_finish_reply', { p_case: id, p_state: 'refused', p_ref: null, p_detail: out.detail });
    await say(d, c, `Intercom did not send the email to ${p.replyTo}. Nothing went out, so please send it by hand.`);
    return;
  }
  return settleReply(d, id);
}

async function settleReply(d: Deps, id: string) {
  const c = (await d.store.get(id))!, p = c.plan!, since = new Date(c.reply_at!).getTime() / 1000 - 60;
  let ref: string | null = null;
  try { ref = (await d.mail.talk(p.conversationId)).replies.find((r) => r.at >= since && plain(r.text) === plain(esc(p.reply)))?.id ?? null; } catch (e) { console.error(`[support] ${id} email confirm failed: ${(e as Error).message}`); }
  await d.store.rpc('support_finish_reply', { p_case: id, p_state: ref ? 'sent' : 'unsure', p_ref: ref, p_detail: ref ? null : 'not seen in the conversation' });
  if (!ref && c.reply_state === 'unsure') return;
  await say(d, c, ref ? `Done: the email to ${p.replyTo} was sent from Intercom. Approved by <@${c.reply_by}>.` : `Intercom has not confirmed the email to ${p.replyTo}. I have not sent it again. Please check the conversation first.`);
}

/** What the Slack app needs before a run: to post, to read reactions, and to have read each channel as a member just now. */
export function slackReady(check: Record<string, any>, channels: string[]): boolean {
  return channels.length > 0 && ['chat:write', 'reactions:read'].every((s) => check.may?.includes(s)) && channels.every((c) => check.inside?.[c] === true);
}

/** Once an hour, give or take the ten minutes between calls. */
export const due = (cfg: Config, now: number) => !cfg.worked_at || now - new Date(cfg.worked_at).getTime() > 55 * 60_000;

/** Reads a waiting case and records what would be posted. Posts nothing and changes nothing outside the record. */
export async function rehearse(d: Deps): Promise<number> {
  let n = 0;
  for (const c of await d.store.fresh()) {
    try { await d.store.note(c.id, 'rehearsed', await makePlan(d, c.email, c.seen)); n++; } catch (e) { await d.store.note(c.id, 'rehearsal failed', { why: (e as Error).message.slice(0, 300) }); }
  }
  return n;
}

/**
 * One hourly run: read new questions, answer them, confirm anything left half done, then act on each ✅.
 * A credit or an email is started once and afterwards only looked for, never repeated.
 */
export async function hourly(d: Deps): Promise<Record<string, number | string>> {
  const cfg = await d.config();
  if (!cfg.enabled || !cfg.channels.length) return { status: 'off' };
  if (!(await d.store.rpc<boolean>('support_start_run', {}))) return { status: 'already running' };
  const any = cfg.answer_any && d.desk.ready();
  const did: Record<string, number> = { asked: 0, answered: 0, confirmed: 0, looked: 0, failed: 0 };
  const each = async (cases: Case[], f: (c: Case) => Promise<unknown>) => {
    for (const c of cases) try { await f(c); } catch (e) { did.failed++; console.error(`[support] ${c.id}: ${(e as Error).message}`); }
  };
  try {
    let newest = cfg.seen_ts ?? `${Math.floor(Date.now() / 1000)}.000000`; // the first run starts from now, not from old questions
    if (cfg.seen_ts) for (const channel of cfg.channels) for (const m of await d.slack.questions(channel, cfg.seen_ts)) {
      const email = question(m.text);
      if (email) {
        const who = await whose(d, email, m.text), c = await d.store.open({ channel, thread_ts: m.ts, email: who.email, asked_by: m.user });
        if (c) { did.asked++; if (who.note) await say(d, c, who.note); }
      } else if (any) {
        const about = subject(m.text);
        if (cfg.approvers.includes(m.user) && /^\s*(show|list)( the| all)?( saved)? rules\W*$/i.test(m.text)) await showRules(d, channel, m.ts);
        else if (about && await d.desk.openQuestion({ channel, thread_ts: m.ts, asked_by: m.user, words: m.text.slice(0, 4000), ...about })) did.asked++;
      }
      if (Number(m.ts) > Number(newest)) newest = m.ts;
    }
    await d.setConfig({ seen_ts: newest });
    const waiting = await d.store.waiting(); // before answering, so a new message is not looked at in the same run
    await each(await d.store.halfway(), async (c) => {
      did.confirmed++;
      if (['adding', 'unsure'].includes(c.credit_state)) return settleCredit(d, c.id, null);
      if (['sending', 'unsure'].includes(c.reply_state)) return settleReply(d, c.id);
      if (await d.store.rpc<string>('support_claim_reply', { p_case: c.id, p_version: c.version, p_by: null }) === 'send') return send(d, c.id);
    });
    if (cfg.live) await each(waiting, async (c) => { did.looked++; await act(d, c, cfg); });
    await each(await d.store.fresh(), async (c) => { did.answered++; await answer(d, c); });
    if (any) for (const [k, n] of Object.entries(await anyQuestions(d, cfg))) did[k] = (did[k] ?? 0) + n;
  } finally { await d.setConfig({ run_at: null }); }
  return did;
}
