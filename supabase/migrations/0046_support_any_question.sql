-- Any support question, answered with rules that people approved. Off until answer_any is true and the site has an AI key.
-- A rule only guides wording and next steps. It can never add credit, refund, change an order or send anything.
alter table support_config add column answer_any boolean not null default false;

create table support_rules (
  id           uuid primary key default gen_random_uuid(),
  topic        text not null,
  applies_when text not null,
  what_to_do   text not null,
  state        text not null default 'proposed' check (state in ('proposed','active','retired')),
  question_id  uuid,                      -- the question it was learned from
  replaces     uuid references support_rules(id),
  written_by   text not null,             -- Slack account whose words it came from
  post_ts      text,                      -- the message whose ✅ saves it
  approved_by  text,
  approved_at  timestamptz,
  created_at   timestamptz not null default now(),
  -- A rule is about every customer, so it never holds an email address, an order number or a phone number.
  check ((topic || ' ' || applies_when || ' ' || what_to_do) !~* '@[a-z0-9-]+\.|\d{5,}')
);
create table support_questions (
  id         uuid primary key default gen_random_uuid(),
  channel    text not null,
  thread_ts  text not null,
  asked_by   text not null,
  words      text not null,
  orders     text[] not null default '{}',
  emails     text[] not null default '{}',
  status     text not null default 'new' check (status in ('new','answered','ignored','failed')),
  attempts   integer not null default 0,
  answer     jsonb,
  rule_id    uuid references support_rules(id),
  heard_ts   text,                        -- newest reply in the thread already read
  created_at timestamptz not null default now(),
  unique (channel, thread_ts)
);
alter table support_rules add foreign key (question_id) references support_questions(id);
alter table support_rules enable row level security;
alter table support_questions enable row level security;

-- A rule starts to count only here, on the ✅ of a named approver. The one it replaces stops counting.
create function support_approve_rule(p_rule uuid, p_by text) returns boolean language plpgsql set search_path = public as $$
declare r support_rules;
begin
  if not p_by = any((select approvers from support_config where id = 1)::text[]) then raise exception 'not an approver'; end if;
  update support_rules set state = 'active', approved_by = p_by, approved_at = now() where id = p_rule and state = 'proposed' returning * into r;
  if not found then return false; end if;
  if r.replaces is not null then
    update support_rules set state = 'retired' where id = r.replaces;
    update support_questions set rule_id = r.id where rule_id = r.replaces;
  end if;
  update support_questions set rule_id = r.id where id = r.question_id;
  return true;
end $$;

revoke all on support_rules, support_questions from anon, authenticated;
revoke all on function support_approve_rule from public, anon, authenticated;
grant execute on function support_approve_rule to service_role;
