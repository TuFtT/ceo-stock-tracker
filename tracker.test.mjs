import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseForm4, parseTrades, recapText, portfolioLine, buildRecap, shouldAlert, capThreshold, isCeo, latestSharesOutstanding, parseFeed } from './tracker.mjs';

const tx = (code, shares, price, after, ad = 'A', nature = 'D') => `
  <nonDerivativeTransaction>
    <transactionDate><value>2026-12-08</value></transactionDate>
    <transactionCoding><transactionCode>${code}</transactionCode></transactionCoding>
    <transactionAmounts>
      <transactionShares><value>${shares}</value></transactionShares>
      <transactionPricePerShare><value>${price}</value></transactionPricePerShare>
      <transactionAcquiredDisposedCode><value>${ad}</value></transactionAcquiredDisposedCode>
    </transactionAmounts>
    <postTransactionAmounts><sharesOwnedFollowingTransaction><value>${after}</value></sharesOwnedFollowingTransaction></postTransactionAmounts>
    <ownershipNature><directOrIndirectOwnership><value>${nature}</value></directOrIndirectOwnership></ownershipNature>
  </nonDerivativeTransaction>`;

const form4 = (title, rows) => `<ownershipDocument><documentType>4</documentType>
  <issuer><issuerCik>0000000001</issuerCik><issuerName>Acme &amp; Co</issuerName><issuerTradingSymbol>acme</issuerTradingSymbol></issuer>
  <reportingOwner><reportingOwnerId><rptOwnerCik>0001234567</rptOwnerCik><rptOwnerName>Doe Jane</rptOwnerName></reportingOwnerId>
    <reportingOwnerRelationship><isOfficer>1</isOfficer><officerTitle>${title}</officerTitle><otherText></otherText></reportingOwnerRelationship>
  </reportingOwner>
  <nonDerivativeTable>${rows}
    <nonDerivativeHolding><postTransactionAmounts><sharesOwnedFollowingTransaction><value>5000</value></sharesOwnedFollowingTransaction></postTransactionAmounts>
      <ownershipNature><directOrIndirectOwnership><value>I</value></directOrIndirectOwnership><natureOfOwnership><value>By Trust</value></natureOfOwnership></ownershipNature></nonDerivativeHolding>
  </nonDerivativeTable></ownershipDocument>`;

test('CEO detection', () => {
  for (const t of ['CEO', 'President & CEO', 'Chief Executive Officer', 'Co-C.E.O.', 'Chairman and Chief  Executive']) assert.ok(isCeo(t), t);
  for (const t of ['CFO', 'EVP, CLO, CORP. SEC.', 'Chief Financial Officer', 'Director']) assert.ok(!isCeo(t), t);
});

test('sums CEO open-market buys, ignores sales and grants, computes stake growth', () => {
  const r = parseForm4(form4('President and CEO', tx('P', 1000, 50, 11000) + tx('P', 1000, 60, 12000) + tx('S', 500, 55, 11500, 'D') + tx('A', 999, 0, 12499)));
  assert.equal(r.ticker, 'ACME');
  assert.equal(r.company, 'Acme & Co');
  assert.equal(r.shares, 2000);
  assert.equal(r.value, 110000);
  assert.equal(r.avgPrice, 55);
  // holdings after: direct 12499 + trust 5000 = 17499; before = 17499 - 2000
  assert.equal(r.growth, 2000 / 15499);
});

test('ignores non-CEOs and filings without purchases', () => {
  assert.equal(parseForm4(form4('CFO', tx('P', 1000, 50, 11000))), null);
  assert.equal(parseForm4(form4('CEO', tx('S', 1000, 50, 11000, 'D'))), null);
  assert.equal(parseForm4(form4('CEO', tx('P', 1000, '', 11000))), null); // no price
});

test('skips code-P rows whose footnotes show a private or family deal', () => {
  const withNote = (note) => form4('CEO', tx('P', 1000, 50, 11000).replace('</transactionShares>', '<footnoteId id="F1"/></transactionShares>'))
    .replace('</ownershipDocument>', `<footnotes><footnote id="F1">${note}</footnote></footnotes></ownershipDocument>`);
  // real filings: RBCAA trust transfer, COSM debt swap
  assert.equal(parseForm4(withNote('Teebank Family Limited Partnership delivered 1,015,215 shares to the JST Sub Trust at $77.78 per share in satisfaction and purchase of certain intra-family promissory notes.')), null);
  assert.equal(parseForm4(withNote('Pursuant to a debt exchange agreement by and between Grigorios Siokas, the Company&apos;s CEO and the Company')), null);
  assert.equal(parseForm4(withNote('Shares purchased from the Reporting Person&apos;s spouse in a private transaction.')), null);
  assert.equal(parseTrades(withNote('Teebank Family Limited Partnership delivered 1,015,215 shares to the JST Sub Trust at $77.78 per share in satisfaction and purchase of certain intra-family promissory notes.')).buy, null);
  // real open-market buys must survive
  assert.ok(parseForm4(withNote('The price reported in Column 4 is a weighted average purchase price. These shares were purchased in multiple open market transactions.')));
  assert.ok(parseForm4(withNote('Shares are held by CBC Co Pty Limited as trustee for the Cannon-Brookes Head Trust.')));
  assert.ok(parseForm4(withNote('This transaction was effected pursuant to a Rule 10b5-1 trading plan.')));
});

test('parseTrades: buys and sales for any insider role', () => {
  const r = parseTrades(form4('Director', tx('P', 1000, 50, 11000) + tx('P', 1000, 60, 12000) + tx('S', 500, 55, 11500, 'D') + tx('A', 999, 0, 12499)));
  assert.deepEqual(r, { ticker: 'ACME', company: 'Acme & Co', buy: { date: '2026-12-08', shares: 2000, value: 110000 }, sold: { date: '2026-12-08', value: 27500 } });
  assert.deepEqual(parseTrades(form4('CFO', tx('A', 999, 0, 12499))), { ticker: 'ACME', company: 'Acme & Co', buy: null, sold: null });
  assert.equal(parseTrades('<ownershipDocument><documentType>3</documentType></ownershipDocument>'), null);
});

test('parseForm4 returns the CEO owner SEC id', () => {
  assert.equal(parseForm4(form4('CEO', tx('P', 1000, 50, 11000))).ownerCik, 1234567);
});

test('dynamic threshold', () => {
  assert.equal(capThreshold(0), 1e5);
  assert.equal(capThreshold(5e8), 1e5);
  assert.equal(capThreshold(3e9), 3e5);
  assert.equal(capThreshold(3e12), 1e6);
  assert.ok(shouldAlert({ value: 3e5, marketCap: 3e9, growth: 0.01 }));
  assert.ok(!shouldAlert({ value: 2.9e5, marketCap: 3e9, growth: 0.01 }));
  assert.ok(shouldAlert({ value: 6e4, marketCap: 3e12, growth: 0.3 })); // big stake increase
  assert.ok(!shouldAlert({ value: 4e4, marketCap: 3e12, growth: 5 })); // too small regardless
});

test('shares outstanding: latest report, summed across classes', () => {
  assert.equal(latestSharesOutstanding({ units: { shares: [
    { end: '2026-04-01', val: 10, accn: 'a', filed: '2026-04-10' },
    { end: '2026-07-01', val: 20, accn: 'b', filed: '2026-07-10' },
    { end: '2026-07-01', val: 5, accn: 'b', filed: '2026-07-10' },
  ] } }), 25);
  assert.equal(latestSharesOutstanding({}), 0);
});

test('feed parsing keeps Form 4s and finds the issuer', () => {
  const entry = (title, term, acc) => `<entry><title>${title}</title><link rel="alternate" href="https://x/${acc}-index.htm"/><category term="${term}"/><id>urn:tag:sec.gov,2008:accession-number=${acc}</id></entry>`;
  const feed = entry('4 - Doe Jane (0001599418) (Reporting)', '4', '0001-26-1') + entry('4 - Acme Inc (0001588978) (Issuer)', '4', '0001-26-1')
    + entry('497K - Fund (0000890540) (Filer)', '497K', '0002-26-2') + entry('4/A - Acme (0001588978) (Issuer)', '4/A', '0003-26-3');
  assert.deepEqual(parseFeed(feed), [{ accession: '0001-26-1', url: 'https://x/0001-26-1-index.htm', issuerCik: 1588978 }]);
});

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

test('history pull stops at the run deadline, so a long run never times out and skips saving state', async () => {
  const realFetch = globalThis.fetch, urls = [];
  globalThis.fetch = async (url) => {
    urls.push(url);
    return { ok: true, text: async () => '', json: async () => ({ filings: { recent: { accessionNumber: ['0001-26-1'], filingDate: [new Date().toISOString().slice(0, 10)], form: ['4'] } } }) };
  };
  try {
    const cache = {};
    await buildRecap(42, 'x', [], cache, Date.now() - 1);
    assert.deepEqual(urls, ['https://data.sec.gov/submissions/CIK0000000042.json']); // no filing fetches past the deadline
    await buildRecap(42, 'x', [], cache, Date.now() + 60e3);
    assert.equal(cache[42].length, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});
