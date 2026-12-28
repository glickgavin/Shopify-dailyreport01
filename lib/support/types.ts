export interface Plan {
  customerId: string | null; name: string; email: string; to: string; emails: string[];
  cents: number; reason: string; lines: { text: string; cents: number }[]; missing: { source: string; date: string; cents: number }[];
  old: boolean; block: string; doubts: string[]; findings: string[]; points: { state: 'ok' | 'open' | 'bad'; safe: string }[];
  reply: string; replyTo: string; conversationId: string; customerWroteAt: number; print: string;
}
export type CreditState = 'none' | 'proposed' | 'adding' | 'done' | 'refused' | 'unsure';
export type ReplyState = 'none' | 'proposed' | 'queued' | 'sending' | 'sent' | 'refused' | 'unsure';
export interface Case {
  id: string; channel: string; thread_ts: string; email: string; asked_by: string; card_ts: string | null;
  status: 'new' | 'reading' | 'open' | 'failed'; attempts: number; version: number; plan: Plan | null; settled_by: string | null;
  credit_state: CreditState; credit_by: string | null; credit_at: string | null; credit_ref: string | null;
  reply_state: ReplyState; reply_by: string | null; reply_at: string | null; reply_ref: string | null; updated_at: string;
}
export type Outcome = { state: 'done'; ref: string; detail?: string } | { state: 'refused' | 'unsure'; detail: string };
export interface Talk { id: string; email: string; shopifyId: string; customerWroteAt: number; replies: { id: string; at: number; text: string }[] }

/** Everything outside the rules, so tests can stand in for it. */
export interface Deps {
  config(): Promise<{ enabled: boolean; live: boolean; retry_missing?: boolean }>;
  approvers: string[];
  read(email: string): Promise<any>;                                        // facts for engine.analyse
  store: {
    asked(email: string): Promise<boolean>; // any case for this customer already
    open(c: { channel: string; thread_ts: string; email: string; asked_by: string }): Promise<Case | null>; // null: already asked
    get(id: string): Promise<Case | null>;
    startReading(id: string): Promise<Case | null>;
    set(id: string, patch: Partial<Case>): Promise<void>;
    stuck(): Promise<Case[]>;
    rpc<T>(name: string, args: Record<string, unknown>): Promise<T>;
  };
  shopify: {
    credit(customerId: string, cents: number): Promise<Outcome>;
    creditsSince(customerId: string, since: string): Promise<{ id: string; cents: number; at: string }[]>;
  };
  mail: { talk(id: string): Promise<Talk>; reply(id: string, text: string): Promise<Outcome> };
  slack: {
    post(channel: string, thread_ts: string | null, text: string, blocks?: unknown[]): Promise<string>;
    update(channel: string, ts: string, text: string, blocks: unknown[]): Promise<void>;
    only(channel: string, thread_ts: string, user: string, text: string): Promise<void>;
    form(trigger: string, view: unknown): Promise<void>;
  };
}
