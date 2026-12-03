# Provisioning and update: an ESP32 and a Linux machine in one browser tab

**Open the demo:** <https://mahavirj.github.io/esp-emulator-demos/provisioning/>

This demo runs two computers inside one browser tab:

- An **ESP32-C3**. It is not real hardware. [ESP-EMU](https://github.com/espressif/esp-emulator)
  emulates the chip and runs real firmware on it.
- A **Linux machine**. [unkernel](https://github.com/pithings/unkernel) runs a
  real Linux kernel in the browser, with Alpine Linux on top.

The page connects the two with Bluetooth LE and WiFi. Then they do what a new
device does when you set it up:

1. The firmware starts with no WiFi settings. It advertises over Bluetooth LE
   with the name `PROV_XXXXXX`.
2. On Linux, the tool `esp_prov` finds the device and connects to it. It logs
   in with a user name and a password, which gives an encrypted session. (In
   ESP-IDF this is called security 2, or SRP6a.) Then it sends the WiFi name
   and password.
3. The firmware joins the WiFi network. Linux gives it an IP address.
4. The firmware asks Linux for a firmware update. Linux has version 2.0.0. The
   firmware downloads it, installs it and restarts.
5. The firmware starts again as version 2.0.0. It still has its WiFi settings.

You do not install anything. No data leaves the page. You do not need a
Bluetooth adapter, a WiFi network or a server.

## How to use the page

1. Open the page at the address above. Use Chrome or Edge 137 or later, Firefox 153 or later, or
   Safari 27 or later. Older browsers do not work, because the Linux machine
   needs a browser feature called JSPI.
2. Wait until step 1 at the top of the page shows a green tick.
3. Press **Run esp_prov** in step 2. If you do not press it, the page starts
   `esp_prov` itself after 5 seconds.
4. Watch. The other steps complete by themselves. This takes about one minute.

Other things you can do:

- **Type in the right-hand terminal.** It is a root shell on the Linux machine.
  You can try `bluetoothctl`, `ping` and `wget`.
- **Read the grey lines in the right-hand terminal.** They are messages of
  the Linux kernel. The first ones are its boot log.
- **Read the log under the terminals.** It lists every Bluetooth message and
  WiFi frame that goes between the two machines. The buttons **Bluetooth** and
  **WiFi** show only one kind.
- **Press Ping the chip.** Linux sends a ping to the ESP32.
- **Press Start over.** The ESP32 goes back to version 1.0.0 with no WiFi
  settings.

## What you should know before you start

- The demo has one chip, the ESP32-C3, and one firmware. You cannot load your
  own firmware into this page. The page reads lines that this firmware prints
  to know which step is done.
- `esp_prov` needs about 20 seconds before it prints its first result. It is
  a Python program, and the Linux machine runs on an emulated processor.
- The Linux machine has no internet connection. It also has no IPv6.
- Linux can scan for Bluetooth devices and connect to them. It cannot
  advertise, so it cannot act as a Bluetooth device itself.
- Bluetooth pairing and bonding do not work. The demo does not need them,
  because `esp_prov` protects the data with its own secure session.
- We tested the page in Chromium. We tested firmware built with ESP-IDF v6.1
  and with ESP-IDF v6.3-dev. We did not test other chips.

## How to build and run it on your computer

You need:

- Node.js. We tested version 25. unkernel says that it needs version 24 or
  later.
- ESP-IDF, to build the firmware. We tested ESP-IDF v6.1 and v6.3-dev.
- An internet connection for steps 1, 2 and 4. Step 4 downloads two firmware
  components the first time.

Run the first command in the top directory of the repository, and the others
in this directory:

```sh
npm ci                     # 1. Install unkernel, xterm and Playwright.
cd provisioning
node setup.mjs             # 2. Prepare the emulator and the Linux machine.
. $IDF_PATH/export.sh      # 3. Make ESP-IDF available in this shell.
firmware/build.sh          # 4. Build the firmware, version 1.0.0 and version 2.0.0.
node serve.mjs             # 5. Start the page at http://127.0.0.1:8090/provisioning/
```

What each step does:

1. `npm ci` installs the exact versions that `package-lock.json` lists.
2. `node setup.mjs` checks the emulator files. It also downloads Alpine Linux
   and the programs the Linux machine needs, checks every file, and installs
   them into the disk of the Linux machine. Then it starts Linux once more,
   to see which blocks of its two disks Linux reads and when. The two disks
   are the Alpine image and the disk with the installed programs. It saves
   each disk as three files in `.cache/`: `alpine.boot.kwsparse.gz`,
   `alpine.provision.kwsparse.gz`, `alpine.rest.kwsparse.gz`, and the same
   three names with `guest`. All of this takes about two minutes.
3. `export.sh` is part of ESP-IDF.
4. `firmware/build.sh` writes its results to `.cache/firmware/esp32c3/`.
5. `node serve.mjs` only accepts connections from your own computer. Use
   `--port` to choose another port.

### About the emulator files

The page needs a function of the emulator named `wifi_set_host_link`. Release
1.3.0 of the emulator does not have it. For this reason the repository
contains a newer build of the emulator in `../common/vendor/esp-emu/`. All
demos use it. The file `README.md` in that directory says where this build
comes from.

This copy is temporary. When a release of the emulator has the function:

1. In `../common/emulator.lock.json`, remove `dir` and `files`. Write the
   `url` of the release file `esp-emu-<version>-wasm.tar.gz` and its
   `sha256`. Then `setup.mjs` downloads the release and takes the files from
   the directory `esp-emu-<version>-wasm/www/pkg` in it.
2. Delete `../common/vendor/esp-emu/`.

To try another build of the emulator, put its `esp_emu.js`, `esp_emu_bg.wasm`
and `LICENSE` into `../common/vendor/esp-emu/`. Then write their SHA-256
checksums into `../common/emulator.lock.json` (the command `sha256sum` prints
them).

## How to test it

First install the test browser once: `npx playwright install chromium`.

- `node test.mjs` opens the page in a browser without a window and checks all
  five steps. It takes about three minutes.
  - `--headed` shows the browser window.
  - `--log` prints everything that went between the two machines.
  - `--screenshot FILE` saves a picture of the page at the end.
- `node --test ../common/*.test.mjs` runs the small tests: the Bluetooth
  code, the disk in parts, and the answer to the DHCP request of Linux. They
  do not need the emulator or Linux. They take less than a second.
- `npm test` in the top directory runs the tests of all demos.

## How to put it on a website

The demos are a set of static files. They need no program on the server and
no special HTTP headers. All links in the pages are relative, so the files
work in any directory of a website.

```sh
node ../build-site.mjs site  # Copy the files of all demos into the directory "site".
node test.mjs --site site    # Run the test on that copy.
```

Do steps 1 to 4 of the build first, and the build steps of the other demos.
The site has the start page, a directory for each demo, and a directory
`common/` with the files that the demos share.

- `build-site.mjs` copies only the files that the site needs: 53 files, about
  80 MiB in total. These are the files that the pages load, the licence texts
  and the lock files. The shared files are 22 MiB. Most of that is the Linux
  kernel (13 MiB) and the emulator (7 MiB). This demo has 29 MiB. Most of
  that is the two disks of the Linux machine (23 MiB).
- If `site` already exists and `build-site.mjs` made it, the script replaces
  the whole directory. If `site` contains other files, the script stops and
  changes nothing.
- `test.mjs --site` serves the copy from the path `/esp-emulator-demos/`, as
  GitHub Pages does.

The workflow `.github/workflows/pages.yml` in this repository does all of
this and publishes the result with GitHub Pages.

**If you publish the site, you distribute the software in it.** The site
contains the Linux kernel, BusyBox and BlueZ. Their licence is GPL-2.0. This
licence says that you must also give their source code, or a written offer of
it. The site includes a directory `common/licenses/` and the file
`provisioning/demo.lock.json`. They contain the licence texts and the exact
list of what is on the disk of the Linux machine. Use them as a start. They are not a complete answer.

## How it works

The page makes two connections between the machines:

- **Bluetooth LE.** The emulator has a virtual Bluetooth central. The page
  puts it behind the Bluetooth adapter (`hci0`) of the Linux machine. BlueZ,
  the normal Linux Bluetooth software, uses it without changes.
- **WiFi.** The emulator has a virtual access point. The firmware joins it.
  The page takes each network frame that the firmware sends and gives it to
  the network card of the Linux machine, and the other way. Linux has the
  address 192.168.4.1. It gives the firmware an address from 192.168.4.100 to
  192.168.4.150.

The files:

| File | What it does |
|---|---|
| `index.html`, `main.js` | The page. It shows the two terminals, the five steps and the log. It makes the two connections. |
| `linux.mjs` | Starts the Linux machine and the programs in it: `udhcpd` (gives IP addresses), `httpd` (serves the update) and BlueZ. |
| `setup.mjs` | Prepares the emulator and the disk of the Linux machine. |
| `demo.lock.json` | Lists every downloaded file with its checksum. |
| `firmware/` | The firmware. It is an ESP-IDF project. |
| `serve.mjs` | Lists the files of the demo and serves them on your computer. |
| `test.mjs` | The test. |

The demo shares these files in `../common/` with the other demos:

| File | What it does |
|---|---|
| `emu-worker.js` | Runs a chip in a Web Worker, so the page stays responsive. |
| `ble-central.mjs` | The Bluetooth code. It does what a phone app does with a Bluetooth LE device: it finds the services of the device, reads and writes their values and receives notifications. Bluetooth calls this a GATT client. |
| `linux.mjs` | The first steps of the Linux machine: the kernel, the network card, `udhcpd` and BlueZ. |
| `guest-disk.mjs` | The two disks of the Linux machine, each in three parts. Linux can start when only the first part of each disk is there. |
| `frames.mjs` | Makes one line of text from a network frame, for the log. |
| `page.mjs` | Parts of the page: the terminals, the connection to the worker of a chip, and the download of the disks. |
| `setup.mjs` | The steps of `setup.mjs`: the downloads, their checks, and the disk in parts. |
| `site.mjs` | Lists the shared files of the site and serves a site on your computer. |
| `vendor/esp-emu/`, `emulator.lock.json` | The emulator build that the demos use for now, and its checksums. |
| `browser-test.mjs` | What the `test.mjs` of each demo uses to open the page in a browser. |
| `*.test.mjs` | The small tests. |

`../build-site.mjs` copies the files of all demos into a directory for a
website.

### Details for people who change the code

- **Linux cannot install anything when the page loads.** Its only network is
  the link to the ESP32. So `setup.mjs` starts Linux once on your computer and
  installs BlueZ, Python and `esp_prov` there. It removes the parts of Python
  that `esp_prov` never loads, to keep the download small. The page loads the
  disk into memory. Changes that Linux makes stay in memory and are lost when
  you reload the page.
- **Each disk comes in three parts, so that Linux starts early.** Linux has
  two disks: the Alpine image (4 MB) and the disk with the installed programs
  (20 MB). Linux reads only 3 MB of them until it is ready, and `esp_prov`
  reads another 10 MB. So `setup.mjs` starts Linux once, runs `esp_prov`
  once, and notes every block that they read. For each disk it writes three
  files: the blocks that the start reads (`boot`), the blocks that `esp_prov`
  reads after that (`provision`), and all other blocks (`rest`). The page
  starts Linux when it has the two `boot` files. During that time it
  downloads the `provision` files, and then the `rest` files. If Linux reads
  a block that is not there yet, only this read waits. Nothing fails. If you
  change what Linux runs when it starts, run `node setup.mjs` again. If you
  do not, the page still works, but Linux waits for more of the disks.
- **Linux must calculate the checksums itself.** Each network packet contains
  a checksum. The network card of unkernel expects another program to
  calculate it and to split large TCP packets. (This is called offload.) Here
  nothing else can do it. So the demo runs `ethtool -K eth0 tx off` in Linux. If you
  remove this command, the firmware still gets an IP address, but TCP
  connections never open.
- **Only one DHCP server answers.** Normally the access point of the emulator
  gives the firmware an address (192.168.4.2) and answers ARP requests for the
  gateway. The page calls `wifi_set_host_link(true)` to turn both off. Then
  only Linux answers. Without this call, the firmware gets two different
  answers.
- **The page loads the ELF file of version 1.0.0 only.** The emulator must
  know the symbols of the running firmware to emulate Bluetooth.
  `firmware/build.sh` removes the debug information from this file, because
  the page downloads it. The symbols stay. The firmware image contains a
  checksum of the ELF file before this change. The emulator sees that the
  checksum is different. It then compares the application description (name,
  version and more) in the file with the one in the image, and accepts the
  file. Version 2.0.0 starts
  with its WiFi settings and never turns Bluetooth on, so the page does not
  need its ELF file. A firmware that uses Bluetooth after the update needs it.
- **The update uses plain HTTP.** The server is on the same emulated network.
  The firmware sets `CONFIG_ESP_HTTPS_OTA_ALLOW_HTTP` to allow this. Do not do
  this in a real product.
- **Linux does not see the device exactly as it is.** Linux sees the device
  with a Bluetooth address that unkernel calculates, not the address of the
  firmware. The values of the device also get new internal numbers (handles).
  A value that needs an encrypted Bluetooth link cannot be read or written.
- **Linux runs on the main thread of the page.** unkernel can also run in a
  worker. But the network card in this demo is JavaScript code of the page,
  and the page cannot pass such code to a worker.
- **The IP address takes about two seconds.** `udhcpd` first sends an ARP
  request to check that the address is free.
- **Other chips.** `firmware/build.sh <chip>` builds for another chip, and
  `--chip` of `serve.mjs`, `../build-site.mjs` and `test.mjs` selects it. We did
  not test any other chip.
- **Login data of the demo.** The user name is `wifiprov` and the password is
  `abcd1234`. The firmware has them in `firmware/main/sec2_cred.h` as an SRP6a
  salt and verifier. `main.js` has them for the command that the button types.
  They are public and protect nothing.

## Which versions the demo uses

The repository does not contain the software that the demo runs, except the
temporary emulator build. Everything else is downloaded. Each download has a
fixed version and a check:

| What | Where the version is fixed | How it is checked |
|---|---|---|
| The emulator | `../common/vendor/esp-emu/` for now; later a release named in `../common/emulator.lock.json` | SHA-256 checksums in `../common/emulator.lock.json`; `setup.mjs` checks them |
| unkernel (with the Linux kernel), xterm, Playwright | `../package.json` | Checksums in `../package-lock.json`; `npm ci` checks them |
| The Alpine Linux image | The unkernel version | unkernel checks it; then the SHA-256 in `demo.lock.json` |
| 39 Alpine packages | File names in `demo.lock.json` | SHA-256 in `demo.lock.json`; then `apk` checks the Alpine signatures |
| `bleak` and `dbus-fast` (Python libraries from PyPI) | URLs in `demo.lock.json` | SHA-256 in `demo.lock.json` |
| `esp_prov` (part of `network_provisioning` 1.4.0) | URL in `demo.lock.json` | SHA-256 in `demo.lock.json` |
| Five protocol files from ESP-IDF v6.1.1 | URLs in `demo.lock.json` | SHA-256 in `demo.lock.json` |
| `network_provisioning` and `json_generator` in the firmware | Exact versions in `firmware/main/idf_component.yml` | Not checked here. The ESP-IDF component manager downloads them. |
| ESP-IDF in the workflow | The image digest in `pages.yml` | Docker |

When you build by hand, the firmware uses the ESP-IDF version that you
activated with `export.sh`.

**How to update the Alpine packages.** Alpine sometimes replaces a package
with a newer build. Then the old file is gone and `setup.mjs` stops with an
error. Run `node setup.mjs --update`. It finds the current packages, downloads
them and writes their checksums into `demo.lock.json`. Read the changes in
this file before you commit them, as you do for any dependency update.

unkernel is a new project and has no stable release yet. The demo uses one
exact version, and we tested only this version.

## Licences

The files in this directory have the Apache-2.0 licence. The emulator has the
same licence.

The software that the demo downloads has other licences:

- unkernel: the JavaScript part is MIT. The Linux kernel in it is GPL-2.0.
- BlueZ and BusyBox: GPL-2.0.
- `bleak` and `dbus-fast`: MIT.
- `esp_prov` and `network_provisioning`: Apache-2.0.
- The other Alpine packages have their own licences.

The downloads go into `../node_modules/`, `.cache/` and
`firmware/managed_components/`. Git ignores these directories. Two tools also
keep files in your home directory: unkernel keeps the Alpine image in
`~/.cache/unkernel`, and Playwright keeps its browser in
`~/.cache/ms-playwright`.
