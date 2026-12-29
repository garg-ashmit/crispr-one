import type { BlockList } from 'node:net';
import { ipAllowed, parseAllowList } from '../web/net.js';
import { keyOf } from './limits.js';

/**
 * "Per address" limits break for a SHARED address: everybody who comes through AuthBahn's tunnel reaches us as ONE address, so one person who fails often
 * would lock the whole tunnel out. For addresses listed in SHARED_ADDRESSES the counter is therefore kept per sign-in ATTEMPT (the interaction or ticket
 * id) instead of per address; the limits per ACCOUNT are the same for everybody and stay in place. Every other address is limited per address as before.
 */
export type AddrKey = (ip: string, name: string, attempt: string) => string;

export function makeAddrKey(shared: readonly string[] | undefined): AddrKey {
  const list: BlockList | undefined = shared?.length ? parseAllowList(shared) : undefined;
  return (ip, name, attempt) => (list && ipAllowed(list, ip) ? `rl:${name}:att:${keyOf(attempt)}` : `rl:${name}:ip:${keyOf(ip)}`);
}
