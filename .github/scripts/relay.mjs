// Private calendar relay for Family Hub.
// Fetches each feed in the CALENDAR_FEEDS secret (one link per line) and stores an
// AES-256-GCM encrypted copy in feeds/. The key is derived from the feed link itself,
// so only a device that already has the link can decrypt it. The link is never committed.
import crypto from 'node:crypto';
import fs from 'node:fs';

const sha = (t) => crypto.createHash('sha256').update(t, 'utf8').digest();
const norm = (u) => u.trim().replace(/^webcal:\/\//i, 'https://');
const feeds = (process.env.FEEDS || '').split(/\s+/).map(norm).filter(Boolean);

fs.mkdirSync('feeds', { recursive: true });
if (!feeds.length) console.log('No feeds: add the CALENDAR_FEEDS repository secret.');

for (const url of feeds) {
  const id = sha('familyhub-id:' + url).toString('hex').slice(0, 24);
  try {
    // Some company Exchange servers refuse unfamiliar clients, so also try the way calendar apps and browsers ask.
    const agents = [
      'FamilyHub-relay/1.0',
      'macOS/15.1 (24B83) CalendarAgent/1000',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
      'Microsoft Office/16.0 (Windows NT 10.0; Microsoft Outlook 16.0)',
    ];
    let ics = null, last = '';
    for (const ua of agents) {
      try {
        const res = await fetch(url, { headers: { 'User-Agent': ua, 'Accept': 'text/calendar, text/plain, */*' }, redirect: 'follow' });
        if (!res.ok) { last = 'HTTP ' + res.status; continue; }
        const body = await res.text();
        if (!body.includes('BEGIN:VCALENDAR')) { last = 'response is not a calendar'; continue; }
        ics = body; break;
      } catch (e) { last = e.message; }
    }
    if (!ics) throw new Error(last + ' (tried ' + agents.length + ' ways)');
    ics = ics.replace(/^DTSTAMP[^\r\n]*\r?\n/gm, ''); // drop per-request timestamps so unchanged calendars give identical files
    const key = sha('familyhub-key:' + url);
    const iv = crypto.createHmac('sha256', key).update(ics).digest().subarray(0, 12);
    const c = crypto.createCipheriv('aes-256-gcm', key, iv);
    const body = Buffer.concat([iv, c.update(ics, 'utf8'), c.final(), c.getAuthTag()]);
    fs.writeFileSync(`feeds/${id}.enc`, body.toString('base64') + '\n');
    console.log(`feed ${id}: ok (${(ics.match(/BEGIN:VEVENT/g) || []).length} events)`);
  } catch (e) {
    console.log(`feed ${id}: failed - ${e.message}`);
  }
}
// Monthly heartbeat keeps the scheduled workflow active through quiet holiday periods.
fs.writeFileSync('feeds/heartbeat', new Date().toISOString().slice(0, 7) + '\n');
