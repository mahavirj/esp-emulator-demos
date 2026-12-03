// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
// SPDX-License-Identifier: Apache-2.0

// The page: a Linux guest on this thread, an emulated chip in a worker for
// each light, and the air between them (air.mjs). Linux runs chip-tool, the
// Matter SDK's controller: it commissions each light over Bluetooth LE and
// WiFi, then controls it over WiFi. chip-tool runs once, in its interactive
// mode, so that the session it has with a light serves every command after.

// Every URL is relative: the site works from whatever path a host gives it.
import { checkSupport, createKernel, VirtualLeController } from '../common/unkernel/web.mjs'
import { GATEWAY, PROMPT_OSC } from '../common/linux.mjs'
import { bytes, Chip, guestDisks, kernelLog, kernelModule, loginShell, pipeToTerminal, terminal } from '../common/page.mjs'
import { BleAir, Switch } from './air.mjs'
import { firmwareFiles, LIGHTS, SETUP, WIFI } from './lights.mjs'
import { bootLinux, DISK_PARTS } from './linux.mjs'
import { frameLabel } from './matter.mjs'

const $ = (id) => document.getElementById(id)
// How long the page waits for a press of a light's button before it commissions the light itself.
const AUTO_COMMISSION_S = 5
// A lane is shown as carrying something for this long after its last message.
const LANE_ON_MS = 1500
// One dot a lane and direction in this time; the messages between are counted only.
const DOT_EVERY_MS = 110
const DOT_FLIGHT_MS = 650

/** What a light goes through, in order; each step is done at a line its firmware prints. */
const STEPS = [
  ['advertising', /CHIPoBLE advertising started/],
  ['session', /Commissioning session started/],
  ['fabric', /Added new fabric/],
  ['network', /sta ip: (\d+\.\d+\.\d+\.\d+)/],
  ['commissioned', /Received CommissioningComplete/],
]
/** The LED driver's line for each colour it sends the LED. */
const LED_LINE = /led_driver_ws2812: led set r:(\d+), g:(\d+), b:(\d+)/

const t0 = performance.now()
const seconds = () => Number(((performance.now() - t0) / 1000).toFixed(1))

/** What a test, or the console, can look at. */
const demo = (window.demo = { linux: '', kernel: [], marks: {}, commands: [], lights: {}, error: null })
const mark = (name) => (demo.marks[name] ??= seconds())

function setState(el, text, s = '') {
  el.textContent = text
  el.title = text
  el.dataset.s = s
}

function fail(where, e) {
  demo.error = `${where}: ${e?.message ?? e}`
  console.error(demo.error)
}

// ---- the air: one lane a light and radio ---------------------------------------

class Lane {
  /** How many messages crossed. */
  count = 0
  #el
  #what
  #n
  #wire
  #off = null
  #lastDot = { toLinux: 0, toChip: 0 }

  constructor(el) {
    this.#el = el
    this.#what = el.querySelector('.what')
    this.#n = el.querySelector('.n')
    this.#wire = el.querySelector('.wire')
  }

  /** A message crossed, towards Linux or towards the chip. */
  carry(dir, what) {
    this.#el.dataset.on = '1'
    this.#what.textContent = what
    this.#n.textContent = ++this.count
    clearTimeout(this.#off)
    this.#off = setTimeout(() => (this.#el.dataset.on = ''), LANE_ON_MS)
    const now = performance.now()
    if (now - this.#lastDot[dir] < DOT_EVERY_MS || document.hidden) return
    this.#lastDot[dir] = now
    const dot = document.createElement('i')
    dot.className = 'pkt'
    this.#wire.append(dot)
    // Linux is on the left of the lane, the chip on its right.
    const ends = dir === 'toChip' ? ['0%', '100%'] : ['100%', '0%']
    dot.animate([{ left: ends[0] }, { left: ends[1] }], { duration: DOT_FLIGHT_MS, easing: 'ease-in-out' }).onfinish = () => dot.remove()
  }
}

// ---- a light ----------------------------------------------------------------------

class Light {
  steps = {}
  ip = null
  /** Everything the firmware printed. */
  uart = ''
  /** Seconds until the page commissions the light itself; null when it is not counting. */
  countdown = null
  #countdownTimer = null
  #partialLine = ''
  #chip
  #files = null
  #powered = false
  #state

  constructor(spec) {
    Object.assign(this, spec)
    const [lanes, card] = document.getElementById('light-template').content.cloneNode(true).children
    $('linux-term').closest('.stage').append(lanes, card)
    this.card = card
    card.id = `light-${spec.id}`
    card.querySelector('h2').textContent = spec.title
    this.#state = card.querySelector('.state')
    this.ble = new Lane(lanes.querySelector('.ble'))
    this.wifi = new Lane(lanes.querySelector('.wifi'))
    this.term = terminal(card.querySelector('.term'), 11)
    this.#chip = new Chip({
      trace: (dir, what) => this.ble.carry(dir, what.replace(/^ATT /, '')),
      uart: (text) => this.#output(text),
      frame: (frame) => air.from(this.id, frame),
      loaded: () => {
        mark(`${this.id} started`)
        this.say('running', 'ok')
        air.plug(this.id, (frame) => this.#chip.receive(frame))
      },
      failed: (message) => {
        fail(this.id, message)
        this.say(message, 'bad')
      },
    })
    this.term.onData((data) => this.#chip.input(data))
    card.querySelector('.commission').onclick = () => commission(this)
    for (const action of ['toggle', 'on', 'off']) card.querySelector(`.${action}`).onclick = () => type(`onoff ${action} ${this.node} 1`)
    // The firmware's light takes a colour as a point (x, y) or as a temperature. After the
    // values come the transition time, the options mask and override, the node and its endpoint.
    for (const colour of card.querySelectorAll('.colour')) colour.onclick = () => type(`${colour.dataset.command} 0 0 0 ${this.node} 1`)
    card.querySelector('.level').onchange = (e) => type(`levelcontrol move-to-level ${e.target.value} 0 0 0 ${this.node} 1`)
    demo.lights[spec.id] = this
  }

  /** The chip's Bluetooth LE central, for the controller Linux gets. */
  get central() {
    return this.#chip.central
  }

  /** The light's state, in its card's header. */
  say(text, s) {
    setState(this.#state, text, s)
  }

  /** The chip's flash image and the ELF of its application, fetched once; again after a failure. */
  files() {
    return (this.#files ??= Promise.all(firmwareFiles(this).map(bytes)).catch((e) => {
      this.#files = null
      throw e
    }))
  }

  /** Start the chip from its flash image as built: an uncommissioned light. */
  power() {
    if (this.#powered) return
    this.#powered = true
    this.say('loading')
    this.#chip.load({ chip: this.chip, files: this.files(), mac: this.mac, ...WIFI })
  }

  #output(text) {
    this.uart += text
    this.term.write(text)
    const lines = (this.#partialLine + text).split('\n')
    this.#partialLine = lines.pop()
    for (const line of lines) this.#line(line)
  }

  #line(line) {
    const led = line.match(LED_LINE)
    if (led) this.#lamp(led.slice(1).map(Number))
    for (const [step, at] of STEPS) {
      const found = !this.steps[step] && line.match(at)
      if (!found) continue
      this.steps[step] = true
      mark(`${this.id} ${step}`)
      if (step === 'network') this.ip = found[1]
      this.show()
      if (step === 'advertising') countDownWhenReady()
    }
  }

  /** The colour the firmware last sent its LED, as the lamp's. */
  #lamp([r, g, b]) {
    const most = Math.max(r, g, b)
    this.rgb = [r, g, b]
    this.card.dataset.lit = most ? '1' : ''
    // The LED's colour at full strength; how strong it is, is how much of the glass it fills.
    const full = most ? [r, g, b].map((c) => Math.round((c / most) * 255)) : null
    const strength = most ? 0.35 + 0.65 * Math.min(1, most / 128) : 0
    this.card.querySelector('.glass').style.fill = full ? `color-mix(in srgb, rgb(${full}) ${Math.round(strength * 100)}%, var(--glass))` : ''
    this.card.querySelector('.glow').style.fill = full ? `rgb(${full})` : ''
    this.card.querySelector('.lit').textContent = most ? `LED r ${r} g ${g} b ${b}` : 'LED off'
    mark(`${this.id} led ${most ? 'on' : 'off'}`)
  }

  startCountdown() {
    if (this.#countdownTimer) return
    this.countdown = AUTO_COMMISSION_S
    this.#countdownTimer = setInterval(() => {
      if (--this.countdown <= 0) commission(this)
      else this.show()
    }, 1000)
    this.show()
  }

  stopCountdown() {
    clearInterval(this.#countdownTimer)
    this.#countdownTimer = this.countdown = null
  }

  show() {
    const next = STEPS.find(([step]) => !this.steps[step])?.[0]
    for (const li of this.card.querySelectorAll('.steps li')) li.dataset.s = this.steps[li.dataset.step] ? 'done' : li.dataset.step === next ? 'next' : ''
    this.card.querySelector('.addr').textContent = [`node ${this.node}`, this.ip].filter(Boolean).join(' · ')
    const free = idle()
    const commissionButton = this.card.querySelector('.commission')
    commissionButton.hidden = Boolean(this.steps.commissioned)
    commissionButton.disabled = !(this.steps.advertising && free)
    commissionButton.textContent = commissioning === this ? 'chip-tool is commissioning…' : this.countdown ? `Commission (${this.countdown})` : 'Commission'
    for (const control of this.card.querySelectorAll('.toggle, .on, .off, .colours, .level')) control.hidden = !this.steps.commissioned
    for (const control of this.card.querySelectorAll('.toggle, .on, .off, .colour, .level')) control.disabled = !free
  }
}

// ---- Linux ------------------------------------------------------------------------

const linuxTerm = terminal($('linux-term'), 12)
let shell = null
/**
 * Where chip-tool is: null until the shell is there to start it, 'starting'
 * until its first prompt, 'busy' from a command typed to the prompt after it,
 * 'free' at its prompt, and 'ended' when the shell's own prompt is back.
 */
let chipTool = null
/** The commands still to type, each with the light it commissions, if it does. */
const typed = []
/** The command chip-tool is running, as `typed` had it. */
let running = null
/** The light chip-tool is commissioning: from the button to chip-tool's word on how it went. */
let commissioning = null
/** chip-tool's prompt, which is at the start of a line; its log has the same characters inside lines. */
const CHIP_TOOL_PROMPT = /[\r\n]>>> /
const ANSI = /\x1b\[[0-9;?]*[a-zA-Z]/g
/**
 * The end of what the terminal got since the line typed last was echoed,
 * without its escape sequences: null until that line's end has come back,
 * then the few characters a prompt could have begun in.
 */
let sinceEcho = null

/** chip-tool takes a command now, and no commissioning is waiting for one. */
const idle = () => chipTool === 'free' && !commissioning

/** Type a command at chip-tool's prompt, after the ones before it have ended. */
function type(command, light = null) {
  typed.push({ command, light })
  nextCommand()
  showLights()
}

function nextCommand() {
  if (chipTool !== 'free' || !typed.length) return
  chipTool = 'busy'
  sinceEcho = null
  running = typed.shift()
  demo.commands.push({ command: running.command, start: seconds(), end: null })
  shell.write(`${running.command}\n`)
}

/** chip-tool printed its prompt: the command before it has ended. */
function prompted() {
  // Someone started it again after it had ended.
  if (chipTool === 'ended') setState($('linux-state'), 'running', 'ok')
  chipTool = 'free'
  const last = demo.commands.at(-1)
  if (last && last.end === null) last.end = seconds()
  // Back at its prompt without a word on how the commissioning went.
  if (running?.light && running.light === commissioning) commissioned(false)
  running = null
  mark('chip-tool ready')
  nextCommand()
  showLights()
  countDownWhenReady()
}

function commission(light) {
  light.stopCountdown()
  commissioning = light
  mark(`${light.id} commissioning`)
  type(`pairing ble-wifi ${light.node} ${WIFI.ssid} ${WIFI.password} ${SETUP.pin} ${SETUP.discriminator}`, light)
  linuxTerm.focus()
}

/** The commissioning has ended, with the light in the Matter network or not. */
function commissioned(done) {
  const light = commissioning
  commissioning = null
  mark(`${light.id} ${done ? 'done' : 'failed'}`)
  light.say(done ? 'commissioned' : 'commissioning failed', done ? 'ok' : 'bad')
  // The next light is switched on once the one before it is on the network: both
  // have the same discriminator, which is what chip-tool finds a light by.
  if (done) lights[lights.indexOf(light) + 1]?.power()
  showLights()
}

/**
 * Give the visitor a moment to press a light's button, then commission it for
 * them. The moment starts when the button can be pressed: the light advertises
 * and chip-tool is free, whichever comes last.
 */
function countDownWhenReady() {
  if (!idle()) return
  const light = lights.find((l) => l.steps.advertising && !l.steps.commissioned && !l.tried)
  if (!light) return
  // Once by the page: after a failure the button is the visitor's.
  light.tried = true
  light.startCountdown()
}

function showLights() {
  for (const light of lights) light.show()
}

/** chip-tool names each step of a commissioning as it starts it, and says how the commissioning ended. */
function chipToolLine(line) {
  // While the commissioning waits for a command before it, the lines are that command's.
  if (!commissioning || running?.light !== commissioning) return
  const step = line.match(/Performing next commissioning step '(\w+)'/)
  if (step) commissioning.say(`commissioning: ${step[1]}`)
  if (/Device commissioning completed with success/.test(line)) commissioned(true)
  else if (/Device commissioning Failure|Run command failure|Secure Pairing Failed/.test(line)) commissioned(false)
}

let shellLine = ''
/** What the shell, and chip-tool in it, printed. */
function shellOutput(s) {
  demo.linux += s
  const lines = (shellLine + s).split('\n')
  shellLine = lines.pop()
  lines.forEach(chipToolLine)
  if (chipTool === 'free') return
  let text = s.replace(ANSI, '')
  if (sinceEcho === null) {
    // The line typed is on the prompt's own line: what counts comes after its end.
    const echoed = text.indexOf('\n')
    if (echoed < 0) return
    text = text.slice(echoed)
    sinceEcho = ''
  }
  const prompt = CHIP_TOOL_PROMPT.test(sinceEcho + text)
  sinceEcho = (sinceEcho + text).slice(-4)
  if (prompt) prompted()
}

// ---- the three machines -----------------------------------------------------------

const lights = LIGHTS.map((spec) => new Light(spec))
showLights()
/** The access point: Linux and each light that is on. */
const air = new Switch((from, to, frame) => {
  const label = frameLabel(frame)
  if (from === 'linux') for (const id of to) demo.lights[id].wifi.carry('toChip', label)
  else if (to.includes('linux')) demo.lights[from].wifi.carry('toLinux', label)
})

const consoleLog = kernelLog(linuxTerm, demo.kernel)

async function main() {
  const support = await checkSupport()
  if (!support.ok) throw new Error(support.problems.join('; '))

  const kernel = kernelModule()
  // The first light starts as soon as its files are here, while Linux is still on its way.
  lights[0].power()
  // Linux boots on the first part of each disk; the parts after it wait for the kernel.
  const [{ disks, rest }] = await Promise.all([guestDisks(DISK_PARTS, kernel), kernel])
  // A part that fails after the boot leaves Linux running on a disk it cannot read: that stays on show.
  let partFailed = false
  rest.then(() => {
    // The other lights' files come after the disks: nothing waits for them yet.
    // A light says so itself when its files do not come.
    for (const light of lights.slice(1)) light.files().catch(() => {})
  }, (e) => {
    partFailed = true
    fail('linux', e)
    setState($('linux-state'), demo.error, 'bad')
  })

  const linux = await bootLinux({
    createKernel,
    kernel,
    distro: disks.alpine,
    disk: disks.guest,
    bluetooth: new VirtualLeController({ central: new BleAir(lights.map((light) => light.central)), label: 'ESP-EMU' }),
    onStep: (what) => partFailed || setState($('linux-state'), what),
    onConsole: (chunk) => consoleLog.write(chunk),
    toChip: (frame) => air.from('linux', frame),
  })
  air.plug('linux', (frame) => linux.toLinux(frame))
  demo.vm = linux.vm
  pipeToTerminal(linux.daemons.udhcpd.output, linuxTerm, { daemon: true, each: (s) => (demo.linux += s) })

  // chip-tool's line editor asks the terminal where its cursor is and does not
  // wait for the answer, which would then arrive in front of whatever is typed
  // next. The terminal is not shown the question.
  linuxTerm.parser.registerCsiHandler({ final: 'n' }, (params) => params[0] === 6)
  // The shell's first prompt starts chip-tool. A later one means chip-tool has ended: nothing takes commands then.
  linuxTerm.parser.registerOscHandler(PROMPT_OSC, () => {
    if (chipTool === null) {
      chipTool = 'starting'
      shell.write('chip-tool interactive start\n')
    } else {
      chipTool = 'ended'
      if (commissioning) commissioned(false)
      setState($('linux-state'), 'chip-tool has ended. To start it: chip-tool interactive start', 'bad')
      showLights()
    }
    return true
  })
  shell = await loginShell(linux.vm, linuxTerm)
  pipeToTerminal(shell.output, linuxTerm, { each: shellOutput })
  // A command the visitor types at chip-tool's prompt is one too: the buttons' wait for its end.
  linuxTerm.onData((data) => {
    if (chipTool !== 'free' || !/[\r\n]/.test(data)) return
    chipTool = 'busy'
    sinceEcho = null
    showLights()
  })
  $('linux-addr').textContent = `${GATEWAY} · BlueZ, udhcpd, chip-tool`
  if (!partFailed) setState($('linux-state'), 'running', 'ok')
  mark('linux ready')
  demo.linuxReady = true
}

main().catch((e) => {
  fail('linux', e)
  setState($('linux-state'), demo.error, 'bad')
})
