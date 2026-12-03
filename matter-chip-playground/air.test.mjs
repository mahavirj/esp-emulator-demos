// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
// SPDX-License-Identifier: Apache-2.0

// node --test matter-chip-playground/air.test.mjs

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BleAir, Switch } from './air.mjs'

const LINUX = [0x02, 0, 0, 0xe5, 0, 0x01]
const C3 = [0x24, 0x0a, 0xc4, 0, 0, 0x00]
const C6 = [0x24, 0x0a, 0xc4, 0, 0x10, 0x00]
const BROADCAST = [0xff, 0xff, 0xff, 0xff, 0xff, 0xff]
const frame = (to, from, fill = 0) => Uint8Array.of(...to, ...from, 0x08, 0x00, fill, fill)

/** A switch with the three machines on it; `got` has what each was delivered, `crossed` each frame once. */
function network() {
  const got = { linux: [], c3: [], c6: [] }
  const crossed = []
  const air = new Switch((from, to, f) => crossed.push([from, to, f[14]]))
  for (const port of Object.keys(got)) air.plug(port, (f) => got[port].push(f))
  return { air, got, crossed }
}

test('a frame for an address not heard yet goes to every other port', () => {
  const { air, got, crossed } = network()
  air.from('linux', frame(C3, LINUX, 1))
  assert.deepEqual([got.linux.length, got.c3.length, got.c6.length], [0, 1, 1])
  assert.deepEqual(crossed, [['linux', ['c3', 'c6'], 1]])
  // Each port may keep its frame: they are not one buffer.
  assert.notEqual(got.c3[0].buffer, got.c6[0].buffer)
})

test('a frame for an address heard goes to its port alone, as the buffer that came', () => {
  const { air, got, crossed } = network()
  air.from('c3', frame(BROADCAST, C3))
  const reply = frame(C3, LINUX, 2)
  air.from('linux', reply)
  assert.equal(got.c3.at(-1), reply)
  assert.equal(got.c6.length, 1)
  assert.deepEqual(crossed.at(-1), ['linux', ['c3'], 2])
})

test('a frame for a group goes to every other port, whoever was heard', () => {
  const { air, got } = network()
  air.from('c3', frame(BROADCAST, C3))
  air.from('c6', frame(BROADCAST, C6))
  air.from('linux', frame([0x01, 0x00, 0x5e, 0, 0, 0xfb], LINUX, 3))
  assert.deepEqual([got.c3.at(-1)[14], got.c6.at(-1)[14]], [3, 3])
})

test('a frame for the port it came from, and one too short to have addresses, go nowhere', () => {
  const { air, got, crossed } = network()
  air.from('c3', frame(BROADCAST, C3))
  crossed.length = 0
  air.from('c3', frame(C3, C3))
  air.from('linux', Uint8Array.of(1, 2, 3))
  assert.deepEqual(crossed, [])
  assert.deepEqual([got.linux.length, got.c6.length], [1, 1])
})

/** What BleAir uses of an EmulatorGattCentral, with the devices given. */
function central(...ids) {
  const listeners = { device: [], remove: [] }
  return {
    scanning: null,
    connected: [],
    devices: () => ids.map((id) => ({ id })),
    onDevice(listener) {
      listeners.device.push(listener)
      return () => listeners.device.splice(listeners.device.indexOf(listener), 1)
    },
    onRemove(listener) {
      listeners.remove.push(listener)
      return () => listeners.remove.splice(listeners.remove.indexOf(listener), 1)
    },
    scan(on) {
      this.scanning = on
    },
    async connect(id) {
      this.connected.push(id)
      return `link to ${id}`
    },
    error: (kind, message) => Object.assign(new Error(message), { kind }),
    listeners,
  }
}

test('the controller sees the devices of every chip, and scans on all', () => {
  const [a, b] = [central('aa'), central('bb')]
  const air = new BleAir([a, b])
  assert.deepEqual(air.devices(), [{ id: 'aa' }, { id: 'bb' }])
  air.scan(true)
  assert.deepEqual([a.scanning, b.scanning], [true, true])
})

test('a listener hears every chip until it is stopped', () => {
  const [a, b] = [central(), central()]
  const air = new BleAir([a, b])
  const heard = []
  const stop = air.onDevice((device) => heard.push(device))
  const stopRemove = air.onRemove((id) => heard.push(`gone ${id}`))
  a.listeners.device[0]('aa')
  b.listeners.device[0]('bb')
  b.listeners.remove[0]('bb')
  assert.deepEqual(heard, ['aa', 'bb', 'gone bb'])
  stop()
  stopRemove()
  assert.deepEqual([a, b].flatMap((c) => [c.listeners.device.length, c.listeners.remove.length]), [0, 0, 0, 0])
})

test('a connection goes to the chip that advertises the device', async () => {
  const [a, b] = [central('aa'), central('bb')]
  const air = new BleAir([a, b])
  assert.equal(await air.connect('bb'), 'link to bb')
  assert.deepEqual([a.connected, b.connected], [[], ['bb']])
  await assert.rejects(air.connect('cc'), { kind: 'failed', message: /nothing advertises as cc/ })
})
