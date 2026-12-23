# CEO track-record recap in Discord alerts — design

## Intent
When an alert comes in, the user wants to judge whether this CEO's buys tend to pay off, without opening a website. So each Discord alert gets a short recap of the CEO's insider trading and how their buys have done since. No new pages, nothing new to host.

## Goals
- Each alert adds: buys in the last 5 years (count, spent, worth today, % return, how many are up), the 3 most recent buys with return, best and worst buy, total sold in the last 12 months, and the companies they've been an insider at, with years.
- A last line on every alert: all alerts so far, amount spent vs worth today.
- Buys count at any company, including ones below the alert threshold.

## Non-goals
- Web profile pages. Bios, schooling or careers outside SEC filings (wrong-person risk with common names).
- Dividends in the returns (price change only; splits are handled by using split-adjusted prices).
- A separate weekly digest message.

## Anti-goals
- A recap failure must never stop or delay the alert itself: send the alert without the recap and log the error.
- Never resend old alerts or break the 15-minute run (10-minute job limit).

## Approaches considered
1. **Recap in the Discord alert, computed by the existing job** (picked). No hosting, matches how the user reads alerts.
2. Profile pages on the existing GitHub Pages site. The user preferred not to have pages.
3. Recap from only the alerts this tracker has saved. Rejected: a CEO's first alert would have no history.

## How it works (decided)
- History source: the CEO's own SEC filing list (`data.sec.gov/submissions/CIK<owner>.json`), then each Form 4 in the last 5 years, parsed for open-market buys (code P, same private-deal filter) and sales (code S). The owner's SEC id comes from the alerted filing.
- Prices: Yahoo's free daily chart endpoint, from the job. Return = latest close vs price paid, using split-adjusted closes. A buy with no price (delisted, taken over) is listed but left out of the return.
- Cache each CEO's parsed history in `data/`, so a repeat buyer only needs their new filings.
- Overall line: computed from `docs/alerts.json` with today's prices.

## Constraints
- SEC fair access (10 requests a second, the job already throttles). Prolific filers have hundreds of filings (Cannon-Brookes: 912 in all), so the first pull per CEO is capped. Builder picks the cap and leaves a `shortcut:` comment.
- Discord message limit 2,000 characters.
- No dependencies; Node only. Yahoo's endpoint is unofficial and may break, which must fail soft.

## Left to the builder
Message wording and layout (the user saw a sample and approved it), cache file format, filing cap, how "insider at" years are derived.
