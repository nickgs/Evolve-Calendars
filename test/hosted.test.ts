import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.ts';

const dirs: string[] = [];
const apps: ReturnType<typeof createApp>[] = [];
const start = async (hosted: boolean, setupCode?: string) => {
  const dir = mkdtempSync(join(tmpdir(), 'evolve-hosted-'));
  const app = createApp({ dir, url: 'http://localhost', clientDir: '/nonexistent', hosted, setupCode });
  dirs.push(dir);
  apps.push(app);
  const base = `http://127.0.0.1:${await app.listen(0, '127.0.0.1')}/api`;
  app.reminders.stop();
  const call = async (method: string, path: string, body?: unknown, expect = 200, headers: Record<string, string> = {}) => {
    const raw = Buffer.isBuffer(body);
    const r = await fetch(base + path, { method, headers: { 'x-evolve': '1', ...(body ? { 'content-type': raw ? 'application/octet-stream' : 'application/json' } : {}), ...headers }, body: body ? (raw ? new Uint8Array(body) : JSON.stringify(body)) : undefined });
    const data = await r.json();
    assert.equal(r.status, expect, `${method} ${path}: ${JSON.stringify(data)}`);
    return { data, cookie: r.headers.get('set-cookie')?.split(';')[0] ?? '' };
  };
  return { app, dir, call };
};
const person = (name: string) => ({ name, email: `${name.toLowerCase()}@example.com`, password: 'password1', tz: 'America/New_York' });
after(() => {
  apps.forEach((a) => a.close());
  dirs.forEach((d) => rmSync(d, { recursive: true, force: true }));
});

test('a hosted site needs the setup code once, then only the person who runs it makes accounts', async () => {
  const closed = await start(true);
  await closed.call('POST', '/signup', { ...person('Ann'), code: '' }, 403);
  const { call, app } = await start(true, 'correct horse');
  assert.deepEqual((await call('GET', '/welcome')).data, { setup: true, signup: true });
  await call('POST', '/signup', person('Eve'), 403);
  await call('POST', '/signup', { ...person('Eve'), code: 'wrong' }, 403);
  const ann = { cookie: (await call('POST', '/signup', { ...person('Ann'), code: 'correct horse' })).cookie };
  const cal = (await call('GET', '/state', undefined, 200, ann)).data.calendars[0].id;
  assert.deepEqual((await call('GET', '/welcome')).data, { setup: false, signup: false });
  const event = { calendarId: cal, title: 'Private', start: '2027-01-04', end: '2027-01-04', allDay: true, tz: 'America/New_York' };
  const { id } = (await call('POST', '/events', event, 200, ann)).data;
  const range = '/events?from=2027-01-01&to=2027-01-31';

  await call('POST', '/signup', person('Eve'), 403);
  await call('POST', '/signup', { ...person('Eve'), code: 'correct horse' }, 403);
  await call('POST', `/calendars/${cal}/invites`, { email: 'eve@example.com', role: 'editor' }, 400, ann);
  assert.equal(app.db.get('SELECT count(*) AS n FROM users')!.n, 1);

  const added = (await call('POST', '/people', { name: 'Eve', email: 'Eve@Example.com' }, 200, ann)).data;
  await call('POST', '/people', { name: 'Eve again', email: 'eve@example.com' }, 400, ann);
  assert.equal(added.emailed, false);
  await call('POST', '/login', { email: 'eve@example.com', password: '' }, 400);
  await call('POST', '/login', { email: 'eve@example.com', password: 'password1' }, 400);
  const token = (link: string) => new URL(link).searchParams.get('reset');
  const again = (await call('POST', `/people/${added.id}/link`, undefined, 200, ann)).data;
  await call('POST', '/reset', { token: token(added.link), password: 'password1' }, 400);
  const eve = { cookie: (await call('POST', '/reset', { token: token(again.link), password: 'password1' })).cookie };
  await call('POST', '/reset', { token: token(again.link), password: 'password2' }, 400);
  const hers = (await call('GET', '/state', undefined, 200, eve)).data;
  assert.equal(hers.user.admin, false);
  assert.equal(hers.user.verified, true);
  assert.deepEqual(hers.calendars.map((c: any) => [c.name, c.role]), [["Eve's calendar", 'owner']]);
  assert.deepEqual((await call('GET', range, undefined, 200, eve)).data, []);
  assert.deepEqual((await call('GET', '/search?q=private&today=2027-01-01', undefined, 200, eve)).data, []);
  assert.equal((await call('GET', '/copy', undefined, 200, eve)).data.events.length, 0);
  await call('GET', `/events/${id}`, undefined, 404, eve);
  await call('GET', '/people', undefined, 403, eve);
  await call('POST', '/people', { name: 'Fay', email: 'fay@example.com' }, 403, eve);
  await call('DELETE', `/people/${added.id}`, undefined, 403, eve);
  assert.deepEqual((await call('GET', '/people', undefined, 200, ann)).data.map((p: any) => [p.name, p.admin, p.waiting]), [['Ann', true, false], ['Eve', false, false]]);

  await call('POST', `/calendars/${cal}/invites`, { email: 'eve@example.com', role: 'viewer' }, 200, ann);
  const waiting = (await call('GET', '/state', undefined, 200, eve)).data.invitations;
  assert.deepEqual(waiting.map((i: any) => i.inviter), ['Ann']);
  await call('POST', '/join', { id: waiting[0].id }, 200, eve);
  assert.equal((await call('GET', range, undefined, 200, eve)).data.length, 1);
  const eveCal = hers.calendars[0].id;
  await call('POST', `/calendars/${eveCal}/invites`, { email: 'ann@example.com', role: 'viewer' }, 200, eve);
  await call('POST', '/join', { id: (await call('GET', '/state', undefined, 200, ann)).data.invitations[0].id }, 200, ann);
  assert.equal((await call('GET', '/state', undefined, 200, ann)).data.calendars.length, 2);

  const annId = (await call('GET', '/state', undefined, 200, ann)).data.user.id;
  await call('DELETE', `/people/${annId}`, undefined, 400, ann);
  await call('DELETE', `/people/${added.id}`, undefined, 200, ann);
  await call('GET', '/state', undefined, 401, eve);
  await call('POST', '/login', { email: 'eve@example.com', password: 'password1' }, 400);
  const left = (await call('GET', '/state', undefined, 200, ann)).data;
  assert.deepEqual(left.calendars.map((c: any) => [c.name, c.members.length]), [["Ann's calendar", 1]]);
  assert.equal((await call('GET', range, undefined, 200, ann)).data.length, 1);
});

test('a calendar moves from a computer to the web once, whole', async () => {
  const home = await start(false);
  const ann = { cookie: (await home.call('POST', '/signup', person('Ann'))).cookie };
  const cal = (await home.call('GET', '/state', undefined, 200, ann)).data.calendars[0];
  const event = { calendarId: cal.id, categoryId: cal.categories[2].id, title: 'Weekly', start: '2027-01-04T10:00', end: '2027-01-04T11:00', allDay: false, tz: 'America/New_York', repeat: { freq: 'week', every: 1, days: [1] }, reminders: [], style: {} };
  const { id } = (await home.call('POST', '/events', event, 200, ann)).data;
  await home.call('PUT', `/events/${id}`, { ...event, title: 'Moved one', start: '2027-01-12T10:00', end: '2027-01-12T11:00', scope: 'one', day: '2027-01-11' }, 200, ann);
  await home.call('POST', '/signup', person('Ben'), 403);
  await home.call('POST', '/people', { name: 'Ben', email: 'ben@example.com' }, 200, ann);
  await home.call('POST', `/calendars/${cal.id}/invites`, { email: 'ben@example.com', role: 'viewer' }, 200, ann);
  home.app.db.raw.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const file = readFileSync(join(home.dir, 'calendar.db'));
  const range = '/events?from=2027-01-01&to=2027-01-31';
  const before = (await home.call('GET', range, undefined, 200, ann)).data;
  assert.equal(before.length, 4);

  await home.call('POST', '/move', file, 404, { 'x-setup-code': 'x' });
  const web = await start(true, 'côde words');
  const code = { 'x-setup-code': encodeURIComponent('côde words') };
  await web.call('POST', '/move', file, 403);
  await web.call('POST', '/move', file, 403, { 'x-setup-code': '%' });
  await web.call('POST', '/move', Buffer.from('hello'), 400, code);
  await web.call('POST', '/move', Buffer.concat([file.subarray(0, 4096), Buffer.alloc(8192, 7)]), 400, code);
  assert.equal((await web.call('GET', '/welcome')).data.setup, true);
  assert.equal((await web.call('POST', '/move', file, 200, code)).data.events, 2);
  await web.call('POST', '/move', file, 400, code);
  assert.deepEqual(readdirSync(web.dir).filter((f) => f.startsWith('moving')), []);
  await web.call('GET', '/state', undefined, 401, ann);
  const there = { cookie: (await web.call('POST', '/login', { email: 'ann@example.com', password: 'password1' })).cookie };
  assert.deepEqual((await web.call('GET', range, undefined, 200, there)).data, before);
  const state = (await web.call('GET', '/state', undefined, 200, there)).data;
  assert.equal(state.user.admin, true);
  assert.equal(state.calendars[0].invites.length, 1);
  assert.notEqual(state.pushKey, (await home.call('GET', '/state', undefined, 200, ann)).data.pushKey);
});
