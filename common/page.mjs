// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
// SPDX-License-Identifier: Apache-2.0

// What the demos' pages share. Each page loads xterm and its fit add-on as
// scripts of its own, before the module that imports this one.

import { ConsoleRouter, CowDisk, GattError, readKwsparse } from './unkernel/web.mjs'
import { EmulatorGattCentral } from './ble-central.mjs'
import { DISKS, diskPartFile, PartedBase } from './guest-disk.mjs'

export async function bytes(url) {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`)
  return res.arrayBuffer()
}

/** A terminal in `el`, which takes the size the page gives that element. */
export function terminal(el, fontSize = 12) {
  const term = new Terminal({
    convertEol: true,
    fontSize,
    fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
    scrollback: 5000,
    theme: { background: getComputedStyle(el).backgroundColor },
  })
  const fit = new FitAddon.FitAddon()
  term.loadAddon(fit)
  term.open(el)
  new ResizeObserver(() => fit.fit()).observe(el)
  return term
}

/**
 * The guest's console carries the kernel's log and a shell nobody uses: the
 * terminal shows the log, dimmed, each line on the line the shell's prompt is
 * on. `lines` gets each line too.
 */
export function kernelLog(term, lines) {
  return new ConsoleRouter({
    onKernelLine(line) {
      lines.push(line)
      term.write(`\r\x1b[2K\x1b[2m${line}\x1b[0m\r\n`)
    },
  })
}

/**
 * Show what a program in the guest prints. A daemon's lines take the line the
 * shell's prompt is on, each behind `prefix`; Enter brings the prompt back.
 * @param {(text: string) => void} [o.each]  gets each piece as text
 */
export async function pipeToTerminal(stream, term, { daemon = false, prefix = '', each } = {}) {
  const text = new TextDecoder()
  for await (const chunk of stream) {
    const s = text.decode(chunk, { stream: true })
    term.write(daemon ? `\r\x1b[2K${s.replace(/^(?=.)/gm, prefix)}` : s)
    each?.(s)
  }
}

/** A login shell of root in the guest, with `term` as its terminal; its output is the caller's to pipe. */
export async function loginShell(vm, term) {
  const shell = await vm.spawn('sh', ['-l'], { user: 'root', cols: term.cols, rows: term.rows })
  term.onData((data) => shell.write(data))
  term.onResize(({ cols, rows }) => shell.resize(cols, rows))
  return shell
}

/**
 * unkernel's kernel, compiled while it arrives where the host names its type,
 * as compiling a stream needs. Asked for with the rest of the page:
 * createKernel would fetch it only when called.
 * @returns {Promise<WebAssembly.Module>} a failure is reported where it is awaited
 */
export function kernelModule() {
  const module = fetch(new URL('./unkernel/unkernel.wasm', import.meta.url)).then(async (res) => {
    if (!res.ok) throw new Error(`${res.url}: HTTP ${res.status}`)
    const typed = res.headers.get('content-type')?.startsWith('application/wasm')
    return typed ? WebAssembly.compileStreaming(res) : WebAssembly.compile(await res.arrayBuffer())
  })
  module.catch(() => {})
  return module
}

/**
 * An emulated chip in a worker of its own (emu-worker.js), and the Bluetooth
 * LE central the emulator gives it (ble-central.mjs). The page is what is
 * around the chip: its console, the network behind its WiFi access point, and
 * whatever takes the central.
 */
export class Chip {
  #worker = null
  #ready = null
  #on

  /**
   * @param {object} on  what the chip does, each optional but `failed`:
   * @param {(text: string) => void} on.uart  it printed to its console
   * @param {(frame: Uint8Array) => void} on.frame  its station sent an Ethernet frame
   * @param {() => void} on.loaded  it has started from the flash image given to load()
   * @param {() => void} on.restarted  it has started again by itself
   * @param {(message: string) => void} on.failed  it stopped, or never started
   * @param {(message: string) => void} on.warning  a Bluetooth call the emulator refused
   * @param {(dir: string, what: string) => void} on.trace  each Bluetooth message, as EmulatorGattCentral reports it
   */
  constructor(on) {
    this.#on = on
    const post = (message) => this.#worker?.postMessage(message)
    this.central = new EmulatorGattCentral({
      GattError,
      trace: on.trace,
      link: {
        scan: (scanning) => post({ type: 'ble_scan', on: scanning }),
        connect: (addr) => post({ type: 'ble_connect', addr }),
        disconnect: (conn) => post({ type: 'ble_disconnect', conn }),
        attSend: (conn, pdu) => post({ type: 'ble_att', conn, pdu }),
      },
    })
  }

  /**
   * Start the worker, which loads the emulator. A page calls this ahead of
   * load() to have that done while the chip's files are on their way.
   * @returns {Promise<boolean>} whether the emulator is there; `failed` has been told when it is not
   */
  start() {
    this.#ready ??= new Promise((ready) => {
      const worker = (this.#worker = new Worker(new URL('./emu-worker.js', import.meta.url), { type: 'module' }))
      // The worker's module, or the emulator's, did not load.
      worker.onerror = (e) => {
        this.#on.failed(`the worker failed: ${e.message ?? 'it did not load'}`)
        ready(false)
      }
      worker.onmessage = ({ data: msg }) => (msg.type === 'ready' ? ready(true) : this.#from(msg))
    })
    return this.#ready
  }

  /**
   * Start `chip` from its flash image.
   * @param {object} o
   * @param {string} o.chip  the emulator's name for it
   * @param {Promise<ArrayBuffer[]>} o.files  the flash image, then the ELF of each application in it that turns Bluetooth on
   * @param {number[]} [o.mac]  its base MAC, where the emulator's default will not do
   * @param {string} o.ssid  the network the emulator's access point offers
   * @param {string} o.password
   * @returns {Promise<boolean>} whether the chip was given its image; `failed` has been told when not
   */
  async load({ files, ...chip }) {
    if (!await this.start()) return false
    let firmware, elfs
    try {
      [firmware, ...elfs] = await files
    } catch (e) {
      this.#on.failed(e?.message ?? String(e))
      return false
    }
    this.#worker.postMessage({ type: 'load', ...chip, firmware, elfs }, [firmware, ...elfs])
    return true
  }

  /** Start the chip again from the image it was loaded with, as built. */
  reload() {
    this.#worker?.postMessage({ type: 'reload' })
  }

  /** An Ethernet frame for the chip's station, which is not there before the chip has started. The chip keeps the frame's buffer. */
  receive(frame) {
    this.#worker?.postMessage({ type: 'rx', frames: [frame.buffer] }, [frame.buffer])
  }

  /** What was typed at the chip's console. */
  input(data) {
    this.#worker?.postMessage({ type: 'uart_input', data })
  }

  #from(msg) {
    const on = this.#on
    switch (msg.type) {
      case 'uart':
        on.uart?.(msg.data)
        break
      case 'tx':
        for (const frame of msg.frames) on.frame?.(new Uint8Array(frame))
        break
      case 'ble':
        this.central.events(new Uint8Array(msg.events))
        break
      case 'loaded':
      case 'restarted':
        // From its reset vector: no link, nothing advertised, and no scan asked of it yet.
        this.central.reset()
        on[msg.type]?.()
        break
      case 'fault':
        on.failed(msg.report)
        break
      case 'error':
        on.failed(msg.message)
        break
      case 'ble_refused':
        if (msg.call === 'ble_connect') this.central.connectRefused(msg.message)
        on.warning?.(msg.message)
        console.warn(msg.message)
        break
    }
  }
}

/**
 * The guest's disks, from the files a demo's setup.mjs cut them into. Linux
 * boots on the first part of each disk. The parts after it are fetched one
 * stage at a time in the order the guest reads them, and only once `hold` has
 * settled, so that none slows down what is needed sooner.
 * @param {string[]} parts  the demo's DISK_PARTS
 * @param {Promise<unknown>} hold  what else the boot waits for
 * @returns {Promise<{ disks: Record<string, CowDisk>, rest: Promise<void> }>} once the first parts are here.
 *   `rest` settles when every part is, and rejects when one failed: Linux is then running on a disk it cannot read.
 */
export async function guestDisks(parts, hold) {
  // A failure of what the boot waits for is the caller's to report.
  hold.catch(() => {})
  const stage = (part) => Promise.all(DISKS.map(async (disk) => readKwsparse(await bytes(`cache/${diskPartFile(disk, part)}`))))
  const stages = [stage(parts[0])]
  const first = await stages[0]
  for (const part of parts.slice(1)) stages.push(Promise.all([stages.at(-1), hold]).then(() => stage(part)))
  const rest = Promise.all(stages).then(() => {})
  // The caller reports a failure when it has one to report it to.
  rest.catch(() => {})
  // The guest's writes stay in memory, so each load starts from the disks as setup.mjs left them.
  const disks = Object.fromEntries(DISKS.map((disk, i) => [disk, new CowDisk(new PartedBase(first[i].size, stages.map(async (images) => (await images)[i].map())))]))
  return { disks, rest }
}
