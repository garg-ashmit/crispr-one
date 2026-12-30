import { createHmac } from 'node:crypto';
import type { Redis } from 'ioredis';
import { importSPKI, jwtVerify } from 'jose';

// "Places": how many sign-ins a person may keep at once. A browser is one place. A device that was linked from AuthBahn is two places and
// covers every browser on it. The limit is the same for everybody (staff too). Nothing is ended silently: at the limit the person chooses.

export interface PlaceSession {
  createdAt: number;
  /** Short readable name of the browser ("Firefox on Linux"). */
  ua?: string;
  deviceId?: string;
  deviceName?: string;
  /** Epoch ms until which the device link counts; renewed by opening the link again, 30 days each time. */
  deviceUntil?: number;
}
export const DEVICE_LINK_DAYS = 30;
export const DEVICE_PLACES = 2;

/** "Firefox on Linux" from the User-Agent. Only for showing the person their own sign-ins; never trusted for anything. */
export function describeBrowser(ua: string | undefined): string {
  const u = ua ?? '';
  const browser = /Edg\//.test(u) ? 'Edge' : /OPR\/|Opera/.test(u) ? 'Opera' : /Firefox\//.test(u) ? 'Firefox' : /Chrome\//.test(u) ? 'Chrome' : /Safari\//.test(u) ? 'Safari' : 'Browser';
  const os = /Android/.test(u) ? 'Android' : /iPhone|iPad/.test(u) ? 'iOS' : /Windows/.test(u) ? 'Windows' : /Mac OS X/.test(u) ? 'macOS' : /Linux/.test(u) ? 'Linux' : '';
  return os ? `${browser} on ${os}` : browser;
}

export interface Place {
  /** Not the cookie value: a short keyed hash of it, so the page never carries a usable session id. */
  handle: string;
  kind: 'browser' | 'device';
  label: string;
  at: number;
  places: number;
  /** Session ids behind it (never shown). */
  ids: string[];
  current: boolean;
}

export const handleOf = (key: string, id: string): string => createHmac('sha256', key).update(id).digest('base64url').slice(0, 16);

const linked = (s: PlaceSession, now: number): boolean => !!s.deviceId && (s.deviceUntil ?? 0) > now;

/** Groups the person's live sessions into places. */
export function placesOf(live: { id: string; s: PlaceSession }[], key: string, currentId?: string, now = Date.now()): Place[] {
  const out: Place[] = [];
  const dev = new Map<string, Place>();
  for (const { id, s } of live) {
    if (linked(s, now)) {
      const g = dev.get(s.deviceId!);
      if (g) {
        g.ids.push(id);
        g.at = Math.max(g.at, s.createdAt);
        g.current ||= id === currentId;
      } else {
        const p: Place = { handle: handleOf(key, `device:${s.deviceId}`), kind: 'device', label: s.deviceName || 'Linked device', at: s.createdAt, places: DEVICE_PLACES, ids: [id], current: id === currentId };
        dev.set(s.deviceId!, p);
        out.push(p);
      }
    } else out.push({ handle: handleOf(key, id), kind: 'browser', label: s.ua || 'Browser', at: s.createdAt, places: 1, ids: [id], current: id === currentId });
  }
  return out.sort((a, b) => b.at - a.at);
}
export const usedPlaces = (p: Place[]): number => p.reduce((n, x) => n + x.places, 0);

/** The person's live sessions (index entries of expired ones are dropped on the way). */
export async function liveSessions(valkey: Redis, sub: string): Promise<{ id: string; s: PlaceSession & Record<string, unknown> }[]> {
  const ids = await valkey.smembers(`portal:user:${sub}`);
  if (!ids.length) return [];
  const raws = await valkey.mget(ids.map((i) => `portal:session:${i}`));
  const out: { id: string; s: PlaceSession & Record<string, unknown> }[] = [];
  ids.forEach((id, i) => {
    const raw = raws[i];
    if (raw) out.push({ id, s: JSON.parse(raw) as PlaceSession & Record<string, unknown> });
    else void valkey.srem(`portal:user:${sub}`, id);
  });
  return out;
}

export async function endSessions(valkey: Redis, sub: string, ids: string[]): Promise<void> {
  if (!ids.length) return;
  const m = valkey.multi();
  for (const id of ids) m.del(`portal:session:${id}`).srem(`portal:user:${sub}`, id);
  await m.exec();
}

// ---- the AuthBahn device ticket ----
export interface DeviceTicket { sub: string; deviceId: string; deviceName: string; jti: string }
export class TicketError extends Error {}

/** The public key (SPKI, PEM) arrives in a setting; "\n" written as two characters is accepted so it fits one line of an env file. */
export const pemOf = (raw: string): string => raw.replace(/\\n/g, '\n').trim();

/**
 * Checks a ticket from AuthBahn: ES256, signed with AuthBahn's key, issuer "authbahn", audience = this server's address, valid for at most
 * 2 minutes, usable once (the jti is remembered). Claims: sub (the person), device_id, device_name, jti.
 */
export async function checkTicket(valkey: Redis, pem: string, issuer: string, ticket: string, now = new Date()): Promise<DeviceTicket> {
  let payload;
  try {
    const key = await importSPKI(pemOf(pem), 'ES256');
    ({ payload } = await jwtVerify(ticket, key, { algorithms: ['ES256'], issuer: 'authbahn', audience: issuer, currentDate: now, maxTokenAge: '2m', clockTolerance: 5 }));
  } catch {
    throw new TicketError('This link is not valid or has expired. Open it again from AuthBahn.');
  }
  const { sub, device_id: deviceId, device_name: deviceName, jti, exp, iat } = payload as Record<string, unknown>;
  if (typeof sub !== 'string' || typeof deviceId !== 'string' || !/^[\w.:-]{1,80}$/.test(deviceId) || typeof jti !== 'string' || !jti || typeof exp !== 'number' || typeof iat !== 'number' || exp - iat > 120)
    throw new TicketError('This link is not valid or has expired. Open it again from AuthBahn.');
  const name = typeof deviceName === 'string' ? deviceName.replace(/[\u0000-\u001f\u007f<>]/g, ' ').trim().slice(0, 60) : '';
  if ((await valkey.set(`device:jti:${jti}`, '1', 'EX', 300, 'NX')) !== 'OK') throw new TicketError('This link was already used. Open it again from AuthBahn.');
  return { sub, deviceId, deviceName: name || 'Linked device', jti };
}
