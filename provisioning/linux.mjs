// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
// SPDX-License-Identifier: Apache-2.0

// The Linux end of the demo: the guest of ../common/linux.mjs from the disk
// setup.mjs prepared. It is the network's gateway and runs a DHCP server, an
// HTTP server with the firmware update, and BlueZ.
// Shared by the page and anything else that has a `createKernel` (unkernel's
// Node entry works the same).

import { configureNetwork, GATEWAY, startBluez, startGuest, startUdhcpd } from '../common/linux.mjs'

// The firmware asks its gateway for UPDATE_DIR/UPDATE_FILE on HTTP_PORT:
// OTA_PORT and OTA_PATH in firmware/main/app_main.c say the same.
export const HTTP_PORT = 8070
export const WWW_ROOT = '/srv/www'
export const UPDATE_DIR = '/firmware'
const UPDATE_FILE = 'app.bin'

/**
 * The parts setup.mjs cuts each of the guest's disks into, in the order the
 * guest needs them: what the boot reads, what esp_prov reads on top of that,
 * and the rest (../common/guest-disk.mjs).
 */
export const DISK_PARTS = ['boot', 'provision', 'rest']

/**
 * @param {object} o  what startGuest of ../common/linux.mjs takes, and:
 * @param {Uint8Array} [o.update]    the application image the HTTP server offers as an update
 * @param {(what: string) => void} [o.onStep]  progress, one line a step
 * @returns {Promise<{ vm, toLinux: (frame: Uint8Array) => void, daemons: Record<string, object>, leased: boolean }>}
 *   `leased`: the guest took its address at boot, from the answer to its own DHCP request
 */
export async function bootLinux({ update, onStep = () => {}, ...guest }) {
  onStep('booting the kernel')
  const { vm, root, toLinux } = await startGuest({ ...guest, mounts: update ? { [WWW_ROOT + UPDATE_DIR]: { [UPDATE_FILE]: update } } : {} })

  onStep(`configuring eth0 as ${GATEWAY}`)
  const leased = await configureNetwork(root)

  onStep('starting udhcpd and httpd')
  const daemons = {
    udhcpd: await startUdhcpd(vm),
    httpd: await vm.spawn('httpd', ['-f', '-vv', '-p', String(HTTP_PORT), '-h', WWW_ROOT], { user: 'root' }),
  }

  if (guest.bluetooth) {
    onStep('starting BlueZ')
    daemons.bluetoothd = await startBluez(vm, root)
  }

  return { vm, daemons, leased, toLinux }
}
