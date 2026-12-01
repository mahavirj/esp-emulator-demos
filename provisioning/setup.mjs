// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
// SPDX-License-Identifier: Apache-2.0

// Fetch what the demo runs and is not in this repository, each file checked
// against demo.lock.json: the emulator's WebAssembly package, and the Linux
// guest. The guest's only NIC is the link to the emulated chip, so nothing can
// be installed from inside it: what it needs is installed here, once, into a
// data disk the page then boots from, kept as one compressed file.
//
//   node setup.mjs            -> .cache/alpine.erofs, .cache/guest.kwsparse.gz
//                                and, for an emulator release, .cache/pkg/
//   node setup.mjs --update   resolve the Alpine packages again, take the hashes
//                             of what is downloaded and of the emulator's
//                             package, and rewrite demo.lock.json
//
// A released Alpine branch replaces a package file when it updates it, so a
// locked file can be gone from the mirror: --update then, and review the diff.

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { gzipSync } from 'node:zlib'
import { bundledBoot, bundledKernelUrl, CowDisk, createKernel, fetchDistro, nodeFs, readKwsparse, SparseBase } from 'unkernel'
import { HTTP_PORT, rootShell, UPDATE_DIR, WWW_ROOT } from './linux.mjs'
import { emulatorPackageDir } from './serve.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const CACHE = join(HERE, '.cache')
const DOWNLOADS = join(CACHE, 'downloads')
const LOCK = join(HERE, 'demo.lock.json')
const DISTRO = join(CACHE, 'alpine.erofs')
const DISK = join(CACHE, 'guest.kwsparse.gz')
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
  root: ['/usr/share/doc', '/usr/share/man', '/usr/share/zoneinfo', '/usr/lib/libsqlite3.so*', '/var/cache/apk/*'],
}

/** What the page takes of the emulator's package. */
const PKG_FILES = ['esp_emu.js', 'esp_emu_bg.wasm', 'LICENSE']

/**
 * What the guest runs: BlueZ on D-Bus, Python with what esp_prov imports, the
 * DHCP and HTTP servers (busybox-extras), ethtool. The `-pyc` packages spare
 * the guest compiling the standard library on its emulated CPU.
 */
const WANTED = [
  'bluez', 'dbus', 'busybox-extras', 'ethtool',
  'python3', 'python3-pyc', 'py3-cryptography', 'py3-cryptography-pyc', 'py3-protobuf', 'py3-protobuf-pyc',
  'py3-cffi-pyc', 'py3-cparser-pyc',
]

function options() {
  try {
    return parseArgs({ options: { update: { type: 'boolean' } } }).values
  } catch (e) {
    console.error(`setup: ${e.message}`)
    process.exit(2)
  }
}
const { update } = options()
const lock = JSON.parse(readFileSync(LOCK, 'utf8'))
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

/** Where the download cache keeps `url`. */
const downloaded = (url) => join(DOWNLOADS, basename(new URL(url).pathname))

/**
 * The bytes of `url`, from the download cache when the cached file has the
 * locked hash. With --update the hash downloaded is the one recorded.
 */
async function fetchLocked(url, entry) {
  const file = downloaded(url)
  // The names go into commands the guest's shell runs.
  if (!/^[\w.+-]+$/.test(basename(file))) throw new Error(`${url}: not a file name this script takes`)
  if (existsSync(file) && entry.sha256 && sha256(readFileSync(file)) === entry.sha256) return file
  console.log(`  ${basename(file)}`)
  const res = await fetch(url, { redirect: 'follow' })
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}${update ? '' : ' (if the mirror replaced it: node setup.mjs --update)'}`)
  const bytes = Buffer.from(await res.arrayBuffer())
  const got = sha256(bytes)
  if (update) entry.sha256 = got
  else if (got !== entry.sha256) throw new Error(`${url}: SHA-256 is ${got}, demo.lock.json has ${entry.sha256}`)
  writeFileSync(file, bytes)
  return file
}

/** Resolve WANTED and its dependencies against the branch's package indexes. */
async function resolvePackages(installed) {
  const { mirror, release, arch, repos } = lock.alpine
  const packages = new Map()
  const providers = new Map()
  const bare = (dep) => dep.replace(/[<>=~].*$/, '')
  for (const repo of repos) {
    const res = await fetch(`${mirror}/v${release}/${repo}/${arch}/APKINDEX.tar.gz`)
    if (!res.ok) throw new Error(`APKINDEX of ${repo}: HTTP ${res.status}`)
    const index = execFileSync('tar', ['-xzO', 'APKINDEX'], { input: Buffer.from(await res.arrayBuffer()), maxBuffer: 256 << 20 }).toString()
    // One paragraph a package: P name, V version, D depends, p provides.
    for (const para of index.split('\n\n')) {
      const field = (k) => para.match(new RegExp(`^${k}:(.*)$`, 'm'))?.[1] ?? ''
      const name = field('P')
      if (!name || packages.has(name)) continue
      const pkg = { name, repo, file: `${name}-${field('V')}.apk`, depends: field('D').split(' ').filter(Boolean) }
      packages.set(name, pkg)
      for (const p of field('p').split(' ').filter(Boolean)) if (!providers.has(bare(p))) providers.set(bare(p), pkg)
    }
  }
  const chosen = new Map()
  const want = (dep) => {
    if (dep.startsWith('!')) return
    const pkg = packages.get(bare(dep)) ?? providers.get(bare(dep))
    if (!pkg) throw new Error(`no package provides ${dep}`)
    if (installed.has(pkg.name) || chosen.has(pkg.name)) return
    chosen.set(pkg.name, pkg)
    pkg.depends.forEach(want)
  }
  WANTED.forEach(want)
  return [...chosen.values()].map(({ repo, file }) => ({ repo, file })).sort((a, b) => a.file.localeCompare(b.file))
}

async function guest(options) {
  const vm = await createKernel(options)
  const root = rootShell(vm)
  const poweroff = async () => {
    await vm.sync()
    vm.write('poweroff\n')
    await vm.exited
  }
  return { root, poweroff }
}

/**
 * The emulator's package, where emulatorPackageDir() says it is: a copy kept
 * in this repository is checked against the lock, a release is downloaded and
 * unpacked.
 */
async function emulatorPackage() {
  const entry = lock.emulator
  // Says so when the entry names neither or both.
  emulatorPackageDir(entry)
  if (entry.url) {
    console.log('Emulator package')
    const archive = await fetchLocked(entry.url, entry)
    const top = basename(archive).replace(/\.tar\.gz$/, '')
    const dir = emulatorPackageDir(entry)
    // One release at a time: an older one would only take room.
    rmSync(join(CACHE, 'pkg'), { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })
    for (const name of PKG_FILES) {
      writeFileSync(join(dir, name), execFileSync('tar', ['-xzO', '-f', archive, `${top}/www/pkg/${name}`], { maxBuffer: 256 << 20 }))
    }
  } else {
    const dir = emulatorPackageDir(entry)
    console.log(`Emulator package in ${entry.dir}`)
    entry.files ??= {}
    for (const name of PKG_FILES) {
      const got = sha256(readFileSync(join(dir, name)))
      if (update) entry.files[name] = got
      else if (got !== entry.files[name]) {
        throw new Error(`${entry.dir}/${name}: SHA-256 is ${got}, demo.lock.json has ${entry.files[name] ?? 'none: node setup.mjs --update records it'}`)
      }
    }
  }
  // The page hands the WiFi link to the guest with this export.
  if (!readFileSync(join(emulatorPackageDir(entry), PKG_FILES[0])).includes('wifi_set_host_link')) {
    throw new Error('this emulator package has no wifi_set_host_link: the demo needs one newer than release 1.3.0')
  }
}

async function main() {
  mkdirSync(DOWNLOADS, { recursive: true })
  await emulatorPackage()

  console.log('Alpine image (unkernel checks it against its release)')
  const distro = await fetchDistro('alpine')
  const image = readFileSync(distro)
  if (update) lock.alpine.image = { sha256: sha256(image) }
  else if (sha256(image) !== lock.alpine.image.sha256) {
    throw new Error(`the Alpine image of this unkernel is ${sha256(image)}, demo.lock.json has ${lock.alpine.image.sha256}: node setup.mjs --update`)
  }

  if (update) {
    // The image says which release it is and what it already carries.
    const probe = await guest({ distro })
    lock.alpine.release = (await probe.root('cat /etc/alpine-release')).split('.').slice(0, 2).join('.')
    lock.alpine.arch = await probe.root('apk --print-arch')
    const installed = new Set((await probe.root('apk info')).split('\n').filter(Boolean))
    await probe.poweroff()
    const before = new Map(lock.alpine.packages.map((p) => [p.file, p.sha256]))
    lock.alpine.packages = (await resolvePackages(installed)).map((p) => ({ ...p, sha256: before.get(p.file) }))
  }

  console.log(`Alpine v${lock.alpine.release} ${lock.alpine.arch}: ${lock.alpine.packages.length} packages`)
  const { mirror, release, arch } = lock.alpine
  const apks = []
  for (const pkg of lock.alpine.packages) apks.push(await fetchLocked(`${mirror}/v${release}/${pkg.repo}/${arch}/${pkg.file}`, pkg))

  console.log('esp_prov and the Bluetooth client library')
  const files = {}
  for (const [name, entry] of Object.entries(lock.files)) files[name] = await fetchLocked(entry.url, entry)

  // Only what the lock names goes in front of the guest.
  const stage = join(CACHE, 'stage')
  rmSync(stage, { recursive: true, force: true })
  mkdirSync(join(stage, 'apks'), { recursive: true })
  for (const file of apks) copyFileSync(file, join(stage, 'apks', basename(file)))
  for (const file of Object.values(files)) copyFileSync(file, join(stage, basename(file)))

  console.log('Installing into the guest disk')
  // The kernel carries an empty data disk; the guest's writes to it stay in memory.
  const kernel = await WebAssembly.compile(readFileSync(fileURLToPath(bundledKernelUrl)))
  const template = bundledBoot(kernel).datadisk
  if (!template) throw new Error('the kernel of this unkernel carries no data disk to start from')
  const disk = new CowDisk(SparseBase.fromKwsparse(await readKwsparse(template)))
  const { root, poweroff } = await guest({ distro, disks: [disk], mounts: { '/mnt/stage': nodeFs(stage) } })

  // apk checks each package's signature against the keys in the image.
  await root('apk add --no-network /mnt/stage/apks/*.apk')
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

  await root(`mkdir -p ${WWW_ROOT}${UPDATE_DIR} /var/lib && touch /var/lib/udhcpd.leases`)
  await root(`echo "the demo's update server, port ${HTTP_PORT}" > ${WWW_ROOT}/index.html`)
  // Blocks of removed files are data on the disk until the file system gives them back.
  await root('sync && fstrim /data')
  await poweroff()
  const { parts } = await disk.exportParts()
  // The image, the disk made on it and the lock that describes the disk
  // replace the ones before only once the disk is whole.
  writeFileSync(`${DISK}.tmp`, gzipSync(Buffer.from(await new Blob(parts).arrayBuffer()), { level: 9 }))
  writeFileSync(`${DISTRO}.tmp`, image)
  renameSync(`${DISTRO}.tmp`, DISTRO)
  renameSync(`${DISK}.tmp`, DISK)
  if (update) writeFileSync(LOCK, JSON.stringify(lock, null, 2) + '\n')
  rmSync(stage, { recursive: true, force: true })

  const locked = new Set([...apks, ...Object.values(files)])
  if (lock.emulator.url) locked.add(downloaded(lock.emulator.url))
  for (const stale of readdirSync(DOWNLOADS)) if (!locked.has(join(DOWNLOADS, stale))) rmSync(join(DOWNLOADS, stale))
  console.log(`Ready: ${DISK}`)
}

main().then(() => process.exit(0), (e) => {
  console.error(`setup: ${e.message}`)
  process.exit(1)
})
