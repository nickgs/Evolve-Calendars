import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.ts';

type App = ReturnType<typeof createApp>;
const dirs: string[] = [];
const closers: (() => void)[] = [];
const folder = () => {
  dirs.push(mkdtempSync(join(tmpdir(), 'evolve-mirror-')));
  return dirs.at(-1)!;
};
after(() => {
  for (const c of closers.reverse()) {
    try {
      c();
    } catch {}
  }
  dirs.forEach((d) => rmSync(d, { recursive: true, force: true }));
});
const until = async (what: string, fn: () => Promise<unknown> | unknown) => {
  for (let i = 0; i < 300; i++) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out: ${what}`);
};

class Client {
  cookie = '';
  base: string;
  constructor(base: string) {
    this.base = base;
  }
  async call(method: string, path: string, body?: unknown, expect = 200) {
    const r = await fetch(`${this.base}/api${path}`, { method, headers: { 'x-evolve': '1', 'content-type': 'application/json', cookie: this.cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
    const c = r.headers.get('set-cookie');
    if (c) this.cookie = c.split(';')[0]!;
    const data = await r.json();
    assert.equal(r.status, expect, `${method} ${path}: ${JSON.stringify(data)}`);
    return data;
  }
  titles = async () => (await this.call('GET', '/events?from=2027-01-01&to=2027-01-31')).map((o: any) => `${o.title} ${o.start.slice(8, 10)}`).sort();
}

async function world() {
  const siteDir = folder();
  let site: App | null = null;
  let port = 0;
  let loseAnswerTo = '';
  const lost: string[] = [];
  const up = async () => {
    site = createApp({ dir: siteDir, url: 'http://localhost', clientDir: '/nonexistent', hosted: true, setupCode: 'code words' });
    port = await site.listen(0, '127.0.0.1');
    site.reminders.stop();
  };
  const down = () => {
    site?.close();
    site = null;
  };
  await up();
  const road = createServer((req, res) => {
    if (!site) return void res.writeHead(502, { 'content-type': 'text/html' }).end('<h1>Bad gateway</h1>');
    const forward = request({ port, host: '127.0.0.1', method: req.method, path: req.url, headers: req.headers }, (r) => {
      if (loseAnswerTo && `${req.method} ${req.url}`.startsWith(loseAnswerTo)) {
        lost.push(loseAnswerTo);
        loseAnswerTo = '';
        r.resume();
        return void req.socket.destroy();
      }
      res.writeHead(r.statusCode!, r.headers);
      res.flushHeaders();
      r.pipe(res);
      r.on('error', () => res.destroy());
      r.on('close', () => res.end());
    });
    forward.on('error', () => res.destroy());
    req.pipe(forward);
  });
  await new Promise<void>((ok) => road.listen(0, '127.0.0.1', ok));
  const address = `http://127.0.0.1:${(road.address() as { port: number }).port}`;
  closers.push(() => road.closeAllConnections(), () => road.close(), down);
  const computer = async (dir = folder()) => {
    const app = createApp({ dir, url: 'http://localhost', clientDir: '/nonexistent', hosted: false, site: address });
    const base = `http://127.0.0.1:${await app.listen(0, '127.0.0.1')}`;
    app.reminders.stop();
    let open = true;
    const close = () => {
      if (open) app.close();
      open = false;
    };
    closers.push(close);
    return { app, dir, me: new Client(base), close };
  };
  const synced = (c: { app: App; me: Client }) => until('sync', async () => {
    const s = (await c.me.call('GET', '/state')).sync;
    return s.online && !s.waiting;
  });
  return { up, down, address, computer, synced, web: () => new Client(address), loseAnswerTo: (v: string) => (loseAnswerTo = v), lost, site: () => site! };
}
const add = async (admin: Client, who: Client, name: string) => {
  const p = person(name);
  const { link } = await admin.call('POST', '/people', { name: p.name, email: p.email });
  return who.call('POST', '/reset', { token: new URL(link).searchParams.get('reset'), password: p.password });
};
const person = (name: string) => ({ name, email: `${name.toLowerCase()}@example.com`, password: 'password1', tz: 'America/New_York' });
const event = (calendarId: number, title: string, day: string, more = {}) => ({ calendarId, title, start: `2027-01-${day}T10:00`, end: `2027-01-${day}T11:00`, allDay: false, tz: 'America/New_York', repeat: null, reminders: [], style: {}, location: '', notes: '', categoryId: null, remindWho: null, ...more });

test('a computer keeps working while the site is down, then catches up both ways', async () => {
  const w = await world();
  const web = w.web();
  await web.call('POST', '/signup', { ...person('Ann'), code: 'code words' });
  const cal = (await web.call('GET', '/state')).calendars[0].id;
  await web.call('POST', '/events', event(cal, 'Before', '04'));
  let mac = await w.computer();
  await mac.me.call('GET', '/state', undefined, 401);
  await mac.me.call('POST', '/login', { email: 'ann@example.com', password: 'wrong' }, 400);
  await mac.me.call('POST', '/login', { email: 'ann@example.com', password: 'password1' });
  assert.deepEqual(await mac.me.titles(), ['Before 04']);
  await mac.me.call('POST', '/events', event(cal, 'Made on the computer', '05'));
  await until('the change to reach the site', async () => (await web.titles()).length === 2);
  await web.call('POST', '/events', event(cal, 'Made on the web', '06'));
  await until('the change to reach the computer', async () => (await mac.me.titles()).length === 3);

  w.down();
  await until('the computer to notice', async () => !(await mac.me.call('GET', '/state')).sync.online);
  const a = await mac.me.call('POST', '/events', event(cal, 'Offline A', '07'));
  const b = await mac.me.call('POST', '/events', event(cal, 'Offline B', '08'));
  await mac.me.call('PUT', `/events/${a.id}`, event(cal, 'Offline A moved', '09'));
  await mac.me.call('DELETE', `/events/${b.id}?scope=all&day=2027-01-08`);
  const before = (await mac.me.call('GET', '/events?from=2027-01-01&to=2027-01-31')).find((o: any) => o.title === 'Before');
  await mac.me.call('PUT', `/events/${before.id}`, event(cal, 'Before, renamed', '04'));
  await mac.me.call('PUT', `/events/${before.id}`, event(cal, 'Before, renamed twice', '04'));
  const weekly = await mac.me.call('POST', '/events', event(cal, 'Weekly', '11', { repeat: { freq: 'week', interval: 1, end: { type: 'never' } } }));
  await mac.me.call('PUT', `/events/${weekly.id}`, { ...event(cal, 'Weekly, one moved', '19'), scope: 'one', day: '2027-01-18' });
  await mac.me.call('DELETE', `/events/${weekly.id}?scope=following&day=2027-01-25`);
  await mac.me.call('PATCH', '/me', { prefs: { view: 'week' } });
  await mac.me.call('POST', '/calendars', { name: 'Needs the site' }, 503);
  const now = ['Before, renamed twice 04', 'Made on the computer 05', 'Made on the web 06', 'Offline A moved 09', 'Weekly 11', 'Weekly, one moved 19'];
  assert.deepEqual(await mac.me.titles(), now);
  const waiting = (await mac.me.call('GET', '/state')).sync.waiting;
  assert.ok(waiting >= 10, String(waiting));

  mac.close();
  const again = await w.computer(mac.dir);
  again.me.cookie = mac.me.cookie;
  mac = again;
  assert.deepEqual(await mac.me.titles(), now);
  assert.equal((await mac.me.call('GET', '/state')).sync.waiting, waiting);

  await w.up();
  await w.synced(mac);
  assert.deepEqual(await web.titles(), now);
  assert.deepEqual(await mac.me.titles(), now);
  const s = await mac.me.call('GET', '/state');
  assert.deepEqual(s.sync.notes, []);
  assert.equal((await web.call('GET', '/state')).user.prefs.view, 'week');
  await mac.me.call('PUT', `/events/${a.id}`, event(cal, 'Same event, later', '10'));
  await until('a later change to the same event', async () => (await web.titles()).includes('Same event, later 10'));
  assert.equal((await web.titles()).length, now.length);
});

test('a change whose answer got lost is not made twice', async () => {
  const w = await world();
  const web = w.web();
  await web.call('POST', '/signup', { ...person('Ann'), code: 'code words' });
  const cal = (await web.call('GET', '/state')).calendars[0].id;
  const pc = await w.computer();
  await pc.me.call('POST', '/login', { email: 'ann@example.com', password: 'password1' });
  await w.synced(pc);
  w.loseAnswerTo('POST /api/events');
  await pc.me.call('POST', '/events', event(cal, 'Once', '04'));
  await until('the answer to be lost', () => w.lost.length);
  await w.synced(pc);
  assert.deepEqual(await web.titles(), ['Once 04']);
  assert.deepEqual(await pc.me.titles(), ['Once 04']);
});

test('when two people change one event, the later change stays and the computer says so', async () => {
  const w = await world();
  const ann = w.web();
  await ann.call('POST', '/signup', { ...person('Ann'), code: 'code words' });
  const cal = (await ann.call('GET', '/state')).calendars[0].id;
  const ids: Record<string, number> = {};
  for (const [title, day] of [['Theirs later', '04'], ['Mine later', '05'], ['Gone', '06'], ['Deleted here', '07']] as const) ids[title] = (await ann.call('POST', '/events', event(cal, title, day))).id;
  const pc = await w.computer();
  await pc.me.call('POST', '/signup', person('Ben'), 403);
  await add(ann, pc.me, 'Ben');
  const link = (await ann.call('POST', `/calendars/${cal}/invites`, { email: 'ben@example.com', role: 'editor' })).link;
  await pc.me.call('POST', '/join', { token: new URL(link).searchParams.get('invite') });
  await w.synced(pc);
  const here = Object.fromEntries((await pc.me.call('GET', '/events?from=2027-01-01&to=2027-01-31')).map((o: any) => [o.title, o.id]));
  const pause = () => new Promise((r) => setTimeout(r, 30));

  const sendOnly = (pc.app.mirror as any).sync;
  (pc.app.mirror as any).sync = async () => {};
  await pc.me.call('PUT', `/events/${here['Theirs later']}`, event(cal, 'Ben early', '14'));
  await pause();
  await ann.call('PUT', `/events/${ids['Theirs later']}`, event(cal, 'Ann late', '24'));
  await ann.call('PUT', `/events/${ids['Mine later']}`, event(cal, 'Ann early', '25'));
  await ann.call('DELETE', `/events/${ids.Gone}?scope=all&day=2027-01-06`);
  await pause();
  await pc.me.call('PUT', `/events/${here['Mine later']}`, event(cal, 'Ben late', '15'));
  await pc.me.call('PUT', `/events/${here.Gone}`, event(cal, 'Ben edits a deleted event', '16'));
  await pc.me.call('DELETE', `/events/${here['Deleted here']}?scope=all&day=2027-01-07`);
  (pc.app.mirror as any).sync = sendOnly;
  pc.app.mirror!.poke();
  await until('sync', async () => !(await pc.me.call('GET', '/state')).sync.waiting);
  await w.synced(pc);
  const end = ['Ann late 24', 'Ben late 15'];
  await until('both to match', async () => JSON.stringify(await pc.me.titles()) === JSON.stringify(end));
  assert.deepEqual(await ann.titles(), end);
  const notes = (await pc.me.call('GET', '/state')).sync.notes;
  assert.equal(notes.length, 3);
  assert.match(notes[0].text, /Theirs later.*newer version was kept/);
  assert.match(notes[1].text, /Mine later.*newer, so it was kept/);
  assert.match(notes[2].text, /Gone.*no longer exists/);
  for (const n of notes) await pc.me.call('POST', '/sync/notes', { id: n.id });
  assert.deepEqual((await pc.me.call('GET', '/state')).sync.notes, []);
});

test('sharing, roles, choosing calendars and signing out work through a computer', async () => {
  const w = await world();
  const ann = w.web();
  await ann.call('POST', '/signup', { ...person('Ann'), code: 'code words' });
  const annCal = (await ann.call('GET', '/state')).calendars[0].id;
  await ann.call('POST', '/events', event(annCal, 'Ann event', '04'));
  const pc = await w.computer();
  await add(ann, pc.me, 'Ben');
  const benCal = (await pc.me.call('GET', '/state')).calendars[0].id;
  assert.deepEqual(await pc.me.titles(), []);
  await pc.me.call('POST', '/events', event(benCal, 'Ben event', '05'));
  assert.equal((await ann.call('POST', `/calendars/${annCal}/invites`, { email: 'ben@example.com', role: 'viewer' })).name, 'Ben');
  await until('the invitation', async () => (await pc.me.call('GET', '/state')).invitations.length);
  await pc.me.call('POST', '/join', { id: (await pc.me.call('GET', '/state')).invitations[0].id });
  assert.deepEqual(await pc.me.titles(), ['Ann event 04']);
  await pc.me.call('POST', '/events', event(annCal, 'Not allowed', '05'), 403);
  await pc.me.call('PUT', '/shown', { calendars: [annCal, benCal] });
  assert.deepEqual(await pc.me.titles(), ['Ann event 04', 'Ben event 05']);
  await w.synced(pc);
  assert.deepEqual(await ann.titles(), ['Ann event 04']);
  await pc.me.call('POST', `/calendars/${benCal}/invites`, { email: 'cat@example.com', role: 'viewer' }, 400);
  await pc.me.call('POST', '/people', { name: 'Cat', email: 'cat@example.com' }, 403);
  await ann.call('POST', '/people', { name: 'Cat', email: 'cat@example.com' });
  const made = await pc.me.call('POST', `/calendars/${benCal}/invites`, { email: 'cat@example.com', role: 'viewer' });
  assert.equal(made.name, 'Cat');
  assert.equal((await pc.me.call('GET', '/state')).calendars.find((c: any) => c.id === benCal).invites[0].link, made.link);
  await ann.call('DELETE', `/calendars/${annCal}/members/${(await pc.me.call('GET', '/state')).user.id}`);
  await until('the calendar to go away', async () => (await pc.me.call('GET', '/state')).calendars.length === 1);
  assert.deepEqual(await pc.me.titles(), ['Ben event 05']);

  w.down();
  await until('the computer to notice', async () => !(await pc.me.call('GET', '/state')).sync.online);
  await pc.me.call('POST', '/events', event(benCal, 'Unsent', '06'));
  await pc.me.call('POST', '/logout', {}, 409);
  const old = pc.me.cookie;
  await pc.me.call('POST', '/logout', { force: true });
  pc.me.cookie = old;
  await pc.me.call('GET', '/state', undefined, 401);
  for (const t of ['users', 'events', 'calendars', 'outbox', 'copies', 'sessions']) assert.equal(pc.app.db.get(`SELECT count(*) AS n FROM ${t}`)!.n, 0, t);
  await pc.me.call('POST', '/login', { email: 'ben@example.com', password: 'password1' }, 503);
  await w.up();
  await until('the site to hear about signing out', () => w.site().db.get('SELECT count(*) AS n FROM sessions')!.n === 1);
  await pc.me.call('POST', '/login', { email: 'ben@example.com', password: 'password1' });
  assert.deepEqual(await pc.me.titles(), ['Ben event 05']);
});

test('losing the sign-in keeps unsent changes for the same person', async () => {
  const w = await world();
  const web = w.web();
  await web.call('POST', '/signup', { ...person('Ann'), code: 'code words' });
  await add(web, w.web(), 'Ben');
  const cal = (await web.call('GET', '/state')).calendars[0].id;
  const pc = await w.computer();
  await pc.me.call('POST', '/login', { email: 'ann@example.com', password: 'password1' });
  await w.synced(pc);
  w.down();
  await pc.me.call('POST', '/events', event(cal, 'Kept', '04'));
  await w.up();
  w.site().db.run('DELETE FROM sessions');
  await until('the computer to ask for the password', async () => (await fetch(`${pc.me.base}/api/state`, { headers: { cookie: pc.me.cookie } })).status === 401);
  await pc.me.call('POST', '/login', { email: 'ben@example.com', password: 'password1' }, 409);
  await pc.me.call('POST', '/login', { email: 'ann@example.com', password: 'password1' });
  await w.synced(pc);
  assert.deepEqual(await pc.me.titles(), ['Kept 04']);
  const annWeb = w.web();
  await annWeb.call('POST', '/login', { email: 'ann@example.com', password: 'password1' });
  assert.deepEqual(await annWeb.titles(), ['Kept 04']);
});

test('reminders come from the computer while the site is down, and old ones are not repeated', async () => {
  const w = await world();
  const web = w.web();
  await web.call('POST', '/signup', { ...person('Ann'), tz: 'UTC', code: 'code words' });
  const cal = (await web.call('GET', '/state')).calendars[0].id;
  const at = (min: number) => new Date(Math.ceil(Date.now() / 60000) * 60000 + min * 60000).toISOString().slice(0, 16);
  const soon = (title: string, min: number) => ({ ...event(cal, title, '04'), tz: 'UTC', start: at(min), end: at(min + 60), reminders: [{ minutes: 0, alert: true, email: false }] });
  await web.call('POST', '/events', soon('Already began', -10));
  w.site().db.run('UPDATE events SET updated_at=updated_at-86400000');
  const pc = await w.computer();
  await pc.me.call('POST', '/login', { email: 'ann@example.com', password: 'password1' });
  await w.synced(pc);
  w.down();
  await pc.me.call('POST', '/events', soon('Offline reminder', 5));
  pc.app.reminders.tick(Date.now() + 7 * 60000);
  assert.deepEqual((await pc.me.call('GET', '/state')).alerts.map((a: any) => a.title), ['Offline reminder']);
});

test('the sign-in an older app already had is carried over', async () => {
  const w = await world();
  const web = w.web();
  await web.call('POST', '/signup', { ...person('Ann'), code: 'code words' });
  const pc = await w.computer();
  const t = await pc.app.mirror!.adopt(web.cookie);
  pc.me.cookie = `evolve=${t}`;
  assert.equal((await pc.me.call('GET', '/state')).user.name, 'Ann');
  assert.equal(await pc.app.mirror!.adopt(web.cookie), null);
  const other = await w.computer();
  await assert.rejects(other.app.mirror!.adopt('evolve=nonsense'));
});
