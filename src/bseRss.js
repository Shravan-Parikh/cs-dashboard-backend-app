/**
 * bseRss.js — BSE's official announcements RSS feed, used while the API is
 * blocked.
 *
 * Since late Nov 2026 api.bseindia.com sits behind Akamai Bot Manager and
 * refuses any client that hasn't passed its browser-side check. The public feed
 * at /data/xml/announcements.xml is published for exactly this kind of use and
 * still answers server-side. What it gives, measured against the live feed:
 *
 *   - every filing made *today* (8,600+ items by mid-afternoon) — no history,
 *     and date parameters are silently ignored;
 *   - company name + scrip code (in <title> and <scripcode>), a headline
 *     (<description>), a timestamp ("30-Nov-2026 15:55:03", IST) and a direct
 *     PDF link that still downloads;
 *   - no category or subcategory — so CS buckets are assigned from the headline.
 *
 * Two quirks the client has to handle:
 *   - the feed is regenerated in place and often comes back as a valid but
 *     *empty* channel (515 bytes) for several seconds — so retry until it has
 *     items, not until it returns 200;
 *   - it's ~3 MB, so it's cached and re-fetched at most every few minutes.
 *
 * Because it's today-only, history has to be accumulated: each day's
 * CS-relevant rows are snapshotted to Firestore (cs_bse_feed/{YYYY-MM-DD}).
 */

import { getDoc, setDoc } from './firebase.js';
import { CS_BUCKETS } from './csRelevance.js';

const FEED_URL = 'https://www.bseindia.com/data/xml/announcements.xml';
const HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'application/rss+xml, application/xml, text/xml, */*',
};
const TTL_MS = 3 * 60 * 1000;
const SNAPSHOT_COLLECTION = 'cs_bse_feed';
const SNAPSHOT_EVERY_MS = 10 * 60 * 1000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------ classification

/**
 * Headline rules per CS bucket, checked in order — first match wins. Order
 * matters: "Outcome of board meeting — financial results" is results, and a
 * trading-window closure must not fall through to the generic insider bucket.
 */
const RULES = [
  ['trading-window', /trading window/i],
  ['results', /financial results?|unaudited|audited (standalone|consolidated)|quarterly results/i],
  ['board-meetings', /board meeting|meeting of the board|outcome of (the )?board/i],
  ['general-meetings', /\b(agm|egm)\b|annual general meeting|extra[- ]?ordinary general meeting|postal ballot|scrutini[sz]er|voting results?/i],
  ['corp-actions', /record date|book closure|\bdividend|\bbonus\b|stock split|sub-?division|rights issue|allotment of .{0,40}(shares|securities)/i],
  ['insider-sast', /\bsast\b|substantial acquisition|regulation 29|reg\.? ?29|regulation 31|reg\.? ?31|regulation 7\s*\(2\)|insider trading|takeover/i],
  ['kmp-changes', /appointment|resignation|cessation|change in (management|directorate)|company secretary|compliance officer|statutory auditor|key managerial|\bkmp\b/i],
  ['governance', /annual report|\bbrsr\b|business responsibility|ceo.{0,10}cfo|cfo certificate|loss of (share )?certificate|duplicate (share )?certificate|reg(ulation)?\.? ?40\(9\)|reg(ulation)?\.? ?74\(5\)/i],
  ['disclosures', /deviation|variation|newspaper|credit rating|monitoring agency|regulation 30|reg\.? ?30|material (event|information|issue)|change in (the )?(address|registered office|corporate office)/i],
];

const BUCKET_META = new Map(CS_BUCKETS.map((b) => [b.id, b]));

export function classify(headline) {
  for (const [id, re] of RULES) {
    if (re.test(headline)) {
      const b = BUCKET_META.get(id);
      return { bucket: id, bucketLabel: b?.label || id, reference: b?.reference || '' };
    }
  }
  return null;
}

// ------------------------------------------------------------------- parsing

const MON = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

/** "30-Nov-2026 15:55:03" -> "2026-11-30T15:55:03" (local IST, like the API). */
function toIsoLocal(s) {
  const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})\s+(\d{2}:\d{2}:\d{2})/.exec(String(s).trim());
  if (!m) return '';
  const mo = MON[m[2].toLowerCase()];
  if (!mo) return '';
  return `${m[3]}-${String(mo).padStart(2, '0')}-${m[1].padStart(2, '0')}T${m[4]}`;
}

const unescape = (s) =>
  String(s || '')
    .replace(/<!\[CDATA\[|\]\]>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();

const tag = (block, name) => {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, 'i').exec(block);
  return m ? unescape(m[1]) : '';
};

export function parseFeed(xml) {
  const rows = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
    const block = m[1];
    const title = tag(block, 'title'); // "IndiGrid Infrastructure Trust (540565)"
    const headline = tag(block, 'description');
    const pdf = tag(block, 'link');
    const scrip = tag(block, 'scripcode') || (/\((\d{5,6})\)\s*$/.exec(title) || [])[1] || '';
    const company = title.replace(/\s*\(\d{5,6}\)\s*$/, '').replace(/-\$\s*$/, '').trim();
    const newsDt = toIsoLocal(tag(block, 'pubDate'));
    if (!scrip || !headline) continue;
    rows.push({
      scrip_code: scrip,
      company,
      headline,
      category: '',
      subcategory: '',
      news_dt: newsDt,
      // The PDF's own GUID is the only stable id the feed offers.
      news_id: (/([0-9a-f-]{36})\.pdf/i.exec(pdf) || [])[1] || `${scrip}|${newsDt}|${headline.slice(0, 40)}`,
      attachment: pdf.split('/').pop() || '',
      pdf_url: pdf,
    });
  }
  return rows;
}

// ---------------------------------------------------------------- fetching

let cache = { at: 0, rows: [], day: '' };
let inflight = null;

const todayIst = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

async function fetchOnce() {
  const res = await fetch(FEED_URL, { headers: HEADERS, signal: AbortSignal.timeout(45000) });
  if (!res.ok) throw new Error(`BSE feed ${res.status}`);
  return parseFeed(await res.text());
}

/**
 * Today's filings. Retries through the empty-channel window, and falls back to
 * the last good copy rather than ever showing "no filings" because BSE was
 * mid-rewrite.
 */
export async function todaysFilings() {
  if (Date.now() - cache.at < TTL_MS && cache.rows.length) return cache;
  if (inflight) return inflight;
  inflight = (async () => {
    let lastErr;
    for (let i = 0; i < 8; i++) {
      try {
        const rows = await fetchOnce();
        if (rows.length > 0) {
          cache = { at: Date.now(), rows, day: todayIst() };
          return cache;
        }
      } catch (e) {
        lastErr = e;
      }
      await sleep(2500);
    }
    if (cache.rows.length) return cache; // stale is better than empty
    throw lastErr || new Error('BSE feed returned no items');
  })().finally(() => {
    inflight = null;
  });
  return inflight;
}

// ------------------------------------------------------ history (snapshots)

/** CS-relevant rows only: a full day (~8,600 rows) would breach Firestore's 1 MB doc limit. */
function csRows(rows) {
  const out = [];
  for (const r of rows) {
    const c = classify(r.headline);
    if (c) out.push({ ...r, ...c, subcategory: c.bucketLabel });
  }
  return out;
}

const dayCache = new Map(); // day -> rows (past days never change)
let lastSnapshot = 0;

/**
 * Persist today's CS rows. Called on reads with the requesting user's token,
 * since the API talks to Firestore as the user. Best-effort: a failure here
 * (e.g. rules not yet published) must never break the feed itself.
 */
async function snapshotToday(idToken) {
  if (!idToken || Date.now() - lastSnapshot < SNAPSHOT_EVERY_MS) return;
  lastSnapshot = Date.now();
  try {
    const { rows, day } = await todaysFilings();
    const keep = csRows(rows).map(({ attachment, ...r }) => r);
    const existing = (await getDoc(SNAPSHOT_COLLECTION, day, idToken))?.rows || [];
    // Merge: the feed is "today so far", so never let a later fetch shrink the day.
    const byId = new Map(existing.map((r) => [r.news_id, r]));
    keep.forEach((r) => byId.set(r.news_id, r));
    await setDoc(
      SNAPSHOT_COLLECTION,
      day,
      { day, rows: [...byId.values()], count: byId.size, updatedAt: new Date() },
      idToken,
    );
  } catch (e) {
    lastSnapshot = 0; // let the next request try again
    console.warn('[bseRss] snapshot skipped:', e.message);
  }
}

async function pastDay(day, idToken) {
  if (dayCache.has(day)) return dayCache.get(day);
  if (!idToken) return [];
  try {
    const rows = (await getDoc(SNAPSHOT_COLLECTION, day, idToken))?.rows || [];
    if (rows.length) dayCache.set(day, rows);
    return rows;
  } catch {
    return [];
  }
}

/**
 * CS-relevant filings over the last `days` days: today live from the feed,
 * earlier days from stored snapshots. Returns { rows, coverage }.
 */
export async function csFilings({ days = 1, idToken } = {}) {
  const { rows: live, day: today, at } = await todaysFilings();
  snapshotToday(idToken); // fire and forget

  const out = csRows(live);
  const covered = [today];
  const missing = [];
  for (let i = 1; i < days; i++) {
    const d = new Date(today + 'T00:00:00');
    d.setDate(d.getDate() - i);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const rows = await pastDay(key, idToken);
    if (rows.length) {
      out.push(...rows);
      covered.push(key);
    } else {
      missing.push(key);
    }
  }
  return { rows: out, coverage: { today, covered, missing, fetchedAt: new Date(at).toISOString(), liveCount: live.length } };
}

/**
 * Every filing for the given window — all of today's (classified where a rule
 * matches) plus stored CS-relevant rows for earlier days. Used by company
 * search and Company 360, which need non-CS filings too.
 */
export async function allFilings({ days = 1, idToken } = {}) {
  const { rows: live } = await todaysFilings();
  const today = live.map((r) => {
    const c = classify(r.headline);
    return c ? { ...r, ...c, subcategory: c.bucketLabel } : { ...r, bucket: '', bucketLabel: '' };
  });
  const past = days > 1 ? await csFilings({ days, idToken }) : null;
  const pastRows = past ? past.rows.filter((r) => !today.some((t) => t.news_id === r.news_id)) : [];
  const coverage = past
    ? past.coverage
    : { today: cache.day, covered: [cache.day], missing: [], fetchedAt: new Date(cache.at).toISOString() };
  return { rows: [...today, ...pastRows], coverage };
}
