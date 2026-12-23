# CEO Track-Record Recap Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every Discord alert carries a recap of the CEO's insider buys and sales over the last 5 years, how the buys have done since, and a total for all alerts so far.

**Architecture:** All in `tracker.mjs`, following its existing split: pure, tested functions at the top, I/O below. The job pulls the CEO's SEC filing list, parses each Form 4, caches the parsed results in `data/ceos.json`, fetches current prices from Yahoo, and appends the recap text to the alert. If the recap fails, the alert goes out without it.

**Tech Stack:** Node 18+ (Actions uses 22), no dependencies, `node:test`.

**Spec:** `design/2026-12-23-ceo-recap-design.md`

## Global Constraints

- No dependencies. Keep the one-file layout of `tracker.mjs`.
- SEC requests go through the existing `sec()` helper (throttled, sends `SEC_USER_AGENT`).
- Yahoo: `https://query1.finance.yahoo.com/v8/finance/chart/<T>?range=10y&interval=3mo&events=split`, header `User-Agent: ceo-stock-tracker` (no UA gets 429). Latest price is `chart.result[0].meta.regularMarketPrice`; splits are `chart.result[0].events.splits`, an object of `{ date: <unix seconds>, numerator, denominator }`. Unknown ticker gives 404. Use `-` for `.` in tickers (BRK.B to BRK-B).
- History window: Form 4s filed in the last 5 years. At most 150 new filings fetched per CEO per run (`MAX_HISTORY_FILINGS`), newest first, with a `shortcut:` comment. Later alerts fill in older filings from the cache.
- Discord content limit 2,000 characters: slice the final content to 2000.
- Money uses the existing `money()`. Percent is `${r >= 0 ? '+' : ''}${Math.round(r * 100)}%`.
- A recap failure never blocks an alert, and never fails the run.

## Review Focus

1. Yahoo blocks, rate-limits or 404s a ticker: those buys show `no price` and the alert still sends (Task 2 test with a `null` quote; Task 3 `quote()` returns `null` on any error).
2. SEC filing list or a filing fetch fails: the alert goes out without a recap, or with the filings that did load (Task 3 catch, smoke run with a generic client name, which SEC's archive refuses).
3. First-time filer with no earlier Form 4s: one plain line, not an empty block (Task 2 test).
4. Stock split between the buy and today: return uses split-adjusted shares, not a fake +900% (Task 2 test).
5. CEO who has been an insider at many companies: list capped at 4, content capped at 2000 (Task 2 test).

---

### Task 1: Parse every buy and sale in a Form 4, and keep the CEO's SEC id

**Files:**
- Modify: `tracker.mjs`
- Test: `tracker.test.mjs`

**Interfaces:**
- Produces: `parseTrades(xml: string) -> { ticker: string, company: string, buy: { date, shares, value } | null, sold: { date, value } | null } | null`. Null when `documentType` is not `4`. Any insider role. `buy` sums code P / A rows that pass `NOT_OPEN_MARKET` and have shares and price above 0 (the same rule `parseForm4` uses, moved into one shared helper so the filter lives in one place); `date` is the first such row's date. `sold` sums code S / D rows with shares and price above 0, `value = shares × price`.
- Produces: `parseForm4(xml)` result gains `ownerCik: number` (the CEO owner's `rptOwnerCik`). Everything else unchanged.

- [ ] **Step 1: Write the failing tests.** In the `form4()` fixture add `<rptOwnerCik>0001234567</rptOwnerCik>` inside `<reportingOwnerId>`. Add:

```js
test('parseTrades: buys and sales for any insider role', () => {
  const r = parseTrades(form4('Director', tx('P', 1000, 50, 11000) + tx('P', 1000, 60, 12000) + tx('S', 500, 55, 11500, 'D') + tx('A', 999, 0, 12499)));
  assert.deepEqual(r, { ticker: 'ACME', company: 'Acme & Co', buy: { date: '2026-12-08', shares: 2000, value: 110000 }, sold: { date: '2026-12-08', value: 27500 } });
  assert.deepEqual(parseTrades(form4('CFO', tx('A', 999, 0, 12499))), { ticker: 'ACME', company: 'Acme & Co', buy: null, sold: null });
  assert.equal(parseTrades('<ownershipDocument><documentType>3</documentType></ownershipDocument>'), null);
});

test('parseForm4 returns the CEO owner SEC id', () => {
  assert.equal(parseForm4(form4('CEO', tx('P', 1000, 50, 11000))).ownerCik, 1234567);
});
```

and inside the existing footnote test: `assert.equal(parseTrades(withNote('Teebank Family Limited Partnership delivered 1,015,215 shares to the JST Sub Trust at $77.78 per share in satisfaction and purchase of certain intra-family promissory notes.')).buy, null);`

- [ ] **Step 2: Run `node --test`.** Expected: the new tests fail (`parseTrades` is not exported, `ownerCik` undefined); old tests pass.
- [ ] **Step 3: Implement** `parseTrades` and `ownerCik` in `tracker.mjs` as in Interfaces.
- [ ] **Step 4: Run `node --test`.** Expected: all pass.
- [ ] **Step 5: Commit** `tracker.mjs tracker.test.mjs`: "Parse all buys and sales per Form 4; keep CEO SEC id".

### Task 2: Recap and portfolio text

**Files:**
- Modify: `tracker.mjs`
- Test: `tracker.test.mjs`

**Interfaces:**
- Consumes: cached filing entries, the shape Task 3 stores: `{ a: accession, filed: 'YYYY-MM-DD', ticker, company, buy, sold }` (the `parseTrades` fields; entries whose parse was null have only `a` and `filed`).
- Consumes: `quotes: Map<ticker, { price: number, splits: object } | null>`.
- Produces: `recapText(filings, quotes, today: 'YYYY-MM-DD') -> string` and `portfolioLine(alerts, quotes) -> string`, where `alerts` items have `{ ticker, date, shares, value }`.

Rules: a buy is worth `shares × splitFactor × price`, where splitFactor multiplies `numerator / denominator` of every split whose `date` falls after the buy date. A buy without a quote is unpriced. Totals and the return use priced buys only. "Sold in last 12 months" sums `sold.value` where `sold.date` is within 365 days before `today`. "Insider at" groups filings by company, giving the years of the first and last filing, latest first, at most 4. Best/Worst only shows with 2 or more priced buys. Recent shows the 3 newest buys.

- [ ] **Step 1: Write the failing tests.**

```js
const quotes = new Map([
  ['ACME', { price: 12, splits: {} }],
  ['SPLT', { price: 20, splits: { s: { date: Date.parse('2025-01-01') / 1000, numerator: 2, denominator: 1 } } }],
  ['GONE', null],
]);
const filings = [
  { a: '1', filed: '2026-11-03', ticker: 'ACME', company: 'Acme & Co', buy: { date: '2026-11-02', shares: 100000, value: 1e6 }, sold: null },
  { a: '2', filed: '2024-06-02', ticker: 'SPLT', company: 'Split Inc', buy: { date: '2024-06-01', shares: 10000, value: 5e5 }, sold: null },
  { a: '3', filed: '2023-01-06', ticker: 'GONE', company: 'Gone Corp', buy: { date: '2023-01-05', shares: 1, value: 2e5 }, sold: null },
  { a: '4', filed: '2026-03-01', ticker: 'ACME', company: 'Acme & Co', buy: null, sold: { date: '2026-02-27', value: 3e6 } },
  { a: '5', filed: '2025-01-15', ticker: 'ACME', company: 'Acme & Co', buy: null, sold: { date: '2025-01-14', value: 9e6 } },
];

test('recap: returns with splits, unpriced buys, sales window, companies', () => {
  assert.equal(recapText(filings, quotes, '2026-12-23'), [
    'Track record before this buy (SEC filings since 2023-01-06)',
    'Buys: 2 for $1.50M, worth $1.60M today (+7%) · 1 of 2 up · 1 more without price',
    'Recent: 2026-11-02 ACME $1.00M +20% · 2024-06-01 SPLT $500k -20% · 2023-01-05 GONE $200k no price',
    'Best: 2026-11-02 ACME +20% · Worst: 2024-06-01 SPLT -20%',
    'Sold in last 12 months: $3.00M',
    'Insider at: Acme & Co (2025–2026) · Split Inc (2024) · Gone Corp (2023)',
  ].join('\n'));
});

test('recap: first-time filer and long company lists', () => {
  assert.equal(recapText([], quotes, '2026-12-23'), 'Track record before this buy: no earlier Form 4s found');
  const many = ['A', 'B', 'C', 'D', 'E', 'F'].map((c, i) => ({ a: c, filed: `202${i}-01-01`, ticker: c, company: `${c} Inc` }));
  assert.match(recapText(many, quotes, '2026-12-23'), /Insider at: F Inc \(2025\) · E Inc \(2024\) · D Inc \(2023\) · C Inc \(2022\)$/);
  assert.match(recapText(many, quotes, '2026-12-23'), /Buys: none in the filings read\nSold in last 12 months: none/);
});

test('portfolio line for all alerts', () => {
  assert.equal(portfolioLine([{ ticker: 'ACME', date: '2026-12-01', shares: 1000, value: 10000 }, { ticker: 'GONE', date: '2026-12-02', shares: 1, value: 5e5 }], quotes),
    'All alerts so far: 1 buys, $10k spent, worth $12k (+20%) · 1 more without price');
});
```

- [ ] **Step 2: Run `node --test`.** Expected: the three new tests fail (not exported).
- [ ] **Step 3: Implement** `recapText` and `portfolioLine` in the pure section of `tracker.mjs`, with a shared unexported `worth(buy, quotes)` helper. When no filing has a priced buy but some have buys, the Buys line is `Buys: N · no prices found`.
- [ ] **Step 4: Run `node --test`.** Expected: all pass.
- [ ] **Step 5: Commit** `tracker.mjs tracker.test.mjs`: "Add recap and portfolio text".

### Task 3: Fetch history and prices, send the recap with each alert

**Files:**
- Modify: `tracker.mjs`, `.github/workflows/tracker.yml`, `README.md`

**Interfaces:**
- Consumes: `parseTrades`, `parseForm4().ownerCik` (Task 1), `recapText`, `portfolioLine` (Task 2).
- Produces (exported for the smoke check): `quote(ticker) -> Promise<{ price, splits } | null>`, memoized per run, `null` on any error or missing price. `buildRecap(ownerCik: number, accession: string, alerts: object[], cache: object) -> Promise<string>`.

- [ ] **Step 1: Implement** in the I/O section:
  - `ceoFilings(ownerCik, cache)`: `cache` is the parsed `data/ceos.json`, keyed by owner CIK string → array of filing entries. Read `https://data.sec.gov/submissions/CIK<10-digit>.json` via `sec()`. Take rows of `filings.recent` with `form === '4'`, filed in the last 5 years and not yet in the cache, newest first, at most `MAX_HISTORY_FILINGS = 150`. Fetch each from `https://www.sec.gov/Archives/edgar/data/<ownerCik>/<accession without dashes>/<accession>.txt`, parse with `parseTrades(blocks(txt, 'XML')[0] ?? '')`, store `{ a, filed, ...parsed }`. Skip a filing whose fetch fails (it retries next time). Return the CEO's entries filed in the last 5 years. Only `recent` is read: add a `shortcut:` comment that older pages in `filings.files` are ignored.
  - `buildRecap`: drop the alert's own accession from the filings, fetch quotes for every ticker in the remaining buys and in `alerts`, and return `recapText(...) + '\n' + portfolioLine(alerts, quotes)`.
  - `notify(content: string)`: takes the finished text instead of the alert.
  - `main`: load `data/ceos.json` (`{}` if missing). On an alert, set `ownerCik` on the alert. Build the recap with `[alert, ...alerts]`; on error log `recap failed: <message>` and use `''`. Send `(discordMessage(alert) + (recap && '\n' + recap)).slice(0, 2000)`. Write `data/ceos.json` compactly next to the other state files, with a `shortcut:` comment that it grows with every new CEO (prune to CEOs in `alerts.json` if it passes a few MB).
  - `TEST_DISCORD` mode: fetch the newest saved alert's filing (`url` with `-index.htm` replaced by `.txt`), take `ownerCik` from `parseForm4`, and send that alert with its recap, so the existing test checkbox exercises the whole path.
  - Workflow "Save state": `git add data docs/alerts.json`.
  - README "How it works": one step on the recap (what it shows, the 5-year window and 150-filing cap, Yahoo prices are price-only and unofficial).
- [ ] **Step 2: Run `node --test`.** Expected: all pass.
- [ ] **Step 3: Smoke check with a generic client name.** Run `SEC_USER_AGENT="ceo-stock-tracker local-test" node -e "import('./tracker.mjs').then(async (t) => { console.log(await t.quote('NVDA'), await t.quote('NOTATICKERX')); console.log(await t.buildRecap(1666120, 'x', JSON.parse(require('fs').readFileSync('docs/alerts.json')), {})); })"`. Expected: NVDA returns a price and its 2024 10:1 split; NOTATICKERX returns `null`; the recap prints without throwing. SEC's archive refuses a generic client name (403), so it reads "no earlier Form 4s found" plus a real portfolio line. That is the SEC-failure path from Review Focus 2.
- [ ] **Step 4: Commit** `tracker.mjs .github/workflows/tracker.yml README.md`: "Send CEO track-record recap with each alert".
- [ ] **Step 5: Live check (needs the user's OK to push, because pushing changes the live tracker).** Push, then run the workflow with "Only send the newest saved alert to Discord" ticked. Expected: Discord shows the TEST alert with a filled-in track record and the portfolio line.
