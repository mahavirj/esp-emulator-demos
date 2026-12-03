// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
// SPDX-License-Identifier: Apache-2.0

// What the demos' setup.mjs share. Each fetches what its demo runs and is not
// in this repository, every file checked against the demo's demo.lock.json,
// and makes the Linux guest's disk. The guest's only NIC is the link to the
// emulated chips, so nothing can be installed from inside it: what it needs is
// installed here, once, into a data disk the page then boots from. That disk
// and the Alpine image are kept as compressed files, one for each part of
// guest-disk.mjs: each is cut by when the guest reads it.
//
// A released Alpine branch replaces a package file when it updates it, so a
// locked file can be gone from the mirror: `node setup.mjs --update` then, and
// review the diff.

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { gzipSync } from 'node:zlib'
import { bundledBoot, bundledKernelUrl, CowDisk, createKernel, decodeKwsparse, FakeGattCentral, fetchDistro, kwsparseHeader, nodeFs, readKwsparse, SparseBase, VirtualLeController } from 'unkernel'
import { BLOCK, DISKS, diskPartFile } from './guest-disk.mjs'
import { rootShell } from './linux.mjs'
import { EMULATOR_LOCK, emulatorPackageDir } from './site.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
/**
 * What the guest of linux.mjs runs: BlueZ on D-Bus, the DHCP server
 * (busybox-extras), ethtool. A demo adds its own packages to these.
 */
export const GUEST_PACKAGES = ['bluez', 'dbus', 'busybox-extras', 'ethtool']
/** What the packages install and no demo reads: documentation, time zones, apk's cache. */
export const UNUSED = ['/usr/share/doc', '/usr/share/man', '/usr/share/zoneinfo', '/var/cache/apk/*']

/** What the page takes of the emulator's package. */
const PKG_FILES = ['esp_emu.js', 'esp_emu_bg.wasm', 'LICENSE']

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

/**
 * The bytes of `url` as the file `name` of `downloads`, from there when the
 * file has the locked hash. With `update` the hash downloaded is the one
 * recorded.
 */
async function fetchLocked(downloads, update, url, entry, name = basename(new URL(url).pathname)) {
  const file = join(downloads, name)
  // The names go into commands the guest's shell runs.
  if (!/^[\w.+-]+$/.test(name)) throw new Error(`${url}: not a file name this script takes`)
  if (existsSync(file) && entry.sha256 && sha256(readFileSync(file)) === entry.sha256) return file
  console.log(`  ${name}`)
  const res = await fetch(url, { redirect: 'follow' })
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}${update ? '' : ' (if the mirror replaced it: node setup.mjs --update)'}`)
  const bytes = Buffer.from(await res.arrayBuffer())
  const got = sha256(bytes)
  if (update) entry.sha256 = got
  else if (got !== entry.sha256) throw new Error(`${url}: SHA-256 is ${got}, the lock has ${entry.sha256}`)
  mkdirSync(downloads, { recursive: true })
  writeFileSync(file, bytes)
  return file
}

/**
 * Resolve `wanted` and its dependencies against the branch's package indexes.
 * @param {Map<string, string>} installed  what the image carries, name -> version
 */
async function resolvePackages({ mirror, release, arch, repos }, wanted, installed) {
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
      const pkg = { name, repo, version: field('V'), depends: field('D').split(' ').filter(Boolean) }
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
    // A package built with one the image carries (busybox-extras, with busybox)
    // names its exact version. When the branch has moved on from the image's,
    // the one to take is the image's version, which the mirror keeps.
    for (const dep of pkg.depends) {
      const [, built, version] = dep.match(/^([^<>=~!]+)=(.+)$/) ?? []
      if (version === pkg.version && installed.has(built) && installed.get(built) !== version) pkg.version = installed.get(built)
    }
    chosen.set(pkg.name, pkg)
    pkg.depends.forEach(want)
  }
  wanted.forEach(want)
  return [...chosen.values()].map(({ name, repo, version }) => ({ repo, file: `${name}-${version}.apk` })).sort((a, b) => a.file.localeCompare(b.file))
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
 * in this repository is checked against emulator.lock.json, a release is
 * downloaded and unpacked.
 * @returns {Promise<object>} the lock's entry, with the checksums found when `update`
 */
async function emulatorPackage(update) {
  const entry = JSON.parse(readFileSync(EMULATOR_LOCK, 'utf8'))
  // Says so when the entry names neither or both.
  let dir = emulatorPackageDir(entry)
  if (entry.url) {
    console.log('Emulator package')
    const archive = await fetchLocked(join(HERE, '.cache/downloads'), update, entry.url, entry)
    // Under the checksum, which --update may just have found.
    dir = emulatorPackageDir(entry)
    // Another demo's setup.mjs may have unpacked this release already.
    if (!existsSync(dir)) {
      const top = basename(archive).replace(/\.tar\.gz$/, '')
      // One release at a time: an older one, and its archive, would only take room.
      rmSync(join(HERE, '.cache/pkg'), { recursive: true, force: true })
      for (const other of readdirSync(dirname(archive))) if (other !== basename(archive)) rmSync(join(dirname(archive), other))
      // Unpacked beside its place and moved there once whole.
      const unpacking = `${dir}.unpacking`
      mkdirSync(unpacking, { recursive: true })
      for (const name of PKG_FILES) {
        writeFileSync(join(unpacking, name), execFileSync('tar', ['-xzO', '-f', archive, `${top}/www/pkg/${name}`], { maxBuffer: 256 << 20 }))
      }
      renameSync(unpacking, dir)
    }
  } else {
    console.log(`Emulator package in common/${entry.dir}`)
    entry.files ??= {}
    for (const name of PKG_FILES) {
      const got = sha256(readFileSync(join(dir, name)))
      if (update) entry.files[name] = got
      else if (got !== entry.files[name]) {
        throw new Error(`common/${entry.dir}/${name}: SHA-256 is ${got}, emulator.lock.json has ${entry.files[name] ?? 'none: node setup.mjs --update records it'}`)
      }
    }
  }
  // The pages hand the WiFi link to the guest with this export.
  if (!readFileSync(join(dir, PKG_FILES[0])).includes('wifi_set_host_link')) {
    throw new Error('this emulator package has no wifi_set_host_link: the demos need one newer than release 1.3.0')
  }
  return entry
}

/**
 * One run of a demo's setup.mjs, for the demo in the directory `here`: its
 * `.cache/`, its demo.lock.json (`lock`), and `update`, whether the run was
 * asked to rewrite the lock (`--update`). The demo calls the steps in the
 * order they are in here.
 */
export class Setup {
  #cache
  #downloads
  #stage
  #lockFile
  /** Every download the lock names, which are the ones the cache keeps. */
  #locked = []
  /** The emulator's entry of emulator.lock.json, as this run found the package. */
  #emulator
  /** The Alpine image: its file, and its bytes. */
  #distro
  #image
  /** The Alpine packages of the lock, downloaded. */
  #apks = []
  /** The guest of install(): its data disk, its root shell, and its end. */
  #installing

  constructor(here) {
    this.#cache = join(here, '.cache')
    this.#downloads = join(this.#cache, 'downloads')
    this.#stage = join(this.#cache, 'stage')
    this.#lockFile = join(here, 'demo.lock.json')
    this.lock = JSON.parse(readFileSync(this.#lockFile, 'utf8'))
    try {
      this.update = Boolean(parseArgs({ options: { update: { type: 'boolean' } } }).values.update)
    } catch (e) {
      console.error(`setup: ${e.message}`)
      process.exit(2)
    }
    mkdirSync(this.#downloads, { recursive: true })
  }

  /** A file the lock names by `url` and `sha256`, downloaded once; the path of its copy. */
  async fetch(url, entry, name) {
    const file = await fetchLocked(this.#downloads, this.update, url, entry, name)
    this.#locked.push(file)
    return file
  }

  /**
   * The emulator's package, the Alpine image, and the packages `wanted` needs
   * on top of that image, which `--update` resolves again.
   */
  async alpine(wanted) {
    const { lock, update } = this
    this.#emulator = await emulatorPackage(update)

    console.log('Alpine image (unkernel checks it against its release)')
    this.#distro = await fetchDistro('alpine')
    this.#image = readFileSync(this.#distro)
    const got = sha256(this.#image)
    if (update) lock.alpine.image = { sha256: got }
    else if (got !== lock.alpine.image?.sha256) {
      throw new Error(`the Alpine image of this unkernel is ${got}, demo.lock.json has ${lock.alpine.image?.sha256}: node setup.mjs --update`)
    }

    if (update) {
      // The image says which release it is and what it already carries.
      const probe = await guest({ distro: this.#distro })
      lock.alpine.release = (await probe.root('cat /etc/alpine-release')).split('.').slice(0, 2).join('.')
      lock.alpine.arch = await probe.root('apk --print-arch')
      // Name -> version, from lines such as `busybox-1.37.0-r31`.
      const installed = new Map((await probe.root('apk info -v')).split('\n').map((line) => line.match(/^(.+)-(\d[^-]*-r\d+)$/)?.slice(1)).filter(Boolean))
      await probe.poweroff()
      const before = new Map((lock.alpine.packages ?? []).map((p) => [p.file, p.sha256]))
      lock.alpine.packages = (await resolvePackages(lock.alpine, wanted, installed)).map((p) => ({ ...p, sha256: before.get(p.file) }))
    }

    const { mirror, release, arch, packages } = lock.alpine
    console.log(`Alpine v${release} ${arch}: ${packages.length} packages`)
    for (const pkg of packages) this.#apks.push(await this.fetch(`${mirror}/v${release}/${pkg.repo}/${arch}/${pkg.file}`, pkg))
  }

  /**
   * Start a guest on the Alpine image and an empty data disk, with the
   * packages installed and `.cache/stage` at /mnt/stage: only what the lock
   * names, and what `fill` puts there, goes in front of the guest.
   * @param {(stage: string) => void | Promise<void>} [fill]  puts the demo's own files into the directory given
   * @returns {Promise<(cmd: string, input?: string) => Promise<string>>} runs a command as root in that guest
   */
  async install(fill = () => {}) {
    rmSync(this.#stage, { recursive: true, force: true })
    mkdirSync(join(this.#stage, 'apks'), { recursive: true })
    for (const file of this.#apks) copyFileSync(file, join(this.#stage, 'apks', basename(file)))
    await fill(this.#stage)

    console.log('Installing into the guest disk')
    // The kernel carries an empty data disk; the guest's writes to it stay in memory.
    const kernel = await WebAssembly.compile(readFileSync(fileURLToPath(bundledKernelUrl)))
    const template = bundledBoot(kernel).datadisk
    if (!template) throw new Error('the kernel of this unkernel carries no data disk to start from')
    const disk = new CowDisk(SparseBase.fromKwsparse(await readKwsparse(template)))
    const { root, poweroff } = await guest({ distro: this.#distro, disks: [disk], mounts: { '/mnt/stage': nodeFs(this.#stage) } })
    this.#installing = { disk, root, poweroff }
    // apk checks each package's signature against the keys in the image.
    await root('apk add --no-network /mnt/stage/apks/*.apk')
    return root
  }

  /**
   * End the guest of install() and write its disk and the Alpine image, each
   * cut into `parts`. The guest is started from the two as the page starts it,
   * and the blocks it reads are noted: until Linux is ready with a login
   * shell, then in each of `stages`. A part holds the blocks its stage read,
   * the all-zero ones too; the last holds every other block with content.
   * The files and the lock that describes them replace the ones before only
   * once all are whole.
   * @param {string[]} parts  the demo's DISK_PARTS
   * @param {(o: object) => Promise<{ vm }>} boot  the demo's bootLinux, given createKernel, the two disks, a Bluetooth controller nothing advertises to, and a link nothing is on
   * @param {((vm) => Promise<unknown>)[]} stages  what the guest runs for each part between the first and the last
   */
  async finish(parts, boot, stages) {
    if (parts.length !== stages.length + 2) throw new Error(`${parts.length} parts for ${stages.length} stages: there is a part for the boot, one for each stage, and one for the rest`)
    const { disk, root, poweroff } = this.#installing
    await root('mkdir -p /var/lib && touch /var/lib/udhcpd.leases')
    // Blocks of removed files are data on the disk until the file system gives them back.
    await root('sync && fstrim /data')
    await poweroff()
    const installed = decodeKwsparse(await new Blob((await disk.exportParts()).parts).arrayBuffer())

    console.log('Cutting the disks by when the guest reads them')
    const image = this.#image
    if (image.length % BLOCK) throw new Error(`the Alpine image is ${image.length} bytes, not a whole number of ${BLOCK}-byte blocks`)
    const disks = {
      alpine: { size: image.length, blocks: new Map(Array.from({ length: image.length / BLOCK }, (_, i) => [i, image.subarray(i * BLOCK, (i + 1) * BLOCK)])) },
      guest: { size: installed.size, blocks: installed.map() },
    }
    let stage = 0
    const read = {}
    const noting = (name) => {
      const whole = new SparseBase(disks[name].size, disks[name].blocks)
      read[name] = [new Set(), ...stages.map(() => new Set())]
      return new CowDisk({
        size: whole.size,
        read(off, len) {
          for (let block = Math.floor(off / BLOCK); block * BLOCK < off + len; block++) read[name][stage].add(block)
          return whole.read(off, len)
        },
      })
    }
    const bluetooth = new VirtualLeController({ central: new FakeGattCentral(), label: 'setup' })
    const { vm } = await boot({ createKernel, distro: noting('alpine'), disk: noting('guest'), toChip() {}, bluetooth })
    await vm.exec('sh', ['-lc', 'true'], { user: 'root' })
    for (const run of stages) {
      stage++
      await run(vm)
    }
    vm.write('poweroff\n')
    await vm.exited

    const zeros = new Uint8Array(BLOCK)
    const written = DISKS.flatMap((name) => {
      const { size, blocks } = disks[name]
      const taken = new Set()
      const part = (wanted) => {
        const indices = [...wanted].filter((block) => !taken.has(block)).sort((a, b) => a - b)
        for (const block of indices) taken.add(block)
        return Buffer.concat([kwsparseHeader(size, BLOCK, indices), ...indices.map((block) => blocks.get(block) ?? zeros)])
      }
      return [...read[name], blocks.keys()].map((wanted, i) => [join(this.#cache, diskPartFile(name, parts[i])), part(wanted)])
    })
    for (const [file, bytes] of written) writeFileSync(`${file}.tmp`, gzipSync(bytes, { level: 9 }))
    for (const [file] of written) renameSync(`${file}.tmp`, file)
    if (this.update) {
      writeFileSync(this.#lockFile, JSON.stringify(this.lock, null, 2) + '\n')
      writeFileSync(EMULATOR_LOCK, JSON.stringify(this.#emulator, null, 2) + '\n')
    }
    rmSync(this.#stage, { recursive: true, force: true })

    for (const stale of readdirSync(this.#downloads)) if (!this.#locked.includes(join(this.#downloads, stale))) rmSync(join(this.#downloads, stale))
    for (const [file] of written) console.log(`Ready: ${file}, ${(statSync(file).size / 1e6).toFixed(1)} MB`)
  }
}

/** Run a setup.mjs's `main`, and end the process with how it went. */
export function run(main) {
  main().then(() => process.exit(0), (e) => {
    console.error(`setup: ${e.message}`)
    process.exit(1)
  })
}
