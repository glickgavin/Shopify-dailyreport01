import { createHmac, timingSafeEqual } from 'crypto';

/** Slack signs every request it sends. Anything unsigned, altered or older than five minutes is dropped. */
export function fromSlack(raw: string, headers: Headers, secret = process.env.SUPPORT_SLACK_SIGNING_SECRET, now = Date.now()): boolean {
  const at = headers.get('x-slack-request-timestamp') ?? '', sig = headers.get('x-slack-signature') ?? '';
  if (!secret || !/^\d+$/.test(at) || Math.abs(now / 1000 - Number(at)) > 300) return false;
  const want = Buffer.from('v0=' + createHmac('sha256', secret).update(`v0:${at}:${raw}`).digest('hex')), got = Buffer.from(sig);
  return got.length === want.length && timingSafeEqual(got, want);
}

/**
 * Slack wants an answer within three seconds, and a customer check takes longer. Vercel keeps the
 * function alive for work handed to waitUntil; elsewhere the work is simply waited for.
 */
export async function afterwards(work: Promise<unknown>): Promise<void> {
  const safe = work.catch((e) => console.error(`[support] ${(e as Error).message}`));
  const ctx = (globalThis as any)[Symbol.for('@vercel/request-context')]?.get?.();
  if (ctx?.waitUntil) ctx.waitUntil(safe); else await safe;
}
