import { uptime } from 'node:os';
import { MOODS, studyYear } from '../people.js';
import { DAILY_HELP_LIMIT, HELP_APPS, helpAppName, HELP_TYPES } from '../help/files.js';
import { usedPlaces, type Place } from './places.js';
import { esc, icon, render } from './render.js';
import type { Tile } from './apps.js';
import type { Notice } from '../inbox/store.js';

// Page data for the design's templates. All markup, fonts and colours live in design/ (design export).

export { esc };

export interface Viewer {
  sub: string;
  /** Epoch ms of the last photo change, null when there is no photo. */
  avatarV: number | null;
  name: string;
  email: string;
  roles: readonly string[];
  csrf: string;
  method: string;
  /** False for accounts outside the token system (teachers). */
  showTokens: boolean;
  /** Visible service tiles, for the top bar links. */
  tiles?: Tile[];
  /** Unread notices; null when it could not be read (the bell then shows no number). */
  unread?: number | null;
}

export interface ActivityRow { reason: string; app: string; at: Date; amount: number; balanceAfter: number }
export interface DevUser { id: string; name: string; email: string; roles: readonly string[] }

const GOOD = '#1FAE98';
const BAD = '#D9604C';
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const initials = (name: string): string => name.split(/\s+/).map((p) => p[0] ?? '').join('').slice(0, 2).toUpperCase() || '?';
const topRole = (roles: readonly string[]): string => ['admin', 'moderator', 'teacher', 'club', 'student'].find((r) => roles.includes(r)) ?? 'student';
const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
const label = (s: string): string => cap(s.replace(/_/g, ' '));
const signed = (n: number): string => (n > 0 ? `+${n}` : String(n));
const hhmm = (d: Date): string => `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
const dayStart = (d: Date): number => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());

/** "Today, 10:42", "Yesterday, 21:05", "10 December, 16:20" (UTC). */
function whenLong(at: Date, now = new Date()): string {
  const d = new Date(at);
  const days = Math.round((dayStart(now) - dayStart(d)) / 86400000);
  if (days === 0) return `Today, ${hhmm(d)}`;
  if (days === 1) return `Yesterday, ${hhmm(d)}`;
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}, ${hhmm(d)}`;
}
/** "today", "yesterday", "3 days ago", "last week", else a date. */
function whenShort(at: Date, now = new Date()): string {
  const d = new Date(at);
  const days = Math.round((dayStart(now) - dayStart(d)) / 86400000);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 7) return `${days} days ago`;
  if (days < 14) return 'last week';
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}

const ACTIVE = '#1FAE98';

/** The person's photo, or their initials. Goes inside the round avatar frames of the design. */
export const avatarHtml = (v: Pick<Viewer, 'sub' | 'avatarV' | 'name'>): string =>
  v.avatarV
    ? `<img src="/photo/${esc(v.sub)}?v=${v.avatarV}" alt="" style="display:block;width:100%;height:100%;border-radius:999px;object-fit:cover">`
    : esc(initials(v.name));

/** The bell with the unread number ("99+" at most). No number when there is nothing unread or it is not known. */
export function bellHtml(unread: number | null | undefined): string {
  const n = typeof unread === 'number' && unread > 0 ? unread : 0;
  const badge = n ? `<span style="position:absolute;top:-4px;right:-6px;min-width:18px;height:18px;box-sizing:border-box;padding:0 5px;border-radius:999px;background:#D9604C;color:#FFFFFF;font-size:11px;font-weight:700;line-height:18px;text-align:center">${n > 99 ? '99+' : n}</span>` : '';
  const label = n ? `Inbox, ${n} unread` : 'Inbox';
  return `<a href="/inbox" aria-label="${label}" title="${label}" style="position:relative;display:flex;align-items:center;justify-content:center;width:36px;height:36px;border-radius:999px;color:#4A4A4A;text-decoration:none"><svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#4A4A4A" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"></path><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"></path></svg>${badge}</a>`;
}

/** Settings that show on every page: the contact address, who made it, the repository. All optional. */
const httpsOnly = (v: string | undefined): string => {
  try {
    const u = new URL((v ?? '').trim());
    return u.protocol === 'https:' ? u.toString() : '';
  } catch {
    return '';
  }
};
export const site = () => ({
  contact: ((process.env.SUPPORT_EMAIL ?? process.env.PRIVACY_CONTACT ?? '').trim().match(/^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/) ?? [''])[0],
  createdBy: (process.env.CREATED_BY ?? '').trim().slice(0, 80),
  repoUrl: httpsOnly(process.env.REPO_URL),
});

const NAV_ICONS: Record<string, string> = {
  home: '<path d="M3 11l9-8 9 8"></path><path d="M5 10v10h14V10"></path>',
  tokens: '<circle cx="12" cy="12" r="9"></circle><path d="M12 7v10M9 10h5a2 2 0 010 4H9"></path>',
  docs: '<path d="M5 3h10l4 4v14H5z"></path><path d="M9 12h6M9 16h6"></path>',
  help: '<circle cx="12" cy="12" r="9"></circle><path d="M9.5 9a2.5 2.5 0 115 0c0 1.5-2.5 2-2.5 4M12 17h.01"></path>',
};
const navIcon = (k: string): string => `<svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${NAV_ICONS[k]}</svg>`;

/** Everything the shared top bar and footer need, so every signed-in page gets identical chrome. */
function chrome(v: Viewer, active: 'home' | 'tokens' | 'account' | 'docs' | 'help' | 'none') {
  const on = (k: string): string => (k === active ? ' class="on" aria-current="page"' : '');
  const base = { name: v.name, initials: initials(v.name), avatar: avatarHtml(v), role: topRole(v.roles), csrf: v.csrf, showTokens: v.showTokens, bell: bellHtml(v.unread), ...site() };
  return {
    ...base,
    topbar: render('topbar', { ...base, hasApps: (v.tiles ?? []).length > 0, menuApps: tileData(v.tiles ?? [], 18), on_home: on('home'), on_tokens: on('tokens'), on_docs: on('docs'), on_help: on('help'), meClass: active === 'account' ? ' on' : '', ic_home: navIcon('home'), ic_tokens: navIcon('tokens'), ic_docs: navIcon('docs'), ic_help: navIcon('help') }),
    footer: render('footer', base),
  };
}

const tileData = (tiles: Tile[], size: number) =>
  tiles.map((t) => ({
    name: t.name,
    description: t.description,
    icon: icon(t.icon, size),
    icon20: icon(t.icon, 20),
    accent: /^#[0-9a-fA-F]{6}$/.test(t.accent) ? t.accent : '#1FAE98',
    soon: false,
    status: 'Open',
    href: esc(t.url ?? '#'),
    attrs: ' rel="noopener"',
  }));

/** The name people know an app by. The ledger knows clients by their id. */
const APP_LABELS: Record<string, string> = { 'content-portal': 'Course portal', 'content-portal-ledger': 'Course portal', 'rental-service': 'Rentals', authbahn: 'AuthBahn', 'campus-drop': 'Campus Drop', techpulse: 'TechPulse', 'campus-git': 'Git', 'game-lobbies': 'Game Lobbies', system: 'Crispr One' };
export const appLabel = (id: string): string => APP_LABELS[id] ?? cap(id.replace(/[-_]+/g, ' '));

const NO_TOKENS = 'Teacher accounts are not part of the token system. You are never limited by tokens.';

export function homePage(v: Viewer, balance: number, recent: ActivityRow[], tiles: Tile[], waiting = false): string {
  return render('home', {
    ...chrome(v, 'home'),
    tiles: tileData(tiles, 24),
    waiting,
    noTiles: tiles.length === 0,
    noTokens: !v.showTokens,
    tokensTitle: v.showTokens ? 'Your tokens' : 'Tokens',
    balanceText: v.showTokens ? balance : '—',
    noRecent: !v.showTokens || recent.length === 0,
    noRecentText: v.showTokens ? 'No activity yet.' : NO_TOKENS,
    recent: recent.slice(0, 2).map((r) => ({ reason: label(r.reason), app: appLabel(r.app), when: whenShort(r.at), amount: signed(r.amount), color: r.amount > 0 ? GOOD : BAD })),
  });
}

export function tokensPage(v: Viewer, balance: number, rows: ActivityRow[], totals: { app: string; earned: number; spent: number }[], next: string | null, message = ''): string {
  const max = Math.max(1, ...totals.map((t) => t.earned + t.spent));
  return render('tokens', {
    ...chrome(v, 'tokens'),
    balance,
    rows: rows.map((r) => ({ reason: label(r.reason), app: appLabel(r.app), when: whenLong(r.at), amount: signed(r.amount), balance: r.balanceAfter, color: r.amount > 0 ? GOOD : BAD })),
    apps: totals.map((t) => ({
      name: appLabel(t.app),
      total: [t.earned ? `+${t.earned} earned` : '', t.spent ? `-${t.spent} spent` : ''].filter(Boolean).join(', '),
      width: `${Math.max(4, Math.round(((t.earned + t.spent) / max) * 100))}%`,
    })),
    message,
    noRows: rows.length === 0,
    hasNext: next !== null,
    nextHref: next ? `/tokens?cursor=${encodeURIComponent(next)}` : '',
  });
}

const SPOKE = '#1FAE98';
const FONT = 'font-family="Montserrat,Helvetica,Arial,sans-serif"';
/** The way a change reaches the server, drawn top to bottom so it reads on a phone without zooming. Everything is centred on x = 180. */
function flowSvg(): string {
  const steps = ['Code', 'Checks on GitHub', 'Security scan', 'Review', 'Copy on the server', 'Check', 'Live'];
  const h = 52;
  const box = (t: string, y: number, fill: string, stroke: string, dash = '') =>
    `<rect x="40" y="${y}" width="280" height="38" rx="8" fill="${fill}" stroke="${stroke}"${dash ? ` stroke-dasharray="${dash}"` : ''}/><text x="180" y="${y + 24}" text-anchor="middle" font-size="15" font-weight="600" fill="#0D1B1D">${esc(t)}</text>`;
  const arrow = (y: number) => `<path d="M180 ${y} v12" stroke="#5B6363" stroke-width="2"/><path d="M175 ${y + 8} l5 6 l5 -6" fill="none" stroke="#5B6363" stroke-width="2"/>`;
  let body = '';
  steps.forEach((t, i) => {
    body += box(t, 10 + i * h, i === steps.length - 1 ? SPOKE : '#F6F8F8', '#C9CFCF') + (i < steps.length - 1 ? arrow(48 + i * h) : '');
  });
  const y = 10 + steps.length * h;
  body += `<path d="M180 ${y - 4} v8" stroke="#D9604C" stroke-width="2" stroke-dasharray="3 3"/>` + box('Way back to the previous version', y + 6, '#FFFFFF', '#D9604C', '5 4');
  return `<svg viewBox="0 0 360 ${y + 56}" role="img" aria-label="Code, checks on GitHub, security scan, review, copy on the server, check, live, with a way back to the previous version" style="display:block;width:100%;max-width:420px;margin:0 auto" ${FONT}>${body}</svg>`;
}
/** Crispr One on top, the connected apps in two columns below it on one line down the middle. Each box is as wide as its text needs. */
function hubSvg(names: string[]): string {
  const list = names.slice(0, 10);
  const rowH = 46;
  const top = 92;
  const rows = Math.ceil(list.length / 2);
  const wOf = (t: string): number => Math.min(165, Math.max(96, Math.round(t.length * 8.2 + 28)));
  let body = '';
  list.forEach((t, i) => {
    const left = i % 2 === 0;
    const w = wOf(t);
    const y = top + Math.floor(i / 2) * rowH;
    const x = left ? 168 - w : 192;
    body += `<path d="M${left ? 168 : 180} ${y + 16} H${left ? 180 : 192}" stroke="#C9CFCF" stroke-width="2"/><rect x="${x}" y="${y}" width="${w}" height="32" rx="8" fill="#fff" stroke="#1FAE98" stroke-width="1.5"/><text x="${x + w / 2}" y="${y + 21}" text-anchor="middle" font-size="13" font-weight="600" fill="#0D1B1D">${esc(t)}</text>`;
  });
  const h = top + Math.max(rows, 1) * rowH;
  return `<svg viewBox="0 0 360 ${h}" role="img" aria-label="Crispr One at the top, connected to ${esc(list.join(', '))}" style="display:block;width:100%;max-width:460px;margin:0 auto" ${FONT}><path d="M180 66 V${top + (rows - 1) * rowH + 16}" stroke="#C9CFCF" stroke-width="2"/>${body}<rect x="110" y="10" width="140" height="56" rx="12" fill="#0D1B1D"/><text x="180" y="43" text-anchor="middle" font-size="16" font-weight="700" fill="#ECF2F1">Crispr One</text></svg>`;
}
function ago(sec: number): string {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return d ? `${d} d ${h} h` : h ? `${h} h ${m} min` : `${m} min`;
}
export function docsPage(v: Viewer): string {
  const names = (v.tiles ?? []).map((t) => t.name);
  const repo = site().repoUrl;
  return render('docs', {
    ...chrome(v, 'docs'),
    uptime: ago(uptime()),
    system: (process.env.SERVER_SYSTEM ?? '').trim().slice(0, 80),
    appNames: names.length ? names.join(', ') : 'none yet',
    flowSvg: flowSvg(),
    hubSvg: hubSvg(names),
    integrationHref: repo ? `${repo.replace(/\/$/, '')}/blob/main/docs/INTEGRATION.md` : '/docs#apps',
  });
}

const STATUS_LABEL: Record<string, string> = { open: 'Open', working: 'Working on it', done: 'Done' };
const FILE_LABEL: Record<string, string> = { waiting: 'being checked', ok: 'checked', refused: 'not accepted' };
const dayOf = (d: Date): string => new Date(d).toISOString().slice(0, 10);

export function helpPage(
  v: Viewer,
  o: {
    message?: string; ok?: boolean; sentToday: number; isClub: boolean; scannerDown?: boolean;
    form?: { type?: string; app?: string; text?: string; adminsOnly?: boolean };
    own: Record<string, unknown>[]; files: Record<string, unknown>[]; replies: Record<string, unknown>[]; club: Record<string, unknown>[];
  },
): string {
  const opt = (value: string, label: string, sel: string | undefined): string => `<option value="${esc(value)}"${sel === value ? ' selected' : ''}>${esc(label)}</option>`;
  const own = o.own.map((r) => ({
    typeLabel: HELP_TYPES[r.type as keyof typeof HELP_TYPES] ?? String(r.type), app: helpAppName(String(r.app)), when: dayOf(r.created_at as Date), adminsOnly: !!r.admins_only,
    statusLabel: STATUS_LABEL[String(r.status)] ?? String(r.status), text: String(r.body),
    files: o.files.filter((f) => f.request_id === r.id).map((f) => ({ name: String(f.name), stateLabel: FILE_LABEL[String(f.state)] ?? '' })),
    replies: o.replies.filter((x) => x.request_id === r.id).map((x) => ({ by: String(x.by), when: dayOf(x.at as Date), text: String(x.body) })),
  }));
  const clubOwn = o.club.map((c) => ({
    what: c.kind === 'tokens' ? `${c.amount} tokens` : c.kind === 'machine' ? 'A permanent Linux machine' : 'Hosting',
    when: dayOf(c.created_at as Date), text: c.decision_text ? String(c.decision_text) : '', statusLabel: c.status === 'open' ? 'Waiting' : c.status === 'yes' ? 'Approved' : 'Not approved',
  }));
  return render('help', {
    ...chrome(v, 'help'),
    message: o.message ?? '', messageColor: o.ok ? GOOD : BAD,
    typeOptions: Object.entries(HELP_TYPES).map(([k, l]) => opt(k, l, o.form?.type)).join(''),
    appOptions: HELP_APPS.map((a) => opt(a.id, a.name, o.form?.app)).join(''),
    text: o.form?.text ?? '', adminsOnlyChecked: o.form?.adminsOnly ? 'checked' : '',
    scannerDown: !!o.scannerDown, limit: DAILY_HELP_LIMIT, sentToday: o.sentToday, noOwn: own.length === 0, own,
    isClub: o.isClub, noClub: clubOwn.length === 0, clubOwn,
  });
}

export interface Profile { moodEmoji?: string | null; moodText?: string | null; displayName: string; realName: string; rollNo: string | null; year: number | null; branch: string | null; bio: string | null; github: string | null }
export const moodLine = (p: Pick<Profile, 'moodEmoji' | 'moodText'>): string => [p.moodEmoji, p.moodText].filter(Boolean).join(' ');
const studyLine = (p: Pick<Profile, 'year' | 'branch'>): string => (p.year && p.branch ? `Year ${studyYear(p.year)} · ${p.branch.toUpperCase()} · admitted ${p.year}` : '');

export function accountPage(v: Viewer, o: { prefs: Record<'n1' | 'n2' | 'n3', boolean>; hasPassword: boolean; hasMfa: boolean; profile: Profile; places: Place[]; limit: number; installUrl: string | null; otherApps: { name: string; href: string }[]; message?: string }): string {
  const sw = (on: boolean) => ({ on: String(on), left: on ? '23px' : '3px', track: on ? GOOD : '#C9CFCF' });
  const labels: [string, string, 'n1' | 'n2'][] = [['token_changes', 'Token changes', 'n1'], ['upload_reviews', 'Upload reviews', 'n2']];
  const used = usedPlaces(o.places);
  return render('account', {
    ...chrome(v, 'account'),
    message: o.message ?? '',
    moodText: o.profile.moodText ?? '', moodNow: moodLine(o.profile), hasMood: !!(o.profile.moodEmoji || o.profile.moodText),
    moodOptions: MOODS.map((m) => `<option value="${m}"${o.profile.moodEmoji === m ? ' selected' : ''}>${m}</option>`).join(''),
    displayName: o.profile.displayName,
    realName: o.profile.realName,
    rollNo: o.profile.rollNo ?? '',
    studyLine: studyLine(o.profile),
    email: v.email,
    roleLabel: cap(topRole(v.roles)),
    method: v.method,
    passwordLabel: o.hasPassword ? 'Change' : 'Set',
    mfaText: o.hasMfa ? 'Authenticator is on.' : 'A code from an app on your phone, asked at sign-in.',
    mfaLabel: o.hasMfa ? 'Manage' : 'Set up',
    placesText: `${used} of ${o.limit} places used. A browser takes one place.`,
    places: o.places.map((p) => ({ handle: p.handle, label: p.label, kind: p.kind === 'device' ? 'Device (2 places)' : 'Browser', when: new Date(p.at).toISOString().slice(0, 10), current: p.current, canEnd: !p.current })),
    installUrl: o.installUrl ?? '',
    prefs: labels.map(([key, label, slot]) => ({ key: slot, label, ...sw(o.prefs[slot]) })),
    hasOther: o.otherApps.length > 0,
    otherApps: o.otherApps,
  });
}

export function sendPage(
  v: Viewer,
  o: { available: number; message?: string; ok?: boolean; roll?: string; to?: { sub: string; avatarV: number | null; realName: string; displayName: string }; key?: string; amount?: string; warnLarge?: boolean; warnDay?: boolean },
): string {
  return render('send', {
    ...chrome(v, 'tokens'),
    available: o.available, message: o.message ?? '', messageColor: o.ok ? GOOD : BAD, roll: o.roll ?? '',
    stepFind: !o.to, stepConfirm: !!o.to,
    key: o.key ?? '', amount: o.amount ?? '', warnLarge: !!o.warnLarge, warnDay: !!o.warnDay,
    realName: o.to?.realName ?? '', displayName: o.to?.displayName ?? '', avatar: o.to ? avatarHtml({ sub: o.to.sub, avatarV: o.to.avatarV, name: o.to.realName }) : '',
  });
}

export function editPage(v: Viewer, o: { message?: string; ok?: boolean; photoEnabled?: boolean; profile: Profile }): string {
  return render('edit', { ...chrome(v, 'account'), photoEnabled: !!o.photoEnabled, noPhotoStore: !o.photoEnabled, hasPhoto: v.avatarV !== null, message: o.message ?? '', messageColor: o.ok ? GOOD : BAD, bio: o.profile.bio ?? '', github: o.profile.github ?? '', realName: o.profile.realName });
}

export function peoplePage(v: Viewer, p: Profile & { sub: string; avatarV: number | null }): string {
  return render('people', { ...chrome(v, 'none'), title: p.displayName, displayName: p.displayName, realName: p.realName, rollNo: p.rollNo ?? '', studyLine: studyLine(p), mood: moodLine(p), bio: p.bio ?? '', github: p.github ?? '', avatar: avatarHtml({ sub: p.sub, avatarV: p.avatarV, name: p.displayName }) });
}

export function choosePage(o: { csrf: string; places: Place[]; limit: number; installUrl: string | null; message: string }): string {
  return render('choose', { csrf: o.csrf, limit: o.limit, message: o.message, installUrl: o.installUrl ?? '', places: o.places.map((p) => ({ handle: p.handle, label: p.label, kind: p.kind === 'device' ? 'Device (2 places)' : 'Browser', when: new Date(p.at).toISOString().slice(0, 10) })) });
}

export const devicePage = (): string => render('device', {});

/** Shown on the sign-in page and in the welcome mail while TRIAL_MODE=1 (setup stage, operator's condition P1c). go-live-check fails while it is on. */
export const TRIAL_TEXT = 'Trial: your data will be deleted before the official start.';
export const trialOn = (): boolean => process.env.TRIAL_MODE === '1';

export function signInPage(o: { uid: string; devUsers?: readonly DevUser[]; error?: string; emailValue?: string; intro?: boolean }): string {
  const dev = o.devUsers?.length
    ? `<div style="display:flex;flex-direction:column;gap:12px;padding:16px;border-radius:8px;border:1px dashed #C9CFCF;background:#F6F8F8">
         <div style="font-size:12px;line-height:18px;color:#4A4A4A"><b>Development sign-in.</b> Shown only because DEV_FAKE_LOGIN is on. It signs you in as a dummy user, with no password. Moderators and admins get a simulated second step.</div>
         <form method="post" action="/interaction/${esc(o.uid)}/dev-login" style="margin:0;display:flex;flex-direction:column;gap:8px">
           ${o.devUsers
             .map(
               (u) =>
                 `<button type="submit" name="userId" value="${esc(u.id)}" style="font-family:inherit;display:flex;align-items:center;gap:12px;width:100%;min-height:44px;padding:8px 12px;box-sizing:border-box;border:1px solid #C9CFCF;border-radius:8px;background:#fff;cursor:pointer;text-align:left;color:#2B2B2B"><span style="width:32px;height:32px;border-radius:999px;background:#C8EDE6;color:#0A4339;display:flex;align-items:center;justify-content:center;font-weight:600;font-size:12px;flex:none">${esc(initials(u.name))}</span><span style="display:flex;flex-direction:column"><b style="font-size:14px;font-weight:600">${esc(u.name)}</b><span style="font-size:12px;color:#5B6363">${esc(u.roles.join(', '))} · ${esc(u.email)}</span></span></button>`,
             )
             .join('')}
         </form></div>`
    : '';
  return render('signin', {
    introClass: o.intro ? 'intro' : '',
    error: o.error ?? '',
    pwOpen: o.error || o.emailValue ? ' open' : '',
    devPanel: dev + (trialOn() ? `<div role="note" class="note"><b>${esc(TRIAL_TEXT)}</b> Members simply sign in again afterwards.</div>` : ''),
    googleHref: `/interaction/${esc(o.uid)}/google`,
    passwordAction: `/interaction/${esc(o.uid)}/login`,
    forgotHref: `/interaction/${esc(o.uid)}/forgot`,
    emailValue: o.emailValue ?? '',
  });
}

export function errorPage(title: string, message: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)} · Crispr One</title>
<style>@font-face{font-family:Montserrat;font-weight:400 800;src:url(/assets/montserrat.woff2) format('woff2')}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:Montserrat,Helvetica,Arial,sans-serif;color:#2B2B2B;background:#fff}
main{max-width:420px;padding:32px;display:flex;flex-direction:column;gap:16px}h1{margin:0;font-size:32px;line-height:40px;font-weight:700;color:#4A4A4A}p{margin:0;font-size:14px;line-height:22px;color:#5B6363}
.n{padding:12px 16px;border-radius:8px;border:1px solid #3F8FC4;font-size:14px;line-height:22px}a{color:#137A69;font-weight:600}</style></head>
<body><main><h1>${esc(title)}</h1><div class="n">${esc(message)}</div><a href="/">Back to Crispr One</a></main></body></html>`;
}


export interface FormField {
  name: string;
  label: string;
  type: 'text' | 'email' | 'password';
  value?: string;
  autocomplete?: string;
  placeholder?: string;
  /** A one-time numeric code (shows the numeric keypad and offers the code from the message). */
  numeric?: boolean;
  /** A code typed from an authenticator app OR a recovery code (letters, digits and dashes): no auto-capitalisation or spell-check. */
  code?: boolean;
}

const fieldData = (fields: FormField[]) =>
  fields.map((f) => ({
    name: f.name,
    label: f.label,
    type: f.type,
    value: f.type === 'password' ? '' : (f.value ?? ''),
    autocomplete: f.autocomplete ?? 'off',
    placeholder: f.placeholder ?? '',
    attrs: ` required${f.numeric ? ' inputmode="numeric" pattern="[0-9 ]*" maxlength="8"' : ''}${f.code ? ' autocapitalize="off" spellcheck="false" maxlength="20"' : ''}`,
  }));

/** A small standalone form page (forgot password, reset with a code, choose a new password) in the Crispr One look. */
export function authFormPage(o: {
  title: string;
  intro?: string;
  message?: string;
  ok?: boolean;
  action?: string;
  hidden?: { name: string; value: string }[];
  fields?: FormField[];
  submit?: string;
  links?: { href: string; label: string }[];
  /** Trusted, already-escaped HTML shown under the title (the QR code and recovery codes). Never user text. */
  body?: string;
}): string {
  return render('authform', {
    title: o.title,
    intro: o.intro ?? '',
    body: o.body ?? '',
    message: o.message ?? '',
    messageColor: o.ok ? GOOD : BAD,
    hasForm: !!o.action,
    action: o.action ?? '',
    hidden: o.hidden ?? [],
    fields: fieldData(o.fields ?? []),
    submit: o.submit ?? 'Continue',
    links: o.links ?? [],
  });
}

/** The signed-in "Change password" / "Set a password" page. */
export function passwordPage(v: Viewer, o: { hasPassword: boolean; message?: string; ok?: boolean }): string {
  const fields: FormField[] = [
    ...(o.hasPassword ? [{ name: 'current', label: 'Current password', type: 'password' as const, autocomplete: 'current-password' }] : []),
    { name: 'password', label: 'New password', type: 'password', autocomplete: 'new-password' },
    { name: 'confirm', label: 'Confirm new password', type: 'password', autocomplete: 'new-password' },
  ];
  return render('password', {
    ...chrome(v, 'account'),
    title: o.hasPassword ? 'Change password' : 'Set a password',
    intro: o.hasPassword ? 'Choose a new password for signing in without Google.' : 'You sign in with Google. A password lets you sign in without it too.',
    message: o.message ?? '',
    messageColor: o.ok ? GOOD : BAD,
    fields: fieldData(fields),
    submit: o.hasPassword ? 'Change password' : 'Set password',
  });
}

// ---- public pages (open without signing in; Google's consent screen needs a home page and a privacy page) ----
/** Where people write about their data: a SETTING (PRIVACY_CONTACT, an e-mail address), never fixed in code. */
const privacyContact = (): string => {
  const c = (process.env.PRIVACY_CONTACT ?? '').trim();
  return /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/.test(c) ? c : '';
};

export function infoPage(): string {
  return authFormPage({
    title: 'Crispr One',
    intro: 'Crispr One is the sign-in and the token account of the CRISPR club. You sign in once with your college Google account and use the club\'s apps with it.',
    body:
      (trialOn() ? `<p style="margin:0 0 12px;font-size:13px;line-height:20px;font-weight:600;color:#4A4A4A">${esc(TRIAL_TEXT)}</p>` : '') +
      '<p style="margin:0 0 12px;font-size:14px;line-height:22px;color:#4A4A4A">Only people with a college address can sign in. The tokens you earn and spend in the club\'s apps are shown on your Crispr One home page. ' +
      'Nothing here is sold, and no advertising is shown.</p>',
    links: [
      { href: '/auth/start', label: 'Sign in' },
      { href: '/privacy', label: 'Privacy' },
    ],
  });
}

export function privacyPage(): string {
  const c = privacyContact();
  const li = (t: string) => `<li style="margin:0 0 6px">${t}</li>`;
  const h = (t: string) => `<div style="margin:16px 0 6px;font-size:14px;font-weight:700;color:#0d1b1d">${t}</div>`;
  const ul = (items: string[]) => `<ul style="margin:0;padding-left:20px;font-size:14px;line-height:22px;color:#4A4A4A">${items.join('')}</ul>`;
  const body =
    (trialOn() ? `<p style="margin:0 0 4px;font-size:13px;line-height:20px;font-weight:600;color:#4A4A4A">${esc(TRIAL_TEXT)}</p>` : '') +
    h('What is stored, and why') +
    ul([
      li('Your <b>name and college e-mail address</b>, taken from your Google account when you first sign in: to know who you are and to show your name in the club\'s apps.'),
      li('Your <b>role</b> (student, teacher, moderator or admin): to decide what you may see and do.'),
      li('A <b>profile photo</b>, only if you upload one.'),
      li('A <b>password</b>, only if you set one: stored as a one-way hash, never readable. An <b>authenticator secret</b> and recovery codes, only if you turn on two-step verification (required for moderators and admins): stored encrypted.'),
      li('Your <b>token account</b>: every time an app gave you tokens or spent them, with the date, the app and the reason.'),
      li('Your <b>inbox</b>: short notices about your uploads, tokens and rentals. Read notices are deleted after 90 days and unread ones after 180 days, or at once when your account is deleted.'),
      li('A <b>record of sign-ins and security events</b> (for example "signed in", "password changed", "sign-in refused"): to protect your account. Refused sign-ins record no address.'),
      li('<b>Server logs</b> with the time and the address of a request: to find faults and attacks. They are not used for anything else.'),
    ]) +
    h('What is not stored') +
    ul([li('Your Google password or Google\'s access tokens. We only learn who you are at the moment you sign in.'), li('Advertising or tracking data. Nothing is sold or shared outside the club\'s own apps.')]) +
    h('Cookies') +
    ul([li('Only the cookies needed to keep you signed in and to complete a sign-in safely. No tracking cookies.')]) +
    h('Who can see it') +
    ul([li('You, through your account pages. The club\'s apps you sign in to receive your name, e-mail address and role. A few operators of the platform can read the data to run it.')]) +
    h('Deleting your data') +
    `<p style="margin:0;font-size:14px;line-height:22px;color:#4A4A4A">${
      c ? `Write to <a href="mailto:${esc(c)}" style="color:#0d1b1d">${esc(c)}</a>` : 'Ask the CRISPR club\'s administrators'
    } and an operator deletes your name, e-mail address, photo, password, authenticator, sessions and sign-ins. The record of your tokens stays, but under a random number that no longer leads to you. ` +
    `The club's other apps are told to delete what they hold about you. ${trialOn() ? 'During the trial all data is deleted anyway before the official start; you simply sign in again afterwards.' : ''}</p>`;
  return authFormPage({ title: 'Privacy at Crispr One', intro: 'In short: we keep what is needed to sign you in and to count your tokens, and nothing else.', body, links: [{ href: '/info', label: 'About Crispr One' }, { href: '/auth/start', label: 'Sign in' }] });
}

const INBOX_EMPTY = { all: 'Nothing here yet. Notices about your uploads, tokens and rentals will appear here.', unread: 'Nothing unread.' };

export function inboxPage(v: Viewer, items: Notice[], opts: { unreadOnly: boolean; next: string | null; unread: number }): string {
  return render('inbox', {
    ...chrome({ ...v, unread: opts.unread }, 'none'),
    unread: opts.unread,
    hasUnread: opts.unread > 0,
    allColor: opts.unreadOnly ? '#5B6363' : '#137A69',
    unreadColor: opts.unreadOnly ? '#137A69' : '#5B6363',
    empty: items.length === 0,
    emptyText: opts.unreadOnly ? INBOX_EMPTY.unread : INBOX_EMPTY.all,
    notices: items.map((n) => ({
      id: n.id, title: n.title, body: n.body, when: whenLong(n.createdAt), unread: !n.read,
      bg: n.read ? '#FFFFFF' : '#F6F8F8', dot: n.read ? 'transparent' : GOOD, weight: n.read ? 600 : 700, state: n.read ? 'read' : 'unread',
      hasLink: !!n.link && /^https?:\/\//.test(n.link), link: n.link ?? '',
    })),
    hasNext: !!opts.next,
    nextHref: opts.next ? `/inbox?${opts.unreadOnly ? 'filter=unread&' : ''}cursor=${encodeURIComponent(opts.next)}` : '#',
  });
}
