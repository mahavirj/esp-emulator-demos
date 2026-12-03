// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
// SPDX-License-Identifier: Apache-2.0

// node --test common/linux.test.mjs

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { GATEWAY, ownLease } from './linux.mjs'

const MAC = [0x02, 0x00, 0x00, 0xe5, 0x00, 0x01]
const ADDRESS = GATEWAY.split('.').map(Number)
const DISCOVER = 1, OFFER = 2, REQUEST = 3, ACK = 5, RELEASE = 7

/** A DHCP message of `type` as a client sends it: broadcast, from no address, with what busybox's udhcpc adds. */
function request(type, { port = 67 } = {}) {
  const options = [53, 1, type, 61, 7, 1, ...MAC, 57, 2, 2, 64, 55, 3, 1, 3, 6, 255]
  const frame = new Uint8Array(14 + 20 + 8 + 240 + options.length)
  const view = new DataView(frame.buffer)
  frame.set([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, ...MAC, 0x08, 0x00])
  frame.set([0x45, 0, 0, 0, 0, 0, 0, 0, 64, 17, 0, 0, 0, 0, 0, 0, 255, 255, 255, 255], 14)
  view.setUint16(16, frame.length - 14)
  view.setUint16(34, 68)
  view.setUint16(36, port)
  view.setUint16(38, frame.length - 34)
  frame.set([1, 1, 6, 0, 0xde, 0xad, 0xbe, 0xef], 42)
  frame.set(MAC, 42 + 28)
  view.setUint32(42 + 236, 0x63825363)
  frame.set(options, 42 + 240)
  return frame
}

/** The DHCP options of a reply, by number. */
function options(reply) {
  const found = {}
  for (let at = 42 + 240; reply[at] !== 255; at += 2 + reply[at + 1]) found[reply[at]] = [...reply.subarray(at + 2, at + 2 + reply[at + 1])]
  return found
}

test('a discover is offered the gateway address, with no router', () => {
  const reply = ownLease(request(DISCOVER))
  const view = new DataView(reply.buffer)
  assert.deepEqual([...reply.subarray(0, 6)], MAC)
  assert.equal(view.getUint16(12), 0x0800)
  assert.deepEqual([view.getUint16(34), view.getUint16(36)], [67, 68])
  assert.equal(view.getUint16(16), reply.length - 14)
  assert.equal(view.getUint16(38), reply.length - 34)
  // A reply to the request's transaction, for its hardware address.
  assert.equal(reply[42], 2)
  assert.equal(view.getUint32(46), 0xdeadbeef)
  assert.deepEqual([...reply.subarray(42 + 16, 42 + 20)], ADDRESS)
  assert.deepEqual([...reply.subarray(42 + 28, 42 + 34)], MAC)
  assert.deepEqual(options(reply), { 53: [OFFER], 54: ADDRESS, 51: [255, 255, 255, 255], 1: [255, 255, 255, 0] })
})

test('the reply\'s IP header checks', () => {
  const view = new DataView(ownLease(request(DISCOVER)).buffer)
  let sum = 0
  for (let at = 14; at < 34; at += 2) sum += view.getUint16(at)
  while (sum > 0xffff) sum = (sum & 0xffff) + (sum >>> 16)
  assert.equal(sum, 0xffff)
})

test('a request is acknowledged', () => {
  assert.deepEqual(options(ownLease(request(REQUEST)))[53], [ACK])
})

test('a view into a larger buffer is read from its own start', () => {
  const frame = request(DISCOVER)
  const memory = new Uint8Array(frame.length + 100)
  memory.set(frame, 60)
  assert.deepEqual(options(ownLease(memory.subarray(60, 60 + frame.length)))[53], [OFFER])
})

test('other frames are not answered', () => {
  assert.equal(ownLease(request(RELEASE)), null)
  assert.equal(ownLease(request(DISCOVER, { port: 53 })), null)
  assert.equal(ownLease(request(DISCOVER).subarray(0, 60)), null)
  const arp = new Uint8Array(42)
  arp.set([0x08, 0x06], 12)
  assert.equal(ownLease(arp), null)
})
