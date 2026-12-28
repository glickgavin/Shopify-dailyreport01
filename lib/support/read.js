/* Reads one customer's facts through the viewer's own connectors. Reads only.
   call(server, tool, input) returns the tool's answer; analyse() in engine.js does the thinking. */
(function (root) {
  const STRIPE = 'acct_1CpFxZAx09Cu7UHt', REPORTS = 'kztxlpfrullqzphkvkiv';
  const cents = a => Math.round(parseFloat(a || 0) * 100);
  const iso = s => new Date(s * 1000).toISOString();
  const cleanEmail = s => { const e = String(s || '').trim().toLowerCase(); return /^[a-z0-9][a-z0-9._%+-]*@[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(e) ? e : null; };
  const strip = h => String(h || '').replace(/<(br|\/p|\/div)[^>]*>/gi, ' ').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&rsquo;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();

  // Connectors answer as an object, as JSON text, or as JSON between marker tags.
  function unwrap(v) {
    if (v == null) throw new Error('empty answer');
    if (typeof v === 'object') {
      if (typeof v.result === 'string') return unwrap(v.result);
      if (Array.isArray(v.content)) return unwrap(v.content.map(c => c.text || '').join('\n'));
      return v;
    }
    const tag = /<(untrusted-[\w-]+)[^>\n]*>\s*\n([\s\S]*?)\n\s*<\/\1>/.exec(v);
    const text = (tag ? tag[2] : v).trim();
    try { const j = JSON.parse(text); return typeof j === 'object' && j && typeof j.result === 'string' ? unwrap(j.result) : j; } catch (e) {
      const m = /[[{][\s\S]*[\]}]/.exec(text);
      if (m) return JSON.parse(m[0]);
      throw new Error(text.slice(0, 160));
    }
  }

  const CUSTOMER = `query($q: String!) { customers(first: 10, query: $q) { edges { node {
    id displayName defaultEmailAddress { emailAddress } defaultAddress { address1 zip } createdAt numberOfOrders note
    events(first: 100, reverse: true) { pageInfo { hasNextPage } edges { node { createdAt message attributeToUser } } }
    orders(first: 50, reverse: true) { edges { node { name createdAt cancelledAt app { name } paymentGatewayNames
      totalRefundedSet { shopMoney { amount } } lineItems(first: 20) { edges { node { title discountedTotalSet { shopMoney { amount } } } } } } } } } } } }`;

  // Balances the old credit system held in March 2026, and whether each one was moved to Shopify.
  const OLD_PROJECT = '';
  const oldSql = es => `select m.email, m.voucherify_balance bal, m.voucher_status vs, m.shopify_status st, m.processed_at done, (select max(v.created_at) from voucher_balances_cache v where v.voucher_code = m.voucher_code) read_at, (select json_agg(json_build_object('bal', x.voucherify_balance, 'at', x.created_at, 'ok', x.success)) from voucherify_migrations x where x.email = m.email) log from migration_customers m where m.email in (${es})`;
  function oldBalance(rows) {
    const each = (rows || []).filter(r => !['error', 'unknown', 'not_found'].includes(r.vs)).map(r => {
      const bal = Math.round(+r.bal * 100), log = r.log || [];
      // A log entry that repeats the saved reading was not read again, so it keeps the older date.
      const reads = [{ cents: bal, at: r.read_at || r.done }, ...log.map(l => ({ cents: Math.round(+l.bal * 100), at: l.at })).filter(l => l.cents !== bal)].filter(x => x.at);
      reads.sort((a, b) => new Date(b.at) - new Date(a.at));
      return reads[0] && { ...reads[0], moved: ['success', 'already_migrated'].includes(r.st) || log.some(l => l.ok) };
    }).filter(Boolean);
    if (!each.length) return null;
    return { cents: each.reduce((n, x) => n + x.cents, 0), at: new Date(each.map(x => +new Date(x.at)).sort((a, b) => a - b)[0]).toISOString(), moved: each.some(x => x.moved) };
  }

  const SAME_NAME = `query($q: String!) { customers(first: 10, query: $q) { edges { node {
    displayName numberOfOrders defaultEmailAddress { emailAddress } defaultAddress { address1 zip } events(first: 40, reverse: true) { edges { node { createdAt message attributeToUser } } } } } } }`;

  async function read(input, call, step = () => {}) {
    const email = cleanEmail(input);
    if (!email) throw new Error('That does not look like an email address.');
    const gaps = [], ask = async (server, tool, args) => unwrap(await call(server, tool, args));
    const attempt = async (name, fn, none) => { step(name, 'busy'); try { const v = await fn(); step(name, 'done'); return v; } catch (e) { gaps.push(name); step(name, 'failed', e && (e.message || e.code)); return none; } };
    const list = a => a.map(e => `'${e}'`).join(','); // every address passed cleanEmail, so it holds no quote

    // 1. Saved PayPal payments, credit job results and balances, and any second email the customer pays with.
    const sql = es => `select json_build_object(
      'paypal', (select coalesce(json_agg(json_build_object('date',pt_date,'cents',gross_cents,'cur',currency,'st',status,'credit',credit_status,'err',credit_error,'back',refunded_at is not null,'cb',chargebacked_at is not null,'who',payer_name,'to',credit_shopify_customer_id,'e',array[lower(payer_email),lower(custom_field_email),lower(credit_email)])),'[]') from paypal_subscription_ledger where lower(payer_email) in (${es}) or lower(custom_field_email) in (${es}) or lower(credit_email) in (${es})),
      'jobs', (select coalesce(json_agg(json_build_object('date',created_at,'cents',amount_paid,'status',allocation_status,'error',allocation_error,'cus',stripe_customer_id,'to',shopify_customer_id)),'[]') from stripe_credit_invoices where lower(customer_email) in (${es})),
      'balance', (select coalesce(json_agg(json_build_object('cents',balance_cents,'at',ingested_at)),'[]') from store_credit_holders where lower(email) in (${es}))) as facts`;
    const saved = await attempt('PayPal', async () => {
      const go = async es => { if (call.facts) return call.facts(es); const r = await ask('Supabase', 'execute_sql', { project_id: REPORTS, query: sql(list(es)) }); return r[0].facts; };
      const first = await go([email]);
      const more = [...new Set(first.paypal.flatMap(p => p.e).map(cleanEmail).filter(Boolean))].filter(e => e !== email).slice(0, 4);
      return { ...(more.length ? await go([email, ...more]) : first), more };
    }, { paypal: [], jobs: [], balance: [], more: [] });
    const emails = [email, ...saved.more];

    const [old, stripe, customers, conversations, parcels] = await Promise.all([
      attempt('Old credit balance', async () => oldBalance(call.facts ? saved.old : (await ask('Lovable', 'query_database', { project_id: OLD_PROJECT, sql: oldSql(list(emails)) })).rows), null),
      attempt('Stripe', async () => {
        const get = (op, parameters) => ask('Stripe', 'stripe_api_read', { stripe_api_operation_id: op, stripe_context: STRIPE, livemode: true, parameters });
        const found = (await Promise.all(emails.map(e => get('GetCustomers', { email: e, limit: 10 })))).flatMap(r => r.data);
        const ids = [...new Set([...found.map(c => c.id), ...saved.jobs.map(j => j.cus).filter(Boolean)])];
        const charges = [], subs = [];
        await Promise.all(ids.map(async id => {
          let after, pages = 0, r;
          do { r = await get('GetCharges', { customer: id, limit: 25, ...(after ? { starting_after: after } : {}) }); charges.push(...r.data); after = r.data.length && r.data[r.data.length - 1].id; } while (r.has_more && after && ++pages < 12);
          subs.push(...(await get('GetSubscriptions', { customer: id, status: 'all', limit: 20 })).data);
        }));
        // The same card under someone else's email is the clearest sign of a mix-up.
        const prints = [...new Set(charges.map(c => (((c.payment_method_details || {}).card) || {}).fingerprint).filter(p => /^\w+$/.test(p || '')))].slice(0, 4);
        const strangers = (await Promise.all(prints.map(p => get('GetChargesSearch', { query: [`payment_method_details.card.fingerprint:"${p}"`, ...ids.map(id => `-customer:"${id}"`)].join(' AND '), limit: 20 })))).flatMap(s => s.data);
        const others = await Promise.all([...new Set(strangers.map(c => c.customer).filter(Boolean))].slice(0, 5).map(async id => { const c = await get('GetCustomersCustomer', { customer: id }); return { email: c.email || '', name: c.name || '' }; }));
        return { name: (found[0] || {}).name, charges, subs, people: found.map(c => ({ name: c.name || '', zip: (c.address || {}).postal_code || '', line: (c.address || {}).line1 || '' })), cards: prints.length, others };
      }, { charges: [], subs: [], people: [], others: [], cards: 0 }),
      attempt('Shopify', async () => {
        const r = await ask('Shopify', 'graphql_query', { query: CUSTOMER, variables: { q: emails.map(e => `email:"${e}"`).join(' OR ') } });
        if (!r.data || !r.data.customers) throw new Error('no customer list came back');
        return r.data.customers.edges.map(e => e.node).filter(n => emails.includes(((n.defaultEmailAddress || {}).emailAddress || '').toLowerCase()));
      }, []),
      attempt('Intercom', async () => (await Promise.all(emails.map(e => ask('Intercom', 'search_conversations', { source_author_email: e, per_page: 10 })))).flatMap(r => r.conversations || []), []),
      // The old store's shipping mails, October 2024 to June 2026. Gmail bundles about 100 customers to a thread.
      attempt('Old store mail', async () => {
        const mine = [];
        await Promise.all(emails.map(async e => {
          const hits = (await ask('Gmail', 'search_threads', { query: `to:${e} from:tracking@shipstation.com`, view: 'THREAD_VIEW_IDS_ONLY', pageSize: 10 })).threads || [];
          await Promise.all(hits.slice(0, 8).map(async h => {
            const all = (await ask('Gmail', 'get_thread', { threadId: h.id, messageFormat: 'MINIMAL' })).messages || [];
            mine.push(...all.filter(m => (m.toRecipients || []).some(t => t.toLowerCase() === e)));
          }));
        }));
        mine.sort((a, b) => (a.date < b.date ? -1 : 1));
        return Promise.all(mine.slice(0, 12).map(async m => {
          const full = await ask('Gmail', 'get_message', { messageId: m.id, messageFormat: 'PLAIN_TEXT' });
          const body = full.plaintextBody || '', get = re => (re.exec(body) || re.exec(m.snippet || '') || [])[1] || '';
          return { date: m.date, order: get(/your order \(#([\w-]+?)(?:_\d+)?\)/), name: get(/Dear ([^,]{2,60}),/).trim(), zip: get(/postal_code=([\w-]+)/) };
        }));
      }, []),
    ]);

    // Board orders were invoiced through Stripe too; those carry the order number on the bank statement line.
    const plans = stripe.subs.map(s => s.plan && s.plan.amount).filter(Boolean);
    const isVip = c => /^(Invoice|Subscription)\b/i.test(c.description || '') && !/\d{4}-\d{4}/.test(c.calculated_statement_descriptor || c.statement_descriptor || '') && (plans.includes(c.amount) || c.amount <= 4999);

    // People sometimes pay under one email and shop under another. Staff may have settled it on the other account.
    const name = ((customers[0] || {}).displayName || stripe.name || '').trim();
    const words = name.split(/\s+/).map(w => w.replace(/[^\p{L}'-]/gu, '')).filter(w => w.length > 1);
    let sameName = [];
    if (words.length > 1) {
      try {
        const r = await ask('Shopify', 'graphql_query', { query: SAME_NAME, variables: { q: `first_name:"${words[0]}" AND last_name:"${words[words.length - 1]}"` } });
        sameName = r.data.customers.edges.map(e => e.node).map(n => ({ name: n.displayName, orders: +n.numberOfOrders, zip: (n.defaultAddress || {}).zip || '', line: (n.defaultAddress || {}).address1 || '', email: (n.defaultEmailAddress || {}).emailAddress || '', events: n.events.edges.map(e => e.node) }))
          .filter(n => n.email && !emails.includes(n.email.toLowerCase()));
      } catch (e) { /* only a hint, so the answer stands without it */ }
    }

    const payments = [
      ...saved.paypal.filter(p => p.cents > 0).map(p => ({ date: p.date, cents: p.cents, cur: p.cur, source: 'PayPal', kind: 'membership', status: p.st === 'S' ? 'succeeded' : 'other', refunded: p.back || p.cb ? p.cents : 0, disputed: p.cb, job: { status: p.credit, error: p.err } })),
      ...stripe.charges.map(c => ({ date: iso(c.created), cents: c.amount, cur: c.currency, source: 'Stripe', kind: isVip(c) ? 'membership' : 'order', status: c.status, refunded: c.amount_refunded, disputed: c.disputed, label: c.description || '' })),
      ...customers.flatMap(c => c.orders.edges.map(e => e.node)).filter(o => !o.cancelledAt).flatMap(o => {
        const lines = o.lineItems.edges.map(e => e.node), vip = lines.filter(l => /\bVIP (Club )?Membership\b/i.test(l.title));
        return vip.map(l => ({ date: o.createdAt, cents: cents(l.discountedTotalSet.shopMoney.amount), source: 'Shopify', kind: 'membership', status: 'succeeded', ref: o.name, via: o.paymentGatewayNames.includes('paypal') ? 'paypal' : 'card', refunded: lines.length === 1 ? cents(o.totalRefundedSet.shopMoney.amount) : 0 })).filter(p => p.cents > 0);
      }),
    ];
    const parseCredit = root.Desk ? root.Desk.parseCredit : require('./engine.js').parseCredit;
    const paid = customers.map(c => c.id), sentTo = [...saved.paypal, ...saved.jobs].map(p => p.to).filter(Boolean).map(x => String(x).replace(/\D/g, ''));
    const bal = saved.balance.slice().sort((a, b) => b.cents - a.cents);
    return {
      email, emails, name, sameName: sameName.map(({ events, ...n }) => ({ ...n, credits: events.map(parseCredit).filter(c => c && c.cents > 0) })), payments, jobs: saved.jobs, gaps, parcels, oldBalance: old, toolCredits: saved.cases || [],
      identity: { cards: stripe.cards, cardOthers: stripe.others, people: [...stripe.people.map(p => ({ ...p, from: 'Stripe' })), ...[...new Set(saved.paypal.map(p => p.who).filter(Boolean))].map(n => ({ name: n, from: 'PayPal' })), ...customers.map(c => ({ name: c.displayName || '', zip: (c.defaultAddress || {}).zip || '', line: (c.defaultAddress || {}).address1 || '', from: 'Shopify' }))],
        creditedElsewhere: customers.length ? [...new Set(sentTo)].filter(id => !paid.some(p => p.replace(/\D/g, '') === id)).length : 0 },
      customers: customers.map(c => ({ id: c.id, email: c.defaultEmailAddress.emailAddress, name: c.displayName, createdAt: c.createdAt, orders: +c.numberOfOrders, note: c.note, events: c.events.edges.map(e => e.node), eventsCut: c.events.pageInfo.hasNextPage })),
      balance: bal.length ? { cents: bal.reduce((n, b) => n + b.cents, 0), asOf: bal[0].at } : null,
      subscriptions: stripe.subs.map(s => ({ status: s.status, cents: s.plan && s.plan.amount, endedAt: s.ended_at && iso(s.ended_at) })),
      conversations: conversations.map(c => ({ id: c.id, email: ((c.source || {}).author || {}).email || '', date: iso(c.created_at), state: c.state, subject: strip((c.source || {}).subject), text: strip((c.source || {}).body) })).sort((a, b) => (a.date < b.date ? 1 : -1)),
    };
  }
  const api = { read, unwrap, oldBalance, cleanEmail, strip, CUSTOMER };
  if (typeof module !== 'undefined') module.exports = api; else root.Reader = api;
})(typeof window === 'undefined' ? globalThis : window);
