/**
 * The destination policy for `web_fetch`: which hosts and addresses count
 * as internal, and a DNS lookup that refuses internal answers.
 *
 * One policy, applied at connection time to every request the tool makes:
 * the page, each redirect hop, and robots.txt (and its redirects). The
 * lookup hands the HTTP client only an address it has checked, so the
 * connection can't land somewhere the check didn't see (DNS rebinding
 * between a pre-flight lookup and the connect).
 *
 * "Internal" covers everything that isn't ordinary public unicast:
 * loopback, private and shared (CGNAT) ranges, link-local, unique-local,
 * multicast, reserved and documentation blocks, and IPv6 forms that carry
 * an IPv4 address inside them (mapped, NAT64, 6to4), judged by the IPv4
 * address they carry.
 */

import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { BlockList, isIP } from "node:net";

/** Hostnames that are always internal, whatever DNS says. */
const INTERNAL_HOSTNAMES = ["localhost"];
const INTERNAL_HOSTNAME_SUFFIXES = [".local", ".internal", ".localhost", ".home.arpa"];

const IPV4_INTERNAL_SUBNETS: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // shared address space (CGNAT)
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local (cloud metadata lives here)
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation (TEST-NET-1)
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation (TEST-NET-2)
  ["203.0.113.0", 24], // documentation (TEST-NET-3)
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, and 255.255.255.255 broadcast
];

const IPV6_INTERNAL_SUBNETS: ReadonlyArray<readonly [string, number]> = [
  ["::", 128], // unspecified
  ["::1", 128], // loopback
  ["::", 96], // IPv4-compatible (deprecated)
  ["100::", 64], // discard
  ["2001::", 23], // IETF protocol assignments (Teredo, ORCHID, ...)
  ["2001:db8::", 32], // documentation
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["fec0::", 10], // site-local (deprecated)
  ["ff00::", 8], // multicast
];

/** IPv6 prefixes whose low bits carry an IPv4 address, judged by that address. */
const NAT64_PREFIX_HEXTETS = [0x64, 0xff9b, 0, 0, 0, 0];
const SIX_TO_FOUR_FIRST_HEXTET = 0x2002;

/** `net.isIP` results. */
const IP_VERSION = { v4: 4, v6: 6 } as const;
const IPV6_HEXTETS = 8;
const HEXTET_RADIX = 16;
const BYTE_MASK = 0xff;
const BITS_PER_BYTE = 8;

function buildInternalBlockList(): BlockList {
  const blockList = new BlockList();
  for (const [network, prefix] of IPV4_INTERNAL_SUBNETS) {
    blockList.addSubnet(network, prefix, "ipv4");
  }
  for (const [network, prefix] of IPV6_INTERNAL_SUBNETS) {
    blockList.addSubnet(network, prefix, "ipv6");
  }
  return blockList;
}

/** Node checks IPv4-mapped IPv6 (`::ffff:a.b.c.d`, any spelling) against the IPv4 rules. */
const INTERNAL_ADDRESSES = buildInternalBlockList();

/** Strip the brackets `URL.hostname` keeps around an IPv6 literal. */
export function unbracketHost(hostname: string): string {
  const isBracketed = hostname.startsWith("[") && hostname.endsWith("]");
  return isBracketed ? hostname.slice(1, -1) : hostname;
}

/** Expand an IPv6 address (any valid spelling) to its eight 16-bit groups. */
function ipv6Hextets(address: string): number[] {
  const [head, tail] = address.includes("::") ? address.split("::") : [address, undefined];
  const parseGroups = (part: string | undefined): number[] => {
    if (part === undefined || part === "") return [];
    const groups: number[] = [];
    for (const group of part.split(":")) {
      if (group.includes(".")) {
        const octets = group.split(".").map(Number);
        groups.push(
          (octets[0] << BITS_PER_BYTE) | octets[1],
          (octets[2] << BITS_PER_BYTE) | octets[3],
        );
      } else {
        groups.push(parseInt(group, HEXTET_RADIX));
      }
    }
    return groups;
  };
  const headGroups = parseGroups(head);
  const tailGroups = parseGroups(tail);
  const zeros = new Array<number>(IPV6_HEXTETS - headGroups.length - tailGroups.length).fill(0);
  return tail === undefined ? headGroups : [...headGroups, ...zeros, ...tailGroups];
}

function ipv4FromHextets(high: number, low: number): string {
  const octets = [high >> BITS_PER_BYTE, high & BYTE_MASK, low >> BITS_PER_BYTE, low & BYTE_MASK];
  return octets.join(".");
}

/** The IPv4 address a NAT64 or 6to4 IPv6 address carries, or null. */
function embeddedIpv4(address: string): string | null {
  const hextets = ipv6Hextets(address);
  const isNat64 = NAT64_PREFIX_HEXTETS.every((value, index) => hextets[index] === value);
  if (isNat64) {
    return ipv4FromHextets(hextets[6], hextets[7]);
  }
  if (hextets[0] === SIX_TO_FOUR_FIRST_HEXTET) {
    return ipv4FromHextets(hextets[1], hextets[2]);
  }
  return null;
}

/**
 * Is this IP literal internal? Anything that isn't a valid IP is treated
 * as internal, so a value the classifier can't read is never let through.
 */
export function isInternalAddress(ip: string): boolean {
  const address = unbracketHost(ip.trim());
  const version = isIP(address);
  if (version === IP_VERSION.v4) {
    return INTERNAL_ADDRESSES.check(address, "ipv4");
  }
  if (version !== IP_VERSION.v6) {
    return true;
  }
  if (INTERNAL_ADDRESSES.check(address, "ipv6")) {
    return true;
  }
  const carried = embeddedIpv4(address);
  return carried !== null && INTERNAL_ADDRESSES.check(carried, "ipv4");
}

/** Hostnames that are internal by name, before any DNS. */
export function isInternalHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (INTERNAL_HOSTNAMES.includes(host)) return true;
  return INTERNAL_HOSTNAME_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

/** Thrown (through the lookup callback) when DNS answers with an internal address. */
export class InternalAddressError extends Error {
  readonly code = "EWEBFETCHINTERNAL";
  constructor(
    readonly hostname: string,
    readonly address: string,
  ) {
    super(`${hostname} resolves to internal address ${address}`);
    this.name = "InternalAddressError";
  }
}

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void;

interface LookupOptions {
  family?: number | string;
  all?: boolean;
}

/** The resolver `guardedLookup` asks; `dns.lookup` unless a test supplies one. */
export type DnsResolver = (
  hostname: string,
  options: { all: true; family?: number },
  callback: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
) => void;

const systemResolver: DnsResolver = (hostname, options, callback) => {
  dnsLookup(hostname, options, (err, addresses) => callback(err, addresses));
};

/** A `lookup` for `http.request` / `net.connect`. */
export type GuardedLookup = (
  hostname: string,
  options: LookupOptions,
  callback: LookupCallback,
) => void;

/**
 * A DNS lookup for the HTTP client that applies the policy to every answer.
 * When internal destinations aren't allowed, any internal answer fails the
 * lookup (one bad record is enough: a resolver may hand the client any of
 * them). The client connects only to an address returned from here.
 */
export function guardedLookup(
  allowInternal: boolean,
  resolver: DnsResolver = systemResolver,
): GuardedLookup {
  return (hostname, options, callback) => {
    const family = typeof options.family === "number" ? options.family : undefined;
    resolver(hostname, { all: true, family }, (err, answers) => {
      if (err) {
        callback(err, []);
        return;
      }
      if (!allowInternal) {
        const internal = answers.find((answer) => isInternalAddress(answer.address));
        if (internal) {
          callback(new InternalAddressError(hostname, internal.address), []);
          return;
        }
      }
      if (options.all === true) {
        callback(null, answers);
        return;
      }
      const first = answers[0];
      if (!first) {
        callback(
          Object.assign(new Error(`no addresses for ${hostname}`), { code: "ENOTFOUND" }),
          [],
        );
        return;
      }
      callback(null, first.address, first.family);
    });
  };
}
