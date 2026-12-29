import { BlockList, isIP } from 'node:net';

/** Parses "10.0.0.0/8, 127.0.0.1" style lists. A bare address means /32 (or /128). Throws on garbage so a typo cannot silently open or close access. */
export function parseAllowList(list: readonly string[]): BlockList {
  const bl = new BlockList();
  for (const raw of list) {
    const [addr, prefix] = raw.trim().split('/');
    const fam = isIP(addr ?? '');
    if (!addr || !fam) throw new Error(`bad address in allow list: ${JSON.stringify(raw)}`);
    const bits = prefix === undefined ? (fam === 4 ? 32 : 128) : Number(prefix);
    if (!Number.isInteger(bits) || bits < 0 || bits > (fam === 4 ? 32 : 128)) throw new Error(`bad prefix in allow list: ${JSON.stringify(raw)}`);
    bl.addSubnet(addr, bits, fam === 4 ? 'ipv4' : 'ipv6');
  }
  return bl;
}

/** True when the peer address is in the list. IPv4-mapped IPv6 addresses (::ffff:1.2.3.4) are treated as IPv4. */
export function ipAllowed(bl: BlockList, ip: string): boolean {
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1];
  const addr = v4 ?? ip;
  const fam = isIP(addr);
  return fam !== 0 && bl.check(addr, fam === 4 ? 'ipv4' : 'ipv6');
}
