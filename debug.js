require('dotenv').config({ path: 'C:/Users/pg/event-search/.env' });
const axios = require('axios');
const RssParser = require('rss-parser');
const cheerio = require('cheerio');

async function test() {
  // Test Eventbrite scrape
  try {
    const { data } = await axios.get('https://www.eventbrite.de/d/germany/hr--conference/', {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
      timeout: 12000
    });
    console.log('Eventbrite HTML length:', data.length);
    const $ = cheerio.load(data);
    const cards1 = $('[data-testid="search-event-card-wrapper"]').length;
    const cards2 = $('.eds-event-card-content').length;
    const h2count = $('h2').length;
    console.log('Cards found:', cards1, cards2, '| h2s:', h2count);
    $('h2').slice(0,5).each((i, el) => console.log('  h2:', $(el).text().trim().slice(0,80)));
  } catch(e) { console.log('Eventbrite error:', e.message); }

  // Test Meetup RSS
  const parser = new RssParser({ timeout: 10000 });
  try {
    const feed = await parser.parseURL('https://www.meetup.com/topics/hr-professionals/events/rss/');
    console.log('Meetup HR RSS items:', feed.items && feed.items.length);
    if (feed.items && feed.items[0]) console.log('  First:', feed.items[0].title);
  } catch(e) { console.log('Meetup RSS error:', e.message); }

  // Test conferences.de
  try {
    const { data } = await axios.get('https://www.conferences.de/tagungen-seminare/human-resources-personalmanagement/', {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
      timeout: 12000
    });
    console.log('conferences.de HTML length:', data.length);
    const $ = cheerio.load(data);
    console.log('h2:', $('h2').length, 'h3:', $('h3').length, 'article:', $('article').length, 'li:', $('li').length);
    $('h2').slice(0,3).each((i, el) => console.log('  conf h2:', $(el).text().trim().slice(0,80)));
    $('h3').slice(0,3).each((i, el) => console.log('  conf h3:', $(el).text().trim().slice(0,80)));
  } catch(e) { console.log('conferences.de error:', e.message); }

  // Test DGFP RSS
  try {
    const feed = await parser.parseURL('https://www.dgfp.de/aktuell/veranstaltungen/rss/');
    console.log('DGFP RSS items:', feed.items && feed.items.length);
  } catch(e) { console.log('DGFP RSS error:', e.message); }
}

test().catch(console.error);
