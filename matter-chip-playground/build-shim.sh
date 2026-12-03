#!/bin/sh
# SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
# SPDX-License-Identifier: Apache-2.0
#
# Build fake-ipv6.c for the Linux guest (aarch64, glibc) into the file given.
# The source uses no header, so clang needs no aarch64 C library; the linker is
# LLVM's, as its own program or as the one a Rust toolchain carries.
set -eu

OUT="$1"
HERE="$(cd "$(dirname "$0")" && pwd)"

if command -v ld.lld > /dev/null; then
    LLD="ld.lld"
elif command -v rustc > /dev/null && [ -x "$(rustc --print sysroot)/lib/rustlib/$(rustc -vV | sed -n 's/^host: //p')/bin/rust-lld" ]; then
    LLD="$(rustc --print sysroot)/lib/rustlib/$(rustc -vV | sed -n 's/^host: //p')/bin/rust-lld -flavor gnu"
else
    echo "build-shim.sh: no ld.lld and no rust-lld: install lld" >&2
    exit 1
fi

clang --target=aarch64-linux-gnu -ffreestanding -fPIC -O2 -fno-stack-protector -Wall -Werror -c -o "$OUT.o" "$HERE/fake-ipv6.c"
$LLD -shared -o "$OUT" "$OUT.o"
rm "$OUT.o"
