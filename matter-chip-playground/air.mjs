// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
// SPDX-License-Identifier: Apache-2.0

// What is between the Linux guest and the chips: the air. Bluetooth is one
// controller in the guest that hears every chip; WiFi is an access point, here
// a switch between the guest's NIC and each chip's station.

/**
 * The chips' Bluetooth LE centrals as the one `GattCentral` unkernel's
 * controller takes: each device is reached through the central that heard it.
 */
export class BleAir {
  label = 'ESP-EMU'
  #centrals

  /** @param {object[]} centrals  an EmulatorGattCentral (ble-central.mjs) for each chip */
  constructor(centrals) {
    this.#centrals = centrals
  }

  devices() {
    return this.#centrals.flatMap((central) => central.devices())
  }

  onDevice(listener) {
    const stops = this.#centrals.map((central) => central.onDevice(listener))
    return () => stops.forEach((stop) => stop())
  }

  onRemove(listener) {
    const stops = this.#centrals.map((central) => central.onRemove(listener))
    return () => stops.forEach((stop) => stop())
  }

  scan(on) {
    for (const central of this.#centrals) central.scan(on)
  }

  connect(id) {
    const central = this.#centrals.find((c) => c.devices().some((device) => device.id === id))
    return central ? central.connect(id) : Promise.reject(this.#centrals[0].error('failed', `nothing advertises as ${id}`))
  }
}

const key = (frame, at) => frame.subarray(at, at + 6).join('.')

/**
 * An Ethernet switch: a frame goes to the port its destination was last heard
 * on, and to every other port when it is for a group or for an address not
 * heard yet.
 */
export class Switch {
  /** Port name -> where its frames are delivered. */
  #ports = new Map()
  /** MAC -> the port it was heard on. */
  #heard = new Map()
  #onFrame

  /** @param {(from: string, to: string[], frame: Uint8Array) => void} [onFrame]  each frame that crossed, once */
  constructor(onFrame = () => {}) {
    this.#onFrame = onFrame
  }

  /** @param {(frame: Uint8Array) => void} deliver  gets a frame the port may keep */
  plug(port, deliver) {
    this.#ports.set(port, deliver)
  }

  /** A frame that arrived on `port`. */
  from(port, frame) {
    if (frame.length < 14) return
    this.#heard.set(key(frame, 6), port)
    const known = frame[0] & 1 ? undefined : this.#heard.get(key(frame, 0))
    const to = known ? [known] : [...this.#ports.keys()]
    const others = to.filter((name) => name !== port && this.#ports.has(name))
    if (!others.length) return
    this.#onFrame(port, others, frame)
    for (const name of others) this.#ports.get(name)(others.length > 1 ? frame.slice() : frame)
  }
}
