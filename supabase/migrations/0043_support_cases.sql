-- Support cases answered and approved in Slack. Off by default: support_config.enabled and .live start false.
-- Service-role access only. Every state change that moves money or sends a message
-- goes through one of the functions below, so it happens once and leaves a record.

create table support_config (
  id         integer primary key default 1 check (id = 1),
  enabled    boolean not null default false,  -- answer questions in Slack at all
  live       boolean not null default false,  -- false: approvals are practice runs that change nothing
  retry_missing boolean not null default false, -- open a case when a missed customer gets a Shopify account
  updated_at timestamptz not null default now()
);
insert into support_config (id) values (1);

create table support_cases (
  id           uuid primary key default gen_random_uuid(),
  channel      text not null,
  thread_ts    text not null,
  email        text not null,
  asked_by     text not null,
  card_ts      text,
  status       text not null default 'new' check (status in ('new','reading','open','failed')),
  attempts     integer not null default 0,
  version      integer not null default 0,    -- goes up whenever what is being approved changes
  plan         jsonb,                          -- customer, amount, reason, reply: exactly what was shown
  settled_by   text,
  credit_state text not null default 'none' check (credit_state in ('none','proposed','adding','done','refused','unsure')),
  credit_by    text,
  credit_at    timestamptz,
  credit_ref   text,
  covered      jsonb,
  reply_state  text not null default 'none' check (reply_state in ('none','proposed','queued','sending','sent','refused','unsure')),
  reply_by     text,
  reply_at     timestamptz,
  reply_ref    text,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  unique (channel, thread_ts)                  -- Slack repeats events; one question makes one case
);
create index support_cases_customer_idx on support_cases ((plan->>'customerId'));

create table support_case_events (
  id      bigint generated always as identity primary key,
  case_id uuid not null references support_cases(id),
  at      timestamptz not null default now(),
  actor   text,                                -- Slack account, or null for the system
  what    text not null,
  detail  jsonb
);
create function support_events_fixed() returns trigger language plpgsql set search_path = '' as
$$ begin raise exception 'support_case_events is a record and cannot be changed'; end $$;
create trigger support_events_fixed before update or delete on support_case_events
  for each row execute function support_events_fixed();

alter table support_config enable row level security;
alter table support_cases enable row level security;
alter table support_case_events enable row level security;

-- What the old credit system (Voucherify) held in March 2026, copied once from the tool that ran the move.
create table support_old_balances (
  email   text primary key,
  bal     numeric not null,
  vs      text,               -- voucher status
  st      text,               -- success / already_migrated / no_customer / ...
  done    timestamptz,
  read_at timestamptz,
  log     jsonb
);
alter table support_old_balances enable row level security;

-- Saved PayPal payments, credit job results and balances for a customer's emails.
create function support_facts(p_emails text[]) returns json language sql stable set search_path = public as $$
  select json_build_object(
    'paypal', (select coalesce(json_agg(json_build_object('date',pt_date,'cents',gross_cents,'cur',currency,'st',status,'credit',credit_status,'err',credit_error,'back',refunded_at is not null,'cb',chargebacked_at is not null,'who',payer_name,'to',credit_shopify_customer_id,'e',array[lower(payer_email),lower(custom_field_email),lower(credit_email)])),'[]') from paypal_subscription_ledger where lower(payer_email) = any(p_emails) or lower(custom_field_email) = any(p_emails) or lower(credit_email) = any(p_emails)),
    'jobs', (select coalesce(json_agg(json_build_object('date',created_at,'cents',amount_paid,'status',allocation_status,'error',allocation_error,'cus',stripe_customer_id,'to',shopify_customer_id)),'[]') from stripe_credit_invoices where lower(customer_email) = any(p_emails)),
    'balance', (select coalesce(json_agg(json_build_object('cents',balance_cents,'at',ingested_at)),'[]') from store_credit_holders where lower(email) = any(p_emails)),
    'old', (select coalesce(json_agg(row_to_json(o)),'[]') from support_old_balances o where o.email = any(p_emails)),
    -- Credits this tool added, or may have added, and what each one covered.
    'cases', (select coalesce(json_agg(json_build_object('cents',(c.plan->>'cents')::int,'at',c.credit_at,'state',c.credit_state,'missing',c.plan->'missing','old',(c.plan->>'old')::boolean)),'[]') from support_cases c where c.credit_state in ('adding','done','unsure') and c.plan->'emails' ?| p_emails))
$$;

-- Show a new or changed proposal. Any earlier approval of this case falls away.
create function support_save_plan(p_case uuid, p_plan jsonb, p_why text) returns support_cases language plpgsql set search_path = public as $$
declare c support_cases;
begin
  select * into c from support_cases where id = p_case for update;
  if c.credit_state in ('adding','done','unsure') or c.reply_state in ('sending','sent','unsure') then return c; end if;
  update support_cases set plan = p_plan, version = version + 1, status = 'open', settled_by = null,
    credit_state = case when (p_plan->>'cents')::int > 0 then 'proposed' else 'none' end,
    reply_state  = case when coalesce(p_plan->>'reply','') <> '' then 'proposed' else 'none' end,
    credit_by = null, reply_by = null, updated_at = now()
    where id = p_case returning * into c;
  insert into support_case_events (case_id, what, detail) values (p_case, p_why, p_plan || jsonb_build_object('version', c.version));
  return c;
end $$;

-- An approver says the open points are settled. Only then can the credit be approved.
create function support_settle(p_case uuid, p_version int, p_by text) returns boolean language plpgsql set search_path = public as $$
begin
  update support_cases set settled_by = p_by, updated_at = now()
    where id = p_case and version = p_version and credit_state = 'proposed' and settled_by is null and plan->>'block' = '';
  if not found then return false; end if;
  insert into support_case_events (case_id, actor, what, detail) select p_case, p_by, 'points settled', plan->'doubts' from support_cases where id = p_case;
  return true;
end $$;

-- Take the right to add this credit, once. Returns 'ok' or the reason it was refused.
create function support_claim_credit(p_case uuid, p_version int, p_by text, p_read timestamptz) returns text language plpgsql set search_path = public as $$
declare c support_cases; cust text; mails text[]; s jsonb; p jsonb;
begin
  if not (select enabled and live from support_config where id = 1) then return 'off'; end if;
  select * into c from support_cases where id = p_case for update;
  if c.id is null or c.version <> p_version then return 'changed'; end if;
  if c.credit_state <> 'proposed' then return 'taken'; end if;
  if c.plan->>'block' <> '' then return 'blocked'; end if;
  if jsonb_array_length(c.plan->'doubts') > 0 and c.settled_by is null then return 'unsettled'; end if;
  cust := c.plan->>'customerId';
  if cust is null or p_read is null or p_read < now() - interval '2 minutes' then return 'changed'; end if;  -- must follow a fresh check
  select array_agg(e) into mails from jsonb_array_elements_text(c.plan->'emails') e;
  -- One credit at a time per customer, whichever thread it was asked in.
  perform pg_advisory_xact_lock(hashtext('support:' || cust));
  if exists (select 1 from support_cases o where o.id <> c.id and o.plan->>'customerId' = cust
      and (o.credit_state in ('adding','unsure') or (o.credit_state = 'done' and o.credit_at > now() - interval '15 minutes'))) then return 'other_case'; end if;
  -- The site's own credit jobs may be at work on the same payments, or have just finished.
  if exists (select 1 from stripe_credit_invoices i where lower(i.customer_email) = any(mails) and (i.allocation_status = 'processing' or (i.allocation_status = 'success' and i.processed_at > p_read)))
    or exists (select 1 from paypal_subscription_ledger l where (lower(l.payer_email) = any(mails) or lower(l.custom_field_email) = any(mails) or lower(l.credit_email) = any(mails))
      and (l.credit_status = 'processing' or (l.credit_status = 'allocated' and l.credit_allocated_at > p_read))) then return 'job_running'; end if;
  -- Take the payments this credit covers away from those jobs, so none is credited again later.
  with old as (select i.id, i.allocation_status st, i.allocation_error err from stripe_credit_invoices i
      join jsonb_to_recordset(c.plan->'missing') m(source text, date timestamptz, cents int) on m.source = 'Stripe' and m.cents = i.amount_paid and abs(extract(epoch from i.created_at - m.date)) < 216000
      where lower(i.customer_email) = any(mails) and i.allocation_status in ('pending','failed') for update of i),
    upd as (update stripe_credit_invoices i set allocation_status = 'skipped', allocation_error = 'covered by support case ' || c.id from old where i.id = old.id returning i.id)
    select coalesce(jsonb_agg(distinct jsonb_build_object('id', old.id, 'st', old.st, 'err', old.err)), '[]') into s from old join upd using (id);
  with old as (select l.id, l.credit_status st, l.credit_error err from paypal_subscription_ledger l
      join jsonb_to_recordset(c.plan->'missing') m(source text, date timestamptz, cents int) on m.source = 'PayPal' and m.cents = l.gross_cents and m.date::date = l.pt_date
      where (lower(l.payer_email) = any(mails) or lower(l.custom_field_email) = any(mails) or lower(l.credit_email) = any(mails)) and l.credit_status in ('pending','failed') for update of l),
    upd as (update paypal_subscription_ledger l set credit_status = 'skipped', credit_error = 'covered by support case ' || c.id from old where l.id = old.id returning l.id)
    select coalesce(jsonb_agg(distinct jsonb_build_object('id', old.id, 'st', old.st, 'err', old.err)), '[]') into p from old join upd using (id);
  update support_cases set credit_state = 'adding', credit_by = p_by, credit_at = now(), covered = jsonb_build_object('stripe', s, 'paypal', p), updated_at = now() where id = p_case;
  insert into support_case_events (case_id, actor, what, detail) values (p_case, p_by, 'credit approved',
    jsonb_build_object('version', p_version, 'customer', cust, 'email', c.plan->>'to', 'cents', c.plan->'cents', 'reason', c.plan->>'reason'));
  return 'ok';
end $$;

-- Record how adding the credit ended. 'refused' means Shopify certainly did not add it.
create function support_finish_credit(p_case uuid, p_state text, p_ref text, p_detail text) returns support_cases language plpgsql set search_path = public as $$
declare c support_cases;
begin
  if p_state not in ('done','refused','unsure') then raise exception 'bad state %', p_state; end if;
  select * into c from support_cases where id = p_case for update;
  if c.credit_state not in ('adding','unsure') or c.credit_state = p_state then return c; end if;
  if p_state = 'refused' then
    update stripe_credit_invoices i set allocation_status = o.st, allocation_error = o.err from jsonb_to_recordset(c.covered->'stripe') o(id uuid, st text, err text)
      where i.id = o.id and i.allocation_error = 'covered by support case ' || c.id;
    update paypal_subscription_ledger l set credit_status = o.st, credit_error = o.err from jsonb_to_recordset(c.covered->'paypal') o(id uuid, st text, err text)
      where l.id = o.id and l.credit_error = 'covered by support case ' || c.id;
  end if;
  update support_cases set credit_state = p_state, credit_ref = p_ref, updated_at = now(),
    credit_at = case when p_state = 'done' then now() else credit_at end,
    reply_state = case when p_state = 'refused' and reply_state = 'queued' then 'proposed' else reply_state end
    where id = p_case returning * into c;
  insert into support_case_events (case_id, what, detail) values (p_case, 'credit ' || p_state, jsonb_build_object('ref', p_ref, 'detail', p_detail));
  return c;
end $$;

-- Approve the email (p_by set), or send one that was waiting for the credit (p_by null).
-- 'queued': approved, goes out once the credit is in. 'send': the caller sends it now, once.
create function support_claim_reply(p_case uuid, p_version int, p_by text) returns text language plpgsql set search_path = public as $$
declare c support_cases; r text;
begin
  if not (select enabled and live from support_config where id = 1) then return 'off'; end if;
  select * into c from support_cases where id = p_case for update;
  if c.id is null or c.version <> p_version then return 'changed'; end if;
  if c.reply_state <> (case when p_by is null then 'queued' else 'proposed' end) then return 'taken'; end if;
  if coalesce(c.plan->>'conversationId','') = '' then return 'blocked'; end if;
  if (c.plan->>'cents')::int > 0 and c.credit_state <> 'done' then
    if p_by is null then return 'taken'; end if;
    if c.plan->>'block' <> '' or c.credit_state = 'refused' then return 'blocked'; end if;
    if jsonb_array_length(c.plan->'doubts') > 0 and c.settled_by is null then return 'unsettled'; end if;
    r := 'queued';
  else r := 'send'; end if;
  update support_cases set reply_state = case r when 'queued' then 'queued' else 'sending' end, reply_by = coalesce(p_by, reply_by), reply_at = now(), updated_at = now() where id = p_case;
  if p_by is not null then insert into support_case_events (case_id, actor, what, detail) values (p_case, p_by, 'email approved', jsonb_build_object('version', p_version, 'to', c.plan->>'replyTo', 'text', c.plan->>'reply')); end if;
  return r;
end $$;

create function support_finish_reply(p_case uuid, p_state text, p_ref text, p_detail text) returns support_cases language plpgsql set search_path = public as $$
declare c support_cases;
begin
  if p_state not in ('sent','refused','unsure','proposed') then raise exception 'bad state %', p_state; end if;
  update support_cases set reply_state = p_state, reply_ref = p_ref, updated_at = now() where id = p_case and reply_state in ('sending','unsure') and reply_state <> p_state returning * into c;
  if found then insert into support_case_events (case_id, what, detail) values (p_case, 'email ' || p_state, jsonb_build_object('ref', p_ref, 'detail', p_detail)); end if;
  select * into c from support_cases where id = p_case;
  return c;
end $$;

-- A changed email needs its own approval, and leaves an approved credit alone.
create function support_edit_reply(p_case uuid, p_version int, p_text text, p_seen bigint, p_by text) returns boolean language plpgsql set search_path = public as $$
begin
  update support_cases set plan = plan || jsonb_strip_nulls(jsonb_build_object('reply', p_text, 'customerWroteAt', p_seen)), version = version + 1, reply_state = 'proposed', reply_by = null, updated_at = now()
    where id = p_case and version = p_version and reply_state in ('proposed','queued','refused') and credit_state not in ('adding','unsure');
  if not found then return false; end if;
  insert into support_case_events (case_id, actor, what, detail) values (p_case, p_by, 'email changed', jsonb_build_object('text', p_text));
  return true;
end $$;

revoke all on support_config, support_old_balances, support_cases, support_case_events from anon, authenticated;
revoke all on function support_facts, support_save_plan, support_settle, support_claim_credit, support_finish_credit, support_claim_reply, support_finish_reply, support_edit_reply, support_events_fixed from public, anon, authenticated;
grant execute on function support_facts, support_save_plan, support_settle, support_claim_credit, support_finish_credit, support_claim_reply, support_finish_reply, support_edit_reply to service_role;
