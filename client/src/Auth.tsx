import { useEffect, useState } from 'react';
import { CalendarDays } from 'lucide-react';
import { api, ApiError, deviceZone } from './api.ts';
import { phone } from './phone.ts';

type Mode = 'in' | 'up' | 'forgot' | 'reset' | 'move';
export function Auth({ onDone, invite, onInvite, reset }: { onDone: (joined: boolean) => void; invite: string | null; onInvite: (token: string | null) => void; reset: string | null }) {
  const [mode, setMode] = useState<Mode>(reset ? 'reset' : 'in');
  const [f, setF] = useState({ name: '', email: '', password: '', code: '' });
  const [welcome, setWelcome] = useState({ setup: false, signup: false });
  const [file, setFile] = useState<File | null>(null);
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [asked, setAsked] = useState<{ calendar: string; inviter: string } | null>(null);
  useEffect(() => {
    api('GET', '/welcome').then(
      (w) => {
        setWelcome(w);
        if (w.setup) setMode('move');
      },
      () => {},
    );
  }, []);
  useEffect(() => {
    if (!invite) return;
    setError('');
    api('GET', `/invite/${encodeURIComponent(invite)}`).then(
      (i) => {
        setAsked(i);
        setF((x) => ({ ...x, email: i.email }));
        setMode(i.hasAccount || !welcome.signup ? 'in' : 'up');
      },
      (e) => {
        setError(e.message);
        onInvite(null);
      },
    );
  }, [invite]);
  const go = async (force = false): Promise<void> => {
    setBusy(true);
    setError('');
    setMsg('');
    try {
      if (mode === 'forgot') {
        const r = await api('POST', '/forgot', { email: f.email });
        setMsg(r.emailed ? 'If that account exists, a link to choose a new password is on its way.' : r.savedLocally ? 'Email is not set up yet, so the reset link was saved on this computer in the calendar data folder, in outbox/password-reset.txt.' : 'Email is not set up on this calendar. Ask the person who runs it.');
      } else if (mode === 'move') {
        const r = await api('POST', '/move', file!.slice(), { 'x-setup-code': encodeURIComponent(f.code.trim()) });
        setWelcome({ ...welcome, setup: false });
        setMode('in');
        setMsg(`Your calendar is here, with ${r.events} ${r.events === 1 ? 'event' : 'events'}. Sign in with the email and password you already use.`);
      } else {
        let joined = false;
        if (mode === 'up') ({ joined } = await api('POST', '/signup', { ...f, force, invite, tz: deviceZone() }));
        if (mode === 'in') await api('POST', '/login', { ...f, force });
        if (mode === 'reset') await api('POST', '/reset', { token: reset, password: f.password });
        onDone(joined);
      }
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && !force) {
        if (confirm(`${e.message}\n\nContinue anyway?`)) return await go(true);
      } else setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const swap = (m: Mode) => {
    setMode(m);
    setError('');
    setMsg('');
  };
  const title = { in: 'Sign in', up: 'Create an account', forgot: 'Reset your password', reset: 'Choose a new password', move: 'Set up your web calendar' }[mode];
  return (
    <main className="auth">
      <div className="auth-brand">
        <CalendarDays size={26} /> Evolve Calendars
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void go();
        }}
      >
        <h1>{title}</h1>
        {asked && (
          <p className="notice">
            {asked.inviter} shared “{asked.calendar}” with you. {mode === 'up' ? 'Create an account' : 'Sign in'} to open it.
          </p>
        )}
        {mode === 'up' && !asked && <p>You get your own calendar. Nobody sees it unless you share it with them.</p>}
        {mode === 'up' && (
          <label>
            Your name
            <input id="name" autoComplete="name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required />
          </label>
        )}
        {mode === 'move' && (
          <label>
            Calendar file from your computer
            <input id="file" type="file" onChange={(e) => setFile(e.target.files?.[0] ?? null)} required />
          </label>
        )}
        {(mode === 'move' || (mode === 'up' && welcome.setup)) && (
          <label>
            Setup code
            <input id="code" type="password" autoComplete="off" value={f.code} onChange={(e) => setF({ ...f, code: e.target.value })} required />
            <small>The one you chose when you set up the server</small>
          </label>
        )}
        {mode !== 'reset' && mode !== 'move' && (
          <label>
            Email
            <input id="email" type="email" autoComplete="username" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} required />
          </label>
        )}
        {mode !== 'forgot' && mode !== 'move' && (
          <label>
            Password
            <input id="password" type="password" autoComplete={mode === 'in' ? 'current-password' : 'new-password'} minLength={mode === 'in' ? undefined : 8} value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} required />
            {mode !== 'in' && <small>At least 8 characters</small>}
          </label>
        )}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        {msg && <p role="status">{msg}</p>}
        {mode === 'in' && !welcome.signup && !welcome.setup && <p className="hint">Accounts are made by the person who runs this calendar. Ask them to add you.</p>}
        <button className="primary" disabled={busy}>
          {{ in: 'Sign in', up: 'Create account', forgot: 'Send reset link', reset: 'Save password', move: 'Move my calendar here' }[mode]}
        </button>
        <div className="auth-links">
          {welcome.setup ? (
            <button type="button" className="linkish" onClick={() => swap(mode === 'move' ? 'up' : 'move')}>
              {mode === 'move' ? 'Start with an empty calendar' : 'Move a calendar here instead'}
            </button>
          ) : mode === 'in' ? (
            <>
              {welcome.signup && (
                <button type="button" className="linkish" onClick={() => swap('up')}>
                  Create an account
                </button>
              )}
              <button type="button" className="linkish" onClick={() => swap('forgot')}>
                Forgot password
              </button>
            </>
          ) : (
            <button type="button" className="linkish" onClick={() => swap('in')}>
              Sign in instead
            </button>
          )}
        </div>
      </form>
      {phone && (
        <button className="linkish" onClick={() => phone?.('address')}>
          Use another calendar address
        </button>
      )}
    </main>
  );
}
