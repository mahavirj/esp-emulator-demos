// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
// SPDX-License-Identifier: Apache-2.0

// The demo's files on a site (../common/site.mjs), and a server for it on the
// loopback interface: the page's own files, the guest's two disk images and
// the lights' firmware.
//
//   node serve.mjs [--port 8092] [--site DIR [--base /path/]]
//
// With --site it serves a directory ../build-site.mjs made, under --base, as
// a static host with a project path would.

import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DISKS, diskPartFile } from '../common/guest-disk.mjs'
import { filesUnder, serveCommand, serveDemo } from '../common/site.mjs'
import { firmwareFiles, LIGHTS } from './lights.mjs'
import { DISK_PARTS } from './linux.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
/** The demo's directory on a site. */
const NAME = 'matter-chip-playground'

/** Where each part of the demo's directory comes from, and what makes it. */
const SOURCES = [
  ['cache/', join(HERE, '.cache'), 'node setup.mjs'],
  ['', HERE, ''],
]

const PATHS = [
  'index.html', 'main.js', 'lights.mjs', 'linux.mjs', 'air.mjs', 'matter.mjs',
  ...LIGHTS.flatMap(firmwareFiles),
  ...DISKS.flatMap((disk) => DISK_PARTS.map((part) => `cache/${diskPartFile(disk, part)}`)),
  // What the guest's disk was made of, and where the firmware is from.
  'demo.lock.json', 'firmware/README.md',
]

/**
 * The demo's files on a site.
 * @returns {Map<string, string>} path under the site's root -> the file there
 */
export const siteFiles = () => filesUnder(`${NAME}/`, SOURCES, PATHS)

/** Serve the demo; see serveDemo of ../common/site.mjs. */
export const serve = (options) => serveDemo(NAME, siteFiles, options)

if (process.argv[1] === fileURLToPath(import.meta.url)) await serveCommand(serve, 8092)
