import { NextRequest, NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { createServerClient } from '@supabase/ssr';
import { supabaseAdmin } from '@/lib/supabase';
import { resolveTileImage } from '@/lib/mugs/imagegen';

export const runtime = 'nodejs';

// Redirects to the artwork image for a mug job, resolved the same way the
// print pipeline resolves it (override URL first, then the tile id via the
// imagegen project / CDN fallbacks). Lets the admin page show a preview.

export async function GET(req: NextRequest) {
  const cookieStore = cookies();
  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() { return cookieStore.getAll(); },
        setAll(toSet) { toSet.forEach(({ name, value, options }) => cookieStore.set(name, value, options)); },
      },
    },
  );
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const jobId = req.nextUrl.searchParams.get('job');
  if (!jobId) return NextResponse.json({ error: 'job required' }, { status: 400 });

  const { data: job } = await (supabaseAdmin as any)
    .from('mug_fulfillment_jobs')
    .select('tile_id, tile_override_url')
    .eq('id', jobId)
    .maybeSingle();
  if (!job) return NextResponse.json({ error: 'job not found' }, { status: 404 });

  if (job.tile_override_url) return NextResponse.redirect(job.tile_override_url, 302);
  if (!job.tile_id) return NextResponse.json({ error: 'no tile on job' }, { status: 404 });

  try {
    const tile = await resolveTileImage(job.tile_id);
    return NextResponse.redirect(tile.url, 302);
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}
