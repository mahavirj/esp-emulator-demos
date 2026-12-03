// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
// SPDX-License-Identifier: Apache-2.0

// The demos as a set of static files, and a server for them on the loopback
// interface. A site has the start page, a directory `common/` with what the
// demos share (the emulator's WASM package, the unkernel SDK, xterm and the
// modules of this directory) and a directory for each demo, which the demo's
// serve.mjs lists. ../build-site.mjs copies the same set into a directory for
// a static host.

import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, extname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const MODULES = join(ROOT, 'node_modules')
/** The emulator's package: which one, and its checksums. */
export const EMULATOR_LOCK = join(HERE, 'emulator.lock.json')

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
}

/**
 * Where the emulator's package is, as emulator.lock.json has it: a `dir` of
 * this directory, or the release at `url`, which a demo's setup.mjs unpacks
 * under its checksum, so that a changed lock never finds the old one.
 */
export function emulatorPackageDir(emulator = JSON.parse(readFileSync(EMULATOR_LOCK, 'utf8'))) {
  if (emulator?.dir && !emulator.url) return join(HERE, emulator.dir)
  if (emulator?.url && !emulator.dir) return join(HERE, '.cache/pkg', emulator.sha256 ?? 'unlocked')
  throw new Error('emulator.lock.json has either a "dir" of common/ or the "url" of a release')
}

/** The command that makes a source file of a site, for the message when the file is not there. */
const madeBy = new Map()

/**
 * Files of a site: each of `paths`, under `under`, from the first of `sources`
 * whose prefix the path starts with.
 * @param {string} under  the directory of the site, with its slash, or ''
 * @param {[prefix: string, dir: string | (() => string), command: string][]} sources  where a part of the directory comes from, and what makes it
 * @param {string[]} paths
 * @returns {Map<string, string>} path under the site's root -> the file there
 */
export function filesUnder(under, sources, paths) {
  const files = new Map()
  for (const path of paths) {
    const [prefix, dir, command] = sources.find(([p]) => path.startsWith(p))
    const file = join(typeof dir === 'function' ? dir() : dir, path.slice(prefix.length))
    files.set(under + path, file)
    madeBy.set(file, command)
  }
  return files
}

const SOURCES = [
  ['pkg/', emulatorPackageDir, "a demo's setup.mjs"],
  ['unkernel/', join(MODULES, 'unkernel/dist'), 'npm ci'],
  ['xterm/', join(MODULES, 'xterm'), 'npm ci'],
  ['xterm-fit/', join(MODULES, 'xterm-addon-fit'), 'npm ci'],
  ['licenses/esp-emu/', emulatorPackageDir, "a demo's setup.mjs"],
  ['licenses/unkernel/', join(MODULES, 'unkernel'), 'npm ci'],
  ['licenses/xterm/', join(MODULES, 'xterm'), 'npm ci'],
  ['', HERE, ''],
]

const PATHS = [
  'page.mjs', 'emu-worker.js', 'linux.mjs', 'guest-disk.mjs', 'ble-central.mjs', 'frames.mjs',
  'pkg/esp_emu.js', 'pkg/esp_emu_bg.wasm',
  // What unkernel's browser entry loads for a guest with no display, sound or GL.
  'unkernel/web.mjs', 'unkernel/_chunks/core.mjs', 'unkernel/unkernel.wasm',
  'xterm/lib/xterm.js', 'xterm/css/xterm.css', 'xterm-fit/lib/xterm-addon-fit.js',
  // What a host of the site passes on with the binaries: their licences, and which emulator it is.
  'licenses/esp-emu/LICENSE', 'licenses/unkernel/LICENSE', 'licenses/unkernel/LICENSE-MIT', 'licenses/unkernel/THIRD-PARTY.md',
  'licenses/xterm/LICENSE',
  'emulator.lock.json',
]

/**
 * A site with the demos given: the start page, what the demos share, and each
 * demo's own files. Only these are served or copied.
 * @param {...Map<string, string>} demos  each as its serve.mjs lists it
 */
export function siteOf(...demos) {
  return new Map([['index.html', join(ROOT, 'index.html')], ...filesUnder('common/', SOURCES, PATHS), ...demos.flatMap((files) => [...files])])
}

/** The files of a site that are not there yet, each with the command that makes it; throws when there are any. */
export function requireFiles(files) {
  const missing = [...files.values()].filter((file) => !existsSync(file))
    .map((file) => `missing ${file}\n  ${madeBy.get(file) || 'part of this repository'}`)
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
  res.writeHead(200, {
    'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream',
    'Content-Length': size,
    'Cache-Control': 'no-store',
  })
  if (req.method === 'HEAD') return res.end()
  // The file can go away under a request: setup.mjs and build.sh replace what is served.
  createReadStream(file).on('error', () => res.destroy()).pipe(res)
}

/**
 * Serve `files` at `base`. Resolves with the server once it listens; rejects
 * when a piece it needs has not been built or fetched.
 */
async function serveFiles({ port, files, base }) {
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
    path = path.slice(base.length)
    const file = files.get(path === '' || path.endsWith('/') ? `${path}index.html` : path)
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

/**
 * Serve the demo `name`: from this repository, with the files `demoFiles()`
 * lists, or from `site`, a directory build-site.mjs made, under `base`, as a
 * static host with a project path would.
 * @returns {Promise<{ server: import('node:http').Server, url: string }>} `url` is the demo's page
 */
export async function serveDemo(name, demoFiles, { port, site, base = '/' } = {}) {
  const server = await serveFiles({ port, base, files: site ? builtSite(site) : siteOf(demoFiles()) })
  return { server, url: `http://127.0.0.1:${server.address().port}${base}${name}/` }
}

/**
 * A demo's `node serve.mjs [--port N] [--site DIR [--base /path/]]`, with the
 * demo's own `options` beside those (as parseArgs takes them).
 * @param {(o: object) => Promise<{ url: string }>} serve  the demo's, which takes the options as parsed
 */
export async function serveCommand(serve, defaultPort, options = {}) {
  try {
    const { values } = parseArgs({ options: { port: { type: 'string', default: String(defaultPort) }, site: { type: 'string' }, base: { type: 'string' }, ...options } })
    const { url } = await serve({ ...values, port: Number(values.port) })
    console.log(url)
  } catch (e) {
    console.error(e.message)
    process.exit(2)
  }
}
