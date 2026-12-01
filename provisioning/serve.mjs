// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
// SPDX-License-Identifier: Apache-2.0

// The demo as a set of static files, and a server for them on the loopback
// interface: the page's own files, the emulator's WASM package, the unkernel
// SDK, the guest's two disk images and the firmware. build-site.mjs copies
// the same set into a directory for a static host.
//
//   node serve.mjs [--port 8090] [--chip esp32c3] [--site DIR [--base /path/]]
//
// With --site it serves a directory build-site.mjs made, under --base, as a
// static host with a project path would.

import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const HERE = dirname(fileURLToPath(import.meta.url))

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
}

/**
 * Where the emulator's package is, as the `emulator` entry of demo.lock.json
 * has it: a `dir` of this repository, or the release at `url`, which setup.mjs
 * unpacks under its checksum, so that a changed lock never finds the old one.
 */
export function emulatorPackageDir(emulator = JSON.parse(readFileSync(join(HERE, 'demo.lock.json'), 'utf8')).emulator) {
  if (emulator?.dir && !emulator.url) return join(HERE, emulator.dir)
  if (emulator?.url && !emulator.dir) return join(HERE, '.cache/pkg', emulator.sha256 ?? 'unlocked')
  throw new Error('demo.lock.json: "emulator" has either a "dir" of this repository or the "url" of a release')
}

/** Where each part of the site comes from, and what makes it: `[URL prefix, directory, command]`. */
const SOURCES = [
  ['pkg/', emulatorPackageDir, 'node setup.mjs'],
  ['unkernel/', join(HERE, 'node_modules/unkernel/dist'), 'npm ci'],
  ['xterm/', join(HERE, 'node_modules/xterm'), 'npm ci'],
  ['xterm-fit/', join(HERE, 'node_modules/xterm-addon-fit'), 'npm ci'],
  ['cache/', join(HERE, '.cache'), 'node setup.mjs'],
  ['firmware/', null, "firmware/build.sh, with ESP-IDF's export.sh sourced"],
  ['licenses/esp-emu/', emulatorPackageDir, 'node setup.mjs'],
  ['licenses/unkernel/', join(HERE, 'node_modules/unkernel'), 'npm ci'],
  ['licenses/xterm/', join(HERE, 'node_modules/xterm'), 'npm ci'],
  ['', HERE, ''],
]

/** Every file of the site, by its path under the site's root. Only these are served or copied. */
const PATHS = [
  'index.html', 'main.js', 'emu-worker.js', 'linux.mjs', 'ble-central.mjs', 'frames.mjs',
  'pkg/esp_emu.js', 'pkg/esp_emu_bg.wasm',
  // What unkernel's browser entry loads for a guest with no display, sound or GL.
  'unkernel/web.mjs', 'unkernel/_chunks/core.mjs', 'unkernel/unkernel.wasm',
  'xterm/lib/xterm.js', 'xterm/css/xterm.css', 'xterm-fit/lib/xterm-addon-fit.js',
  'cache/alpine.erofs', 'cache/guest.kwsparse.gz',
  // What a host of the site passes on with the binaries: their licences, and what the guest's disk was made of.
  'licenses/esp-emu/LICENSE', 'licenses/unkernel/LICENSE', 'licenses/unkernel/LICENSE-MIT', 'licenses/unkernel/THIRD-PARTY.md',
  'licenses/xterm/LICENSE',
  'demo.lock.json',
]

/**
 * The site: path under its root -> the file there, for `chip`'s firmware as
 * firmware/build.sh left it.
 * @returns {Map<string, string>}
 */
export function siteFiles({ chip = 'esp32c3' } = {}) {
  const firmware = join(HERE, '.cache/firmware', chip)
  const manifest = join(firmware, 'firmware.json')
  const files = new Map([['firmware/firmware.json', manifest]])
  for (const path of PATHS) {
    const [prefix, dir] = SOURCES.find(([p]) => path.startsWith(p))
    files.set(path, join(typeof dir === 'function' ? dir() : dir, path.slice(prefix.length)))
  }
  if (existsSync(manifest)) {
    const { flash, elfs = [], update } = JSON.parse(readFileSync(manifest, 'utf8'))
    for (const name of [flash, ...elfs, update].filter(Boolean)) files.set(`firmware/${basename(name)}`, join(firmware, basename(name)))
  }
  return files
}

/** The files of a site that are not there yet, each with the command that makes it; throws when there are any. */
export function requireFiles(files) {
  const missing = [...files].filter(([, file]) => !existsSync(file))
    .map(([path, file]) => `missing ${file}\n  ${SOURCES.find(([p]) => path.startsWith(p))[2] || 'part of this directory'}`)
  if (missing.length) throw new Error(missing.join('\n'))
}

/** The file build-site.mjs leaves in a directory it made, and may therefore replace. */
export const SITE_MARK = '.esp-emulator-demo-site'

/** A directory build-site.mjs made, as the same kind of map. */
function builtSite(dir) {
  const root = resolve(dir)
  if (!existsSync(join(root, SITE_MARK))) throw new Error(`${dir} is not a site build-site.mjs made`)
  const files = new Map()
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) files.set(relative(root, join(entry.parentPath, entry.name)).split(sep).join('/'), join(entry.parentPath, entry.name))
  }
  return files
}

function sendFile(req, res, file) {
  let size
  try {
    const st = statSync(file)
    if (!st.isFile()) throw new Error('not a file')
    size = st.size
  } catch {
    res.writeHead(404).end('not found')
    return
  }
  const headers = {
    'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
  }
  // unkernel reads the distro image lazily, a range at a time.
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '')
  if (range && (range[1] || range[2])) {
    const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]))
    const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1
    if (start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end()
      return
    }
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 })
    return sendBody(req, res, file, { start, end })
  }
  res.writeHead(200, { ...headers, 'Content-Length': size })
  sendBody(req, res, file)
}

function sendBody(req, res, file, range) {
  if (req.method === 'HEAD') return res.end()
  // The file can go away under a request: setup.mjs and build.sh replace what is served.
  createReadStream(file, range).on('error', () => res.destroy()).pipe(res)
}

/**
 * Serve the demo at `base`. Resolves with the server once it listens; rejects
 * when a piece it needs has not been built or fetched.
 */
export async function serve({ port = 8090, chip, site, base = '/' } = {}) {
  if (site && chip) throw new Error('--chip chooses the firmware build-site.mjs copies; a built site has one already')
  const files = site ? builtSite(site) : siteFiles({ chip })
  requireFiles(files)
  if (!base.startsWith('/') || !base.endsWith('/')) throw new Error(`--base ${base}: it starts and ends with a slash`)

  // Filled in once the port is known: 0 asks the system for one.
  const hosts = new Set()
  const server = createServer((req, res) => {
    // A page of another site that resolves its own name to this address has that name here.
    if (!hosts.has(req.headers.host)) return res.writeHead(403).end('forbidden')
    if (req.method !== 'GET' && req.method !== 'HEAD') return res.writeHead(405).end('method not allowed')
    let path
    try {
      path = decodeURIComponent(new URL(req.url, 'http://x').pathname)
    } catch {
      return res.writeHead(400).end('bad request')
    }
    if (!path.startsWith(base)) return res.writeHead(404).end('not found')
    const file = files.get(path.slice(base.length) || 'index.html')
    if (!file) return res.writeHead(404).end('not found')
    sendFile(req, res, file)
  })
  return new Promise((ok, fail) => {
    server.once('error', fail)
    server.listen(port, '127.0.0.1', () => {
      const bound = server.address().port
      // A browser leaves the default port out of the header.
      for (const name of ['127.0.0.1', 'localhost']) hosts.add(bound === 80 ? name : `${name}:${bound}`)
      ok(server)
    })
  })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { port: { type: 'string', default: '8090' }, chip: { type: 'string' }, site: { type: 'string' }, base: { type: 'string' } } })
    const server = await serve({ ...values, port: Number(values.port) })
    console.log(`http://127.0.0.1:${server.address().port}${values.base ?? '/'}`)
  } catch (e) {
    console.error(e.message)
    process.exit(2)
  }
}
