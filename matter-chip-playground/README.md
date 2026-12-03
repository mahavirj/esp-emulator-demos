# Two Matter lights and chip-tool: three machines in one browser tab

**Open the demo:** <https://mahavirj.github.io/esp-emulator-demos/matter-chip-playground/>

This demo runs three computers inside one browser tab:

- An **ESP32-C3** and an **ESP32-C6**. They are not real hardware.
  [ESP-EMU](https://github.com/espressif/esp-emulator) emulates each chip and
  runs real firmware on it. The firmware is the `light` example of
  [ESP-Matter](https://github.com/espressif/esp-matter): a Matter light with
  one colour LED.
- A **Linux machine**. [unkernel](https://github.com/pithings/unkernel) runs a
  real Linux kernel in the browser, with Alpine Linux on top. It has
  `chip-tool`, the command-line Matter controller of the Matter SDK.

The page connects the three with Bluetooth LE and WiFi. Then Linux does what a
phone app does with a new Matter device:

1. The ESP32-C3 light starts. It is not part of any Matter network yet. It
   advertises over Bluetooth LE.
2. On Linux, `chip-tool` finds the light and connects to it over Bluetooth LE.
   It proves that it knows the setup PIN code of the light. It checks the
   certificates of the light and gives the light its place in the Matter
   network (node 1). Then it sends the WiFi name and password. Matter calls
   all of this commissioning.
3. The light joins the WiFi network. Linux gives it an IP address. `chip-tool`
   finds the light on the network and completes the commissioning over WiFi.
4. The ESP32-C6 light starts. Steps 1 to 3 repeat for it, as node 2.
5. `chip-tool` controls both lights over WiFi: on, off, colour and brightness.

You do not install anything. No data leaves the page. You do not need a
Bluetooth adapter, a WiFi network, a Matter hub or a server.

## How to use the page

1. Open the page at the address above. Use Chrome or Edge 137 or later, Firefox 153 or later, or
   Safari 27 or later. Older browsers do not work, because the Linux machine
   needs a browser feature called JSPI.
2. Wait until the first light shows **Advertising** with a green tick.
3. Press **Commission** on that light. If you do not press it, the page types
   the command itself after 5 seconds.
4. Watch. When the first light is commissioned, the second light starts, and
   the same happens for it. Both lights are ready about one minute after the
   page opens.
5. Use the buttons of each light: **Toggle**, **On**, **Off**, the four
   colours and the brightness slider. The lamp in the page shows the colour of
   the LED.

Other things you can see and do:

- **The lines between Linux and each light.** Each light has a line for
  Bluetooth LE and a line for WiFi. A dot moves on the line for each message,
  in the direction of the message. The text under the line says what the
  message is. The number counts the messages.
- **The left terminal.** It is `chip-tool` on the Linux machine. Each button
  types one `chip-tool` command there. You can type commands yourself at the
  `>>>` prompt, for example `onoff read on-off 1 1`. The log of `chip-tool` is
  long: it prints every step.
- **The small terminal of each light.** It is the console of the firmware.
- **The grey lines in the left terminal.** They are messages of the Linux
  kernel.

## What you should know before you start

- The demo has these two chips and this firmware. You cannot load your own
  firmware into this page. The page reads lines that this firmware prints to
  know which step is done and which colour the LED has.
- The Linux machine has no IPv6. Matter normally uses IPv6. In this demo all
  Matter messages use IPv4. The section "How it works" explains how.
- The Linux machine has no internet connection.
- The page keeps nothing. When you load it again, both lights are new and
  `chip-tool` knows no device.
- The colour buttons send a colour as a point (x, y) or as a colour
  temperature. This firmware does not accept colours as hue and saturation.
- When you move the brightness slider, this firmware changes the colour of
  the LED back to warm white.
- If you leave `chip-tool` (with `quit()`), the buttons stop working. Type
  `chip-tool interactive start` to start it again.
- We tested the page in Chromium on a desktop computer. We did not test other
  browsers, and we did not test it on a phone.

## How to build and run it on your computer

You need:

- Node.js. We tested version 25. unkernel says that it needs version 24 or
  later.
- The programs `unsquashfs`, `clang`, `llvm-strip` and an LLVM linker
  (`ld.lld`). On Ubuntu: `sudo apt install squashfs-tools clang lld llvm`.
- An internet connection for steps 1 and 2.

You do not need ESP-IDF. The firmware of the lights is in `firmware/` as
built files. `firmware/README.md` says where they come from.

```sh
npm ci                     # 1. In the top directory of the repository: install unkernel, xterm and Playwright.
cd matter-chip-playground
node setup.mjs             # 2. Prepare the Linux machine.
node serve.mjs             # 3. Start the page at http://127.0.0.1:8092/matter-chip-playground/
```

What each step does:

1. `npm ci` installs the exact versions that `package-lock.json` lists.
2. `node setup.mjs` checks the emulator files. It downloads Alpine Linux, the
   programs that the Linux machine needs and `chip-tool`, checks every file,
   and installs them into the disk of the Linux machine. It builds
   `fake-ipv6.so` from `fake-ipv6.c`. Then it starts Linux once more, to see
   which blocks of its two disks Linux reads and when. It saves each disk as
   three files in `.cache/`. All of this takes about two minutes.
3. `node serve.mjs` only accepts connections from your own computer. Use
   `--port` to choose another port.

## How to test it

First install the test browser once: `npx playwright install chromium`.

- `node test.mjs` opens the page in a browser without a window. It checks
  that both lights are commissioned and that each button changes the LED of
  its light. It takes about one and a half minutes.
  - `--headed` shows the browser window.
  - `--screenshot FILE` saves a picture of the page at the end.
- `node --test air.test.mjs matter.test.mjs` runs the small tests: the
  network switch, the Bluetooth code of this demo, and the names of the
  Matter messages. They take less than a second.
- `npm test` in the top directory runs the tests of all demos.

## How to put it on a website

The README of the provisioning demo explains this in the section
["How to put it on a website"](../provisioning/README.md#how-to-put-it-on-a-website).
`build-site.mjs` in the top directory copies all demos into one site. This
demo has 30 MiB of it. Most of that is the two disks of the Linux machine
(18 MiB) and the firmware of the lights (12 MiB).

```sh
node ../build-site.mjs site      # Copy the files of all demos into the directory "site".
node test.mjs --site site        # Run the test on that copy.
```

**If you publish the site, you distribute the software in it.** For this demo
that includes the Linux kernel, BusyBox and BlueZ (GPL-2.0), and the GNU C
library and other libraries that `chip-tool` needs (see "Licences" below).
The file `demo.lock.json` on the site lists exactly what is on the disk of the
Linux machine. Use it as a start. It is not a complete answer.

## How it works

The page makes these connections:

- **Bluetooth LE.** Each emulator has a virtual Bluetooth central. The page
  puts both behind one Bluetooth adapter (`hci0`) of the Linux machine. A scan
  on Linux finds the devices of both chips. A connection goes to the chip
  that advertises the device.
- **WiFi.** Each emulator has a virtual access point, and its firmware joins
  it. The page is a network switch between the network card of the Linux
  machine and the two chips. Linux has the address 192.168.4.1. It gives each
  light an address from 192.168.4.100 to 192.168.4.150.

The files:

| File | What it does |
|---|---|
| `index.html`, `main.js` | The page. It shows the terminals, the lights and the lines between them. It types the `chip-tool` commands. |
| `lights.mjs` | The list of the lights, and the values that `chip-tool` needs to commission one. |
| `air.mjs` | The two connections: one Bluetooth adapter for both chips, and the network switch. |
| `matter.mjs` | Makes a few words from a network frame, for the text under a WiFi line. It reads the header of a Matter message. |
| `linux.mjs` | Starts the Linux machine and the programs in it: `udhcpd` (gives IP addresses) and BlueZ. |
| `setup.mjs` | Prepares the disk of the Linux machine. |
| `fake-ipv6.c`, `build-shim.sh` | A small library for `chip-tool`, and the script that builds it. See below. |
| `demo.lock.json` | Lists every downloaded file with its checksum. |
| `firmware/` | The firmware of the two lights, as built files. |
| `serve.mjs` | Lists the files of the demo and serves them on your computer. |
| `test.mjs`, `*.test.mjs` | The tests. |
| `../common/` | What this demo shares with the other demos: the emulator, the worker that runs a chip, the Bluetooth code, the first steps of the Linux machine, and the code behind `setup.mjs` and `serve.mjs`. |

### Details for people who change the code

- **`chip-tool` is not built here.** `setup.mjs` takes the program from the
  `chip-tool` snap package for arm64. A snap is a package format of Ubuntu.
  The program needs the GNU C library, but Alpine Linux has another C library
  (musl). So `setup.mjs` also takes the GNU C library and the other libraries
  that the program loads, 18 files, from `core24`, the Ubuntu base of that
  snap. It puts all of them in `/opt/chip` on the Linux machine. The command
  `chip-tool` there is a small script. It starts the program with these
  libraries.
- **`fake-ipv6.so` makes `chip-tool` work without IPv6.** The Linux kernel of
  unkernel has no IPv6. `chip-tool` stops at once when it cannot open an IPv6
  socket. `fake-ipv6.so` is loaded into `chip-tool` before its other
  libraries. When `chip-tool` asks for an IPv6 socket, it gets a socket that
  does nothing: every send fails with "network is unreachable". `chip-tool`
  then uses its IPv4 sockets. The lights have IPv4 addresses, and they
  announce them with mDNS over IPv4.
- **`chip-tool` runs only once.** The page starts it with
  `chip-tool interactive start` and types each command at its prompt. A new
  `chip-tool` for each command would need about 9 seconds each time: 3 seconds
  to start, and 4 seconds for a new secure session with the light. In one
  `chip-tool` the session stays open, and a command takes about 0.1 seconds.
- **The second light starts after the first one is commissioned.** Both
  lights have the same setup PIN code and the same discriminator, because
  both use the test values of the Matter SDK. `chip-tool` finds a device by
  its discriminator. With both lights advertising at the same time, it could
  connect to either of them.
- **Each chip needs its own MAC address.** The emulator gives every chip the
  same default address. The page gives the ESP32-C6 another one
  (`mac` in `lights.mjs`). The WiFi and Bluetooth addresses of a chip come
  from it.
- **The lamp shows what the firmware logs.** The LED driver of the firmware
  prints a line each time it sets the LED (`led set r:…, g:…, b:…`). The page
  reads this line. It does not decode the signal on the LED pin.
- **What the lines show.** A dot on a Bluetooth line is one message of the
  attribute protocol (ATT): a read, a write or an indication. A dot on a WiFi
  line is one network frame. Matter encrypts its messages after the session
  is set up. So the page can name only the messages that set a session up
  (PASE and CASE). For the others it shows the number of the session.
- **Linux needs a route for multicast.** `chip-tool` looks for the lights
  with mDNS, which uses a multicast address. The Linux machine has no default
  route. So `linux.mjs` adds a route for multicast addresses to the network
  card.
- **Each disk comes in three parts, so that Linux starts early.** This works
  as in the provisioning demo. The parts are: the blocks that the start
  reads (`boot`), the blocks that `chip-tool` reads after that (`commission`),
  and all other blocks (`rest`). If you change what Linux runs when it
  starts, run `node setup.mjs` again.
- **`setup.mjs` builds `fake-ipv6.so` without an arm64 C library.**
  `fake-ipv6.c` includes no header files, and declares the few types it
  needs itself. So `clang` can build it for arm64 on any computer.
- **The other details** of the Linux machine (checksums, the DHCP server,
  the main thread) are the same as in the provisioning demo. Its README
  explains them.

## Which versions the demo uses

| What | Where the version is fixed | How it is checked |
|---|---|---|
| The emulator | `../common/vendor/esp-emu/` for now | SHA-256 checksums in `../common/emulator.lock.json`; `setup.mjs` checks them |
| unkernel (with the Linux kernel), xterm, Playwright | `../package.json` | Checksums in `../package-lock.json`; `npm ci` checks them |
| The Alpine Linux image | The unkernel version | unkernel checks it; then the SHA-256 in `demo.lock.json` |
| 19 Alpine packages | File names in `demo.lock.json` | SHA-256 in `demo.lock.json`; then `apk` checks the Alpine signatures |
| `chip-tool` v1.5.1.0 (snap revision 316, arm64) | URL in `demo.lock.json` | SHA-256 in `demo.lock.json` |
| The libraries of `core24` (snap revision 2308, arm64) | URL in `demo.lock.json` | SHA-256 in `demo.lock.json` |
| The firmware of the lights | The files in `firmware/` | Not checked. `firmware/README.md` says where they come from. |

**How to update the Alpine packages.** Alpine sometimes replaces a package
with a newer build. Then the old file is gone and `setup.mjs` stops with an
error. Run `node setup.mjs --update`. It finds the current packages, downloads
them and writes their checksums into `demo.lock.json`. Read the changes in
this file before you commit them, as you do for any dependency update.

The snap store can also remove an old revision of a snap. Then write the URL
and the revision of a newer one into `demo.lock.json` and run
`node setup.mjs --update`.

## Licences

The files in this directory have the Apache-2.0 licence, except the built
files in `firmware/`. `firmware/README.md` gives their licences.

The software that the demo downloads has other licences:

- unkernel: the JavaScript part is MIT. The Linux kernel in it is GPL-2.0.
- BlueZ and BusyBox: GPL-2.0.
- `chip-tool` (Matter SDK): Apache-2.0.
- The libraries from `core24`: the GNU C library, GLib and the libraries of
  util-linux are LGPL-2.1. The C++ library and `libgcc` are GPL-3.0 with the
  GCC runtime library exception. OpenSSL is Apache-2.0. zlib, libffi, PCRE2
  and libselinux have their own permissive licences.
- The other Alpine packages have their own licences.

The downloads go into `../node_modules/` and `.cache/`. Git ignores these
directories. Two tools also keep files in your home directory: unkernel keeps
the Alpine image in `~/.cache/unkernel`, and Playwright keeps its browser in
`~/.cache/ms-playwright`.
