import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.ts';
import { instant } from '../server/events.ts';
import { pushHostAllowed } from '../server/reminders.ts';

const dir = mkdtempSync(join(tmpdir(), 'evolve-test-'));
const app = createApp({ dir, url: 'http://localhost:4280', clientDir: '/nonexistent', hosted: false, openSignup: true });
let base = '';
let smtp: Server;
let smtpPort = 0;
const inbox: string[] = [];

class Client {
  cookie = '';
  zone = '';
  async call(method: string, path: string, body?: unknown, expect = 200) {
    const r = await fetch(base + path, { method, headers: { 'x-evolve': '1', cookie: this.cookie, ...(this.zone ? { 'x-evolve-zone': this.zone } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = r.headers.get('set-cookie');
    if (set) this.cookie = set.split(';')[0]!;
    const data = await r.json();
    assert.equal(r.status, expect, `${method} ${path}: ${JSON.stringify(data)}`);
    return data;
  }
}
const ann = new Client();
const ben = new Client();
const eve = new Client();
let cal = 0;
let cat = 0;
const ny = 'America/New_York';
const ev = (o: object) => ({ calendarId: cal, categoryId: cat, title: 'Meeting', location: '', notes: '', start: '2027-01-04T10:00', end: '2027-01-04T11:00', allDay: false, tz: ny, repeat: null, style: {}, reminders: [], remindWho: null, ...o });
const starts = async (c: Client, from: string, to: string, title?: string) => (await c.call('GET', `/events?from=${from}&to=${to}`)).filter((o: any) => !title || o.title === title).map((o: any) => o.start);

before(async () => {
  base = `http://127.0.0.1:${await app.listen(0, '127.0.0.1')}/api`;
  app.reminders.stop();
  smtp = createServer((s) => {
    let data = false;
    let text = '';
    s.write('220 test\r\n');
    s.on('error', () => {});
    s.on('data', (b) => {
      text += b;
      if (data) {
        if (!text.includes('\r\n.\r\n')) return;
        inbox.push(text);
        text = '';
        data = false;
        return void s.write('250 ok\r\n');
      }
      while (!data && text.includes('\r\n')) {
        const line = text.slice(0, text.indexOf('\r\n'));
        text = text.slice(line.length + 2);
        if (/^EHLO/i.test(line)) s.write('250-test\r\n250 AUTH PLAIN LOGIN\r\n');
        else if (/^AUTH/i.test(line)) s.write('235 ok\r\n');
        else if (/^DATA/i.test(line)) {
          data = true;
          s.write('354 go\r\n');
        } else if (/^QUIT/i.test(line)) s.end('221 bye\r\n');
        else s.write('250 ok\r\n');
      }
    });
  });
  await new Promise<void>((ok) => smtp.listen(1025, '127.0.0.1', ok));
  smtpPort = 1025;
});
after(() => {
  app.close();
  smtp.close();
  rmSync(dir, { recursive: true, force: true });
});

test('accounts', async () => {
  await ann.call('GET', '/state', undefined, 401);
  await ann.call('POST', '/signup', { name: 'Ann A', email: 'ann@example.com', password: 'short', tz: ny }, 400);
  await ann.call('POST', '/signup', { name: 'Ann A', email: 'Ann@Example.com', password: 'password1', tz: ny });
  await ben.call('POST', '/signup', { name: 'Ben B', email: 'ben@example.com', password: 'password2', tz: 'America/Los_Angeles' });
  await eve.call('POST', '/signup', { name: 'Eve E', email: 'eve@example.com', password: 'password3', tz: ny });
  await new Client().call('POST', '/signup', { name: 'X', email: 'ann@example.com', password: 'password9', tz: ny }, 400);
  await new Client().call('POST', '/login', { email: 'ann@example.com', password: 'wrong' }, 400);
  await new Client().call('POST', '/login', { email: 'ann@example.com', password: 'password1' });
  const s = await ann.call('GET', '/state');
  assert.equal(s.user.admin, true);
  assert.equal((await ben.call('GET', '/state')).user.admin, false);
  cal = s.calendars[0].id;
  cat = s.calendars[0].categories[0].id;
  const r = await fetch(base + '/logout', { method: 'POST', headers: { cookie: ann.cookie } });
  assert.equal(r.status, 403);
});

test('sharing works both ways and permissions hold', async () => {
  const { id } = await ann.call('POST', '/events', ev({ title: 'Private plan' }));
  await ben.call('GET', `/events/${id}`, undefined, 404);
  await ben.call('PUT', `/events/${id}`, ev({}), 404);
  await ben.call('DELETE', `/events/${id}`, undefined, 404);
  await ben.call('POST', '/events', ev({}), 404);
  await ben.call('PUT', `/calendars/${cal}/categories`, { categories: [] }, 404);
  await ben.call('POST', `/calendars/${cal}/invites`, { email: 'ben@example.com', role: 'editor' }, 404);
  await ann.call('POST', `/calendars/${cal}/invites`, { email: 'ben@example.com', role: 'viewer' });
  const inv = (await ben.call('GET', '/state')).invitations;
  assert.equal(inv.length, 1);
  await eve.call('POST', '/join', { id: inv[0].id }, 404);
  await ben.call('POST', '/join', { id: inv[0].id });
  assert.equal((await ben.call('GET', `/events/${id}`)).title, 'Private plan');
  assert.deepEqual(await starts(ben, '2027-01-04', '2027-01-04'), ['2027-01-04T07:00']);
  const benOwn = (await ben.call('GET', '/state')).calendars.find((c: any) => c.role === 'owner').id;
  await ben.call('POST', '/events', { ...ev({ title: 'Ben alone' }), calendarId: benOwn, categoryId: null });
  assert.equal((await starts(ben, '2027-01-04', '2027-01-04')).length, 1);
  await ben.call('PUT', '/shown', { calendars: [benOwn, cal] });
  assert.equal((await starts(ben, '2027-01-04', '2027-01-04')).length, 2);
  await ben.call('PUT', '/shown', { calendars: [] }, 400);
  await eve.call('PUT', '/shown', { calendars: [cal] }, 400);
  await ben.call('PUT', '/shown', { calendars: [cal] });
  await ben.call('PUT', `/events/${id}`, ev({}), 403);
  await ben.call('POST', '/events', ev({}), 403);
  await ben.call('DELETE', `/calendars/${cal}`, undefined, 403);
  const me = (await ben.call('GET', '/state')).user.id;
  await ben.call('PATCH', `/calendars/${cal}/members/${me}`, { role: 'editor' }, 403);
  await ann.call('PATCH', `/calendars/${cal}/members/${me}`, { role: 'editor' });
  await ben.call('PUT', `/events/${id}`, ev({ title: 'Changed by Ben' }));
  assert.equal((await ann.call('GET', `/events/${id}`)).title, 'Changed by Ben');
  const benCal = (await ben.call('GET', '/state')).calendars.find((c: any) => c.role === 'owner').id;
  const link = (await ben.call('POST', `/calendars/${benCal}/invites`, { email: 'someone@example.com', role: 'editor' })).link;
  await ann.call('POST', '/join', { token: new URL(link).searchParams.get('invite') });
  const both = (await ann.call('GET', '/state')).calendars;
  assert.deepEqual(both.map((c: any) => c.shown), [false, true]);
  await ann.call('PUT', '/shown', { calendars: both.map((c: any) => c.id) });
  await eve.call('POST', '/join', { token: new URL(link).searchParams.get('invite') }, 404);
  await ann.call('DELETE', `/events/${id}`);
});

test('repeating events: one, following and all', async () => {
  const weekly = { freq: 'week', interval: 1, weekdays: [1], end: { type: 'count', count: 6 } };
  const { id } = await ann.call('POST', '/events', ev({ title: 'W', repeat: weekly }));
  const range = ['2027-01-01', '2027-03-31'] as const;
  assert.equal((await starts(ann, ...range, 'W')).length, 6);
  await ann.call('PUT', `/events/${id}`, ev({ title: 'W', repeat: weekly, start: '2027-01-12T15:00', end: '2027-01-12T16:00', scope: 'one', day: '2027-01-11' }));
  assert.deepEqual((await starts(ann, ...range, 'W')).slice(0, 3), ['2027-01-04T10:00', '2027-01-12T15:00', '2027-01-18T10:00']);
  await ann.call('DELETE', `/events/${id}?scope=one&day=2027-01-18`);
  assert.equal((await starts(ann, ...range, 'W')).length, 5);
  await ann.call('PUT', `/events/${id}`, ev({ title: 'W2', repeat: { ...weekly, weekdays: [3] }, start: '2027-01-27T09:00', end: '2027-01-27T09:30', scope: 'following', day: '2027-01-25' }));
  assert.deepEqual(await starts(ann, ...range, 'W2'), ['2027-01-27T09:00', '2027-02-03T09:00', '2027-02-10T09:00']);
  assert.deepEqual(await starts(ann, ...range, 'W'), ['2027-01-04T10:00', '2027-01-12T15:00']);
  await ann.call('DELETE', `/events/${id}?scope=one&day=2027-01-18`, undefined, 409);
  await ann.call('DELETE', `/events/${id}?scope=all&day=2027-01-04`);
  assert.deepEqual(await starts(ann, ...range, 'W'), []);

  const mwf = { freq: 'week', interval: 1, weekdays: [1, 3, 5], end: { type: 'never' } };
  const b = (await ann.call('POST', '/events', ev({ title: 'M', repeat: mwf }))).id;
  await ann.call('PUT', `/events/${b}`, ev({ title: 'M', repeat: { ...mwf, weekdays: [1, 4, 5] }, start: '2027-01-07T10:00', end: '2027-01-07T11:00', scope: 'all', day: '2027-01-06' }));
  assert.deepEqual((await starts(ann, '2027-01-03', '2027-01-09', 'M')).map((s: string) => s.slice(8, 10)), ['04', '07', '08']);
  await ann.call('DELETE', `/events/${b}?scope=following&day=2027-01-08`);
  assert.equal((await starts(ann, '2027-01-01', '2027-12-31', 'M')).length, 2);
  await ann.call('DELETE', `/events/${b}?scope=all`);
});

test('birthdays and clock changes', async () => {
  const { id } = await ann.call('POST', '/events', ev({ title: 'Leap', allDay: true, start: '2024-02-29', end: '2024-02-29', repeat: { freq: 'year', interval: 1, mode: 'date', monthDays: [29], months: [2], end: { type: 'never' } } }));
  assert.deepEqual(await starts(ann, '2027-01-01', '2028-12-31', 'Leap'), ['2027-02-28', '2028-02-29']);
  await ann.call('DELETE', `/events/${id}`);
  const d = (await ann.call('POST', '/events', ev({ title: 'D', repeat: { freq: 'day', interval: 1, end: { type: 'never' } } }))).id;
  assert.deepEqual(await starts(ann, '2027-03-13', '2027-03-15', 'D'), ['2027-03-13T10:00', '2027-03-14T10:00', '2027-03-15T10:00']);
  await ann.call('DELETE', `/events/${d}`);
});

test('bad and hostile input is refused or cleaned', async () => {
  await ann.call('POST', '/events', ev({ title: '' }), 400);
  await ann.call('POST', '/events', ev({ start: '2027-02-30T10:00' }), 400);
  await ann.call('POST', '/events', ev({ end: '2027-01-03T10:00' }), 400);
  await ann.call('POST', '/events', ev({ repeat: { freq: 'week', interval: 0 } }), 400);
  await ann.call('POST', '/events', ev({ repeat: { freq: 'month', interval: 1, mode: 'nth', nth: [9], nthDay: 1 } }), 400);
  const notes = '<p onclick="x()">Hi <span style="font-size:20px;color:red;position:fixed">big</span><script>alert(1)</script><a href="javascript:alert(1)">x</a><img src=x onerror=alert(1)></p>';
  const { id } = await ann.call('POST', '/events', ev({ notes, style: { font: 'Georgia', size: 18, bold: true, evil: 'x' } }));
  const d = await ann.call('GET', `/events/${id}`);
  assert.ok(!/script|onclick|javascript|img|color|position/.test(d.notes), d.notes);
  assert.ok(d.notes.includes('font-size:20px'));
  assert.deepEqual(d.style, { font: 'Georgia', size: 18, bold: true });
  assert.equal((await ann.call('GET', '/search?q=big&today=2027-01-01')).length, 1);
  assert.equal((await eve.call('GET', '/search?q=big&today=2027-01-01')).length, 0);
  await ann.call('DELETE', `/events/${id}`);
  assert.equal(pushHostAllowed('https://fcm.googleapis.com/fcm/send/x'), true);
  assert.equal(pushHostAllowed('https://127.0.0.1/x'), false);
  assert.equal(pushHostAllowed('https://fcm.googleapis.com.evil.com/x'), false);
});

test('colors can be renamed, restyled and removed', async () => {
  const before = (await ann.call('GET', '/state')).calendars.find((c: any) => c.id === cal).categories;
  const { id } = await ann.call('POST', '/events', ev({ categoryId: before[1].id }));
  await ann.call('PUT', `/calendars/${cal}/categories`, { categories: [{ ...before[0], name: 'Clinic', style: { size: 16 } }, { name: 'New', color: '#123456' }] });
  const now = (await ann.call('GET', '/state')).calendars.find((c: any) => c.id === cal).categories;
  assert.deepEqual(now.map((c: any) => [c.name, c.style]), [['Clinic', { size: 16 }], ['New', {}]]);
  assert.equal((await ann.call('GET', `/events/${id}`)).categoryId, null);
  await ann.call('DELETE', `/events/${id}`);
});

test('holiday choices are saved and unknown kinds are dropped', async () => {
  await ann.call('PATCH', '/me', { prefs: { holidaysOff: ['jewish', 'nonsense', 'world'] } });
  assert.deepEqual((await ann.call('GET', '/state')).user.prefs.holidaysOff, ['jewish', 'world']);
  await ann.call('PATCH', '/me', { prefs: { holidaysOff: [] } });
  assert.deepEqual((await ann.call('GET', '/state')).user.prefs.holidaysOff, []);
});

test('banner colors are saved per person and month, and checked', async () => {
  const banners = async (who: typeof ann) => (await who.call('GET', '/state')).user.prefs.banners;
  await ann.call('PATCH', '/me', { prefs: { banners: { 1: '#2346c4' } } });
  await ann.call('PATCH', '/me', { prefs: { banners: { 2: '#f3c6d3', 13: '#000000' } } });
  assert.deepEqual(await banners(ann), { 1: '#2346c4', 2: '#f3c6d3' });
  assert.equal(await banners(ben), undefined);
  await ann.call('PATCH', '/me', { prefs: { banners: { 3: 'red;}' } } }, 400);
  await ann.call('PATCH', '/me', { prefs: { banners: { 1: null } } });
  assert.deepEqual(await banners(ann), { 2: '#f3c6d3' });
});

test('reminders reach the right people once, by email and alert', async () => {
  await ben.call('PUT', '/mail', { host: '127.0.0.1', port: smtpPort, user: 'a@b.co', pass: 'x' }, 403);
  await ann.call('PUT', '/mail', { host: '127.0.0.1', port: smtpPort, user: 'sender@example.com', pass: 'x' });
  assert.equal(inbox.length, 1);
  const { id } = await ann.call('POST', '/events', ev({ title: 'Dentist', location: '5 Main St', reminders: [{ minutes: 60, email: true, alert: true }] }));
  app.db.run('UPDATE events SET updated_at=0 WHERE id=?', id);
  const start = instant('2027-01-04T10:00', ny).toMillis();
  app.reminders.tick(start - 61 * 60000);
  assert.equal((await ann.call('GET', '/state')).alerts.length, 0);
  app.db.run("UPDATE users SET verified=1 WHERE email='ben@example.com'");
  app.reminders.tick(start - 60 * 60000);
  app.reminders.tick(start - 59 * 60000);
  for (let i = 0; i < 50 && inbox.length < 3; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(inbox.length, 3);
  assert.ok(inbox.some((m) => /To: ann@example.com/i.test(m) && m.includes('10:00 AM')));
  assert.ok(inbox.some((m) => /To: ben@example.com/i.test(m) && m.includes('7:00 AM')));
  assert.equal((await ann.call('GET', '/state')).alerts[0].title, 'Dentist');
  const benId = (await ben.call('GET', '/state')).user.id;
  const b = (await ann.call('POST', '/events', ev({ title: 'Cake', allDay: true, start: '2027-01-10', end: '2027-01-10', reminders: [{ minutes: -540, email: false, alert: true }], remindWho: [benId] }))).id;
  app.db.run('UPDATE events SET updated_at=0 WHERE id=?', b);
  const nine = instant('2027-01-10T09:00', ny).toMillis();
  const cake = app.reminders.upcoming(benId, nine - 1);
  assert.deepEqual(cake, [{ key: `${b}-${nine}`, at: nine, title: 'Cake', body: 'Sunday, January 10, 2027', day: '2027-01-10' }]);
  assert.deepEqual(app.reminders.upcoming(benId, nine), []);
  assert.deepEqual(app.reminders.upcoming((await ann.call('GET', '/state')).user.id, start - 61 * 60000).map((a) => [a.title, a.at, a.body]), [['Dentist', start - 60 * 60000, 'Monday, January 4 at 10:00 AM · 5 Main St']]);
  assert.deepEqual(app.reminders.upcoming(app.db.get('SELECT id FROM users WHERE email=?', 'eve@example.com')!.id, 0), []);
  await new Client().call('GET', '/upcoming', undefined, 401);
  app.reminders.tick(instant('2027-01-10T08:59', ny).toMillis());
  assert.ok(!(await ben.call('GET', '/state')).alerts.some((a: any) => a.title === 'Cake'));
  app.reminders.tick(instant('2027-01-10T09:00', ny).toMillis());
  assert.ok((await ben.call('GET', '/state')).alerts.some((a: any) => a.title === 'Cake'));
  assert.ok(!(await ann.call('GET', '/state')).alerts.some((a: any) => a.title === 'Cake'));
});

test('password reset signs other devices out', async () => {
  const { id } = app.db.get('SELECT id FROM users WHERE email=?', 'eve@example.com')!;
  await new Client().call('POST', '/forgot', { email: 'eve@example.com' });
  for (let i = 0; i < 50 && !inbox.some((m) => /To: eve/i.test(m)); i++) await new Promise((r) => setTimeout(r, 50));
  const mail = inbox.find((m) => /To: eve/i.test(m))!.replace(/=\r\n/g, '').replace(/=3D/g, '=');
  const t = mail.match(/reset=([\w-]{40,})/)![1];
  const fresh = new Client();
  await fresh.call('POST', '/reset', { token: t, password: 'brand-new-pass' });
  await eve.call('GET', '/state', undefined, 401);
  await new Client().call('POST', '/reset', { token: t, password: 'again-again' }, 400);
  assert.equal((await fresh.call('GET', '/state')).user.id, id);
});

test('each device sees its own time zone unless one is chosen', async () => {
  const phone = new Client();
  const laptop = new Client();
  await phone.call('POST', '/signup', { name: 'Tess', email: 'tess@example.com', password: 'password1', tz: ny });
  await laptop.call('POST', '/login', { email: 'tess@example.com', password: 'password1' });
  const calendarId = (await phone.call('GET', '/state')).calendars[0].id;
  await phone.call('POST', '/events', { ...ev({ title: 'Call' }), calendarId, categoryId: null });
  await phone.call('POST', '/events', { ...ev({ title: 'Trip', start: '2027-01-04', end: '2027-01-04', allDay: true }), calendarId, categoryId: null });
  const at = (c: Client, title = 'Call') => starts(c, '2027-01-03', '2027-01-05', title);
  phone.zone = 'Asia/Tokyo';
  laptop.zone = ny;
  assert.deepEqual([await at(phone), await at(laptop)], [['2027-01-05T00:00'], ['2027-01-04T10:00']]);
  assert.deepEqual(await at(phone, 'Trip'), ['2027-01-04']);
  assert.equal((await phone.call('GET', '/state')).user.tz, 'Asia/Tokyo');
  phone.zone = 'Not/AZone';
  assert.deepEqual(await at(phone), ['2027-01-04T10:00']);
  await laptop.call('PATCH', '/me', { tz: 'America/Los_Angeles', prefs: { tzFixed: true } });
  phone.zone = 'Asia/Tokyo';
  assert.deepEqual([await at(phone), await at(laptop)], [['2027-01-04T07:00'], ['2027-01-04T07:00']]);
  await laptop.call('PATCH', '/me', { prefs: { tzFixed: false } });
  assert.deepEqual(await at(phone), ['2027-01-05T00:00']);
});

test('an event set in another time zone follows the person who travels', async () => {
  const trip = new Client();
  await trip.call('POST', '/signup', { name: 'Tia', email: 'tia@example.com', password: 'password1', tz: 'America/Los_Angeles' });
  const calendarId = (await trip.call('GET', '/state')).calendars[0].id;
  trip.zone = 'America/Los_Angeles';
  const at = () => starts(trip, '2027-01-01', '2027-01-31', 'Dinner');
  const dinner = { ...ev({ title: 'Dinner', start: '2027-01-04T18:00', end: '2027-01-04T19:00', reminders: [{ minutes: 60, alert: true, email: false }] }), calendarId, categoryId: null };
  const { id } = await trip.call('POST', '/events', dinner);
  assert.deepEqual(await at(), ['2027-01-04T15:00']);
  trip.zone = ny;
  assert.deepEqual(await at(), ['2027-01-04T18:00']);
  await trip.call('PUT', `/events/${id}`, { ...dinner, tz: 'Europe/London' });
  assert.deepEqual(await at(), ['2027-01-04T13:00']);
  const places = [{ name: 'Boston', region: 'Massachusetts', tz: ny }];
  await trip.call('PATCH', '/me', { prefs: { places } });
  await trip.call('PATCH', '/me', { prefs: { blackout: true } });
  const { prefs } = (await trip.call('GET', '/state')).user;
  assert.deepEqual([prefs.places, prefs.blackout], [places, true]);
  await trip.call('PATCH', '/me', { prefs: { places: [{ name: 'X', region: '', tz: 'Not/AZone' }] } }, 400);
});

test('events can be shown at the time where they happen', async () => {
  const far = new Client();
  await far.call('POST', '/signup', { name: 'Fay', email: 'fay@example.com', password: 'password1', tz: 'America/Los_Angeles' });
  const { user, calendars } = await far.call('GET', '/state');
  const reminders = [{ minutes: 60, alert: true, email: false }];
  for (const o of [{ title: 'Late', start: '2027-01-31T23:00', end: '2027-02-01T00:30', tz: 'Asia/Tokyo' }, { title: 'Dinner', start: '2027-01-04T18:00', end: '2027-01-04T19:00', reminders }, { title: 'Local', tz: 'America/Los_Angeles' }])
    await far.call('POST', '/events', { ...ev(o), calendarId: calendars[0].id, categoryId: null });
  const seen = async (from: string, to: string) => (await far.call('GET', `/events?from=${from}&to=${to}`)).map((o: any) => [o.title, o.start, o.tz]);
  const body = () => app.reminders.upcoming(user.id, instant('2027-01-04T00:00', ny).toMillis())[0]!.body;
  assert.deepEqual(await seen('2027-01-04', '2027-01-04'), [['Local', '2027-01-04T10:00', undefined], ['Dinner', '2027-01-04T15:00', undefined]]);
  assert.equal(body(), 'Monday, January 4 at 3:00 PM');
  await far.call('PATCH', '/me', { prefs: { ownZone: true } });
  assert.deepEqual(await seen('2027-01-04', '2027-01-04'), [['Local', '2027-01-04T10:00', undefined], ['Dinner', '2027-01-04T18:00', ny]]);
  assert.deepEqual(await seen('2027-02-01', '2027-02-01'), [['Late', '2027-01-31T23:00', 'Asia/Tokyo']]);
  assert.equal(body(), 'Monday, January 4 at 6:00 PM EST');
  assert.equal((await far.call('GET', '/search?q=dinner&today=2027-01-01'))[0].start, '2027-01-04T18:00');
  await far.call('PATCH', '/me', { prefs: { ownZone: false } });
  assert.deepEqual((await seen('2027-01-04', '2027-01-04'))[1], ['Dinner', '2027-01-04T15:00', undefined]);
});

test('a new group is never hidden from the start', async () => {
  const sam = new Client();
  await sam.call('POST', '/signup', { name: 'Sam', email: 'sam@example.com', password: 'password1', tz: ny });
  const mine = async () => (await sam.call('GET', '/state')).calendars[0];
  const { id, categories } = await mine();
  const extra = { name: 'Reading', color: '#aa88ff', style: {} };
  await sam.call('PUT', `/calendars/${id}/categories`, { categories: [...categories, extra] });
  const old = (await mine()).categories.at(-1).id;
  await sam.call('PATCH', '/me', { prefs: { hidden: [old, categories[0].id] } });
  await sam.call('PUT', `/calendars/${id}/categories`, { categories });
  await sam.call('PUT', `/calendars/${id}/categories`, { categories: [...categories, extra] });
  assert.equal((await mine()).categories.at(-1).id, old);
  assert.deepEqual((await sam.call('GET', '/state')).user.prefs.hidden, [categories[0].id]);
});
