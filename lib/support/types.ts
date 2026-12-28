export interface Plan {
  customerId: string | null; name: string; email: string; to: string; emails: string[];
  cents: number; reason: string; lines: { text: string; cents: number }[]; missing: { source: string; date: string; cents: number }[];
  old: boolean; block: string;
  doubts: string[];   // to be settled before an approval is offered
  asks: string[];     // what an approval of the credit also says
  findings: string[]; points: { state: 'ok' | 'open' | 'bad'; safe: string }[];
  reply: string; replyTo: string; conversationId: string; customerWroteAt: number; print: string;
}
export type CreditState = 'none' | 'proposed' | 'adding' | 'done' | 'refused' | 'unsure';
export type ReplyState = 'none' | 'proposed' | 'queued' | 'sending' | 'sent' | 'refused' | 'unsure';
export interface Case {
  id: string; channel: string; thread_ts: string; email: string; asked_by: string; seen: { conversations: any[] } | null;
  settle_ts: string | null; credit_ts: string | null; reply_ts: string | null;
  status: 'new' | 'reading' | 'open' | 'failed'; attempts: number; version: number; plan: Plan | null; settled_by: string | null;
  credit_state: CreditState; credit_by: string | null; credit_at: string | null; credit_ref: string | null;
  reply_state: ReplyState; reply_by: string | null; reply_at: string | null; reply_ref: string | null; updated_at: string;
}
export interface Config { enabled: boolean; live: boolean; retry_missing: boolean; channels: string[]; approvers: string[]; seen_ts: string | null; worked_at: string | null }
export type Outcome = { state: 'done'; ref: string; detail?: string } | { state: 'refused' | 'unsure'; detail: string };
export interface Talk { id: string; email: string; shopifyId: string; customerWroteAt: number; replies: { id: string; at: number; text: string }[] }
/** Who put a ✅ on one of the tool's own messages, by Slack account, and whether that message was changed since. */
export interface Mark { by: string[]; edited: boolean }

/** Everything outside the rules, so tests can stand in for it. */
export interface Deps {
  config(): Promise<Config>;
  setConfig(patch: Record<string, unknown>): Promise<void>;
  read(email: string): Promise<any>;                                        // facts for engine.analyse
  store: {
    asked(email: string): Promise<boolean>; // any case for this customer already
    open(c: { channel: string; thread_ts: string; email: string; asked_by: string }): Promise<Case | null>; // null: already asked
    get(id: string): Promise<Case | null>;
    set(id: string, patch: Partial<Case>): Promise<void>;
    note(id: string, what: string, detail: unknown): Promise<void>; // into the case's record
    fresh(): Promise<Case[]>;    // not answered yet
    halfway(): Promise<Case[]>;  // something was started and not confirmed
    waiting(): Promise<Case[]>;  // waiting for a ✅
    rpc<T>(name: string, args: Record<string, unknown>): Promise<T>;
  };
  shopify: {
    orderEmail(number: string): Promise<string | null>; // null: no such order
    credit(customerId: string, cents: number): Promise<Outcome>;
    creditsSince(customerId: string, since: string): Promise<{ id: string; cents: number; at: string }[]>;
  };
  mail: { talk(id: string): Promise<Talk>; reply(id: string, text: string): Promise<Outcome> };
  slack: {
    check(channels: string[]): Promise<Record<string, unknown>>;
    questions(channel: string, after: string): Promise<{ ts: string; user: string; text: string }[]>; // new messages by people, oldest first
    marks(channel: string, thread_ts: string): Promise<Record<string, Mark>>;                          // by message ts, the tool's own messages only
    post(channel: string, thread_ts: string | null, text: string, blocks?: unknown[]): Promise<string>;
    update(channel: string, ts: string, text: string, blocks: unknown[]): Promise<void>;
  };
}
