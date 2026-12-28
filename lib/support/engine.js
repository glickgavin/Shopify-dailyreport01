/* Support desk rules. No network here: it takes the facts and returns findings and drafts.
   All amounts are in cents. Dates are ISO strings. Runs in the page and in Node tests. */
(function (root) {
  const DAY = 864e5;
  const t = d => new Date(d.length === 10 ? d + 'T12:00:00Z' : d).getTime();
  const usd = c => (c < 0 ? '-' : '') + '$' + (Math.abs(c) / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const day = d => { const x = new Date(t(d)); return `${MON[x.getUTCMonth()]} ${x.getUTCDate()}, ${x.getUTCFullYear()}`; };
  const month = d => { const x = new Date(t(d)); return `${MON[x.getUTCMonth()]} ${x.getUTCFullYear()}`; };
  const sum = (a, f) => a.reduce((n, x) => n + f(x), 0);
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

  // "r_orders credited this customer $39.99 USD in store credit."
  function parseCredit(e) {
    const m = /^(.*?) (credited|debited) this customer \$([\d,]+\.\d\d) ([A-Z]{3}) in store credit/.exec(e.message || '');
    if (!m) return null;
    return { date: e.createdAt, who: m[1], cents: Math.round(parseFloat(m[3].replace(/,/g, '')) * 100) * (m[2] === 'debited' ? -1 : 1), currency: m[4], byStaff: !!e.attributeToUser };
  }

  // Balance moves from the old credit system leave a block in the customer note.
  function parseMoves(note) {
    const out = [], re = /Voucherify Migration ---\s*Date: ([A-Z][a-z]{2}) (\d{1,2}), (\d{4})[\s\S]*?Balance Migrated: \$([\d,]+\.\d\d)/g;
    let m;
    while ((m = re.exec(note || ''))) out.push({ date: `${m[3]}-${String(MON.indexOf(m[1]) + 1).padStart(2, '0')}-${m[2].padStart(2, '0')}`, cents: Math.round(parseFloat(m[4].replace(/,/g, '')) * 100) });
    return out;
  }

  const WHY = {
    not_found: 'there was no Shopify account under this email when the payments came in',
    no_account: 'their Shopify record had no store credit account to add to',
    off: 'automatic crediting was switched off at the time',
    not_sent: 'the PayPal payment was logged but never passed on to Shopify',
    before_record: 'there was no Shopify account under this email when the payments came in',
    error: 'Shopify refused the credit',
    unknown: 'nothing on file says why',
  };
  function whyFrom(j) {
    if (!j) return null;
    const e = j.error || '';
    if (/customer_not_found/.test(e)) return 'not_found';
    if (/no_account/.test(e)) return 'no_account';
    if (/disabled/.test(e)) return 'off';
    if (j.source === 'PayPal' && j.status === 'pending') return 'not_sent';
    if (j.status === 'failed') return 'error';
    return null;
  }

  // Is this one person throughout? Runs before anything is said about adding credit.
  const SOFT = ['Intercom', 'Old store mail', 'Old credit balance'], hard = f => f.gaps.filter(g => !SOFT.includes(g));
  const words = n => String(n || '').toLowerCase().normalize('NFD').replace(/[^a-z\s-]/g, '').trim().split(/\s+/).filter(w => w.length > 1);
  const samePerson = (a, b) => { const x = words(a), y = words(b); return !x.length || !y.length || (x[x.length - 1] === y[y.length - 1] && x[0][0] === y[0][0]); };
  const street = p => (/^\s*\d+\s+\w+/.exec(p.line || '') || [''])[0].toLowerCase().replace(/\s+/g, ' ').trim() + '|' + String(p.zip || '').slice(0, 5);
  function identity(f, paid) {
    const i = f.identity, out = [], say = (state, text, safe) => out.push({ state, text, safe: safe || text });
    if (!i) return { level: 'check', points: [{ state: 'open', text: 'Names, cards and addresses were not compared.', safe: 'Names, cards and addresses were not compared.' }] };
    const named = i.people.filter(p => words(p.name).length), first = named[0];
    const odd = named.filter(p => !samePerson(p.name, first.name));
    if (odd.length) say('bad', `The names differ: ${[...new Map(named.map(p => [p.name, `${p.name} in ${p.from}`])).values()].join(', ')}.`, 'The names on the payments and the Shopify account differ.');
    else if (first) say('ok', `One name throughout: ${first.name}.`);
    if (i.cardOthers.length) say('bad', `The same card also pays under ${i.cardOthers.map(o => [o.name, o.email].filter(Boolean).join(', ')).join('; ')}.`, 'The same card also pays under another customer.');
    else if (i.cards) say('ok', 'The card is not used by any other Stripe customer.');
    if (i.creditedElsewhere) say('bad', `Credit from these payments went to ${plural(i.creditedElsewhere, 'other Shopify account')}.`);
    if (f.emails.length > 1) say('open', `They use more than one email: ${f.emails.join(', ')}. Confirm that each one is theirs.`, `They pay under ${f.emails.length} emails. Confirm that each one is theirs.`);
    else if (paid.length) say('ok', `Every payment is under ${f.email}.`);
    const homes = i.people.filter(p => p.line && p.zip).map(street), near = f.sameName || [];
    const housemates = near.filter(n => n.line && n.zip && homes.includes(street(n)));
    const funded = near.filter(n => !housemates.includes(n) && n.credits.length);
    if (housemates.length) say('bad', `A second Shopify account has the same name and address: ${housemates.map(n => n.email).join(', ')}.`, 'A second Shopify account has the same name and address.');
    if (funded.length) say('open', `${plural(funded.length, 'other account')} with this name also received credit (${funded.map(n => n.email).join(', ')}). Check that it is someone else.`, `${plural(funded.length, 'other account')} with this name also received credit. Check that it is someone else.`);
    if (near.length && !housemates.length && !funded.length) say('ok', `${plural(near.length, 'other customer')} with this name, none with credit or the same address.`);
    const sent = f.parcels || [], zips = [...new Set(i.people.map(p => String(p.zip || '').slice(0, 5)).filter(Boolean))];
    if (sent.length) {
      const strange = sent.filter(p => !samePerson(p.name, (first || {}).name)), away = sent.filter(p => p.zip && zips.length && !zips.includes(p.zip.slice(0, 5)));
      if (strange.length) say('bad', `An old store parcel under this email went to ${strange.map(p => p.name).join(', ')}.`, 'An old store parcel under this email went to a different name.');
      if (away.length) say('open', `${plural(away.length, 'old store parcel')} went to another postal code (${[...new Set(away.map(p => p.zip))].join(', ')}). It may be a gift or an old address.`, `${plural(away.length, 'old store parcel')} went to a different postal code.`);
      if (!strange.length && !away.length) say('ok', `${plural(sent.length, 'old store parcel')} went to ${sent[0].name}${zips.length && sent[0].zip ? ' at the postal code on the card account' : ''}, on ${sent.map(p => day(p.date)).join('; ')}.`, `${plural(sent.length, 'old store parcel')} went to the same name${zips.length && sent[0].zip ? ' and postal code' : ''}.`);
    }
    if (paid.some(p => t(p.date) < t(OLD_SYSTEM_END)) && !(f.customers || []).some(c => parseMoves(c.note).length)) {
      // Credit bought before Shopify could only be spent in the old store, and only after the first payment.
      const later = sent.filter(p => t(p.date) > Math.max(t(paid[0].date) + 7 * DAY, f.oldBalance ? t(f.oldBalance.at) : 0));
      const old = f.oldBalance;
      if (f.gaps.includes('Old store mail')) say('open', old ? `The old balance allows for anything spent up to ${day(old.at)}. Check that nothing was ordered from the old store after that.` : 'Old store orders could not be read, so credit may have been spent there.');
      else if (later.length) say('open', `${plural(later.length, 'old store parcel')} went out after the first payment, and may have been bought with old credit.`);
      else say('ok', 'Nothing else was shipped from the old store under this email, so the old credit does not look spent. The old store itself cannot be read here.');
    }
    if (hard(f).length) say('open', `${hard(f).join(' and ')} could not be read, so this check is not complete.`);
    return { level: out.some(p => p.state === 'bad') ? 'mixed' : out.some(p => p.state === 'open') ? 'check' : 'same', points: out };
  }

  const OLD_SYSTEM_END = '2026-03-02'; // first balance move into Shopify

  /* facts: { email, name, emails[], payments[{date,cents,source,kind,status,refunded,disputed,via,job}],
     jobs[{date,cents,status,error}] for Stripe, customers[{id,email,name,createdAt,orders,note,events[],eventsCut}],
     balance:{cents,asOf}|null, subscriptions[{status,cents,endedAt}], conversations[{date,state,text}],
     sameName[{email,credits[{date,cents}]}], gaps[] } */
  function analyse(f) {
    // One charge can show in both PayPal and Shopify, because Shopify takes PayPal too. Count it once.
    const all = f.payments.filter(p => p.status === 'succeeded' && p.kind === 'membership').map(p => ({ ...p, refunded: p.refunded || 0 }));
    for (const s of all.filter(p => p.source === 'Shopify' && p.via === 'paypal')) {
      const twin = all.find(p => p.source === 'PayPal' && !p.twin && p.cents === s.cents && Math.abs(t(p.date) - t(s.date)) < 2 * DAY);
      if (twin) { twin.twin = s.ref || true; twin.refunded = Math.max(twin.refunded, s.refunded); s.dup = true; }
    }
    const paid = all.filter(p => !p.dup).map(p => ({ ...p, net: Math.max(0, p.cents - p.refunded) })).sort((x, y) => t(x.date) - t(y.date));
    const events = f.customers.flatMap(c => c.events || []);
    const moves = events.map(parseCredit).filter(Boolean).sort((x, y) => t(x.date) - t(y.date));
    const migrated = f.customers.flatMap(c => parseMoves(c.note)).sort((x, y) => t(x.date) - t(y.date));
    const lastMove = migrated.length ? migrated[migrated.length - 1].date : null;
    const isMove = m => m.cents > 0 && !m.byStaff && migrated.some(g => g.cents === m.cents && Math.abs(t(g.date) - t(m.date)) < 2 * DAY);
    const credits = moves.filter(m => m.cents > 0 && !isMove(m));
    const recordFrom = f.customers.length ? f.customers.map(c => c.createdAt).sort((x, y) => t(x) - t(y))[0] : null;

    // The old system's last reading already holds every payment up to that day, less anything spent.
    let old = f.oldBalance && !f.oldBalance.moved && !migrated.length ? f.oldBalance : null;
    // Credits this tool added itself say which payments they covered, so nothing is offered twice, even before Shopify shows them.
    for (const k of f.toolCredits || []) {
      const c = credits.find(m => !m.covers && m.cents === k.cents && Math.abs(t(m.date) - t(k.at)) < 15 * 6e4) || { date: k.at, who: 'this tool', cents: k.cents, byStaff: true };
      c.covers = (k.missing || []).map(m => { const p = paid.find(x => !x.credit && x.source === m.source && x.cents === m.cents && Math.abs(t(x.date) - t(m.date)) < 6e4); if (p) p.credit = c; return p; }).filter(Boolean);
      if (k.old) old = null;
    }
    // Pair each credit with the newest unpaired payment before it; one credit can cover several months.
    for (const c of credits) {
      if (c.covers) continue;
      const open = paid.filter(p => !p.credit && t(p.date) <= t(c.date) + 1.5 * DAY && t(p.date) >= t(c.date) - (c.byStaff ? 1100 : 62) * DAY).reverse();
      for (const cents of [...new Set(open.map(p => p.cents))]) {
        const n = Math.round(c.cents / cents), same = open.filter(p => p.cents === cents);
        // Staff often round by hand, such as $240.00 for eight payments of $29.99.
        if (n < 1 || same.length < n || (c.byStaff ? Math.abs(c.cents - n * cents) > 100 : n > 4 || c.cents !== n * cents)) continue;
        c.covers = same.slice(0, n); c.covers.forEach(p => { p.credit = c; });
        break;
      }
      // One hand-made credit can also settle months at different prices in one go.
      if (!c.covers && c.byStaff && open.length > 1) {
        const due = open.filter(p => p.net && !(lastMove && t(p.date) <= t(lastMove)));
        const withOld = old && t(c.date) > t(old.at) ? old.cents + sum(due.filter(p => t(p.date) > t(old.at)), p => p.net) : null;
        if (withOld !== null && Math.abs(withOld - c.cents) <= 100) { c.covers = due; due.forEach(p => { p.credit = c; }); old = null; }
        else if (due.length && Math.abs(sum(due, p => p.net) - c.cents) <= 100) { c.covers = due; due.forEach(p => { p.credit = c; }); }
      }
    }
    // The same month credited twice, by two different routes.
    const doubles = credits.filter(c => !c.covers && !c.byStaff && paid.some(p => p.credit && p.credit !== c && p.credit.who !== c.who && p.cents === c.cents && Math.abs(t(p.date) - t(c.date)) < 4 * DAY));
    const spare = credits.filter(c => !c.covers && c.byStaff);

    for (const p of paid) {
      if (!p.net) { p.state = 'refunded'; continue; }
      if (p.credit) { p.state = p.credit.byStaff ? 'by_hand' : 'credited'; continue; }
      if (lastMove && t(p.date) <= t(lastMove)) { p.state = 'moved'; continue; }
      p.state = 'missing';
      const job = p.job || f.jobs.find(j => p.source === 'Stripe' && j.cents === p.cents && Math.abs(t(j.date) - t(p.date)) < 2.5 * DAY);
      p.old = t(p.date) < t(OLD_SYSTEM_END);
      p.why = whyFrom(job && { source: p.source, ...job }) || (!recordFrom || t(p.date) < t(recordFrom) ? 'before_record' : 'unknown');
    }
    if (old) for (const p of paid) if (p.state === 'missing' && t(p.date) <= t(old.at)) p.inOld = true;
    const missing = paid.filter(p => p.state === 'missing');
    const credited = paid.filter(p => p.state === 'credited' || p.state === 'by_hand');
    const recent = missing.filter(p => Date.now() - t(p.date) < 2 * DAY);
    const talk = f.conversations.map(c => c.text).join('\n') + '\n' + f.customers.map(c => (c.note || '').replace(/--- Voucherify Migration[\s\S]*?Balance Migrated: \S+/g, '')).join('\n');
    const flags = [];
    if (/unauthori[sz]ed|fraud|stolen|did ?n.?t (authori[sz]e|sign up)|did not (authori[sz]e|sign up)|never signed up|chargeback|scam/i.test(talk)) flags.push('unauthorised');
    if (f.payments.some(p => p.disputed)) flags.push('dispute');
    if (/\brefund|money back/i.test(f.conversations.map(c => c.text).join('\n'))) flags.push('refund');
    if (f.subscriptions.some(s => s.status === 'active' || s.status === 'trialing')) flags.push('active');
    else if (f.subscriptions.some(s => s.status === 'canceled')) flags.push('cancelled');
    if (f.subscriptions.some(s => s.status === 'past_due' || s.status === 'unpaid')) flags.push('card_failing');

    const total = sum(paid, p => p.net), miss = sum(missing, p => p.net), oldMiss = sum(missing.filter(p => p.old), p => p.net);
    let verdict = 'ok';
    if (!paid.length) verdict = hard(f).length ? 'incomplete' : 'no_payments';
    else if (!f.customers.length && f.gaps.includes('Shopify')) verdict = 'incomplete';
    else if (missing.length === paid.length) verdict = 'none_credited';
    else if (missing.length > recent.length) verdict = 'some_missing';
    else if (doubles.length) verdict = 'double';
    const twins = (f.sameName || []).filter(c => missing.length && c.credits.some(m => m.byStaff !== false && t(m.date) > t(missing[0].date)));
    const tookBack = -sum(moves.filter(m => m.byStaff && m.cents < 0 && doubles.some(d => t(d.date) < t(m.date))), m => m.cents);
    if (doubles.length && sum(doubles, d => d.cents) - tookBack >= miss) verdict = 'double';
    const whys = [...new Set(missing.map(p => p.why))].map(w => ({ why: w, text: WHY[w], n: missing.filter(p => p.why === w).length, cents: sum(missing.filter(p => p.why === w), p => p.net) })).sort((a, b) => b.n - a.n);
    // Never give an all-clear while a payment source is unread.
    const blind = hard(f).length > 0;
    if (blind && (verdict === 'ok' || verdict === 'no_payments')) verdict = 'incomplete';
    const near = s => paid.some(p => p.source === s && Date.now() - t(p.date) < 45 * DAY);
    if (near('Shopify') && (near('PayPal') || near('Stripe'))) flags.push('two_plans');
    const who = identity(f, paid);
    const r = { verdict, who, blind, spare, twins, old, paid, credited, missing, total, miss, oldMiss, doubles, whys, flags, moves, migrated, recordFrom, facts: f,
      other: f.payments.filter(p => p.kind !== 'membership' && p.status === 'succeeded'),
      declined: f.payments.filter(p => p.status === 'failed'),
      staff: moves.filter(m => m.byStaff) };
    r.credit = credit(r, tookBack); r.span = span(r.paid);
    r.headline = headline(r); r.next = next(r); r.staffDraft = staffDraft(r); r.customerDraft = customerDraft(r);
    return r;
  }

  // The credit to propose, how it was worked out, and what stands in the way. A person approves it; nothing here adds it.
  function credit(r, tookBack) {
    const rest = r.missing.filter(p => !p.inOld), due = sum(rest, p => p.net) + (r.old ? r.old.cents : 0);
    const lines = [...new Set(rest.map(p => p.net))].map(c => { const n = rest.filter(p => p.net === c).length; return { text: `${plural(n, 'payment')} of ${usd(c)}${r.old ? ' since then,' : ''} never added`, cents: n * c }; });
    if (r.old) lines.unshift({ text: `Old balance on ${day(r.old.at)}, never moved to Shopify`, cents: r.old.cents });
    const over = Math.max(0, sum(r.doubles, d => d.cents) - tookBack);
    if (over && due) lines.push({ text: 'Less credit already added twice', cents: -Math.min(over, due) });
    const cents = Math.max(0, due - over), f = r.facts;
    const to = f.customers.find(c => c.email.toLowerCase() === f.email) || f.customers[0] || null;
    let block = '';
    if (r.blind) block = 'Not everything could be read, so the amount is not safe to approve yet.';
    else if (r.who.level === 'mixed') block = 'The payments may belong to more than one person. Settle that first.';
    else if (r.missing.some(p => (p.cur || 'usd').toLowerCase() !== 'usd')) block = 'Some payments were not in US dollars, so the amount has to be worked out by hand.';
    else if (cents && !to) block = 'There is no Shopify account under this email to add credit to.';
    // An approval can answer these by itself. The rest have to be settled before one is offered.
    const asks = f.oldBalance && f.gaps.includes('Old store mail') ? r.who.points.filter(p => p.state === 'open' && /^The old balance allows/.test(p.safe)).map(p => p.safe) : [];
    const doubts = r.who.points.filter(p => p.state === 'open').map(p => p.safe);
    if (risky(r)) doubts.push(`${r.flags.includes('unauthorised') ? 'They say the charge was not authorised.' : 'The bank has a dispute open.'} Settle refund or credit first.`);
    else if (r.flags.includes('refund')) doubts.push('They have asked about a refund. Settle refund or credit first.');
    if (risky(r) || r.flags.includes('refund')) asks.push(doubts[doubts.length - 1]);
    if (r.old && r.credited.some(p => t(p.date) <= t(r.old.at))) doubts.push('Some months in the old balance were also credited in Shopify. Check that they are not counted twice.');
    if (r.oldMiss && !r.migrated.length && !r.old) doubts.push(`${usd(r.oldMiss)} of it was paid before March 2026, when credit was kept in Voucherify, and no note shows a balance moved to Shopify. Check the old balance there first.`);
    if (r.twins.length) doubts.push('Staff credited another account with the same name. This may already be settled there.');
    if (r.spare.length) doubts.push(`Staff also added ${usd(sum(r.spare, d => d.cents))} by hand, which may cover some of this.`);
    if (r.doubles.length) doubts.push(`${usd(sum(r.doubles, d => d.cents))} looks credited twice.`);
    return { cents, lines, to, block, doubts, asks, reason: r.missing.length ? `${plural(r.missing.length, 'VIP payment')}, ${span(r.missing)}, never became store credit` : '',
      confirm: doubts.length > 0 };
  }
  // Is the approved credit in Shopify? Looks only at credit added since the approval.
  function creditSeen(f, since, cents) {
    const now = f.customers.flatMap(c => c.events || []).map(parseCredit).filter(m => m && m.cents > 0 && t(m.date) >= t(since) - 5 * 6e4);
    return { found: now.some(m => m.cents === cents), times: now.filter(m => m.cents === cents).length, other: now.filter(m => m.cents !== cents) };
  }

  const risky = r => r.flags.includes('unauthorised') || r.flags.includes('dispute');
  function headline(r) {
    switch (r.verdict) {
      case 'incomplete': return 'Not enough was readable to answer this yet';
      case 'no_payments': return 'No membership payments found under this email';
      case 'none_credited': return `${plural(r.missing.length, 'payment')}, and none became store credit`;
      case 'some_missing': return `${r.missing.length} of ${r.paid.length} payments never became store credit`;
      case 'double': return `${plural(r.doubles.length, 'month')} may have been credited twice`;
      default: return 'Every payment is accounted for in store credit';
    }
  }
  function next(r) {
    const n = [];
    if (r.who.level === 'mixed') n.push('Two people may be mixed up here. Do not refund or add credit until the points marked above are settled.');
    else if (r.who.level === 'check' && r.miss) n.push('Settle the open points above first, so nobody else gets this money.');
    if (r.facts.gaps.length) n.push(`Could not read ${r.facts.gaps.join(' or ')}. Check there before relying on this.`);
    if (risky(r)) n.push(`${r.flags.includes('unauthorised') ? 'They say the charge was not authorised.' : 'The bank has a dispute open.'} Decide on a refund before adding any credit.`);
    if (risky(r) && (r.facts.parcels || []).length && r.who.level !== 'mixed') n.push(`Ask them about the order sent on ${day(r.facts.parcels[0].date)} to ${r.facts.parcels[0].name}, before treating it as fraud.`);
    if (r.verdict === 'incomplete') return n;
    else if (r.miss && r.flags.includes('refund')) n.push('They have mentioned a refund. Settle refund or credit first.');
    if (r.miss && r.verdict !== 'double' && !r.twins.length && r.who.level !== 'mixed') n.push(`Get the ${usd(r.credit.cents)} approved before ${risky(r) ? 'returning or adding it' : 'adding it'}.`);
    if (r.oldMiss && !r.migrated.length && !r.old) n.push(`${usd(r.oldMiss)} of it was paid before March 2026, when credit was kept in Voucherify, and no note shows a balance moved. Check the old balance there first.`);
    if (r.doubles.length) n.push(`${usd(sum(r.doubles, d => d.cents))} looks credited twice by two systems.${back(r)} Compare the orders before taking anything back.`);
    if (r.twins.length) n.push(`Another Shopify customer has the same name, and staff credited ${r.twins.map(c => c.credits.map(m => `${usd(m.cents)} there on ${day(m.date)}`).join(', ')).join('; ')}. If it is the same person, this may already be settled, so check before adding ${usd(r.miss)}.`);
    if (r.miss && r.spare.length) n.push(`Staff also added ${usd(sum(r.spare, d => d.cents))} by hand (${r.spare.map(d => day(d.date)).join('; ')}). Check whether that already covered some of this.`);
    if (r.flags.includes('two_plans')) n.push('They seem to be paying for two memberships at once. Ask whether they meant to.');
    if (r.verdict === 'no_payments') n.push('Ask which email their PayPal or card receipt goes to, then search again with that one.');
    if (r.flags.includes('card_failing')) n.push('The latest card payment is failing, so new credit will stop.');
    if (!n.length) n.push('Nothing to fix. The reply can go once you have read it.');
    return n;
  }
  const back = r => { const c = -sum(r.moves.filter(m => m.byStaff && m.cents < 0 && r.doubles.some(d => t(d.date) < t(m.date))), m => m.cents); return c ? ` Staff have since taken back ${usd(c)}.` : ''; };
  const span = a => a.length ? (month(a[0].date) === month(a[a.length - 1].date) ? month(a[0].date) : `${month(a[0].date)} to ${month(a[a.length - 1].date)}`) : '';

  function staffDraft(r) {
    const e = r.facts.email, L = [];
    if (r.verdict === 'incomplete') return `I could not read everything for ${e} yet, so please hold the reply.`;
    if (r.verdict === 'no_payments') return `I can't find any VIP payments under ${e} in Stripe or PayPal. Can you ask which email their receipt goes to?`;
    L.push(`${e} made ${plural(r.paid.length, 'VIP payment')}, ${usd(r.total)} in total, ${span(r.paid)}.`);
    if (r.miss) {
      L.push(`${r.missing.length === r.paid.length ? 'None of it reached' : `${plural(r.missing.length, 'payment')} (${usd(r.miss)}, ${span(r.missing)}) never reached`} their Shopify credit${r.whys[0].why === 'unknown' ? '' : `, mostly because ${r.whys[0].text}`}.`);
      if (r.doubles.length) L.push(`Another ${usd(sum(r.doubles, d => d.cents))} looks credited twice.${back(r)}`);
      if (r.twins.length) L.push('There is a second account with the same name that staff credited by hand, so please check that one first.');
      if (r.who.level === 'mixed') L.push('The payments may belong to more than one person, so please change nothing until that is checked.');
      else if (r.verdict !== 'double' || risky(r)) L.push(risky(r) ? 'They say the charge was not authorised, so please do not add credit yet. We need to settle the refund first.' : 'Please do not add it by hand until the amount is approved.');
    } else if (r.doubles.length) L.push(`It is all credited, and ${usd(sum(r.doubles, d => d.cents))} looks credited twice. Please check before replying.`);
    else L.push(`It is all in their store credit${r.facts.balance ? `. The balance was ${usd(r.facts.balance.cents)} on ${day(r.facts.balance.asOf)}` : ''}.`);
    return L.join(' ');
  }

  function customerDraft(r) {
    const first = ((r.facts.name || '').trim().split(/\s+/)[0] || 'there').replace(/^\w/, c => c.toUpperCase());
    const hi = `Hi ${first},\n\n`, bye = '\n\nStoryBoards support';
    if (r.blind || r.who.level === 'mixed') return '';
    if (r.verdict === 'no_payments') return hi + `Thank you for writing. I can't find VIP payments under ${r.facts.email}. Which email address does your PayPal or card receipt go to? The date and amount of one payment would help too. Please don't send any card numbers.` + bye;
    const last = r.paid[r.paid.length - 1], stopped = r.flags.includes('cancelled') && !r.flags.includes('active');
    const c = r.credit, use = `To use it, sign in at checkout with ${(c.to || {}).email || r.facts.email} and choose store credit.`;
    if (risky(r)) return hi + `Thank you for telling us, and I'm sorry for the worry this has caused. The charge you asked about is a StoryBoards VIP Club membership. It started on ${day(r.paid[0].date)} at ${usd(r.paid[0].cents)} a month, and the last payment was on ${day(last.date)}.${(r.facts.parcels || []).length ? ` It began with a photo board order that we shipped to ${r.facts.parcels[0].name} on ${day(r.facts.parcels[0].date)}.` : ''}${stopped ? ' The membership is now cancelled, so there will be no more charges.' : ''}\n\n${c.cents ? `Your payments should have become store credit, and ${r.missing.length === r.paid.length ? 'none of them did' : 'some of them did not'}. We have now added ${usd(c.cents)} to your account. ${use}\n\n` : ''}If you did not ${(r.facts.parcels || []).length ? 'place that order' : 'sign up for it'}, please reply and tell us, and we will look into it with you.` + bye;
    if (r.verdict === 'double') return '';
    if (r.miss) return hi + `Thank you for your patience. I checked your VIP payments, and ${r.missing.length === r.paid.length ? `your ${plural(r.missing.length, 'payment')} (${span(r.missing)})` : `${plural(r.missing.length, 'payment')} (${span(r.missing)})`} did not reach your store credit. That was a fault on our side, and I'm sorry.\n\nWe have now added ${usd(c.cents)} to your account. ${use}` + bye;
    return hi + `Thank you for writing. I checked your VIP payments, and each one has been added to your store credit.${r.facts.balance ? ` Your balance was ${usd(r.facts.balance.cents)} on ${day(r.facts.balance.asOf)}.` : ''}\n\nTo use it, sign in at checkout with ${(r.facts.customers[0] || {}).email || r.facts.email} and choose store credit.` + bye;
  }

  const api = { analyse, creditSeen, parseCredit, parseMoves, usd, day, month, WHY };
  if (typeof module !== 'undefined') module.exports = api; else root.Desk = api;
})(typeof window === 'undefined' ? globalThis : window);
