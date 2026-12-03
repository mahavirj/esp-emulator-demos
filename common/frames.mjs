// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
// SPDX-License-Identifier: Apache-2.0

// One-line descriptions of Ethernet frames, for the link log.

const DHCP_TYPES = ['', 'DISCOVER', 'OFFER', 'REQUEST', 'DECLINE', 'ACK', 'NAK', 'RELEASE', 'INFORM']
const hex2 = (b) => b.toString(16).padStart(2, '0')
const mac = (f, o) => Array.from(f.subarray(o, o + 6), hex2).join(':')
const ip4 = (f, o) => `${f[o]}.${f[o + 1]}.${f[o + 2]}.${f[o + 3]}`
const u16 = (f, o) => (f[o] << 8) | f[o + 1]

function dhcp(f, bootp) {
  // Options follow the 236-byte BOOTP header and the 4-byte magic cookie.
  let type = 0
  let requested = null
  for (let o = bootp + 240; o + 1 < f.length && f[o] !== 255; ) {
    if (f[o] === 0) {
      o++
      continue
    }
    const len = f[o + 1]
    if (f[o] === 53) type = f[o + 2]
    if (f[o] === 50 && len === 4) requested = ip4(f, o + 2)
    o += 2 + len
  }
  const yours = ip4(f, bootp + 16)
  const addr = yours !== '0.0.0.0' ? ` ${yours}` : requested ? ` ${requested}` : ''
  return `DHCP ${DHCP_TYPES[type] ?? `type ${type}`}${addr}`
}

function tcpFlags(bits) {
  return [['SYN', 2], ['FIN', 1], ['RST', 4], ['ACK', 16]].filter(([, b]) => bits & b).map(([n]) => n).join(',')
}

/**
 * @param {Uint8Array} f  an Ethernet frame
 * @returns {{ text: string, flow?: string, bytes?: number, udp?: { sport: number, dport: number, payload: Uint8Array } }}
 *          `flow` is equal for frames a log can count instead of listing: the
 *          data and acknowledgement segments of one TCP connection, in both
 *          directions. `bytes` is what such a segment carries. `udp` is a UDP
 *          datagram's ports and what it carries, for a caller that knows the
 *          protocol on them.
 */
export function describe(f) {
  if (f.length < 14) return { text: `runt (${f.length} bytes)` }
  const type = u16(f, 12)
  if (type === 0x0806 && f.length >= 42) {
    const text = u16(f, 20) === 1
      ? `ARP who has ${ip4(f, 38)}? tell ${ip4(f, 28)}`
      : `ARP ${ip4(f, 28)} is at ${mac(f, 22)}`
    return { text }
  }
  if (type === 0x86dd) return { text: 'IPv6 (the guest has none)', flow: 'ipv6' }
  if (type !== 0x0800 || f.length < 34) return { text: `ethertype 0x${type.toString(16)}` }

  const ip = 14
  const l4 = ip + (f[ip] & 15) * 4
  const src = ip4(f, ip + 12)
  const dst = ip4(f, ip + 16)
  switch (f[ip + 9]) {
    case 1: {
      const kind = f[l4] === 8 ? 'echo request' : f[l4] === 0 ? 'echo reply' : `type ${f[l4]}`
      return { text: `ICMP ${kind} ${src} → ${dst}` }
    }
    case 17: {
      const sport = u16(f, l4)
      const dport = u16(f, l4 + 2)
      if ((sport === 67 || sport === 68) && (dport === 67 || dport === 68)) return { text: dhcp(f, l4 + 8) }
      return { text: `UDP ${src}:${sport} → ${dst}:${dport}`, udp: { sport, dport, payload: f.subarray(l4 + 8) } }
    }
    case 6: {
      const sport = u16(f, l4)
      const dport = u16(f, l4 + 2)
      const flags = f[l4 + 13]
      const payload = u16(f, ip + 2) - (l4 - ip) - (f[l4 + 12] >> 4) * 4
      // SYN, FIN and RST are worth a line each; the rest is the stream.
      if (flags & 7) return { text: `TCP ${src}:${sport} → ${dst}:${dport} [${tcpFlags(flags)}]` }
      // One name for both directions: the end with the ephemeral port first.
      const ends = [`${src}:${sport}`, `${dst}:${dport}`]
      if (sport < dport) ends.reverse()
      const stream = `TCP ${ends[0]} ⇄ ${ends[1]} stream`
      return { text: stream, flow: stream, bytes: payload }
    }
    default:
      return { text: `IP protocol ${f[ip + 9]} ${src} → ${dst}` }
  }
}
