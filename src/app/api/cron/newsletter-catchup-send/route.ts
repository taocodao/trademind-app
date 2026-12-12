import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { ensureNewsletterTables } from '@/lib/newsletter/db';
import { sendSubscriberLink } from '@/lib/newsletter/link-send';
import { weeklyEditions } from '@/lib/newsletter/weekly';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 300;

const KIND = 'catchup_issue';
const FIRST = '2026-11-30';
const SECOND = '2026-12-07';

/**
 * One-time catch-up email: the two rebuilt weekly issues (Nov 30 and Dec 7) in one message to every confirmed weekly subscriber.
 * Each address is sent once (logged as catchup_issue, which is outside the weekly clock, so Sunday's schedule is unchanged).
 *   ?dry=1   counts who is left and sends nothing        ?limit=N   addresses per call (default 300)
 */
export async function GET(req: NextRequest) {
    const expected = process.env.CRON_SECRET;
    const key = process.env.NEWSLETTER_BACKFILL_KEY;
    const auth = req.headers.get('authorization');
    if (!((expected && auth === `Bearer ${expected}`) || (key && key.length >= 24 && auth === `Bearer ${key}`))) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const dry = req.nextUrl.searchParams.get('dry') === '1';
    const limit = Math.min(Math.max(Number(req.nextUrl.searchParams.get('limit')) || 300, 1), 450);
    const editions = await weeklyEditions();
    const a = editions.find((e) => e.date === FIRST);
    const b = editions.find((e) => e.date === SECOND);
    if (!a || !b) return NextResponse.json({ skipped: 'both issues must be published first', have: editions.map((e) => e.date) });
    await ensureNewsletterTables();
    const due = await query(
        `SELECT s.id, s.email, s.cadence FROM newsletter_subscribers s
          WHERE s.status = 'confirmed' AND s.cadence IN ('weekly','both')
            AND NOT EXISTS (SELECT 1 FROM newsletter_suppression sup WHERE sup.email = s.email)
            AND NOT EXISTS (SELECT 1 FROM newsletter_send_log c WHERE c.subscriber_id = s.id AND c.kind = $1 AND c.ok)
            AND NOT EXISTS (SELECT 1 FROM newsletter_send_log c WHERE c.subscriber_id = s.id AND c.kind = 'catchup_claim' AND c.created_at > NOW() - INTERVAL '30 minutes')
          ORDER BY s.id LIMIT $2`, [KIND, dry ? 100000 : limit]);
    if (dry) return NextResponse.json({ dry: true, remaining: due.rowCount, first: a.path, second: b.path });
    const started = Date.now();
    let sent = 0, failed = 0;
    for (const s of due.rows as { id: number; email: string; cadence: string }[]) {
        if (Date.now() - started > 240_000) break;
        await query(`INSERT INTO newsletter_send_log (email, subscriber_id, kind, ok) VALUES ($1,$2,'catchup_claim',false)`, [s.email, s.id]);
        const ok = await sendSubscriberLink({
            email: s.email, subscriberId: s.id, cadence: s.cadence, logKind: KIND,
            weekly: { subject: 'The last two TradeMind briefs', description: `Here are the last two weekly briefs, for the weeks of November 30 and December 7. Each one is on the site, risk first, about five minutes.`, path: a.path, slug: b.issue.slug },
            extra: { label: 'And the week of December 7', path: b.path },
        });
        if (ok) sent++; else failed++;
        await new Promise((r) => setTimeout(r, 350));
    }
    return NextResponse.json({ sent, failed, batch: due.rowCount });
}
