// Watches SEC EDGAR for open-market stock purchases by CEOs of Nasdaq/NYSE companies.
// Run: SEC_USER_AGENT="Your Name you@email.com" DISCORD_WEBHOOK_URL=... node tracker.mjs
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const SEEN_FILE = new URL('./data/seen.json', import.meta.url);
const ALERTS_FILE = new URL('./docs/alerts.json', import.meta.url);
const CEOS_FILE = new URL('./data/ceos.json', import.meta.url);
const HISTORY_YEARS = 5;
// A job that hits its 10-minute limit skips "Save state" and re-sends this run's alerts, so history pulls stop 4 minutes in.
const RUN_DEADLINE = Date.now() + 4 * 60e3;
const MAX_HISTORY_FILINGS = 150; // shortcut: a CEO's first recap reads only their newest 150 Form 4s; later alerts fill in older ones from the cache. Raise it if runs have time to spare.
const EXCHANGES = new Set(['Nasdaq', 'NYSE']);
const MAX_PAGES = 10; // shortcut: 1000 feed entries per run; if >~400 Form 4s land between runs, older ones are missed. Upgrade to daily-index backfill if that happens.

// ---------- pure logic (tested) ----------

const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const blocks = (xml, tag) => [...xml.matchAll(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'g'))].map((m) => m[1]);
// Form 4 fields are either <tag>text</tag> or <tag><value>text</value></tag>
const val = (xml, tag) => {
  const b = blocks(xml, tag)[0];
  if (b === undefined) return '';
  const v = blocks(b, 'value')[0];
  return decode((v ?? b).trim());
};
const num = (s) => (s === '' ? NaN : Number(s));

export const isCeo = (title) => /\bC\.?E\.?O\b|chief\s+executive/i.test(title);

// Code P means "open market or private purchase"; a row's footnotes give away the private ones
// (family/trust transfers, debt swaps, buying straight from the company).
const NOT_OPEN_MARKET = /intra-?family|promissory note|16a-13|change in (the )?form|in satisfaction of|in exchange for|exchange agreement|debt (exchange|conversion)|conversion of|\bgift|estate of|distribut(ed|ion)|transfer(red|s)? (from|to|between|among)|(purchased|acquired|bought) (directly )?from|private(ly)?[- ]negotiated|private (placement|purchase|sale|transaction)|subscription agreement|securities purchase agreement|offering|underwrit/i;

/** Sums a Form 4's open-market buys (code P minus private deals) and sales (code S). */
function trades(xml) {
  const table = blocks(xml, 'nonDerivativeTable')[0] ?? '';
  const rows = [...blocks(table, 'nonDerivativeTransaction'), ...blocks(table, 'nonDerivativeHolding')];
  const notes = Object.fromEntries([...xml.matchAll(/<footnote id=["']([^"']+)["']>([\s\S]*?)<\/footnote>/g)].map((m) => [m[1], m[2]]));
  const holdingsAfter = new Map(); // ownership bucket -> shares held after the last row in that bucket
  const buy = { date: '', shares: 0, value: 0 }, sold = { date: '', value: 0 };
  for (const r of rows) {
    const bucket = `${val(r, 'directOrIndirectOwnership')}|${val(r, 'natureOfOwnership')}`;
    const after = num(val(r, 'sharesOwnedFollowingTransaction'));
    if (!isNaN(after)) holdingsAfter.set(bucket, after);
    const code = val(r, 'transactionCode') + val(r, 'transactionAcquiredDisposedCode');
    if (code !== 'PA' && code !== 'SD') continue;
    const s = num(val(r, 'transactionShares')), p = num(val(r, 'transactionPricePerShare'));
    if (!(s > 0) || !(p > 0)) continue; // price sometimes only in a footnote; can't value it
    const date = val(r, 'transactionDate').slice(0, 10); // some filers append a UTC offset
    if (code === 'SD') { sold.value += s * p; sold.date ||= date; continue; }
    // shortcut: only footnotes on this row are read, not <remarks>; widen if private deals explained only in remarks slip through
    const rowNotes = [...r.matchAll(/<footnoteId id=["']([^"']+)/g)].map((m) => notes[m[1]] ?? '').join(' ');
    if (NOT_OPEN_MARKET.test(rowNotes)) continue;
    buy.shares += s;
    buy.value += s * p;
    buy.date ||= date;
  }
  return { buy, sold, holdingsAfter };
}

const issuer = (xml) => ({ ticker: val(xml, 'issuerTradingSymbol').toUpperCase(), company: val(xml, 'issuerName') });

/** Any insider's Form 4 -> { ticker, company, buy, sold }, for the CEO's track record. */
export function parseTrades(xml) {
  if (val(xml, 'documentType') !== '4') return null;
  const { buy, sold } = trades(xml);
  return { ...issuer(xml), buy: buy.shares ? buy : null, sold: sold.value ? sold : null };
}

/** Returns null unless the filing has a CEO open-market purchase (code P). */
export function parseForm4(xml) {
  if (val(xml, 'documentType') !== '4') return null;
  const ceo = blocks(xml, 'reportingOwner')
    .map((o) => ({ name: val(o, 'rptOwnerName'), cik: Number(val(o, 'rptOwnerCik')), title: `${val(o, 'officerTitle')} ${val(o, 'otherText')}`.trim() }))
    .find((o) => isCeo(o.title));
  if (!ceo) return null;

  const { buy: { date, shares, value }, holdingsAfter } = trades(xml);
  if (!shares) return null;
  // shortcut: growth only counts holdings listed in this filing; shares held elsewhere make it look bigger
  const before = [...holdingsAfter.values()].reduce((a, b) => a + b, 0) - shares;
  return {
    ...issuer(xml),
    ceo: ceo.name,
    ownerCik: ceo.cik,
    title: ceo.title,
    date,
    shares,
    value,
    avgPrice: value / shares,
    growth: before > 0 ? shares / before : Infinity,
  };
}

/** Dynamic threshold: 0.01% of market cap, clamped to $100k–$1M. Unknown cap => $100k. */
export const capThreshold = (marketCap) => Math.min(1e6, Math.max(1e5, (marketCap || 0) * 1e-4));

export const shouldAlert = ({ value, marketCap, growth }) =>
  value >= capThreshold(marketCap) || (growth >= 0.25 && value >= 5e4);

/** Latest dei:EntityCommonStockSharesOutstanding, summed across classes in the same report. */
export function latestSharesOutstanding(concept) {
  const rows = concept?.units?.shares ?? [];
  if (!rows.length) return 0;
  const last = rows.reduce((a, b) => (b.filed > a.filed || (b.filed === a.filed && b.end > a.end) ? b : a));
  return rows.filter((r) => r.accn === last.accn && r.end === last.end).reduce((a, r) => a + r.val, 0);
}

/** Atom feed entries -> [{ accession, issuerCik, url }] for plain Form 4s (no amendments). */
export function parseFeed(atom) {
  const out = new Map();
  for (const e of blocks(atom, 'entry')) {
    if (!/term="4"/.test(e)) continue;
    const accession = e.match(/accession-number=([\d-]+)/)?.[1];
    const issuer = decode(val(e, 'title')).match(/\((\d{10})\) \(Issuer\)/)?.[1];
    if (!accession) continue;
    const item = out.get(accession) ?? { accession, url: e.match(/href="([^"]+)"/)?.[1] };
    if (issuer) item.issuerCik = Number(issuer);
    out.set(accession, item);
  }
  return [...out.values()];
}

const money = (n) => (n >= 1e12 ? `$${(n / 1e12).toFixed(2)}T` : n >= 1e9 ? `$${(n / 1e9).toFixed(1)}B` : n >= 999.5e3 ? `$${(n / 1e6).toFixed(2)}M` : `$${Math.round(n / 1e3)}k`);

export const discordMessage = (a) =>
  `**${a.ticker}** (${a.exchange}) — CEO ${a.ceo} bought **${money(a.value)}** ` +
  `(${a.shares.toLocaleString('en-US')} sh @ $${a.avgPrice.toFixed(2)}) on ${a.date}` +
  `${a.growth === null ? ' · new position' : ` · stake +${Math.round(a.growth * 100)}%`}` +
  `${a.marketCap ? ` · mkt cap ${money(a.marketCap)}` : ''}\n${a.url}`;

const pct = (r) => `${r >= 0 ? '+' : ''}${Math.round(r * 100)}%`;
const total = (xs, key) => xs.reduce((sum, x) => sum + x[key], 0);
const DAY = 864e5;

/** Value today of { ticker, date, shares }, counting splits after the buy day; null without a price. */
function worth({ ticker, date, shares }, quotes) {
  const q = quotes.get(ticker);
  if (!q) return null;
  const factor = Object.values(q.splits ?? {})
    .filter((s) => s.date * 1000 >= Date.parse(date) + DAY)
    .reduce((f, s) => (f * s.numerator) / s.denominator, 1);
  return shares * factor * q.price;
}

/** Track-record lines from a CEO's cached filings ({ a, filed, ticker, company, buy, sold }). */
export function recapText(filings, quotes, today) {
  if (!filings.length) return 'Track record before this buy: no earlier Form 4s found';
  const since = filings.reduce((min, f) => (f.filed < min ? f.filed : min), filings[0].filed);
  const lines = [`Track record before this buy (SEC filings since ${since})`];

  const buys = filings.filter((f) => f.buy).map((f) => ({ ...f.buy, ticker: f.ticker }))
    .map((b) => ({ ...b, now: worth(b, quotes) }))
    .sort((a, b) => b.date.localeCompare(a.date));
  const priced = buys.filter((b) => b.now !== null).map((b) => ({ ...b, ret: b.now / b.value - 1 }));
  if (!buys.length) lines.push('Buys: none in the filings read');
  else {
    const rest = buys.length - priced.length;
    if (!priced.length) lines.push(`Buys: ${buys.length} · no prices found`);
    else {
      const spent = total(priced, 'value'), now = total(priced, 'now');
      lines.push(`Buys: ${priced.length} for ${money(spent)}, worth ${money(now)} today (${pct(now / spent - 1)})` +
        ` · ${priced.filter((b) => b.ret > 0).length} of ${priced.length} up${rest ? ` · ${rest} more without price` : ''}`);
    }
    lines.push('Recent: ' + buys.slice(0, 3).map((b) => `${b.date} ${b.ticker} ${money(b.value)} ${b.now === null ? 'no price' : pct(b.now / b.value - 1)}`).join(' · '));
    if (priced.length >= 2) {
      const [best, worst] = priced.reduce(([hi, lo], b) => [b.ret > hi.ret ? b : hi, b.ret < lo.ret ? b : lo], [priced[0], priced[0]]);
      lines.push(`Best: ${best.date} ${best.ticker} ${pct(best.ret)} · Worst: ${worst.date} ${worst.ticker} ${pct(worst.ret)}`);
    }
  }

  const cutoff = new Date(Date.parse(today) - 365 * DAY).toISOString().slice(0, 10);
  const sold = filings.filter((f) => f.sold && f.sold.date > cutoff && f.sold.date <= today).reduce((sum, f) => sum + f.sold.value, 0);
  lines.push(`Sold in last 12 months: ${sold ? money(sold) : 'none'}`);

  const years = new Map(); // company -> [first year, last year]
  for (const f of filings) {
    if (!f.company) continue;
    const y = f.filed.slice(0, 4), [first, last] = years.get(f.company) ?? [y, y];
    years.set(f.company, [y < first ? y : first, y > last ? y : last]);
  }
  const companies = [...years].sort((a, b) => b[1][1].localeCompare(a[1][1])).slice(0, 4)
    .map(([c, [first, last]]) => `${c} (${first === last ? first : `${first}–${last}`})`);
  if (companies.length) lines.push(`Insider at: ${companies.join(' · ')}`);
  return lines.join('\n');
}

/** One line: every saved alert's buy, valued at today's prices. */
export function portfolioLine(alerts, quotes) {
  const priced = alerts.map((a) => ({ value: a.value, now: worth(a, quotes) })).filter((a) => a.now !== null);
  if (!priced.length) return `All alerts so far: ${alerts.length} buys, no prices found`;
  const spent = total(priced, 'value'), now = total(priced, 'now'), rest = alerts.length - priced.length;
  return `All alerts so far: ${priced.length} buys, ${money(spent)} spent, worth ${money(now)} (${pct(now / spent - 1)})${rest ? ` · ${rest} more without price` : ''}`;
}

// ---------- I/O ----------

const UA = process.env.SEC_USER_AGENT;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function sec(url, as = 'text') {
  await sleep(150); // SEC fair-access limit is 10 req/s
  const res = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res[as]();
}

async function marketCap(cik, price) {
  try {
    const concept = await sec(`https://data.sec.gov/api/xbrl/companyconcept/CIK${String(cik).padStart(10, '0')}/dei/EntityCommonStockSharesOutstanding.json`, 'json');
    return latestSharesOutstanding(concept) * price;
  } catch {
    return 0; // no XBRL data (e.g. new listing) -> falls back to the $100k floor
  }
}

const quoteCache = new Map();

/** Latest price and split history from Yahoo (unofficial, no key); null on any failure. Cached per run. */
export async function quote(ticker) {
  if (!quoteCache.has(ticker)) {
    let q = null;
    try {
      const res = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker.replace(/\./g, '-'))}?range=10y&interval=3mo&events=split`,
        { headers: { 'User-Agent': 'ceo-stock-tracker' } }); // no User-Agent gets a 429
      const r = res.ok ? (await res.json()).chart?.result?.[0] : null;
      if (r?.meta?.regularMarketPrice > 0) q = { price: r.meta.regularMarketPrice, splits: r.events?.splits ?? {} };
    } catch {}
    quoteCache.set(ticker, q);
  }
  return quoteCache.get(ticker);
}

/** The CEO's Form 4s from the last HISTORY_YEARS, parsed and cached in `cache` (data/ceos.json) by owner CIK. */
async function ceoFilings(ownerCik, cache, deadline) {
  const cutoff = new Date(Date.now() - HISTORY_YEARS * 365.25 * DAY).toISOString().slice(0, 10);
  const have = (cache[ownerCik] ??= []);
  const known = new Set(have.map((f) => f.a));
  // shortcut: only filings.recent (the newest ~1000) is read and older pages in filings.files are ignored; enough for 5 years for nearly everyone
  const r = (await sec(`https://data.sec.gov/submissions/CIK${String(ownerCik).padStart(10, '0')}.json`, 'json')).filings.recent;
  const todo = r.accessionNumber.map((a, i) => ({ a, filed: r.filingDate[i], form: r.form[i] }))
    .filter((f) => f.form === '4' && f.filed >= cutoff && !known.has(f.a))
    .sort((x, y) => y.filed.localeCompare(x.filed))
    .slice(0, MAX_HISTORY_FILINGS);
  for (const { a, filed } of todo) {
    if (Date.now() > deadline) break; // the rest is fetched on a later alert
    try {
      const txt = await sec(`https://www.sec.gov/Archives/edgar/data/${ownerCik}/${a.replace(/-/g, '')}/${a}.txt`);
      have.push({ a, filed, ...parseTrades(blocks(txt, 'XML')[0] ?? '') });
    } catch (err) {
      console.error(`history ${a} (stopping, rest retried on the next alert): ${err.message}`);
      break; // a refusal or rate limit usually hits every request that follows
    }
  }
  return have.filter((f) => f.filed >= cutoff);
}

/** Track record of the CEO before this filing, plus the all-alerts line. */
export async function buildRecap(ownerCik, accession, alerts, cache, deadline = RUN_DEADLINE) {
  const filings = ownerCik ? (await ceoFilings(ownerCik, cache, deadline)).filter((f) => f.a !== accession) : [];
  const prices = new Map();
  for (const t of new Set([...filings.filter((f) => f.buy).map((f) => f.ticker), ...alerts.map((a) => a.ticker)])) prices.set(t, t ? await quote(t) : null);
  return `${recapText(filings, prices, new Date().toISOString().slice(0, 10))}\n${portfolioLine(alerts, prices)}`;
}

// The alert must go out even when the recap can't be built.
const safeRecap = (...args) => buildRecap(...args).catch((e) => { console.error(`recap failed: ${e.message}`); return ''; });
const withRecap = (alert, recap) => (discordMessage(alert) + (recap && `\n${recap}`)).slice(0, 2000); // Discord's limit

async function notify(content) {
  const hook = process.env.DISCORD_WEBHOOK_URL;
  if (!hook) return console.log('[dry run]', content);
  const res = await fetch(hook, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'ceo-stock-tracker' },
    body: JSON.stringify({ content }),
  });
  if (!res.ok) throw new Error(`Discord ${res.status}: ${await res.text()}`);
}

const readJson = (file, fallback) => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : fallback);

async function main() {
  if (!UA) throw new Error('Set SEC_USER_AGENT to "Your Name your@email.com" (SEC requires it)');
  const seen = new Set(readJson(SEEN_FILE, []));
  const alerts = readJson(ALERTS_FILE, []);
  const ceos = readJson(CEOS_FILE, {});
  if (process.env.TEST_DISCORD === 'true') {
    if (!process.env.DISCORD_WEBHOOK_URL || !alerts.length) throw new Error('Test needs DISCORD_WEBHOOK_URL and at least one saved alert');
    const a = alerts[0];
    const ownerCik = a.ownerCik ?? parseForm4(blocks(await sec(a.url.replace('-index.htm', '.txt')), 'XML')[0] ?? '')?.ownerCik;
    return notify(withRecap({ ...a, ticker: `TEST ${a.ticker}` }, await safeRecap(ownerCik, a.accession, alerts, ceos)));
  }

  const listed = new Map();
  for (const [cik, name, ticker, exchange] of (await sec('https://www.sec.gov/files/company_tickers_exchange.json', 'json')).data)
    if (EXCHANGES.has(exchange) && !listed.has(cik)) listed.set(cik, { ticker, exchange });

  // Feed is newest-first: page until we reach filings handled last run.
  const filings = new Map();
  for (let page = 0; page < MAX_PAGES; page++) {
    const atom = await sec(`https://www.sec.gov/cgi-bin/browse-edgar?action=getcurrent&type=4&owner=include&count=100&start=${page * 100}&output=atom`);
    const entries = parseFeed(atom);
    for (const f of entries) if (!seen.has(f.accession)) filings.set(f.accession, { ...filings.get(f.accession), ...f });
    if (entries.length === 0 || entries.some((f) => seen.has(f.accession))) break;
  }

  let checked = 0, found = 0;
  for (const f of [...filings.values()].reverse()) {
    const company = listed.get(f.issuerCik);
    if (!f.issuerCik || !company) { seen.add(f.accession); continue; }
    try {
      const nodash = f.accession.replace(/-/g, '');
      const txt = await sec(`https://www.sec.gov/Archives/edgar/data/${f.issuerCik}/${nodash}/${f.accession}.txt`);
      checked++;
      const buy = parseForm4(blocks(txt, 'XML')[0] ?? '');
      if (buy) {
        const cap = await marketCap(f.issuerCik, buy.avgPrice);
        if (shouldAlert({ ...buy, marketCap: cap })) {
          const alert = {
            ...buy, ...company, ticker: buy.ticker || company.ticker,
            growth: isFinite(buy.growth) ? buy.growth : null,
            marketCap: cap, threshold: capThreshold(cap),
            accession: f.accession, url: f.url, alertedAt: new Date().toISOString(),
          };
          // fail the run (after state is saved) so GitHub emails you about a broken webhook
          const recap = await safeRecap(alert.ownerCik, f.accession, [alert, ...alerts], ceos);
          await notify(withRecap(alert, recap)).catch((e) => { process.exitCode = 1; throw e; });
          alerts.unshift(alert);
          found++;
        }
      }
      seen.add(f.accession);
    } catch (err) {
      console.error(`skip ${f.accession} (will retry): ${err.message}`);
    }
  }

  writeFileSync(SEEN_FILE, JSON.stringify([...seen].slice(-5000)));
  writeFileSync(ALERTS_FILE, JSON.stringify(alerts.slice(0, 500), null, 1));
  writeFileSync(CEOS_FILE, JSON.stringify(ceos)); // shortcut: grows with every new CEO; prune to CEOs in alerts.json if it passes a few MB
  console.log(`new filings: ${filings.size}, Nasdaq/NYSE checked: ${checked}, alerts: ${found}`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((e) => { console.error(e); process.exit(1); });
