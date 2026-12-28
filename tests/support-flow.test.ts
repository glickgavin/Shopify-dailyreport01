/* Runs the Slack approval flow against a real local Postgres with made-up people. No outside service is called.
   DB: SUPPORT_TEST_PSQL="psql -h ... -d t1"   Run: npx tsx tests/support-flow.test.ts */
import { execFileSync } from 'child_process';
import assert from 'assert';
import { createHmac } from 'crypto';
import { answer, openMissed, press, question, receive, saveEdit, sweep } from '../lib/support/flow';
import { fromSlack } from '../lib/support/slack';
import type { Case, Deps, Outcome, Talk } from '../lib/support/types';
const Reader = require('../lib/support/read.js');

const [bin, ...base] = process.env.SUPPORT_TEST_PSQL!.split(' ');
const q = (v: unknown) => (v === null || v === undefined ? 'null' : typeof v === 'number' ? String(v) : `'${(typeof v === 'object' ? JSON.stringify(v) : String(v)).replace(/'/g, "''")}'`);
const sql = (s: string) => execFileSync(bin, [...base, '-U', 'postgres', '-Atq', '-v', 'ON_ERROR_STOP=1', '-c', s], { encoding: 'utf8' }).trim();
const one = <T,>(s: string): T | null => { const o = sql(`select row_to_json(x) from (${s}) x`); return o ? JSON.parse(o.split('\n')[0]) : null; };
const row = <T,>(s: string): T | null => { const o = sql(s.replace(/returning \*$/, 'returning row_to_json(support_cases.*)')); return o ? JSON.parse(o) : null; };

const YES = ['UANN', 'UBEN', 'UCARA'], EMAIL = 'ann@example.com', GID = 'gid://shopify/Customer/77';
function world(o: { payments?: string[]; words?: string; note?: string } = {}) {
  sql(`truncate support_cases, support_case_events cascade; truncate stripe_credit_invoices, stripe_credit_logs cascade; truncate support_old_balances; update support_config set enabled = true, live = true`);
  const w = {
    credits: [] as { id: string; cents: number; at: string }[], posts: [] as string[], cards: new Map<string, string>(), only: [] as string[], forms: 0, sent: [] as string[],
    talk: { id: '900', email: EMAIL, shopifyId: '77', customerWroteAt: 100, replies: [] } as Talk,
    creditDoes: 'ok' as 'ok' | 'refuse' | 'lost' | 'late', mailDoes: 'ok' as 'ok' | 'refuse' | 'lost', creditCalls: 0, hasShopify: true, events: [] as any[],
  };
  const pays = o.payments ?? ['2026-09-17', '2026-10-17'];
  for (const [i, d] of Array.from(pays.entries())) sql(`insert into stripe_credit_invoices (stripe_invoice_id, customer_email, amount_paid, currency, status, invoice_data, allocation_status, allocation_error, created_at, retry_count) values ('in_${i}', '${EMAIL}', 2999, 'USD', 'paid', '{}', 'failed', 'customer_not_found: x', '${d}T01:20:00Z', 2)`);
  const call: any = async (server: string, _t: string, a: any) => {
    if (server === 'Stripe') {
      if (a.stripe_api_operation_id === 'GetCustomers') return { data: [{ id: 'cus_1', name: 'Ann Mock', address: { postal_code: '13492', line1: '1 Test St' } }] };
      if (a.stripe_api_operation_id === 'GetCharges') return { has_more: false, data: pays.map((d) => ({ id: d, created: Date.parse(`${d}T01:00:00Z`) / 1000, amount: 2999, currency: 'usd', amount_refunded: 0, status: 'succeeded', description: 'Invoice A', payment_method_details: { card: { fingerprint: 'fpA' } } })) };
      return { data: [] };
    }
    if (server === 'Shopify') return { data: { customers: { edges: !w.hasShopify || !/numberOfOrders note/.test(a.query) ? [] : [{ node: { id: GID, displayName: 'Ann <!channel> Mock', defaultEmailAddress: { emailAddress: EMAIL }, defaultAddress: { address1: '1 Test St', zip: '13492' }, createdAt: '2026-11-19T00:00:00Z', numberOfOrders: '0', note: o.note ?? null, orders: { edges: [] },
      events: { pageInfo: { hasNextPage: false }, edges: [...w.credits.map((c) => ({ node: { createdAt: c.at, message: `r_orders credited this customer $${(c.cents / 100).toFixed(2)} USD in store credit.`, attributeToUser: false } })), ...w.events] } } }] } } };
    if (server === 'Intercom') return { conversations: [{ id: '900', created_at: 100, state: 'closed', source: { subject: 'Hi', body: o.words ?? 'My card was used by an unauthorized person', author: { email: EMAIL } } }] };
    throw new Error('not here');
  };
  call.facts = async (es: string[]) => JSON.parse(sql(`select support_facts(array[${es.map(q).join(',')}])`));
  let n = 0;
  const d: Deps = {
    approvers: YES, config: async () => one<any>('select enabled, live, retry_missing from support_config')!, read: (e) => Reader.read(e, call),
    store: {
      asked: async (e) => sql(`select count(*) from support_cases where email = ${q(e)}`) !== '0',
      open: async (c) => row<Case>(`insert into support_cases (channel, thread_ts, email, asked_by) values (${[c.channel, c.thread_ts, c.email, c.asked_by].map(q).join(',')}) on conflict do nothing returning *`),
      get: async (id) => one<Case>(`select * from support_cases where id = ${q(id)}`),
      startReading: async (id) => row<Case>(`update support_cases set status = 'reading', attempts = attempts + 1 where id = ${q(id)} and status in ('new','reading') returning *`),
      set: async (id, p) => { sql(`update support_cases set ${Object.entries(p).map(([k, v]) => `${k} = ${q(v)}`).join(', ')} where id = ${q(id)}`); },
      stuck: async () => { const c = one<Case>(`select * from support_cases where credit_state = 'adding' or reply_state = 'sending'`); return c ? [c] : []; },
      rpc: async <T,>(name: string, a: Record<string, unknown>) => { const s = `${name}(${Object.entries(a).map(([k, v]) => `${k} => ${q(v)}`).join(', ')})`; return JSON.parse(sql(`select to_json(${s})`)) as T; },
    },
    shopify: {
      credit: async (id, cents): Promise<Outcome> => {
        w.creditCalls++; assert.equal(id, GID);
        if (w.creditDoes === 'refuse') return { state: 'refused', detail: 'Store credit is off' };
        if (w.creditDoes !== 'late') w.credits.push({ id: 'tx' + w.creditCalls, cents, at: new Date().toISOString() });
        return w.creditDoes === 'ok' ? { state: 'done', ref: 'tx' } : { state: 'unsure', detail: 'HTTP 502' };
      },
      creditsSince: async (_i, since) => w.credits.filter((c) => Date.parse(c.at) >= Date.parse(since) - 30000),
    },
    mail: {
      talk: async () => JSON.parse(JSON.stringify(w.talk)),
      reply: async (_i, text): Promise<Outcome> => {
        if (w.mailDoes === 'refuse') return { state: 'refused', detail: 'HTTP 403' };
        w.sent.push(text); if (w.mailDoes === 'ok') w.talk.replies.push({ id: 'p' + w.sent.length, at: Date.now() / 1000, text });
        return w.mailDoes === 'ok' ? { state: 'done', ref: '' } : { state: 'unsure', detail: 'timeout' };
      },
    },
    slack: {
      post: async (_c, _t, text, blocks) => { const ts = String(++n); w.posts.push(text); if (blocks) w.cards.set(ts, JSON.stringify(blocks)); return ts; },
      update: async (_c, ts, _x, blocks) => { w.cards.set(ts, JSON.stringify(blocks)); },
      only: async (_c, _t, _u, text) => { w.only.push(text); }, form: async () => { w.forms++; },
    },
  };
  const now = (id: string) => one<Case>(`select * from support_cases where id = ${q(id)}`)!;
  const card = (id: string) => w.cards.get(now(id).card_ts!)!;
  const go = async (id: string, action: string, user = 'UBEN', version = now(id).version) => press(d, { action, value: `${id}:${version}`, user, channel: 'C1', trigger: 't' });
  const start = async (ts = '1.1') => { const id = await receive(d, { channel: 'C1', ts, user: 'UBEN', text: `<mailto:${EMAIL}|${EMAIL}> VIP but no credit?` }); if (id) await answer(d, id); return id!; };
  return { w, d, now, card, go, start };
}
const inv = () => sql(`select string_agg(allocation_status, ',' order by stripe_invoice_id) from stripe_credit_invoices`);
const test = async (name: string, f: () => Promise<void>) => { await f(); console.log('ok  ' + name); };

(async () => {
  await test('only a VIP question with one customer email starts a case', async () => {
    assert.equal(question('<mailto:ann@x.com|ann@x.com> <@U1> VIP since 2024, not added to shopify credt?'), 'ann@x.com');
    assert.equal(question('a@x.com where is this order, stuck?'), null); assert.equal(question('a@x.com b@x.com vip credit'), null); assert.equal(question('vip credit someone@storyboards.io'), null);
  });
  await test('requests not signed by Slack are dropped', async () => {
    const at = String(Math.floor(Date.now() / 1000)), sig = (b: string, t = at) => 'v0=' + createHmac('sha256', 's').update(`v0:${t}:${b}`).digest('hex');
    const h = (s: string, t = at) => new Headers({ 'X-Slack-Signature': s, 'X-Slack-Request-Timestamp': t });
    assert(fromSlack('a', h(sig('a')), 's')); assert(!fromSlack('b', h(sig('a')), 's')); assert(!fromSlack('a', h(sig('a')), undefined)); assert(!fromSlack('a', h(sig('a', '1000'), '1000'), 's')); assert(!fromSlack('a', h('v0=1'), 's'));
  });
  await test('no doubts means the approve button shows at once', async () => { const t = world({ words: 'Where is my credit?' }), id = await t.start(); assert(/"support_credit"/.test(t.card(id)) && !/support_settle/.test(t.card(id))); });
  await test('off means nothing happens', async () => { const t = world(); sql('update support_config set enabled = false'); assert.equal(await t.start(), null); });
  await test('findings first, doubts block the button, and only approvers can press', async () => {
    const t = world(), id = await t.start(); assert(id); assert.equal(await receive(t.d, { channel: 'C1', ts: '1.1', user: 'U', text: `${EMAIL} vip` }), null);
    const all = [...Array.from(t.w.cards.values()), ...t.w.posts].join(); assert(/What I found/.test(t.w.posts[0])); assert(!/13492|1 Test St|<!channel>/.test(all), 'private details or a ping leaked');
    assert(/support_settle/.test(t.card(id)) && !/"support_credit"/.test(t.card(id)) && !/"support_reply"/.test(t.card(id)));
    await t.go(id, 'support_credit'); assert.equal(t.w.creditCalls, 0); assert(/settled/.test(t.w.only.at(-1)!));
    await t.go(id, 'support_settle', 'USTRANGER'); assert(/Only/.test(t.w.only.at(-1)!)); assert.equal(t.now(id).settled_by, null);
    await t.go(id, 'support_settle', 'UCARA'); assert.equal(t.now(id).settled_by, 'UCARA'); assert(/"support_credit"/.test(t.card(id)));
    await t.go(id, 'support_credit', 'USTRANGER'); assert.equal(t.w.creditCalls, 0);
  });
  const settled = async (o = {}) => { const t = world(o), id = await t.start(); await t.go(id, 'support_settle'); return { ...t, id }; };
  await test('credit goes in once, then the approved email, and the thread says who approved', async () => {
    const t = await settled(); await t.go(t.id, 'support_reply', 'UANN'); assert.equal(t.now(t.id).reply_state, 'queued'); assert.equal(t.w.sent.length, 0);
    const v = t.now(t.id).version; await Promise.all([t.go(t.id, 'support_credit', 'UBEN', v), t.go(t.id, 'support_credit', 'UCARA', v), t.go(t.id, 'support_credit', 'UBEN', v)]); await t.go(t.id, 'support_credit', 'UBEN', v);
    assert.equal(t.w.creditCalls, 1); assert.deepEqual(t.w.credits.map((c) => c.cents), [5998]); assert.equal(t.w.sent.length, 1); assert(/added \$59\.98/.test(t.w.sent[0]));
    assert.equal(t.now(t.id).reply_state, 'sent'); assert(t.w.posts.some((p) => /Done: \$59\.98.*Approved by <@U(BEN|CARA)>/.test(p))); assert(t.w.posts.some((p) => /email to ann@example.com was sent.*<@UANN>/.test(p)));
    assert.equal(inv(), 'skipped,skipped', 'the automatic retry must not credit these again'); assert(Number(sql('select count(*) from support_case_events')) >= 6);
    assert.throws(() => sql(`delete from support_case_events`)); assert.throws(() => sql(`update support_case_events set actor = 'x'`));
    const again = await t.start('2.2'); assert.equal(t.now(again).credit_state, 'none', 'a second question must not offer it again');
  });
  await test('credit added by hand in between stops the approval', async () => {
    const t = await settled(); t.w.events.push({ node: { createdAt: new Date().toISOString(), message: 'Sam Staff credited this customer $60.00 USD in store credit.', attributeToUser: true } });
    await t.go(t.id, 'support_credit'); assert.equal(t.w.creditCalls, 0); assert(/Something changed/.test(t.w.posts.at(-1)!)); assert.equal(t.now(t.id).credit_state, 'none');
  });
  await test('Shopify refusing changes nothing and sends no email', async () => {
    const t = await settled(); t.w.creditDoes = 'refuse'; await t.go(t.id, 'support_reply'); await t.go(t.id, 'support_credit');
    assert.equal(t.now(t.id).credit_state, 'refused'); assert.equal(t.now(t.id).reply_state, 'proposed'); assert.equal(t.w.sent.length, 0); assert.equal(inv(), 'failed,failed'); assert(/did not add/.test(t.w.posts.at(-1)!));
  });
  await test('a lost answer is looked up, never repeated', async () => {
    const t = await settled(); t.w.creditDoes = 'lost'; await t.go(t.id, 'support_credit'); assert.equal(t.w.creditCalls, 1); assert.equal(t.now(t.id).credit_state, 'done');
    const u = await settled(); u.w.creditDoes = 'late'; await u.go(u.id, 'support_reply'); await u.go(u.id, 'support_credit'); assert.equal(u.now(u.id).credit_state, 'unsure'); assert.equal(u.w.sent.length, 0);
    await u.go(u.id, 'support_credit'); await u.go(u.id, 'support_again'); assert.equal(u.w.creditCalls, 1);
    const other = await u.start('3.3'); assert.equal(u.now(other).credit_state, 'none'); assert(/not confirmed yet/.test(Array.from(u.w.cards.values()).join()) && !u.now(other).plan!.reply, 'another thread must wait'); u.w.creditDoes = 'ok';
    u.w.credits.push({ id: 'tx9', cents: 5998, at: new Date().toISOString() }); await u.go(u.id, 'support_look'); assert.equal(u.now(u.id).credit_state, 'done'); assert.equal(u.w.sent.length, 1);
    const x = await settled(); x.w.creditDoes = 'late'; await x.go(x.id, 'support_credit'); sql(`update support_cases set credit_at = now() - interval '11 minutes'`); await x.go(x.id, 'support_look'); assert.equal(x.now(x.id).credit_state, 'refused'); assert.equal(inv(), 'failed,failed');
  });
  await test('two threads for one customer: the database lets only one through', async () => {
    const t = world(), a = await t.start('5.1'), b = await t.start('5.2'), claim = (id: string) => sql(`select support_claim_credit('${id}', 1, 'UBEN', now())`);
    assert.equal(claim(a), 'unsettled'); for (const id of [a, b]) await t.go(id, 'support_settle');
    assert.equal(sql(`select support_claim_credit('${a}', 1, 'UBEN', now() - interval '5 minutes')`), 'changed'); assert.equal(claim(a), 'ok'); assert.equal(claim(a), 'taken'); assert.equal(claim(b), 'other_case');
  });
  await test('the site\'s own credit job wins when it is already running', async () => {
    const t = await settled(); sql(`update stripe_credit_invoices set allocation_status = 'processing' where stripe_invoice_id = 'in_0'`); await t.go(t.id, 'support_credit'); assert.equal(t.w.creditCalls, 0); assert.equal(inv(), 'processing,failed');
  });
  await test('a server that stops half way is only read, not repeated', async () => {
    const t = await settled(); sql(`update support_cases set credit_state = 'adding', credit_at = now(), credit_by = 'UBEN', covered = '{"stripe":[],"paypal":[]}'`); await sweep(t.d); assert.equal(t.w.creditCalls, 0); assert.equal(t.now(t.id).credit_state, 'unsure');
  });
  await test('a new customer message or a changed email needs a new approval', async () => {
    const t = await settled(); await t.go(t.id, 'support_reply'); t.w.talk.customerWroteAt = 200; await t.go(t.id, 'support_credit'); assert.equal(t.w.sent.length, 0); assert(/written again/.test(t.w.posts.at(-1)!)); assert.equal(t.now(t.id).reply_state, 'proposed'); assert.equal(t.now(t.id).credit_state, 'done');
    const v = t.now(t.id).version; assert.equal(await saveEdit(t.d, { meta: `${t.id}:${v}`, text: 'x', user: 'USTRANGER' }), 'You cannot change this email.');
    assert.equal(await saveEdit(t.d, { meta: `${t.id}:${v}`, text: 'Hi Ann, all sorted & done.', user: 'UANN' }), null); await t.go(t.id, 'support_reply', 'UANN', v); assert.equal(t.w.sent.length, 0, 'the old button must not send the new text');
    await t.go(t.id, 'support_reply', 'UANN'); assert.deepEqual(t.w.sent, ['Hi Ann, all sorted & done.']); assert.equal(t.now(t.id).reply_state, 'sent');
    const u = await settled(); u.w.mailDoes = 'lost'; await u.go(u.id, 'support_credit'); await u.go(u.id, 'support_reply'); await u.go(u.id, 'support_reply'); assert.equal(u.w.sent.length, 1); assert.equal(u.now(u.id).reply_state, 'unsure');
  });
  await test('practice mode changes nothing', async () => { const t = await settled(); sql('update support_config set live = false'); await t.go(t.id, 'support_credit'); await t.go(t.id, 'support_reply'); assert.equal(t.w.creditCalls + t.w.sent.length, 0); assert.equal(t.now(t.id).credit_state, 'proposed'); });
  await test('no Shopify account means no button', async () => { const t = world(); t.w.hasShopify = false; const id = await t.start(); assert(/cannot be approved/.test(t.card(id)) && !/"support_credit"/.test(t.card(id))); await t.go(id, 'support_credit'); assert.equal(t.w.creditCalls, 0); });
  await test('an old balance that never moved is added to the later payments', async () => {
    const t = world({ payments: ['2025-12-17', '2026-01-17', '2026-02-17', '2026-03-17', '2026-04-17', '2026-05-17'] });
    sql(`insert into support_old_balances values ('${EMAIL}', 90.96, 'active', 'no_customer', '2026-03-22', '2026-03-10', '[{"bal":120.95,"at":"2026-03-18T08:00:00Z","ok":false}]')`);
    const id = await t.start(), p = t.now(id).plan!; assert.equal(p.cents, 12095 + 2 * 2999); assert(/Old balance on Mar 18/.test(p.lines[0].text)); assert(p.doubts.some((x) => /not authorised/.test(x))); assert(!p.doubts.some((x) => /Voucherify/.test(x)));
    sql(`update support_old_balances set st = 'success'`); const u = await t.start('4.4'); assert.notEqual(t.now(u).plan!.cents, p.cents);
  });
  await test('a missed customer who now has an account becomes one case, only when that is switched on', async () => {
    const t = world(), found = async () => [{ email: EMAIL }]; sql('update support_config set retry_missing = false'); assert.equal(await openMissed(t.d, 'C1', found), 0);
    sql('update support_config set retry_missing = true'); assert.equal(await openMissed(t.d, 'C1', found), 1); assert.equal(await openMissed(t.d, 'C1', found), 0); assert.equal(t.w.creditCalls, 0); assert.equal(sql('select credit_state from support_cases'), 'proposed');
    sql('update support_config set retry_missing = false');
  });
  console.log('all passed');
})().catch((e) => { console.error(e); process.exit(1); });
