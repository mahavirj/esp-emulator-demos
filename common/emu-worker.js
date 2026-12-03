// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
// SPDX-License-Identifier: Apache-2.0

// An emulated chip, in a Web Worker: a page starts one for each chip. The page
// is the network behind the chip's WiFi AP: the firmware's Ethernet frames go
// out as 'tx' messages and the page's come in as 'rx', so DHCP and ARP are
// answered by whatever the page puts there. The page also drives the
// emulator's Bluetooth LE central: its calls come in as 'ble_*' messages and
// the central's events go out as 'ble'. Chip of page.mjs is the page's end.

import init, { WasmEmulator } from './pkg/esp_emu.js'

const BATCH = 50000
// With a peer on the link, do not sleep the whole drift: its frames wait meanwhile.
const MAX_SLEEP_MS = 5

let emulator = null
let running = false
/** The last 'load' message: 'reload' starts the chip again from the same image. */
let image = null

const nextSlice = new MessageChannel()
nextSlice.port1.onmessage = () => runLoop()

self.onerror = (msg) => postMessage({ type: 'error', message: String(msg) })
self.onunhandledrejection = (e) => postMessage({ type: 'error', message: String(e.reason) })

/** `[u32 len LE][frame]...` as transferable buffers. */
function splitFrames(packed) {
  const frames = []
  const view = new DataView(packed.buffer, packed.byteOffset, packed.byteLength)
  for (let off = 0; off + 4 <= packed.length; ) {
    const len = view.getUint32(off, true)
    frames.push(packed.slice(off + 4, off + 4 + len).buffer)
    off += 4 + len
  }
  return frames
}

function load(msg) {
  const { chip, firmware, elfs = [], ssid, password, mac } = msg
  image = msg
  emulator?.free()
  emulator = new WasmEmulator(chip)
  // Two chips with the emulator's default base MAC would have the same addresses.
  if (mac) emulator.set_base_mac(new Uint8Array(mac))
  emulator.set_wifi_config(ssid, password)
  emulator.wifi_set_host_link(true)
  if (!emulator.has_default_rom()) throw new Error(`no embedded ROM for ${chip}`)
  emulator.load_default_rom()
  emulator.set_boot_from_rom(true)
  emulator.load_firmware(new Uint8Array(firmware))
  // The BLE controller is intercepted at the symbols of the application that
  // runs, so the emulator needs the ELF of each image that turns Bluetooth on.
  for (const elf of elfs) emulator.load_app_elf(new Uint8Array(elf))
  postMessage({ type: 'loaded' })
  // A reload while the loop runs is picked up by its next slice.
  if (!running) {
    running = true
    runLoop()
  }
}

/** Post what the chip produced: console output, WiFi frames, BLE events. */
function drain(uart) {
  if (uart) postMessage({ type: 'uart', data: uart })
  const frames = splitFrames(emulator.wifi_tx_drain())
  if (frames.length) postMessage({ type: 'tx', frames }, frames)
  const ble = emulator.ble_event_drain()
  if (ble.length) postMessage({ type: 'ble', events: ble.buffer }, [ble.buffer])
}

/** Run the chip for one time slice; the delay before the next, or null when it has stopped. */
function slice() {
  const start = performance.now()
  while (true) {
    const uart = emulator.run_batch(BATCH)
    if (emulator.needs_restart()) {
      // A restart rebuilds the MAC: what the chip sent before it goes out first,
      // its last line ended, so the boot messages start on one of their own.
      drain(uart + '\r\n')
      emulator.restart()
      postMessage({ type: 'restarted' })
      return 0
    }
    drain(uart)
    if (emulator.faulted()) {
      postMessage({ type: 'fault', report: emulator.fault_report() })
      return null
    }
    const drift = emulator.throttle_delay_ms(performance.now())
    if (drift > 0) return Math.min(drift, MAX_SLEEP_MS)
    if (performance.now() - start > 12) return 0
  }
}

function runLoop() {
  if (!running || !emulator) return
  let sleep = null
  try {
    sleep = slice()
  } catch (e) {
    postMessage({ type: 'error', message: String(e?.message ?? e) })
  }
  // Stopped: the next load starts the loop again.
  if (sleep === null) running = false
  else if (sleep > 0) setTimeout(runLoop, sleep)
  else nextSlice.port2.postMessage(null)
}

self.onmessage = ({ data: msg }) => {
  try {
    switch (msg.type) {
      case 'load':
        load(msg)
        break
      case 'reload':
        if (image) load(image)
        break
      case 'rx':
        for (const frame of msg.frames) emulator?.wifi_rx_push(new Uint8Array(frame))
        break
      case 'uart_input':
        emulator?.uart_input(new TextEncoder().encode(msg.data))
        break
      case 'ble_scan':
        emulator?.ble_scan(msg.on)
        break
      case 'ble_connect':
        emulator?.ble_connect(new Uint8Array(msg.addr))
        break
      case 'ble_disconnect':
        emulator?.ble_disconnect(msg.conn)
        break
      case 'ble_att':
        emulator?.ble_att_send(msg.conn, new Uint8Array(msg.pdu))
        break
    }
  } catch (e) {
    // A refused Bluetooth call (a link that is gone, say) is not the chip failing.
    const message = String(e?.message ?? e)
    postMessage(msg.type.startsWith('ble_') ? { type: 'ble_refused', call: msg.type, message } : { type: 'error', message })
  }
}

await init()
postMessage({ type: 'ready' })
