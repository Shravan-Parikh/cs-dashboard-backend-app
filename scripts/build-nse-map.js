/**
 * build-nse-map.js — regenerate src/data/bse_nse_map.json (BSE scrip code -> NSE symbol).
 *
 * While BSE blocks its announcements API, filings come from NSE, which is keyed
 * by NSE symbol. The app is keyed by BSE scrip code. Both exchanges publish the
 * ISIN, so we join on it:
 *
 *   - BSE equity bhavcopy (www.bseindia.com/download/BhavCopy/...): scrip code + ISIN
 *   - NSE equity list (nsearchives.nseindia.com/content/equities/EQUITY_L.csv): symbol + ISIN
 *
 * Both are plain public CSV downloads that answer server-side. Run occasionally
 * (new listings), commit the JSON:   node scripts/build-nse-map.js
 */
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'data', 'bse_nse_map.json');
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const get = async (url) => {
  const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(60000) });
  return { ok: res.ok, status: res.status, text: await res.text() };
};

const ymd = (d) =>
  `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;

/** Most recent BSE bhavcopy (walk back over weekends/holidays). */
async function bseBhavcopy() {
  const d = new Date();
  for (let i = 0; i < 10; i++) {
    const url = `https://www.bseindia.com/download/BhavCopy/Equity/BhavCopy_BSE_CM_0_0_0_${ymd(d)}_F_0000.CSV`;
    const r = await get(url);
    if (r.ok && r.text.startsWith('TradDt')) return r.text;
    d.setDate(d.getDate() - 1);
  }
  throw new Error('no BSE bhavcopy found in the last 10 days');
}

const rows = (csv) => {
  const lines = csv.trim().split(/\r?\n/);
  const head = lines[0].split(',').map((h) => h.trim());
  return lines.slice(1).map((l) => {
    const c = l.split(',');
    return Object.fromEntries(head.map((h, i) => [h, (c[i] ?? '').trim()]));
  });
};

const bse = rows(await bseBhavcopy());
const nse = rows((await get('https://nsearchives.nseindia.com/content/equities/EQUITY_L.csv')).text);

const symbolByIsin = new Map(nse.map((r) => [r['ISIN NUMBER'], r.SYMBOL]));
const map = {};
for (const r of bse) {
  const sym = symbolByIsin.get(r.ISIN);
  if (sym && /^\d{6}$/.test(r.FinInstrmId)) map[r.FinInstrmId] = sym;
}
const sorted = Object.fromEntries(Object.entries(map).sort(([a], [b]) => a.localeCompare(b)));
writeFileSync(OUT, JSON.stringify(sorted) + '\n');
console.log(`bse_nse_map.json: ${Object.keys(sorted).length} scrips mapped (BSE ${bse.length}, NSE ${nse.length})`);
