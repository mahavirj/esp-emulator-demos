// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
// SPDX-License-Identifier: Apache-2.0

// The demo's lights and what chip-tool needs to commission one. For the page
// and for the scripts that list and test its files.

/**
 * The lights, in the order they are commissioned. `node` is the Matter node
 * ID chip-tool gives the light. `mac` is the chip's base MAC where it is not
 * the emulator's default, which only one chip can have.
 */
export const LIGHTS = [
  { id: 'c3', chip: 'esp32c3', title: 'ESP32-C3 light', node: 1 },
  { id: 'c6', chip: 'esp32c6', title: 'ESP32-C6 light', node: 2, mac: [0x24, 0x0a, 0xc4, 0x00, 0x10, 0x00] },
]

/** A light's flash image and the ELF of its application, as firmware/ has them. */
export const firmwareFiles = ({ chip }) => [`firmware/light-${chip}.bin`, `firmware/light-${chip}.elf`]

/** The network the emulator's access point offers, which is the one chip-tool hands each light. */
export const WIFI = { ssid: 'myssid', password: 'mypassword' }
/** The setup code and discriminator of the Matter SDK's test devices, which the firmware is built with. */
export const SETUP = { pin: 20202021, discriminator: 3840 }
