import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { ensureReplace, patchContentModerationRuntimeCacheTest } from '../apply-sub2-infinite-canvas-integration.mjs'

test('ensureReplace rejects partial drift when the sentinel remains', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sub2-canvas-replacement-'))
  const file = path.join(root, 'router.ts')
  const marker = 'meta: { requiresAuth: false, title: "Batch" }'
  const replacement = 'meta: { requiresAuth: true, title: "Infinite Canvas" }'
  const sentinel = 'requiresAuth: true'

  await writeFile(file, `${marker}\n`)
  await ensureReplace(file, marker, replacement, sentinel, false)
  assert.equal(await readFile(file, 'utf8'), `${replacement}\n`)

  await writeFile(file, 'meta: { requiresAuth: true, title: "Broken" }\n')

  await assert.rejects(
    ensureReplace(file, marker, replacement, sentinel, true),
    /Infinite Canvas integration drift/,
  )
  await assert.rejects(
    ensureReplace(file, marker, replacement, sentinel, false),
    /Infinite Canvas integration drift/,
  )
})

test('Canvas cache-test patch supports the upstream cleanup addition', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sub2-canvas-cache-test-'))
  const file = path.join(root, 'content_moderation_runtime_cache_test.go')
  const cleanupLine = '\tt.Cleanup(svc.Stop) // 等本用例触发的后台刷新结束'
  const testBody = (includeCleanup) => [
    'func TestContentModerationRuntimeSnapshotRefreshFailureKeepsStaleConfig(t *testing.T) {',
    '\tsvc := runtimeCacheTestService(repo, time.Nanosecond)',
    ...(includeCleanup ? [cleanupLine] : []),
    '\tinput := runtimeCacheTestInput("blocked")',
    '',
    '\tdecision, err := svc.Check(context.Background(), input)',
    '\trequire.NoError(t, err)',
    '\trequire.True(t, decision.Blocked)',
    '',
    '\trepo.failMultiple(errors.New("database unavailable"))',
    '}',
    ...(includeCleanup ? ['func TestContentModerationRuntimeSnapshotRefreshFailureBacksOff(t *testing.T) {', '\tsvc := runtimeCacheTestService(repo, time.Minute)', cleanupLine, '}'] : []),
    '',
  ].join('\n')

  try {
    for (const includeCleanup of [false, true]) {
      await writeFile(file, testBody(includeCleanup), 'utf8')
      await patchContentModerationRuntimeCacheTest(file)
      const patched = await readFile(file, 'utf8')
      assert.match(patched, /runtimeCacheTestService\(repo, time\.Minute\)/)
      assert.match(patched, /Expire deterministically because coarse clock resolution can make a nanosecond TTL flaky\./)
      assert.equal(patched.split(cleanupLine).length - 1, includeCleanup ? 2 : 0)
      await patchContentModerationRuntimeCacheTest(file, true)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
