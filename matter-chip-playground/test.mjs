// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
// SPDX-License-Identifier: Apache-2.0

// End-to-end check of the demo in headless Chromium: chip-tool in the Linux
// guest commissions the ESP32-C3 light over Bluetooth LE and WiFi, then the
// ESP32-C6 light, and switches, colours and dims each over WiFi.
//
//   node test.mjs [--headed] [--screenshot FILE] [--site DIR]
//
// With --site it tests a directory ../build-site.mjs made, served from the
// path GitHub Pages gives it.

import { parseArgs } from 'node:util'
import { openDemo } from '../common/browser-test.mjs'
import { LIGHTS } from './lights.mjs'
import { serve } from './serve.mjs'

const { values: args } = parseArgs({ options: { headed: { type: 'boolean' }, screenshot: { type: 'string' }, site: { type: 'string' } } })
const { page, url, errors, check, until, ping, run } = await openDemo(serve, { port: 8093, headed: args.headed, site: args.site })

/** What the page knows of a light. */
const light = (id) => page.evaluate((id) => {
  const l = window.demo.lights[id]
  return { rgb: l.rgb, ip: l.ip, steps: Object.keys(l.steps), ble: l.ble.count, wifi: l.wifi.count }
}, id)
/** Do `act` on the light's card and wait for its LED to change; the new colour, or null when it did not. */
async function ledAfter(id, act) {
  const before = String((await light(id)).rgb)
  await act(page.locator(`#light-${id}`))
  return await until(`(d) => String(d.lights.${id}.rgb) !== ${JSON.stringify(before)}`, 60_000) ? (await light(id)).rgb : null
}
const lit = (rgb) => Boolean(rgb) && Math.max(...rgb) > 0
const POOL = /^192\.168\.4\.1\d\d$/

await run(async () => {
  await page.goto(url)
  check(await until((d) => d.linuxReady, 120_000), 'Linux boots from the prepared disk and starts udhcpd and BlueZ')
  check(await page.evaluate(() => window.demo.kernel.some((l) => /Run \/init as init process/.test(l))), 'the Linux terminal shows the kernel\'s boot log')
  check(await until((d) => d.marks['chip-tool ready'], 120_000), 'the page starts chip-tool, which comes to its prompt')

  const addresses = []
  for (const [i, { id, node, title }] of LIGHTS.entries()) {
    check(await until(`(d) => d.lights.${id}.steps.advertising`, 120_000), `the ${title} starts uncommissioned and advertises`)
    if (i > 0) {
      const marks = await page.evaluate(() => window.demo.marks)
      check(marks[`${id} started`] >= marks[`${LIGHTS[i - 1].id} done`], 'it was switched on once the light before it was commissioned')
    }
    // Nobody presses the button: the page types the command at chip-tool's prompt itself.
    check(await until(`(d) => d.linux.includes('pairing ble-wifi ${node} ')`, 60_000), 'the page commissions it by itself when the button is not pressed')
    check(await until(`(d) => d.marks['${id} done'] || d.marks['${id} failed']`, 300_000) && !(await page.evaluate((id) => window.demo.marks[`${id} failed`], id)),
      `chip-tool commissions it as node ${node}`)
    const { ip, steps, ble, wifi } = await light(id)
    check(steps.length === 5, `the firmware went through every step: ${steps.join(', ')}`)
    check(POOL.test(ip) && !addresses.includes(ip), `its address, ${ip}, is its own, from the 192.168.4.100-150 pool of udhcpd`)
    addresses.push(ip)
    check(ble > 0 && wifi > 0, `its lanes carried ${ble} Bluetooth messages and ${wifi} WiFi frames`)
    // chip-tool says the commissioning is done a moment before it is back at its prompt.
    await until((d) => d.commands.at(-1).end !== null, 30_000)
    check(await page.locator(`#light-${id} .commission`).isHidden() && await page.locator(`#light-${id} .toggle`).isEnabled(), 'its controls took the place of its button')
  }

  // Every light is on once it is commissioned: the firmware's default.
  const [first, second] = LIGHTS.map((l) => l.id)
  check(lit((await light(first)).rgb) && lit((await light(second)).rgb), 'both lights are on')
  let rgb = await ledAfter(first, (card) => card.locator('.toggle').click())
  check(rgb && !lit(rgb), `Toggle switches the first light off`)
  check(lit((await light(second)).rgb), 'and leaves the second on')
  rgb = await ledAfter(first, (card) => card.locator('.on').click())
  check(lit(rgb), `On switches it on again: LED ${rgb}`)
  rgb = await ledAfter(second, (card) => card.locator('.off').click())
  check(rgb && !lit(rgb), 'Off switches the second light off')
  rgb = await ledAfter(second, (card) => card.locator('.on').click())
  check(lit(rgb), `and On switches it on: LED ${rgb}`)

  rgb = await ledAfter(second, (card) => card.locator('[title=Blue]').click())
  check(rgb && rgb[2] > 0 && rgb[0] === 0 && rgb[1] === 0, `Blue makes the second light blue: LED ${rgb}`)
  rgb = await ledAfter(first, (card) => card.locator('[title=Red]').click())
  check(rgb && rgb[0] > 0 && rgb[1] === 0 && rgb[2] === 0, `Red makes the first light red: LED ${rgb}`)
  const dim = Math.max(...rgb)
  rgb = await ledAfter(first, (card) => card.locator('.level').evaluate((slider) => {
    slider.value = 254
    slider.dispatchEvent(new Event('change'))
  }))
  check(rgb && Math.max(...rgb) > dim, `the slider makes it brighter: LED ${rgb}`)

  // A command typed by hand at chip-tool's prompt: the buttons wait for its end.
  await page.click('#linux-term')
  await page.keyboard.type(`onoff read on-off ${LIGHTS[0].node} 1\n`)
  rgb = await ledAfter(first, (card) => card.locator('.toggle').click())
  check(rgb && !lit(rgb), 'after a command typed by hand, Toggle still switches the first light off')
  check(await until((d) => /OnOff: TRUE/.test(d.linux), 30_000), 'and the command typed by hand read the light as on')

  for (const ip of addresses) {
    const pinged = await ping(ip)
    check(pinged.ok, `Linux pings ${ip}: ${pinged.summary}`)
  }

  const commands = await page.evaluate(() => window.demo.commands)
  check(commands.every((c) => c.end !== null), `chip-tool came back to its prompt after each of its ${commands.length} commands`)
  check(errors.length === 0, `no page errors${errors.length ? `: ${errors[0]}` : ''}`)

  if (args.screenshot) await page.screenshot({ path: args.screenshot })
}, async () => {
  const d = await page.evaluate(() => ({
    marks: window.demo.marks,
    commands: window.demo.commands,
    lights: Object.entries(window.demo.lights).map(([id, l]) => `--- ${id}: ${Object.keys(l.steps).join(', ')} ---\n${l.uart.slice(-1200)}`),
    linux: window.demo.linux.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').slice(-2500),
  }))
  return `--- marks ---\n${JSON.stringify(d.marks)}\n--- commands ---\n${JSON.stringify(d.commands)}\n${d.lights.join('\n')}\n--- Linux ---\n${d.linux}`
}, 'Two lights commissioned over Bluetooth LE and WiFi, and controlled over WiFi, by a Linux machine in the same tab.')
