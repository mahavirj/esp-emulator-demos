// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
// SPDX-License-Identifier: Apache-2.0

// Fetch what the demo runs and is not in this repository, each file checked
// against demo.lock.json, and make the Linux guest's disk: Alpine with BlueZ,
// Python and esp_prov. ../common/setup.mjs has the steps and says why the disk
// is made here.
//
//   node setup.mjs            -> .cache/alpine.*.kwsparse.gz, .cache/guest.*.kwsparse.gz
//                                and, for an emulator release, ../common/.cache/pkg/
//   node setup.mjs --update   resolve the Alpine packages again, take the hashes
//                             of what is downloaded and of the emulator's
//                             package, and rewrite the lock files

import { copyFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GUEST_PACKAGES, run, Setup, UNUSED as UNUSED_BY_ALL } from '../common/setup.mjs'
import { bootLinux, DISK_PARTS, HTTP_PORT, UPDATE_DIR, WWW_ROOT } from './linux.mjs'

/**
 * What the packages install and esp_prov over Bluetooth never loads, a fifth
 * of the disk the page downloads: Python's installer, documentation, GUI, test
 * and database modules and East Asian codecs, the Bluetooth library's other
 * platforms, manuals and time zones.
 */
const UNUSED = {
  python: [
    'ensurepip', 'pydoc_data', 'idlelib', 'tkinter', 'turtledemo', 'turtle.py', '__pycache__/turtle.*', 'test', 'lib2to3',
    'sqlite3', 'dbm', 'curses', 'venv',
    ...['_test*', '_xx*', 'xx*', '_ctypes_test*', '_codecs_*', '_sqlite3*', '_tkinter*', '_curses*', '_dbm*', '_gdbm*'].map((m) => `lib-dynload/${m}`),
  ],
  site: ['bleak/backends/winrt', 'bleak/backends/corebluetooth', 'bleak/backends/p4android'],
  root: [...UNUSED_BY_ALL, '/usr/lib/libsqlite3.so*'],
}

/**
 * What the guest runs: what every demo's does (busybox-extras has the HTTP
 * server too), and Python with what esp_prov imports. The `-pyc` packages
 * spare the guest compiling the standard library on its emulated CPU.
 */
const WANTED = [
  ...GUEST_PACKAGES,
  'python3', 'python3-pyc', 'py3-cryptography', 'py3-cryptography-pyc', 'py3-protobuf', 'py3-protobuf-pyc',
  'py3-cffi-pyc', 'py3-cparser-pyc',
]

async function main() {
  const setup = new Setup(dirname(fileURLToPath(import.meta.url)))
  await setup.alpine(WANTED)

  console.log('esp_prov and the Bluetooth client library')
  const files = {}
  for (const [name, entry] of Object.entries(setup.lock.files)) files[name] = await setup.fetch(entry.url, entry)

  const root = await setup.install((stage) => {
    for (const file of Object.values(files)) copyFileSync(file, join(stage, basename(file)))
  })
  const site = await root('python3 -c "import site; print(site.getsitepackages()[0])"')
  await root(`unzip -q -o /mnt/stage/${basename(files.bleak)} -d ${site}`)
  await root(`unzip -q -o /mnt/stage/${basename(files['dbus-fast'])} -d ${site}`)

  // esp_prov finds its protobuf modules beside itself and under $IDF_PATH.
  const prov = '/opt/network_provisioning'
  const protocomm = '/opt/esp-idf/components/protocomm/python'
  await root(`mkdir -p ${prov} ${protocomm}`)
  await root(`unzip -q -o /mnt/stage/${basename(files.network_provisioning)} 'tool/esp_prov/*' 'python/*' -d ${prov}`)
  await root(`cp /mnt/stage/*_pb2.py ${protocomm}/`)
  await root('cat > /usr/local/bin/esp_prov && chmod 755 /usr/local/bin/esp_prov', `#!/bin/sh
# esp_prov of the network_provisioning component (the demo's setup.mjs).
export IDF_PATH=/opt/esp-idf
exec python3 ${prov}/tool/esp_prov/esp_prov.py "$@"
`)
  await root(`python3 -m compileall -q ${site}/bleak ${site}/dbus_fast ${prov} /opt/esp-idf`)

  await root(`cd ${site}/.. && rm -rf ${UNUSED.python.join(' ')}`)
  await root(`cd ${site} && rm -rf ${UNUSED.site.join(' ')}`)
  await root(`rm -rf ${UNUSED.root.join(' ')}`)
  // What is left has to be whole: these are everything esp_prov imports.
  await root('python3 -c "import asyncio, argparse, json, ssl, http.client, hashlib, xml.etree.ElementTree, bleak, dbus_fast, google.protobuf, cryptography.hazmat.primitives.ciphers.aead" && esp_prov --help > /dev/null')

  await root(`mkdir -p ${WWW_ROOT}${UPDATE_DIR}`)
  await root(`echo "the demo's update server, port ${HTTP_PORT}" > ${WWW_ROOT}/index.html`)

  await setup.finish(DISK_PARTS, bootLinux, [
    // Nothing advertises here: esp_prov loads, scans and gives up, which is most of what it reads.
    (vm) => vm.exec('esp_prov', ['--transport', 'ble', '--service_name', 'PROV_NOBODY', '--sec_ver', '2', '--sec2_username', 'x', '--sec2_pwd', 'x', '--ssid', 'x', '--passphrase', 'x'], { user: 'root' }),
  ])
}

run(main)
