// Private calendar relay for Family Hub.
// Fetches each feed in the CALENDAR_FEEDS secret (one link per line) and stores an
// AES-256-GCM encrypted copy in feeds/. The key is derived from the feed link itself,
// so only a device that already has the link can decrypt it. The link is never committed.
import crypto from 'node:crypto';
import fs from 'node:fs';

const sha = (t) => crypto.createHash('sha256').update(t, 'utf8').digest();
const norm = (u) => u.trim().replace(/^webcal:\/\//i, 'https://');
const idOf = (url) => sha('familyhub-id:' + url).toString('hex').slice(0, 24);

// Keep only what the hub shows: recent and upcoming events, and the fields it uses, in a fixed
// order. Google returns events in a different order each time, so without this every run would
// look like a change and store a full new copy.
const KEEP = new Set(['UID', 'SUMMARY', 'DESCRIPTION', 'LOCATION', 'DTSTART', 'DTEND', 'DURATION', 'RRULE', 'EXDATE', 'RECURRENCE-ID', 'STATUS']);
export function slim(ics, now = new Date()) {
  const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 10).replace(/-/g, '');
  const lines = ics.replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
  const name = lines.find((l) => /^X-WR-CALNAME[:;]/.test(l));
  const events = [];
  let ev = null, depth = 0;
  for (const l of lines) {
    if (l === 'BEGIN:VEVENT') { ev = []; depth = 0; continue; }
    if (!ev) continue;
    if (l === 'END:VEVENT') { events.push(ev); ev = null; continue; }
    if (l.startsWith('BEGIN:')) { depth++; continue; }
    if (l.startsWith('END:')) { depth--; continue; }
    if (!depth && KEEP.has(l.split(/[:;]/)[0].toUpperCase())) ev.push(l);
  }
  const day = (e, prop) => { const l = e.find((x) => x.split(/[:;]/)[0] === prop); const m = l && l.slice(l.indexOf(':') + 1).match(/^\d{8}/); return m ? m[0] : ''; };
  const wanted = events.filter((e) => {
    const rule = e.find((x) => x.startsWith('RRULE'));
    if (rule) { const u = rule.match(/UNTIL=(\d{8})/); return !u || u[1] >= from; }
    if (e.some((x) => x.startsWith('DURATION')) && !day(e, 'DTEND')) return true;
    return [day(e, 'DTSTART'), day(e, 'DTEND'), day(e, 'RECURRENCE-ID')].some((d) => d >= from);
  });
  const blocks = wanted.map((e) => ['BEGIN:VEVENT', ...e.sort(), 'END:VEVENT'].join('\r\n')).sort();
  return ['BEGIN:VCALENDAR', ...(name ? [name] : []), ...blocks, 'END:VCALENDAR', ''].join('\r\n');
}

const feeds = (process.env.FEEDS || '').split(/\s+/).map(norm).filter(Boolean);

fs.mkdirSync('feeds', { recursive: true });
if (!feeds.length) console.log('No feeds: add the CALENDAR_FEEDS repository secret.');

for (const url of feeds) {
  const id = idOf(url);
  try {
    const res = await fetch(url, { headers: { 'User-Agent': 'FamilyHub-relay/1.0' } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    let ics = await res.text();
    if (!ics.includes('BEGIN:VCALENDAR')) throw new Error('response is not a calendar');
    ics = slim(ics);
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
// Remove copies of calendars that are no longer in the secret.
if (feeds.length) {
  const live = new Set(feeds.map((u) => idOf(u) + '.enc'));
  for (const f of fs.readdirSync('feeds')) if (f.endsWith('.enc') && !live.has(f)) fs.unlinkSync('feeds/' + f);
}
// Monthly heartbeat keeps the scheduled workflow active through quiet holiday periods.
fs.writeFileSync('feeds/heartbeat', new Date().toISOString().slice(0, 7) + '\n');
