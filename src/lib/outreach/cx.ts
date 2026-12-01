/**
 * Custom adviser outreach ("cx") for the Consulti contact list: import, drafts, and the scheduled sender.
 *
 * Isolated from the retail and RIA sequences: contacts use wave 'cx', segment 'consulti' and stay at status 'pending' while active,
 * sends use steps 41 to 44 in outreach_sends, and the master switch is the setting cx_enabled (default 'false').
 * Unsubscribe, click tracking and delivery webhooks reuse the existing token routes and outreach_sends.message_id matching.
 * Nothing here connects to a brokerage.
 */
import { randomBytes } from 'crypto';
import pool, { query } from '@/lib/db';
import { BASE_URL, ensureOutreachTables, getSettings, setSetting } from './db';
import { sendMail, workspaceReady, type Transport } from './transport';
import { etParts, isBusinessDay } from './sender';
import { MAILING_ADDRESS } from '@/lib/newsletter/email';
import { buildDrafts, buildProfile, renderCx, cleanFirst, type CxRaw } from './cx-copy';
import { V5_FOLLOW, V5_OPEN, V5_OPEN_LARGE, followBody, followFor, checkV5, type FollowKind } from './cx-v5';

export const CX_STEP0 = 40;                       // steps 41 to 44
export const CX_BDAYS_V3 = [0, 4];                 // v3 (checklist sequence): two emails, the second four business days after the first
export const CX_BDAYS = [0, 3, 6, 10];             // business days after the first email for emails 1 to 4 (large firms get emails 1 and 4, email 4 on day 6)
const MIN_GAP_BDAYS = 2;
const FIRM_GAP_DAYS = 7;
const BLOCKED = `'unsubscribed','bounced','complained','subscribed','confirmed','monthly','checked_in','snoozed','replied','stopped'`;
const FIRM_STOP = `'unsubscribed','complained','replied','stopped'`;
export const CX_TEST_ALLOW = new Set(['web3aistore@gmail.com', 'web3aistore1@gmail.com', 'web3aistore2@gmail.com', 'web3aistore3@gmail.com', 'web3aistore4@gmail.com', 'testtrademind@gmail.com', 'testtrademindnewsletter@gmail.com', 'testtrademindspam1@gmail.com', 'ericyaohuang@gmail.com', 'erichuang2005@gmail.com', 'erichuang2005@yahoo.com', 'erichuang2005@aol.com', 'eric@vochat.ai', 'eric@vochat.com', 'eric@arenza.tv', 'eric@trademind.bot', 'eric@taocodao.com', 'testtrademind@outlook.com', 'eric@trademindbot.onmicrosoft.com', 'eric@aicopliot.onmicrosoft.com', 'cyberstoremgr@gmail.com', 'ehuang1234@gmail.com', 'omniagenthub@gmail.com', 'zhenyingsun2024@gmail.com', 'testtrademind@yahoo.com', 'cyberstoremgr@yahoo.com']);

export const CX_DEFAULTS: [string, string][] = [
    ['cx_enabled', 'false'], ['cx_domains', 'vochat.ai,echoads.tv'],
    ['cx_start', '50'], ['cx_step', '20'], ['cx_cap', '500'], ['cx_total_cap', '1500'],
    ['cx_from_display', 'Eric Huang'], ['cx_reply_to', ''],
    ['cx_clickfollow', 'false'],
    // Routing by who hosts the recipient's mailbox. Off by default: when off, sending is exactly as before.
    ['cx_route', 'off'], ['cx_route_ms_domains', 'echoads.tv,vochat.ai'], ['cx_route_google_domains', 'vochat.ai'], ['cx_route_other', 'resend'],
];

let ready = false;
export async function ensureCxTables(): Promise<void> {
    if (ready) return;
    await ensureOutreachTables();
    await query(`CREATE TABLE IF NOT EXISTS cx_batches (id SERIAL PRIMARY KEY, name TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), total INT NOT NULL DEFAULT 0, imported INT NOT NULL DEFAULT 0, summary JSONB)`);
    await query(`CREATE TABLE IF NOT EXISTS cx_profile (
        token TEXT PRIMARY KEY REFERENCES outreach_contacts(token), batch_id INT, firm TEXT, firm_key TEXT, title TEXT, website TEXT, linkedin TEXT,
        city TEXT, state TEXT, employees TEXT, keywords TEXT, identity_ok BOOLEAN NOT NULL DEFAULT FALSE, hook_id TEXT, hook TEXT,
        hold BOOLEAN NOT NULL DEFAULT FALSE, hold_reason TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    await query(`CREATE INDEX IF NOT EXISTS cx_profile_firm_idx ON cx_profile (firm_key)`);
    await query(`CREATE TABLE IF NOT EXISTS cx_draft (token TEXT NOT NULL REFERENCES outreach_contacts(token), step INT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL, words INT NOT NULL, errors TEXT, PRIMARY KEY (token, step))`);
    await query(`ALTER TABLE cx_draft ADD COLUMN IF NOT EXISTS meta JSONB`);
    await query(`ALTER TABLE cx_profile ADD COLUMN IF NOT EXISTS segment TEXT`);
    await query(`ALTER TABLE cx_profile ADD COLUMN IF NOT EXISTS arm TEXT`);
    await query(`ALTER TABLE cx_profile ADD COLUMN IF NOT EXISTS seq TEXT`);
    await query(`ALTER TABLE cx_profile ADD COLUMN IF NOT EXISTS enrich JSONB`);
    // Real actions by Consulti contacts, logged by hand or by the report: replies, calls, referrals. Clicks alone are not interest.
    await query(`CREATE TABLE IF NOT EXISTS cx_outcomes (id SERIAL PRIMARY KEY, token TEXT NOT NULL REFERENCES outreach_contacts(token), kind TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'manual', at TIMESTAMPTZ NOT NULL DEFAULT NOW(), note TEXT)`);
    await query(`CREATE INDEX IF NOT EXISTS cx_outcomes_token_idx ON cx_outcomes (token, kind)`);
    try { await query(`ALTER TABLE newsletter_subscribers ADD COLUMN IF NOT EXISTS subscribe_method TEXT`); } catch { /* table is created by the newsletter module */ }
    for (const [k, v] of CX_DEFAULTS) await query(`INSERT INTO outreach_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING`, [k, v]);
    ready = true;
}

// ---------- file parsing ----------

export function parseCsv(text: string): string[][] {
    const rows: string[][] = []; let row: string[] = []; let cur = ''; let q = false;
    const t = text.replace(/^\uFEFF/, '');
    for (let i = 0; i < t.length; i++) {
        const ch = t[i];
        if (q) { if (ch === '"') { if (t[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
        else if (ch === '"') q = true;
        else if (ch === ',') { row.push(cur); cur = ''; }
        else if (ch === '\n' || ch === '\r') { if (ch === '\r' && t[i + 1] === '\n') i++; row.push(cur); cur = ''; if (row.some((c) => c !== '')) rows.push(row); row = []; }
        else cur += ch;
    }
    row.push(cur); if (row.some((c) => c !== '')) rows.push(row);
    return rows;
}

export async function parseListFile(name: string, buf: ArrayBuffer): Promise<Record<string, string>[]> {
    let grid: unknown[][];
    if (/\.xlsx$/i.test(name)) {
        const { readSheet } = await import('read-excel-file/universal');
        grid = (await readSheet(buf)) as unknown[][];
    } else grid = parseCsv(new TextDecoder().decode(buf));
    if (grid.length < 2) return [];
    const head = grid[0].map((h) => String(h ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, ''));
    return grid.slice(1).map((r) => { const o: Record<string, string> = {}; head.forEach((h, i) => { if (h) o[h] = r[i] == null ? '' : String(r[i]).trim(); }); return o; });
}

// ---------- import ----------

const ROLE_LOCAL = /^(info|admin|office|support|contact|hello|sales|team|service|services|mail|enquiries|inquiries|marketing|billing|help|noreply|no-reply)$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const GOOD = new Set(['good', 'valid', 'verified', 'deliverable']);

export interface ImportSummary {
    rows: number; accepted: number; imported: number; held: number;
    skipped: Record<string, number>; hooks: Record<string, number>; committed: boolean;
    sample: { email: string; firm: string; hook: string; subject: string; body: string }[];
}

export async function importCx(rows: Record<string, string>[], opts: { name: string; commit: boolean }): Promise<ImportSummary> {
    await ensureCxTables();
    const sum: ImportSummary = { rows: rows.length, accepted: 0, imported: 0, held: 0, skipped: { not_good_status: 0, invalid_email: 0, role_address: 0, duplicate_in_file: 0, already_in_system: 0, suppressed_or_subscribed: 0 }, hooks: {}, committed: opts.commit, sample: [] };
    const seen = new Set<string>(); const cand: CxRaw[] = [];
    for (const r of rows) {
        const email = String(r.email || '').trim().toLowerCase();
        if (!EMAIL_RE.test(email)) { sum.skipped.invalid_email++; continue; }
        if (r.email_status && !GOOD.has(r.email_status.toLowerCase())) { sum.skipped.not_good_status++; continue; }
        if (ROLE_LOCAL.test(email.split('@')[0])) { sum.skipped.role_address++; continue; }
        if (seen.has(email)) { sum.skipped.duplicate_in_file++; continue; }
        seen.add(email); cand.push({ ...(r as unknown as CxRaw), email });
    }
    // Remove anyone already known or who must not be contacted.
    const emails = cand.map((c) => c.email);
    const known = new Set<string>(); const blocked = new Set<string>();
    for (let i = 0; i < emails.length; i += 500) {
        const part = emails.slice(i, i + 500);
        for (const x of (await query(`SELECT LOWER(email) AS e FROM outreach_contacts WHERE LOWER(email) = ANY($1::text[])`, [part])).rows) known.add(x.e);
        for (const q of [
            `SELECT LOWER(email) AS e FROM newsletter_suppression WHERE LOWER(email) = ANY($1::text[])`,
            `SELECT LOWER(email) AS e FROM newsletter_subscribers WHERE LOWER(email) = ANY($1::text[])`,
            `SELECT email_norm AS e FROM program_application WHERE email_norm = ANY($1::text[])`,
            `SELECT email_norm AS e FROM program_participant WHERE email_norm = ANY($1::text[])`,
        ]) { try { for (const x of (await query(q, [part])).rows) blocked.add(x.e); } catch { /* table may not exist */ } }
    }
    const fresh: CxRaw[] = [];
    for (const c of cand) {
        if (known.has(c.email)) sum.skipped.already_in_system++;
        else if (blocked.has(c.email)) sum.skipped.suppressed_or_subscribed++;
        else fresh.push(c);
    }
    sum.accepted = fresh.length;
    const built = fresh.map((c) => {
        const token = randomBytes(8).toString('base64url').slice(0, 10);
        const p = buildProfile(c);
        const drafts = buildDrafts(p, token);
        const errors = drafts.flatMap((d) => d.errors.map((e) => `E${d.step}: ${e}`));
        return { token, p, drafts, errors };
    });
    for (const b of built) { sum.hooks[b.p.hookId] = (sum.hooks[b.p.hookId] || 0) + 1; if (b.errors.length) sum.held++; }
    for (const b of built.slice(0, 3)) sum.sample.push({ email: b.p.email, firm: b.p.firm, hook: b.p.hookId, subject: b.drafts[0].subject, body: b.drafts[0].body });
    if (!opts.commit || !built.length) return sum;

    const batch = (await query(`INSERT INTO cx_batches (name, total, imported, summary) VALUES ($1,$2,0,$3) RETURNING id`, [opts.name, rows.length, JSON.stringify({ skipped: sum.skipped })])).rows[0].id as number;
    for (let i = 0; i < built.length; i += 200) {
        const part = built.slice(i, i + 200);
        const ins = await query(
            `INSERT INTO outreach_contacts (token, email, first_name, st, segment, template, wave, tz, status)
             SELECT t, e, f, s, 'consulti', 'CX_A', 'cx', 'America/New_York', 'pending'
             FROM unnest($1::text[], $2::text[], $3::text[], $4::text[]) AS u(t, e, f, s)
             ON CONFLICT (email) DO NOTHING RETURNING token`,
            [part.map((b) => b.token), part.map((b) => b.p.email), part.map((b) => b.p.firstName), part.map((b) => b.p.state.slice(0, 40))]);
        const ok = new Set(ins.rows.map((r) => String(r.token)));
        const keep = part.filter((b) => ok.has(b.token));
        if (!keep.length) continue;
        await query(
            `INSERT INTO cx_profile (token, batch_id, firm, firm_key, title, website, linkedin, city, state, employees, keywords, identity_ok, hook_id, hook, hold, hold_reason)
             SELECT * FROM unnest($1::text[], $2::int[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::text[], $11::text[], $12::bool[], $13::text[], $14::text[], $15::bool[], $16::text[])`,
            [keep.map((b) => b.token), keep.map(() => batch), keep.map((b) => b.p.firm), keep.map((b) => b.p.firmKey), keep.map((b) => b.p.title), keep.map((b) => b.p.website), keep.map((b) => b.p.linkedin), keep.map((b) => b.p.city), keep.map((b) => b.p.state), keep.map((b) => b.p.employees), keep.map((b) => b.p.keywords.slice(0, 40).join('; ')), keep.map((b) => b.p.identityOk), keep.map((b) => b.p.hookId), keep.map((b) => b.p.hook), keep.map((b) => b.errors.length > 0), keep.map((b) => b.errors.join(' | ') || null)]);
        const flat = keep.flatMap((b) => b.drafts.map((d) => ({ token: b.token, d })));
        await query(
            `INSERT INTO cx_draft (token, step, subject, body, words, errors)
             SELECT * FROM unnest($1::text[], $2::int[], $3::text[], $4::text[], $5::int[], $6::text[]) ON CONFLICT DO NOTHING`,
            [flat.map((x) => x.token), flat.map((x) => x.d.step), flat.map((x) => x.d.subject), flat.map((x) => x.d.body), flat.map((x) => x.d.words), flat.map((x) => x.d.errors.join(' | ') || null as unknown as string)]);
        sum.imported += keep.length;
    }
    await query(`UPDATE cx_batches SET imported = $2, summary = $3 WHERE id = $1`, [batch, sum.imported, JSON.stringify(sum)]);
    return sum;
}

// ---------- Resend domain state ----------

let domCache: { at: number; map: Record<string, string> } | null = null;
export async function resendDomains(force = false): Promise<Record<string, string>> {
    if (!force && domCache && Date.now() - domCache.at < 10 * 60_000) return domCache.map;
    const key = process.env.RESEND_API_KEY;
    if (!key) return {};
    try {
        const r = await fetch('https://api.resend.com/domains', { headers: { Authorization: `Bearer ${key}` } });
        const j = (await r.json()) as { data?: { id: string; name: string; status: string }[] };
        const map: Record<string, string> = {};
        for (const d of j.data ?? []) map[d.name.toLowerCase()] = d.status;
        domCache = { at: Date.now(), map };
        return map;
    } catch { return domCache?.map ?? {}; }
}

export async function verifyResendDomains(names: string[]): Promise<Record<string, string>> {
    const key = process.env.RESEND_API_KEY;
    if (!key) return { error: 'no Resend key' };
    const list = (await (await fetch('https://api.resend.com/domains', { headers: { Authorization: `Bearer ${key}` } })).json()) as { data?: { id: string; name: string }[] };
    const out: Record<string, string> = {};
    for (const n of names) {
        const d = (list.data ?? []).find((x) => x.name.toLowerCase() === n);
        if (!d) { out[n] = 'not in Resend'; continue; }
        const r = await fetch(`https://api.resend.com/domains/${d.id}/verify`, { method: 'POST', headers: { Authorization: `Bearer ${key}` } });
        out[n] = r.ok ? 'verification requested' : `error ${r.status}`;
    }
    domCache = null;
    return out;
}

// ---------- scheduling helpers ----------

function addDays(date: string, n: number): string { const d = new Date(`${date}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
export function bdaysBetween(from: string, to: string): number {
    let n = 0; let d = from;
    for (let i = 0; i < 400 && d < to; i++) { d = addDays(d, 1); const dow = new Date(`${d}T12:00:00Z`).getUTCDay(); if (isBusinessDay(d, dow)) n++; }
    return n;
}
const etDate = (v: unknown) => etParts(new Date(String(v))).date;

export interface DomainState { domain: string; verified: boolean; paused: string | null; budget: number; sentToday: number; sent14: number; bounced14: number; complaints14: number }

export async function domainStates(s: Record<string, string>, today: string): Promise<DomainState[]> {
    const doms = String(s.cx_domains || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
    const verified = await resendDomains();
    const start = Number(s.cx_start) || 20, step = Number(s.cx_step) || 10, cap = Number(s.cx_cap) || 120;
    const out: DomainState[] = [];
    for (const d of doms) {
        const a = (await query(
            `SELECT COUNT(DISTINCT (sent_at AT TIME ZONE 'America/New_York')::date) FILTER (WHERE (sent_at AT TIME ZONE 'America/New_York')::date < $2::date)::int AS days,
                    COUNT(*) FILTER (WHERE (sent_at AT TIME ZONE 'America/New_York')::date = $2::date)::int AS today,
                    COUNT(*) FILTER (WHERE sent_at > NOW() - INTERVAL '14 days')::int AS s14,
                    COUNT(*) FILTER (WHERE sent_at > NOW() - INTERVAL '14 days' AND sent_at < NOW() - INTERVAL '1 hour' AND (status = 'bounced' OR bounce_type IS NOT NULL))::int AS b14,
                    COUNT(*) FILTER (WHERE sent_at > NOW() - INTERVAL '14 days' AND complaint)::int AS c14
             FROM outreach_sends WHERE domain = $1 AND step BETWEEN 41 AND 44`, [d, today])).rows[0];
        const s14 = Number(a.s14), b14 = Number(a.b14), c14 = Number(a.c14);
        let paused: string | null = s[`cx_pause_${d}`] || null;
        if (!paused && c14 >= 1) paused = 'complaint';
        // One hard bounce in a small batch is normal. Pause only on a real pattern: at least 3 bounces and at least 3 percent.
        if (!paused && s14 >= 50 && b14 >= 3 && b14 / s14 >= 0.03) paused = `bounce rate ${(100 * b14 / s14).toFixed(1)} percent`;
        if (paused && !s[`cx_pause_${d}`]) await setSetting(`cx_pause_${d}`, paused);
        out.push({ domain: d, verified: verified[d] === 'verified', paused, budget: Math.min(cap, start + step * Number(a.days)), sentToday: Number(a.today), sent14: s14, bounced14: b14, complaints14: c14 });
    }
    return out;
}

// ---------- the sender ----------

interface Cand { token: string; email: string; first_name: string | null; step: number; domain: string | null }

const BLOCK_SQL = `
    c.status NOT IN (${BLOCKED})
    AND NOT EXISTS (SELECT 1 FROM newsletter_suppression ns WHERE ns.email = c.email)
    AND NOT EXISTS (SELECT 1 FROM newsletter_subscribers sub WHERE sub.status IN ('confirmed','pending') AND sub.email IN (c.email, COALESCE(c.subscriber_email, c.email)))
    AND NOT EXISTS (SELECT 1 FROM program_application pa WHERE pa.email_norm = LOWER(c.email))
    AND NOT EXISTS (SELECT 1 FROM program_participant pp WHERE pp.email_norm = LOWER(c.email))
    AND NOT EXISTS (SELECT 1 FROM cx_profile p2 JOIN outreach_contacts c2 ON c2.token = p2.token
                    WHERE p2.firm_key = p.firm_key AND p.firm_key <> '' AND (c2.status IN (${FIRM_STOP}) OR EXISTS (SELECT 1 FROM outreach_sends z WHERE z.token = c2.token AND z.complaint)))`;

export async function processCx(now = new Date(), maxPerTick = 20): Promise<Record<string, number | string>> {
    await ensureCxTables();
    const s = await getSettings();
    if (s.cx_enabled !== 'true') return { cx: 'off' };
    const et = etParts(now);
    if (!isBusinessDay(et.date, et.dow)) return { cx: 'not a business day' };
    const mins = et.hour * 60 + et.minute;
    if (mins < 9 * 60 || mins >= 18 * 60) return { cx: 'outside window' };

    const client = await pool.connect();
    try {
        const lock = await client.query(`SELECT pg_try_advisory_lock(7410044) AS ok`);
        if (!lock.rows[0].ok) return { cx: 'busy' };
        try { return await run(s, et, now, maxPerTick); }
        finally { await client.query(`SELECT pg_advisory_unlock(7410044)`); }
    } finally { client.release(); }
}

async function run(s: Record<string, string>, et: { date: string; hour: number; minute: number; dow: number }, now: Date, maxPerTick: number): Promise<Record<string, number | string>> {
    const states = await domainStates(s, et.date);
    const linksOn = s.cx_linkfree === 'false';
    const usable = states.filter((d) => d.verified && !d.paused && !!process.env.RESEND_API_KEY && (!linksOn || !!s[`link_host_${d.domain}`]));
    const out: Record<string, number | string> = { sent: 0, skipped: 0, failed: 0, domains: usable.length };
    if (!usable.length) { out.cx = 'no usable domain'; return out; }
    // Even spacing: each domain sends one email every (minutes left in the send window / emails left in its budget), so 50 over 9 hours is one about every 11 minutes.
    const totalCap = Number(s.cx_total_cap) || 400;
    let sentAll = states.reduce((a, d) => a + d.sentToday, 0);
    const minsLeft = Math.max(1, 18 * 60 - (et.hour * 60 + et.minute));
    const room = new Map<string, number>();
    let minInterval = 540;
    for (const d of usable) {
        const remaining = d.budget - d.sentToday;
        if (remaining <= 0) { room.set(d.domain, 0); continue; }
        const interval = minsLeft / remaining;
        minInterval = Math.min(minInterval, interval);
        const last = (await query(`SELECT MAX(sent_at) AS t FROM outreach_sends WHERE domain = $1 AND step BETWEEN 41 AND 48`, [d.domain])).rows[0].t;
        const sinceLast = last && etDate(last) === et.date ? (now.getTime() - new Date(String(last)).getTime()) / 60000 : 1e9;
        const jitter = 0.85 + Math.random() * 0.3;
        room.set(d.domain, Math.min(remaining, Math.floor(sinceLast / (interval * jitter))));
    }
    const tickCap = Math.max(1, Math.min(maxPerTick, Math.ceil(5 / minInterval) * usable.length));
    let want = Math.min(tickCap, totalCap - sentAll, [...room.values()].reduce((a, b) => a + b, 0));
    if (want <= 0) return out;

    // Follow-ups due (same domain as the first email when it is usable).
    const fu = (await query(
        `SELECT c.token, c.email, c.first_name, MAX(x.step)::int AS last_step, MIN(x.sent_at) AS first_at, MAX(x.sent_at) AS last_at, (array_agg(x.domain ORDER BY x.step))[1] AS domain, MAX(p.segment) AS segment, MAX(p.seq) AS seq
         FROM outreach_contacts c JOIN cx_profile p ON p.token = c.token
         JOIN outreach_sends x ON x.token = c.token AND x.step BETWEEN 41 AND 44 AND x.status <> 'failed'
         WHERE c.wave = 'cx' AND COALESCE(p.seq, '') <> 'v5' AND ${BLOCK_SQL}
         GROUP BY c.token, c.email, c.first_name, p.firm_key HAVING MAX(x.step) < 44
         ORDER BY MIN(x.sent_at) LIMIT 400`)).rows;
    const cands: Cand[] = [];
    for (const r of (s.cx_linkfree !== 'false' || s.cx_followups !== 'true' ? [] : fu)) {
        const n = Number(r.last_step) - CX_STEP0;       // emails already sent
        if (r.seq === 'v3') {                            // v3: email 2 only, four business days after email 1, none for large firms
            if (n !== 1 || r.segment === 'large_firm') continue;
            if (bdaysBetween(etDate(r.first_at), et.date) >= CX_BDAYS_V3[1] && bdaysBetween(etDate(r.last_at), et.date) >= MIN_GAP_BDAYS) cands.push({ token: r.token, email: r.email, first_name: r.first_name, step: CX_STEP0 + 2, domain: r.domain });
            continue;
        }
        const large = r.segment === 'large_firm';        // large firms get email 1, then email 4 on day 6
        const nextN = large ? 3 : n;                     // index of the next email in CX_BDAYS
        if (large && n !== 1) continue;
        const sinceFirst = bdaysBetween(etDate(r.first_at), et.date), sinceLast = bdaysBetween(etDate(r.last_at), et.date);
        if (sinceFirst >= (large ? CX_BDAYS[2] : CX_BDAYS[nextN]) && sinceLast >= MIN_GAP_BDAYS) cands.push({ token: r.token, email: r.email, first_name: r.first_name, step: CX_STEP0 + nextN + 1, domain: r.domain });
    }
    // v5: email 2 four business days after email 1, email 3 five business days after email 2, none for anyone who clicked or acted;
    // click follow ups (the next business day, at most 2 in 14 days) go to people whose human click opened an area of interest.
    if (s.cx_linkfree === 'false' && (s.cx_followups === 'true' || s.cx_clickfollow === 'true')) cands.push(...await v5Candidates(s, et.date));
    // New first emails: one contact per firm per tick, none if the firm had a first email in the last 7 days.
    if (cands.length < want) {
        const nw = (await query(
            `SELECT c.token, c.email, c.first_name, p.firm_key FROM outreach_contacts c JOIN cx_profile p ON p.token = c.token
             WHERE c.wave = 'cx' AND c.status IN ('pending','clicked') AND NOT p.hold AND ${BLOCK_SQL}
               AND NOT EXISTS (SELECT 1 FROM outreach_sends x WHERE x.token = c.token AND x.step = 41)
               AND (p.firm_key = '' OR NOT EXISTS (SELECT 1 FROM cx_profile p3 JOIN outreach_sends y ON y.token = p3.token AND y.step = 41
                    WHERE p3.firm_key = p.firm_key AND y.sent_at > NOW() - make_interval(days => $2)))
             ORDER BY md5(c.token) LIMIT $1`, [(want - cands.length) * 4 + 8, FIRM_GAP_DAYS])).rows;
        const firms = new Set<string>();
        for (const r of nw) {
            if (cands.length >= want) break;
            if (r.firm_key) { if (firms.has(r.firm_key)) continue; firms.add(r.firm_key); }
            cands.push({ token: r.token, email: r.email, first_name: r.first_name, step: 41, domain: null });
        }
    }
    for (const c of cands) {
        if (want <= 0) break;
        // Choose the domain: the first email's domain for a follow-up, else the usable domain with the most room.
        const primaries = String(s.cx_primary_domain || 'vochat.ai').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
        let transport: Transport = 'resend';
        let dom = c.domain && room.get(c.domain.toLowerCase()) ? c.domain.toLowerCase() : null;
        if (s.cx_route === 'on') {
            const rc = routeChoice(await mailHostOf(c), s);
            if (!rc) { out.skipped = Number(out.skipped) + 1; continue; }
            transport = rc.transport;
            const ok = rc.domains.filter((d) => (room.get(d) ?? 0) > 0);
            dom = dom && rc.domains.includes(dom) ? dom : (ok.sort((a, b) => (room.get(b) ?? 0) - (room.get(a) ?? 0))[0] ?? null);
        } else if (await mxRestricted(c.email)) { const best = primaries.map((p) => [p, room.get(p) ?? 0] as [string, number]).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1])[0]; dom = best ? best[0] : null; }
        else if (!dom) { const best = [...room.entries()].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1])[0]; dom = best ? best[0] : null; }
        if (!dom || !(room.get(dom) ?? 0)) continue;
        if (Number(out.sent) + Number(out.failed) > 0) await new Promise((x) => setTimeout(x, 5000 + Math.floor(Math.random() * 25000)));
        const r = await sendCxOne(c, dom, s, transport);
        out[r] = Number(out[r]) + 1;
        if (r === 'sent') {
            room.set(dom, (room.get(dom) ?? 1) - 1); want--; sentAll++;
            try { await monitorCopy(c, dom, s); } catch { /* monitor copies never block the run */ }
        }
    }
    void now;
    return out;
}

const MONITOR_TO = ['testtrademind@outlook.com', 'eric@trademindbot.onmicrosoft.com', 'eric@aicopliot.onmicrosoft.com'];
const MONITOR_EVERY = 50;


/** v5 candidates: second and third emails and click follow ups. Pure SQL plus the rules in cx-v5. */
async function v5Candidates(s: Record<string, string>, today: string): Promise<Cand[]> {
    const rows = (await query(
        `SELECT c.token, c.email, c.first_name, MAX(p.segment) AS segment, (array_agg(x.domain ORDER BY x.step))[1] AS domain,
                MIN(x.sent_at) FILTER (WHERE x.step = 41) AS e1_at, MAX(x.sent_at) FILTER (WHERE x.step = 42) AS e2_at, MAX(x.sent_at) AS last_at,
                array_agg(x.step) AS steps, MAX(p.enrich->>'v5_from') AS v5_from
         FROM outreach_contacts c JOIN cx_profile p ON p.token = c.token
         JOIN outreach_sends x ON x.token = c.token AND x.step BETWEEN 41 AND 48 AND x.status <> 'failed'
         WHERE c.wave = 'cx' AND p.seq = 'v5' AND ${BLOCK_SQL}
           AND NOT EXISTS (SELECT 1 FROM cx_outcomes o WHERE o.token = c.token)
         GROUP BY c.token, c.email, c.first_name, p.firm_key HAVING bool_or(x.step = 41)
         ORDER BY MIN(x.sent_at) LIMIT 600`)).rows;
    if (!rows.length) return [];
    const clicks = (await query(`SELECT token, link_type, ts FROM outreach_click_events WHERE token = ANY($1) AND human_confirmed AND NOT is_bot ORDER BY ts`, [rows.map((r) => r.token)])).rows;
    const byTok = new Map<string, { type: string; ts: Date }[]>();
    for (const k of clicks) { const a = byTok.get(k.token) ?? []; a.push({ type: String(k.link_type), ts: new Date(k.ts) }); byTok.set(k.token, a); }
    const out: Cand[] = [];
    for (const r of rows) {
        const steps: number[] = (r.steps as number[]).map(Number);
        const all = byTok.get(r.token) ?? [];
        const from = Math.max(new Date(r.e1_at).getTime(), r.v5_from ? new Date(r.v5_from).getTime() : 0);
        const mine = all.filter((k) => k.ts.getTime() >= from);
        const base = { token: r.token as string, email: r.email as string, first_name: r.first_name as string | null, domain: r.domain as string | null };
        const sinceLast = bdaysBetween(etDate(r.last_at), today);
        // click follow up
        if (s.cx_clickfollow === 'true' && mine.length) {
            const sent = (Object.keys(V5_FOLLOW) as FollowKind[]).filter((k) => steps.includes(V5_FOLLOW[k].step));
            const recent = (await query(`SELECT COUNT(*)::int AS n FROM outreach_sends WHERE token = $1 AND step BETWEEN 45 AND 48 AND sent_at > NOW() - INTERVAL '14 days'`, [r.token])).rows[0].n;
            const lastClick = mine[mine.length - 1].ts;
            const kind = followFor(mine.map((k) => k.type), sent);
            if (kind && recent < 2 && bdaysBetween(etDate(lastClick), today) >= 1 && sinceLast >= 1) { out.push({ ...base, step: V5_FOLLOW[kind].step }); continue; }
        }
        // emails 2 and 3: only for people who never clicked
        if (s.cx_followups !== 'true' || all.length || r.segment === 'large_firm') continue;
        if (!steps.includes(42) && !steps.includes(43)) { if (bdaysBetween(etDate(r.e1_at), today) >= 4 && sinceLast >= MIN_GAP_BDAYS) out.push({ ...base, step: 42 }); }
        else if (steps.includes(42) && !steps.includes(43)) { if (bdaysBetween(etDate(r.e2_at), today) >= 5 && sinceLast >= MIN_GAP_BDAYS) out.push({ ...base, step: 43 }); }
    }
    return out;
}

/** Threaded follow-ups: email 2 answers email 1, email 4 answers email 3 (email 1 for large firms). Returns the earlier send to reply to. */
async function threadParent(token: string, step: number): Promise<{ step: number; domain: string; subject: string } | null> {
    const want = step === 42 ? 41 : step === 44 ? 43 : 0;
    if (!want) return null;
    let q = (await query(`SELECT step, domain FROM outreach_sends WHERE token = $1 AND step = $2 AND status <> 'failed'`, [token, want])).rows[0];
    if (!q && step === 44) q = (await query(`SELECT step, domain FROM outreach_sends WHERE token = $1 AND step = 41 AND status <> 'failed'`, [token])).rows[0];
    if (!q) return null;
    const d = (await query(`SELECT subject FROM cx_draft WHERE token = $1 AND step = $2`, [token, q.step - CX_STEP0])).rows[0];
    return d ? { step: Number(q.step), domain: String(q.domain), subject: String(d.subject) } : null;
}
const rfcId = (token: string, step: number, domain: string) => `<cx.${token}.${step}@${domain}>`;

/** After every 50th send from a domain, send the same production email (rendered as sent, with a seed token) to both Outlook seed mailboxes. */
async function monitorCopy(c: Cand, domain: string, s: Record<string, string>): Promise<void> {
    const since = s.cx_epoch ? new Date(s.cx_epoch) : new Date(0);   // counting starts from zero at cx_epoch
    const n = Number((await query(`SELECT COUNT(*)::int AS n FROM outreach_sends WHERE domain = $1 AND step BETWEEN 41 AND 48 AND status <> 'failed' AND sent_at >= $2`, [domain, since])).rows[0].n);
    if (n < MONITOR_EVERY || n % MONITOR_EVERY !== 0) return;
    const dr = (await query(`SELECT subject, body FROM cx_draft WHERE token = $1 AND step = $2`, [c.token, c.step - CX_STEP0])).rows[0];
    if (!dr || !dr.subject) return;    // threaded emails have no subject of their own
    const base = await linkBaseFor(domain, s);
    for (const to of MONITOR_TO) {
        let seed = (await query(`SELECT token FROM outreach_contacts WHERE LOWER(email) = $1`, [to])).rows[0]?.token as string | undefined;
        if (!seed) {
            seed = randomBytes(8).toString('base64url').slice(0, 10);
            await query(`INSERT INTO outreach_contacts (token, email, first_name, segment, template, wave, status) VALUES ($1,$2,'Eric','seed','CXT','seed','pending')`, [seed, to]);
        }
        const m = renderCx({ step: c.step - CX_STEP0, subject: dr.subject, body: dr.body }, { token: seed, linkBase: base, unsubUrl: `${base}/u/${seed}`, mailingAddress: MAILING_ADDRESS, ...cxFormat(s) });
        await sendMail({ transport: 'resend', from: `${s.cx_from_display || 'Eric Huang'} <eric@${domain}>`, to, replyTo: s[`reply_to_${domain.toLowerCase()}`] || s.cx_reply_to || s.reply_to || undefined, subject: m.subject, text: m.text, html: m.html,
            headers: {}, token: seed, step: 9, campaign: 'cx_monitor', idempotencyKey: `cxm-${domain}-${n}-${to}` });
        await new Promise((x) => setTimeout(x, 1200));
    }
}

type MailHost = 'google' | 'microsoft' | 'other' | 'unknown';
const HOST_CACHE = new Map<string, MailHost>();
/** Who hosts the recipient's mailbox. Uses the value saved on cx_profile (scripts/cx-mailhost.mjs); a contact without one is looked up from the MX record. */
async function mailHostOf(c: Cand): Promise<MailHost> {
    const saved = (await query(`SELECT mail_host FROM cx_profile WHERE token = $1`, [c.token])).rows[0]?.mail_host as string | null | undefined;
    if (saved === 'google' || saved === 'microsoft' || saved === 'other' || saved === 'unknown') return saved;
    const dom = c.email.split('@')[1]?.toLowerCase() || '';
    if (!dom) return 'unknown';
    if (HOST_CACHE.has(dom)) return HOST_CACHE.get(dom)!;
    let h: MailHost = 'unknown';
    try {
        const { resolveMx } = await import('dns/promises');
        const hosts = (await resolveMx(dom)).map((m) => m.exchange.toLowerCase()).join(' ');
        h = /google\.com|googlemail\.com/.test(hosts) ? 'google' : /protection\.outlook\.com|mail\.protection|outlook\.com/.test(hosts) ? 'microsoft' : hosts ? 'other' : 'unknown';
    } catch { h = 'unknown'; }
    HOST_CACHE.set(dom, h);
    await query(`UPDATE cx_profile SET mail_host = $2, mail_host_via = 'mx_live', mail_host_at = NOW() WHERE token = $1 AND mail_host IS NULL`, [c.token, h]);
    return h;
}
const csv = (v: string | undefined) => String(v || '').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
/** Where a contact's email goes when routing is on: Microsoft mailboxes through Workspace, Google mailboxes through Resend, the rest as set in cx_route_other (default hold). */
export function routeChoice(host: MailHost, s: Record<string, string>): { transport: Transport; domains: string[] } | null {
    if (host === 'microsoft' && s.cx_route_ms_via === 'resend') { const d = csv(s.cx_route_ms_resend_domains); return d.length ? { transport: 'resend', domains: d } : null; }
    const via = host === 'microsoft' ? 'workspace' : host === 'google' ? 'resend' : (s.cx_route_other === 'workspace' || s.cx_route_other === 'resend' ? s.cx_route_other : 'hold');
    if (via === 'hold') return null;
    if (via === 'workspace') return { transport: 'workspace', domains: csv(s.cx_route_ms_domains).filter(workspaceReady) };
    return { transport: 'resend', domains: csv(s.cx_route_google_domains) };
}

const MX_CACHE = new Map<string, boolean>();
const MX_GATEWAY = /(protection\.outlook\.com|mail\.protection|pphosted\.com|ppe-hosted\.com|mimecast|iphmx\.com|barracuda)/i;
/** True when the recipient domain is behind Microsoft 365 or a security gateway. Those contacts send only from the best tested domain. */
async function mxRestricted(email: string): Promise<boolean> {
    const dom = email.split('@')[1]?.toLowerCase() || '';
    if (!dom) return true;
    if (MX_CACHE.has(dom)) return MX_CACHE.get(dom)!;
    let r = true;   // unknown or lookup failure: treat as restricted (safer)
    try {
        const { resolveMx } = await import('dns/promises');
        const mx = await resolveMx(dom);
        r = mx.length === 0 ? true : mx.some((m) => MX_GATEWAY.test(m.exchange));
    } catch { r = true; }
    MX_CACHE.set(dom, r);
    return r;
}

/** Production format: link-free text, or (cx_linkfree = false) the long custom email in text plus HTML with links on the sending domain. */
export function cxFormat(s: Record<string, string>): { linkFree: boolean; html: boolean } {
    const linkFree = s.cx_linkfree !== 'false';
    return { linkFree, html: !linkFree && s.cx_html !== 'false' };
}

async function linkBaseFor(domain: string, s: Record<string, string>): Promise<string> {
    const h = s[`link_host_${domain.toLowerCase()}`];
    return h ? `https://${h}` : BASE_URL;
}

export async function sendCxOne(c: Cand, domain: string, s: Record<string, string>, transport: Transport = 'resend'): Promise<'sent' | 'skipped' | 'failed'> {
    let dr: { subject: string; body: string; errors: string | null } | undefined;
    if (c.step >= 45) {
        // v5 click follow up: fixed text, built now, checked now
        const kind = (Object.keys(V5_FOLLOW) as FollowKind[]).find((k) => V5_FOLLOW[k].step === c.step);
        if (!kind) return 'skipped';
        const body = followBody(kind, cleanFirst(c.first_name || ''));
        const errs = checkV5({ step: kind, body });
        dr = { subject: '', body, errors: errs.length ? errs.join('; ') : null };
    } else dr = (await query(`SELECT subject, body, errors FROM cx_draft WHERE token = $1 AND step = $2`, [c.token, c.step - CX_STEP0])).rows[0];
    if (!dr || dr.errors) { if (c.step === 41) await query(`UPDATE cx_profile SET hold = TRUE, hold_reason = COALESCE(hold_reason, 'draft missing') WHERE token = $1`, [c.token]); return 'skipped'; }
    const base = await linkBaseFor(domain, s);
    // v5 emails 3 and every click follow up have no subject of their own: they reply in the thread of email 1.
    const v5Thread = c.step >= 45 || (c.step === 43 && !dr.subject);
    const parent = v5Thread ? await threadParent(c.token, 42) : await threadParent(c.token, c.step);
    if ((c.step === 42 || c.step === 44 || v5Thread) && !parent) return 'skipped';
    const subject = parent ? `Re: ${parent.subject.replace(/^Re:\s*/i, '')}` : dr.subject;
    const threadHeaders: Record<string, string> = { 'Message-ID': rfcId(c.token, c.step, domain) };
    if (parent) { const pid = rfcId(c.token, parent.step, parent.domain); threadHeaders['In-Reply-To'] = pid; threadHeaders['References'] = pid; }
    // Brand free domains (cx_brandfree_domains): Microsoft business tenants junked any message naming TradeMind (Nov 30, 2026 tests), so the
    // first email leaves out the product name, the returns sentence and the simulation paragraph (each junked it on its own, Consulti Nov 30), and every email signs as Founder. Stored drafts and their rule checks are unchanged.
    const brandFree = csv(s.cx_brandfree_domains).includes(domain.toLowerCase());
    const bodyOut = brandFree && c.step === CX_STEP0 + 1 ? dr.body.split("I wanted returns well above holding QQQ, so I built TradeMind, a rules based research model that uses AI and machine learning.").join('I built a rules based research model.').split(`${V5_OPEN}${V5_OPEN_LARGE}\n\n`).join('').split(`${V5_OPEN}\n\n`).join('') : dr.body;
    const msg = renderCx({ step: c.step - CX_STEP0, subject, body: bodyOut }, { token: c.token, linkBase: base, unsubUrl: `${base}/u/${c.token}`, mailingAddress: MAILING_ADDRESS, ...cxFormat(s), brandFree });
    const from = `${s.cx_from_display || 'Eric Huang'} <eric@${domain}>`;
    let res;
    try {
        res = await sendMail({
            // Workspace sends take replies in the Workspace mailbox the reader watches, so replies and bounces are seen.
            transport, from, to: c.email, replyTo: (transport === 'workspace' ? process.env.WORKSPACE_SMTP_DEFAULT_USER : '') || s[`reply_to_${domain.toLowerCase()}`] || s.cx_reply_to || s.reply_to || undefined, subject: msg.subject, text: msg.text, html: msg.html,
            headers: s.cx_linkfree !== 'false' || s.cx_html !== 'false' ? threadHeaders : { ...threadHeaders, 'List-Unsubscribe': `<${base}/u/${c.token}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
            token: c.token, step: c.step, campaign: 'cx_adviser', idempotencyKey: `cx-${c.token}-${c.step}`,
        });
    } catch { return 'failed'; }
    if (!res.ok) {
        if (res.permanent) {
            await query(`INSERT INTO outreach_sends (token, step, template, domain, from_addr, status, error) VALUES ($1,$2,$3,$4,$5,'failed',$6) ON CONFLICT (token, step) DO NOTHING`, [c.token, c.step, `CX_A_${c.step - CX_STEP0}`, domain, from, `${res.status}: ${res.body}`.slice(0, 300)]);
            if (c.step === 41) await query(`UPDATE outreach_contacts SET status = 'bounced', updated_at = NOW() WHERE token = $1`, [c.token]);
        }
        return 'failed';
    }
    await query(`INSERT INTO outreach_sends (token, step, template, domain, from_addr, message_id) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (token, step) DO NOTHING`, [c.token, c.step, `CX_A_${c.step - CX_STEP0}`, domain, from, res.id ?? null]);
    return 'sent';
}

// ---------- test sends (authorized addresses only) ----------

export async function sendCxTest(o: { domain: string; to: string; email?: string; steps?: number[]; transport?: Transport }): Promise<{ sent: number; detail: string[] }> {
    await ensureCxTables();
    const to = o.to.trim().toLowerCase();
    if (!CX_TEST_ALLOW.has(to)) throw new Error('test address is not on the authorized list');
    const s = await getSettings();
    const tp: Transport = o.transport === 'workspace' ? 'workspace' : 'resend';
    const dom = o.domain.toLowerCase();
    if (tp === 'workspace') { if (!workspaceReady(dom)) throw new Error(`no Workspace login is set for ${dom}`); }
    else { const verified = await resendDomains(true); if (verified[dom] !== 'verified') throw new Error(`${dom} is not verified in Resend yet`); }
    let seed = (await query(`SELECT token FROM outreach_contacts WHERE email = $1`, [to])).rows[0]?.token as string | undefined;
    if (!seed) {
        seed = randomBytes(8).toString('base64url').slice(0, 10);
        await query(`INSERT INTO outreach_contacts (token, email, first_name, segment, template, wave, status) VALUES ($1,$2,'Eric','seed','CXT','seed','pending')`, [seed, to]);
    }
    let drafts;
    if (o.email) {
        const r = (await query(`SELECT d.step, d.subject, d.body FROM cx_draft d JOIN outreach_contacts c ON c.token = d.token WHERE c.email = $1 ORDER BY d.step`, [o.email.toLowerCase()])).rows;
        if (!r.length) throw new Error('no drafts for that contact');
        drafts = r.map((x) => ({ step: Number(x.step), subject: String(x.subject), body: String(x.body) }));
    } else {
        const p = buildProfile({ email: 'sample@example.com', first_name: 'Christopher', job_title: 'Managing Partner', company_name: 'Elliott Wealth Management Services, Llc', company_domain: 'elliottwealth.com', keywords: 'podcast;retirement income planning', email_status: 'good' });
        drafts = buildDrafts(p, seed);
    }
    const base = await linkBaseFor(dom, s); const detail: string[] = []; let sent = 0;
    for (const d of drafts.filter((x) => !o.steps || o.steps.includes(x.step))) {
        const m = renderCx(d, { token: seed, linkBase: base, unsubUrl: `${base}/u/${seed}`, mailingAddress: MAILING_ADDRESS, ...cxFormat(s) });
        const r = await sendMail({ transport: tp, from: `${s.cx_from_display || 'Eric Huang'} <eric@${dom}>`, to, replyTo: s[`reply_to_${dom}`] || s.cx_reply_to || s.reply_to || undefined, subject: m.subject, text: m.text, html: m.html,
            headers: {}, token: seed, step: 9, campaign: 'cx_test', idempotencyKey: `cxt-${seed}-${dom}-${d.step}-${Date.now()}` });
        detail.push(`E${d.step}: ${r.ok ? 'accepted' : `failed ${r.status} ${String(r.body || "").slice(0, 400)}`}`); if (r.ok) sent++;
        await new Promise((x) => setTimeout(x, 1200));
    }
    return { sent, detail };
}

// ---------- Consulti routed placement test ----------

export const CONSULTI_SEEDS: [string, 'google' | 'microsoft'][] = [
    ['consulti.seed1@gmail.com', 'google'], ['ellie@tryondemandfooddriver.com', 'google'], ['ellie@fooddriverondemand.com', 'google'], ['ellie@ondemandfooddeliverydriver.com', 'google'],
    ['ellie@ondemandfooddriver.com', 'google'], ['ellie@ondemandfoodrunners.com', 'google'], ['alvin@businessbuilders365.com', 'google'], ['alvin@businesbuilders365.com', 'google'],
    ['alvin@businessbuilder365.com', 'google'], ['alvin@rlbusinessbuilders.com', 'google'], ['alvin@rlbusinessbuilder.com', 'google'],
    ['michael.carter@getgoalbridge.com', 'microsoft'], ['sarah.mitchell@getkompetenz.com', 'microsoft'], ['david.reynolds@getnonstopmtg.com', 'microsoft'], ['jessica.hayes@gettechunting.com', 'microsoft'],
    ['ryan.foster@getmoneymake.com', 'microsoft'], ['emily.parker@callrenvoo.com', 'microsoft'], ['jason.brooks@48hourdrawingco.com', 'microsoft'], ['amanda.collins@chanesolutionsco.com', 'microsoft'], ['kevin.morgan@abdulprojects.com', 'microsoft'],
];

/** Sends one test email to each of the 20 Consulti seed inboxes through the same routing the adviser run would use (Microsoft seeds via Workspace, Google seeds via Resend). */
export async function sendCxConsulti(code: string, o: { only?: 'google' | 'microsoft'; htmlOnly?: boolean; stdId?: boolean; smtp?: boolean } = {}): Promise<{ sent: number; detail: string[] }> {
    if (!/^IPT-[a-z0-9]+$/.test(code)) throw new Error('code must look like IPT-xxxxxxxx');
    const s = await getSettings();
    const detail: string[] = []; let sent = 0;
    const html = `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#222"><p>Hi Michael,</p><p>Caliber says its team of financial professionals helps clients handle it all through a holistic planning approach. A client question about the Nasdaq 100 needs more than an opinion.</p><p>I'm Eric, a retail investor in Queens. I wanted returns well above holding the Nasdaq 100, so I built TradeMind, a rules based research model that uses AI and machine learning. It only publishes research and never connects to a brokerage or places trades.</p><p>The simulation is open, with its method, limits and data on one page, so you can try to break it. The same page has a one page checklist of five benchmarks for a Nasdaq 100 client plan.</p><p>Here is the page: <a href="https://trademind.bot">trademind.bot</a></p><p>Eric Huang<br>Founder, TradeMind</p><p style="font-size:12px;color:#777">Reply stop and I will not write again.<br><br>151-58 24th Rd, Whitestone, NY 11357, United States</p></div><p>${code}</p>`;
    const text = html.replace(/<\/p>/g, '\n\n').replace(/<br>/g, '\n').replace(/<[^>]+>/g, '');
    for (const [to, host] of CONSULTI_SEEDS) {
        if (o.only && host !== o.only) continue;
        const rc = routeChoice(host, s);
        const dom = rc?.domains[0];
        if (!rc || !dom) { detail.push(`${to}: no route (${host})`); continue; }
        const r = await sendMail({ transport: rc.transport, from: `Eric Huang <eric@${dom}>`, to, subject: `Michael, a client question ${code}`, text: o.htmlOnly ? '' : text, html, headers: { ...(o.stdId ? { 'X-Std-Id': '1' } : {}), ...(o.smtp ? { 'X-Via': 'smtp' } : {}) }, token: 'consulti', step: Math.floor(Math.random() * 1e6), campaign: 'cx_consulti', idempotencyKey: `cxc-${code}-${to}` });
        detail.push(`${to}: ${rc.transport} ${dom} ${r.ok ? 'accepted' : `failed ${r.status} ${String(r.body || '').slice(0, 120)}`}`); if (r.ok) sent++;
        await new Promise((x) => setTimeout(x, 1200));
    }
    return { sent, detail };
}

// ---------- admin status ----------

export async function cxStatus(): Promise<Record<string, unknown>> {
    await ensureCxTables();
    const s = await getSettings();
    const et = etParts(new Date());
    const [contacts, held, today, batches, steps, hooks] = await Promise.all([
        query(`SELECT c.status, COUNT(*)::int AS n FROM outreach_contacts c WHERE c.wave = 'cx' GROUP BY c.status ORDER BY c.status`),
        query(`SELECT COUNT(*)::int AS n FROM cx_profile WHERE hold`),
        query(`SELECT step, COUNT(*)::int AS n FROM outreach_sends WHERE step BETWEEN 41 AND 44 AND (sent_at AT TIME ZONE 'America/New_York')::date = $1::date GROUP BY step ORDER BY step`, [et.date]),
        query(`SELECT id, name, created_at, total, imported FROM cx_batches ORDER BY id DESC LIMIT 5`),
        query(`SELECT step, COUNT(*)::int AS sent, COUNT(*) FILTER (WHERE status = 'delivered')::int AS delivered, COUNT(*) FILTER (WHERE status = 'bounced')::int AS bounced, COUNT(*) FILTER (WHERE complaint)::int AS complaints FROM outreach_sends WHERE step BETWEEN 41 AND 44 GROUP BY step ORDER BY step`),
        query(`SELECT hook_id, COUNT(*)::int AS n FROM cx_profile GROUP BY hook_id ORDER BY n DESC`),
    ]);
    const cfg: Record<string, string> = {};
    for (const [k] of CX_DEFAULTS) cfg[k] = s[k] ?? '';
    return { settings: cfg, contacts: contacts.rows, held: held.rows[0].n, today: today.rows, batches: batches.rows, steps: steps.rows, hooks: hooks.rows, domains: await domainStates(s, et.date), now_et: `${et.date} ${String(et.hour).padStart(2, '0')}:${String(et.minute).padStart(2, '0')}`, resend_key: !!process.env.RESEND_API_KEY };
}
