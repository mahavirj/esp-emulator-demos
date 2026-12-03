// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
// SPDX-License-Identifier: Apache-2.0

// What an Ethernet frame between Linux and a light carries, in a few words:
// the Matter message when it is one, as far as it can be read from outside.

import { describe } from '../common/frames.mjs'

const MDNS_PORT = 5353
/** The UDP port Matter devices listen on, and chip-tool's commissioner sends from a port of its own. */
export const MATTER_PORT = 5540

/** The messages that set a session up, which travel unencrypted (protocol 0, Secure Channel). */
const SECURE_CHANNEL = new Map([
  [0x10, 'acknowledgement'],
  [0x20, 'PASE parameter request'], [0x21, 'PASE parameter response'], [0x22, 'PASE Pake1'], [0x23, 'PASE Pake2'], [0x24, 'PASE Pake3'],
  [0x30, 'CASE Sigma1'], [0x31, 'CASE Sigma2'], [0x32, 'CASE Sigma3'], [0x33, 'CASE Sigma2 resume'],
  [0x40, 'status report'],
])

/**
 * A Matter message, by its header (Matter Core Specification, 4.4).
 * @param {Uint8Array} m  the UDP payload
 */
export function matterMessage(m) {
  if (m.length < 8) return 'Matter'
  const session = m[1] | (m[2] << 8)
  // Session 0 with the unicast session type is the unsecured session: the rest is readable.
  if (session !== 0 || (m[3] & 3) !== 0) return `Matter, encrypted (session ${session})`
  // Past the source and destination node IDs, when the flags say they are there.
  const payload = 8 + (m[0] & 4 ? 8 : 0) + ((m[0] & 3) === 1 ? 8 : (m[0] & 3) === 2 ? 2 : 0)
  if (m.length < payload + 6) return 'Matter'
  const protocol = m[payload + 4] | (m[payload + 5] << 8)
  return `Matter ${(protocol === 0 && SECURE_CHANNEL.get(m[payload + 1])) || 'message'}`
}

/** @param {Uint8Array} frame  an Ethernet frame */
export function frameLabel(frame) {
  const { text, udp } = describe(frame)
  if (!udp) return text
  const ports = [udp.sport, udp.dport]
  if (ports.includes(MDNS_PORT)) return 'mDNS'
  // Matter's port is the device's; chip-tool sends from one the system gave it.
  if (ports.includes(MATTER_PORT)) return matterMessage(udp.payload)
  return text
}
