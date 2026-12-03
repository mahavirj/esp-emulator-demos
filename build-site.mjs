// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
// SPDX-License-Identifier: Apache-2.0

// Copy the demos into a directory any static host can serve from any path,
// GitHub Pages among them: nothing in it runs on a server.
//
//   node build-site.mjs OUT [--chip esp32c3]
//
// OUT is replaced whole when it is a site this script made before, and
// refused when it holds anything else. --chip is the provisioning demo's.
//
// Everything OUT holds has to be there first: npm ci, and each demo's
// setup.mjs and firmware. See the demos' READMEs.

import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { requireFiles, SITE_MARK, siteOf } from './common/site.mjs'
import { siteFiles as matterChipPlayground } from './matter-chip-playground/serve.mjs'
import { siteFiles as provisioning } from './provisioning/serve.mjs'

try {
  const { values, positionals: [out] } = parseArgs({ allowPositionals: true, options: { chip: { type: 'string' } } })
  if (!out) throw new Error('usage: node build-site.mjs OUT [--chip esp32c3]')
  const files = siteOf(provisioning(values), matterChipPlayground())
  requireFiles(files)
  // Anything else that is there is not this script's to delete.
  if (existsSync(out) && readdirSync(out).length && !existsSync(join(out, SITE_MARK))) throw new Error(`${out} is not empty and not a site this script made`)
  // Built beside OUT and moved there once it is whole: a build cut short leaves OUT as it was.
  const building = `${out.replace(/\/+$/, '')}.building`
  rmSync(building, { recursive: true, force: true })
  let bytes = 0
  for (const [path, file] of files) {
    mkdirSync(dirname(join(building, path)), { recursive: true })
    copyFileSync(file, join(building, path))
    bytes += statSync(file).size
  }
  writeFileSync(join(building, SITE_MARK), '')
  // GitHub Pages runs a site through Jekyll, which leaves out paths that start with an underscore.
  writeFileSync(join(building, '.nojekyll'), '')
  rmSync(out, { recursive: true, force: true })
  renameSync(building, out)
  console.log(`${out}: ${files.size} files, ${(bytes / (1 << 20)).toFixed(0)} MiB`)
} catch (e) {
  console.error(e.message)
  process.exit(2)
}
