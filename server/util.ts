import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { IANAZone } from 'luxon';
import sanitizeHtml from 'sanitize-html';

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
export const bad = (m: string) => new HttpError(400, m);
export const token = () => randomBytes(32).toString('base64url');
export const same = (a: string, b: string) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
export const sha = (s: string) => createHash('sha256').update(s).digest('hex');

const derive = (pw: string, salt: Buffer) =>
  new Promise<Buffer>((ok, no) => scrypt(pw.normalize('NFKC'), salt, 64, { N: 32768, r: 8, p: 1, maxmem: 128 * 1024 * 1024 }, (e, k) => (e ? no(e) : ok(k))));
export async function hashPassword(pw: string) {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await derive(pw, salt)).toString('hex')}`;
}
const DUMMY = `${'00'.repeat(16)}:${'00'.repeat(64)}`;
export async function checkPassword(pw: string, stored: string | undefined) {
  const set = !!stored && /^[0-9a-f]{32}:[0-9a-f]{128}$/.test(stored);
  const [salt, key] = (set ? stored! : DUMMY).split(':') as [string, string];
  const got = await derive(pw, Buffer.from(salt, 'hex'));
  return timingSafeEqual(got, Buffer.from(key, 'hex')) && set;
}

export function text(v: unknown, label: string, max: number, required = true): string {
  if (v === undefined || v === null) v = '';
  if (typeof v !== 'string') throw bad(`${label} is not valid.`);
  const s = v.trim();
  if (required && !s) throw bad(`${label} is needed.`);
  if (s.length > max) throw bad(`${label} is too long.`);
  return s;
}
export function email(v: unknown): string {
  const s = text(v, 'Email', 200).toLowerCase();
  if (!/^[^\s@<>,;:"']+@[^\s@<>,;:"']+\.[^\s@<>,;:"']+$/.test(s)) throw bad('That email address does not look right.');
  return s;
}
export function zone(v: unknown): string {
  if (typeof v !== 'string' || !IANAZone.isValidZone(v)) throw bad('That time zone is not known.');
  return v;
}
export function color(v: unknown): string {
  if (typeof v !== 'string' || !/^#[0-9a-f]{6}$/i.test(v)) throw bad('That color is not valid.');
  return v.toLowerCase();
}
export function id(v: unknown): number {
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n <= 0) throw bad('Not found.');
  return n;
}
export const FONTS = ['Arial', 'Georgia', 'Times New Roman', 'Verdana', 'Trebuchet MS', 'Courier New', 'Comic Sans MS', 'Impact'];

export function cleanNotes(v: unknown): string {
  if (typeof v !== 'string') return '';
  if (v.length > 100000) throw bad('The notes are too long.');
  const html = sanitizeHtml(v, {
    allowedTags: ['p', 'br', 'strong', 'em', 'u', 's', 'ul', 'ol', 'li', 'a', 'span', 'h1', 'h2', 'h3', 'blockquote'],
    allowedAttributes: { a: ['href', 'target', 'rel'], span: ['style'] },
    allowedStyles: { span: { 'font-size': [/^\d{1,2}px$/], 'font-family': [/^[\w\s"',-]{1,80}$/] } },
    allowedSchemes: ['http', 'https', 'mailto', 'tel'],
    allowProtocolRelative: false,
    transformTags: { a: sanitizeHtml.simpleTransform('a', { target: '_blank', rel: 'noopener noreferrer' }) },
  });
  return html.replace(/<[^>]*>/g, '').trim() ? html : '';
}
export const plain = (html: string) =>
  sanitizeHtml(html.replace(/<\/(p|li|h[1-3])>|<br\s*\/?>/g, '\n'), { allowedTags: [], allowedAttributes: {} })
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&').trim();
export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
