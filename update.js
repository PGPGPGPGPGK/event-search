// update.js — Patch existing Sheet rows
// Fixes: date format → DD.MM.YYYY, companies → scraped from event page, adds URL column
// Usage: node update.js

require('dotenv').config();
const axios     = require('axios');
const cheerio   = require('cheerio');
const { google }= require('googleapis');
const fs        = require('fs');
const readline  = require('readline');
const cfg       = require('./config');

function inferIndustry(eventName) {
  const n = eventName.toLowerCase();
  if (/hr|human resources|personal|talent|people/.test(n)) return 'Human Resources';
  if (/startup|founder|gründer|accelerator|venture/.test(n)) return 'Technology';
  if (/export|trade|international|außenhandel/.test(n)) return 'Import & Export';
  if (/sales|vertrieb/.test(n)) return 'Sales';
  if (/leadership|führung|management/.test(n)) return 'Management Consulting';
  if (/ai|artificial intelligence|tech/.test(n)) return 'Technology';
  return 'Business';
}

// ── Auth (reuse saved token) ─────────────────────────────────────────────────
async function getOAuthClient() {
  const credsPath = process.env.GOOGLE_OAUTH_CREDENTIALS || './credentials/oauth_credentials.json';
  const tokenPath = process.env.GOOGLE_TOKEN_PATH        || './credentials/token.json';
  const creds = JSON.parse(fs.readFileSync(credsPath));
  const { client_secret, client_id } = creds.installed || creds.web;
  const oAuth2 = new google.auth.OAuth2(client_id, client_secret, 'urn:ietf:wg:oauth:2.0:oob');
  if (fs.existsSync(tokenPath)) {
    oAuth2.setCredentials(JSON.parse(fs.readFileSync(tokenPath)));
    return oAuth2;
  }
  const authUrl = oAuth2.generateAuthUrl({ access_type: 'offline', scope: ['https://www.googleapis.com/auth/spreadsheets'] });
  console.log('Open this URL:\n', authUrl);
  const code = await new Promise(r => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question('Paste code: ', ans => { rl.close(); r(ans.trim()); });
  });
  const { tokens } = await oAuth2.getToken(code);
  oAuth2.setCredentials(tokens);
  fs.writeFileSync(tokenPath, JSON.stringify(tokens));
  return oAuth2;
}

// ── Date formatter ───────────────────────────────────────────────────────────
function formatDate(raw) {
  if (!raw) return '';
  if (/^\d{2}\.\d{2}\.\d{4}$/.test(raw)) return raw; // already correct
  const iso = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[3]}.${iso[2]}.${iso[1]}`;
  const dt = new Date(raw);
  if (!isNaN(dt)) return `${String(dt.getDate()).padStart(2,'0')}.${String(dt.getMonth()+1).padStart(2,'0')}.${dt.getFullYear()}`;
  return raw;
}

// ── Find event URL by searching Eventbrite ───────────────────────────────────
async function findEventUrl(eventName) {
  try {
    const query = encodeURIComponent(eventName.slice(0, 60));
    const { data } = await axios.get(`https://www.eventbrite.de/d/germany/${query}/`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0' },
      timeout: 10000,
    });
    const $ = cheerio.load(data);
    // Extract event URLs from JSON-LD list
    let foundUrl = null;
    $('script[type="application/ld+json"]').each((_, el) => {
      if (foundUrl) return;
      try {
        const json = JSON.parse($(el).html());
        const items = json.itemListElement || [];
        for (const item of items) {
          const e = item.item || item;
          if (e.url && e.name && e.name.toLowerCase().includes(eventName.slice(0,20).toLowerCase())) {
            foundUrl = e.url;
            break;
          }
          // Take first event URL if name doesn't match exactly
          if (!foundUrl && e.url && e['@type'] !== 'ListItem') foundUrl = e.url;
        }
        // Also check top-level url
        if (!foundUrl && json.url) foundUrl = json.url;
      } catch { /* skip */ }
    });
    return foundUrl;
  } catch { return null; }
}

// ── Scrape event page for confirmed attendees (speakers, sponsors, exhibitors) ─
async function scrapeEventCompanies(eventUrl, eventName) {
  const url = eventUrl || await findEventUrl(eventName);
  if (!url) return null;

  try {
    const { data } = await axios.get(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0' },
      timeout: 10000,
    });
    const $ = cheerio.load(data);
    const confirmed = new Set();
    let organizer = null;

    // JSON-LD: organizer, performers (speakers + their companies), sponsors
    $('script[type="application/ld+json"]').each((_, el) => {
      try {
        const json = JSON.parse($(el).html());
        if (json.organizer?.name) organizer = json.organizer.name;
        const performers = [json.performer].flat().filter(Boolean);
        for (const p of performers) {
          if (p.name) confirmed.add(p.name);
          if (p.affiliation?.name) confirmed.add(p.affiliation.name);
          if (p.worksFor?.name) confirmed.add(p.worksFor.name);
        }
        const sponsors = [json.sponsor].flat().filter(Boolean);
        for (const s of sponsors) { if (s.name) confirmed.add(s.name); }
      } catch { /* skip */ }
    });

    // Speaker sections — grab their company/org text
    const speakerSels = ['[class*="speaker"]','[class*="Speaker"]','[id*="speaker"]','[class*="presenter"]'];
    for (const sel of speakerSels) {
      $(sel).find('[class*="company"],[class*="org"],[class*="affiliation"],[class*="role"]').each((_, el) => {
        const name = $(el).text().trim().replace(/\s+/g,' ');
        if (name && name.length > 2 && name.length < 80) confirmed.add(name);
      });
      $(sel).find('img[alt]').each((_, el) => {
        const alt = $(el).attr('alt')?.trim();
        if (alt && alt.length > 2 && alt.length < 60 && !/foto|photo|portrait|speaker/i.test(alt)) confirmed.add(alt);
      });
    }

    // Sponsor/partner logo alt texts
    const sponsorSels = ['[class*="sponsor"]','[class*="partner"]','[class*="exhibitor"]','[class*="supporter"]','[id*="sponsor"]','[id*="partner"]'];
    for (const sel of sponsorSels) {
      $(sel).find('img[alt]').each((_, el) => {
        const alt = $(el).attr('alt')?.trim();
        if (alt && alt.length > 2 && alt.length < 60) confirmed.add(alt);
      });
      $(sel).find('a, strong, h3, h4').each((_, el) => {
        const name = $(el).text().trim().replace(/\s+/g,' ');
        if (name && name.length > 2 && name.length < 60 && !/^\d+$/.test(name)) confirmed.add(name);
      });
    }

    const list = [...confirmed].slice(0, 10);
    if (list.length > 0) return `✅ Confirmed: ${list.join(', ')}`;
    if (organizer) return `Organiser: ${organizer}`;
    return null;
  } catch { return null; }
}

// ── Claude: suggest real DACH companies to target at this event ──────────────
const Anthropic = require('@anthropic-ai/sdk');
let _anthropic;
function getAnthropic() {
  if (!_anthropic) _anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  return _anthropic;
}

async function claudeLeads(eventName, location, confirmedCompanies) {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  try {
    const msg = await getAnthropic().messages.create({
      model: 'claude-haiku-4-5',
      max_tokens: 200,
      messages: [{ role: 'user', content:
        `Event: "${eventName}" | Location: ${location}
${confirmedCompanies ? `Already confirmed: ${confirmedCompanies}` : ''}

List 5-6 real DACH companies (50-5000 employees) whose HR/L&D teams would attend or exhibit at this event — companies that need executive English coaching for international teams.
Format: CompanyName (industry, city) — one per line, no intro.` }],
    });
    return msg.content[0]?.text?.trim() || null;
  } catch { return null; }
}

// ── Main ─────────────────────────────────────────────────────────────────────
async function main() {
  console.log('\n🔧  SavvySpeak Sheet Updater');
  console.log('    Fixes dates, scrapes companies, adds URL column\n');

  const oAuth  = await getOAuthClient();
  const sheets = google.sheets({ version: 'v4', auth: oAuth });

  // Read all rows
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: cfg.sheetId,
    range: `${cfg.sheetTab}!A:K`,
  });
  const rows = res.data.values || [];
  if (rows.length === 0) { console.log('Sheet is empty.'); return; }

  const headerRow = rows[0];
  const dataRows  = rows.slice(1);
  console.log(`  Found ${dataRows.length} rows to update\n`);

  // Add URL column header if missing
  if (!headerRow[10] || headerRow[10] !== 'Event URL') {
    await sheets.spreadsheets.values.update({
      spreadsheetId: cfg.sheetId,
      range: `${cfg.sheetTab}!K1`,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: [['Event URL']] },
    });
  }

  // Process each row
  const updates = [];
  for (let i = 0; i < dataRows.length; i++) {
    const row = dataRows[i];
    const sheetRow = i + 2; // 1-indexed + header
    const name      = row[0] || '';
    const rawDate   = row[2] || '';
    const companies = row[7] || '';
    const eventUrl  = row[10] || '';

    if (!name) continue;
    process.stdout.write(`  [${i+1}/${dataRows.length}] ${name.slice(0,50).padEnd(50)} `);

    const newDate = formatDate(rawDate);
    const needsDate = newDate !== rawDate;
    // Re-enrich any row that doesn't have Claude's target company suggestions yet
    const needsCompanies = !companies.includes('🎯 Target companies');

    let newCompanies = companies;
    if (needsCompanies) {
      const location = row[1] || 'Germany';
      const scraped = await scrapeEventCompanies(eventUrl, name);
      const confirmedNames = scraped ? scraped.replace('✅ Confirmed: ','').replace('Organiser: ','') : '';
      const leads = await claudeLeads(name, location, confirmedNames);
      const parts = [scraped, leads ? `🎯 Target companies to meet:\n${leads}` : null].filter(Boolean);
      if (parts.length > 0) newCompanies = parts.join('\n');
    }

    if (needsDate || newCompanies !== companies) {
      updates.push({
        row: sheetRow,
        date: newDate,
        companies: newCompanies,
      });
      console.log(`✏️  ${needsDate ? 'date ' : ''}${newCompanies !== companies ? 'companies' : ''}`);
    } else {
      console.log('✓ ok');
    }
  }

  // Batch update all changed rows
  if (updates.length === 0) {
    console.log('\n✅  Everything already up to date.\n');
    return;
  }

  console.log(`\n📊  Writing ${updates.length} updates to Sheet...`);
  const data = [];
  for (const u of updates) {
    data.push({ range: `${cfg.sheetTab}!C${u.row}`, values: [[u.date]] });
    data.push({ range: `${cfg.sheetTab}!H${u.row}`, values: [[u.companies]] });
  }

  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId: cfg.sheetId,
    requestBody: { valueInputOption: 'USER_ENTERED', data },
  });

  console.log('    ✅  Done!\n');
  console.log(`  Rows updated: ${updates.length}`);
  console.log(`  Sheet: https://docs.google.com/spreadsheets/d/${cfg.sheetId}\n`);
}

main().catch(err => { console.error('\n❌', err.message); process.exit(1); });
