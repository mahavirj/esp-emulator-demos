// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
// SPDX-License-Identifier: Apache-2.0

// What the demos' test.mjs share: a demo's page in headless Chromium, served
// from this repository or from a site ../build-site.mjs made, and the checks'
// bookkeeping. A page keeps what a test looks at in `window.demo`, with
// `demo.error` set when the page has failed.

/** The path GitHub Pages serves the site from. */
const PAGES_BASE = '/esp-emulator-demos/'

/**
 * Open a demo's page.
 * @param {(o: object) => Promise<{ server, url: string }>} serve  the demo's, from its serve.mjs
 * @param {object} o
 * @param {number} o.port
 * @param {boolean} [o.headed]  show the browser's window
 * @param {string} [o.site]  test this directory ../build-site.mjs made, served from the path GitHub Pages gives it
 * @param {object} [o.options]  the demo's own options for `serve`
 */
export async function openDemo(serve, { port, headed, site, options = {} }) {
  let chromium, server, url
  try {
    ({ chromium } = await import('playwright'))
  } catch {
    console.error('playwright is not installed: npm ci && npx playwright install chromium')
    process.exit(2)
  }
  try {
    ({ server, url } = await serve({ ...options, port, site, base: site ? PAGES_BASE : '/' }))
  } catch (e) {
    console.error(e.message)
    process.exit(2)
  }

  const browser = await chromium.launch({ headless: !headed })
  const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } })
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
  let failed = null

  return {
    page,
    /** The page's address. */
    url,
    /** What the page threw or logged as an error. */
    errors,

    /** Note one check; the first that fails is the test's result. */
    check(ok, what) {
      console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${what}`)
      if (!ok) failed ??= what
    },

    /**
     * Wait for `fn(demo)` in the page; false on a timeout or a page-side error.
     * @param {Function | string} fn  the function, or its source when it has values of the test in it
     */
    until(fn, timeout) {
      return page.waitForFunction(`(() => { const d = window.demo; if (d.error) throw new Error(d.error); return (${fn})(d) })()`, null, { timeout })
        .then(() => true, (e) => (console.error(`      ${String(e.message).split('\n')[0]}`), false))
    },

    /** `ping` from the Linux guest, twice: whether an answer came, and ping's last line. */
    async ping(ip) {
      const r = await page.evaluate(async (ip) => {
        const r = await window.demo.vm.exec('ping', ['-c', '2', '-W', '5', ip], { user: 'root' })
        return { code: r.exitCode, out: r.stdout }
      }, ip)
      return { ok: r.code === 0, summary: r.out.trim().split('\n').pop() }
    },

    /**
     * Run the test's `steps` and end the process with the result.
     * @param {() => Promise<void>} steps
     * @param {() => Promise<string>} dump  what to print of the page when a check failed
     * @param {string} passed  the line to end with when none did
     */
    async run(steps, dump, passed) {
      try {
        await steps()
      } catch (e) {
        failed ??= String(e.message ?? e)
        console.error(`  FAIL  ${failed}`)
      }
      if (failed) {
        const state = await dump().catch(() => null)
        if (state) console.error(`\n${state}`)
      }
      await browser.close()
      server.close()
      console.log(failed ? '\nFAILED' : `\n${passed}`)
      process.exit(failed ? 1 : 0)
    },
  }
}
