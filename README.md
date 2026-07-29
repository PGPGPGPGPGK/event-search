# Event Discovery Bot

Finds business events (conferences, networking, trade fairs) in your target
regions, researches which companies are likely attending via Apollo.io,
generates sales talking points with Claude, and writes everything to a
Google Sheet. Comes with a single-file HTML dashboard to browse the results.

Originally built to find HR/L&D events in the DACH region for a B2B sales
pipeline — but every keyword, region, and pitch is configurable, so you can
point it at any industry or geography.

## How it works

```
bot.js
 ├─ searches Eventbrite (API or public pages), RSS feeds, and ICS calendar feeds
 │  using your keywords × regions from config.js
 ├─ deduplicates against rows already in the Google Sheet
 ├─ looks up companies attending via Apollo.io (optional)
 ├─ asks Claude (Haiku) for 3-5 talking points per event,
 │  with a hard spend cap (default $5 — it stops itself)
 └─ appends new rows to your Google Sheet

dashboard.html  ← static page that reads the same Sheet (read-only API key)
dedup.js        ← one-off cleaner: removes duplicate rows from the Sheet
```

## Quick start (after forking)

```bash
npm install

# 1. Your keys
cp .env.example .env            # then fill it in — see "Setup" below

# 2. Your bot config (keywords, regions, YOUR company pitch, YOUR sheet ID)
cp config.example.js config.js  # then edit every REPLACE ME

# 3. Run
node bot.js
```

`config.js` and `.env` are gitignored — your keys, Sheet ID, and company
pitch never end up in a commit.

## Setup

### 1. Google Sheets OAuth (required)

1. Go to [console.cloud.google.com](https://console.cloud.google.com)
2. Create a project → enable the **Google Sheets API**
3. Credentials → Create Credentials → **OAuth 2.0 Client ID** → Desktop App
4. Download the JSON → save as `credentials/oauth_credentials.json`
5. Create a Google Sheet with a tab named `Events` (or change `sheetTab` in
   config.js) and put its ID in `config.js` → `sheetId`
   (the ID is the long string in the Sheet URL:
   `docs.google.com/spreadsheets/d/<THIS PART>/edit`)

The first run opens a browser tab for consent; the token is saved to
`credentials/token.json` and you won't be prompted again. The whole
`credentials/` folder is gitignored.

### 2. Claude API key (required for talking points)

[console.anthropic.com](https://console.anthropic.com) → API Keys → add to
`ANTHROPIC_API_KEY` in `.env`. The bot uses Haiku (the cheapest model) and
stops automatically at the spend limit set in `config.js`
(`claudeSpendLimitUSD`, default $5).

### 3. Apollo.io API key (optional, recommended)

[app.apollo.io](https://app.apollo.io) → Settings → API Keys → add to
`APOLLO_API_KEY` in `.env`. Free tier gives 50 requests/day — enough for
~50 events per run. Without it, the "Companies Attending" column stays empty.

### 4. Eventbrite token (optional, improves results)

[eventbrite.com/platform/api](https://www.eventbrite.com/platform/api) →
create a free app → copy the **Private Token** into `EVENTBRITE_TOKEN` in
`.env`. Without it the bot falls back to scraping public Eventbrite pages,
which is less reliable.

## Customizing for your business

Everything lives in `config.js`:

| Setting | What to change |
|---|---|
| `sheetId` / `sheetTab` | your Google Sheet |
| `keywords` | search terms in any language(s) for your industry |
| `regions` | countries/cities to search |
| `calendarFeeds` | ICS calendar URLs of industry associations |
| `company.name/pitch/icp/usp` | **your** company — this drives the talking points Claude writes |
| `claudeSpendLimitUSD` | hard budget cap per lifetime of the log |

RSS sources can be added directly in `bot.js` → `fetchRSSFeeds()`.

## Dashboard

A single static HTML file that reads the Sheet client-side:

```bash
cp dashboard.config.example.js dashboard.config.js  # fill in Sheet ID + API key
```

1. Create a **read-only API key** in Google Cloud Console (restrict it to the
   Sheets API) and put it in `dashboard.config.js`
2. Set the Sheet to "Anyone with link can view"
3. Open `dashboard.html` in a browser — filter by fee type, search, refresh

To host it, upload `dashboard.html` + `dashboard.config.js` to any static
web host.

## Sheet columns

| Column | Filled by |
|---|---|
| Event Name / Location / Date / Time / Event Type | bot (from source) |
| Fee Status / Fee Details | bot (Free / Paid / Unknown) |
| Companies Attending | Apollo lookup |
| Talking Points | Claude |
| Your Decision | you — mark Yes/No as you triage |
| Event URL | bot |

## Notes

- Re-running is safe: events already in the Sheet are skipped.
- `dedup.js` cleans up duplicates if they ever sneak in: `node dedup.js`
- No scheduler included — run on demand, or wire it to cron/Task Scheduler.
