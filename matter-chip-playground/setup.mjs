// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
// SPDX-License-Identifier: Apache-2.0

// Fetch what the demo runs and is not in this repository, each file checked
// against demo.lock.json, and make the Linux guest's disk: Alpine with BlueZ
// and chip-tool, the Matter SDK's controller. ../common/setup.mjs has the
// steps and says why the disk is made here.
//
// chip-tool is taken as built, from its snap for arm64, with the C library and
// the libraries of that snap's base beside it (the guest's own are musl's),
// and fake-ipv6.so, which build-shim.sh builds.
//
//   node setup.mjs            -> .cache/{alpine,guest}.{boot,commission,rest}.kwsparse.gz
//   node setup.mjs --update   resolve the Alpine packages again, take the hashes
//                             of what is downloaded, and rewrite the lock files
//
// Needs unsquashfs, llvm-strip, clang and an LLVM linker (build-shim.sh).

import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GUEST_PACKAGES, run, Setup, UNUSED } from '../common/setup.mjs'
import { bootLinux, DISK_PARTS } from './linux.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))

/** Where chip-tool goes in the guest, with the C library it was built for and fake-ipv6.so. */
const CHIP_DIR = '/opt/chip'
/**
 * chip-tool as the shell runs it. The guest is Alpine, whose C library is
 * musl; chip-tool is a glibc program, so it is started by the glibc loader
 * beside it, with the libraries beside it, and with fake-ipv6.so loaded first.
 */
const CHIP_TOOL_WRAPPER = `#!/bin/sh
# chip-tool of the Matter SDK, with its own C library (the demo's setup.mjs).
exec ${CHIP_DIR}/lib/ld-linux-aarch64.so.1 --library-path ${CHIP_DIR}/lib --preload ${CHIP_DIR}/lib/fake-ipv6.so ${CHIP_DIR}/bin/chip-tool "$@"
`

/** Where chip-tool's libraries are in its snap's base, and which of them it loads. */
const LIB_DIR = 'usr/lib/aarch64-linux-gnu'
const LIBS = [
  'ld-linux-aarch64.so.1', 'libc.so.6', 'libm.so.6', 'libgcc_s.so.1', 'libstdc++.so.6', 'libresolv.so.2',
  'libssl.so.3', 'libcrypto.so.3', 'libz.so.1',
  'libgio-2.0.so.0', 'libgobject-2.0.so.0', 'libglib-2.0.so.0', 'libgmodule-2.0.so.0',
  'libffi.so.8', 'libpcre2-8.so.0', 'libmount.so.1', 'libselinux.so.1', 'libblkid.so.1',
]

/**
 * chip-tool as the guest gets it, in `dir`: `bin/chip-tool` without its
 * debugging information, and `lib/` with the loader, the libraries and
 * fake-ipv6.so.
 * @param {string} snap  chip-tool's snap
 * @param {string} base  the snap of the base it runs on
 */
function chipTool(dir, snap, base) {
  // Beside `dir`, and gone again before the guest sees it: the snap's chip-tool is 150 MB.
  const unpacked = `${dir}.unpacked`
  rmSync(unpacked, { recursive: true, force: true })
  mkdirSync(unpacked, { recursive: true })
  try {
    execFileSync('unsquashfs', ['-q', '-n', '-d', join(unpacked, 'snap'), snap, 'bin/chip-tool'])
    // A library's name is a link to the file with its full version: take both.
    execFileSync('unsquashfs', ['-q', '-n', '-d', join(unpacked, 'base'), base, ...LIBS.map((lib) => `${LIB_DIR}/${lib}*`)])
    mkdirSync(join(dir, 'bin'), { recursive: true })
    mkdirSync(join(dir, 'lib'))
    execFileSync('llvm-strip', ['-o', join(dir, 'bin/chip-tool'), join(unpacked, 'snap/bin/chip-tool')])
    for (const lib of LIBS) copyFileSync(join(unpacked, 'base', LIB_DIR, lib), join(dir, 'lib', lib))
    execFileSync(join(HERE, 'build-shim.sh'), [join(dir, 'lib/fake-ipv6.so')], { stdio: 'inherit' })
  } finally {
    rmSync(unpacked, { recursive: true, force: true })
  }
}

async function main() {
  const setup = new Setup(HERE)
  // chip-tool comes with its own libraries: the guest needs no package beside every demo's.
  await setup.alpine(GUEST_PACKAGES)

  console.log('chip-tool, its libraries and fake-ipv6.so')
  const { snap, base } = setup.lock.chip_tool
  const snapFile = await setup.fetch(snap.url, snap, `chip-tool-${snap.revision}.snap`)
  const baseFile = await setup.fetch(base.url, base, `${base.name}-${base.revision}.snap`)

  const root = await setup.install((stage) => chipTool(join(stage, 'chip'), snapFile, baseFile))
  await root(`mkdir -p ${CHIP_DIR} && cp -r /mnt/stage/chip/bin /mnt/stage/chip/lib ${CHIP_DIR}/ && chmod 755 ${CHIP_DIR}/bin/chip-tool ${CHIP_DIR}/lib/ld-linux-aarch64.so.1`)
  await root('cat > /usr/local/bin/chip-tool && chmod 755 /usr/local/bin/chip-tool', CHIP_TOOL_WRAPPER)
  // It starts, with every library it loads found.
  await root('chip-tool 2>&1 | grep -q "cluster_name command_name"')
  await root(`rm -rf ${UNUSED.join(' ')}`)

  await setup.finish(DISK_PARTS, bootLinux, [
    // Nothing advertises and nothing answers here: chip-tool loads, looks and gives up.
    async (vm) => {
      await vm.exec('chip-tool', ['pairing', 'ble-wifi', '9', 'x', 'x', '20202021', '3840', '--timeout', '8'], { user: 'root' })
      await vm.exec('chip-tool', ['onoff', 'toggle', '9', '1', '--timeout', '3'], { user: 'root' })
    },
  ])
}

run(main)
