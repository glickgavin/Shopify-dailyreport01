import { supabaseAdmin } from '@/lib/supabase';
import { lookupCustomerIdByEmail } from '@/lib/store-credit';

const db = supabaseAdmin as any;

export interface Found { email: string; customerId: string; payments: number; cents: number }

/**
 * Customers whose payments failed because Shopify had no account for them, and who have one now.
 * It adds nothing. Older payments, and credit that staff added by hand, are not in this table, so
 * the job cannot know the right amount by itself: each customer found goes to an approver as a
 * support case, where every payment and credit is read again and the credit is added at most once.
 */
export async function findNewlyReachable(limit = 25): Promise<Found[]> {
  const { data, error } = await db.from('stripe_credit_invoices').select('customer_email, amount_paid')
    .eq('allocation_status', 'failed').or('allocation_error.like.customer_not_found%,allocation_error.like.no_account%');
  if (error) throw new Error(error.message);
  const by = new Map<string, { n: number; cents: number }>();
  for (const r of data ?? []) {
    const e = String(r.customer_email ?? '').toLowerCase(), t = by.get(e) ?? { n: 0, cents: 0 };
    if (e) by.set(e, { n: t.n + 1, cents: t.cents + r.amount_paid });
  }
  const out: Found[] = [];
  for (const [email, t] of Array.from(by).slice(0, limit)) {
    const hit = await lookupCustomerIdByEmail(email);
    if (hit.id) out.push({ email, customerId: hit.id, payments: t.n, cents: t.cents });
  }
  return out;
}
