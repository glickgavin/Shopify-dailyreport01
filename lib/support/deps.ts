import { WebClient } from '@slack/web-api';
import { supabaseAdmin } from '@/lib/supabase';
import { stripe } from '@/lib/stripe';
import { shopifyOnce, ShopifyOnceError } from '@/lib/shopify';
import type { Case, Deps, Mark, Outcome, Talk } from './types';
import { esc } from './card';

const Reader = require('./read.js');
const db = supabaseAdmin as any;
const SHOPIFY = '2026-10';
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
const must = <T>(r: { data: T; error: { message: string } | null }): T => { if (r.error) throw new Error(r.error.message); return r.data; };

// ── reading ──────────────────────────────────────────────────────────────────
// The same reader as the private page, answered here by the site's own keys. Reads only.
const STRIPE: Record<string, (p: any) => Promise<any>> = {
  GetCustomers: (p) => stripe.customers.list(p),
  GetCharges: (p) => stripe.charges.list(p),
  GetChargesSearch: (p) => stripe.charges.search(p),
  GetCustomersCustomer: ({ customer }) => stripe.customers.retrieve(customer),
  GetSubscriptions: async (p) => {
    const r = await stripe.subscriptions.list(p);
    return { data: r.data.map((s: any) => ({ ...s, plan: s.plan ?? { amount: s.items?.data?.[0]?.price?.unit_amount } })) };
  },
};
async function call(server: string, _tool: string, a: any): Promise<any> {
  if (server === 'Stripe') return STRIPE[a.stripe_api_operation_id](a.parameters);
  if (server === 'Shopify') return { data: await shopifyRead(a.query, a.variables) };
  if (server === 'Intercom') return intercom('POST', '/conversations/search', { query: { field: 'source.author.email', operator: '=', value: a.source_author_email }, pagination: { per_page: a.per_page } });
  throw new Error(`${server} is not read here`); // the old store's shipping mail is only in Gmail, so it is reported as unread
}
call.facts = async (emails: string[]) => must<any>(await db.rpc('support_facts', { p_emails: emails }));

async function shopifyRead<T = any>(query: string, variables: Record<string, unknown>): Promise<T> {
  for (let n = 1; ; n++) {
    try { return await shopifyOnce<T>(query, variables, SHOPIFY); } catch (e) { if (n === 3) throw e; await new Promise((r) => setTimeout(r, 800 * n)); }
  }
}

async function intercom(method: string, path: string, body?: unknown): Promise<any> {
  const token = process.env.INTERCOM_ACCESS_TOKEN;
  if (!token) throw Object.assign(new Error('Intercom is not set up'), { sure: true });
  const res = await fetch(`https://api.intercom.io${path}`, {
    method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json', 'Intercom-Version': '2.14' },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw Object.assign(new Error(`Intercom HTTP ${res.status}`), { sure: res.status < 500 && res.status !== 408 });
  return res.json();
}

// ── acting ───────────────────────────────────────────────────────────────────
const CREDIT = `mutation($id: ID!, $input: StoreCreditAccountCreditInput!) { storeCreditAccountCredit(id: $id, creditInput: $input) {
  storeCreditAccountTransaction { id } userErrors { message } } }`;
const HISTORY = `query($id: ID!) { customer(id: $id) { storeCreditAccounts(first: 10) { edges { node {
  transactions(first: 25, sortKey: CREATED_AT, reverse: true) { edges { node { createdAt amount { amount currencyCode } ... on StoreCreditAccountCreditTransaction { id } } } } } } } } }`;

export function realDeps(): Deps {
  const slack = new WebClient(process.env.SLACK_BOT_TOKEN, { retryConfig: { retries: 2 } });
  return {
    config: async () => must<any>(await db.from('support_config').select('enabled, live, retry_missing, channels, approvers, seen_ts, worked_at').eq('id', 1).single()),
    setConfig: async (patch) => { must(await db.from('support_config').update(patch).eq('id', 1)); },
    read: (email) => Reader.read(email, call),
    store: {
      open: async (c) => { const r = await db.from('support_cases').insert(c).select('*').single(); if (r.error?.code === '23505') return null; return must<Case>(r); },
      get: async (id) => (/^[0-9a-f-]{36}$/.test(id) ? must<Case | null>(await db.from('support_cases').select('*').eq('id', id).maybeSingle()) : null),
      set: async (id, patch) => { must(await db.from('support_cases').update({ ...patch, updated_at: new Date().toISOString() }).eq('id', id)); },
      asked: async (email) => (must<any[]>(await db.from('support_cases').select('id').eq('email', email).limit(1))).length > 0,
      note: async (id, what, detail) => { must(await db.from('support_case_events').insert({ case_id: id, what, detail })); },
      fresh: async () => must<Case[]>(await db.from('support_cases').select('*').in('status', ['new', 'reading']).order('created_at').limit(10)),
      halfway: async () => must<Case[]>(await db.from('support_cases').select('*').or('credit_state.in.(adding,unsure),reply_state.in.(sending,unsure),and(reply_state.eq.queued,credit_state.eq.done)').gt('updated_at', daysAgo(14)).limit(10)),
      waiting: async () => must<Case[]>(await db.from('support_cases').select('*').eq('status', 'open').or('and(credit_state.eq.proposed,settle_ts.not.is.null),and(credit_state.eq.proposed,credit_ts.not.is.null),and(reply_state.eq.proposed,reply_ts.not.is.null)').gt('created_at', daysAgo(30)).order('created_at').limit(40)),
      rpc: async (name, args) => must<any>(await db.rpc(name, args)),
    },
    shopify: {
      orderEmail: async (number) => {
        const r = await shopifyRead(`query($q: String!) { orders(first: 5, query: $q) { edges { node { name email } } } }`, { q: `name:${number}` });
        return r.orders.edges.find((e: any) => e.node.name.replace(/\D/g, '') === number)?.node.email || null;
      },
      credit: async (customerId, cents): Promise<Outcome> => {
        try {
          const r = (await shopifyOnce<any>(CREDIT, { id: customerId, input: { creditAmount: { amount: (cents / 100).toFixed(2), currencyCode: 'USD' } } }, SHOPIFY)).storeCreditAccountCredit;
          if (r?.userErrors?.length) return { state: 'refused', detail: r.userErrors.map((e: any) => e.message).join('; ') };
          return r?.storeCreditAccountTransaction ? { state: 'done', ref: r.storeCreditAccountTransaction.id } : { state: 'unsure', detail: 'no transaction came back' };
        } catch (e) { return { state: e instanceof ShopifyOnceError && e.sure ? 'refused' : 'unsure', detail: (e as Error).message }; }
      },
      creditsSince: async (customerId, since) => {
        const r = await shopifyRead(HISTORY, { id: customerId });
        if (!r.customer) throw new Error('customer not found');
        return r.customer.storeCreditAccounts.edges.flatMap((a: any) => a.node.transactions.edges.map((e: any) => e.node))
          .filter((n: any) => n.id && n.amount.currencyCode === 'USD' && new Date(n.createdAt).getTime() >= new Date(since).getTime() - 30_000)
          .map((n: any) => ({ id: n.id, cents: Math.round(parseFloat(n.amount.amount) * 100), at: n.createdAt }));
      },
    },
    mail: {
      talk: async (id): Promise<Talk> => {
        const c = await intercom('GET', `/conversations/${encodeURIComponent(id)}?display_as=plaintext`), a = c.source?.author ?? {};
        const parts: any[] = c.conversation_parts?.conversation_parts ?? [];
        return {
          id: String(c.id), email: a.email ?? '', shopifyId: String((c.contacts?.contacts ?? []).find((x: any) => x.id === a.id)?.external_id ?? ''),
          customerWroteAt: Math.max(c.statistics?.last_contact_reply_at ?? 0, c.created_at ?? 0, ...parts.filter((p) => ['user', 'lead', 'contact'].includes(p.author?.type)).map((p) => p.created_at)),
          replies: parts.filter((p) => p.author?.type === 'admin' && p.part_type === 'comment').map((p) => ({ id: String(p.id), at: p.created_at, text: p.body ?? '' })),
        };
      },
      reply: async (id, text): Promise<Outcome> => {
        const html = text.trim().split(/\n{2,}/).map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`).join('');
        try {
          await intercom('POST', `/conversations/${encodeURIComponent(id)}/reply`, { message_type: 'comment', type: 'admin', admin_id: process.env.INTERCOM_ADMIN_ID, body: html });
          return { state: 'done', ref: '' };
        } catch (e) { return { state: (e as any).sure ? 'refused' : 'unsure', detail: (e as Error).message }; }
      },
    },
    slack: {
      // The names of what the app may do, and whether it is in each channel. Never the key.
      check: async (channels) => {
        const a: any = await slack.auth.test(), can: string[] = a.response_metadata?.scopes ?? [], inside: Record<string, unknown> = {};
        for (const c of channels) try {
          inside[c] = (await slack.conversations.info({ channel: c })).channel?.is_member ?? false;
          if (inside[c]) await slack.conversations.history({ channel: c, limit: 1 }); // a private channel needs its own permission, so try it
        } catch (e) { inside[c] = String((e as any).data?.error ?? 'could not look') + ((e as any).data?.needed ? `: needs ${(e as any).data.needed}` : ''); }
        return { at: new Date().toISOString(), bot: a.user, bot_id: a.user_id, may: can, inside };
      },
      questions: async (channel, after) => {
        const out: any[] = [];
        let cursor: string | undefined;
        do {
          const r = await slack.conversations.history({ channel, oldest: after, limit: 200, cursor });
          out.push(...(r.messages ?? []));
          cursor = r.response_metadata?.next_cursor || undefined;
        } while (cursor && out.length < 2000);
        return out.filter((m) => !m.subtype && !m.bot_id && m.user && (!m.thread_ts || m.thread_ts === m.ts)).map((m) => ({ ts: m.ts, user: m.user, text: m.text ?? '' })).sort((a, b) => Number(a.ts) - Number(b.ts));
      },
      marks: async (channel, thread_ts) => {
        const me = (await slack.auth.test()).user_id, out: Record<string, Mark> = {};
        let cursor: string | undefined;
        do {
          const r = await slack.conversations.replies({ channel, ts: thread_ts, limit: 200, cursor });
          for (const m of (r.messages ?? []) as any[]) if (m.user === me) out[m.ts] = { edited: !!m.edited, by: m.reactions?.find((x: any) => x.name === 'white_check_mark')?.users ?? [] };
          cursor = r.response_metadata?.next_cursor || undefined;
        } while (cursor);
        return out;
      },
      post: async (channel, thread_ts, text, blocks) => (await slack.chat.postMessage({ channel, ...(thread_ts ? { thread_ts } : {}), text, ...(blocks ? { blocks: blocks as any } : {}), unfurl_links: false })).ts!,
      update: async (channel, ts, text, blocks) => { await slack.chat.update({ channel, ts, text, blocks: blocks as any }); },
    },
  };
}
