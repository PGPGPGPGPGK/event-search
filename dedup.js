// dedup.js — Remove duplicate rows from Sheet (keeps first occurrence)
// Usage: node dedup.js

require('dotenv').config();
const { google } = require('googleapis');
const fs         = require('fs');
const readline   = require('readline');
const cfg        = require('./config');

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

async function main() {
  console.log('\n🧹  SavvySpeak Sheet Deduplicator\n');

  const oAuth  = await getOAuthClient();
  const sheets = google.sheets({ version: 'v4', auth: oAuth });

  // Read all rows
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: cfg.sheetId,
    range: `${cfg.sheetTab}!A:K`,
  });
  const rows = res.data.values || [];
  if (rows.length < 2) { console.log('Nothing to deduplicate.'); return; }

  const header   = rows[0];
  const dataRows = rows.slice(1);
  console.log(`  Total rows (excluding header): ${dataRows.length}`);

  // Keep first occurrence of each event name (case-insensitive)
  const seen    = new Set();
  const keep    = [];
  const dupeIdx = []; // 1-indexed sheet row numbers to delete

  dataRows.forEach((row, i) => {
    const key = (row[0] || '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (!key || key.length < 3) { dupeIdx.push(i + 2); return; } // remove blank/junk rows
    if (seen.has(key)) {
      dupeIdx.push(i + 2);
    } else {
      seen.add(key);
      keep.push(row);
    }
  });

  console.log(`  Unique events: ${keep.length}`);
  console.log(`  Rows to remove: ${dupeIdx.length}\n`);

  if (dupeIdx.length === 0) {
    console.log('✅  No duplicates found.\n');
    return;
  }

  // Clear the sheet and rewrite clean data
  console.log('📊  Rewriting sheet with clean data...');
  await sheets.spreadsheets.values.clear({
    spreadsheetId: cfg.sheetId,
    range: `${cfg.sheetTab}!A:K`,
  });

  await sheets.spreadsheets.values.update({
    spreadsheetId: cfg.sheetId,
    range: `${cfg.sheetTab}!A1`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: [header, ...keep] },
  });

  console.log('    ✅  Done!\n');
  console.log(`  Rows removed:  ${dupeIdx.length}`);
  console.log(`  Rows kept:     ${keep.length}`);
  console.log(`  Sheet: https://docs.google.com/spreadsheets/d/${cfg.sheetId}\n`);
}

main().catch(err => { console.error('\n❌', err.message); process.exit(1); });
