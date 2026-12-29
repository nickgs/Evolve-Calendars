import { useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, Check, Copy, Plus, X } from 'lucide-react';
import { api, ApiError, deviceZone, type Calendar, type Category, type Prefs, type State, type Style } from './api.ts';
import { KINDS } from '../../shared/holidays.ts';
import { Dialog, Field, StyleBar } from './ui.tsx';
import { highlight, inkOn, MONTHS, textStyle } from './util.ts';
import { alertsOn, pushSub, turnOff, turnOn } from './notify.ts';
import { phone } from './phone.ts';

const PALETTE = ['#a9c9f5', '#b6e3b0', '#ffd59a', '#f7b8d3', '#a8e3dd', '#d3c0f5', '#f8aba3', '#fbe98a', '#c9d98f', '#e3c7a8', '#9fd3f0', '#c5cbd6'];
type Draft = { key: string; id?: number; name: string; color: string; style: Style };

export function ColorsDialog({ calendar, onClose, reload }: { calendar: Calendar; onClose: () => void; reload: () => Promise<void> }) {
  const [list, setList] = useState<Draft[]>(calendar.categories.map((c: Category) => ({ ...c, key: String(c.id) })));
  const [error, setError] = useState('');
  const set = (i: number, p: Partial<Draft>) => setList(list.map((c, n) => (n === i ? { ...c, ...p } : c)));
  const move = (i: number, by: number) => {
    const next = [...list];
    const [x] = next.splice(i, 1);
    next.splice(i + by, 0, x!);
    setList(next);
  };
  const save = async () => {
    try {
      await api('PUT', `/calendars/${calendar.id}/categories`, { categories: list.map(({ key, ...c }) => c) });
      await reload();
      onClose();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <Dialog
      wide
      title={`Colors for ${calendar.name}`}
      onClose={onClose}
      onSubmit={save}
      footer={
        <>
          <span className="grow error" role="alert">
            {error}
          </span>
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="primary">Save colors</button>
        </>
      }
    >
      <p className="hint">Name each color for what it means. All-day events come first in each day, and then events follow this order, top to bottom. The font and size apply to every event in that color, and any event can still have its own.</p>
      <div className="colors">
        {list.map((c, i) => (
          <div className="colorrow" key={c.key}>
            <input type="color" aria-label={`Color for ${c.name || 'new color'}`} value={c.color} onChange={(e) => set(i, { color: e.target.value })} />
            <input aria-label="Meaning" maxLength={60} autoFocus={!c.id && !c.name} placeholder="What this color means" value={c.name} style={{ ...highlight(c.color), ...textStyle(c.style) }} onChange={(e) => set(i, { name: e.target.value })} />
            <StyleBar value={c.style} onChange={(style) => set(i, { style })} />
            <span className="order">
              <button type="button" className="icon" aria-label={`Move ${c.name} up`} disabled={i === 0} onClick={() => move(i, -1)}>
                <ArrowUp size={16} />
              </button>
              <button type="button" className="icon" aria-label={`Move ${c.name} down`} disabled={i === list.length - 1} onClick={() => move(i, 1)}>
                <ArrowDown size={16} />
              </button>
              <button type="button" className="icon" aria-label={`Remove ${c.name}`} onClick={() => setList(list.filter((_, n) => n !== i))}>
                <X size={16} />
              </button>
            </span>
          </div>
        ))}
      </div>
      <button type="button" className="quiet" onClick={() => setList([...list, { key: `n${Date.now()}`, name: '', color: PALETTE.find((p) => !list.some((c) => c.color === p)) ?? '#c5cbd6', style: {} }])}>
        <Plus size={16} /> Add a color
      </button>
      {calendar.categories.some((c) => !list.some((x) => x.id === c.id)) && <p className="hint">Events in a removed color stay on the calendar without a color.</p>}
    </Dialog>
  );
}

export function ShareDialog({ state, onClose, reload }: { state: State; onClose: () => void; reload: () => Promise<void> }) {
  const [error, setError] = useState('');
  const [name, setName] = useState('');
  const [link, setLink] = useState('');
  const run = async (fn: () => Promise<unknown>) => {
    setError('');
    try {
      await fn();
      await reload();
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    }
  };
  return (
    <Dialog title="Calendars and sharing" onClose={onClose}>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {state.calendars.map((c) => (
        <CalendarCard key={c.id} c={c} state={state} run={run} />
      ))}
      <div className="row newcal">
        <input aria-label="New calendar name" placeholder="New calendar name" maxLength={80} value={name} onChange={(e) => setName(e.target.value)} />
        <button type="button" disabled={!name.trim()} onClick={() => run(() => api('POST', '/calendars', { name })).then((ok) => ok && setName(''))}>
          <Plus size={16} /> Add calendar
        </button>
      </div>
      <div className="row newcal">
        <input aria-label="Invitation link" placeholder="Paste an invitation link" autoComplete="off" value={link} onChange={(e) => setLink(e.target.value)} />
        <button
          type="button"
          disabled={!link.trim()}
          onClick={() =>
            run(async () => {
              const token = link.trim().match(/[?&]invite=([\w-]+)/)?.[1];
              if (!token) throw new Error('That is not an invitation link. Copy the whole link you were sent.');
              await api('POST', '/join', { token });
            }).then((ok) => ok && onClose())
          }
        >
          Open shared calendar
        </button>
      </div>
    </Dialog>
  );
}

function CopyLink({ link }: { link: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="quiet"
      onClick={async () => {
        await navigator.clipboard.writeText(link);
        setDone(true);
        setTimeout(() => setDone(false), 2000);
      }}
    >
      {done ? <Check size={15} /> : <Copy size={15} />} {done ? 'Copied' : 'Copy link'}
    </button>
  );
}

function CalendarCard({ c, state, run }: { c: Calendar; state: State; run: (f: () => Promise<unknown>) => Promise<boolean> }) {
  const [name, setName] = useState(c.name);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState('editor');
  const [note, setNote] = useState('');
  const [sure, setSure] = useState(false);
  const mine = c.role === 'owner';
  const owner = c.members.find((m) => m.role === 'owner');
  const invite = () =>
    run(async () => {
      const r = await api('POST', `/calendars/${c.id}/invites`, { email, role });
      setNote(r.emailed ? `Invitation emailed to ${email}.` : r.name ? `${r.name} already has an account with that email and will see this in Evolve Calendars. If that is not who you meant, cancel the invitation.` : `Nobody has an account with that email yet. Copy the link and send it to them. It lets them make an account and opens this calendar.`);
      setEmail('');
    });
  return (
    <section className="calcard">
      <div className="row">
        {mine ? (
          <input className="calname" aria-label="Calendar name" maxLength={80} value={name} onChange={(e) => setName(e.target.value)} onBlur={() => name.trim() && name !== c.name && run(() => api('PATCH', `/calendars/${c.id}`, { name }))} />
        ) : (
          <h3>{c.name}</h3>
        )}
        {!mine && <span className="hint">Shared by {owner?.name}. You can {c.role === 'editor' ? 'add and change events' : 'view it'}.</span>}
      </div>
      {c.members
        .filter((m) => m.id !== state.user.id && (mine || m.role !== 'owner'))
        .map((m) => (
          <div className="person" key={m.id}>
            <span>
              <b>{m.name}</b> <small>{m.email}</small>
            </span>
            {mine ? (
              <>
                <select aria-label={`What ${m.name} can do`} value={m.role} onChange={(e) => run(() => api('PATCH', `/calendars/${c.id}/members/${m.id}`, { role: e.target.value }))}>
                  <option value="editor">Can edit</option>
                  <option value="viewer">Can view</option>
                </select>
                <button type="button" className="icon" aria-label={`Stop sharing with ${m.name}`} onClick={() => run(() => api('DELETE', `/calendars/${c.id}/members/${m.id}`))}>
                  <X size={16} />
                </button>
              </>
            ) : (
              <span className="hint">{m.role === 'editor' ? 'Can edit' : 'Can view'}</span>
            )}
          </div>
        ))}
      {c.invites.map((i) => (
        <div className="person" key={i.id}>
          <span>
            {i.email} <small>Invited, {i.role === 'editor' ? 'can edit' : 'can view'}</small>
          </span>
          <CopyLink link={i.link} />
          <button type="button" className="icon" aria-label={`Cancel invitation to ${i.email}`} onClick={() => run(() => api('DELETE', `/invites/${i.id}`))}>
            <X size={16} />
          </button>
        </div>
      ))}
      {mine && (
        <div className="row invite">
          <input type="email" aria-label="Email to share with" placeholder="Share with an email address" value={email} onChange={(e) => setEmail(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), void invite())} />
          <select aria-label="What they can do" value={role} onChange={(e) => setRole(e.target.value)}>
            <option value="editor">Can edit</option>
            <option value="viewer">Can view</option>
          </select>
          <button type="button" disabled={!email.trim()} onClick={invite}>
            Share
          </button>
        </div>
      )}
      {note && (
        <p className="hint" role="status">
          {note}
        </p>
      )}
      <div className="row end">
        {sure ? (
          <>
            <span className="grow">{mine ? `Delete “${c.name}” and all its events for everyone?` : `Leave “${c.name}”?`}</span>
            <button type="button" onClick={() => setSure(false)}>
              Keep it
            </button>
            <button type="button" className="danger" onClick={() => run(() => api('DELETE', mine ? `/calendars/${c.id}` : `/calendars/${c.id}/members/${state.user.id}`))}>
              {mine ? 'Delete calendar' : 'Leave'}
            </button>
          </>
        ) : (
          (!mine || state.calendars.filter((x) => x.role === 'owner').length > 1) && (
            <button type="button" className="quiet danger" onClick={() => setSure(true)}>
              {mine ? 'Delete calendar' : 'Leave calendar'}
            </button>
          )
        )}
      </div>
    </section>
  );
}

interface Person { id: number; name: string; email: string; admin: boolean; waiting: boolean }
function People({ me, mailOn }: { me: number; mailOn: boolean }) {
  const [list, setList] = useState<Person[] | null>(null);
  const [f, setF] = useState({ name: '', email: '' });
  const [links, setLinks] = useState<Record<number, string>>({});
  const [sure, setSure] = useState<number | null>(null);
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');
  const load = () => api<Person[]>('GET', '/people').then(setList, () => {});
  useEffect(() => void load(), []);
  const run = async (fn: () => Promise<string>) => {
    setError('');
    setMsg('');
    try {
      setMsg(await fn());
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const sent = (r: { link: string; emailed: boolean }, p: { id: number; name: string; email: string }) => {
    setLinks((x) => ({ ...x, [p.id]: r.link }));
    return r.emailed ? `A link to choose a password was emailed to ${p.email}. It works for 7 days.` : `Copy the link next to ${p.name} and send it to them. It lets them choose a password and works for 7 days.`;
  };
  if (!list) return null;
  return (
    <Field label="People">
      <p className="hint">Only people you add here can sign in. Each one gets a calendar of their own.</p>
      {list.map((p) => (
        <div className="person" key={p.id}>
          <span>
            <b>{p.name}</b> <small>{p.email}</small> {p.waiting && <small>Has not signed in yet</small>}
          </span>
          {links[p.id] && <CopyLink link={links[p.id]!} />}
          {p.id !== me && !p.admin && sure === p.id && (
            <>
              <span className="hint">Deletes their calendars and events.</span>
              <button type="button" className="danger" onClick={() => run(async () => { await api('DELETE', `/people/${p.id}`); setSure(null); return `${p.name} was removed.`; })}>
                Remove
              </button>
              <button type="button" onClick={() => setSure(null)}>
                Cancel
              </button>
            </>
          )}
          {p.id !== me && !p.admin && sure !== p.id && (
            <>
              <button type="button" className="quiet" onClick={() => run(async () => sent(await api('POST', `/people/${p.id}/link`), p))}>
                {p.waiting ? 'New link' : 'Reset password'}
              </button>
              <button type="button" className="icon" aria-label={`Remove ${p.name}`} onClick={() => setSure(p.id)}>
                <X size={16} />
              </button>
            </>
          )}
        </div>
      ))}
      <div className="row invite">
        <input aria-label="Name of the person to add" placeholder="Name" maxLength={80} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
        <input type="email" aria-label="Email of the person to add" placeholder="Email address" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />
        <button
          type="button"
          disabled={!f.name.trim() || !f.email.trim()}
          onClick={() =>
            run(async () => {
              const r = await api('POST', '/people', f);
              setF({ name: '', email: '' });
              return sent(r, { id: r.id, ...f });
            })
          }
        >
          <Plus size={16} /> Add person
        </button>
      </div>
      {!mailOn && <p className="hint">Email is not set up, so links are not sent for you.</p>}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {msg && <p role="status">{msg}</p>}
    </Field>
  );
}

const SERVICES: Record<string, { label: string; host: string; port: number; help?: string; url?: string }> = {
  gmail: { label: 'Gmail', host: 'smtp.gmail.com', port: 465, help: 'Google gives you a 16-letter app password. Two-step verification must be on.', url: 'https://myaccount.google.com/apppasswords' },
  icloud: { label: 'iCloud', host: 'smtp.mail.me.com', port: 587, help: 'Create an app-specific password in your Apple Account.', url: 'https://account.apple.com' },
  yahoo: { label: 'Yahoo', host: 'smtp.mail.yahoo.com', port: 465, help: 'Create an app password in Yahoo account security.', url: 'https://login.yahoo.com/account/security' },
  other: { label: 'Other', host: '', port: 587 },
};

function MailSettings({ reload }: { reload: () => Promise<void> }) {
  const [info, setInfo] = useState<{ config: { host: string; port: number; user: string; from: string } | null; fixed: boolean; problem: string | null } | null>(null);
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState('gmail');
  const [f, setF] = useState({ user: '', pass: '', host: '', port: 587, from: '' });
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const load = () => api('GET', '/mail').then(setInfo, () => {});
  useEffect(() => void load(), []);
  const s = SERVICES[kind]!;
  const save = async () => {
    setBusy(true);
    setError('');
    setMsg('');
    try {
      const r = await api('PUT', '/mail', { host: kind === 'other' ? f.host : s.host, port: kind === 'other' ? f.port : s.port, user: f.user, pass: f.pass, from: kind === 'other' && f.from ? f.from : f.user });
      setMsg(`Working. A test email was sent to ${r.sentTo}.`);
      setOpen(false);
      setF({ ...f, pass: '' });
      await load();
      await reload();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  if (!info) return null;
  return (
    <Field label="Email sending">
      {info.config ? <p>Reminders are sent from {info.config.from}.</p> : <p>Not set up. Choose the email account that sends reminders.</p>}
      {info.problem && <p className="error">The last email could not be sent: {info.problem}</p>}
      {msg && <p role="status">{msg}</p>}
      {!open && !info.fixed && (
        <div className="row">
          <button type="button" onClick={() => setOpen(true)}>
            {info.config ? 'Change' : 'Set up email'}
          </button>
          {info.config && (
            <button type="button" className="quiet danger" onClick={() => api('DELETE', '/mail').then(load).then(reload)}>
              Turn off
            </button>
          )}
        </div>
      )}
      {open && (
        <div className="custom">
          <div className="segment" role="group" aria-label="Mail service">
            {Object.entries(SERVICES).map(([k, v]) => (
              <button type="button" key={k} aria-pressed={k === kind} onClick={() => setKind(k)}>
                {v.label}
              </button>
            ))}
          </div>
          {s.help && (
            <p className="hint">
              {s.help}{' '}
              <a href={s.url} target="_blank" rel="noreferrer">
                Get the password
              </a>
            </p>
          )}
          {kind === 'other' && (
            <div className="row">
              <input aria-label="Mail server" placeholder="Mail server" value={f.host} onChange={(e) => setF({ ...f, host: e.target.value })} />
              <select aria-label="Port" value={f.port} onChange={(e) => setF({ ...f, port: Number(e.target.value) })}>
                <option>587</option>
                <option>465</option>
              </select>
            </div>
          )}
          <input aria-label={kind === 'other' ? 'User name' : 'Email address'} placeholder={kind === 'other' ? 'User name' : 'Email address'} autoComplete="off" value={f.user} onChange={(e) => setF({ ...f, user: e.target.value })} />
          {kind === 'other' && <input type="email" aria-label="From address" placeholder="From address" value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })} />}
          <input type="password" aria-label="App password" placeholder="App password" autoComplete="new-password" value={f.pass} onChange={(e) => setF({ ...f, pass: e.target.value })} />
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          <div className="row">
            <button type="button" className="primary" disabled={busy} onClick={save}>
              {busy ? 'Sending a test…' : 'Save and send a test'}
            </button>
            <button type="button" onClick={() => setOpen(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </Field>
  );
}

const BANNERS = ['#c9d8f3', '#2346c4', '#1f7a6d', '#cfe8cf', '#f6d9a8', '#f3c6d3', '#d9cdf2', '#3a3f4b'];

export function SettingsDialog({ state, onPrefs, onBanner, onClose, reload, onSignOut }: { state: State; onPrefs: (p: Partial<Prefs>) => void; onBanner: (month: number, color: string | null) => void; onClose: () => void; reload: () => Promise<void>; onSignOut: () => void }) {
  const u = state.user;
  const [name, setName] = useState(u.name);
  const [pw, setPw] = useState<{ password: string; newPassword: string } | null>(null);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [alerts, setAlerts] = useState<boolean | null>(null);
  const [alertNote, setAlertNote] = useState('');
  useEffect(() => void alertsOn().then(setAlerts), []);
  const save = async (body: unknown) => {
    setError('');
    setMsg('');
    try {
      await api('PATCH', '/me', body);
      await reload();
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    }
  };
  const zones = Intl.supportedValuesOf('timeZone');
  return (
    <Dialog title="Settings" onClose={onClose}>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <Field label="Your name" htmlFor="myname">
        <input id="myname" maxLength={80} value={name} onChange={(e) => setName(e.target.value)} onBlur={() => name.trim() && name !== u.name && save({ name })} />
        <p className="hint">Signed in as {u.email}</p>
      </Field>
      <Field label="Time zone" htmlFor="tz">
        <select id="tz" value={u.prefs.tzFixed ? u.tz : ''} onChange={(e) => save({ tz: e.target.value || deviceZone(), prefs: { tzFixed: !!e.target.value } })}>
          <option value="">Same as this device ({deviceZone().replace(/_/g, ' ')})</option>
          {u.prefs.tzFixed && !zones.includes(u.tz) && <option value={u.tz}>{u.tz}</option>}
          {zones.map((z) => (
            <option key={z} value={z}>
              {z.replace(/_/g, ' ')}
            </option>
          ))}
        </select>
        <label className="check">
          <input type="checkbox" checked={!!u.prefs.ownZone} onChange={(e) => save({ prefs: { ownZone: e.target.checked } })} />
          Show each event in the time zone where it happens
        </label>
        <p className="hint">When this is on, a 6:00pm event in New York says 6:00pm EST wherever you are.</p>
      </Field>
      <Field label="Week starts">
        <div className="segment" role="group" aria-label="Week starts">
          {([[0, 'Sunday'], [1, 'Monday']] as const).map(([v, t]) => (
            <button type="button" key={v} aria-pressed={(u.prefs.weekStart ?? 0) === v} onClick={() => save({ prefs: { weekStart: v } })}>
              {t}
            </button>
          ))}
        </div>
      </Field>
      <Field label="Clock">
        <div className="segment" role="group" aria-label="Clock">
          {([[false, '6:00pm'], [true, '18:00']] as const).map(([v, t]) => (
            <button type="button" key={t} aria-pressed={!!u.prefs.clock24 === v} onClick={() => save({ prefs: { clock24: v } })}>
              {t}
            </button>
          ))}
        </div>
      </Field>
      <Field label="Appearance">
        <div className="segment" role="group" aria-label="Appearance">
          {([['light', 'Light'], ['dark', 'Dark'], ['auto', 'Match device']] as const).map(([v, t]) => (
            <button type="button" key={v} aria-pressed={(u.prefs.look ?? 'light') === v} onClick={() => save({ prefs: { look: v } })}>
              {t}
            </button>
          ))}
        </div>
      </Field>
      <Field label="Month view">
        <label className="check">
          <input type="checkbox" checked={!u.prefs.blackout} onChange={(e) => onPrefs({ blackout: !e.target.checked })} />
          Show days from the months before and after
        </label>
        <p className="hint">When this is off, those days are black squares.</p>
      </Field>
      <Field label="Banner color for each month">
        <div className="monthtiles">
          {MONTHS.map((name, i) => {
            const c = u.prefs.banners?.[i + 1];
            return (
              <div className="monthtile" key={name}>
                <label style={c ? { background: c, color: inkOn(c) } : undefined}>
                  {name}
                  <input type="color" list="bannercolors" aria-label={`Banner color for ${name}`} value={c ?? '#eaeef4'} onChange={(e) => onBanner(i + 1, e.target.value)} />
                </label>
                {c && (
                  <button type="button" aria-label={`Reset ${name} to gray`} title="Back to gray" style={{ color: inkOn(c) }} onClick={() => onBanner(i + 1, null)}>
                    <X size={14} />
                  </button>
                )}
              </div>
            );
          })}
        </div>
        <datalist id="bannercolors">
          {BANNERS.map((c) => (
            <option key={c} value={c} />
          ))}
        </datalist>
      </Field>
      <Field label="Holidays">
        <div className="checks">
          {Object.entries(KINDS).map(([k, name]) => {
            const off = u.prefs.holidaysOff ?? [];
            return (
              <label className="check" key={k}>
                <input type="checkbox" checked={!off.includes(k)} onChange={(e) => onPrefs({ holidaysOff: e.target.checked ? off.filter((x) => x !== k) : [...off, k] })} />
                {name}
              </label>
            );
          })}
        </div>
      </Field>
      <Field label="Alerts">
        <div className="row">
          <button
            type="button"
            disabled={alerts === null}
            onClick={async () => {
              setAlertNote('');
              if (alerts) await turnOff();
              else setAlertNote((await turnOn(state.pushKey)) ?? '');
              setAlerts(await alertsOn());
            }}
          >
            {alerts ? 'Turn off alerts on this device' : 'Turn on alerts on this device'}
          </button>
        </div>
        {alertNote && (
          <p className="hint" role="status">
            {alertNote}
          </p>
        )}
      </Field>
      {u.admin && <People me={u.id} mailOn={state.mailOn} />}
      {u.admin && <MailSettings reload={reload} />}
      <Field label="Password">
        {pw ? (
          <div className="custom">
            <input type="password" autoComplete="current-password" aria-label="Current password" placeholder="Current password" value={pw.password} onChange={(e) => setPw({ ...pw, password: e.target.value })} />
            <input type="password" autoComplete="new-password" aria-label="New password" placeholder="New password, at least 8 characters" value={pw.newPassword} onChange={(e) => setPw({ ...pw, newPassword: e.target.value })} />
            <div className="row">
              <button
                type="button"
                className="primary"
                onClick={async () => {
                  if (await save(pw)) {
                    setPw(null);
                    setMsg('Password changed.');
                  }
                }}
              >
                Save password
              </button>
              <button type="button" onClick={() => setPw(null)}>
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <button type="button" onClick={() => setPw({ password: '', newPassword: '' })}>
            Change password
          </button>
        )}
        {msg && <p role="status">{msg}</p>}
      </Field>
      {phone && (
        <Field label="Calendar address">
          <p>{location.host}</p>
          <button type="button" onClick={() => phone?.('address')}>
            Use another address
          </button>
        </Field>
      )}
      <div className="row end">
        <button
          type="button"
          onClick={async () => {
            const sub = await pushSub().catch(() => null);
            try {
              await api('POST', '/logout', { endpoint: sub?.endpoint });
            } catch (e) {
              if (!(e instanceof ApiError && e.status === 409)) return setError((e as Error).message);
              if (!confirm(`${e.message}\n\nSign out anyway?`)) return;
              await api('POST', '/logout', { endpoint: sub?.endpoint, force: true });
            }
            await sub?.unsubscribe();
            onSignOut();
          }}
        >
          Sign out
        </button>
      </div>
    </Dialog>
  );
}
