// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
// SPDX-License-Identifier: Apache-2.0

// node --test common/guest-disk.test.mjs

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BLOCK, PartedBase } from './guest-disk.mjs'

const block = (fill) => new Uint8Array(BLOCK).fill(fill)

/** A part the test delivers when it chooses. */
function part() {
  const { promise, resolve, reject } = Promise.withResolvers()
  return { promise, resolve, reject }
}

/** A base of 16 blocks over `n` parts that are not here yet, and the parts. */
function base(n) {
  const parts = Array.from({ length: n }, part)
  return { disk: new PartedBase(16 * BLOCK, parts.map((p) => p.promise)), parts }
}

test('a read of blocks that are here answers at once', async () => {
  const { disk, parts } = base(2)
  parts[0].resolve(new Map([[1, block(1)], [2, block(2)]]))
  await parts[0].promise
  const got = disk.read(BLOCK, 2 * BLOCK)
  assert.ok(got instanceof Uint8Array)
  assert.deepEqual([got[0], got[BLOCK - 1], got[BLOCK], got.at(-1)], [1, 1, 2, 2])
})

test('a zero block a part holds does not wait for the parts after it', async () => {
  const { disk, parts } = base(2)
  parts[0].resolve(new Map([[3, block(0)]]))
  await parts[0].promise
  assert.deepEqual(disk.read(3 * BLOCK, BLOCK), block(0))
})

test('a read waits for the part its block is in, and only for that one', async () => {
  const { disk, parts } = base(3)
  parts[0].resolve(new Map([[0, block(1)]]))
  await parts[0].promise
  const pending = disk.read(4 * BLOCK, BLOCK)
  assert.ok(pending instanceof Promise)
  parts[1].resolve(new Map([[4, block(4)]]))
  assert.deepEqual(await pending, block(4))
  assert.deepEqual(disk.read(4 * BLOCK, BLOCK), block(4))
})

test('a block no part holds is zeros once every part is here', async () => {
  const { disk, parts } = base(2)
  parts[0].resolve(new Map())
  const pending = disk.read(7 * BLOCK, BLOCK)
  assert.ok(pending instanceof Promise)
  parts[1].resolve(new Map())
  assert.deepEqual(await pending, block(0))
  assert.deepEqual(disk.read(7 * BLOCK, BLOCK), block(0))
})

test('a read that is not on block boundaries takes each block\'s share', async () => {
  const { disk, parts } = base(1)
  parts[0].resolve(new Map([[1, block(1)], [3, block(3)]]))
  await parts[0].promise
  // The end of block 1, all of block 2 (in no part) and the start of block 3.
  const got = disk.read(2 * BLOCK - 512, BLOCK + 1024)
  assert.equal(got.length, BLOCK + 1024)
  assert.deepEqual([got[0], got[511], got[512], got[BLOCK + 511], got[BLOCK + 512], got.at(-1)], [1, 1, 0, 0, 3, 3])
})

test('a part that fails fails the reads that need it, not the others', async () => {
  const { disk, parts } = base(2)
  parts[0].resolve(new Map([[0, block(1)]]))
  await parts[0].promise
  const pending = disk.read(5 * BLOCK, BLOCK)
  parts[1].reject(new Error('HTTP 404'))
  await assert.rejects(pending, /HTTP 404/)
  await assert.rejects(async () => disk.read(5 * BLOCK, BLOCK), /HTTP 404/)
  assert.deepEqual(disk.read(0, BLOCK), block(1))
})
