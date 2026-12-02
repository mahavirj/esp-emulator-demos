// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
// SPDX-License-Identifier: Apache-2.0

// End-to-end check of the demo in headless Chromium: esp_prov in the Linux
// guest provisions the firmware over Bluetooth LE, the firmware joins WiFi
// with an address from the guest's udhcpd, installs the update the guest's
// httpd offers, and comes back up running it.
//
//   node test.mjs [--headed] [--log] [--screenshot FILE] [--chip esp32c3] [--site DIR]
//
// With --site it tests a directory build-site.mjs made, served from the path
// GitHub Pages gives it.

import { parseArgs } from 'node:util'
import { serve } from './serve.mjs'

const PORT = 8091
const { values: args } = parseArgs({ options: { headed: { type: 'boolean' }, log: { type: 'boolean' }, screenshot: { type: 'string' }, chip: { type: 'string' }, site: { type: 'string' } } })
const BASE = args.site ? '/esp-emulator-demos/provisioning/' : '/'
const URL_ROOT = `http://127.0.0.1:${PORT}${BASE}`

let chromium
try {
  ({ chromium } = await import('playwright'))
} catch {
  console.error('playwright is not installed: npm ci && npx playwright install chromium')
  process.exit(2)
}

let server
try {
  server = await serve({ port: PORT, chip: args.chip, site: args.site, base: BASE })
} catch (e) {
  console.error(e.message)
  process.exit(2)
}

const browser = await chromium.launch({ headless: !args.headed })
const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } })
const errors = []
page.on('pageerror', (e) => errors.push(String(e)))
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()))

let failed = null
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${what}`)
  if (!ok) failed ??= what
}
/** Wait for `fn(demo)` in the page; false on a timeout or a page-side error. */
const until = (fn, timeout) =>
  page.waitForFunction(`(() => { const d = window.demo; if (d.error) throw new Error(d.error); return (${fn})(d) })()`, null, { timeout })
    .then(() => true, (e) => (console.error(`      ${String(e.message).split('\n')[0]}`), false))
const logged = (line) => page.evaluate((line) => window.demo.log.some((l) => l.startsWith(line)), line)
const arrow = (line) => line.replace('toLinux', 'chip → linux:').replace('toChip', 'linux → chip:')

try {
  const info = await (await fetch(`${URL_ROOT}firmware/firmware.json`)).json()
  await page.goto(URL_ROOT)
  check(await until((d) => d.linuxReady, 120_000), 'Linux boots from the prepared disk and starts udhcpd, httpd and BlueZ')
  check(await page.evaluate(() => window.demo.kernel.some((l) => /Run \/init as init process/.test(l))), 'the Linux terminal shows the kernel\'s boot log')
  // Unanswered, that request holds every command in the guest back for three seconds.
  check(await page.evaluate(() => window.demo.leased), 'the guest had its address at boot, by the answer to its own DHCP request')
  check(await until((d) => d.steps.advertising && d.version !== null, 120_000), 'the firmware starts unprovisioned and advertises')
  const { version, service } = await page.evaluate(() => ({ version: window.demo.version, service: window.demo.service }))
  check(version === info.version, `it runs version ${info.version} (it says ${version})`)

  // Nobody presses the button: the page types the esp_prov command into the Linux shell itself.
  check(await until((d) => /esp_prov --transport ble/.test(d.linux), 60_000), 'the page runs esp_prov by itself when the button is not pressed')
  check(await until((d) => d.steps.provisioned, 240_000), `esp_prov provisions ${service} over Bluetooth LE`)
  for (const line of [`toLinux ble advertising ${service}`, 'toLinux ble connected', 'toChip ble ATT write request', 'toLinux ble ATT write response']) {
    check(await logged(line), arrow(line))
  }
  check(await until((d) => /Provisioning was successful/.test(d.linux), 60_000), 'esp_prov reports success')
  check(await page.waitForFunction(() => !document.getElementById('provision').disabled, null, { timeout: 30_000 }).then(() => true, () => false),
    'the button is free again at the shell\'s next prompt')

  check(await until((d) => d.steps.address, 120_000), 'the firmware joins WiFi and gets an address')
  check(/^192\.168\.4\.1\d\d$/.test(await page.evaluate(() => window.demo.chipIp)), 'the address is from the 192.168.4.100-150 pool of udhcpd')
  for (const line of ['toLinux wifi DHCP DISCOVER', 'toChip wifi DHCP OFFER', 'toLinux wifi DHCP REQUEST', 'toChip wifi DHCP ACK']) {
    check(await logged(line), arrow(line))
  }

  check(await until((d) => d.steps.updated, 240_000), `the firmware installs the update from httpd in the guest`)
  check(await until((d) => /url:\/firmware\/app\.bin/.test(d.linux), 10_000), 'httpd logs the download')
  check(await until((d) => d.steps.running, 180_000), 'the chip restarts into the update and finds nothing newer')
  check(await page.evaluate(() => window.demo.version) === info.update_version, `it now runs version ${info.update_version}`)

  await until((d) => d.chipIp !== null, 60_000)
  const ping = await page.evaluate(async () => {
    const r = await window.demo.vm.exec('ping', ['-c', '2', '-W', '5', window.demo.chipIp], { user: 'root' })
    return { code: r.exitCode, out: r.stdout }
  })
  check(ping.code === 0, `Linux pings the updated chip: ${ping.out.trim().split('\n').pop()}`)

  await page.click('#restart')
  check(await until((d) => d.boots === 2 && d.steps.advertising && d.version !== null, 120_000), 'started over, the chip is unprovisioned again')
  check(await page.evaluate(() => window.demo.version) === info.version, `and back at version ${info.version}`)

  // This time the button is pressed before the page would have run esp_prov.
  const runs = () => page.evaluate(() => window.demo.linux.split('esp_prov --transport ble').length - 1)
  await page.click('#provision')
  check(await page.waitForFunction(() => window.demo.linux.split('esp_prov --transport ble').length - 1 === 2, null, { timeout: 30_000 }).then(() => true, () => false),
    'the button runs esp_prov')
  await page.waitForTimeout(7_000)
  check(await runs() === 2, 'and the page does not run it a second time')

  const warnings = await page.evaluate(() => window.demo.warnings)
  check(warnings.length === 0, `no refused Bluetooth calls${warnings.length ? `: ${warnings[0]}` : ''}`)
  check(errors.length === 0, `no page errors${errors.length ? `: ${errors[0]}` : ''}`)

  if (args.log) {
    const d = await page.evaluate(() => ({ log: window.demo.log, times: window.demo.times }))
    console.log(d.log.map((l, i) => `${d.times[i].padStart(7)}  ${l}`).join('\n'))
  }
  if (args.screenshot) await page.screenshot({ path: args.screenshot })
} catch (e) {
  failed ??= String(e.message ?? e)
  console.error(`  FAIL  ${failed}`)
}

if (failed) {
  const d = await page.evaluate(() => ({ uart: window.demo.uart.slice(-1500), linux: window.demo.linux.slice(-1200), log: window.demo.log.slice(-25), steps: window.demo.steps })).catch(() => null)
  if (d) console.error(`\n--- steps ---\n${JSON.stringify(d.steps)}\n--- UART ---\n${d.uart}\n--- Linux ---\n${d.linux}\n--- between the two ---\n${d.log.join('\n')}`)
}
await browser.close()
server.close()
console.log(failed ? '\nFAILED' : '\nProvisioned over Bluetooth LE and updated over WiFi, by a Linux machine in the same tab.')
process.exit(failed ? 1 : 0)
