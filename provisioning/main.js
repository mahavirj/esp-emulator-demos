// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
// SPDX-License-Identifier: Apache-2.0

// The page: an emulated chip in a worker, a Linux guest on this thread, and
// the two things between them. The WiFi link is handing each one's Ethernet
// frames to the other; Bluetooth is the emulator's BLE central behind the
// controller of the guest's hci0.

// Every URL is relative: the site works from whatever path a host gives it.
import { checkSupport, createKernel, VirtualLeController } from '../common/unkernel/web.mjs'
import { describe } from '../common/frames.mjs'
import { GATEWAY, PROMPT_OSC } from '../common/linux.mjs'
import { bytes, Chip, guestDisks, kernelLog, kernelModule, loginShell, pipeToTerminal, terminal } from '../common/page.mjs'
import { bootLinux, DISK_PARTS } from './linux.mjs'

const $ = (id) => document.getElementById(id)
const MAX_LOG_ROWS = 400
// How long the page waits for a press of the button before it runs esp_prov itself.
const AUTO_PROVISION_S = 5

/** The network the emulator's access point offers, which is the one esp_prov hands the firmware. */
const WIFI = { ssid: 'myssid', password: 'mypassword' }
/** The user and password behind the verifier the firmware is built with (firmware/main/sec2_cred.h). */
const PROVISION = `--sec_ver 2 --sec2_username wifiprov --sec2_pwd abcd1234 --ssid ${WIFI.ssid} --passphrase ${WIFI.password}`

/** The workflow, in order; each step is done at a line the firmware prints. */
const STEPS = ['advertising', 'provisioned', 'address', 'updated', 'running']

/** What a test, or the console, can look at. */
const demo = (window.demo = {
  uart: '', linux: '', kernel: [], log: [], times: [], warnings: [],
  frames: { toLinux: 0, toChip: 0 }, ble: { toLinux: 0, toChip: 0 },
  boots: 0, version: null, service: null, chipIp: null, steps: {}, error: null,
})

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

// The terminals take the height the window and the log leave them.
const chipTerm = terminal($('chip-term'))
const linuxTerm = terminal($('linux-term'))

let linux = null
let shell = null
let partialLine = ''
/** The button's esp_prov is running: from the click to the shell's next prompt. */
let provisioning = false
/** The firmware advertises and esp_prov has not been run for it yet. */
let awaitingProvision = false
/** Seconds until the page runs esp_prov itself; null when it is not counting. */
let countdown = null
let countdownTimer = null

function showSteps() {
  // What comes next is what the page is waiting for.
  const next = STEPS.find((s) => !demo.steps[s])
  for (const s of STEPS) $(`step-${s}`).dataset.s = demo.steps[s] ? 'done' : s === next ? 'next' : ''
  $('provision').disabled = !(shell && demo.steps.advertising && !provisioning)
  $('provision').textContent = provisioning ? 'esp_prov is running…' : countdown ? `Run esp_prov (${countdown})` : 'Run esp_prov'
  $('ping').disabled = !(shell && demo.chipIp)
}

/** Type the esp_prov command into the Linux shell, as the button does. */
function runProvision() {
  awaitingProvision = false
  stopCountdown()
  shell.write(`esp_prov --transport ble --service_name ${demo.service} ${PROVISION}\n`)
  linuxTerm.focus()
  provisioning = true
  showSteps()
}

/**
 * Give the visitor a moment to press the button, then run esp_prov for them.
 * The moment starts when the button can be pressed: the firmware advertises
 * and Linux has its shell, whichever comes last.
 */
function countDownWhenReady() {
  if (!awaitingProvision || !shell || countdownTimer) return
  countdown = AUTO_PROVISION_S
  countdownTimer = setInterval(() => {
    if (--countdown <= 0) runProvision()
    else showSteps()
  }, 1000)
  showSteps()
}

function stopCountdown() {
  clearInterval(countdownTimer)
  countdownTimer = countdown = null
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
      awaitingProvision = true
      step('advertising', arg)
      countDownWhenReady()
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

/**
 * The lines the steps follow, each with the colour it has in the chip's
 * terminal: green where the workflow moved on, red where it failed, cyan for
 * the rest.
 */
const EVENT_COLOURS = {
  APP_VERSION: 36, PROV_START: 32, PROV_CRED: 36, PROV_DONE: 32, PROV_FAILED: 31,
  GOT_IP: 32, OTA_CHECK: 36, OTA_UP_TO_DATE: 32, OTA_DONE: 32, OTA_FAILED: 31,
}

/** `line` as the terminal shows it: in bold and in its colour when it is one of the firmware's events. */
function shown(line) {
  const colour = EVENT_COLOURS[line.trim().split(' ', 1)[0]]
  return colour ? `\x1b[1;${colour}m${line.trimEnd()}\x1b[0m\r` : line
}

function chipOutput(text) {
  demo.uart += text
  const lines = (partialLine + text).split('\n')
  const tail = lines.pop()
  // The start of an unfinished line is on the screen already. It is written
  // again only when the whole line turns out to be an event, which is short.
  let out = ''
  if (lines.length) {
    const first = shown(lines[0])
    out = (first === lines[0] ? first.slice(partialLine.length) : `\r\x1b[2K${first}`) + '\n'
    for (const line of lines.slice(1)) out += shown(line) + '\n'
    out += tail
  } else {
    out = text
  }
  chipTerm.write(out)
  partialLine = tail
  lines.forEach(firmwareLine)
}

/** The chip starts from its reset vector: no address. */
function chipRestarted() {
  demo.chipIp = null
  showChip()
}

/** The flash image as built is in the chip: unprovisioned, at the first version. */
function chipLoaded() {
  // What the previous chip posted before the worker loaded this one is behind us.
  partialLine = ''
  awaitingProvision = false
  stopCountdown()
  demo.boots++
  demo.steps = {}
  demo.version = demo.service = null
  if (demo.error?.startsWith('chip')) demo.error = null
  for (const s of STEPS) $(`step-${s}`).querySelector('small').textContent = ''
  chipRestarted()
  setState('chip-state', 'running', 'ok')
  $('restart').disabled = false
}

const chip = new Chip({
  trace: logBle,
  uart: chipOutput,
  frame(frame) {
    logFrame('toLinux', frame)
    linux?.toLinux(frame)
  },
  loaded: chipLoaded,
  restarted: chipRestarted,
  failed: (message) => fail('chip', message),
  warning: (message) => demo.warnings.push(message),
})
// The emulator loads while the chip's files and Linux are on their way.
chip.start()
chipTerm.onData((data) => chip.input(data))

// ---- Linux ----------------------------------------------------------------

/** What Linux prints, in its terminal and on record. */
const showLinux = (stream, options) => pipeToTerminal(stream, linuxTerm, { ...options, each: (s) => (demo.linux += s) })

const consoleLog = kernelLog(linuxTerm, demo.kernel)

async function main() {
  const support = await checkSupport()
  if (!support.ok) throw new Error(support.problems.join('; '))

  const kernel = kernelModule()
  const info = JSON.parse(new TextDecoder().decode(await bytes('firmware/firmware.json')))
  $('chip-name').textContent = info.chip.toUpperCase().replace('ESP32', 'ESP32-').replace(/-$/, '')
  // The chip starts as soon as its files are here, while Linux is still on its
  // way. Nothing it does before it is provisioned needs Linux, and
  // provisioning itself comes from Linux.
  startChip(info.chip, Promise.all([info.flash, ...(info.elfs ?? [])].map((file) => bytes(`firmware/${file}`))))
  // Linux boots on the first part of each disk; the parts after it wait for the update and the kernel.
  const update = info.update && bytes(`firmware/${info.update}`)
  const [{ disks, rest }] = await Promise.all([guestDisks(DISK_PARTS, Promise.all([update, kernel])), update, kernel])
  // A part that fails after the boot leaves Linux running on a disk it cannot read: that stays on show.
  let partFailed = false
  rest.catch((e) => {
    partFailed = true
    fail('linux', e)
  })

  linux = await bootLinux({
    createKernel,
    kernel,
    distro: disks.alpine,
    disk: disks.guest,
    bluetooth: new VirtualLeController({ central: chip.central, label: 'ESP-EMU' }),
    update: info.update && new Uint8Array(await update),
    onStep: (what) => partFailed || setState('linux-state', what),
    onConsole: (chunk) => consoleLog.write(chunk),
    toChip(frame) {
      logFrame('toChip', frame)
      chip.receive(frame)
    },
  })
  demo.vm = linux.vm
  demo.leased = linux.leased
  showLinux(linux.daemons.udhcpd.output, { daemon: true })
  showLinux(linux.daemons.httpd.output, { daemon: true, prefix: 'httpd: ' })

  shell = await loginShell(linux.vm, linuxTerm)
  showLinux(shell.output)
  linuxTerm.parser.registerOscHandler(PROMPT_OSC, () => {
    provisioning = false
    showSteps()
    return true
  })
  $('provision').onclick = runProvision
  $('ping').onclick = () => shell.write(`ping -c 3 ${demo.chipIp}\n`)
  $('linux-addr').textContent = `${GATEWAY} · BlueZ, udhcpd, httpd${info.update_version ? ` with firmware ${info.update_version}` : ''}`
  if (!partFailed) setState('linux-state', 'running', 'ok')
  demo.linuxReady = true
  showSteps()
  countDownWhenReady()
}

/** Load the flash image into the chip once the emulator and the files are ready. */
async function startChip(name, files) {
  if (!await chip.load({ chip: name, files, ...WIFI })) return
  $('restart').onclick = () => {
    $('restart').disabled = true
    chip.reload()
  }
}

main().catch((e) => fail('linux', e))
