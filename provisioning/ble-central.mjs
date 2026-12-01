// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
// SPDX-License-Identifier: Apache-2.0

// The emulated chip's Bluetooth LE, as the `GattCentral` unkernel's
// VirtualLeController puts behind the guest's hci0. The emulator ends the link
// layer and L2CAP and hands over ATT PDUs (its BLE central API); this is the
// GATT client on top of them: discovery, reads, writes, notifications.
//
// Not done here: secondary and included services, signed writes, pairing (the
// emulator's central answers Pairing Not Supported), more than one link.

const EV_ADV_REPORT = 1
const EV_CONNECTED = 2
const EV_DISCONNECTED = 3
const EV_ATT_RX = 4

const OP_ERROR = 0x01
const OP_MTU_REQ = 0x02
const OP_MTU_RSP = 0x03
const OP_FIND_INFO_REQ = 0x04
const OP_READ_BY_TYPE_REQ = 0x08
const OP_READ_REQ = 0x0a
const OP_READ_BLOB_REQ = 0x0c
const OP_READ_BY_GROUP_REQ = 0x10
const OP_WRITE_REQ = 0x12
const OP_PREPARE_WRITE_REQ = 0x16
const OP_EXECUTE_WRITE_REQ = 0x18
const OP_NOTIFY = 0x1b
const OP_INDICATE = 0x1d
const OP_CONFIRM = 0x1e
const OP_WRITE_CMD = 0x52

const ERR_INVALID_OFFSET = 0x07
const ERR_NOT_FOUND = 0x0a
const ERR_NOT_LONG = 0x0b
const ERR_NOT_SUPPORTED = 0x06

const UUID_PRIMARY = 0x2800
const UUID_CHARACTERISTIC = 0x2803
const UUID_CCCD = '00002902-0000-1000-8000-00805f9b34fb'
const PROP_NOTIFY = 0x10
const PROP_INDICATE = 0x20

const MTU_DEFAULT = 23
// What this client offers; the firmware's host picks the smaller of the two.
const MTU_OFFERED = 517
const CONNECT_TIMEOUT_MS = 10_000
// The ATT transaction timeout of the Core Specification (Vol 3, Part F, 3.3.3).
const ATT_TIMEOUT_MS = 30_000
// Connection Timeout: what the emulator's central reports for a link whose
// controller was reset under it, by the chip's reset or the firmware's HCI Reset.
const REASON_CONTROLLER_RESET = 0x08

/** ATT error code -> the kind unkernel's controller turns back into one. */
const ERROR_KINDS = new Map([
  [0x02, 'read-not-permitted'],
  [0x03, 'write-not-permitted'],
  [0x05, 'insufficient-authentication'],
  [0x06, 'not-supported'],
  [0x07, 'invalid-offset'],
  [0x08, 'insufficient-authorization'],
  [0x0d, 'invalid-length'],
  [0x0f, 'insufficient-encryption'],
])

const ATT_NAMES = new Map([
  [OP_ERROR, 'error response'],
  [OP_MTU_REQ, 'exchange MTU request'], [OP_MTU_RSP, 'exchange MTU response'],
  [OP_FIND_INFO_REQ, 'find information request'], [OP_FIND_INFO_REQ + 1, 'find information response'],
  [OP_READ_BY_TYPE_REQ, 'read by type request'], [OP_READ_BY_TYPE_REQ + 1, 'read by type response'],
  [OP_READ_REQ, 'read request'], [OP_READ_REQ + 1, 'read response'],
  [OP_READ_BLOB_REQ, 'read blob request'], [OP_READ_BLOB_REQ + 1, 'read blob response'],
  [OP_READ_BY_GROUP_REQ, 'read by group type request'], [OP_READ_BY_GROUP_REQ + 1, 'read by group type response'],
  [OP_WRITE_REQ, 'write request'], [OP_WRITE_REQ + 1, 'write response'],
  [OP_PREPARE_WRITE_REQ, 'prepare write request'], [OP_PREPARE_WRITE_REQ + 1, 'prepare write response'],
  [OP_EXECUTE_WRITE_REQ, 'execute write request'], [OP_EXECUTE_WRITE_REQ + 1, 'execute write response'],
  [OP_NOTIFY, 'notification'], [OP_INDICATE, 'indication'], [OP_CONFIRM, 'confirmation'],
  [OP_WRITE_CMD, 'write command'],
])
const hex2 = (b) => b.toString(16).padStart(2, '0')
const attName = (op) => `ATT ${ATT_NAMES.get(op) ?? `opcode 0x${hex2(op)}`}`

const le16 = (n) => [n & 0xff, (n >> 8) & 0xff]
const rd16 = (b, o) => b[o] | (b[o + 1] << 8)
const clampMtu = (mtu) => Math.max(MTU_DEFAULT, Math.min(MTU_OFFERED, mtu))

/** A 2-, 4- or 16-byte UUID as it is in a PDU (little-endian) -> canonical string. */
export function uuidString(bytes) {
  const h = Array.from(bytes, hex2).reverse().join('')
  if (bytes.length === 16) return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
  return `${h.padStart(8, '0')}-0000-1000-8000-00805f9b34fb`
}

/** `aa:bb:cc:dd:ee:ff` for the 6 address bytes of an event, most significant first. */
const formatAddress = (addr) => Array.from(addr, hex2).join(':')

/**
 * Advertising and scan response data -> the fields of unkernel's GattDeviceInfo.
 * @param {Uint8Array[]} payloads  AD structures: `[len][type][data]...`
 */
export function parseAdvertising(payloads) {
  const info = { uuids: [], manufacturerData: new Map(), serviceData: new Map() }
  const text = new TextDecoder()
  for (const p of payloads) {
    for (let o = 0; o + 1 < p.length; ) {
      const len = p[o]
      if (len === 0 || o + 1 + len > p.length) break
      const type = p[o + 1]
      const data = p.subarray(o + 2, o + 1 + len)
      const each = (size, fn) => {
        for (let i = 0; i + size <= data.length; i += size) fn(data.subarray(i, i + size))
      }
      switch (type) {
        case 0x02: case 0x03: each(2, (u) => info.uuids.push(uuidString(u))); break
        case 0x04: case 0x05: each(4, (u) => info.uuids.push(uuidString(u))); break
        case 0x06: case 0x07: each(16, (u) => info.uuids.push(uuidString(u))); break
        // A complete name wins over a shortened one.
        case 0x08: info.name ??= text.decode(data); break
        case 0x09: info.name = text.decode(data); break
        case 0x0a: if (data.length === 1) info.txPower = (data[0] << 24) >> 24; break
        case 0x16: if (data.length >= 2) info.serviceData.set(uuidString(data.subarray(0, 2)), data.slice(2)); break
        case 0x21: if (data.length >= 16) info.serviceData.set(uuidString(data.subarray(0, 16)), data.slice(16)); break
        case 0xff: if (data.length >= 2) info.manufacturerData.set(rd16(data, 0), data.slice(2)); break
      }
      o += 1 + len
    }
  }
  info.uuids = [...new Set(info.uuids)]
  return info
}

class AttError extends Error {
  constructor(code, op) {
    super(`ATT error 0x${hex2(code)} to request 0x${hex2(op)}`)
    this.code = code
  }
}

/** One link to the firmware: unkernel's GattConnection over ATT PDUs. */
class Connection {
  #central
  #conn
  #mtu = MTU_DEFAULT
  #mtuAsked = false
  #queue = Promise.resolve()
  /** The request waiting for its response: `{ op, resolve, reject, timer }`. */
  #pending = null
  /** `[service][char]` -> `{ value, props, cccd, descriptors: handle[] }`. */
  #handles = []
  /** Value handle -> `{ service, char }`. */
  #paths = new Map()
  #notify = new Set()
  #disconnect = new Set()
  closed = false

  /** @param {string} id  the device's, as the central names it */
  constructor(central, conn, id) {
    this.#central = central
    this.#conn = conn
    this.id = id
  }

  get handle() {
    return this.#conn
  }

  // ---- GattConnection ----------------------------------------------------

  async discover() {
    await this.#exchangeMtu()
    const services = []
    this.#handles = []
    this.#paths.clear()
    for (const svc of await this.#services()) {
      const si = services.length
      const chars = await this.#characteristics(svc.start, svc.end)
      const info = { uuid: svc.uuid, primary: true, characteristics: [] }
      const handles = []
      for (const [ci, c] of chars.entries()) {
        const last = ci + 1 < chars.length ? chars[ci + 1].decl - 1 : svc.end
        const descs = c.value < last ? await this.#descriptors(c.value + 1, last) : []
        info.characteristics.push({ uuid: c.uuid, properties: c.props, descriptors: descs.map((d) => ({ uuid: d.uuid })) })
        handles.push({ value: c.value, props: c.props, cccd: descs.find((d) => d.uuid === UUID_CCCD)?.handle, descriptors: descs.map((d) => d.handle) })
        this.#paths.set(c.value, { service: si, char: ci })
      }
      services.push(info)
      this.#handles.push(handles)
    }
    return services
  }

  async read(path) {
    return this.#gatt(this.#readHandle(this.#handleOf(path)))
  }

  async write(path, value, withResponse) {
    await this.#gatt(this.#writeHandle(this.#handleOf(path), value, withResponse))
  }

  async subscribe(path, on) {
    const char = this.#handles[path.service]?.[path.char]
    if (!char?.cccd) throw this.#central.error('not-supported', 'the characteristic has no client configuration descriptor')
    // Indications only where the characteristic cannot notify.
    const bits = !on ? 0 : !(char.props & PROP_NOTIFY) && char.props & PROP_INDICATE ? 2 : 1
    await this.#gatt(this.#writeHandle(char.cccd, Uint8Array.of(bits, 0), true))
  }

  onNotify(listener) {
    this.#notify.add(listener)
    return () => this.#notify.delete(listener)
  }

  onDisconnect(listener) {
    this.#disconnect.add(listener)
    return () => this.#disconnect.delete(listener)
  }

  disconnect() {
    if (this.closed) return
    this.#close()
    this.#central.link.disconnect(this.#conn)
    this.#central.released(this)
  }

  // ---- from the central ----------------------------------------------------

  /** One ATT PDU from the firmware. */
  receive(pdu) {
    const op = pdu[0]
    if (op === OP_NOTIFY || op === OP_INDICATE) {
      if (op === OP_INDICATE) this.#send([OP_CONFIRM])
      const path = pdu.length >= 3 ? this.#paths.get(rd16(pdu, 1)) : undefined
      if (path) for (const l of this.#notify) l(path, pdu.slice(3))
      return
    }
    if (op === OP_MTU_REQ) {
      this.#send([OP_MTU_RSP, ...le16(MTU_OFFERED)])
      if (pdu.length >= 3) this.#mtu = clampMtu(rd16(pdu, 1))
      return
    }
    const p = this.#pending
    if (p && (op === p.op + 1 || (op === OP_ERROR && pdu[1] === p.op))) {
      this.#pending = null
      clearTimeout(p.timer)
      if (op === OP_ERROR) p.reject(new AttError(pdu[4] ?? 0, p.op))
      else p.resolve(pdu)
      return
    }
    // A request this client does not serve; commands (bit 6) get no answer.
    if (op % 2 === 0 && !(op & 0x40) && op !== OP_CONFIRM) this.#send([OP_ERROR, op, 0, 0, ERR_NOT_SUPPORTED])
  }

  /** The firmware, or its reset, ended the link. */
  remoteDisconnect() {
    if (this.closed) return
    this.#close()
    for (const l of this.#disconnect) l()
  }

  // ---- ATT -----------------------------------------------------------------

  #close() {
    this.closed = true
    const p = this.#pending
    this.#pending = null
    if (p) {
      clearTimeout(p.timer)
      p.reject(this.#central.error('disconnected', 'the link is gone'))
    }
  }

  #send(pdu) {
    if (this.closed) return
    this.#central.trace('toChip', attName(pdu[0]))
    this.#central.link.attSend(this.#conn, Uint8Array.from(pdu))
  }

  /** Send a request and resolve with its response PDU; ATT allows one at a time. */
  #request(pdu) {
    const run = this.#queue.then(() => new Promise((resolve, reject) => {
      if (this.closed) return reject(this.#central.error('disconnected', 'the link is gone'))
      const timer = setTimeout(() => {
        this.#pending = null
        reject(this.#central.error('failed', `no response to ATT request 0x${hex2(pdu[0])}`))
        // A late response would be taken for the next request's: the link is over.
        this.disconnect()
        for (const l of this.#disconnect) l()
      }, ATT_TIMEOUT_MS)
      this.#pending = { op: pdu[0], resolve, reject, timer }
      this.#send(pdu)
    }))
    this.#queue = run.catch(() => {})
    return run
  }

  async #exchangeMtu() {
    if (this.#mtuAsked) return
    this.#mtuAsked = true
    try {
      const rsp = await this.#request([OP_MTU_REQ, ...le16(MTU_OFFERED)])
      if (rsp.length >= 3) this.#mtu = clampMtu(rd16(rsp, 1))
    } catch (e) {
      if (!(e instanceof AttError)) throw e
    }
  }

  /** Repeat a ranged request until the range is covered or nothing more is found. */
  async #walk(start, end, request, entries) {
    const found = []
    while (start <= end) {
      let rsp
      try {
        rsp = await this.#request(request(start))
      } catch (e) {
        if (e instanceof AttError && e.code === ERR_NOT_FOUND) break
        throw this.#gattError(e)
      }
      const page = entries(rsp)
      if (!page.length) break
      found.push(...page)
      const last = page[page.length - 1].next
      if (last >= 0xffff || last < start) break
      start = last + 1
    }
    return found
  }

  /** The records of `size` bytes each that follow a response's two-byte head; none for a size of 0. */
  static #records(rsp, size, fn) {
    const out = []
    if (size) for (let o = 2; o + size <= rsp.length; o += size) out.push(fn(rsp.subarray(o, o + size)))
    return out
  }

  #services() {
    return this.#walk(1, 0xffff, (from) => [OP_READ_BY_GROUP_REQ, ...le16(from), 0xff, 0xff, ...le16(UUID_PRIMARY)],
      (rsp) => Connection.#records(rsp, rsp[1] >= 4 ? rsp[1] : 0,
        (r) => ({ start: rd16(r, 0), end: rd16(r, 2), uuid: uuidString(r.subarray(4)), next: rd16(r, 2) })))
  }

  #characteristics(start, end) {
    return this.#walk(start, end, (from) => [OP_READ_BY_TYPE_REQ, ...le16(from), ...le16(end), ...le16(UUID_CHARACTERISTIC)],
      (rsp) => Connection.#records(rsp, rsp[1] >= 7 ? rsp[1] : 0,
        (r) => ({ decl: rd16(r, 0), props: r[2], value: rd16(r, 3), uuid: uuidString(r.subarray(5)), next: rd16(r, 0) })))
  }

  #descriptors(start, end) {
    // Format 1: 16-bit UUIDs, format 2: 128-bit ones.
    return this.#walk(start, end, (from) => [OP_FIND_INFO_REQ, ...le16(from), ...le16(end)],
      (rsp) => Connection.#records(rsp, rsp[1] === 1 ? 4 : rsp[1] === 2 ? 18 : 0,
        (r) => ({ handle: rd16(r, 0), uuid: uuidString(r.subarray(2)), next: rd16(r, 0) })))
  }

  async #readHandle(handle) {
    let value = (await this.#request([OP_READ_REQ, ...le16(handle)])).subarray(1)
    // A response that fills the MTU may be the first part of a longer value.
    for (let part = value; part.length === this.#mtu - 1; ) {
      part = await this.#readBlob(handle, value.length)
      value = Uint8Array.of(...value, ...part)
    }
    return value
  }

  async #readBlob(handle, offset) {
    try {
      return (await this.#request([OP_READ_BLOB_REQ, ...le16(handle), ...le16(offset)])).subarray(1)
    } catch (e) {
      // The value ended exactly at an MTU boundary.
      if (e instanceof AttError && (e.code === ERR_INVALID_OFFSET || e.code === ERR_NOT_LONG)) return new Uint8Array(0)
      throw e
    }
  }

  async #writeHandle(handle, value, withResponse) {
    if (!withResponse) {
      if (value.length > this.#mtu - 3) throw this.#central.error('invalid-length')
      this.#send([OP_WRITE_CMD, ...le16(handle), ...value])
      return
    }
    if (value.length <= this.#mtu - 3) {
      await this.#request([OP_WRITE_REQ, ...le16(handle), ...value])
      return
    }
    const part = this.#mtu - 5
    try {
      for (let o = 0; o < value.length; o += part) {
        await this.#request([OP_PREPARE_WRITE_REQ, ...le16(handle), ...le16(o), ...value.subarray(o, o + part)])
      }
    } catch (e) {
      // Have the firmware drop the parts it queued, or the next long write commits them.
      if (e instanceof AttError) await this.#request([OP_EXECUTE_WRITE_REQ, 0]).catch(() => {})
      throw e
    }
    await this.#request([OP_EXECUTE_WRITE_REQ, 1])
  }

  #handleOf(path) {
    const char = this.#handles[path.service]?.[path.char]
    const handle = path.desc === undefined ? char?.value : char?.descriptors[path.desc]
    if (!handle) throw this.#central.error('failed', 'no such attribute')
    return handle
  }

  #gattError(e) {
    return e instanceof AttError ? this.#central.error(ERROR_KINDS.get(e.code) ?? 'failed', e.message) : e
  }

  /** A procedure's ATT error as the GattError unkernel's controller turns back into one. */
  #gatt(procedure) {
    return procedure.catch((e) => {
      throw this.#gattError(e)
    })
  }
}

/**
 * The emulator's BLE central as unkernel's `GattCentral`.
 *
 * `link` reaches the emulator's BLE central API; what `ble_event_drain()`
 * returns goes into `events()`.
 */
export class EmulatorGattCentral {
  label = 'ESP-EMU'
  /** Address string -> GattDeviceInfo. */
  #devices = new Map()
  #onDevice = new Set()
  #onRemove = new Set()
  /** The link that is up: one at a time, as the emulator's central has it. */
  #connection = null
  /** The connect() waiting for its CONNECTED event. */
  #connecting = null
  #scanning = false

  /**
   * @param {object} o
   * @param {{ scan(on: boolean): void, connect(addr: Uint8Array): void, disconnect(conn: number): void,
   *           attSend(conn: number, pdu: Uint8Array): void }} o.link
   * @param {new (kind: string, message?: string) => Error} o.GattError  unkernel's, which its controller tests for
   * @param {(dir: 'toChip' | 'toLinux', what: string) => void} [o.trace]  one line for each thing that crosses
   */
  constructor({ link, GattError, trace = () => {} }) {
    this.link = link
    this.GattError = GattError
    this.trace = trace
  }

  /** The chip was loaded again: its controller knows neither the link nor the scan. */
  reset() {
    const current = this.#connection
    this.#connection = null
    current?.remoteDisconnect()
    this.#takeConnecting()?.reject(this.error('disconnected', 'the chip started again'))
    for (const id of [...this.#devices.keys()]) this.#forget(id)
    if (this.#scanning) this.link.scan(true)
  }

  /** The emulator refused the connect() in flight: no CONNECTED event will come. */
  connectRefused(message) {
    this.#takeConnecting()?.reject(this.error('failed', message))
  }

  #takeConnecting() {
    const pending = this.#connecting
    this.#connecting = null
    clearTimeout(pending?.timer)
    return pending
  }

  error(kind, message) {
    return new this.GattError(kind, message)
  }

  /** A connection the guest ended. */
  released(connection) {
    if (this.#connection === connection) this.#connection = null
  }

  devices() {
    return [...this.#devices.values()]
  }

  onDevice(listener) {
    this.#onDevice.add(listener)
    return () => this.#onDevice.delete(listener)
  }

  onRemove(listener) {
    this.#onRemove.add(listener)
    return () => this.#onRemove.delete(listener)
  }

  scan(on) {
    // The emulator reports who advertises when its scanner starts and has no
    // event for advertising that stopped: start over each time.
    this.#scanning = on
    this.link.scan(false)
    if (!on) return
    for (const id of [...this.#devices.keys()]) if (id !== this.#connection?.id) this.#forget(id)
    this.link.scan(true)
  }

  connect(id) {
    if (this.#connection || this.#connecting) return Promise.reject(this.error('failed', 'one connection at a time'))
    const addr = Uint8Array.from(id.split(':'), (b) => parseInt(b, 16))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.connectRefused('the chip did not answer'), CONNECT_TIMEOUT_MS)
      this.#connecting = { id, resolve, reject, timer }
      this.link.connect(addr)
    })
  }

  /** Events from `ble_event_drain()`: `[u32 len LE][u8 type][body]...`. */
  events(packed) {
    const view = new DataView(packed.buffer, packed.byteOffset, packed.byteLength)
    for (let o = 0; o + 5 <= packed.length; ) {
      const len = view.getUint32(o, true)
      if (len < 1 || o + 4 + len > packed.length) break
      this.#event(packed[o + 4], packed.subarray(o + 5, o + 4 + len))
      o += 4 + len
    }
  }

  #event(type, body) {
    switch (type) {
      case EV_ADV_REPORT: {
        if (body.length < 10) return
        const advLen = body[9]
        const adv = body.subarray(10, 10 + advLen)
        const rspLen = body[10 + advLen] ?? 0
        const rsp = body.subarray(11 + advLen, 11 + advLen + rspLen)
        // Only what a guest could connect to is a device here.
        if (!body[7]) return
        const id = formatAddress(body.subarray(0, 6))
        const info = { id, ...parseAdvertising([adv, rsp]), rssi: (body[8] << 24) >> 24, seen: true }
        this.trace('toLinux', `advertising ${info.name ?? ''} ${id}`.replace('  ', ' '))
        this.#devices.set(id, info)
        for (const l of this.#onDevice) l(info)
        break
      }
      case EV_CONNECTED: {
        if (body.length < 9) return
        const pending = this.#takeConnecting()
        if (!pending) {
          // Too late for the connect() that asked: the emulator must not keep the link.
          if (body[8] === 0) this.link.disconnect(rd16(body, 0))
          return
        }
        if (body[8] !== 0) {
          // It advertises no more: nothing to connect to until it does again.
          this.#forget(pending.id)
          pending.reject(this.error('failed', `connection failed, status 0x${hex2(body[8])}`))
          return
        }
        this.trace('toLinux', `connected to ${pending.id}`)
        this.#connection = new Connection(this, rd16(body, 0), pending.id)
        pending.resolve(this.#connection)
        break
      }
      case EV_DISCONNECTED: {
        const current = this.#connection
        if (body.length < 3 || current?.handle !== rd16(body, 0)) return
        this.#connection = null
        this.trace('toLinux', `disconnected, reason 0x${hex2(body[2])}`)
        current.remoteDisconnect()
        // After a reset the chip advertises again only when its firmware says so.
        if (body[2] === REASON_CONTROLLER_RESET) this.#forget(current.id)
        break
      }
      case EV_ATT_RX:
        if (body.length < 3 || this.#connection?.handle !== rd16(body, 0)) return
        this.trace('toLinux', attName(body[2]))
        this.#connection.receive(body.subarray(2))
        break
    }
  }

  #forget(id) {
    if (!this.#devices.delete(id)) return
    for (const l of this.#onRemove) l(id)
  }
}
