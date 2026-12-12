import { NextRequest, NextResponse } from 'next/server';
import { etDate, isMarketDay } from '@/lib/briefing/calendar';
import { ensureBriefingTables } from '@/lib/briefing/db';
import { lockFacts } from '@/lib/briefing/facts';
import { buildEdition, dailyReadiness } from '@/lib/newsletter/pipeline/build';
import { mailOwner } from '@/lib/newsletter/weekly';
import pool from '@/lib/db';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 300;

/** Held weekly issues are rebuilt quietly, one per run and at most three runs each. A rebuilt issue is dated back to before the last send, so the sender never emails it; subscribers only get the newest issue on its own Sunday. */
const BACKFILL_FROM = '2026-11-16';
const BACKFILL_STAMP = '2026-11-22T09:00:30Z';
async function backfillHeldWeekly() {
    const held = await pool.query(`SELECT to_jsonb(e) AS row, edition_date::text AS d FROM newsletter_edition e WHERE kind = 'weekly' AND status = 'held' AND edition_date >= $1::date ORDER BY edition_date LIMIT 5`, [BACKFILL_FROM]);
    for (const h of held.rows as { row: any; d: string }[]) {
        const key = `weekly_backfill_${h.d}`;
        const seen = Number((await pool.query(`SELECT value FROM outreach_settings WHERE key = $1`, [key])).rows[0]?.value ?? 0);
        if (seen >= 3) continue;
        await pool.query(`INSERT INTO outreach_settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [key, String(seen + 1)]);
        await pool.query(`DELETE FROM newsletter_edition WHERE id = $1`, [h.row.id]);
        const built = await buildEdition('weekly', h.d);
        if (built.stored && built.id) {
            await pool.query(`UPDATE newsletter_edition SET created_at = $2::timestamptz WHERE id = $1`, [built.id, BACKFILL_STAMP]);
        } else {
            await pool.query(`INSERT INTO newsletter_edition SELECT * FROM jsonb_populate_record(NULL::newsletter_edition, $1::jsonb)`, [JSON.stringify(h.row)]);
        }
        return { date: h.d, status: built.status ?? built.reason, attempt: seen + 1 };
    }
    return null;
}

/**
 * Builds the weekly issue. It never emails subscribers; the weekly sender does that, one subscriber at a time. A passing issue is published at once and a copy goes to the owner.
 *   ?kind=weekly   the next Monday edition (built early Sunday morning ET, sent at 9:00 AM ET, or built on Monday itself)
 *   ?kind=daily    waits for both strategy runs (or the late deadline), locks the facts record, builds the day's draft
 * The run is idempotent per kind and date.
 */
export async function GET(req: NextRequest) {
    const expected = process.env.CRON_SECRET;
    const backfillKey = process.env.NEWSLETTER_BACKFILL_KEY;
    const auth = req.headers.get('authorization');
    const backfillOnly = req.nextUrl.searchParams.get('backfill') === '1';
    const okAuth = (!!expected && auth === `Bearer ${expected}`) || (backfillOnly && !!backfillKey && backfillKey.length >= 24 && auth === `Bearer ${backfillKey}`);
    if (!okAuth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    if (req.nextUrl.searchParams.get('kind') === 'daily') return NextResponse.json({ skipped: 'the daily brief is retired' });
    const kind = 'weekly' as 'daily' | 'weekly';
    if (req.nextUrl.searchParams.get('backfill') === '1') return NextResponse.json({ backfill: await backfillHeldWeekly().catch((e) => ({ error: String(e?.message ?? e) })) });
    if (kind === 'weekly') {
        const d = new Date(`${etDate()}T12:00:00Z`);
        const dow = d.getUTCDay(); // 0 Sunday, 1 Monday
        if (dow !== 0 && dow !== 1) return NextResponse.json({ skipped: 'weekly drafts are built early Sunday morning or Monday' });
        if (dow === 0) d.setUTCDate(d.getUTCDate() + 1);
        const date = d.toISOString().slice(0, 10);
        const built = await buildEdition('weekly', date);
        // A weekly issue publishes on its own when every check passes. The owner gets a copy, or a note if it was held or not built.
        await mailOwner(date, built);
        const backfill = await backfillHeldWeekly().catch((e) => ({ error: String(e?.message ?? e) }));
        return NextResponse.json({ kind, date, ...built, backfill });
    }
    const date = etDate();
    if (!isMarketDay(date)) return NextResponse.json({ skipped: 'not a market day', date });
    await ensureBriefingTables();
    const ready = await dailyReadiness(date);
    if (!ready.ready) return NextResponse.json({ skipped: 'strategy runs not in yet', date, ...ready });
    const facts = await lockFacts(date);
    return NextResponse.json({ kind, date, readiness: ready, ...(await buildEdition('daily', date, facts.hash)) });
}
