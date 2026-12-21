import { NextRequest, NextResponse } from 'next/server';
import { dispatchTick, dispatchStatus } from '@/lib/hub/dispatch';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 60;

/**
 * Outreach Hub dispatcher tick (every minute). Dry run unless hub.rule live_enabled is true.
 * GET ?status=1 returns counters only and never sends.
 */
export async function GET(req: NextRequest) {
    const expected = process.env.CRON_SECRET;
    if (!expected || req.headers.get('authorization') !== `Bearer ${expected}`) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    try {
        if (req.nextUrl.searchParams.get('status') === '1') return NextResponse.json(await dispatchStatus());
        return NextResponse.json({ ok: true, ...(await dispatchTick()) });
    } catch (err) {
        console.error('[cron/hub-dispatch]', err);
        return NextResponse.json({ error: 'Tick failed' }, { status: 500 });
    }
}
