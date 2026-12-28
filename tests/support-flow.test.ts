/* Runs the Slack approval flow against a real local Postgres with made-up people. No outside service is called.
   DB: SUPPORT_TEST_PSQL="psql -h ... -d t1"   Run: npx tsx tests/support-flow.test.ts */
import { execFileSync } from 'child_process';
import assert from 'assert';
import { due, hourly, openMissed, orderIn, question, rehearse, slackReady } from '../lib/support/flow';
import { madeUp, subject } from '../lib/support/any';
import type { AnyQuestion, Case, Deps, Outcome, Rule, Talk } from '../lib/support/types';
const Reader = require('../lib/support/read.js');

const [bin, ...base] = process.env.SUPPORT_TEST_PSQL!.split(' ');
const q = (v: unknown) => (v === null || v === undefined ? 'null' : typeof v === 'number' ? String(v) : `'${(typeof v === 'object' ? JSON.stringify(v) : String(v)).replace(/'/g, "''")}'`);
const sql = (s: string) => execFileSync(bin, [...base, '-U', 'postgres', '-Atq', '-v', 'ON_ERROR_STOP=1', '-c', s], { encoding: 'utf8' }).trim();
const one = <T,>(s: string): T | null => { const o = sql(`select row_to_json(x) from (${s}) x`); return o ? JSON.parse(o.split('\n')[0]) : null; };
const row = <T,>(s: string): T | null => { const o = sql(s.replace(/returning \*$/, 'returning row_to_json(support_cases.*)')); return o ? JSON.parse(o) : null; };

const list = <T,>(s: string): T[] => JSON.parse(sql(`select coalesce(json_agg(x), '[]') from (${s}) x`));
const many = (where: string): Case[] => JSON.parse(sql(`select coalesce(json_agg(c order by created_at), '[]') from support_cases c where ${where}`));
const YES = ['UANN', 'UBEN', 'UCARA'], EMAIL = 'ann@example.com', GID = 'gid://shopify/Customer/77';
function world(o: { payments?: string[]; words?: string; note?: string; noMail?: boolean } = {}) {
  sql(`truncate support_cases, support_case_events, support_rules, support_questions cascade; truncate stripe_credit_invoices, stripe_credit_logs cascade; truncate support_old_balances; update support_config set enabled = true, live = true, retry_missing = false, channels = '{C1}', approvers = '{${YES.join(',')}}', answer_any = false, seen_ts = '1.0', run_at = null`);
  const w = {
    credits: [] as { id: string; cents: number; at: string }[], posts: [] as string[], msgs: new Map<string, { text: string; all: string; by: string[]; edited: boolean }>(), asks: [] as { ts: string; user: string; text: string }[], sent: [] as string[],
    talk: { id: '900', email: EMAIL, shopifyId: '77', customerWroteAt: 100, replies: [] } as Talk,
    creditDoes: 'ok' as 'ok' | 'refuse' | 'lost' | 'late', mailDoes: 'ok' as 'ok' | 'refuse' | 'lost', creditCalls: 0, orders: {} as Record<string, string>, hasShopify: true, events: [] as any[], key: true, facts: {} as Record<string, any>, said: [] as { thread: string; ts: string; user: string; text: string }[], ai: [] as { what: string; material: string }[], think: (() => { throw new Error('no AI in this test'); }) as (what: string, material: string) => any,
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
    if (server === 'Intercom' && !o.noMail) return { conversations: [{ id: '900', created_at: 100, state: 'closed', source: { subject: 'Hi', body: o.words ?? 'My card was used by an unauthorized person', author: { email: EMAIL } } }] };
    throw new Error('not here');
  };
  call.facts = async (es: string[]) => JSON.parse(sql(`select support_facts(array[${es.map(q).join(',')}])`));
  let n = 100;
  const seenPlan = () => one<Case>('select * from support_cases order by created_at desc limit 1')!;
  const d: Deps = {
    config: async () => one<any>('select * from support_config')!, setConfig: async (p) => { sql(`update support_config set ${Object.entries(p).map(([k, v]) => `${k} = ${q(v)}`).join(', ')}`); }, read: (e) => Reader.read(e, call),
    store: {
      asked: async (e) => sql(`select count(*) from support_cases where email = ${q(e)}`) !== '0',
      open: async (c) => row<Case>(`insert into support_cases (channel, thread_ts, email, asked_by) values (${[c.channel, c.thread_ts, c.email, c.asked_by].map(q).join(',')}) on conflict do nothing returning *`),
      get: async (id) => one<Case>(`select * from support_cases where id = ${q(id)}`),
      set: async (id, p) => { sql(`update support_cases set ${Object.entries(p).map(([k, v]) => `${k} = ${q(v)}`).join(', ')} where id = ${q(id)}`); },
      note: async (id, what, detail) => { sql(`insert into support_case_events (case_id, what, detail) values (${[id, what, detail].map(q).join(',')})`); },
      fresh: async () => many(`status in ('new','reading')`),
      halfway: async () => many(`credit_state in ('adding','unsure') or reply_state in ('sending','unsure') or (reply_state = 'queued' and credit_state = 'done')`),
      waiting: async () => many(`status = 'open' and ((credit_state = 'proposed' and (settle_ts is not null or credit_ts is not null)) or (reply_state = 'proposed' and reply_ts is not null))`),
      rpc: async <T,>(name: string, a: Record<string, unknown>) => { const s = `${name}(${Object.entries(a).map(([k, v]) => `${k} => ${q(v)}`).join(', ')})`; return JSON.parse(sql(`select to_json(${s})`)) as T; },
    },
    shopify: {
      orderEmail: async (n) => { if (n === '999999') throw new Error('down'); return w.orders[n] ?? null; },
      credit: async (id, cents): Promise<Outcome> => {
        w.creditCalls++; assert.equal(id, GID);
        if (w.creditDoes === 'refuse') return { state: 'refused', detail: 'Store credit is off' };
        if (w.creditDoes !== 'late') w.credits.push({ id: 'tx' + w.creditCalls, cents, at: new Date().toISOString() });
        return w.creditDoes === 'ok' ? { state: 'done', ref: 'tx' } : { state: 'unsure', detail: 'HTTP 502' };
      },
      creditsSince: async (_i, since) => w.credits.filter((c) => Date.parse(c.at) >= Date.parse(since) - 30000),
    },
    desk: {
      ready: () => w.key, order: async (n) => w.facts[n] ?? null, customer: async () => ({ vip_and_credit: [], credit_due_but_missing: '$0.00' }),
      think: async (what, _t, material) => { w.ai.push({ what, material }); return w.think(what, material); },
      openQuestion: async (q_) => sql(`insert into support_questions (channel, thread_ts, asked_by, words, orders, emails) values (${[q_.channel, q_.thread_ts, q_.asked_by, q_.words].map(q).join(',')}, '{${q_.orders}}', '{${q_.emails}}') on conflict do nothing returning id`) !== '',
      questions: async (s) => list<AnyQuestion>(`select * from support_questions where status = ${q(s)} order by created_at`),
      setQuestion: async (id, p) => { sql(`update support_questions set ${Object.entries(p).map(([k, v]) => `${k} = ${q(v)}`).join(', ')} where id = ${q(id)}`); },
      rules: async (s) => list<Rule>(`select * from support_rules where state = ${q(s)} order by created_at`),
      addRule: async (r) => { const id = sql(`insert into support_rules (${Object.keys(r).join(',')}) values (${Object.values(r).map(q).join(',')}) returning id`); return list<Rule>(`select * from support_rules where id = '${id}'`)[0]; },
      setRule: async (id, p) => { sql(`update support_rules set ${Object.entries(p).map(([k, v]) => `${k} = ${q(v)}`).join(', ')} where id = ${q(id)}`); },
      approveRule: async (id, by) => sql(`select support_approve_rule(${q(id)}, ${q(by)})`) === 't',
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
      check: async () => ({}), questions: async (_c, after) => w.asks.filter((m) => Number(m.ts) > Number(after)),
      replies: async (_c, thread, after) => w.said.filter((m) => m.thread === thread && Number(m.ts) > Number(after)),
      marks: async () => Object.fromEntries(Array.from(w.msgs).map(([ts, m]) => [ts, { by: m.by, edited: m.edited }])),
      post: async (_c, _t, text, blocks) => { const ts = String(++n); w.posts.push(text); w.msgs.set(ts, { text, all: JSON.stringify(blocks ?? text), by: [], edited: false }); return ts; },
      update: async (_c, ts, text, blocks) => { Object.assign(w.msgs.get(ts)!, { text, all: JSON.stringify(blocks) }); },
    },
  };
  const now = seenPlan, run = () => hourly(d), msg = (k: 'settle_ts' | 'credit_ts' | 'reply_ts') => w.msgs.get(now()[k] ?? '')?.all ?? '';
  const tick = (k: 'settle_ts' | 'credit_ts' | 'reply_ts', user = 'UBEN') => { w.msgs.get(now()[k]!)!.by.push(user); };
  const ask = async (ts = '2.1', text = `<mailto:${EMAIL}|${EMAIL}> VIP but no credit?`) => { w.asks.push({ ts, user: 'USTAFF', text }); await run(); };
  return { w, d, now, run, msg, tick, ask };
}
const inv = () => sql(`select string_agg(allocation_status, ',' order by stripe_invoice_id) from stripe_credit_invoices`);
const test = async (name: string, f: () => Promise<void>) => { await f(); console.log('ok  ' + name); };

(async () => {
  await test('only a VIP question with one customer email starts a case', async () => {
    assert.equal(question('<mailto:ann@x.com|ann@x.com> <@U1> VIP since 2024, not added to shopify credt?'), 'ann@x.com');
    assert.equal(question('a@x.com where is this order, stuck?'), null); assert.equal(question('a@x.com b@x.com vip credit'), null); assert.equal(question('vip credit someone@storyboards.io'), null);
  });
  await test('a price or membership question is left to people, and an order number is read', async () => {
    assert.equal(question('a@x.com please help with this customer and the VIP sub'), null); assert.equal(question('a@x.com says the credit card was charged twice'), null); assert.equal(question('a@x.com wrong balance'), 'a@x.com');
    assert.equal(orderIn('<mailto:a123456@x.com|a123456@x.com> credit? 900123 <https://x.com/v/800749|x.com/v/800749>'), '900123'); assert.equal(orderIn('#900123 and #900124'), null); assert.equal(orderIn('$123456 or +1 555123456 or 1798439384.590769'), null);
  });
  await test('a mistyped email is replaced by the one on the order, and the thread says so', async () => {
    const t = world(); t.w.orders['900123'] = EMAIL; await t.ask('2.1', '<mailto:anne@example.com|anne@example.com> no credit? 900123');
    assert.equal(t.now().email, EMAIL); assert.match(t.w.posts[0], /does not match order 900123/); assert.match(t.msg('credit_ts'), /59\.98/);
    const same = world(); same.w.orders['900123'] = EMAIL; await same.ask('2.1', `${EMAIL} no credit? #900123`); assert.doesNotMatch(same.w.posts[0], /order/);
    const none = world(); await none.ask('2.1', `${EMAIL} no credit? #900123`); assert.equal(none.now().email, EMAIL);
    const down = world(); await down.ask('2.1', `${EMAIL} no credit? #999999`); assert.match(down.w.posts[0], /could not look up order 999999/);
  });
  await test('order numbers and emails are found, and figures that were not given are caught', async () => {
    assert.deepEqual(subject('Orders 900201/2 and <mailto:Ann@x.com|Ann@x.com> <https://x.com/app/304820568|x.com/app/304820568>'), { orders: ['900201', '900202'], emails: ['ann@x.com'] }); assert.equal(subject('good morning, all done'), null);
    assert.deepEqual(madeUp('Paid $14 each, tracking 1ZTEST00001, by 2026-11-27', '{"paid":"$14.00","t":"1ZTEST00001"}'), []); assert.deepEqual(madeUp('Refund $20.50 on 900999', '$14.00 900111'), ['$20.50', '900999']);
  });
  const fine = { asks: true, findings: ['Each board cost $14.00.'], suggestion: 'Send the prices.', rule_id: null, reply: 'Hi Ann,\n\nEach board was $14.00.' };
  const anyWorld = () => { const t = world(); sql('update support_config set answer_any = true'); t.w.facts['900123'] = { items: [{ product: 'Board', paid_each: '$14.00' }] }; t.w.think = () => fine; return t; };
  const say = (t: any, thread: string, user: string, text: string) => t.w.said.push({ thread, user, text, ts: String(1000 + t.w.said.length) });
  const lesson = { kind: 'rule', topic: 'Cost per product', applies_when: 'Someone asks what was paid per item.', what_to_do: 'List the paid price of each item.' };
  const text = (t: any) => Array.from(t.w.msgs.values() as any).map((m: any) => m.all).join('\n');
  await test('other questions wait until they are switched on and a key is there', async () => {
    const t = anyWorld(); sql('update support_config set answer_any = false'); await t.ask('2.1', '900123 cost per product?'); assert.equal(t.w.posts.length, 0);
    const k = anyWorld(); k.w.key = false; await k.ask('2.1', '900123 cost per product?'); assert.equal(k.w.posts.length, 0); assert.equal(k.w.ai.length, 0);
  });
  await test('a question is answered once from the facts, and no email goes to the AI', async () => {
    const t = anyWorld(); await t.ask('2.1', '900123 <mailto:ann@example.com|ann@example.com> cost per product paid?'); await t.run();
    assert.equal(t.w.posts.length, 1); assert.match(text(t), /Each board cost \$14\.00/); assert.match(text(t), /No saved rule covers this yet/); assert.doesNotMatch(t.w.ai[0].material, /ann@example/); assert.equal(sql('select count(*) from support_cases'), '0');
    const n = anyWorld(); n.w.think = () => ({ ...fine, asks: false }); await n.ask('2.1', '900123 was for a mug, all good'); assert.equal(n.w.posts.length, 0);
  });
  await test('a made-up figure is never posted', async () => {
    const t = anyWorld(); t.w.think = () => ({ ...fine, suggestion: 'Refund $99.00' }); await t.ask('2.1', '900123 price?'); await t.run(); await t.run(); await t.run();
    assert.equal(t.w.ai.length, 6); assert.equal(t.w.posts.length, 1); assert.match(t.w.posts[0], /by hand/);
  });
  await test('a rule is learned from an approver, counts only after a ✅, and is then used', async () => {
    const t = anyWorld(); await t.ask('2.1', '900123 cost per product?'); t.w.think = (w) => (w === 'learn' ? lesson : fine);
    say(t, '2.1', 'USTAFF', 'just list them'); await t.run(); assert.equal(sql('select count(*) from support_rules'), '0', 'only approvers write rules');
    say(t, '2.1', 'UBEN', 'always list the paid price of each item'); await t.run(); const post = sql('select post_ts from support_rules'); assert.match(t.w.msgs.get(post)!.all, /Save this as a rule/); assert.equal(sql('select state from support_rules'), 'proposed');
    t.w.msgs.get(post)!.by.push('USTRANGER'); await t.run(); assert.equal(sql('select state from support_rules'), 'proposed'); assert.throws(() => sql(`select support_approve_rule(id, 'USTRANGER') from support_rules`));
    t.w.msgs.get(post)!.by.push('UANN'); await t.run(); await t.run(); assert.equal(sql('select state from support_rules'), 'active'); assert.equal(t.w.posts.filter((p) => /Saved, approved by <@UANN>/.test(p)).length, 1);
    const id = sql('select id from support_rules'); t.w.think = (_w, m) => { assert.match(m, new RegExp(id)); return { ...fine, rule_id: id }; }; await t.ask('3.1', '900123 what did they pay each?'); assert.match(text(t), /Saved rule used: \*Cost per product/);
    // Changing it needs a new ✅, and the old wording counts until then.
    t.w.think = (w) => (w === 'learn' ? { ...lesson, what_to_do: 'List the paid price and the discount.' } : fine); say(t, '3.1', 'UCARA', 'also show the discount'); await t.run(); assert.equal(sql(`select state from support_rules where id = '${id}'`), 'active');
    t.w.msgs.get(sql(`select post_ts from support_rules where state = 'proposed'`))!.by.push('UBEN'); await t.run(); assert.equal(sql(`select string_agg(state, ',' order by created_at) from support_rules`), 'retired,active');
    t.w.asks.push({ ts: '4.1', user: 'UBEN', text: 'show rules' }); await t.run(); assert.match(text(t).split('\n').at(-1)!, /and the discount/);
    t.w.think = () => ({ ...lesson, kind: 'remove' }); say(t, '3.1', 'UBEN', 'stop using this rule'); await t.run(); assert.equal(sql(`select count(*) from support_rules where state = 'active'`), '0');
  });
  await test('an edited rule message, an invented rule id and a rule about one customer do not count', async () => {
    const t = anyWorld(); t.w.think = (w) => (w === 'learn' ? lesson : { ...fine, rule_id: '00000000-0000-0000-0000-000000000000' }); await t.ask('2.1', '900123 price?'); assert.match(text(t), /No saved rule covers this yet/);
    say(t, '2.1', 'UBEN', 'list prices'); await t.run(); const m = t.w.msgs.get(sql('select post_ts from support_rules'))!; m.by.push('UBEN'); m.edited = true; await t.run(); assert.equal(sql('select state from support_rules'), 'proposed');
    const o = anyWorld(); await o.ask('2.1', '900123 price?'); o.w.think = () => ({ ...lesson, what_to_do: 'Do it for order 900123.' }); say(o, '2.1', 'UBEN', 'ok for this one'); await o.run(); assert.equal(sql('select count(*) from support_rules'), '0'); assert.match(o.w.posts.at(-1)!, /every customer/);
    const p = anyWorld(); await p.ask('2.1', '900123 price?'); p.w.think = () => ({ ...lesson, kind: 'none' }); say(p, '2.1', 'UBEN', 'thanks'); await p.run(); await p.run(); assert.equal(p.w.posts.length, 1); assert.equal(p.w.ai.length, 2);
  });
  await test('off reads nothing and posts nothing', async () => { const t = world(); sql('update support_config set enabled = false'); await t.ask(); assert.equal(sql('select count(*) from support_cases'), '0'); assert.equal(t.w.posts.length, 0); });
  await test('nothing is posted until the Slack app may read, react and is in the channel; a rehearsal only writes the record', async () => {
    const may = ['chat:write', 'groups:history', 'reactions:read']; assert(slackReady({ may, inside: { C1: true } }, ['C1'])); assert(!slackReady({ may: ['chat:write'], inside: { C1: true } }, ['C1'])); assert(!slackReady({ may, inside: { C1: false } }, ['C1'])); assert(!slackReady({ may, inside: { C1: 'missing_scope' } }, ['C1'])); assert(!slackReady({ may, inside: {} }, []));
    const t = world(); sql(`insert into support_cases (channel, thread_ts, email, asked_by) values ('C1', '1.5', '${EMAIL}', 'U')`); assert.equal(await rehearse(t.d), 1); assert.equal(t.w.posts.length, 0); assert.equal(t.now().status, 'new'); assert.equal(sql(`select detail->>'cents' from support_case_events where what = 'rehearsed'`), '5998');
  });
  await test('the work is done once an hour', async () => { const at = (m: number) => ({ worked_at: new Date(Date.now() - m * 60_000).toISOString() }) as any; assert(due({ worked_at: null } as any, Date.now())); assert(!due(at(10), Date.now())); assert(!due(at(50), Date.now())); assert(due(at(60), Date.now())); });
  await test('the first run after switching on skips old questions', async () => { const t = world(); sql('update support_config set seen_ts = null'); await t.ask(); assert.equal(sql('select count(*) from support_cases'), '0'); });
  await test('two runs at once: the second does nothing', async () => { const t = world(); sql('update support_config set run_at = now()'); await t.ask(); assert.equal(t.w.posts.length, 0); });
  await test('findings, credit and email are separate messages, once, with nothing private', async () => {
    const t = world(); await t.ask(); await t.run(); const all = Array.from(t.w.msgs.values()).map((m) => m.text + m.all).join();
    assert.equal(t.w.posts.length, 3); assert(/What I found/.test(t.w.posts[0])); assert(!/13492|1 Test St|<!channel>/.test(all), 'private details or a ping leaked');
    assert(/React with ✅ to approve the \$59\.98/.test(t.msg('credit_ts'))); assert(/credit, not|not authorised/.test(t.msg('credit_ts'))); assert(/approve this email/.test(t.msg('reply_ts'))); assert.equal(t.w.creditCalls, 0);
  });
  await test('only a named approver counts, and only on the right message', async () => {
    const t = world(); await t.ask(); t.tick('credit_ts', 'USTRANGER'); t.w.msgs.get('101')!.by.push('UBEN'); await t.run(); assert.equal(t.w.creditCalls, 0); assert.equal(t.now().credit_state, 'proposed');
    assert.throws(() => sql(`update support_cases set credit_by = 'USTRANGER'`), 'the database refuses it too');
  });
  await test('credit goes in once, then the approved email, and the thread says who approved', async () => {
    const t = world(); await t.ask(); t.tick('reply_ts', 'UANN'); await t.run(); assert.equal(t.now().reply_state, 'queued'); assert.equal(t.w.sent.length, 0);
    t.tick('credit_ts', 'USTRANGER'); t.tick('credit_ts', 'UBEN'); t.tick('credit_ts', 'UCARA'); await t.run(); await t.run(); await t.run();
    assert.equal(t.w.creditCalls, 1); assert.deepEqual(t.w.credits.map((c) => c.cents), [5998]); assert.equal(t.w.sent.length, 1); assert(/added \$59\.98/.test(t.w.sent[0])); assert.equal(t.now().reply_state, 'sent');
    assert(t.w.posts.some((p) => /Done: \$59\.98.*Approved by <@UBEN>/.test(p))); assert(t.w.posts.some((p) => /email to ann@example.com was sent.*<@UANN>/.test(p)));
    assert.equal(inv(), 'skipped,skipped', 'the automatic retry must not credit these again'); assert.throws(() => sql('delete from support_case_events'));
    await t.ask('3.1'); assert.equal(t.now().credit_state, 'none', 'a second question must not offer it again');
  });
  await test('an identity doubt is settled first, with its own check mark', async () => {
    const t = world();
    sql(`insert into paypal_subscription_ledger (raw_payload, paypal_transaction_id, transaction_event_code, payer_email, custom_field_email, gross_cents, currency, status, initiated_at, pt_date, credit_status) values ('{}', 'T1', 'T0002', '${EMAIL}', 'other@example.com', 2999, 'USD', 'S', '2026-08-02', '2026-08-02', 'pending')`);
    await t.ask(); assert(t.now().settle_ts && !t.now().credit_ts && !t.now().reply_ts, JSON.stringify(t.now().plan!.doubts)); assert(/before any credit/.test(t.msg('settle_ts')));
    t.tick('settle_ts', 'USTRANGER'); await t.run(); assert.equal(t.now().settled_by, null); t.tick('settle_ts', 'UCARA'); await t.run(); assert.equal(t.now().settled_by, 'UCARA'); assert(t.now().credit_ts && t.now().reply_ts); assert.equal(t.w.creditCalls, 0);
    t.tick('credit_ts'); await t.run(); assert.equal(t.w.creditCalls, 1); sql('truncate paypal_subscription_ledger');
  });
  await test('credit added by hand in between stops the approval, and the old check mark is dead', async () => {
    const t = world(); await t.ask(); const old = t.now().credit_ts!; t.tick('credit_ts'); t.w.events.push({ node: { createdAt: new Date().toISOString(), message: 'Sam Staff credited this customer $60.00 USD in store credit.', attributeToUser: true } });
    await t.run(); await t.run(); assert.equal(t.w.creditCalls, 0); assert(/Something changed/.test(t.w.posts.at(-1)!)); assert.equal(t.now().credit_state, 'none'); assert(/Replaced/.test(t.w.msgs.get(old)!.all));
  });
  await test('a message edited after posting needs a new check mark', async () => {
    const t = world(); await t.ask(); const old = t.now().credit_ts!; t.tick('credit_ts'); t.w.msgs.get(old)!.edited = true; await t.run(); assert.equal(t.w.creditCalls, 0); assert.notEqual(t.now().credit_ts, old); await t.run(); assert.equal(t.w.creditCalls, 0); t.tick('credit_ts'); await t.run(); assert.equal(t.w.creditCalls, 1);
  });
  await test('Shopify refusing changes nothing and sends no email', async () => {
    const t = world(); await t.ask(); t.w.creditDoes = 'refuse'; t.tick('reply_ts'); t.tick('credit_ts'); await t.run(); await t.run();
    assert.equal(t.w.creditCalls, 1); assert.equal(t.now().credit_state, 'refused'); assert.equal(t.w.sent.length, 0); assert.equal(inv(), 'failed,failed'); assert(/did not add/.test(t.w.posts.at(-1)!));
  });
  await test('a lost answer is looked up, never repeated', async () => {
    const t = world(); await t.ask(); t.w.creditDoes = 'lost'; t.tick('credit_ts'); await t.run(); assert.equal(t.w.creditCalls, 1); assert.equal(t.now().credit_state, 'done');
    const u = world(); await u.ask(); u.w.creditDoes = 'late'; u.tick('reply_ts'); u.tick('credit_ts'); await u.run(); assert.equal(u.now().credit_state, 'unsure'); assert.equal(u.w.sent.length, 0); const said = u.w.posts.length;
    await u.run(); await u.run(); assert.equal(u.w.creditCalls, 1); assert.equal(u.w.posts.length, said, 'it must not repeat itself');
    u.w.credits.push({ id: 'tx9', cents: 5998, at: new Date().toISOString() }); await u.run(); assert.equal(u.now().credit_state, 'done'); assert.equal(u.w.sent.length, 1);
    const x = world(); await x.ask(); x.w.creditDoes = 'late'; x.tick('credit_ts'); await x.run(); sql(`update support_cases set credit_at = now() - interval '11 minutes'`); await x.run(); assert.equal(x.now().credit_state, 'proposed'); assert.equal(inv(), 'failed,failed'); await x.run(); assert.equal(x.w.creditCalls, 1, 'a fresh check mark is needed');
  });
  await test('two threads for one customer: only one credit', async () => {
    const t = world(); t.w.asks.push({ ts: '2.1', user: 'U', text: `${EMAIL} vip credit?` }, { ts: '2.2', user: 'U', text: `${EMAIL} vip credit??` }); await t.run();
    for (const c of many('true')) t.w.msgs.get(c.credit_ts!)!.by.push('UBEN'); await t.run(); await t.run(); assert.equal(t.w.creditCalls, 1);
  });
  await test('the site\'s own credit job wins when it is already running', async () => {
    const t = world(); await t.ask(); t.tick('credit_ts'); sql(`update stripe_credit_invoices set allocation_status = 'processing' where stripe_invoice_id = 'in_0'`); await t.run(); assert.equal(t.w.creditCalls, 0); assert.equal(inv(), 'processing,failed');
  });
  await test('a server that stops half way is only read, not repeated', async () => {
    const t = world(); await t.ask(); sql(`update support_cases set credit_state = 'adding', credit_at = now(), credit_by = 'UBEN', covered = '{"stripe":[],"paypal":[]}'`); await t.run(); assert.equal(t.w.creditCalls, 0); assert.equal(t.now().credit_state, 'unsure');
  });
  await test('a new customer message needs a new approval', async () => {
    const t = world(); await t.ask(); t.tick('reply_ts'); t.tick('credit_ts'); t.w.talk.customerWroteAt = 200; await t.run(); await t.run(); assert.equal(t.w.sent.length, 0); assert.equal(t.now().credit_state, 'done'); assert.equal(t.now().reply_state, 'proposed'); assert(t.w.posts.some((p) => /written again/.test(p)));
    t.tick('reply_ts'); await t.run(); assert.equal(t.w.sent.length, 1); assert.equal(t.now().reply_state, 'sent');
    const u = world(); await u.ask(); u.w.mailDoes = 'lost'; u.tick('reply_ts'); u.tick('credit_ts'); await u.run(); await u.run(); assert.equal(u.w.sent.length, 1); assert.equal(u.now().reply_state, 'unsure');
  });
  await test('without Intercom the email is sent by hand, and what they wrote can be put on the case', async () => {
    const t = world({ noMail: true }); await t.ask(); assert(/by hand from Intercom/.test(t.msg('reply_ts'))); assert(/could not read their emails/.test(t.msg('credit_ts')));
    t.tick('reply_ts'); t.tick('credit_ts'); await t.run(); assert.equal(t.w.creditCalls, 1); assert.equal(t.w.sent.length, 0); assert(/can go out by hand now/.test(t.w.posts.at(-1)!));
    const u = world({ noMail: true }); sql(`insert into support_cases (channel, thread_ts, email, asked_by, seen) values ('C1', '1.5', '${EMAIL}', 'U', '{"conversations":[{"id":"900","email":"${EMAIL}","date":"2026-12-23T00:00:00Z","state":"closed","text":"My card was used by an unauthorized person"}]}')`); await u.run();
    assert(/not authorised/.test(u.msg('credit_ts')) && !/could not read their emails/.test(u.msg('credit_ts'))); assert(/telling us/.test(u.now().plan!.reply)); assert(/by hand/.test(u.msg('reply_ts')));
  });
  await test('practice mode changes nothing', async () => { const t = world(); sql('update support_config set live = false'); await t.ask(); assert(/Practice run/.test(t.msg('credit_ts'))); t.tick('credit_ts'); t.tick('reply_ts'); await t.run(); assert.equal(t.w.creditCalls + t.w.sent.length, 0); assert.equal(t.now().credit_state, 'proposed'); });
  await test('no Shopify account means nothing to approve', async () => { const t = world(); t.w.hasShopify = false; await t.ask(); assert.equal(t.now().credit_ts, null); assert(Array.from(t.w.msgs.values()).some((m) => /No credit can be approved/.test(m.all))); });
  await test('an old balance that never moved is added to the later payments', async () => {
    const t = world({ payments: ['2025-12-17', '2026-01-17', '2026-02-17', '2026-03-17', '2026-04-17', '2026-05-17'] });
    sql(`insert into support_old_balances values ('${EMAIL}', 120.95, 'active', 'no_customer', '2026-03-18', '2026-03-18')`);
    await t.ask(); const p = t.now().plan!; assert.equal(p.cents, 12095 + 2 * 2999); assert(/Old balance on Mar 18/.test(p.lines[0].text)); assert.deepEqual(p.doubts, []); assert.equal(p.asks.length, 2);
  });
  await test('a missed customer who now has an account becomes one case, only when that is switched on', async () => {
    const t = world(), found = async () => [{ email: EMAIL }]; assert.equal(await openMissed(t.d, found), 0);
    sql('update support_config set retry_missing = true'); assert.equal(await openMissed(t.d, found), 1); assert.equal(await openMissed(t.d, found), 0); assert.equal(t.w.creditCalls, 0);
  });
  console.log('all passed');
})().catch((e) => { console.error(e); process.exit(1); });
