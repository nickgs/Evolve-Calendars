import { IANAZone } from 'luxon';
import express, { type NextFunction, type Request, type Response } from 'express';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { Db } from './db.ts';
import { Mailer, type MailConfig } from './mail.ts';
import { moveIn } from './move.ts';
import { Mirror } from './mirror.ts';
import { pushHostAllowed, Reminders } from './reminders.ts';
import { cleanStyle, date, expand, insert, parseRepeat, readFields, remove, scopeOf, update, type EventRow, type Occurrence } from './events.ts';
import { KINDS } from '../shared/holidays.ts';
import { bad, checkPassword, color, email, hashPassword, HttpError, id, plain, same, sha, text, token, zone } from './util.ts';

const SESSION_MS = 90 * 86400000;
const STARTER = [
  ['Work', '#a9c9f5'], ['Personal', '#b6e3b0'], ['Family', '#ffd59a'], ['Birthdays', '#f7b8d3'],
  ['Health', '#a8e3dd'], ['Travel', '#d3c0f5'], ['Important', '#f8aba3'], ['Holidays', '#fbe98a'],
] as const;

export interface Options { dir: string; url: string; clientDir: string; hosted: boolean; setupCode?: string; site?: string; openSignup?: boolean }
export interface User { id: number; email: string; name: string; tz: string; prefs: string; is_admin: number; verified: number; pass: string }
interface Authed extends Request { user: User; sessionHash: string }

export function createApp(o: Options) {
  const db = new Db(o.dir);
  const mailer = new Mailer(db);
  const secure = o.url.startsWith('https:');
  const COOKIE = secure ? '__Host-evolve' : 'evolve';
  const streams = new Map<number, Set<Response>>();
  const emit = (userId: number, type: string, data: unknown) => {
    for (const r of streams.get(userId) ?? []) r.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const reminders = new Reminders(db, mailer, o.url, emit);
  const membersOf = (cal: number) => db.all<{ user_id: number }>('SELECT user_id FROM members WHERE calendar_id=?', cal).map((m) => m.user_id);
  const changed = (...users: number[]) => new Set(users).forEach((u) => emit(u, 'changed', {}));
  const calChanged = (cal: number) => changed(...membersOf(cal));

  const page = join(o.clientDir, 'index.html');
  const build = existsSync(page) ? sha(readFileSync(page, 'utf8')).slice(0, 12) : '';

  const mirror = o.site ? new Mirror(db, o.site, reminders, (u) => changed(u)) : null;

  const app = express();
  app.disable('x-powered-by');
  if (o.hosted) app.set('trust proxy', Number(process.env.TRUST_PROXY ?? 1));
  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
    });
    if (secure) res.set('Strict-Transport-Security', 'max-age=31536000');
    next();
  });

  const api = express.Router();
  api.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (req.method !== 'GET' && req.get('x-evolve') !== '1') return next(new HttpError(403, 'Request refused.'));
    next();
  });
  api.use(express.json({ limit: '400kb' }));

  const hits = new Map<string, { n: number; until: number }>();
  const limit = (key: string, max: number, ms: number) => {
    const now = Date.now();
    if (hits.size > 20000) for (const [k, v] of hits) if (v.until < now) hits.delete(k);
    const h = hits.get(key);
    if (!h || h.until < now) hits.set(key, { n: 1, until: now + ms });
    else if (++h.n > max) throw new HttpError(429, 'Too many tries. Wait a few minutes and try again.');
  };

  const readCookie = (req: Request) => req.headers.cookie?.split(/;\s*/).find((c) => c.startsWith(COOKIE + '='))?.slice(COOKIE.length + 1);
  const cookieOpts = { httpOnly: true, sameSite: 'lax', secure, path: '/' } as const;
  const signIn = (res: Response, userId: number) => {
    const t = token();
    db.run('INSERT INTO sessions(token,user_id,expires_at) VALUES(?,?,?)', sha(t), userId, Date.now() + SESSION_MS);
    res.cookie(COOKIE, t, { ...cookieOpts, maxAge: SESSION_MS });
  };
  const emailToken = (userId: number, kind: string, ms: number) => {
    const t = token();
    db.run('INSERT INTO email_tokens(token,user_id,kind,expires_at) VALUES(?,?,?,?)', sha(t), userId, kind, Date.now() + ms);
    return t;
  };
  const takeToken = (t: unknown, kind: string): number => {
    const h = sha(String(t ?? ''));
    const row = db.get('SELECT user_id FROM email_tokens WHERE token=? AND kind=? AND expires_at>?', h, kind, Date.now());
    if (!row) throw bad('That link has expired or was already used.');
    db.run('DELETE FROM email_tokens WHERE token=?', h);
    return row.user_id;
  };
  const sendVerify = (u: { id: number; email: string }) =>
    mailer.queue(u.email, 'Confirm your email', ['Confirm your email', 'This lets people share their calendars with you in Evolve Calendars.'], { label: 'Confirm email', url: `${o.url}/?verify=${emailToken(u.id, 'verify', 7 * 86400000)}` });
  const password = (v: unknown) => {
    if (typeof v !== 'string' || v.length < 8) throw bad('Use a password with at least 8 characters.');
    if (v.length > 200) throw bad('That password is too long.');
    return v;
  };

  const newCalendar = (userId: number, name: string) => {
    const now = Date.now();
    const cal = db.run('INSERT INTO calendars(name,created_at) VALUES(?,?)', name, now).id;
    db.run("INSERT INTO members(calendar_id,user_id,role,joined_at) VALUES(?,?,'owner',?)", cal, userId, now);
    STARTER.forEach(([n, c], i) => db.run('INSERT INTO categories(calendar_id,name,color,position) VALUES(?,?,?,?)', cal, n, c, i));
    return cal;
  };

  api.get('/health', (_req, res) => void res.json({ app: 'evolve-calendars', copies: 1 }));

  if (mirror) mirror.beforeSignIn(api, signIn);

  const decode = (s = '') => {
    try {
      return decodeURIComponent(s);
    } catch {
      return '';
    }
  };
  const empty = () => !db.get('SELECT 1 FROM users LIMIT 1');
  const checkSetup = (req: Request, code: unknown) => {
    limit(`setup:${req.ip}`, 10, 900000);
    limit('setup', 100, 3600000);
    if (!empty()) throw bad('This calendar is already set up.');
    if (!o.setupCode) throw new HttpError(403, 'The setup code has not been chosen on the server yet.');
    if (typeof code !== 'string' || !same(code.trim(), o.setupCode.trim())) throw new HttpError(403, 'That setup code is not right.');
  };
  api.get('/welcome', (_req, res) => void res.json({ setup: o.hosted && empty(), signup: !!o.openSignup || empty() }));
  api.post('/move', (req, _res, next) => {
    if (!o.hosted) throw new HttpError(404, 'Not found.');
    checkSetup(req, decode(req.get('x-setup-code')));
    next();
  }, express.raw({ type: 'application/octet-stream', limit: '50mb' }), (req, res) => void res.json(moveIn(db, req.body)));

  api.post('/signup', async (req, res) => {
    limit(`signup:${req.ip}`, 20, 3600000);
    const starting = o.hosted && empty();
    if (!o.openSignup && !empty()) throw new HttpError(403, 'Accounts on this calendar are made by the person who runs it. Ask them to add you.');
    if (starting) checkSetup(req, req.body.code);
    const invited = () => (typeof req.body.invite === 'string' ? inviteByToken(req.body.invite) : undefined);
    const name = text(req.body.name, 'Your name', 80);
    const mail = email(req.body.email);
    const tz = zone(req.body.tz);
    const pass = await hashPassword(password(req.body.password));
    const { u: uid, joined } = db.tx(() => {
      if (db.get('SELECT 1 FROM users WHERE email=?', mail)) throw bad('An account with that email already exists. Sign in instead.');
      const first = empty();
      if (starting && !first) throw bad('This calendar is already set up.');
      const i = invited();
      const u = db.run('INSERT INTO users(email,name,pass,tz,is_admin,created_at) VALUES(?,?,?,?,?,?)', mail, name, pass, tz, first ? 1 : 0, Date.now()).id;
      newCalendar(u, `${name.split(' ')[0]}'s calendar`.slice(0, 80));
      if (i) acceptInvite(i, u);
      return { u, joined: !!i };
    });
    sendVerify({ id: uid, email: mail });
    signIn(res, uid);
    if (joined) db.all('SELECT calendar_id FROM members WHERE user_id=?', uid).forEach((m) => calChanged(m.calendar_id));
    res.json({ ok: true, joined });
  });
  api.post('/login', async (req, res) => {
    const mail = email(req.body.email);
    limit(`login:${req.ip}`, 60, 900000);
    limit(`login:${req.ip}:${mail}`, 10, 900000);
    const u = db.get<User>('SELECT * FROM users WHERE email=?', mail);
    if (!(await checkPassword(String(req.body.password ?? '').slice(0, 200), u?.pass))) throw bad('That email and password do not match.');
    hits.delete(`login:${req.ip}:${mail}`);
    signIn(res, u!.id);
    res.json({ ok: true });
  });
  api.post('/forgot', (req, res) => {
    const mail = email(req.body.email);
    limit(`forgot:${req.ip}`, 10, 3600000);
    limit(`forgot:${mail}`, 4, 3600000);
    const u = db.get<User>('SELECT * FROM users WHERE email=?', mail);
    if (u) {
      const url = `${o.url}/?reset=${emailToken(u.id, 'reset', 3600000)}`;
      if (!mailer.queue(u.email, 'Reset your password', ['Reset your password', 'This link works for one hour. Ignore this email if you did not ask for it.'], { label: 'Choose a new password', url }) && !o.hosted) mailer.saveLocally('password-reset.txt', `Open this link within one hour to choose a new password:\n${url}\n`);
    }
    res.json({ emailed: mailer.on, savedLocally: !mailer.on && !o.hosted });
  });
  api.post('/reset', async (req, res) => {
    limit(`reset:${req.ip}`, 20, 3600000);
    const pass = await hashPassword(password(req.body.password));
    const uid = takeToken(req.body.token, 'reset');
    db.run('UPDATE users SET pass=? WHERE id=?', pass, uid);
    if (mailer.on) db.run('UPDATE users SET verified=1 WHERE id=?', uid);
    db.run('DELETE FROM sessions WHERE user_id=?', uid);
    signIn(res, uid);
    res.json({ ok: true });
  });
  api.post('/verify', (req, res) => {
    const uid = takeToken(req.body.token, 'verify');
    db.run('UPDATE users SET verified=1 WHERE id=?', uid);
    changed(uid);
    res.json({ ok: true });
  });
  const inviteByToken = (t: string) =>
    db.get('SELECT i.*, c.name AS calendar, u.name AS inviter FROM invites i JOIN calendars c ON c.id=i.calendar_id JOIN users u ON u.id=i.invited_by WHERE i.token=? AND i.created_at>?', t, Date.now() - 30 * 86400000);
  const show = (userId: number, cals: number[]) => db.run(`UPDATE members SET shown=calendar_id IN (${cals.map(Number).join(',')}) WHERE user_id=?`, userId);
  const keepOneShown = (...users: number[]) => {
    for (const u of users) if (!db.get('SELECT 1 FROM members WHERE user_id=? AND shown=1', u)) db.run("UPDATE members SET shown=1 WHERE user_id=? AND calendar_id=(SELECT calendar_id FROM members WHERE user_id=? ORDER BY role<>'owner', joined_at LIMIT 1)", u, u);
  };
  const acceptInvite = (i: { id: number; calendar_id: number; role: string }, userId: number) => {
    db.run('INSERT OR IGNORE INTO members(calendar_id,user_id,role,joined_at) VALUES(?,?,?,?)', i.calendar_id, userId, i.role, Date.now());
    show(userId, [i.calendar_id]);
    db.run('DELETE FROM invites WHERE id=?', i.id);
  };
  api.get('/invite/:token', (req, res) => {
    limit(`invite:${req.ip}`, 100, 900000);
    const i = inviteByToken(req.params.token);
    if (!i) throw new HttpError(404, 'This invitation has expired or was already used.');
    res.json({ calendar: i.calendar, inviter: i.inviter, role: i.role, email: i.email, hasAccount: !!db.get('SELECT 1 FROM users WHERE email=?', i.email) });
  });

  api.use((req, _res, next) => {
    const t = readCookie(req);
    const h = t ? sha(t) : '';
    const u = t && db.get<User>('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.expires_at>?', h, Date.now());
    if (!u) return next(new HttpError(401, 'Sign in first.'));
    Object.assign(req, { user: u, sessionHash: h });
    next();
  });
  const me = (req: Request) => (req as Authed).user;
  const viewer = (req: Request) => ({ tz: me(req).tz, ownZone: !!JSON.parse(me(req).prefs).ownZone });
  api.use((req, _res, next) => {
    const zone = req.get('x-evolve-zone');
    const u = me(req);
    if (zone && zone !== u.tz && !JSON.parse(u.prefs).tzFixed && IANAZone.isValidZone(zone)) (req as Authed).user = { ...u, tz: zone };
    next();
  });

  const canReceive = (u: User, i: { user_id: number | null }) => !!u.verified || (!mailer.on && (!o.hosted || i.user_id === u.id));
  const roleIn = (user: User, cal: number): string | undefined => db.get('SELECT role FROM members WHERE calendar_id=? AND user_id=?', cal, user.id)?.role;
  const need = (user: User, cal: number, level: 'viewer' | 'editor' | 'owner') => {
    const role = roleIn(user, cal);
    if (!role) throw new HttpError(404, 'That calendar was not found.');
    if (level === 'owner' && role !== 'owner') throw new HttpError(403, 'Only the owner of this calendar can do that.');
    if (level === 'editor' && role === 'viewer') throw new HttpError(403, 'You can view this calendar but not change it.');
  };
  const eventFor = (req: Request, level: 'viewer' | 'editor') => {
    const e = db.get<EventRow>('SELECT * FROM events WHERE id=?', id(req.params.id));
    if (!e || !roleIn(me(req), e.calendar_id)) throw new HttpError(404, 'That event no longer exists.');
    need(me(req), e.calendar_id, level);
    return e;
  };

  if (mirror) mirror.afterSignIn(api, COOKIE, cookieOpts);

  const answered = (req: Request, res: Response) => {
    const key = req.get('x-evolve-key');
    const row = key && db.get('SELECT answer FROM answers WHERE key=? AND user_id=?', key, me(req).id);
    if (row) res.json(JSON.parse(row.answer));
    return !!row;
  };
  const commit = (req: Request, res: Response, change: () => { id?: number; events?: number[]; over?: boolean; title?: string } | void) => {
    const answer = db.tx(() => {
      const { id: made, events = [], over, title = '' } = change() ?? {};
      const stamps = Object.fromEntries(events.flatMap((e) => db.all<{ id: number; updated_at: number }>('SELECT id,updated_at FROM events WHERE id=?', e).map((x) => [x.id, x.updated_at])));
      const a = { ok: true, ...(made ? { id: made } : {}), stamps, ...(over ? { over } : {}) };
      const key = req.get('x-evolve-key');
      if (key) db.run('INSERT INTO answers(key,user_id,at,answer) VALUES(?,?,?,?)', key.slice(0, 80), me(req).id, Date.now(), JSON.stringify(a));
      mirror?.queue(req, title, made);
      return a;
    });
    res.json(answer);
    mirror?.poke();
  };
  const changedElsewhere = (req: Request, e: EventRow) => {
    const base = req.get('x-evolve-base');
    if (!base || e.updated_at === Number(base)) return false;
    if (e.updated_at > Date.now() - Math.max(0, Number(req.get('x-evolve-age')) || 0)) throw new HttpError(409, 'It was changed somewhere else after you changed it here, so the newer version was kept.');
    return true;
  };

  api.post('/logout', (req, res) => {
    db.run('DELETE FROM sessions WHERE token=?', (req as Authed).sessionHash);
    if (typeof req.body?.endpoint === 'string') db.run('DELETE FROM push_subs WHERE endpoint=? AND user_id=?', req.body.endpoint, me(req).id);
    res.clearCookie(COOKIE, cookieOpts).json({ ok: true });
  });

  const stateOf = (u: User) => {
    const cals = db.all('SELECT c.id,c.name,m.role,m.shown FROM members m JOIN calendars c ON c.id=m.calendar_id WHERE m.user_id=? ORDER BY m.role<>\'owner\', m.joined_at', u.id).map((c) => ({
      ...c, shown: !!c.shown,
      categories: db.all('SELECT id,name,color,style FROM categories WHERE calendar_id=? ORDER BY position,id', c.id).map((x) => ({ ...x, style: JSON.parse(x.style) })),
      members: db.all("SELECT u.id,u.name,u.email,m.role FROM members m JOIN users u ON u.id=m.user_id WHERE m.calendar_id=? ORDER BY m.role<>'owner',u.name", c.id),
      invites: c.role === 'owner' ? db.all('SELECT id,email,role,token FROM invites WHERE calendar_id=? ORDER BY id', c.id).map((i) => ({ id: i.id, email: i.email, role: i.role, link: `${o.url}/?invite=${i.token}` })) : [],
    }));
    return {
      user: { id: u.id, name: u.name, email: u.email, tz: u.tz, admin: !!u.is_admin, verified: !!u.verified, prefs: JSON.parse(u.prefs) },
      calendars: cals,
      invitations: db.all('SELECT i.id,i.role,i.user_id,c.name AS calendar,x.name AS inviter FROM invites i JOIN calendars c ON c.id=i.calendar_id JOIN users x ON x.id=i.invited_by WHERE i.email=? AND i.created_at>?', u.email, Date.now() - 30 * 86400000).filter((i) => canReceive(u, i)).map(({ user_id, ...i }) => i),
      alerts: db.all('SELECT id,title,body,day FROM alerts WHERE user_id=? AND seen=0 AND created_at>? ORDER BY id', u.id, Date.now() - 86400000),
      mailOn: mailer.on, hosted: o.hosted, pushKey: reminders.publicKey,
    };
  };
  api.get('/state', (req, res) => {
    const s = { ...stateOf(me(req)), build };
    res.json(mirror ? mirror.dress(s) : s);
  });
  api.get('/copy', (req, res) => {
    const u = me(req);
    const mine = 'IN (SELECT calendar_id FROM members WHERE user_id=?)';
    const body = JSON.stringify({
      state: stateOf(u),
      members: db.all(`SELECT calendar_id,user_id,role,CASE WHEN user_id=? THEN shown ELSE 0 END AS shown,CASE WHEN user_id=? THEN joined_at ELSE 0 END AS joined_at FROM members WHERE calendar_id ${mine} ORDER BY calendar_id,user_id`, u.id, u.id, u.id),
      events: db.all(`SELECT * FROM events WHERE calendar_id ${mine} ORDER BY id`, u.id),
      authors: db.all(`SELECT DISTINCT x.id,x.name FROM users x JOIN events e ON e.created_by=x.id WHERE e.calendar_id ${mine} ORDER BY x.id`, u.id),
    });
    const tag = `"${sha(body)}"`;
    res.set('ETag', tag);
    if (req.get('if-none-match')?.replace(/^W\//, '') === tag) return void res.status(304).end();
    res.type('json').send(body);
  });

  api.get('/stream', (req, res) => {
    const u = me(req).id;
    res.set({ 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    res.write('retry: 3000\n\n');
    const set = streams.get(u) ?? new Set<Response>();
    streams.set(u, set.add(res));
    const beat = setInterval(() => res.write(': ok\n\n'), 25000);
    req.on('close', () => {
      clearInterval(beat);
      set.delete(res);
      if (!set.size) streams.delete(u);
    });
  });

  api.patch('/me', async (req, res) => {
    if (answered(req, res)) return;
    const u = me(req);
    if (req.body.name !== undefined) db.run('UPDATE users SET name=? WHERE id=?', text(req.body.name, 'Your name', 80), u.id);
    if (req.body.tz !== undefined) db.run('UPDATE users SET tz=? WHERE id=?', zone(req.body.tz), u.id);
    if (req.body.prefs) {
      const p = JSON.parse(u.prefs);
      const n = req.body.prefs;
      if (['month', 'week', 'day', 'list'].includes(n.view)) p.view = n.view;
      if (n.weekStart === 0 || n.weekStart === 1) p.weekStart = n.weekStart;
      if (typeof n.clock24 === 'boolean') p.clock24 = n.clock24;
      if (typeof n.tzFixed === 'boolean') p.tzFixed = n.tzFixed;
      if (typeof n.blackout === 'boolean') p.blackout = n.blackout;
      if (typeof n.ownZone === 'boolean') p.ownZone = n.ownZone;
      if (['light', 'dark', 'auto'].includes(n.look)) p.look = n.look;
      if (Array.isArray(n.holidaysOff)) p.holidaysOff = Object.keys(KINDS).filter((k) => n.holidaysOff.includes(k));
      if (Array.isArray(n.places)) p.places = n.places.slice(0, 20).map((x: any) => ({ name: text(x?.name, 'A place', 80), region: text(x?.region, 'Region', 80, false), tz: zone(x?.tz) }));
      if (n.banners && typeof n.banners === 'object') {
        p.banners ??= {};
        for (let m = 1; m <= 12; m++) {
          if (n.banners[m] === null) delete p.banners[m];
          else if (n.banners[m] !== undefined) p.banners[m] = color(n.banners[m]);
        }
      }
      if (Array.isArray(n.hidden)) p.hidden = n.hidden.filter(Number.isSafeInteger).slice(0, 2000);
      db.run('UPDATE users SET prefs=? WHERE id=?', JSON.stringify(p), u.id);
    }
    if (req.body.newPassword !== undefined) {
      limit(`pw:${u.id}`, 10, 900000);
      const pass = password(req.body.newPassword);
      if (!(await checkPassword(String(req.body.password ?? '').slice(0, 200), u.pass))) throw bad('Your current password is not right.');
      db.run('UPDATE users SET pass=? WHERE id=?', await hashPassword(pass), u.id);
      db.run('DELETE FROM sessions WHERE user_id=? AND token<>?', u.id, (req as Authed).sessionHash);
    }
    commit(req, res, () => {});
    changed(u.id);
  });
  api.post('/me/verify', (req, res) => {
    limit(`verify:${me(req).id}`, 4, 3600000);
    res.json({ sent: sendVerify(me(req)) });
  });

  api.post('/calendars', (req, res) => {
    limit(`cal:${me(req).id}`, 50, 86400000);
    const cal = db.tx(() => newCalendar(me(req).id, text(req.body.name, 'A calendar name', 80)));
    changed(me(req).id);
    res.json({ id: cal });
  });
  api.put('/shown', (req, res) => {
    if (answered(req, res)) return;
    const u = me(req);
    if (!Array.isArray(req.body.calendars) || req.body.calendars.length > 500) throw bad('Choose which calendars to show.');
    const mine = new Set(db.all('SELECT calendar_id FROM members WHERE user_id=?', u.id).map((m) => m.calendar_id));
    const pick = (req.body.calendars as unknown[]).map(Number).filter((c) => mine.has(c));
    if (!pick.length) throw bad('Choose at least one calendar to show.');
    commit(req, res, () => void show(u.id, pick));
    changed(u.id);
  });
  api.patch('/calendars/:id', (req, res) => {
    const cal = id(req.params.id);
    need(me(req), cal, 'owner');
    db.run('UPDATE calendars SET name=? WHERE id=?', text(req.body.name, 'A calendar name', 80), cal);
    calChanged(cal);
    res.json({ ok: true });
  });
  api.delete('/calendars/:id', (req, res) => {
    const cal = id(req.params.id);
    need(me(req), cal, 'owner');
    const people = membersOf(cal);
    db.run('DELETE FROM calendars WHERE id=?', cal);
    keepOneShown(...people);
    changed(...people);
    res.json({ ok: true });
  });

  const role = (v: unknown) => (v === 'editor' ? 'editor' : 'viewer');
  api.post('/calendars/:id/invites', (req, res) => {
    const cal = id(req.params.id);
    need(me(req), cal, 'owner');
    limit(`invites:${me(req).id}`, 60, 86400000);
    const to = email(req.body.email);
    if (db.get('SELECT 1 FROM members m JOIN users u ON u.id=m.user_id WHERE m.calendar_id=? AND u.email=?', cal, to)) throw bad('That person already shares this calendar.');
    const t = token();
    const other = db.get('SELECT id,name FROM users WHERE email=?', to);
    if (!o.openSignup && !other) throw bad('Nobody on this calendar has that email address. Ask the person who runs it to add them first.');
    db.run('INSERT INTO invites(calendar_id,email,role,token,invited_by,created_at,user_id) VALUES(?,?,?,?,?,?,?) ON CONFLICT(calendar_id,email) DO UPDATE SET role=excluded.role, token=excluded.token, created_at=excluded.created_at, user_id=excluded.user_id', cal, to, role(req.body.role), t, me(req).id, Date.now(), other?.id ?? null);
    const name = db.get('SELECT name FROM calendars WHERE id=?', cal)!.name;
    const url = `${o.url}/?invite=${t}`;
    const emailed = mailer.queue(to, `${me(req).name} shared a calendar with you`, [`${me(req).name} shared "${name}" with you`, role(req.body.role) === 'editor' ? 'You can see it and add or change events.' : 'You can see everything on it.'], { label: 'Open the calendar', url });
    calChanged(cal);
    if (other) changed(other.id);
    res.json({ link: url, emailed, name: other?.name ?? null });
  });
  api.delete('/invites/:id', (req, res) => {
    const i = db.get('SELECT * FROM invites WHERE id=?', id(req.params.id));
    if (!i) throw new HttpError(404, 'That invitation is gone.');
    if (i.email.toLowerCase() !== me(req).email.toLowerCase()) need(me(req), i.calendar_id, 'owner');
    db.run('DELETE FROM invites WHERE id=?', i.id);
    calChanged(i.calendar_id);
    changed(me(req).id);
    res.json({ ok: true });
  });
  api.post('/join', (req, res) => {
    const u = me(req);
    const byLink = typeof req.body.token === 'string';
    const i = byLink ? inviteByToken(req.body.token) : db.get('SELECT * FROM invites WHERE id=? AND email=? AND created_at>?', id(req.body.id), u.email, Date.now() - 30 * 86400000);
    if (!i || (!byLink && !canReceive(u, i))) throw new HttpError(404, 'This invitation has expired or was already used.');
    db.tx(() => acceptInvite(i, u.id));
    calChanged(i.calendar_id);
    res.json({ ok: true });
  });
  api.patch('/calendars/:id/members/:user', (req, res) => {
    const cal = id(req.params.id);
    need(me(req), cal, 'owner');
    db.run("UPDATE members SET role=? WHERE calendar_id=? AND user_id=? AND role<>'owner'", role(req.body.role), cal, id(req.params.user));
    calChanged(cal);
    res.json({ ok: true });
  });
  api.delete('/calendars/:id/members/:user', (req, res) => {
    const cal = id(req.params.id);
    const who = id(req.params.user);
    need(me(req), cal, who === me(req).id ? 'viewer' : 'owner');
    const people = membersOf(cal);
    if (!db.run("DELETE FROM members WHERE calendar_id=? AND user_id=? AND role<>'owner'", cal, who).changes) throw bad('The owner cannot leave. Delete the calendar instead.');
    keepOneShown(who);
    changed(...people);
    res.json({ ok: true });
  });

  const unhide = (category: number) => {
    for (const u of db.all('SELECT id,prefs FROM users')) {
      const p = JSON.parse(u.prefs);
      if (p.hidden?.includes(category)) db.run('UPDATE users SET prefs=? WHERE id=?', JSON.stringify({ ...p, hidden: p.hidden.filter((x: number) => x !== category) }), u.id);
    }
  };
  api.put('/calendars/:id/categories', (req, res) => {
    const cal = id(req.params.id);
    need(me(req), cal, 'editor');
    if (!Array.isArray(req.body.categories) || req.body.categories.length > 100) throw bad('Up to 100 categories per calendar.');
    const list = (req.body.categories as any[]).map((c) => ({ id: c.id ? id(c.id) : null, name: text(c.name, 'A name for each color', 60), color: color(c.color), style: cleanStyle(c.style) }));
    db.tx(() => {
      const have = new Set(db.all('SELECT id FROM categories WHERE calendar_id=?', cal).map((c) => c.id));
      list.forEach((c, i) => {
        if (c.id && have.delete(c.id)) db.run('UPDATE categories SET name=?,color=?,style=?,position=? WHERE id=?', c.name, c.color, c.style, i, c.id);
        else unhide(db.run('INSERT INTO categories(calendar_id,name,color,style,position) VALUES(?,?,?,?,?)', cal, c.name, c.color, c.style, i).id);
      });
      for (const gone of have) db.run('DELETE FROM categories WHERE id=?', gone);
    });
    calChanged(cal);
    res.json({ ok: true });
  });

  const visible = (u: User) => db.all<EventRow>('SELECT e.* FROM events e JOIN members m ON m.calendar_id=e.calendar_id WHERE m.user_id=? AND m.shown=1', u.id);
  const order = (a: Occurrence, b: Occurrence) => a.start.slice(0, 10).localeCompare(b.start.slice(0, 10)) || Number(b.allDay) - Number(a.allDay) || a.start.localeCompare(b.start) || a.title.localeCompare(b.title);
  api.get('/events', (req, res) => {
    const from = date(req.query.from);
    const to = date(req.query.to);
    if (Date.parse(to) - Date.parse(from) > 800 * 86400000) throw bad('That range is too long.');
    res.json(visible(me(req)).flatMap((e) => expand(e, from, to, viewer(req))).sort(order));
  });
  api.get('/search', (req, res) => {
    const words = text(req.query.q, 'Search', 100, false).toLowerCase().split(/\s+/).filter(Boolean);
    const today = date(req.query.today);
    if (!words.length) return void res.json([]);
    const year = Number(today.slice(0, 4));
    const names = new Map(db.all('SELECT id,name FROM categories').map((c) => [c.id, c.name]));
    const found = visible(me(req))
      .filter((e) => {
        const hay = `${e.title} ${e.location} ${plain(e.notes)} ${names.get(e.category_id) ?? ''}`.toLowerCase();
        return words.every((w) => hay.includes(w));
      })
      .flatMap((e) => {
        if (!e.repeat) return expand(e, '1900-01-01', '2199-12-31', viewer(req));
        const next = expand(e, today, `${year + 5}${today.slice(4, 8)}01`, viewer(req)).slice(0, 1);
        return next.length ? next : expand(e, `${year - 5}${today.slice(4, 8)}01`, today, viewer(req)).slice(-1);
      })
      .sort(order);
    const ahead = found.filter((x) => x.end.slice(0, 10) >= today);
    const past = found.filter((x) => x.end.slice(0, 10) < today).reverse();
    res.json([...ahead, ...past].slice(0, 100));
  });
  api.get('/events/:id', (req, res) => {
    const e = eventFor(req, 'viewer');
    const repeat = parseRepeat(e);
    if (repeat?.freq === 'dates') repeat.dates = [...new Set([e.start.slice(0, 10), ...(repeat.dates ?? [])])].sort();
    res.json({
      id: e.id, calendarId: e.calendar_id, categoryId: e.category_id, title: e.title, location: e.location, notes: e.notes, start: e.start, end: e.end, allDay: !!e.all_day, tz: e.tz,
      repeat, style: JSON.parse(e.style), reminders: JSON.parse(e.reminders), remindWho: e.remind_who ? JSON.parse(e.remind_who) : null, changed: !!e.series_id,
      by: db.get('SELECT name FROM users WHERE id=?', e.created_by)?.name ?? null,
    });
  });
  api.post('/events', (req, res) => {
    if (answered(req, res)) return;
    const f = readFields(db, req.body);
    need(me(req), f.calendar_id, 'editor');
    commit(req, res, () => {
      const made = insert(db, f, me(req).id);
      return { id: made, events: [made], title: f.title };
    });
    calChanged(f.calendar_id);
  });
  api.put('/events/:id', (req, res) => {
    if (answered(req, res)) return;
    const e = eventFor(req, 'editor');
    const f = readFields(db, req.body);
    need(me(req), f.calendar_id, 'editor');
    const over = changedElsewhere(req, e);
    commit(req, res, () => {
      const made = update(db, e, f, scopeOf(req.body.scope), e.repeat ? date(req.body.day) : e.start.slice(0, 10), me(req).id);
      return { id: made, events: [e.id, made], over, title: e.title };
    });
    calChanged(e.calendar_id);
    if (f.calendar_id !== e.calendar_id) calChanged(f.calendar_id);
  });
  api.delete('/events/:id', (req, res) => {
    if (answered(req, res)) return;
    const e = eventFor(req, 'editor');
    const over = changedElsewhere(req, e);
    commit(req, res, () => {
      remove(db, e, scopeOf(req.query.scope), e.repeat && req.query.day ? date(req.query.day) : e.start.slice(0, 10));
      return { events: [e.id], over, title: e.title };
    });
    calChanged(e.calendar_id);
  });

  api.get('/upcoming', (req, res) => void res.json(reminders.upcoming(me(req).id, Date.now())));
  api.post('/alerts/seen', (req, res) => {
    if (answered(req, res)) return;
    const a = req.body.id ? db.get('SELECT title,day FROM alerts WHERE id=? AND user_id=?', id(req.body.id), me(req).id) : { title: text(req.body.title, 'A title', 300), day: date(req.body.day) };
    if (!a) return void res.json({ ok: true });
    req.body = a;
    commit(req, res, () => void db.run('UPDATE alerts SET seen=1 WHERE title=? AND day=? AND user_id=?', a.title, a.day, me(req).id));
  });
  api.post('/push', (req, res) => {
    const s = req.body.sub;
    if (!pushHostAllowed(s?.endpoint) || typeof s?.keys?.p256dh !== 'string' || typeof s?.keys?.auth !== 'string') throw bad('This browser cannot receive alerts.');
    db.run('INSERT INTO push_subs(endpoint,user_id,sub) VALUES(?,?,?) ON CONFLICT(endpoint) DO UPDATE SET user_id=excluded.user_id, sub=excluded.sub', s.endpoint, me(req).id, JSON.stringify({ endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth } }));
    res.json({ ok: true });
  });
  api.delete('/push', (req, res) => {
    db.run('DELETE FROM push_subs WHERE endpoint=? AND user_id=?', String(req.body.endpoint), me(req).id);
    res.json({ ok: true });
  });

  const admin = (req: Request) => {
    if (!me(req).is_admin) throw new HttpError(403, 'Only the person who set up this calendar can change that.');
    if (process.env.SMTP_HOST) throw bad('Email is set up on the server itself.');
  };
  const runs = (req: Request) => {
    if (!me(req).is_admin) throw new HttpError(403, 'Only the person who runs this calendar can do that.');
  };
  const setupLink = (u: { id: number; email: string }, by: string) => {
    db.run("DELETE FROM email_tokens WHERE user_id=? AND kind='reset'", u.id);
    const url = `${o.url}/?reset=${emailToken(u.id, 'reset', 7 * 86400000)}`;
    const emailed = mailer.queue(u.email, 'Your Evolve Calendars account', ['Your calendar is ready', `${by} made an account for you on Evolve Calendars. Choose a password to open it. This link works for 7 days.`], { label: 'Choose a password', url });
    return { link: url, emailed };
  };
  api.get('/people', (req, res) => {
    runs(req);
    res.json(db.all("SELECT id,name,email,is_admin,pass='' AS waiting FROM users ORDER BY name COLLATE NOCASE,id").map((u) => ({ id: u.id, name: u.name, email: u.email, admin: !!u.is_admin, waiting: !!u.waiting })));
  });
  api.post('/people', (req, res) => {
    runs(req);
    limit(`people:${me(req).id}`, 100, 86400000);
    const name = text(req.body.name, 'A name', 80);
    const mail = email(req.body.email);
    const uid = db.tx(() => {
      if (db.get('SELECT 1 FROM users WHERE email=?', mail)) throw bad('Somebody already has an account with that email.');
      const u = db.run("INSERT INTO users(email,name,pass,tz,is_admin,verified,created_at) VALUES(?,?,'',?,0,1,?)", mail, name, me(req).tz, Date.now()).id;
      newCalendar(u, `${name.split(' ')[0]}'s calendar`.slice(0, 80));
      return u;
    });
    res.json({ id: uid, ...setupLink({ id: uid, email: mail }, me(req).name) });
  });
  api.post('/people/:id/link', (req, res) => {
    runs(req);
    limit(`people:${me(req).id}`, 100, 86400000);
    const u = db.get('SELECT id,email FROM users WHERE id=?', id(req.params.id));
    if (!u) throw new HttpError(404, 'That person no longer has an account.');
    res.json(setupLink(u, me(req).name));
  });
  api.delete('/people/:id', (req, res) => {
    runs(req);
    const u = db.get('SELECT id,is_admin FROM users WHERE id=?', id(req.params.id));
    if (!u) throw new HttpError(404, 'That person no longer has an account.');
    if (u.id === me(req).id || u.is_admin) throw bad('The person who runs this calendar cannot be removed.');
    const people = db.tx(() => {
      const theirs = db.all("SELECT calendar_id FROM members WHERE user_id=? AND role='owner'", u.id).map((m) => m.calendar_id as number);
      const seen = db.all('SELECT DISTINCT user_id FROM members WHERE calendar_id IN (SELECT calendar_id FROM members WHERE user_id=?)', u.id).map((m) => m.user_id as number).filter((x) => x !== u.id);
      for (const cal of theirs) db.run('DELETE FROM calendars WHERE id=?', cal);
      db.run('DELETE FROM users WHERE id=?', u.id);
      keepOneShown(...seen);
      return seen;
    });
    for (const r of streams.get(u.id) ?? []) r.end();
    changed(...people);
    res.json({ ok: true });
  });
  api.get('/mail', (req, res) => {
    if (!me(req).is_admin) throw new HttpError(403, 'Only the person who set up this calendar can see that.');
    const c = mailer.config();
    res.json({ config: c && { host: c.host, port: c.port, user: c.user, from: c.from }, fixed: !!process.env.SMTP_HOST, problem: mailer.lastProblem() });
  });
  api.put('/mail', async (req, res) => {
    admin(req);
    const old = mailer.config();
    const host = text(req.body.host, 'Mail server', 200).toLowerCase();
    const user = text(req.body.user, 'Email address', 200);
    const port = Number(req.body.port);
    if (![25, 465, 587, 2525, 1025].includes(port)) throw bad('Use port 587 or 465.');
    const typed = String(req.body.pass ?? '').trim();
    const pass = typed || (old && old.host === host && old.user === user ? old.pass : '');
    if (!pass) throw bad('The app password is needed.');
    const c: MailConfig = { host, port, user, pass: host.includes('gmail') ? pass.replace(/\s+/g, '') : pass, from: email(req.body.from || user) };
    try {
      await mailer.test(c, me(req).email);
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      throw bad(/auth|535|credential|password/i.test(m) ? 'The mail service refused that address and app password.' : `The test email could not be sent. ${m.slice(0, 200)}`);
    }
    db.setSetting('mail', c);
    db.run('UPDATE users SET verified=1 WHERE id=?', me(req).id);
    db.all('SELECT user_id FROM members').forEach((m) => changed(m.user_id));
    res.json({ sentTo: me(req).email });
  });
  api.delete('/mail', (req, res) => {
    admin(req);
    db.run("DELETE FROM settings WHERE key='mail'");
    changed(me(req).id);
    res.json({ ok: true });
  });
  api.use((_req, _res, next) => next(new HttpError(404, 'Not found.')));
  api.use((e: any, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return void res.end();
    const status = e instanceof HttpError ? e.status : e?.status >= 400 && e.status < 500 ? e.status : 500;
    if (status === 500) console.error(e);
    res.status(status).json({ error: e instanceof HttpError ? e.message : status === 500 ? 'Something went wrong. Try again.' : 'That request was not understood.' });
  });
  app.use('/api', api);

  if (existsSync(o.clientDir)) {
    app.use('/assets', express.static(join(o.clientDir, 'assets'), { immutable: true, maxAge: '1y', fallthrough: false }));
    app.use(express.static(o.clientDir, { setHeaders: (res) => void res.set('Cache-Control', 'no-cache') }));
    app.get('/', (_req, res) => res.sendFile(join(o.clientDir, 'index.html')));
  }

  let server: Server | undefined;
  return {
    app, db, mailer, reminders, mirror,
    listen: (port: number, host: string) =>
      new Promise<number>((ok, no) => {
        server = app.listen(port, host, (e?: Error) => {
          if (e) return no(e);
          reminders.start();
          mirror?.start();
          const a = server!.address();
          ok(typeof a === 'object' && a ? a.port : port);
        });
      }),
    close: () => {
      reminders.stop();
      mirror?.stop();
      for (const set of streams.values()) for (const r of set) r.end();
      server?.close();
      server?.closeAllConnections();
      db.raw.close();
    },
  };
}
