import { Router } from 'express';
import {
  fetchForScrips,
  resolveMany,
  fetchAnnouncements,
  fetchSlice,
  dateWindows,
  pool,
  fetchPage,
  isBseBlocked,
  BseBlockedError,
} from '../bseClient.js';
import { nameLookup, companiesForIndex } from '../companies.js';
import { bucketCatalogue, resolveBuckets, bucketFor } from '../csRelevance.js';
import { csFilings, allFilings } from '../bseRss.js';
import { nseCompanyFilings, nseMarketFilings } from '../nseClient.js';

/*
 * Source order for every filings route (see backend/README.md, "Where filings come from"):
 *   1. BSE API        — complete, but Akamai has blocked it since late Nov 2026.
 *   2. NSE API        — full history for NSE-listed companies (nseClient.js).
 *   3. BSE RSS feed   — today only (+ Firestore snapshots); last resort, and the
 *                       only source for BSE-only companies.
 * A BSE block is remembered for a few minutes so we don't pay a 403 per request.
 */
const BLOCK_MEMO_MS = 10 * 60 * 1000;
let bseBlockedAt = 0;
const bseKnownBlocked = () => Date.now() - bseBlockedAt < BLOCK_MEMO_MS;
const noteBlocked = () => {
  bseBlockedAt = Date.now();
};

const NSE_NOTE =
  'BSE is blocking its announcements API, so filings are shown from NSE’s corporate announcements ' +
  '(the same filings, from NSE’s copy; PDFs open from NSE). Companies listed only on BSE show today’s filings only.';

const router = Router();

const RESOLVE_CAP = 150; // don't verify links for huge result sets (too slow)

const clamp = (v, lo, hi, dflt) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(hi, Math.max(lo, Math.trunc(n)));
};

/**
 * Local YYYY-MM-DD. Deliberately not toISOString(): the server runs in IST, so
 * UTC would report "yesterday" for anything before 05:30 and the reported range
 * would disagree with the range actually sent to BSE (which uses local dates).
 */
/** Days from a YYYY-MM-DD date to today, inclusive — how far back the RSS fallback must reach. */
const daysSince = (isoDate) => {
  const d = new Date(String(isoDate).slice(0, 10) + 'T00:00:00');
  const n = Math.round((Date.now() - d.getTime()) / 86400000) + 1;
  return Math.max(1, Math.min(90, Number.isFinite(n) ? n : 1));
};

/** Shown with every RSS-backed response so the UI can be honest about coverage. */
const rssNote = (coverage) =>
  'BSE is blocking its announcements API, so filings now come from BSE’s official RSS feed. ' +
  'The feed only covers today, so earlier days appear once they have been captured' +
  (coverage?.missing?.length ? ` (${coverage.missing.length} day(s) in this window not captured yet).` : '.');

/** 503 with a stable code so the UI can say what's wrong instead of "retry". */
const blocked = (res) =>
  res.status(503).json({ error: new BseBlockedError().message, code: 'BSE_BLOCKED' });

const iso = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

function applyKeyword(rows, keyword) {
  if (!keyword) return rows;
  const kw = keyword.toLowerCase();
  return rows.filter((r) =>
    `${r.headline} ${r.subcategory} ${r.category}`.toLowerCase().includes(kw),
  );
}

/** One row per company in `roster`, carrying its most recent matching filing. */
function latestPerCompany(rows, roster, names, failedSet) {
  // newest match per scrip
  const byScrip = new Map();
  for (const r of rows) {
    const prev = byScrip.get(r.scrip_code);
    if (!prev || new Date(r.news_dt) > new Date(prev.news_dt)) byScrip.set(r.scrip_code, r);
  }
  const out = roster.map((c) => {
    const code = String(c.scrip_code);
    const match = byScrip.get(code);
    const nm = names.get(code) || {};
    const errored = failedSet.has(code) && !match;
    return {
      // status: 'matched' | 'none' | 'error'
      status: match ? 'matched' : errored ? 'error' : 'none',
      found: match ? '✓' : '',
      company: c.company || nm.company || match?.company || code,
      symbol: c.symbol || nm.symbol || '',
      scrip_code: code,
      news_dt: match?.news_dt || '',
      category: match?.category || '',
      subcategory: match?.subcategory || '',
      headline: match?.headline || (errored ? "Couldn't fetch from BSE — try again" : ''),
      pdf_url: match?.pdf_url || '',
    };
  });
  // matched first (newest), then errors, then blanks
  const rank = (s) => (s === 'matched' ? 0 : s === 'error' ? 1 : 2);
  out.sort((a, b) => {
    if (rank(a.status) !== rank(b.status)) return rank(a.status) - rank(b.status);
    return (b.news_dt || '').localeCompare(a.news_dt || '');
  });
  return out;
}

/** The CS relevance buckets, for rendering filter chips. */
router.get('/announcements/buckets', (_req, res) => {
  res.json({ buckets: bucketCatalogue() });
});

/**
 * GET /api/announcements/latest
 *   ?days=2 &buckets=trading-window,results &index=Nifty50 &keyword= &limit=300
 *
 * Market-wide CS-relevant feed. Unlike the company search (which makes one BSE
 * call per company), this fetches by (category, subcategory) — BSE filters both
 * server-side — so it covers the *whole market* in a few dozen parallel calls.
 *
 * PDF links are deliberately NOT pre-resolved here: /api/pdf already falls back
 * between AttachLive and AttachHis, and resolving hundreds of links would cost
 * more than the feed itself.
 */
router.get('/announcements/latest', async (req, res) => {
  const days = clamp(req.query.days, 1, 90, 2);
  const limit = clamp(req.query.limit, 1, 2000, 300);
  const maxPages = clamp(req.query.maxPages, 1, 20, 3);
  const buckets = resolveBuckets(req.query.buckets);
  const keyword = String(req.query.keyword || '').trim().toLowerCase();
  const index = String(req.query.index || 'All');
  // Explicit scrip list — lets the dashboard narrow the fast market-wide sweep
  // to a user's watchlist without making one BSE call per company.
  const scrips = new Set(
    String(req.query.scrips || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );

  const to = new Date();
  const from = new Date();
  from.setDate(from.getDate() - (days - 1));

  // Market-wide queries are capped at ~30 days by BSE, so chunk the range.
  const windows = dateWindows(from, to);

  const jobs = [];
  for (const b of buckets) {
    for (const f of b.filters) {
      for (const w of windows) jobs.push({ bucket: b, filter: f, window: w });
    }
  }

  // One cheap probe first: if BSE is blocking us, 35 parallel slices would all
  // fail anyway and the user would be told to "refresh to retry".
  try {
    if (bseKnownBlocked()) throw new BseBlockedError();
    await fetchPage({ from: to, to, category: 'Result', subcategory: 'Financial Results', attempts: 1 });
  } catch (e) {
    if (isBseBlocked(e)) {
      noteBlocked();
      return latestFromFallback(req, res, { days, limit, buckets, keyword, index, scrips });
    }
  }

  const started = Date.now();
  const settled = await pool(
    jobs.map(
      (j) => () =>
        fetchSlice(
          { from: j.window.from, to: j.window.to, category: j.filter.category, subcategory: j.filter.subcategory },
          { maxPages, concurrency: 2 },
        ),
    ),
    5,
  );

  // Merge, tagging each row with the bucket it was fetched under.
  const names = nameLookup();
  const seen = new Map();
  const perBucket = {};
  let truncated = false;
  let failedSlices = 0;

  settled.forEach((slice, i) => {
    const { bucket } = jobs[i];
    if (!slice) {
      failedSlices++;
      return;
    }
    if (slice.truncated) truncated = true;
    for (const r of slice.rows) {
      const key = r.news_id || `${r.scrip_code}|${r.news_dt}|${r.headline}`;
      if (seen.has(key)) continue;
      const nm = names.get(r.scrip_code) || {};
      seen.set(key, {
        ...r,
        symbol: nm.symbol || '',
        company: r.company || nm.company || r.scrip_code,
        bucket: bucket.id,
        bucketLabel: bucket.label,
        reference: bucket.reference || '',
        inUniverse: names.has(r.scrip_code),
      });
    }
  });

  let rows = [...seen.values()];

  // Count per bucket before narrowing, so the chips show the true feed shape.
  for (const b of buckets) perBucket[b.id] = 0;
  rows.forEach((r) => {
    perBucket[r.bucket] = (perBucket[r.bucket] || 0) + 1;
  });

  if (scrips.size > 0) {
    rows = rows.filter((r) => scrips.has(r.scrip_code));
  } else if (index && index !== 'All') {
    const allowed = new Set(companiesForIndex(index).map((c) => c.scrip_code));
    rows = rows.filter((r) => allowed.has(r.scrip_code));
  }
  if (keyword) {
    rows = rows.filter((r) =>
      `${r.headline} ${r.company} ${r.subcategory}`.toLowerCase().includes(keyword),
    );
  }

  rows.sort((a, b) => (b.news_dt || '').localeCompare(a.news_dt || ''));
  const total = rows.length;
  rows = rows.slice(0, limit);

  res.json({
    rows,
    meta: {
      from: iso(from),
      to: iso(to),
      days,
      windows: windows.length,
      slices: jobs.length,
      failedSlices,
      buckets: buckets.map((b) => b.id),
      perBucket,
      total,
      returned: rows.length,
      truncated,
      scoped: scrips.size > 0 ? 'scrips' : index !== 'All' ? 'index' : 'market',
      fetchedAt: new Date().toISOString(),
      elapsedMs: Date.now() - started,
    },
  });
});

/**
 * The latest feed, served from BSE's RSS while the API is blocked. Same
 * response shape as the API path, plus `meta.source` and a coverage note.
 */
async function latestFromFallback(req, res, { days, limit, buckets, keyword, index, scrips }) {
  const started = Date.now();
  let data;
  let source = 'nse';
  try {
    const rows = await nseMarketFilings({ days });
    data = { rows, coverage: { fetchedAt: new Date().toISOString() } };
  } catch (e) {
    console.warn('[latest] NSE unavailable, falling back to BSE RSS:', e.message);
    source = 'rss';
  }
  if (source === 'rss') try {
    // Scoped to named companies (dashboard, "My companies"): include filings the
    // headline rules couldn't bucket. Many BSE headlines are just "Disclosure
    // attached." — fine to drop from a market-wide CS feed, not from your own
    // client's filings.
    data = scrips.size > 0
      ? await allFilings({ days, idToken: req.idToken })
      : await csFilings({ days, idToken: req.idToken });
  } catch (e) {
    return res.status(503).json({ error: `BSE's RSS feed is unavailable too: ${e.message}`, code: 'BSE_FEED_DOWN' });
  }
  const wanted = new Set(buckets.map((b) => b.id));
  const names = nameLookup();
  let rows = data.rows
    .map((r) => (r.bucket ? r : { ...r, bucket: 'other', bucketLabel: 'Other filing', reference: '' }))
    .filter((r) => wanted.has(r.bucket) || (scrips.size > 0 && r.bucket === 'other'))
    .map((r) => {
      const nm = names.get(r.scrip_code) || {};
      return { ...r, symbol: nm.symbol || r.symbol || '', company: r.company || nm.company || r.scrip_code, inUniverse: names.has(r.scrip_code) };
    });

  const perBucket = {};
  for (const b of buckets) perBucket[b.id] = 0;
  rows.forEach((r) => (perBucket[r.bucket] = (perBucket[r.bucket] || 0) + 1));

  if (scrips.size > 0) rows = rows.filter((r) => scrips.has(r.scrip_code));
  else if (index && index !== 'All') {
    const allowed = new Set(companiesForIndex(index).map((c) => c.scrip_code));
    rows = rows.filter((r) => allowed.has(r.scrip_code));
  }
  if (keyword) rows = rows.filter((r) => `${r.headline} ${r.company}`.toLowerCase().includes(keyword));

  rows.sort((a, b) => (b.news_dt || '').localeCompare(a.news_dt || ''));
  const total = rows.length;
  const from = new Date();
  from.setDate(from.getDate() - (days - 1));

  res.json({
    rows: rows.slice(0, limit),
    meta: {
      from: iso(from), to: iso(new Date()), days, windows: 1, slices: 1, failedSlices: 0,
      buckets: buckets.map((b) => b.id), perBucket, total, returned: Math.min(total, limit),
      truncated: false,
      scoped: scrips.size > 0 ? 'scrips' : index !== 'All' ? 'index' : 'market',
      fetchedAt: data.coverage.fetchedAt,
      elapsedMs: Date.now() - started,
      source,
      ...(source === 'rss' ? { coverage: data.coverage, notice: rssNote(data.coverage) } : { notice: NSE_NOTE }),
    },
  });
}

/**
 * GET /api/company/:scrip?months=12
 *
 * Full filing timeline for one company. Single-scrip queries have no date-span
 * limit at BSE, so a year comes back in one paged sweep.
 */
router.get('/company/:scrip', async (req, res) => {
  const scrip = String(req.params.scrip || '').trim();
  if (!/^\d{4,8}$/.test(scrip)) {
    return res.status(400).json({ error: 'Invalid BSE scrip code' });
  }
  const months = clamp(req.query.months, 1, 36, 12);

  const to = new Date();
  const from = new Date();
  from.setMonth(from.getMonth() - months);

  let raw;
  let rssMeta = null;
  try {
    if (bseKnownBlocked()) throw new BseBlockedError();
    raw = await fetchAnnouncements({ from, to, scripCode: scrip, category: '-1', maxPages: 40 });
  } catch (e) {
    if (!isBseBlocked(e)) return res.status(502).json({ error: `BSE request failed: ${e.message}` });
    noteBlocked();
    try {
      raw = await nseCompanyFilings(scrip, { from, to }); // null = not listed on NSE
      if (raw) rssMeta = { source: 'nse', notice: NSE_NOTE };
    } catch (e3) {
      console.warn('[company] NSE unavailable:', e3.message);
      raw = null;
    }
    if (!raw) try {
      const data = await allFilings({ days: Math.min(90, months * 31), idToken: req.idToken });
      raw = data.rows.filter((r) => r.scrip_code === scrip);
      rssMeta = { source: 'rss', coverage: data.coverage, notice: rssNote(data.coverage) };
    } catch (e2) {
      return blocked(res);
    }
  }

  const names = nameLookup();
  const nm = names.get(scrip) || {};
  const rows = raw
    // NSE rows arrive already bucketed from NSE's own categories.
    .map((r) => (r.exchange === 'NSE' ? r : { ...r, ...bucketFor(r) }))
    .sort((a, b) => (b.news_dt || '').localeCompare(a.news_dt || ''));

  // Category mix, so the panel can show where this company's filings cluster.
  const byCategory = {};
  const byBucket = {};
  rows.forEach((r) => {
    byCategory[r.category || 'Uncategorised'] = (byCategory[r.category || 'Uncategorised'] || 0) + 1;
    if (r.bucket) byBucket[r.bucket] = (byBucket[r.bucket] || 0) + 1;
  });

  res.json({
    company: {
      scrip_code: scrip,
      company: nm.company || rows[0]?.company || scrip,
      symbol: nm.symbol || '',
      inUniverse: names.has(scrip),
    },
    rows,
    meta: {
      from: iso(from),
      to: iso(to),
      months,
      total: rows.length,
      csRelevant: rows.filter((r) => r.bucket).length,
      byCategory,
      byBucket,
      ...(rssMeta || {}),
    },
  });
});

router.post('/announcements', async (req, res) => {
  const {
    companies = [],
    from,
    to,
    category = '-1',
    keyword = '',
    mode = 'latest',
  } = req.body || {};

  if (!Array.isArray(companies) || companies.length === 0) {
    return res.status(400).json({ error: 'Provide at least one company (scrip_code).' });
  }
  if (!from || !to) return res.status(400).json({ error: 'from and to dates are required.' });
  if (from > to) return res.status(400).json({ error: 'Start date is after end date.' });

  const roster = companies
    .map((c) => ({
      scrip_code: String(c.scrip_code || '').trim(),
      company: c.company || '',
      symbol: c.symbol || '',
    }))
    .filter((c) => c.scrip_code);

  const scrips = [...new Set(roster.map((c) => c.scrip_code))];
  const names = nameLookup();

  let fetched, failed;
  let rssMeta = null;
  try {
    if (bseKnownBlocked()) throw new BseBlockedError();
    ({ announcements: fetched, failed } = await fetchForScrips(scrips, { from, to, category }));
  } catch (e) {
    if (!isBseBlocked(e)) return res.status(502).json({ error: `BSE request failed: ${e.message}` });
    noteBlocked();
    // NSE per company (sequential — nseClient serialises anyway); whatever
    // NSE can't serve goes to the RSS path below.
    fetched = [];
    failed = [];
    const viaRss = [];
    for (const s of scrips) {
      try {
        const rows = await nseCompanyFilings(s, { from, to });
        if (rows) fetched.push(...rows);
        else viaRss.push(s);
      } catch {
        viaRss.push(s);
      }
    }
    if (viaRss.length < scrips.length) rssMeta = { source: 'nse', notice: NSE_NOTE };
    if (viaRss.length) try {
      const data = await allFilings({ days: daysSince(from), idToken: req.idToken });
      const want = new Set(viaRss);
      fetched.push(...data.rows.filter((r) => {
        const day = (r.news_dt || '').slice(0, 10);
        return want.has(r.scrip_code) && day >= from && day <= to;
      }));
      if (!rssMeta) rssMeta = { source: 'rss', coverage: data.coverage, notice: rssNote(data.coverage) };
    } catch {
      if (!rssMeta) return blocked(res);
      failed = viaRss;
    }
  }
  const failedSet = new Set(failed);

  const totalFetched = fetched.length;
  const matched = applyKeyword(fetched, keyword);

  let rows;
  if (mode === 'latest') {
    rows = latestPerCompany(matched, roster, names, failedSet);
  } else {
    rows = [...matched]
      .sort((a, b) => (b.news_dt || '').localeCompare(a.news_dt || ''))
      .map((r) => ({
        status: 'matched',
        found: '✓',
        company: r.company || names.get(r.scrip_code)?.company || r.scrip_code,
        symbol: names.get(r.scrip_code)?.symbol || '',
        scrip_code: r.scrip_code,
        news_dt: r.news_dt,
        category: r.category,
        subcategory: r.subcategory,
        headline: r.headline,
        pdf_url: r.pdf_url,
      }));
  }

  // Verify/resolve PDF links (Live vs His) for a reasonable-sized result set.
  // Only BSE links need Live/His resolution; NSE links are direct.
  const urls = rows.map((r) => r.pdf_url).filter((u) => u && u.includes('bseindia.com'));
  let resolved = false;
  if (urls.length > 0 && urls.length <= RESOLVE_CAP) {
    const map = await resolveMany(urls);
    rows = rows.map((r) => ({ ...r, pdf_url: r.pdf_url ? map.get(r.pdf_url) || r.pdf_url : '' }));
    resolved = true;
  }

  const withMatch = rows.filter((r) => r.found === '✓').length;

  res.json({
    rows,
    meta: {
      mode,
      companies: scrips.length,
      totalFetched,
      matched: matched.length,
      withMatch,
      failed: failed.length,
      failedScrips: failed,
      resolved,
      ...(rssMeta || {}),
    },
  });
});

export default router;
