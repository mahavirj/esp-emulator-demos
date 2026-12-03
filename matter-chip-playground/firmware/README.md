# The firmware of the two lights

These files are the firmware that the two emulated chips run. They are built
files, not source code.

| File | What it is |
|---|---|
| `light-esp32c3.bin` | The complete flash image for the ESP32-C3 light. |
| `light-esp32c3.elf` | The application of that image as an ELF file. |
| `light-esp32c6.bin` | The complete flash image for the ESP32-C6 light. |
| `light-esp32c6.elf` | The application of that image as an ELF file. |

## Where they come from

They are builds of the `light` example of
[ESP-Matter](https://github.com/espressif/esp-matter) (`examples/light`),
version 1.0, with ESP-IDF v5.4.1. Each flash image is the bootloader, the
partition table and the application in one file.

The ELF files had their debug information removed
(`riscv32-esp-elf-strip --strip-debug`). This makes each file 4 MB instead of
70 MB. The symbols are still there. The emulator needs them to emulate
Bluetooth.

## Test values

The images use the test values of the Matter SDK. They are public and protect
nothing.

- Setup PIN code: `20202021`
- Discriminator: `3840`
- The example device certificates of the Matter SDK

## Licence

The example and ESP-IDF have the Apache-2.0 licence. The Matter SDK
(connectedhomeip) also has the Apache-2.0 licence. The images also contain the
WiFi and Bluetooth libraries of Espressif, which have the
[Espressif binary licence](https://github.com/espressif/esp-idf/blob/master/components/esp_wifi/lib).
