/**
 * Outreach Hub dispatcher. The single place that sends outreach from hub.message.
 * Dry run unless hub.rule live_enabled is true. Rows with legacy_provider_scheduled = true are never touched.
 */
import { query } from '@/lib/db';
import { sendMail } from '@/lib/outreach/transport';
import { createHash } from 'crypto';

type Row = {
    id: number; contact_id: number; sender_id: number; subject: string | null; body_text: string | null; body_html: string | null;
    idem_key: string; email: string; cstatus: string; from_addr: string; sstatus: string; daily_cap: number;
    reply_to: string | null; ws: string; we: string; weekdays_only: boolean; tz: string | null; attempts: number;
};

async function rules(): Promise<Record<string, unknown>> {
    const r = await query(`SELECT key, value FROM hub.rule`);
    const o: Record<string, unknown> = {};
    for (const x of r.rows) o[x.key] = x.value;
    return o;
}

function localParts(tz: string, now: Date) {
    const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false, year: 'numeric', month: '2-digit', day: '2-digit' });
    const p: Record<string, string> = {};
    for (const x of f.formatToParts(now)) p[x.type] = x.value;
    return { wk: p.weekday, hhmm: `${p.hour === '24' ? '00' : p.hour}:${p.minute}`, ymd: `${p.year}-${p.month}-${p.day}` };
}

async function logState(id: number, from: string | null, to: string, reason: string) {
    await query(`INSERT INTO hub.message_log(message_id, from_state, to_state, reason, actor) VALUES ($1,$2,$3,$4,'vercel_dispatch')`, [id, from, to, reason]);
}

export async function dispatchTick(limit = 25) {
    const R = await rules();
    const live = R.live_enabled === true || R.live_enabled === 'true';
    const now = new Date();
    const base = `SELECT m.id, m.contact_id, m.sender_id, m.subject, m.body_text, m.body_html, m.idem_key, m.attempts,
              c.email, c.status AS cstatus, s.from_addr, s.status AS sstatus, s.daily_cap,
              cp.reply_to, to_char(cp.window_start,'HH24:MI') AS ws, to_char(cp.window_end,'HH24:MI') AS we, cp.weekdays_only, c.tz
       FROM hub.message m JOIN hub.contact c ON c.id=m.contact_id JOIN hub.sender s ON s.id=m.sender_id JOIN hub.campaign cp ON cp.id=m.campaign_id`;
    if (!live) {
        const r = await query(base + ` WHERE m.state='planned' AND m.legacy_provider_scheduled=false AND m.due_at<=now() AND cp.status IN ('approved','running') ORDER BY cp.priority, m.due_at LIMIT $1`, [limit]);
        return { mode: 'dry_run', candidates: r.rows.length, sample: r.rows.slice(0, 5).map((x: Row) => ({ id: x.id, to: x.email, from: x.from_addr })) };
    }
    // atomic claim: other ticks skip these rows
    const claimed = await query(
        `WITH pick AS (SELECT m.id FROM hub.message m JOIN hub.campaign cp ON cp.id=m.campaign_id
            WHERE m.state='planned' AND m.legacy_provider_scheduled=false AND m.due_at<=now() AND cp.status IN ('approved','running')
            ORDER BY cp.priority, m.due_at LIMIT $1 FOR UPDATE OF m SKIP LOCKED)
         UPDATE hub.message m SET state='sending', claimed_by='vercel_dispatch', claimed_at=now() FROM pick WHERE m.id=pick.id RETURNING m.id`, [limit]);
    const ids: number[] = claimed.rows.map((x: { id: number }) => x.id);
    if (!ids.length) return { mode: 'live', sent: 0, skipped: 0, deferred: 0, failed: 0 };
    const rows: Row[] = (await query(base + ` WHERE m.id = ANY($1) AND m.state='sending'`, [ids])).rows;
    let sent = 0, skipped = 0, deferred = 0, failed = 0;
    const blackout: string[] = Array.isArray(R.blackout_dates) ? (R.blackout_dates as string[]) : [];
    const perDay = Number(R.max_per_contact_per_day ?? 1);
    for (const m of rows) {
        let why: string | null = null, hold = false;
        const sup = await query(`SELECT 1 FROM hub.suppression WHERE email=$1`, [m.email]);
        if (m.cstatus !== 'active' || sup.rows.length) why = 'suppressed_or_inactive';
        else if (m.sstatus !== 'active') { why = 'sender_paused'; hold = true; }
        else {
            const lp = localParts(m.tz || 'America/New_York', now);
            if ((m.weekdays_only && (lp.wk === 'Sat' || lp.wk === 'Sun')) || lp.hhmm < m.ws || lp.hhmm > m.we) { why = 'outside_hours'; hold = true; }
            else if (blackout.includes(lp.ymd)) { why = 'blackout'; hold = true; }
        }
        if (!why) {
            const c1 = await query(`SELECT count(*)::int n FROM hub.message WHERE contact_id=$1 AND sent_at > now() - interval '1 day' AND state IN ('sent','delivered')`, [m.contact_id]);
            if (c1.rows[0].n >= perDay) { why = 'contact_daily_limit'; hold = true; }
        }
        if (!why) {
            const c2 = await query(`SELECT count(*)::int n FROM hub.message WHERE sender_id=$1 AND sent_at >= date_trunc('day', now()) AND state IN ('sent','delivered')`, [m.sender_id]);
            if (c2.rows[0].n >= m.daily_cap) { why = 'sender_cap_reached'; hold = true; }
        }
        if (why) {
            if (hold) { await query(`UPDATE hub.message SET state='planned', claimed_by=NULL, due_at=now() + interval '15 minutes' WHERE id=$1`, [m.id]); await logState(m.id, 'sending', 'planned', 'held: ' + why); deferred++; }
            else { await query(`UPDATE hub.message SET state='skipped', skip_reason=$2 WHERE id=$1`, [m.id, why]); await logState(m.id, 'sending', 'skipped', why); skipped++; }
            continue;
        }
        const replyTo = m.reply_to || 'eric@arenza.tv';
        const res = await sendMail({ transport: 'resend', from: m.from_addr.includes('<') ? m.from_addr : `Eric Huang <${m.from_addr}>`, to: m.email, replyTo, subject: m.subject || '', text: m.body_text || '', html: m.body_html, token: `hub${m.id}`, step: 1, campaign: 'hub', idempotencyKey: m.idem_key });
        if (res.ok && res.id) {
            await query(`UPDATE hub.message SET state='sent', provider='resend', provider_id=$2, sent_at=now(), attempts=attempts+1 WHERE id=$1`, [m.id, res.id]);
            const h = createHash('sha256').update((m.subject || '') + '\n' + (m.body_text || '')).digest('hex');
            await query(`INSERT INTO hub.sent_copy(message_id, from_addr, reply_to, to_addr, subject, body_text, body_html, headers, sha256, sent_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,now())`,
                [m.id, m.from_addr, replyTo, m.email, m.subject, m.body_text, m.body_html, JSON.stringify({ provider_id: res.id }), h]);
            await logState(m.id, 'sending', 'sent', 'provider accepted');
            sent++;
        } else {
            const perm = res.permanent || m.attempts >= 2;
            await query(`UPDATE hub.message SET state=$2, attempts=attempts+1, error=$3, claimed_by=NULL, due_at=now() + interval '10 minutes' WHERE id=$1`, [m.id, perm ? 'failed' : 'planned', (res.body || '').slice(0, 200)]);
            await logState(m.id, 'sending', perm ? 'failed' : 'planned', 'send error ' + res.status);
            failed++;
        }
    }
    return { mode: 'live', sent, skipped, deferred, failed };
}

export async function dispatchStatus() {
    const r = await query(`SELECT state, legacy_provider_scheduled AS legacy, count(*)::int n FROM hub.message GROUP BY 1,2 ORDER BY 1,2`);
    const rl = await query(`SELECT key, value FROM hub.rule`);
    return { messages: r.rows, rules: rl.rows };
}
