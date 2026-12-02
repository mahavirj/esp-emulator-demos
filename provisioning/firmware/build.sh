#!/bin/sh
# SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
# SPDX-License-Identifier: Apache-2.0
#
# Build the demo's firmware twice from one tree: version 1.0.0 as the flash
# image the chip boots, version 2.0.0 as the update the Linux guest serves.
#
#   . $IDF_PATH/export.sh
#   firmware/build.sh [chip]        -> ../.cache/firmware/<chip>/
#
# Tested with ESP-IDF v6.1 and v6.3-dev. The chip defaults to esp32c3.
set -eu

CHIP="${1:-esp32c3}"
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="$HERE/../.cache/firmware/$CHIP"
BUILD="$OUT/build"

command -v idf.py >/dev/null || { echo "idf.py not found: source ESP-IDF's export.sh first" >&2; exit 1; }
mkdir -p "$OUT"
# The configuration is sdkconfig.defaults and nothing kept from a build before.
rm -f "$BUILD/sdkconfig"

build() {
    # A second version relinks the same objects: only the version string changes.
    idf.py -C "$HERE" -B "$BUILD" -DSDKCONFIG="$BUILD/sdkconfig" -DIDF_TARGET="$CHIP" -DPROJECT_VER="$1" build
}

build 2.0.0
cp "$BUILD/prov_ota.bin" "$OUT/app-2.0.0.bin"

build 1.0.0
idf.py -C "$HERE" -B "$BUILD" merge-bin -o flash-1.0.0.bin
cp "$BUILD/flash-1.0.0.bin" "$OUT/flash-1.0.0.bin"
# The emulator intercepts the BLE controller at the symbols of the image that
# runs. The page downloads this file for them, so its debug information, most
# of the file, is left out: the emulator knows the build's ELF by the
# application description in it when the file's hash is no longer the build's.
# 2.0.0 starts provisioned and never turns Bluetooth on, so its ELF is not kept.
TOOLPREFIX="$(sed -n 's/.*"monitor_toolprefix": *"\([^"]*\)".*/\1/p' "$BUILD/project_description.json")"
"${TOOLPREFIX}strip" --strip-debug -o "$OUT/app-1.0.0.elf" "$BUILD/prov_ota.elf"

cat > "$OUT/firmware.json" <<JSON
{
  "chip": "$CHIP",
  "flash": "flash-1.0.0.bin",
  "elfs": ["app-1.0.0.elf"],
  "update": "app-2.0.0.bin",
  "version": "1.0.0",
  "update_version": "2.0.0"
}
JSON
ls -l "$OUT"
