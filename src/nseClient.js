/**
 * nseClient.js — NSE corporate announcements, the historical source while BSE
 * blocks its own API.
 *
 * Why NSE: since late Nov 2026 api.bseindia.com sits behind Akamai Bot Manager
 * and 403s every server-side client (laptop and Cloud Run alike, with or
 * without a bseindia.com cookie warm-up). BSE's RSS feed still works but only
 * covers today. NSE's JSON API, measured on 30 Nov 2026:
 *
 *   - GET https://www.nseindia.in/api/corporate-announcements
 *       ?index=equities&symbol=HINDUNILVR&from_date=DD-MM-YYYY&to_date=DD-MM-YYYY
 *     -> 200, 99 HUL filings over 12 months (226 over 24), ~0.3 s;
 *   - the same without `symbol` is market-wide: 15,125 filings for 1–27 Nov in
 *     one 1.9 MB response (~2.4 s), no paging;
 *   - no cookie warm-up needed. www.nseindia.com/api/* now 301s to
 *     www.nseindia.in, and both home pages 403 a non-browser client, so the
 *     classic "visit the home page for cookies first" trick no longer applies
 *     (and isn't needed). We still keep any cookies Akamai sets, in case it
 *     starts requiring them;
 *   - answers from a Google Cloud IP too (tested from Cloud Shell), so it works
 *     from Cloud Run;
 *   - attachments on nsearchives.nseindia.in download directly (application/pdf).
 *
 * What NSE does not have: filings of companies listed only on BSE. Those fall
 * through to the BSE RSS path (today only). BSE scrip code -> NSE symbol comes
 * from src/data/bse_nse_map.json (ISIN join, see scripts/build-nse-map.js),
 * falling back to the symbol column of companies.csv.
 *
 * Etiquette: one request at a time with a minimum gap, results cached (past
 * days for hours, today for a few minutes), so a page load is one or two calls.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { classify } from './bseRss.js';
import { allCompanies } from './companies.js';
import { CS_BUCKETS } from './csRelevance.js';

const BASE = 'https://www.nseindia.in';
const FALLBACK_BASE = 'https://www.nseindia.com'; // 301s to .in today; kept in case that reverses
const HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9',
  Referer: 'https://www.nseindia.com/companies-listing/corporate-filings-announcements',
};
const MIN_GAP_MS = 400; // between NSE requests
const MAX_SPAN_DAYS = 31; // per market-wide request (~2 MB); company requests are unbounded
const TTL_TODAY_MS = 3 * 60 * 1000;
const TTL_PAST_MS = 6 * 60 * 60 * 1000; // late/revised filings can still appear for past days

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------- symbol map

const __dirname = dirname(fileURLToPath(import.meta.url));
let SYMBOL_BY_SCRIP = {};
try {
  SYMBOL_BY_SCRIP = JSON.parse(readFileSync(join(__dirname, 'data', 'bse_nse_map.json'), 'utf8'));
} catch {
  console.warn('[nse] bse_nse_map.json missing — run scripts/build-nse-map.js');
}
// companies.csv only fills gaps: the ISIN map is fresher (it knows TATAMOTORS -> TMPV).
for (const c of allCompanies()) if (c.symbol && !SYMBOL_BY_SCRIP[c.scrip_code]) SYMBOL_BY_SCRIP[c.scrip_code] = c.symbol;
const SCRIP_BY_SYMBOL = new Map(Object.entries(SYMBOL_BY_SCRIP).map(([s, sym]) => [sym, s]));

export const nseSymbolFor = (scrip) => SYMBOL_BY_SCRIP[String(scrip)] || '';
export const bseScripFor = (symbol) => SCRIP_BY_SYMBOL.get(String(symbol)) || '';

// ---------------------------------------------------------------- transport

let cookies = new Map();
let queue = Promise.resolve();
let lastAt = 0;

export class NseUnavailableError extends Error {
  constructor(msg) {
    super(msg);
    this.code = 'NSE_UNAVAILABLE';
  }
}

function keepCookies(res) {
  for (const c of res.headers.getSetCookie?.() || []) {
    const [pair] = c.split(';');
    const i = pair.indexOf('=');
    if (i > 0) cookies.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
  }
}

async function getJsonOnce(base, path) {
  const headers = { ...HEADERS };
  if (cookies.size) headers.Cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  const res = await fetch(base + path, { headers, signal: AbortSignal.timeout(45000) });
  keepCookies(res);
  const text = await res.text();
  if (!res.ok) throw new NseUnavailableError(`NSE ${res.status}${/Access Denied/i.test(text) ? ' (Access Denied)' : ''}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new NseUnavailableError('NSE returned non-JSON');
  }
}

/** Serialised GET: one NSE request in flight at a time, MIN_GAP_MS apart. */
function nseGet(path) {
  const run = async () => {
    const wait = lastAt + MIN_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    try {
      let lastErr;
      for (const [attempt, base] of [BASE, BASE, FALLBACK_BASE].entries()) {
        if (attempt > 0) await sleep(800 * attempt);
        try {
          return await getJsonOnce(base, path);
        } catch (e) {
          lastErr = e;
        }
      }
      throw lastErr;
    } finally {
      lastAt = Date.now();
    }
  };
  const p = queue.then(run, run);
  queue = p.catch(() => {});
  return p;
}

// ------------------------------------------------------------------ mapping

const BUCKET = new Map(CS_BUCKETS.map((b) => [b.id, b]));

/**
 * NSE's own category ("desc") -> CS bucket. NSE files results under "Outcome of
 * Board Meeting", so that one (and the generic "updates") is classified from
 * the text with the same ordered headline rules the RSS path uses.
 */
const DESC_BUCKET = {
  'trading window': 'trading-window',
  'trading plan under pit': 'insider-sast',
  'disclosure under sebi takeover regulations': 'insider-sast',
  'open offer': 'insider-sast',
  'public announcement-open offer': 'insider-sast',
  'integrated filing- financial': 'results',
  'clarification - financial results': 'results',
  'reasons for delayed/non-submission of financial results': 'results',
  'shareholders meeting': 'general-meetings',
  'extension of annual general meeting': 'general-meetings',
  'record date': 'corp-actions',
  dividend: 'corp-actions',
  bonus: 'corp-actions',
  'stock split': 'corp-actions',
  'rights issue': 'corp-actions',
  buyback: 'corp-actions',
  'allotment of securities': 'corp-actions',
  appointment: 'kmp-changes',
  resignation: 'kmp-changes',
  'resignation of director/kmp/smp': 'kmp-changes',
  'change in management': 'kmp-changes',
  'change in director(s)': 'kmp-changes',
  cessation: 'kmp-changes',
  retirement: 'kmp-changes',
  'change in company secretary/compliance officer': 'kmp-changes',
  'change in auditors': 'kmp-changes',
  'resignation of statutory auditor': 'kmp-changes',
  'certificate under sebi (depositories and participants) regulations, 2018': 'governance',
  'integrated filing- governance': 'governance',
  'loss of share certificates': 'governance',
  'issue of duplicate share certificate': 'governance',
  'copy of newspaper publication': 'disclosures',
  'statement of deviation(s) or variation(s) under reg. 32': 'disclosures',
  'monitoring agency report': 'disclosures',
  'credit rating': 'disclosures',
  'credit rating- revision': 'disclosures',
  'credit rating- new': 'disclosures',
  'credit rating- others': 'disclosures',
  'disclosure of material issue': 'disclosures',
  'address change': 'disclosures',
};
const CLASSIFY_FROM_TEXT = new Set(['outcome of board meeting', 'board meeting', 'general updates', 'updates', 'others']);

function bucketOf(desc, text) {
  const d = desc.toLowerCase();
  let id = DESC_BUCKET[d];
  if (!id && CLASSIFY_FROM_TEXT.has(d)) {
    id = classify(text)?.bucket || (d.includes('board meeting') ? 'board-meetings' : '');
  }
  const b = id && BUCKET.get(id);
  return b
    ? { bucket: b.id, bucketLabel: b.label, reference: b.reference || '' }
    : { bucket: '', bucketLabel: '', reference: '' };
}

/** "2026-11-23 18:09:26" (IST) -> "2026-11-23T18:09:26", the shape BSE rows use. */
const isoLocal = (r) => String(r.sort_date || '').replace(' ', 'T');

/** One NSE row in the app's announcement shape (see bseClient parseRow), plus its bucket. */
export function toRow(r) {
  const desc = String(r.desc || '').trim();
  const headline = String(r.attchmntText || '').replace(/\s+/g, ' ').trim() || desc;
  const b = bucketOf(desc, `${desc} ${headline}`);
  const pdf = String(r.attchmntFile || '').trim();
  return {
    scrip_code: bseScripFor(r.symbol) || '',
    symbol: r.symbol || '',
    company: String(r.sm_name || '').trim(),
    headline,
    category: b.bucketLabel || 'Other filing',
    subcategory: desc,
    news_dt: isoLocal(r),
    news_id: `nse:${r.seq_id || `${r.symbol}|${r.sort_date}`}`,
    attachment: pdf.split('/').pop() || '',
    pdf_url: pdf,
    ...b,
    exchange: 'NSE',
  };
}

// ------------------------------------------------------------------- caches

const dmy = (d) => `${String(d.getDate()).padStart(2, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${d.getFullYear()}`;
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const toDate = (d) => (typeof d === 'string' ? new Date(d.slice(0, 10) + 'T00:00:00') : new Date(d));

const companyCache = new Map(); // `${symbol}|${from}|${to}` -> { at, rows }
const dayCache = new Map(); // 'YYYY-MM-DD' -> { at, rows }  (market-wide)

/**
 * Every NSE filing for one BSE scrip over [from, to]. One request regardless of
 * span. Returns null when the scrip has no NSE listing (caller falls back).
 */
export async function nseCompanyFilings(scrip, { from, to }) {
  const symbol = nseSymbolFor(scrip);
  if (!symbol) return null;
  const f = toDate(from);
  const t = toDate(to);
  const key = `${symbol}|${ymd(f)}|${ymd(t)}`;
  const hit = companyCache.get(key);
  if (hit && Date.now() - hit.at < TTL_TODAY_MS * 3) return hit.rows;
  const q = new URLSearchParams({ index: 'equities', symbol, from_date: dmy(f), to_date: dmy(t) });
  const data = await nseGet(`/api/corporate-announcements?${q}`);
  const rows = (Array.isArray(data) ? data : []).map((r) => ({ ...toRow(r), scrip_code: String(scrip) }));
  companyCache.set(key, { at: Date.now(), rows });
  if (companyCache.size > 500) companyCache.delete(companyCache.keys().next().value);
  return rows;
}

/**
 * Market-wide filings for the last `days` days, served from a per-day cache.
 * Missing days are fetched as contiguous ranges (≤ MAX_SPAN_DAYS per request),
 * so a cold 90-day load is three requests and a warm one is just today.
 */
export async function nseMarketFilings({ days = 1 }) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const todayKey = ymd(today);
  const wanted = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(today);
    d.setDate(d.getDate() - i);
    wanted.push(d);
  }
  const fresh = (d) => {
    const c = dayCache.get(ymd(d));
    return c && Date.now() - c.at < (ymd(d) === todayKey ? TTL_TODAY_MS : TTL_PAST_MS);
  };

  // Group stale days into contiguous runs, capped at MAX_SPAN_DAYS each.
  const runs = [];
  for (const d of wanted) {
    if (fresh(d)) continue;
    const last = runs[runs.length - 1];
    const prev = last && new Date(last.to);
    if (prev) prev.setDate(prev.getDate() + 1);
    if (last && ymd(prev) === ymd(d) && last.n < MAX_SPAN_DAYS) {
      last.to = d;
      last.n++;
    } else runs.push({ from: d, to: d, n: 1 });
  }

  for (const run of runs) {
    const q = new URLSearchParams({ index: 'equities', from_date: dmy(run.from), to_date: dmy(run.to) });
    const data = await nseGet(`/api/corporate-announcements?${q}`);
    const byDay = new Map();
    for (const r of Array.isArray(data) ? data : []) {
      const row = toRow(r);
      const k = row.news_dt.slice(0, 10);
      if (!byDay.has(k)) byDay.set(k, []);
      byDay.get(k).push(row);
    }
    for (let d = new Date(run.from); d <= run.to; d.setDate(d.getDate() + 1)) {
      dayCache.set(ymd(d), { at: Date.now(), rows: byDay.get(ymd(d)) || [] });
    }
  }
  // Keep memory bounded: ~600 filings/day, so ~100 days is ~60k small rows.
  for (const k of dayCache.keys()) if (k < ymd(wanted[0]) && dayCache.size > 100) dayCache.delete(k);

  return wanted.flatMap((d) => dayCache.get(ymd(d))?.rows || []);
}

/** True for NSE attachment URLs (for the PDF proxy allow-list). */
export function isNseAttachment(url) {
  try {
    const u = new URL(url);
    return /^nsearchives\.nseindia\.(in|com)$/.test(u.hostname) && u.protocol === 'https:';
  } catch {
    return false;
  }
}

export async function downloadNsePdf(url) {
  const res = await fetch(url, { headers: { 'User-Agent': HEADERS['User-Agent'] }, signal: AbortSignal.timeout(45000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}
