// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
// SPDX-License-Identifier: Apache-2.0

// The GATT client of ble-central.mjs against a small ATT server, with no
// emulator and no guest: node --test common/ble-central.test.mjs

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EmulatorGattCentral, parseAdvertising, uuidString } from './ble-central.mjs'

class GattError extends Error {
  constructor(kind, message) {
    super(message ?? kind)
    this.kind = kind
  }
}

const le16 = (n) => [n & 0xff, n >> 8]
const rd16 = (b, o) => b[o] | (b[o + 1] << 8)
const ADDR = [0x24, 0x0a, 0xc4, 0x00, 0x00, 0x03]
const CONN = 1
const SERVICE_128 = Uint8Array.from({ length: 16 }, (_, i) => i + 1)

/**
 * An attribute table and the ATT requests a GATT client makes of it. The
 * table: handle -> { type: 16-bit UUID, value, end? (services), fail? (ATT error code) }.
 */
class FakeChip {
  mtu = 23
  attributes = new Map()
  sent = []
  written = new Map()
  /** Packed events for `central.events()`. */
  out = []

  event(type, body) {
    const len = 1 + body.length
    this.out.push(Uint8Array.of(len & 0xff, len >> 8, 0, 0, type, ...body))
  }

  advertise(name, connectable = 1) {
    const adv = [2, 0x01, 0x06, 17, 0x07, ...SERVICE_128]
    const rsp = [name.length + 1, 0x09, ...new TextEncoder().encode(name)]
    this.event(1, [...ADDR, 0, connectable, -30 & 0xff, adv.length, ...adv, rsp.length, ...rsp])
  }

  link = {
    scan: () => {},
    connect: () => this.event(2, [...le16(CONN), ...ADDR, 0]),
    disconnect: () => {},
    attSend: (conn, pdu) => {
      this.sent.push(pdu[0])
      const rsp = this.answer(pdu)
      if (rsp) this.event(4, [...le16(conn), ...rsp])
    },
  }

  answer(pdu) {
    const op = pdu[0]
    const error = (handle, code) => [0x01, op, ...le16(handle), code]
    const range = () => [...this.attributes].filter(([h]) => h >= rd16(pdu, 1) && h <= rd16(pdu, 3))
    switch (op) {
      case 0x02:
        this.mtu = Math.min(this.mtu, rd16(pdu, 1))
        return [0x03, ...le16(this.mtu)]
      case 0x10: case 0x08: {
        // One record a response, so the client has to ask again.
        const found = range().find(([, a]) => a.type === rd16(pdu, 5))
        if (!found) return error(rd16(pdu, 1), 0x0a)
        const [handle, a] = found
        const record = op === 0x10 ? [...le16(handle), ...le16(a.end), ...a.value] : [...le16(handle), ...a.value]
        return [op + 1, record.length, ...record]
      }
      case 0x04: {
        const found = range()[0]
        return found ? [0x05, 1, ...le16(found[0]), ...le16(found[1].type)] : error(rd16(pdu, 1), 0x0a)
      }
      case 0x0a: case 0x0c: {
        const a = this.attributes.get(rd16(pdu, 1))
        if (a?.fail) return error(rd16(pdu, 1), a.fail)
        const offset = op === 0x0c ? rd16(pdu, 3) : 0
        if (offset > a.value.length) return error(rd16(pdu, 1), 0x07)
        return [op + 1, ...a.value.slice(offset, offset + this.mtu - 1)]
      }
      case 0x12:
        this.written.set(rd16(pdu, 1), [...pdu.slice(3)])
        return [0x13]
      case 0x16:
        this.prepared = [...(this.prepared ?? []), ...pdu.slice(5)]
        this.preparedHandle = rd16(pdu, 1)
        return [0x17, ...pdu.slice(1)]
      case 0x18:
        this.written.set(this.preparedHandle, this.prepared)
        this.prepared = undefined
        return [0x19]
      case 0x52:
        this.written.set(rd16(pdu, 1), [...pdu.slice(3)])
        return null
      case 0x1e:
        return null
    }
    return error(0, 0x06)
  }
}

/** A chip with one service: a readable, writable, notifying characteristic and its two descriptors. */
function provisioningChip() {
  const chip = new FakeChip()
  chip.attributes = new Map([
    [1, { type: 0x2800, end: 5, value: [...SERVICE_128] }],
    [2, { type: 0x2803, value: [0x1a, ...le16(3), 0x51, 0xff] }],
    [3, { type: 0xff51, value: Array.from({ length: 50 }, (_, i) => i) }],
    [4, { type: 0x2901, value: [...new TextEncoder().encode('prov-session')] }],
    [5, { type: 0x2902, value: [0, 0] }],
    [6, { type: 0x2800, end: 8, value: le16(0x180f) }],
    [7, { type: 0x2803, value: [0x02, ...le16(8), 0x19, 0x2a] }],
    [8, { type: 0x2a19, value: [77], fail: 0x05 }],
  ])
  return chip
}

/** The central with the chip's events pumped into it as they are produced. */
function connect(chip) {
  const central = new EmulatorGattCentral({ link: chip.link, GattError })
  const pumping = setInterval(() => pump(chip, central), 1)
  return { central, stop: () => clearInterval(pumping) }
}

/** Hand the central what the chip has produced so far. */
function pump(chip, central) {
  for (const packed of chip.out.splice(0)) central.events(packed)
}

/** The device the central reports once the chip advertises. */
function advertised(chip, central) {
  const seen = new Promise((ok) => central.onDevice(ok))
  chip.advertise('PROV_000003')
  return seen
}

test('advertising data becomes a device', () => {
  const info = parseAdvertising([Uint8Array.of(2, 0x01, 0x06, 3, 0x03, 0x0f, 0x18, 3, 0xff, 0xe5, 0x02), Uint8Array.of(5, 0x09, 0x50, 0x52, 0x4f, 0x56)])
  assert.equal(info.name, 'PROV')
  assert.deepEqual(info.uuids, ['0000180f-0000-1000-8000-00805f9b34fb'])
  assert.deepEqual([...info.manufacturerData.keys()], [0x02e5])
  // A structure that runs past the end is where parsing stops.
  assert.equal(parseAdvertising([Uint8Array.of(9, 0x09, 0x41)]).name, undefined)
  assert.equal(uuidString(SERVICE_128), '100f0e0d-0c0b-0a09-0807-060504030201')
})

test('a scan reports the advertiser, a connection discovers its database', async (t) => {
  const chip = provisioningChip()
  const { central, stop } = connect(chip)
  t.after(stop)

  central.scan(true)
  const device = await advertised(chip, central)
  assert.equal(device.id, '24:0a:c4:00:00:03')
  assert.equal(device.name, 'PROV_000003')
  assert.deepEqual(device.uuids, [uuidString(SERVICE_128)])
  assert.equal(device.rssi, -30)

  const conn = await central.connect(device.id)
  const services = await conn.discover()
  assert.deepEqual(services, [
    {
      uuid: uuidString(SERVICE_128), primary: true,
      characteristics: [{
        uuid: '0000ff51-0000-1000-8000-00805f9b34fb', properties: 0x1a,
        descriptors: [{ uuid: '00002901-0000-1000-8000-00805f9b34fb' }, { uuid: '00002902-0000-1000-8000-00805f9b34fb' }],
      }],
    },
    { uuid: '0000180f-0000-1000-8000-00805f9b34fb', primary: true, characteristics: [{ uuid: '00002a19-0000-1000-8000-00805f9b34fb', properties: 0x02, descriptors: [] }] },
  ])
  assert.equal(chip.sent[0], 0x02, 'the MTU is exchanged before anything else')

  // 50 bytes at an MTU of 23: one read and two blobs, the last one short.
  assert.deepEqual([...await conn.read({ service: 0, char: 0 })], Array.from({ length: 50 }, (_, i) => i))
  assert.equal(new TextDecoder().decode(await conn.read({ service: 0, char: 0, desc: 0 })), 'prov-session')

  await conn.write({ service: 0, char: 0 }, Uint8Array.of(1, 2, 3), true)
  assert.deepEqual(chip.written.get(3), [1, 2, 3])
  // Longer than the MTU carries: prepared in parts, then executed.
  const long = Uint8Array.from({ length: 60 }, (_, i) => 255 - i)
  await conn.write({ service: 0, char: 0 }, long, true)
  assert.deepEqual(chip.written.get(3), [...long])
  assert.ok(chip.sent.includes(0x16) && chip.sent.includes(0x18))
  await conn.write({ service: 0, char: 0 }, Uint8Array.of(9), false)
  assert.deepEqual(chip.written.get(3), [9])
  await assert.rejects(conn.write({ service: 0, char: 0 }, long, false), { kind: 'invalid-length' })

  await conn.subscribe({ service: 0, char: 0 }, true)
  assert.deepEqual(chip.written.get(5), [1, 0], 'notifications, since the characteristic can notify')
  const notified = new Promise((ok) => conn.onNotify((path, value) => ok({ path, value: [...value] })))
  chip.event(4, [...le16(CONN), 0x1b, ...le16(3), 0xaa, 0xbb])
  assert.deepEqual(await notified, { path: { service: 0, char: 0 }, value: [0xaa, 0xbb] })
  chip.event(4, [...le16(CONN), 0x1d, ...le16(3), 0xcc])
  await new Promise((ok) => setTimeout(ok, 10))
  assert.ok(chip.sent.includes(0x1e), 'an indication is confirmed')

  await assert.rejects(conn.read({ service: 1, char: 0 }), { kind: 'insufficient-authentication' })
  await assert.rejects(conn.subscribe({ service: 1, char: 0 }, true), { kind: 'not-supported' })
  await assert.rejects(central.connect(device.id), { kind: 'failed' }, 'one connection at a time')

  const dropped = new Promise((ok) => conn.onDisconnect(ok))
  const forgotten = new Promise((ok) => central.onRemove(ok))
  chip.event(3, [...le16(CONN), 0x08])
  await dropped
  assert.equal(await forgotten, device.id, 'after a chip reset the device is gone until it advertises again')
  await assert.rejects(conn.read({ service: 0, char: 0 }), { kind: 'disconnected' })
})

test('a connection that the chip refuses rejects and forgets the device', async (t) => {
  const chip = provisioningChip()
  chip.link.connect = () => chip.event(2, [0xff, 0xff, ...ADDR, 0x3e])
  const { central, stop } = connect(chip)
  t.after(stop)
  const device = await advertised(chip, central)
  await assert.rejects(central.connect(device.id), { kind: 'failed' })
  assert.deepEqual(central.devices(), [])
})

test('what is not connectable is not a device, and a truncated event is dropped', () => {
  const chip = provisioningChip()
  const central = new EmulatorGattCentral({ link: chip.link, GattError })
  chip.advertise('BEACON', 0)
  pump(chip, central)
  assert.deepEqual(central.devices(), [])
  central.events(Uint8Array.of(200, 0, 0, 0, 1, 2, 3))
  central.events(Uint8Array.of(4, 0, 0, 0, 1, 2, 3, 4))
  assert.deepEqual(central.devices(), [])
})

test('a chip loaded again ends a connect that was waiting for it', async () => {
  const chip = provisioningChip()
  chip.link.connect = () => {}
  const central = new EmulatorGattCentral({ link: chip.link, GattError })
  chip.advertise('PROV_000003')
  pump(chip, central)
  const connecting = central.connect('24:0a:c4:00:00:03')
  central.reset()
  await assert.rejects(connecting, { kind: 'disconnected' })
  // Nothing is left that would refuse the next one.
  chip.link.connect = () => chip.event(2, [...le16(CONN), ...ADDR, 0])
  const again = central.connect('24:0a:c4:00:00:03')
  pump(chip, central)
  await again
})

test('a link nobody waits for is given back to the emulator', () => {
  const chip = provisioningChip()
  const dropped = []
  chip.link.disconnect = (conn) => dropped.push(conn)
  const central = new EmulatorGattCentral({ link: chip.link, GattError })
  chip.event(2, [...le16(CONN), ...ADDR, 0])
  pump(chip, central)
  assert.deepEqual(dropped, [CONN])
})

test('a long write that fails has the firmware drop the parts it queued', async (t) => {
  const chip = provisioningChip()
  const answer = chip.answer.bind(chip)
  const executed = []
  chip.answer = (pdu) => {
    // The second part is refused.
    if (pdu[0] === 0x16 && rd16(pdu, 3) > 0) return [0x01, 0x16, ...le16(3), 0x0d]
    if (pdu[0] === 0x18) executed.push(pdu[1])
    return answer(pdu)
  }
  const { central, stop } = connect(chip)
  t.after(stop)
  const conn = await central.connect((await advertised(chip, central)).id)
  await conn.discover()
  await assert.rejects(conn.write({ service: 0, char: 0 }, new Uint8Array(60), true), { kind: 'invalid-length' })
  assert.deepEqual(executed, [0], 'execute write with the cancel flag')
})
