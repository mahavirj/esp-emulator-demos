# ESP Emulator demos

This repository contains demos for [ESP-EMU](https://github.com/espressif/esp-emulator).
ESP-EMU is an emulator: it runs firmware for ESP32-series chips without the
real hardware.

Each demo runs in a browser tab. You do not install anything.

**Open the demos:** <https://mahavirj.github.io/esp-emulator-demos/>

| Demo | Open it | What it shows |
|---|---|---|
| [`provisioning/`](provisioning/) | [Open](https://mahavirj.github.io/esp-emulator-demos/provisioning/) | An ESP32-C3 and a Linux machine run in the same tab. Linux sets up the WiFi of the ESP32 over Bluetooth LE. Then Linux gives it an IP address and a firmware update. |
| [`matter-chip-playground/`](matter-chip-playground/) | [Open](https://mahavirj.github.io/esp-emulator-demos/matter-chip-playground/) | Two Matter lights, an ESP32-C3 and an ESP32-C6, and a Linux machine run in the same tab. Linux adds each light to its Matter network with `chip-tool`. Then it switches the lights, changes their colour and dims them. |

## How the repository is organised

- Each demo has its own directory and its own `README.md`. The README tells
  you how to use the demo, how to build it and how it works.
- `common/` has what the demos share: the emulator, the code that starts the
  Linux machine, the Bluetooth code, and the code that builds and serves the
  website.
- `package.json` lists the npm packages that all demos use. Run `npm ci` once
  in this directory before you build a demo.
- `index.html` is the start page of the website. It links to each demo.
- `build-site.mjs` copies all demos into one directory for a website.
- `.github/workflows/pages.yml` builds all demos, tests them and publishes
  them with GitHub Pages.

## The website

GitHub Pages publishes this repository at
<https://mahavirj.github.io/esp-emulator-demos/>. Each demo is in a directory
of the site with the same name as its directory here. The directory `common/`
of the site has the files that the demos share, so a browser downloads them
only once.

To turn the website on, open the repository on GitHub. Go to **Settings**,
then **Pages**, and set **Source** to **GitHub Actions**. After that, the
workflow publishes the site each time someone pushes to the `main` branch.

## Licence

The files in this repository have the Apache License 2.0. See [LICENSE](LICENSE).

The published website also contains software that this repository only
downloads during the build. This software has other licences. For example,
the Linux kernel, BusyBox and BlueZ have the GPL-2.0 licence. The website
has a directory `common/licenses/` with licence texts. Each demo on it has a
lock file that lists exactly what was downloaded. The README of each demo
explains the parts.
