// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
// SPDX-License-Identifier: Apache-2.0

// The demo's files on a site (../common/site.mjs), and a server for it on the
// loopback interface: the page's own files, the guest's two disk images and
// the firmware.
//
//   node serve.mjs [--port 8090] [--chip esp32c3] [--site DIR [--base /path/]]
//
// With --site it serves a directory ../build-site.mjs made, under --base, as
// a static host with a project path would.

import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DISKS, diskPartFile } from '../common/guest-disk.mjs'
import { filesUnder, serveCommand, serveDemo } from '../common/site.mjs'
import { DISK_PARTS } from './linux.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
/** The demo's directory on a site. */
const NAME = 'provisioning'

const PATHS = [
  'index.html', 'main.js', 'linux.mjs',
  ...DISKS.flatMap((disk) => DISK_PARTS.map((part) => `cache/${diskPartFile(disk, part)}`)),
  // What the guest's disk was made of.
  'demo.lock.json',
]

/**
 * The demo's files on a site, for `chip`'s firmware as firmware/build.sh left it.
 * @returns {Map<string, string>} path under the site's root -> the file there
 */
export function siteFiles({ chip = 'esp32c3' } = {}) {
  const firmware = join(HERE, '.cache/firmware', chip)
  const manifest = join(firmware, 'firmware.json')
  const names = ['firmware.json']
  if (existsSync(manifest)) {
    const { flash, elfs = [], update } = JSON.parse(readFileSync(manifest, 'utf8'))
    names.push(...[flash, ...elfs, update].filter(Boolean).map((name) => basename(name)))
  }
  // Where each part of the demo's directory comes from, and what makes it.
  const sources = [
    ['cache/', join(HERE, '.cache'), 'node setup.mjs'],
    ['firmware/', firmware, "firmware/build.sh, with ESP-IDF's export.sh sourced"],
    ['', HERE, ''],
  ]
  return filesUnder(`${NAME}/`, sources, [...PATHS, ...names.map((name) => `firmware/${name}`)])
}

/** Serve the demo; see serveDemo of ../common/site.mjs. */
export function serve({ chip, ...options } = {}) {
  if (options.site && chip) throw new Error('--chip chooses the firmware build-site.mjs copies; a built site has one already')
  return serveDemo(NAME, () => siteFiles({ chip }), options)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await serveCommand(serve, 8090, { chip: { type: 'string' } })
