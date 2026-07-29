// config.example.js — copy to config.js and edit with YOUR OWN values.
// config.js is gitignored, so your Sheet ID and company details stay private.
// Tune sources, keywords, regions, and the company block below.

module.exports = {
  // ── Google Sheets ─────────────────────────────────────────────────────────
  sheetId: 'YOUR_GOOGLE_SHEET_ID',
  sheetTab: 'Events',
  // Column order matches the sheet exactly
  columns: ['Event Name','Location','Date','Time','Event Type','Fee Status',
            'Fee Details','Companies Attending','Talking Points','Your Decision','Event URL'],

  // ── Search Keywords ───────────────────────────────────────────────────────
  keywords: [
    // English
    'HR conference','human resources','people management','talent acquisition',
    'business networking','executive training','leadership summit',
    'startup event','founder networking','accelerator','international business',
    'export business','trade fair','B2B networking','sales conference',
    'communication training','corporate training','professional development',
    // German
    'Personalmanagement','Personalentwicklung','Weiterbildung','Netzwerken',
    'Gründer Event','Startup Messe','Unternehmertag','Personalleiter',
    'Führungskräfte','internationale Geschäfte','Außenhandel',
    'HR Summit','HR Congress',
  ],

  // ── DACH Regions ──────────────────────────────────────────────────────────
  regions: [
    { name: 'Germany', code: 'DE', city: null },
    { name: 'Berlin', code: 'DE', city: 'Berlin' },
    { name: 'Munich', code: 'DE', city: 'Munich' },
    { name: 'Hamburg', code: 'DE', city: 'Hamburg' },
    { name: 'Frankfurt', code: 'DE', city: 'Frankfurt' },
    { name: 'Cologne', code: 'DE', city: 'Cologne' },
    { name: 'Austria', code: 'AT', city: null },
    { name: 'Switzerland', code: 'CH', city: null },
  ],

  // ── Google Calendar ICS Feeds (add when ready) ───────────────────────────
  calendarFeeds: [
    // { name: 'IHK Berlin', url: 'https://...' },
    // { name: 'SHRM', url: 'https://...' },
  ],

  // ── Make.com Webhook (optional) ───────────────────────────────────────────
  makeWebhookUrl: process.env.MAKE_WEBHOOK_URL || null,

  // ── Claude Budget ─────────────────────────────────────────────────────────
  claudeSpendLimitUSD: 5.00,
  // Haiku pricing (per 1M tokens): input $0.80, output $4.00
  claudePricing: { inputPer1M: 0.80, outputPer1M: 4.00 },
  claudeModel: 'claude-haiku-4-5',

  // ── Company Context (used in talking point generation) ───────────────────
  company: {
    name: 'YourCompany',
    pitch: 'REPLACE ME: one paragraph describing what your company sells and to whom.',
    icp: 'REPLACE ME: your ideal customer profile (roles, company size, region)',
    usp: ['REPLACE ME: unique selling point 1', 'USP 2', 'USP 3'],
  },
};
