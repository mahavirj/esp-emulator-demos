// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
// SPDX-License-Identifier: Apache-2.0

// node --test matter-chip-playground/matter.test.mjs

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { frameLabel, MATTER_PORT, matterMessage } from './matter.mjs'

const NODE = [1, 2, 3, 4, 5, 6, 7, 8]

/**
 * A Matter message: its header with the node IDs asked for, then the protocol
 * header of `opcode` in `protocol`, and a payload.
 */
function message({ session = 0, type = 0, source = false, dest = 0, opcode = 0x30, protocol = 0 } = {}) {
  const ids = [...(source ? NODE : []), ...(dest === 1 ? NODE : dest === 2 ? [9, 9] : [])]
  return Uint8Array.of((source ? 4 : 0) | dest, session & 0xff, session >> 8, type, 1, 0, 0, 0, ...ids, 0x05, opcode, 0x34, 0x12, protocol & 0xff, protocol >> 8, 0xaa, 0xbb)
}

/** `payload` in a UDP datagram, in an IPv4 packet with `options` bytes of options, in an Ethernet frame. */
function udp(payload, from, to, options = 0) {
  const ip = 20 + options
  const frame = new Uint8Array(14 + ip + 8 + payload.length)
  const view = new DataView(frame.buffer)
  frame.set([2, 0, 0, 0xe5, 0, 1, 0x24, 0x0a, 0xc4, 0, 0, 0, 0x08, 0x00])
  frame.set([0x40 | (ip / 4), 0, 0, 0, 0, 0, 0, 0, 64, 17, 0, 0, 192, 168, 4, 1, 192, 168, 4, 118], 14)
  view.setUint16(16, frame.length - 14)
  view.setUint16(14 + ip, from)
  view.setUint16(14 + ip + 2, to)
  view.setUint16(14 + ip + 4, 8 + payload.length)
  frame.set(payload, 14 + ip + 8)
  return frame
}

test('the messages that set a session up are named', () => {
  assert.equal(matterMessage(message({ opcode: 0x20 })), 'Matter PASE parameter request')
  assert.equal(matterMessage(message({ opcode: 0x30 })), 'Matter CASE Sigma1')
  assert.equal(matterMessage(message({ opcode: 0x40 })), 'Matter status report')
})

test('the protocol header is found past the node IDs the flags announce', () => {
  assert.equal(matterMessage(message({ source: true, opcode: 0x31 })), 'Matter CASE Sigma2')
  assert.equal(matterMessage(message({ source: true, dest: 1, opcode: 0x32 })), 'Matter CASE Sigma3')
  assert.equal(matterMessage(message({ dest: 2, opcode: 0x10 })), 'Matter acknowledgement')
})

test('a message of a session is encrypted, and says only which session', () => {
  assert.equal(matterMessage(message({ session: 30360 })), 'Matter, encrypted (session 30360)')
  // Session 0 of the group type is not the unsecured session.
  assert.equal(matterMessage(message({ type: 1 })), 'Matter, encrypted (session 0)')
})

test('what cannot be read is a message all the same', () => {
  assert.equal(matterMessage(message({ opcode: 0x77 })), 'Matter message')
  assert.equal(matterMessage(message({ opcode: 0x30, protocol: 1 })), 'Matter message')
  assert.equal(matterMessage(message({ source: true }).subarray(0, 18)), 'Matter')
  assert.equal(matterMessage(Uint8Array.of(0, 0, 0)), 'Matter')
})

test('a frame is named by what it carries', () => {
  assert.equal(frameLabel(udp(message({ opcode: 0x22 }), 50000, MATTER_PORT)), 'Matter PASE Pake1')
  assert.equal(frameLabel(udp(message({ opcode: 0x23 }), MATTER_PORT, 50000)), 'Matter PASE Pake2')
  assert.equal(frameLabel(udp(message({ opcode: 0x24 }), 50000, MATTER_PORT, 4)), 'Matter PASE Pake3')
  assert.equal(frameLabel(udp(Uint8Array.of(0, 0), 5353, 5353)), 'mDNS')
  assert.equal(frameLabel(udp(Uint8Array.of(0, 0), 40000, 9)), 'UDP 192.168.4.1:40000 → 192.168.4.118:9')
})
