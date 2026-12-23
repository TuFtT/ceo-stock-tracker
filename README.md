# CEO Stock Tracker

Sends a Discord alert when the CEO of a Nasdaq or NYSE company buys a meaningful amount of their own company's stock on the open market.

## How it works

Every 15 minutes a GitHub Action runs `tracker.mjs`, which:

1. Reads the SEC EDGAR feed of new Form 4 filings. Insiders must file a Form 4 within 2 business days of trading.
2. Keeps only filings from companies the SEC lists on Nasdaq or NYSE.
3. Keeps only open-market purchases (transaction code `P`) by a filer whose title contains CEO or Chief Executive. Grants, option exercises, gifts and sales are ignored. Code `P` also covers private purchases, so a purchase is dropped when its footnotes describe one: a transfer between family trusts or partnerships, a debt-for-shares swap, or shares bought directly from the company or in an offering (`NOT_OPEN_MARKET` in `tracker.mjs`).
4. Sends an alert if **either** rule is met:
   - the value is at least **0.01% of market cap**, but no less than $100k and no more than $1M. Market cap is shares outstanding (from SEC XBRL data) × the purchase price. If market cap is unknown, the $100k floor applies.
   - the purchase grows the CEO's holdings by **25% or more** and is worth at least $50k.
5. Adds a track record of the CEO to the alert:
   - their open-market buys and sales at any company over the last 5 years, from their own Form 4s, including buys below the alert threshold
   - each buy's return: today's price against the price paid, adjusted for stock splits but not dividends. Prices come from Yahoo's free chart endpoint, which is unofficial and may stop working.
   - the companies they've been an insider at, and a last line totalling every saved alert at today's prices

   A CEO's first recap reads at most their newest 150 Form 4s. Parsed filings are cached in `data/ceos.json`, so later alerts only fetch new filings and fill in older ones. If the recap can't be built, the alert goes out without it.
6. Posts each alert to Discord, adds it to `docs/alerts.json` (shown on the GitHub Pages site), and records the filing in `data/seen.json` so it is never sent twice.

The threshold numbers are in `capThreshold` and `shouldAlert` in `tracker.mjs`.

## Setup

1. Create the Discord webhook: in your Discord server, go to Server Settings → Integrations → Webhooks → New Webhook, then copy the URL.
2. In the GitHub repo, go to Settings → Secrets and variables → Actions and add two secrets:
   - `DISCORD_WEBHOOK_URL`: the webhook URL.
   - `SEC_USER_AGENT`: your name and email, for example `Jane Doe jane@example.com`. The SEC requires every automated request to identify its sender.
3. Settings → Pages: deploy from branch `main`, folder `/docs`.
4. Actions tab → "CEO purchase tracker" → Run workflow, to check that it works. Tick "Only send the newest saved alert to Discord" to test the webhook and the track record. The test message's ticker starts with TEST.

If a Discord send fails, the run is marked failed, so GitHub emails you.

## Run locally

```sh
node --test                                                    # self-check
SEC_USER_AGENT="Your Name you@example.com" node tracker.mjs    # without DISCORD_WEBHOOK_URL, alerts print instead of sending
```

No dependencies. Needs Node 18 or later.
