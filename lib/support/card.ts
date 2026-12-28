import type { Plan } from './types';

// Words for the Slack thread. The channel has more readers than approvers, so nothing here
// shows an address, a postal code, card digits or another customer's details.

const Desk = require('./engine.js');
const usd: (c: number) => string = Desk.usd;
/** Slack reads <, > and & as markup; a customer's own words must never become a link or a ping. */
export const esc = (s: string) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const text = (t: string) => ({ type: 'section', text: { type: 'mrkdwn', text: t.length > 2990 ? t.slice(0, 2980) + '…' : t } });
const small = (t: string) => ({ type: 'context', elements: [{ type: 'mrkdwn', text: t.slice(0, 1990) }] });
const WORD = { ok: 'Matches', open: 'Check', bad: 'Does not match' } as const;

export function findings(p: Plan): { text: string; blocks: unknown[] } {
  const head = `What I found for ${p.name || p.email}`;
  const blocks: unknown[] = [
    text(`*${esc(head)}*\n${esc(p.email)}`),
    text(p.findings.map((l) => `• ${esc(l)}`).join('\n')),
  ];
  if (p.cents) blocks.push(text(`*How the credit was worked out*\n${p.lines.map((l) => `• ${esc(l.text)}: ${usd(l.cents)}`).join('\n')}\n• *Credit due: ${usd(p.cents)}*`));
  if (p.points.length) blocks.push(text(`*Is it one person?*\n${p.points.map((x) => `• ${WORD[x.state]}: ${esc(x.safe)}`).join('\n')}`));
  return { text: esc(head), blocks };
}

type Message = { text: string; blocks: unknown[] };
const dry = (live: boolean) => (live ? [] : [small('Practice run. A ✅ here changes nothing in Shopify and sends nothing.')]);
const names = (a: string[]) => { const m = a.map((u) => `<@${u}>`); return m.length > 1 ? `${m.slice(0, -1).join(', ')} or ${m[m.length - 1]}` : m[0] ?? 'an approver'; };

/** Something about the customer is open. A ✅ says it was checked; only then is a credit offered. */
export function settleMessage(p: Plan, approvers: string[], live: boolean): Message {
  return { text: `Points to check first for ${esc(p.email)}`, blocks: [...dry(live),
    text(`*Check this before any credit*\n${p.doubts.map((d) => `• ${esc(d)}`).join('\n')}`),
    text(`React with ✅ once you have checked all of it, and I will post the recommendation. ${names(approvers)} can do this.`)] };
}

export function blockedMessage(p: Plan): Message {
  return { text: `No credit can be approved yet for ${esc(p.email)}`, blocks: [text(`*No credit can be approved here yet.* ${esc(p.block)}`)] };
}

export function creditMessage(p: Plan, approvers: string[], live: boolean): Message {
  return { text: `Recommended: add ${usd(p.cents)} store credit for ${esc(p.email)}`, blocks: [...dry(live),
    text(`*Recommendation 1: Shopify credit*\nAdd *${usd(p.cents)}* in store credit to ${esc(p.name || 'this customer')}, ${esc(p.to || p.email)}.\n${esc(p.reason)}.`),
    ...(p.asks.length ? [text(`*Your ✅ also says you have checked this*\n${p.asks.map((d) => `• ${esc(d)}`).join('\n')}`)] : []),
    text(`React with ✅ to approve the ${usd(p.cents)}. ${names(approvers)} can approve. I look every hour, check everything again, and then add it once.`)] };
}

export function emailMessage(p: Plan, live: boolean): Message {
  const first = p.cents ? 'the credit is in Shopify' : '';
  return { text: `Proposed email for ${esc(p.replyTo || p.email)}`, blocks: [...dry(live),
    text(`*${p.cents ? 'Recommendation 2: email' : 'Recommendation: email'} to the customer*\nTo ${esc(p.replyTo || p.email)}\n${esc(p.reply).split('\n').map((l) => `>${l}`).join('\n')}`),
    text(p.conversationId ? `React with ✅ to approve this email.${first ? ` It goes out only after ${first}.` : ''}`
      : `Please send this one by hand from Intercom${first ? `, and only after I confirm here that ${first}` : ''}. A ✅ here does nothing.`)] };
}
