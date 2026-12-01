// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
// SPDX-License-Identifier: Apache-2.0

// The Linux end of the demo: boot the unkernel guest from the disk setup.mjs
// prepared, with a NIC whose frames are the caller's to carry and, optionally,
// a Bluetooth controller. The guest becomes the network's gateway and runs a
// DHCP server, an HTTP server with the firmware update, and BlueZ.
// Shared by the page and anything else that has a `createKernel` (unkernel's
// Node entry works the same).

export const GATEWAY = '192.168.4.1'
// The firmware asks its gateway for UPDATE_DIR/UPDATE_FILE on HTTP_PORT:
// OTA_PORT and OTA_PATH in firmware/main/app_main.c say the same.
export const HTTP_PORT = 8070
export const WWW_ROOT = '/srv/www'
export const UPDATE_DIR = '/firmware'
const UPDATE_FILE = 'app.bin'
const LINUX_MAC = Uint8Array.of(0x02, 0x00, 0x00, 0xe5, 0x00, 0x01)
/** The OSC a shell in the guest sends with each prompt: the command before it has ended. */
export const PROMPT_OSC = 133

const UDHCPD_CONF = `start 192.168.4.100
end 192.168.4.150
interface eth0
lease_file /var/lib/udhcpd.leases
option subnet 255.255.255.0
option router ${GATEWAY}
option dns ${GATEWAY}
option lease 3600
`

/** Run `cmd` as root in the guest, with `input` on its stdin; its output, or a throw when it fails. */
export const rootShell = (vm) => async (cmd, input) => {
  const r = await vm.exec('sh', ['-c', cmd], { user: 'root', input })
  if (r.exitCode !== 0) throw new Error(`guest: ${cmd}: ${(r.stderr || r.stdout).trim()}`)
  return r.stdout.trim()
}

/**
 * @param {object} o
 * @param {Function} o.createKernel  unkernel's, from its web or Node entry
 * @param {string} o.distro          the Alpine image: a URL in a page, a path on Node
 * @param {object} o.disk            the guest disk of setup.mjs, as an unkernel block device
 * @param {(frame: Uint8Array) => void} o.toChip  an Ethernet frame the guest sent
 * @param {object} [o.bluetooth]     an unkernel Bluetooth controller: the guest gets hci0 and BlueZ
 * @param {Uint8Array} [o.update]    the application image the HTTP server offers as an update
 * @param {(what: string) => void} [o.onStep]  progress, one line a step
 * @param {(bytes: Uint8Array) => void} [o.onConsole]  the guest's console from its first byte: the kernel's log
 * @returns {Promise<{ vm, toLinux: (frame: Uint8Array) => void, daemons: Record<string, object> }>}
 */
export async function bootLinux({ createKernel, distro, disk, toChip, bluetooth, update, onStep = () => {}, onConsole }) {
  let kernel = null
  const net = {
    mac: LINUX_MAC,
    attach(k) {
      kernel = k
    },
    // The frame is a view of guest memory, good only for this call.
    send(frame) {
      toChip(frame.slice())
    },
  }

  onStep('booting the kernel')
  const vm = await createKernel({
    distro,
    disks: [disk],
    net,
    onOutput: onConsole,
    bluetooth: bluetooth ? { attach: bluetooth } : undefined,
    mounts: update ? { [WWW_ROOT + UPDATE_DIR]: { [UPDATE_FILE]: update } } : {},
  })

  const root = rootShell(vm)

  onStep(`configuring eth0 as ${GATEWAY}`)
  // kwnet leaves checksums and TCP segmentation to its host, which a real
  // peer on the link cannot take: have the guest's stack do both.
  await root('ethtool -K eth0 tx off')
  await root(`ip addr add ${GATEWAY}/24 dev eth0`)
  await root('cat > /etc/udhcpd.conf', UDHCPD_CONF)
  // FinalTerm's prompt mark, which terminals take as the end of a command.
  await root('cat > /etc/profile.d/zz-prompt-mark.sh', `PS1="$PS1"'\\[\\e]${PROMPT_OSC};A\\a\\]'\n`)

  onStep('starting udhcpd and httpd')
  const daemons = {
    udhcpd: await vm.spawn('udhcpd', ['-f', '/etc/udhcpd.conf'], { user: 'root' }),
    httpd: await vm.spawn('httpd', ['-f', '-vv', '-p', String(HTTP_PORT), '-h', WWW_ROOT], { user: 'root' }),
  }

  if (bluetooth) {
    onStep('starting BlueZ')
    await root('mkdir -p /run/dbus && dbus-daemon --system')
    daemons.bluetoothd = await vm.spawn('/usr/lib/bluetooth/bluetoothd', ['-n'], { user: 'root' })
    // A guest program waits while nobody reads what it prints.
    void daemons.bluetoothd.output.pipeTo(new WritableStream()).catch(() => {})
    // bluetoothd powers the adapter on by itself once it has registered it.
    await root('for i in $(seq 40); do bluetoothctl show | grep -q "Powered: yes" && exit 0; sleep 0.25; done; echo "hci0 did not power on"; exit 1')
  }

  return {
    vm,
    daemons,
    toLinux(frame) {
      kernel?.receiveFrame(frame)
    },
  }
}
