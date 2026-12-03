// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
// SPDX-License-Identifier: Apache-2.0

// The Linux end of the demo: the guest of ../common/linux.mjs from the disk
// setup.mjs prepared. It is the network's gateway and its DHCP server, runs
// BlueZ, and has chip-tool, the Matter controller, which setup.mjs put there.

import { configureNetwork, GATEWAY, startBluez, startGuest, startUdhcpd } from '../common/linux.mjs'

/**
 * The parts setup.mjs cuts each of the guest's disks into, in the order the
 * guest needs them: what the boot reads, what chip-tool reads on top of that,
 * and the rest (../common/guest-disk.mjs).
 */
export const DISK_PARTS = ['boot', 'commission', 'rest']

/**
 * @param {object} o  what startGuest of ../common/linux.mjs takes, with a Bluetooth controller, and:
 * @param {(what: string) => void} [o.onStep]  progress, one line a step
 * @returns {Promise<{ vm, toLinux: (frame: Uint8Array) => void, daemons: Record<string, object> }>}
 */
export async function bootLinux({ onStep = () => {}, ...guest }) {
  onStep('booting the kernel')
  const { vm, root, toLinux } = await startGuest(guest)

  onStep(`configuring eth0 as ${GATEWAY}`)
  await configureNetwork(root)
  // Matter finds its devices with multicast DNS, and the guest has no default route to send it by.
  await root('ip route add 224.0.0.0/4 dev eth0')

  onStep('starting udhcpd')
  const daemons = { udhcpd: await startUdhcpd(vm) }

  onStep('starting BlueZ')
  daemons.bluetoothd = await startBluez(vm, root)

  return { vm, daemons, toLinux }
}
