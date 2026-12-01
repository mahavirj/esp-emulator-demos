# A build of the emulator, kept here for now

These files are the WebAssembly build of [ESP-EMU](https://github.com/espressif/esp-emulator):

- `esp_emu.js`
- `esp_emu_bg.wasm`
- `LICENSE` (Apache-2.0)

## Why they are here

The demo needs the emulator function `wifi_set_host_link`. The newest release
of the emulator, 1.3.0, does not have it. This build has it.

## Where they come from

They were built from the ESP-EMU source at commit `bf8a141a`. This commit
comes after release 1.3.0 and adds `wifi_set_host_link`. The build used the
same settings as an ESP-EMU release.

`../../demo.lock.json` has the SHA-256 checksum of each file. `setup.mjs`
checks them.

## When to remove them

Remove this directory when an ESP-EMU release has `wifi_set_host_link`. The
section "About the emulator files" in `../../README.md` gives the two steps.
