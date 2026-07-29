// bot.js — SavvySpeak Event Discovery Bot
// Usage: node bot.js
// Discovers DACH events → researches companies via Apollo → generates talking points → writes to Sheet

require('dotenv').config();
const axios       = require('axios');
const cheerio     = require('cheerio');
const RssParser   = require('rss-parser');
const Anthropic   = require('@anthropic-ai/sdk');
const { google }  = require('googleapis');
const fs          = require('fs');
const path        = require('path');
const readline    = require('readline');
const cfg         = require('./config');

// ── Spend tracker ────────────────────────────────────────────────────────────
const spend = { inputTokens: 0, outputTokens: 0 };
function spentUSD() {
  return (spend.inputTokens / 1e6) * cfg.claudePricing.inputPer1M
       + (spend.outputTokens / 1e6) * cfg.claudePricing.outputPer1M;
}
function trackTokens(usage) {
  if (!usage) return;
  spend.inputTokens  += usage.input_tokens  || 0;
  spend.outputTokens += usage.output_tokens || 0;
}

// ── Google Sheets auth (OAuth 2.0, token cached) ─────────────────────────────
const SCOPES = ['https://www.googleapis.com/auth/spreadsheets'];

async function getOAuthClient() {
  const credsPath = process.env.GOOGLE_OAUTH_CREDENTIALS;
  if (!credsPath || !fs.existsSync(credsPath)) {
    console.error('\n❌  Google OAuth credentials not found.');
    console.error('    1. Go to console.cloud.google.com → APIs & Services → Credentials');
    console.error('    2. Create OAuth 2.0 Client ID (Desktop App)');
    console.error('    3. Download JSON → save as ' + (credsPath || './credentials/oauth_credentials.json'));
    process.exit(1);
  }
  const creds = JSON.parse(fs.readFileSync(credsPath));
  const { client_secret, client_id, redirect_uris } = creds.installed || creds.web;
  const oAuth2 = new google.auth.OAuth2(client_id, client_secret, 'urn:ietf:wg:oauth:2.0:oob');

  const tokenPath = process.env.GOOGLE_TOKEN_PATH || './credentials/token.json';
  if (fs.existsSync(tokenPath)) {
    oAuth2.setCredentials(JSON.parse(fs.readFileSync(tokenPath)));
    return oAuth2;
  }

  // First run: open browser, user copies the code
  const authUrl = oAuth2.generateAuthUrl({ access_type: 'offline', scope: SCOPES });
  console.log('\n🔐  First-time Google auth required.');
  console.log('    Open this URL in your browser:\n');
  console.log('   ', authUrl);
  console.log('\n    After approving, Google will show you a code. Copy it and paste here.\n');

  const { exec } = require('child_process');
  exec('start "" "' + authUrl + '"');

  const code = await new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question('    Paste the code here: ', ans => { rl.close(); resolve(ans.trim()); });
  });

  const { tokens } = await oAuth2.getToken(code);
  oAuth2.setCredentials(tokens);
  fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
  fs.writeFileSync(tokenPath, JSON.stringify(tokens));
  console.log('    ✅  Token saved to', tokenPath);
  return oAuth2;
}

// ── Load existing Sheet rows (to deduplicate) ─────────────────────────────────
async function ensureSheetTab(sheets) {
  const meta = await sheets.spreadsheets.get({ spreadsheetId: cfg.sheetId });
  const exists = meta.data.sheets.some(s => s.properties.title === cfg.sheetTab);
  if (!exists) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: cfg.sheetId,
      requestBody: { requests: [{ addSheet: { properties: { title: cfg.sheetTab } } }] },
    });
    console.log(`  ✅  Created Sheet tab "${cfg.sheetTab}"`);
  }
}

async function loadExistingEvents(sheets) {
  try {
    await ensureSheetTab(sheets);
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: cfg.sheetId,
      range: `${cfg.sheetTab}!A:A`,
    });
    const rows = res.data.values || [];
    return new Set(rows.flat().map(n => n.trim().toLowerCase()));
  } catch (e) {
    if (e.message?.includes('Unable to parse range')) {
      console.log('  ℹ️  Empty sheet — starting fresh.');
      return new Set();
    }
    throw e;
  }
}

// ── Append rows to Sheet ──────────────────────────────────────────────────────
async function appendToSheet(sheets, rows) {
  if (rows.length === 0) return;
  // Ensure header row exists
  const existing = await sheets.spreadsheets.values.get({
    spreadsheetId: cfg.sheetId, range: `${cfg.sheetTab}!A1:J1`,
  }).catch(() => ({ data: { values: [] } }));

  const hasHeader = (existing.data.values || []).length > 0
    && existing.data.values[0][0] === 'Event Name';

  if (!hasHeader) {
    await sheets.spreadsheets.values.append({
      spreadsheetId: cfg.sheetId,
      range: `${cfg.sheetTab}!A1`,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: [cfg.columns] },
    });
  }

  await sheets.spreadsheets.values.append({
    spreadsheetId: cfg.sheetId,
    range: `${cfg.sheetTab}!A:J`,
    valueInputOption: 'USER_ENTERED',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: rows },
  });
}

// ────────────────────────────────────────────────────────────────────────────
// EVENT SOURCES
// ────────────────────────────────────────────────────────────────────────────

// ── 1. Eventbrite ─────────────────────────────────────────────────────────────
async function fetchEventbrite() {
  const token = process.env.EVENTBRITE_TOKEN;
  if (token) {
    return fetchEventbriteAPI(token);
  }
  return scrapeEventbritePublic();
}

async function fetchEventbriteAPI(token) {
  const events = [];
  const searches = ['HR', 'business networking', 'startup', 'international business', 'leadership'];
  for (const q of searches) {
    try {
      const res = await axios.get('https://www.eventbriteapi.com/v3/events/search/', {
        headers: { Authorization: `Bearer ${token}` },
        params: { q, 'location.address': 'Germany', expand: 'venue,ticket_classes', sort_by: 'date', page_size: 20 },
        timeout: 10000,
      });
      for (const e of res.data.events || []) {
        const start = e.start?.local || '';
        const free = e.ticket_classes?.some(t => t.free) ?? false;
        events.push({ name: e.name?.text || '', location: e.venue?.address?.city || 'Germany',
          date: start.split('T')[0] || '', time: start.split('T')[1]?.slice(0,5) || '',
          type: 'Conference/Event', feeStatus: free ? 'Free' : 'Paid',
          feeDetails: free ? 'Free' : (e.ticket_classes?.[0]?.cost?.display || 'See event'), source: 'Eventbrite' });
      }
    } catch (err) {
      if (err.response?.status === 401) return scrapeEventbritePublic();
    }
  }
  return events;
}

async function scrapeEventbritePublic() {
  const events = [];
  const searchTerms = [
    'hr--conference', 'business--networking', 'startup--events',
    'international--business', 'leadership--conference', 'hr--summit',
  ];
  for (const term of searchTerms) {
    try {
      const { data } = await axios.get(`https://www.eventbrite.de/d/germany/${term}/`, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0' },
        timeout: 12000,
      });
      const $ = cheerio.load(data);
      // Extract from JSON-LD structured data embedded in page
      $('script[type="application/ld+json"]').each((_, el) => {
        try {
          const json = JSON.parse($(el).html());
          const items = json['@context'] === 'https://schema.org' && json.itemListElement
            ? json.itemListElement : [];
          for (const item of items) {
            const e = item.item || item;
            if (!e.name || e['@type'] === 'ListItem') continue;
            const start = e.startDate || '';
            const loc = e.location?.address?.addressLocality || e.location?.name || 'Germany';
            const free = (e.offers?.price === 0 || e.offers?.price === '0');
            const price = e.offers?.price != null ? `€${e.offers.price}` : 'See event';
            events.push({
              name: e.name, location: loc,
              date: start.split('T')[0] || start.slice(0,10) || '',
              time: start.includes('T') ? start.split('T')[1]?.slice(0,5) : '',
              type: 'Conference/Event',
              feeStatus: free ? 'Free' : (e.offers ? 'Paid' : 'Unknown'),
              feeDetails: free ? 'Free' : price,
              source: 'Eventbrite',
            });
          }
        } catch { /* malformed JSON-LD */ }
      });
    } catch { /* silently skip */ }
  }
  console.log(`  → Eventbrite: ${events.length} events`);
  return events;
}

// ── 2. Meetup (scrape search page — RSS feeds broken) ────────────────────────
async function fetchMeetup() {
  const events = [];
  const searches = [
    { q: 'HR networking', loc: 'de-DE' },
    { q: 'business startup', loc: 'de-DE' },
    { q: 'international business', loc: 'de-DE' },
    { q: 'HR professionals', loc: 'at' },
    { q: 'networking', loc: 'ch' },
  ];
  for (const s of searches) {
    try {
      const { data } = await axios.get('https://www.meetup.com/find/', {
        params: { keywords: s.q, location: s.loc, source: 'EVENTS', distance: 'fiftyMiles' },
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0', 'Accept-Language': 'de-DE,de;q=0.9,en;q=0.8' },
        timeout: 12000,
      });
      const $ = cheerio.load(data);
      // Extract JSON-LD from Meetup pages
      $('script[type="application/ld+json"]').each((_, el) => {
        try {
          const json = JSON.parse($(el).html());
          const items = Array.isArray(json) ? json : [json];
          for (const e of items) {
            if (e['@type'] !== 'Event' && e['@type'] !== 'MeetingEvent') continue;
            const start = e.startDate || '';
            events.push({
              name: e.name || '', location: e.location?.address?.addressLocality || extractLocation(e.description || ''),
              date: start.slice(0,10), time: start.includes('T') ? start.split('T')[1]?.slice(0,5) : '',
              type: 'Networking', feeStatus: 'Free', feeDetails: 'Free (Meetup)', source: 'Meetup',
            });
          }
        } catch { /* skip */ }
      });
      // Also grab visible event cards
      $('[data-testid="event-card"], .eventCard').each((_, el) => {
        const name = $(el).find('h2, h3, [data-testid="event-name"]').first().text().trim();
        const date = $(el).find('time, [data-testid="event-date"]').first().text().trim();
        const loc  = $(el).find('[data-testid="event-location"], .venueDisplay').first().text().trim();
        if (name && name.length > 4) {
          events.push({ name, location: loc || 'Germany', date, time: '', type: 'Networking',
            feeStatus: 'Free', feeDetails: 'Free (Meetup)', source: 'Meetup' });
        }
      });
    } catch { /* silently skip */ }
  }
  console.log(`  → Meetup: ${events.length} events`);
  return events;
}

// ── 3. HR/Conference sites scrape ────────────────────────────────────────────
async function fetchConferencesDE() {
  const events = [];
  const https = require('https');
  const agent = new https.Agent({ rejectUnauthorized: false }); // conferences.de has cert mismatch

  const sources = [
    // conferences.de (SSL cert issue — bypass with agent)
    { url: 'https://www.conferences.de/tagungen-seminare/human-resources-personalmanagement/', agent, name: 'conferences.de' },
    { url: 'https://www.conferences.de/tagungen-seminare/management/', agent, name: 'conferences.de' },
    // hrm.de — German HR news + events
    { url: 'https://www.hrm.de/events/', name: 'hrm.de' },
    // Xing Events search
    { url: 'https://www.xing.com/events/search?q=HR+networking&location=Deutschland', name: 'XING' },
  ];

  for (const src of sources) {
    try {
      const { data } = await axios.get(src.url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0', 'Accept-Language': 'de-DE,de;q=0.9' },
        httpsAgent: src.agent,
        timeout: 12000,
      });
      const $ = cheerio.load(data);

      // Extract JSON-LD first (most reliable)
      $('script[type="application/ld+json"]').each((_, el) => {
        try {
          const json = JSON.parse($(el).html());
          const items = json.itemListElement || (Array.isArray(json) ? json : [json]);
          for (const raw of items) {
            const e = raw.item || raw;
            if (!e.name || !e.startDate) continue;
            const start = e.startDate || '';
            events.push({
              name: e.name, location: e.location?.address?.addressLocality || e.location?.name || 'Germany',
              date: start.slice(0,10), time: start.includes('T') ? start.split('T')[1]?.slice(0,5) : '',
              type: 'Conference', feeStatus: 'Paid', feeDetails: 'See event', source: src.name,
            });
          }
        } catch { /* skip */ }
      });

      // Fallback: generic event selectors
      $('article, .event-item, .veranstaltung, [class*="event"], [class*="Event"]').each((_, el) => {
        const name = $(el).find('h2, h3, h4, .title, a[href*="event"]').first().text().trim();
        const date = $(el).find('time, .date, [class*="date"], [class*="datum"]').first().text().trim();
        const loc  = $(el).find('.location, .ort, [class*="location"], [class*="city"]').first().text().trim();
        if (name && name.length > 8 && name.length < 120) {
          events.push({ name, location: loc || 'Germany', date: parseGermanDate(date), time: '',
            type: 'Conference', feeStatus: 'Paid', feeDetails: 'See event', source: src.name });
        }
      });
    } catch { /* silently skip */ }
  }
  console.log(`  → Conference sites: ${events.length} events`);
  return events;
}

// ── 4. RSS feeds (IHK, HR associations) ──────────────────────────────────────
async function fetchRSSFeeds() {
  const parser = new RssParser({ timeout: 12000 });
  const events = [];
  const feeds = [
    { url: 'https://www.personalmanagement.info/rss.xml', name: 'Personalmanagement.info' },
    { url: 'https://www.haufe.de/personal/rss/news.xml', name: 'Haufe Personal' },
    { url: 'https://www.hrweb.at/feed/', name: 'HRweb Austria' },
    { url: 'https://www.persoenlich.com/rss/kategorie/weiterbildung', name: 'Persoenlich CH' },
    { url: 'https://www.springerprofessional.de/rss/personal-management', name: 'Springer Personal' },
    // Add working IHK/DGFP feeds here when found
  ];
  for (const feed of feeds) {
    try {
      const parsed = await parser.parseURL(feed.url);
      for (const item of (parsed.items || []).slice(0, 15)) {
        const name = item.title || '';
        if (!name) continue;
        const isRelevant = cfg.keywords.some(kw =>
          (name + (item.contentSnippet || '')).toLowerCase().includes(kw.toLowerCase())
        );
        if (!isRelevant) continue;
        events.push({
          name,
          location: extractLocation(item.contentSnippet || item.content || ''),
          date:     item.pubDate ? new Date(item.pubDate).toISOString().split('T')[0] : '',
          time:     '',
          type:     'Association Event',
          feeStatus:'Unknown',
          feeDetails:'See event',
          url:      item.link || '',
          source:   feed.name,
        });
      }
    } catch { /* silently skip */ }
  }
  return events;
}

// ── 5. Make.com webhook (receive pushed events) ───────────────────────────────
async function fetchMakeWebhook() {
  if (!cfg.makeWebhookUrl) return [];
  try {
    const { data } = await axios.get(cfg.makeWebhookUrl, { timeout: 8000 });
    return Array.isArray(data) ? data : [];
  } catch { return []; }
}

// ────────────────────────────────────────────────────────────────────────────
// COMPANY RESEARCH — scrape event page for real attendees + Apollo for leads
// ────────────────────────────────────────────────────────────────────────────

async function scrapeEventPage(eventUrl) {
  if (!eventUrl) return { confirmed: [], organizer: null };
  try {
    const { data } = await axios.get(eventUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0' },
      timeout: 10000,
    });
    const $ = cheerio.load(data);
    const confirmed = new Set();
    let organizer = null;

    // JSON-LD: organizer, performers (speakers), sponsors
    $('script[type="application/ld+json"]').each((_, el) => {
      try {
        const json = JSON.parse($(el).html());
        // Organizer
        if (json.organizer?.name) organizer = json.organizer.name;
        // Performers = speakers → their affiliation
        const performers = [json.performer].flat().filter(Boolean);
        for (const p of performers) {
          if (p.name) confirmed.add(p.name);
          if (p.affiliation?.name) confirmed.add(p.affiliation.name);
          if (p.worksFor?.name) confirmed.add(p.worksFor.name);
        }
        // Sponsors
        const sponsors = [json.sponsor].flat().filter(Boolean);
        for (const s of sponsors) { if (s.name) confirmed.add(s.name); }
      } catch { /* skip */ }
    });

    // Speakers section — grab their company names
    const speakerSelectors = ['[class*="speaker"]','[class*="Speaker"]','[id*="speaker"]','[class*="presenter"]'];
    for (const sel of speakerSelectors) {
      $(sel).find('[class*="company"],[class*="org"],[class*="affiliation"],[class*="role"],[class*="title"]').each((_, el) => {
        const name = $(el).text().trim().replace(/\s+/g,' ');
        if (name && name.length > 2 && name.length < 80) confirmed.add(name);
      });
      // Also grab alt text from speaker photos (often company logos nearby)
      $(sel).find('img[alt]').each((_, el) => {
        const alt = $(el).attr('alt')?.trim();
        if (alt && alt.length > 2 && alt.length < 60 && !/foto|photo|portrait|speaker/i.test(alt)) confirmed.add(alt);
      });
    }

    // Sponsor / partner / exhibitor logo alt texts
    const sponsorSelectors = ['[class*="sponsor"]','[class*="partner"]','[class*="exhibitor"]','[class*="supporter"]','[id*="sponsor"]','[id*="partner"]'];
    for (const sel of sponsorSelectors) {
      $(sel).find('img[alt]').each((_, el) => {
        const alt = $(el).attr('alt')?.trim();
        if (alt && alt.length > 2 && alt.length < 60) confirmed.add(alt);
      });
      $(sel).find('a, strong, h3, h4').each((_, el) => {
        const name = $(el).text().trim().replace(/\s+/g,' ');
        if (name && name.length > 2 && name.length < 60 && !/^\d+$/.test(name)) confirmed.add(name);
      });
    }

    return {
      confirmed: [...confirmed].slice(0, 10),
      organizer,
    };
  } catch { return { confirmed: [], organizer: null }; }
}

async function claudeLeads(eventName, location, eventType, confirmedCompanies) {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  if (spentUSD() >= cfg.claudeSpendLimitUSD * 0.90) return null;
  try {
    const msg = await getAnthropic().messages.create({
      model: cfg.claudeModel,
      max_tokens: 200,
      messages: [{ role: 'user', content:
        `Event: "${eventName}" | Location: ${location} | Type: ${eventType}
${confirmedCompanies ? `Already confirmed: ${confirmedCompanies}` : ''}

List 5-6 real DACH companies (with employee count 50-5000) that would likely attend or exhibit at this event — companies whose HR/L&D teams are our target buyers for executive English coaching.
Format: CompanyName (industry, city) — one per line, no intro text.` }],
    });
    trackTokens(msg.usage);
    return msg.content[0]?.text?.trim() || null;
  } catch { return null; }
}

async function researchCompanies(eventName, location, eventUrl, eventType) {
  // Scrape event page for confirmed attendees
  const pageData = await scrapeEventPage(eventUrl);

  const parts = [];

  // Confirmed attendees from event page
  if (pageData.confirmed.length > 0) {
    parts.push(`✅ Confirmed: ${pageData.confirmed.join(', ')}`);
  } else if (pageData.organizer) {
    parts.push(`Organiser: ${pageData.organizer}`);
  }

  // Claude-suggested likely attendees — real DACH companies to target
  const leads = await claudeLeads(eventName, location, eventType, pageData.confirmed.join(', '));
  if (leads) parts.push(`🎯 Target companies to meet:\n${leads}`);

  return parts.length > 0 ? parts.join('\n') : 'See event page for attendees';
}

// ────────────────────────────────────────────────────────────────────────────
// TALKING POINTS (Claude Haiku)
// ────────────────────────────────────────────────────────────────────────────

let anthropic;
function getAnthropic() {
  if (!anthropic) anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  return anthropic;
}

async function generateTalkingPoints(event, companies) {
  if (!process.env.ANTHROPIC_API_KEY) return 'Add ANTHROPIC_API_KEY to .env';
  if (spentUSD() >= cfg.claudeSpendLimitUSD * 0.95) {
    console.log(`  ⚠️  Claude budget near limit ($${spentUSD().toFixed(3)}/$${cfg.claudeSpendLimitUSD}) — skipping talking points`);
    return 'Budget limit reached';
  }

  const prompt = `You are a sales assistant for ${cfg.company.name}.

${cfg.company.name}: ${cfg.company.pitch}
ICP: ${cfg.company.icp}
USPs: ${cfg.company.usp.join(', ')}

Event: "${event.name}"
Location: ${event.location}
Date: ${event.date}
Type: ${event.type}
Companies likely attending: ${companies}

Write 3-5 punchy talking points the attendee can use when networking at this event.
Each point should connect ${cfg.company.name}'s value to this specific event's audience.
Format: bullet points, max 2 lines each. No intros, no outros.`;

  try {
    const msg = await getAnthropic().messages.create({
      model:      cfg.claudeModel,
      max_tokens: 400,
      messages:   [{ role: 'user', content: prompt }],
    });
    trackTokens(msg.usage);
    return msg.content[0]?.text?.trim() || '';
  } catch (err) {
    return `Claude error: ${err.message}`;
  }
}

// ────────────────────────────────────────────────────────────────────────────
// HELPERS
// ────────────────────────────────────────────────────────────────────────────

function extractLocation(text) {
  const m = text.match(/\b(Berlin|Munich|München|Hamburg|Frankfurt|Cologne|Köln|Stuttgart|Vienna|Wien|Zurich|Zürich|Austria|Switzerland|Germany|Deutschland)\b/i);
  return m ? m[1] : 'Germany';
}

function parseGermanDate(text) {
  const months = { jan:1,feb:2,mär:3,mar:3,apr:4,mai:5,jun:6,jul:7,aug:8,sep:9,okt:10,oct:10,nov:11,dez:12,dec:12 };
  const m = text.match(/(\d{1,2})[.\s]+([A-Za-zä]+)[.\s]+(\d{4})/);
  if (m) {
    const mo = months[m[2].toLowerCase().slice(0,3)];
    if (mo) return `${m[1].padStart(2,'0')}.${String(mo).padStart(2,'0')}.${m[3]}`;
  }
  return formatDate(text);
}

function formatDate(raw) {
  if (!raw) return '';
  // Already DD.MM.YYYY
  if (/^\d{2}\.\d{2}\.\d{4}$/.test(raw)) return raw;
  // YYYY-MM-DD → DD.MM.YYYY
  const iso = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[3]}.${iso[2]}.${iso[1]}`;
  // ISO datetime
  const dt = new Date(raw);
  if (!isNaN(dt)) {
    return `${String(dt.getDate()).padStart(2,'0')}.${String(dt.getMonth()+1).padStart(2,'0')}.${dt.getFullYear()}`;
  }
  return raw;
}

function inferIndustry(eventName) {
  const name = eventName.toLowerCase();
  if (/hr|human resources|personal|talent/.test(name)) return 'Human Resources';
  if (/startup|founder|gründer|accelerator/.test(name)) return 'Technology';
  if (/export|trade|international|außenhandel/.test(name)) return 'Import & Export';
  if (/sales|vertrieb/.test(name)) return 'Sales';
  if (/leadership|führung|management/.test(name)) return 'Management Consulting';
  return 'Business';
}

function dedupeEvents(events) {
  const seen = new Map();
  return events.filter(e => {
    const key = e.name.trim().toLowerCase().replace(/\s+/g, ' ');
    if (!key || key.length < 4) return false;
    if (seen.has(key)) return false;
    seen.set(key, true);
    return true;
  });
}

function classifyFee(event) {
  const text = (event.name + ' ' + (event.feeDetails || '')).toLowerCase();
  if (/kostenlos|free|gratis|no fee|ohne gebühr/.test(text)) return 'Free';
  if (/€|eur|registration fee|paid|gebühr/.test(text)) return 'Paid';
  return event.feeStatus || 'Unknown';
}

// ────────────────────────────────────────────────────────────────────────────
// MAIN
// ────────────────────────────────────────────────────────────────────────────

async function main() {
  console.log('\n🔍  SavvySpeak Event Bot starting...');
  console.log(`    Date: ${new Date().toLocaleDateString('de-DE')}\n`);

  // ── Auth ─────────────────────────────────────────────────────────────────
  const oAuth  = await getOAuthClient();
  const sheets = google.sheets({ version: 'v4', auth: oAuth });

  // ── Existing events (for deduplication) ──────────────────────────────────
  console.log('📋  Loading existing events from Sheet...');
  const existing = await loadExistingEvents(sheets);
  console.log(`    ${existing.size} existing events found.\n`);

  // ── Fetch from all sources in parallel ───────────────────────────────────
  console.log('🌐  Fetching events from all sources...');
  const [evtbrite, meetup, confDE, rss, make] = await Promise.allSettled([
    fetchEventbrite(),
    fetchMeetup(),
    fetchConferencesDE(),
    fetchRSSFeeds(),
    fetchMakeWebhook(),
  ]);

  const raw = [
    ...(evtbrite.status === 'fulfilled' ? evtbrite.value : []),
    ...(meetup.status   === 'fulfilled' ? meetup.value   : []),
    ...(confDE.status   === 'fulfilled' ? confDE.value   : []),
    ...(rss.status      === 'fulfilled' ? rss.value      : []),
    ...(make.status     === 'fulfilled' ? make.value     : []),
  ];

  console.log(`    Raw events collected: ${raw.length}`);
  const deduped = dedupeEvents(raw);
  console.log(`    After internal dedup: ${deduped.length}`);

  // ── Filter out already-in-sheet events ───────────────────────────────────
  const newEvents = deduped.filter(e =>
    !existing.has(e.name.trim().toLowerCase())
  );
  console.log(`    New events (not in Sheet): ${newEvents.length}\n`);

  if (newEvents.length === 0) {
    console.log('✅  No new events found. Sheet is up to date.\n');
    return;
  }

  // ── Enrich each new event ────────────────────────────────────────────────
  console.log('🔬  Enriching events (Apollo + Talking Points)...\n');
  const rows = [];

  for (let i = 0; i < newEvents.length; i++) {
    const e = newEvents[i];
    console.log(`  [${i+1}/${newEvents.length}] ${e.name.slice(0,60)}`);

    const feeStatus = classifyFee(e);

    // Company research — scrape event page first, Apollo fallback
    process.stdout.write('    → Companies... ');
    const companies = await researchCompanies(e.name, e.location, e.url, e.type);
    console.log((companies || '').slice(0, 60));

    // Talking points
    process.stdout.write('    → Talking points... ');
    const talking = await generateTalkingPoints(e, companies);
    console.log('done');

    rows.push([
      e.name,
      e.location,
      formatDate(e.date),
      e.time,
      e.type || 'Event',
      feeStatus,
      e.feeDetails || '',
      companies || '',
      talking,
      '',        // Your Decision
      e.url || '', // Event URL
    ]);
  }

  // ── Write to Sheet ───────────────────────────────────────────────────────
  console.log(`\n📊  Writing ${rows.length} new events to Sheet...`);
  await appendToSheet(sheets, rows);
  console.log('    ✅  Done!\n');

  // ── Summary ──────────────────────────────────────────────────────────────
  console.log('─'.repeat(60));
  console.log(`  Events added:   ${rows.length}`);
  console.log(`  Claude spend:   $${spentUSD().toFixed(4)} / $${cfg.claudeSpendLimitUSD}`);
  console.log(`  Sheet:          https://docs.google.com/spreadsheets/d/${cfg.sheetId}`);
  console.log('─'.repeat(60));
  console.log('\n✅  Bot finished.\n');
}

main().catch(err => {
  console.error('\n❌  Fatal error:', err.message);
  if (err.stack) console.error(err.stack);
  process.exit(1);
});
