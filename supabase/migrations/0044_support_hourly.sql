-- Support cases are now worked by one hourly job that reads Slack, instead of buttons that call in.
-- An approval is a ✅ from a named approver on the exact message. Still off by default.

alter table support_config
  add column channels    text[] not null default '{}',  -- Slack channel ids to read
  add column approvers   text[] not null default '{}',  -- Slack account ids whose ✅ counts
  add column seen_ts     text,                          -- newest question already read
  add column run_at      timestamptz,                   -- set while a run is at work
  add column slack_check jsonb;                         -- what the Slack app may do; never a key

alter table support_cases
  drop column card_ts,
  add column settle_ts text,   -- the message whose ✅ says the open points are settled
  add column credit_ts text,   -- the message whose ✅ approves the credit
  add column reply_ts  text,   -- the message whose ✅ approves the email
  add column seen      jsonb;  -- customer messages read by hand while Intercom is not connected

-- One run at a time. A run that died gives way after twenty minutes.
create function support_start_run() returns boolean language plpgsql set search_path = public as $$
begin
  update support_config set run_at = now() where id = 1 and enabled and (run_at is null or run_at < now() - interval '20 minutes');
  return found;
end $$;

create or replace function support_save_plan(p_case uuid, p_plan jsonb, p_why text) returns support_cases language plpgsql set search_path = public as $$
declare c support_cases;
begin
  select * into c from support_cases where id = p_case for update;
  if c.credit_state in ('adding','done','unsure') or c.reply_state in ('sending','sent','unsure') then return c; end if;
  update support_cases set plan = p_plan, version = version + 1, status = 'open', settled_by = null,
    settle_ts = null, credit_ts = null, reply_ts = null,
    credit_state = case when (p_plan->>'cents')::int > 0 then 'proposed' else 'none' end,
    reply_state  = case when coalesce(p_plan->>'reply','') <> '' then 'proposed' else 'none' end,
    credit_by = null, reply_by = null, updated_at = now()
    where id = p_case returning * into c;
  insert into support_case_events (case_id, what, detail) values (p_case, p_why, p_plan || jsonb_build_object('version', c.version));
  return c;
end $$;

-- The database checks the approver too, so no other code path can approve for someone else.
create function support_only_approvers() returns trigger language plpgsql set search_path = public as $$
begin
  if (new.settled_by is distinct from old.settled_by and new.settled_by is not null and not new.settled_by = any((select approvers from support_config where id = 1)::text[]))
    or (new.credit_by is distinct from old.credit_by and new.credit_by is not null and not new.credit_by = any((select approvers from support_config where id = 1)::text[]))
    or (new.reply_by is distinct from old.reply_by and new.reply_by is not null and not new.reply_by = any((select approvers from support_config where id = 1)::text[]))
    then raise exception 'not an approver'; end if;
  return new;
end $$;
create trigger support_only_approvers before update on support_cases for each row execute function support_only_approvers();

revoke all on function support_start_run, support_save_plan, support_only_approvers from public, anon, authenticated;
grant execute on function support_start_run, support_save_plan to service_role;
