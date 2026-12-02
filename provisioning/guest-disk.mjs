// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
// SPDX-License-Identifier: Apache-2.0

// The Linux guest's disks, in parts. setup.mjs cuts each disk by when the
// guest reads it: what the boot reads, what esp_prov reads on top of that, and
// the rest. The page boots Linux on the first parts alone, an eighth of the
// two disks, and fetches the others meanwhile.

/** The disks: the Alpine image, and the disk with what setup.mjs installed on top of it. */
export const DISKS = ['alpine', 'guest']
/** The parts of each, in the order the guest needs them. */
export const DISK_PARTS = ['boot', 'provision', 'rest']
/** A part's file, in setup.mjs's cache and on the site: a gzipped kwsparse image of the part's blocks. */
export const diskPartFile = (disk, part) => `${disk}.${part}.kwsparse.gz`
export const BLOCK = 4096

/**
 * A read-only disk image whose blocks arrive part by part (an unkernel
 * DiskBase). A part holds every block the guest reads in its stage, the
 * all-zero ones too, so a read waits for nothing but the part its blocks are
 * in. A block that no part holds is zeros, which is known once all are here.
 */
export class PartedBase {
  /** The parts that are here: block index -> its 4096 bytes. */
  #here = []
  /** The parts still on their way, in order. */
  #coming

  /**
   * @param {number} size  the disk's, in bytes
   * @param {Promise<Map<number, Uint8Array>>[]} parts  in the order they will arrive
   */
  constructor(size, parts) {
    this.size = size
    this.#coming = parts.map((part) => {
      const arrival = part.then((blocks) => {
        this.#here.push(blocks)
        this.#coming.splice(this.#coming.indexOf(arrival), 1)
      })
      // A part that fails fails the reads that wait for it; the page reports it too.
      arrival.catch(() => {})
      return arrival
    })
  }

  /** `len` bytes at `off`: at once when their parts are here, else once they are. */
  read(off, len) {
    const out = new Uint8Array(len)
    const fill = () => {
      for (let block = Math.floor(off / BLOCK); block * BLOCK < off + len; block++) {
        const data = this.#here.find((blocks) => blocks.has(block))?.get(block)
        if (data) {
          const from = Math.max(off, block * BLOCK)
          const to = Math.min(off + len, (block + 1) * BLOCK)
          out.set(data.subarray(from - block * BLOCK, to - block * BLOCK), from - off)
        } else if (this.#coming.length) {
          return this.#coming[0].then(fill)
        }
      }
      return out
    }
    return fill()
  }
}
