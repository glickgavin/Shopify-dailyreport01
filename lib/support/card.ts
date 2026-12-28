import type { Case, Plan } from './types';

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
  blocks.push(text(`*Is it one person?*\n${p.points.map((x) => `• ${WORD[x.state]}: ${esc(x.safe)}`).join('\n')}`));
  return { text: esc(head), blocks };
}

const button = (id: string, label: string, c: Case, extra: Record<string, unknown> = {}) =>
  ({ type: 'button', action_id: id, text: { type: 'plain_text', text: label }, value: `${c.id}:${c.version}`, ...extra });
const ask = (title: string, body: string, yes: string) =>
  ({ confirm: { title: { type: 'plain_text', text: title.slice(0, 100) }, text: { type: 'plain_text', text: body.slice(0, 300) }, confirm: { type: 'plain_text', text: yes.slice(0, 30) }, deny: { type: 'plain_text', text: 'Not now' } } });

export function card(c: Case, live: boolean): { text: string; blocks: unknown[] } {
  const p = c.plan!, who = (u: string | null) => (u ? `<@${u}>` : 'an approver'), blocks: unknown[] = [];
  const waitsOnDoubts = p.doubts.length > 0 && !c.settled_by;
  if (!live) blocks.push(small('Practice run. Approving here changes nothing in Shopify and sends nothing.'));

  if (p.cents) {
    blocks.push(text(`*1. Shopify credit*\nAdd *${usd(p.cents)}* in store credit to ${esc(p.name || 'this customer')}, ${esc(p.to || p.email)}.\n${esc(p.reason)}.`));
    if (c.credit_state === 'proposed') {
      if (p.block) blocks.push(text(`*This cannot be approved.* ${esc(p.block)}`), { type: 'actions', elements: [button('support_again', 'Check again', c)] });
      else if (waitsOnDoubts) blocks.push(
        text(`*Settle this before approving*\n${p.doubts.map((d) => `• ${esc(d)}`).join('\n')}`),
        { type: 'actions', elements: [button('support_settle', 'I have settled these', c, ask('Settled?', `This says that you checked every point above for ${p.email}. Your name is kept with it.`, 'Yes, settled')), button('support_again', 'Check again', c)] });
      else {
        if (c.settled_by) blocks.push(small(`Open points settled by ${who(c.settled_by)}.`));
        blocks.push({ type: 'actions', elements: [button('support_credit', `Approve ${usd(p.cents)} credit`, c, { style: 'primary', ...ask('Add this credit?', `${usd(p.cents)} in Shopify store credit for ${(p.name || 'this customer').replace(/[<>]/g, '')}, ${p.to}.`, 'Approve credit') })] });
      }
    } else blocks.push(small({
      none: 'No credit to add.', adding: `Approved by ${who(c.credit_by)}. Adding it now.`,
      done: `Approved by ${who(c.credit_by)}. ${usd(p.cents)} is in Shopify.`,
      refused: `Approved by ${who(c.credit_by)}, but Shopify did not add it. Nothing changed.`,
      unsure: `Approved by ${who(c.credit_by)}. Shopify did not confirm it, so please do not add it by hand yet.`,
    }[c.credit_state]));
    if (c.credit_state === 'unsure') blocks.push({ type: 'actions', elements: [button('support_look', 'Look in Shopify again', c)] });
    if (c.credit_state === 'refused') blocks.push({ type: 'actions', elements: [button('support_again', 'Check again', c)] });
    blocks.push({ type: 'divider' });
  }

  const title = p.cents ? '*2. Email to the customer*' : '*Email to the customer*';
  if (!p.reply) blocks.push(text(`${title}\nNo email is proposed until the points above are settled.`));
  else {
    blocks.push(text(`${title}\nTo ${esc(p.replyTo || p.email)}\n${esc(p.reply).split('\n').map((l) => `>${l}`).join('\n')}`));
    if (c.reply_state === 'proposed' || c.reply_state === 'refused') {
      if (c.reply_state === 'refused') blocks.push(small('Intercom did not send it. Nothing went out.'));
      const canSend = p.conversationId && !(p.cents && (p.block || waitsOnDoubts || c.credit_state === 'refused'));
      if (!p.conversationId) blocks.push(small('They have no Intercom conversation under this email, so this one has to be sent by hand.'));
      const els = [
        ...(canSend && c.reply_state === 'proposed' ? [button('support_reply', 'Approve email', c, { style: 'primary', ...ask('Send this email?', `To ${p.replyTo}.${p.cents && c.credit_state !== 'done' ? ` It goes out only after the ${usd(p.cents)} credit is in Shopify.` : ''}`, 'Approve email') })] : []),
        ...(['adding', 'unsure'].includes(c.credit_state) ? [] : [button('support_edit', 'Change the email', c)]),
      ];
      if (els.length) blocks.push({ type: 'actions', elements: els });
      if (p.cents && canSend && c.credit_state !== 'done') blocks.push(small('It goes out only after the credit is in Shopify.'));
    } else blocks.push(small({
      none: '', queued: `Approved by ${who(c.reply_by)}. It goes out once the credit is in Shopify.`, sending: `Approved by ${who(c.reply_by)}. Sending it now.`,
      sent: `Approved by ${who(c.reply_by)}. Sent to ${esc(p.replyTo)}.`, unsure: `Approved by ${who(c.reply_by)}. Intercom did not confirm it, so check the conversation before sending again.`,
    }[c.reply_state]));
    if (c.reply_state === 'unsure') blocks.push({ type: 'actions', elements: [button('support_look', 'Look in Intercom again', c)] });
  }
  return { text: p.cents ? `Proposed: ${usd(p.cents)} credit and an email for ${p.email}` : `Proposed email for ${p.email}`, blocks };
}

export const editForm = (c: Case) => ({
  type: 'modal', callback_id: 'support_edit', private_metadata: `${c.id}:${c.version}`,
  title: { type: 'plain_text', text: 'Change the email' }, submit: { type: 'plain_text', text: 'Save' }, close: { type: 'plain_text', text: 'Cancel' },
  blocks: [{ type: 'input', block_id: 'reply', label: { type: 'plain_text', text: 'Email text' }, hint: { type: 'plain_text', text: 'Saving sends nothing. The new text still needs approval.' },
    element: { type: 'plain_text_input', action_id: 'text', multiline: true, max_length: 2400, initial_value: c.plan!.reply.slice(0, 2400) } }],
});
