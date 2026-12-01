// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
// SPDX-License-Identifier: Apache-2.0

// The page: an emulated chip in a worker, a Linux guest on this thread, and
// the two things between them. The WiFi link is handing each one's Ethernet
// frames to the other; Bluetooth is the emulator's BLE central behind the
// controller of the guest's hci0.

// Every URL is relative: the page works from whatever path a host gives it.
import { checkSupport, CowDisk, createKernel, GattError, readKwsparse, SparseBase, VirtualLeController } from './unkernel/web.mjs'
import { EmulatorGattCentral } from './ble-central.mjs'
import { describe } from './frames.mjs'
import { bootLinux, GATEWAY, PROMPT_OSC } from './linux.mjs'

const $ = (id) => document.getElementById(id)
const MAX_LOG_ROWS = 400

/** The network the emulator's access point offers, which is the one esp_prov hands the firmware. */
const WIFI = { ssid: 'myssid', password: 'mypassword' }
/** The user and password behind the verifier the firmware is built with (firmware/main/sec2_cred.h). */
const PROVISION = `--sec_ver 2 --sec2_username wifiprov --sec2_pwd abcd1234 --ssid ${WIFI.ssid} --passphrase ${WIFI.password}`

/** The workflow, in order; each step is done at a line the firmware prints. */
const STEPS = ['advertising', 'provisioned', 'address', 'updated', 'running']

/** What a test, or the console, can look at. */
const demo = (window.demo = {
  uart: '', linux: '', log: [], times: [], warnings: [],
  frames: { toLinux: 0, toChip: 0 }, ble: { toLinux: 0, toChip: 0 },
  boots: 0, version: null, service: null, chipIp: null, steps: {}, error: null,
})

function terminal(el) {
  const term = new Terminal({
    convertEol: true,
    fontSize: 12,
    fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
    scrollback: 5000,
    theme: { background: getComputedStyle(el).backgroundColor },
  })
  const fit = new FitAddon.FitAddon()
  term.loadAddon(fit)
  term.open(el)
  // The terminals take the height the window and the log leave them.
  new ResizeObserver(() => fit.fit()).observe(el)
  return term
}

function setState(id, text, s = '') {
  $(id).textContent = text
  $(id).title = text
  $(id).dataset.s = s
}

function fail(where, e) {
  demo.error = `${where}: ${e?.message ?? e}`
  setState(`${where}-state`, demo.error, 'bad')
  console.error(demo.error)
}

// ---- what crosses between the two -----------------------------------------

const t0 = performance.now()
let lastRow = null

const size = (bytes) => (bytes < 1024 ? `${bytes} B` : bytes < 1 << 20 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / (1 << 20)).toFixed(2)} MiB`)

/**
 * One thing that crossed between the two machines. A run of one `flow` (the
 * segments of a download, a request and its response) is one row that counts
 * them, whichever way each went.
 */
function logRow(dir, medium, text, { flow = '', label = text, bytes = 0 } = {}) {
  const log = $('log')
  // Read before anything below is written, so this costs no layout of its own.
  const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 40
  const counts = medium === 'ble' ? demo.ble : demo.frames
  counts[dir]++
  $('link-count').textContent = `${demo.ble.toLinux + demo.ble.toChip} Bluetooth messages, ${demo.frames.toLinux + demo.frames.toChip} WiFi frames`
  const at = ((performance.now() - t0) / 1000).toFixed(2)
  // The record keeps each message; only an immediate repeat is left out.
  const entry = `${dir} ${medium} ${text}`
  if (entry !== demo.log.at(-1)) {
    demo.log.push(entry)
    demo.times.push(at)
  }

  if (flow && lastRow?.flow === flow) {
    lastRow.n++
    lastRow.bytes += bytes
    if (dir !== lastRow.dir) lastRow.dirCell.textContent = 'chip ⇄ linux'
    lastRow.count.textContent = `×${lastRow.n}${lastRow.bytes ? ` · ${size(lastRow.bytes)}` : ''}`
    return
  }
  if (!lastRow) log.textContent = ''
  const row = document.createElement('div')
  row.className = `${medium} ${dir === 'toLinux' ? 'to-linux' : 'to-chip'}`
  const cell = (cls, s) => {
    const span = document.createElement('span')
    span.className = cls
    span.textContent = s
    row.append(span)
    return span
  }
  cell('t', at)
  const dirCell = cell('dir', dir === 'toLinux' ? 'chip → linux' : 'linux → chip')
  cell('medium', medium === 'ble' ? 'BLE' : 'WiFi')
  cell('what', label)
  lastRow = { dir, flow, n: 1, bytes, dirCell, count: cell('n', '') }
  log.append(row)
  while (log.childElementCount > MAX_LOG_ROWS) log.firstElementChild.remove()
  if (atEnd) log.scrollTop = log.scrollHeight
}

function logFrame(dir, frame) {
  const { text, flow, bytes } = describe(frame)
  logRow(dir, 'wifi', text, { flow: flow && `wifi ${flow}`, bytes })
}

function logBle(dir, what) {
  // A request and its response are one exchange.
  const exchange = what.replace(/ (request|response)$/, '')
  logRow(dir, 'ble', what, exchange === what ? {} : { flow: `ble ${exchange}`, label: exchange })
}

for (const button of document.querySelectorAll('.filter button')) {
  button.onclick = () => {
    $('log').dataset.show = button.dataset.show
    for (const b of document.querySelectorAll('.filter button')) b.setAttribute('aria-pressed', String(b === button))
    $('log').scrollTop = $('log').scrollHeight
  }
}

// ---- the chip -------------------------------------------------------------

const chipTerm = terminal($('chip-term'))
const linuxTerm = terminal($('linux-term'))

const worker = new Worker(new URL('./emu-worker.js', import.meta.url), { type: 'module' })
let linux = null
let shell = null
let partialLine = ''
/** The button's esp_prov is running: from the click to the shell's next prompt. */
let provisioning = false

/** Whether the worker has the emulator loaded. */
const workerReady = new Promise((ready) => {
  worker.addEventListener('message', ({ data }) => data.type === 'ready' && ready(true))
  // The worker's module, or the emulator's, did not load.
  worker.onerror = (e) => {
    fail('chip', `the worker failed: ${e.message ?? 'it did not load'}`)
    ready(false)
  }
})

const central = new EmulatorGattCentral({
  GattError,
  trace: logBle,
  link: {
    scan: (on) => worker.postMessage({ type: 'ble_scan', on }),
    connect: (addr) => worker.postMessage({ type: 'ble_connect', addr }),
    disconnect: (conn) => worker.postMessage({ type: 'ble_disconnect', conn }),
    attSend: (conn, pdu) => worker.postMessage({ type: 'ble_att', conn, pdu }),
  },
})

function showSteps() {
  // What comes next is what the page is waiting for.
  const next = STEPS.find((s) => !demo.steps[s])
  for (const s of STEPS) $(`step-${s}`).dataset.s = demo.steps[s] ? 'done' : s === next ? 'next' : ''
  $('provision').disabled = !(shell && demo.steps.advertising && !provisioning)
  $('provision').textContent = provisioning ? 'esp_prov is running…' : 'Run esp_prov'
  $('ping').disabled = !(shell && demo.chipIp)
}

function step(name, detail) {
  demo.steps[name] = true
  $(`step-${name}`).querySelector('small').textContent = detail
  showSteps()
}

function showChip() {
  $('chip-addr').textContent = [demo.version && `firmware ${demo.version}`, demo.chipIp].filter(Boolean).join(' · ')
  showSteps()
}

/** The firmware reports each event on a line of its own (firmware/main/app_main.c). */
function firmwareLine(line) {
  const [event, ...rest] = line.trim().split(' ')
  const arg = rest.join(' ')
  switch (event) {
    case 'APP_VERSION':
      demo.version = arg
      showChip()
      break
    case 'PROV_START':
      // The button types this name into a shell: only what a service name can be.
      if (!/^[\w-]{1,29}$/.test(arg)) break
      demo.service = arg
      step('advertising', arg)
      break
    case 'PROV_DONE':
      step('provisioned', 'credentials accepted')
      break
    case 'PROV_FAILED':
      setState('chip-state', `provisioning failed: ${arg}`, 'bad')
      break
    case 'GOT_IP':
      if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(arg)) break
      demo.chipIp = arg
      showChip()
      step('address', arg)
      break
    case 'OTA_DONE':
      step('updated', `${arg} written, restarting`)
      break
    case 'OTA_FAILED':
      setState('chip-state', `update failed: ${arg}`, 'bad')
      break
    case 'OTA_UP_TO_DATE':
      // The same line on a chip that never updated is not the end of the workflow.
      if (demo.steps.updated) step('running', `version ${arg}`)
      break
  }
}

function chipOutput(text) {
  chipTerm.write(text)
  demo.uart += text
  const lines = (partialLine + text).split('\n')
  partialLine = lines.pop()
  lines.forEach(firmwareLine)
}

/** The chip starts from its reset vector: no link, no address, nothing advertised. */
function chipRestarted() {
  central.reset()
  demo.chipIp = null
  showChip()
}

/** The flash image as built is in the chip: unprovisioned, at the first version. */
function chipLoaded() {
  // What the previous chip posted before the worker loaded this one is behind us.
  partialLine = ''
  demo.boots++
  demo.steps = {}
  demo.version = demo.service = null
  if (demo.error?.startsWith('chip')) demo.error = null
  for (const s of STEPS) $(`step-${s}`).querySelector('small').textContent = ''
  chipRestarted()
  setState('chip-state', 'running', 'ok')
  $('restart').disabled = false
}

worker.onmessage = ({ data: msg }) => {
  switch (msg.type) {
    case 'uart':
      chipOutput(msg.data)
      break
    case 'tx':
      for (const buf of msg.frames) {
        const frame = new Uint8Array(buf)
        logFrame('toLinux', frame)
        linux?.toLinux(frame)
      }
      break
    case 'ble':
      central.events(new Uint8Array(msg.events))
      break
    case 'loaded':
      chipLoaded()
      break
    case 'restarted':
      chipRestarted()
      break
    case 'fault':
      fail('chip', msg.report)
      break
    case 'error':
      fail('chip', msg.message)
      break
    case 'ble_refused':
      if (msg.call === 'ble_connect') central.connectRefused(msg.message)
      demo.warnings.push(msg.message)
      console.warn(msg.message)
      break
  }
}
chipTerm.onData((data) => worker.postMessage({ type: 'uart_input', data }))

// ---- Linux ----------------------------------------------------------------

async function pipeToTerminal(stream, daemon = false, prefix = '') {
  const text = new TextDecoder()
  for await (const bytes of stream) {
    const s = text.decode(bytes, { stream: true })
    demo.linux += s
    // A daemon's lines take the line the shell's prompt is on; Enter brings it back.
    linuxTerm.write(daemon ? `\r\x1b[2K${s.replace(/^(?=.)/gm, prefix)}` : s)
  }
}

async function main() {
  const support = await checkSupport()
  if (!support.ok) throw new Error(support.problems.join('; '))

  const bytes = async (url) => {
    const res = await fetch(url)
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`)
    return res.arrayBuffer()
  }
  const info = JSON.parse(new TextDecoder().decode(await bytes('firmware/firmware.json')))
  // The chip's files come in while Linux boots; only the update is Linux's to have first.
  const chipFiles = Promise.all([info.flash, ...(info.elfs ?? [])].map((file) => bytes(`firmware/${file}`)))
  chipFiles.catch(() => {})
  const [update, disk] = await Promise.all([info.update && bytes(`firmware/${info.update}`), bytes('cache/guest.kwsparse.gz')])
  $('chip-name').textContent = info.chip.toUpperCase().replace('ESP32', 'ESP32-').replace(/-$/, '')
  setState('chip-state', 'waiting for Linux')

  linux = await bootLinux({
    createKernel,
    distro: new URL('cache/alpine.erofs', document.baseURI).href,
    // The disk as setup.mjs left it; the guest's writes stay in memory, so each load starts from it.
    disk: new CowDisk(SparseBase.fromKwsparse(await readKwsparse(disk))),
    bluetooth: new VirtualLeController({ central, label: 'ESP-EMU' }),
    update: update && new Uint8Array(update),
    onStep: (what) => setState('linux-state', what),
    toChip(frame) {
      logFrame('toChip', frame)
      worker.postMessage({ type: 'rx', frames: [frame.buffer] }, [frame.buffer])
    },
  })
  demo.vm = linux.vm
  pipeToTerminal(linux.daemons.udhcpd.output, true)
  pipeToTerminal(linux.daemons.httpd.output, true, 'httpd: ')

  shell = await linux.vm.spawn('sh', ['-l'], { user: 'root', cols: linuxTerm.cols, rows: linuxTerm.rows })
  pipeToTerminal(shell.output)
  linuxTerm.onData((data) => shell.write(data))
  linuxTerm.onResize(({ cols, rows }) => shell.resize(cols, rows))
  linuxTerm.parser.registerOscHandler(PROMPT_OSC, () => {
    provisioning = false
    showSteps()
    return true
  })
  $('provision').onclick = () => {
    shell.write(`esp_prov --transport ble --service_name ${demo.service} ${PROVISION}\n`)
    linuxTerm.focus()
    provisioning = true
    showSteps()
  }
  $('ping').onclick = () => shell.write(`ping -c 3 ${demo.chipIp}\n`)
  $('linux-addr').textContent = `${GATEWAY} · BlueZ, udhcpd, httpd${info.update_version ? ` with firmware ${info.update_version}` : ''}`
  setState('linux-state', 'running', 'ok')
  demo.linuxReady = true
  showSteps()

  if (!await workerReady) return
  const [firmware, ...elfs] = await chipFiles.catch((e) => (fail('chip', e), []))
  if (!firmware) return
  worker.postMessage({ type: 'load', chip: info.chip, firmware, elfs, ...WIFI }, [firmware, ...elfs])
  $('restart').onclick = () => {
    $('restart').disabled = true
    worker.postMessage({ type: 'reload' })
  }
}

main().catch((e) => fail('linux', e))
