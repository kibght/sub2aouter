import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { syncInfiniteCanvas } from '../sync-infinite-canvas.mjs'

const submodulePath = 'integrations/infinite-canvas'
const scriptPath = fileURLToPath(new URL('../sync-infinite-canvas.mjs', import.meta.url))

function git(root, args) {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }).trim()
}

function configure(root) {
  git(root, ['config', 'user.name', 'Canvas Sync Test'])
  git(root, ['config', 'user.email', 'canvas-sync@example.com'])
}

async function fixture(t, { annotated = false } = {}) {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'canvas-sync-'))
  t.after(() => rm(temporaryRoot, { recursive: true, force: true }))
  const upstream = path.join(temporaryRoot, 'upstream')
  const remote = path.join(temporaryRoot, 'upstream.git')
  const root = path.join(temporaryRoot, 'repository')
  const canvas = path.join(root, submodulePath)
  git(temporaryRoot, ['init', '--initial-branch=main', upstream])
  configure(upstream)
  await writeFile(path.join(upstream, '.gitattributes'), '* -text\n')
  await writeFile(path.join(upstream, 'VERSION'), 'v1.0.0\n')
  await writeFile(path.join(upstream, 'source.txt'), 'original canvas\n')
  git(upstream, ['add', '--all'])
  git(upstream, ['commit', '-m', 'canvas 1.0.0'])
  git(upstream, ['tag', 'v1.0.0'])
  const currentSha = git(upstream, ['rev-parse', 'HEAD'])

  await writeFile(path.join(upstream, 'VERSION'), 'v1.1.0\n')
  await writeFile(path.join(upstream, 'source.txt'), 'released canvas\n')
  git(upstream, ['add', '--all'])
  git(upstream, ['commit', '-m', 'canvas 1.1.0'])
  git(upstream, annotated ? ['tag', '-a', 'v1.1.0', '-m', 'Published canvas'] : ['tag', 'v1.1.0'])
  const latestSha = git(upstream, ['rev-parse', 'HEAD'])
  await writeFile(path.join(upstream, 'unreleased.txt'), 'unpublished branch change\n')
  git(upstream, ['add', '--all'])
  git(upstream, ['commit', '-m', 'unreleased canvas work'])
  const mainSha = git(upstream, ['rev-parse', 'HEAD'])
  git(temporaryRoot, ['clone', '--bare', upstream, remote])

  git(temporaryRoot, ['init', '--initial-branch=main', root])
  configure(root)
  git(root, ['-c', 'protocol.file.allow=always', 'submodule', 'add', remote, submodulePath])
  git(canvas, ['checkout', '--detach', currentSha])
  await writeFile(path.join(root, 'repository-only.txt'), 'keep the repository customization\n')
  await writeFile(path.join(root, '.apophis-canvas-sha'), `${currentSha}\n`)
  git(root, ['add', '--all'])
  git(root, ['commit', '-m', 'integrate canvas'])
  return { temporaryRoot, upstream, remote, root, canvas, currentSha, latestSha, mainSha }
}

function release(tag = 'v1.1.0') {
  return { found: true, tag, id: '42', publishedAt: '2026-11-25T08:35:09Z' }
}

function options(data, overrides = {}) {
  return {
    root: data.root,
    fetchRelease: async () => release(),
    validate: async () => {},
    ...overrides,
  }
}

async function snapshot(data) {
  return {
    parentHead: git(data.root, ['rev-parse', 'HEAD']),
    gitlink: git(data.root, ['ls-files', '--stage', '--', submodulePath]),
    parentStatus: git(data.root, ['status', '--porcelain', '--untracked-files=all']),
    canvasHead: git(data.canvas, ['rev-parse', 'HEAD']),
    canvasStatus: git(data.canvas, ['status', '--porcelain', '--untracked-files=all']),
    source: await readFile(path.join(data.canvas, 'source.txt'), 'utf8'),
    marker: await readFile(path.join(data.root, '.apophis-canvas-sha'), 'utf8'),
  }
}

test('default check reports the formal release without checking out or validating a branch snapshot', async (t) => {
  const data = await fixture(t)
  const before = await snapshot(data)
  let releaseRequests = 0
  const result = await syncInfiniteCanvas(options(data, {
    fetchRelease: async () => { releaseRequests += 1; return release() },
    validate: async () => assert.fail('Check must not run the build'),
  }))

  assert.equal(result.current_sha, data.currentSha)
  assert.equal(result.latest_sha, data.latestSha)
  assert.notEqual(result.latest_sha, data.mainSha)
  assert.equal(result.release_tag, 'v1.1.0')
  assert.equal(result.version, 'v1.1.0')
  assert.equal(result.changed, true)
  assert.equal(releaseRequests, 1)
  assert.deepEqual(await snapshot(data), before)
})

test('apply validates isolated released source before updating only the submodule checkout', async (t) => {
  const data = await fixture(t)
  await writeFile(path.join(data.root, 'repository-only.txt'), 'uncommitted customization\n')
  const before = await snapshot(data)
  let candidate
  let validations = 0
  const result = await syncInfiniteCanvas(options(data, {
    apply: true,
    validate: async ({ root, candidateRoot, version, targetSha }) => {
      validations += 1
      candidate = candidateRoot
      assert.equal(path.resolve(root), path.resolve(data.root))
      assert.equal(version, 'v1.1.0')
      assert.equal(targetSha, data.latestSha)
      assert.notEqual(path.resolve(candidateRoot), path.resolve(data.canvas))
      assert.equal(git(candidateRoot, ['rev-parse', 'HEAD']), data.latestSha)
      assert.equal(git(data.canvas, ['rev-parse', 'HEAD']), data.currentSha)
      assert.equal(await readFile(path.join(candidateRoot, 'source.txt'), 'utf8'), 'released canvas\n')
      await writeFile(path.join(candidateRoot, 'source.txt'), 'temporary adapter patch\n')
    },
  }))

  assert.equal(validations, 1)
  assert.equal(result.changed, true)
  assert.equal(git(data.canvas, ['rev-parse', 'HEAD']), data.latestSha)
  assert.equal(await readFile(path.join(data.canvas, 'source.txt'), 'utf8'), 'released canvas\n')
  assert.equal(git(data.canvas, ['status', '--porcelain']), '')
  assert.equal(git(data.root, ['rev-parse', 'HEAD']), before.parentHead)
  assert.equal(git(data.root, ['ls-files', '--stage', '--', submodulePath]), before.gitlink)
  assert.equal(await readFile(path.join(data.root, '.apophis-canvas-sha'), 'utf8'), before.marker)
  assert.equal(await readFile(path.join(data.root, 'repository-only.txt'), 'utf8'), 'uncommitted customization\n')
  await assert.rejects(readFile(path.join(candidate, 'source.txt')), { code: 'ENOENT' })

  const after = await snapshot(data)
  const second = await syncInfiniteCanvas(options(data, {
    apply: true,
    validate: async () => assert.fail('An unchanged release must not be built again'),
  }))
  assert.equal(second.current_sha, data.latestSha)
  assert.equal(second.changed, false)
  assert.deepEqual(await snapshot(data), after)
})

test('an already synchronized formal release is a no-op', async (t) => {
  const data = await fixture(t)
  const before = await snapshot(data)
  const result = await syncInfiniteCanvas(options(data, {
    apply: true,
    fetchRelease: async () => release('v1.0.0'),
    validate: async () => assert.fail('An unchanged release must skip validation'),
  }))
  assert.equal(result.changed, false)
  assert.equal(result.version, 'v1.0.0')
  assert.deepEqual(await snapshot(data), before)
})

test('check and apply preserve a manually advanced snapshot of the same formal release', async (t) => {
  const data = await fixture(t)
  git(data.canvas, ['checkout', '--detach', data.mainSha])
  const before = await snapshot(data)
  for (const apply of [false, true]) {
    const result = await syncInfiniteCanvas(options(data, {
      apply,
      validate: async () => assert.fail('An ahead-of-release snapshot must not be replaced or rebuilt'),
    }))
    assert.equal(result.current_sha, data.mainSha)
    assert.equal(result.latest_sha, data.latestSha)
    assert.equal(result.release_tag, 'v1.1.0')
    assert.equal(result.version, 'v1.1.0')
    assert.equal(result.changed, false)
    assert.equal(result.ahead_of_release, true)
    assert.deepEqual(await snapshot(data), before)
  }
})

test('ahead-of-release snapshots compare numeric VERSION values and keep the current spelling', async (t) => {
  const data = await fixture(t)
  await writeFile(path.join(data.upstream, 'VERSION'), '1.1.0\n')
  git(data.upstream, ['add', '--all'])
  git(data.upstream, ['commit', '-m', 'same version without prefix'])
  git(data.upstream, ['push', data.remote, 'main'])
  const advancedSha = git(data.upstream, ['rev-parse', 'HEAD'])
  git(data.canvas, ['fetch', 'origin', 'main'])
  git(data.canvas, ['checkout', '--detach', advancedSha])
  const before = await snapshot(data)
  const result = await syncInfiniteCanvas(options(data, { apply: true }))
  assert.equal(result.current_sha, advancedSha)
  assert.equal(result.latest_sha, data.latestSha)
  assert.equal(result.version, '1.1.0')
  assert.equal(result.changed, false)
  assert.equal(result.ahead_of_release, true)
  assert.deepEqual(await snapshot(data), before)
})

test('a shallow manually advanced snapshot remains ahead without fetching main', async (t) => {
  const data = await fixture(t)
  git(data.canvas, ['checkout', '--detach', data.mainSha])
  const shallow = git(data.canvas, ['rev-parse', '--git-path', 'shallow'])
  await writeFile(path.isAbsolute(shallow) ? shallow : path.resolve(data.canvas, shallow), `${data.mainSha}\n`)
  const before = await snapshot(data)
  const result = await syncInfiniteCanvas(options(data, { apply: true }))
  assert.equal(result.current_sha, data.mainSha)
  assert.equal(result.latest_sha, data.latestSha)
  assert.equal(result.changed, false)
  assert.equal(result.ahead_of_release, true)
  assert.deepEqual(await snapshot(data), before)
})

test('a future higher formal release advances a manually advanced snapshot', async (t) => {
  const data = await fixture(t)
  git(data.canvas, ['checkout', '--detach', data.mainSha])
  await writeFile(path.join(data.upstream, 'VERSION'), 'v1.2.0\n')
  git(data.upstream, ['add', '--all'])
  git(data.upstream, ['commit', '-m', 'publish subsequent release'])
  git(data.upstream, ['tag', 'v1.2.0'])
  git(data.upstream, ['push', data.remote, 'refs/tags/v1.2.0'])
  const futureSha = git(data.upstream, ['rev-parse', 'HEAD'])
  let validated = false
  const result = await syncInfiniteCanvas(options(data, {
    apply: true,
    fetchRelease: async () => release('v1.2.0'),
    validate: async ({ targetSha }) => { validated = true; assert.equal(targetSha, futureSha) },
  }))
  assert.equal(validated, true)
  assert.equal(result.current_sha, data.mainSha)
  assert.equal(result.latest_sha, futureSha)
  assert.equal(result.version, 'v1.2.0')
  assert.equal(result.changed, true)
  assert.equal(result.ahead_of_release, false)
  assert.equal(git(data.canvas, ['rev-parse', 'HEAD']), futureSha)
})

test('ahead-of-release snapshots with a higher or lower VERSION remain rejected', async (t) => {
  const data = await fixture(t)
  for (const version of ['v1.0.0', 'v1.2.0']) {
    await writeFile(path.join(data.upstream, 'VERSION'), `${version}\n`)
    git(data.upstream, ['add', '--all'])
    git(data.upstream, ['commit', '-m', `unpublished version ${version}`])
    git(data.upstream, ['push', data.remote, 'main'])
    const advancedSha = git(data.upstream, ['rev-parse', 'HEAD'])
    git(data.canvas, ['fetch', 'origin', 'main'])
    git(data.canvas, ['checkout', '--detach', advancedSha])
    const before = await snapshot(data)
    for (const apply of [false, true]) {
      await assert.rejects(syncInfiniteCanvas(options(data, { apply })), /ahead-of-release VERSION must match/)
      assert.deepEqual(await snapshot(data), before)
    }
  }
})

test('a same-version snapshot on a divergent branch is not ahead of the formal release', async (t) => {
  const data = await fixture(t)
  configure(data.canvas)
  await writeFile(path.join(data.canvas, 'VERSION'), 'v1.1.0\n')
  git(data.canvas, ['add', '--all'])
  git(data.canvas, ['commit', '-m', 'divergent same-version snapshot'])
  const before = await snapshot(data)
  for (const apply of [false, true]) {
    await assert.rejects(syncInfiniteCanvas(options(data, { apply })), /downgrade or cross-grade/)
    assert.deepEqual(await snapshot(data), before)
  }
})

test('annotated release tags resolve to their commit rather than the tag object', async (t) => {
  const data = await fixture(t, { annotated: true })
  const result = await syncInfiniteCanvas(options(data))
  assert.equal(result.latest_sha, data.latestSha)
  assert.notEqual(result.latest_sha, git(data.upstream, ['rev-parse', 'refs/tags/v1.1.0']))
})

test('a newly published release is resolved even when absent from the initialized submodule', async (t) => {
  const data = await fixture(t)
  await writeFile(path.join(data.upstream, 'VERSION'), 'v1.2.0\n')
  git(data.upstream, ['add', '--all'])
  git(data.upstream, ['commit', '-m', 'canvas 1.2.0'])
  git(data.upstream, ['tag', 'v1.2.0'])
  git(data.upstream, ['push', data.remote, 'refs/tags/v1.2.0'])
  const newReleaseSha = git(data.upstream, ['rev-parse', 'HEAD'])
  const before = await snapshot(data)
  const result = await syncInfiniteCanvas(options(data, {
    fetchRelease: async () => release('v1.2.0'),
  }))
  assert.equal(result.latest_sha, newReleaseSha)
  assert.equal(result.version, 'v1.2.0')
  assert.deepEqual(await snapshot(data), before)
})

test('shallow initialized submodules can validate ancestry and apply a newer formal release', async (t) => {
  const data = await fixture(t)
  const shallow = git(data.canvas, ['rev-parse', '--git-path', 'shallow'])
  const shallowPath = path.isAbsolute(shallow) ? shallow : path.resolve(data.canvas, shallow)
  await writeFile(shallowPath, `${data.currentSha}\n`)
  assert.equal(git(data.canvas, ['rev-parse', '--is-shallow-repository']), 'true')
  const before = await snapshot(data)
  const checked = await syncInfiniteCanvas(options(data))
  assert.equal(checked.latest_sha, data.latestSha)
  assert.deepEqual(await snapshot(data), before)
  const applied = await syncInfiniteCanvas(options(data, { apply: true }))
  assert.equal(applied.latest_sha, data.latestSha)
  assert.equal(git(data.canvas, ['rev-parse', 'HEAD']), data.latestSha)
  assert.equal(git(data.canvas, ['status', '--porcelain']), '')
})

test('a release tag and its source VERSION must identify the same version', async (t) => {
  const data = await fixture(t)
  git(data.upstream, ['tag', 'v1.1.1', data.latestSha])
  git(data.upstream, ['push', data.remote, 'refs/tags/v1.1.1'])
  const before = await snapshot(data)
  await assert.rejects(syncInfiniteCanvas(options(data, {
    apply: true,
    fetchRelease: async () => release('v1.1.1'),
    validate: async () => assert.fail('Mismatched versions must fail before validation'),
  })))
  assert.deepEqual(await snapshot(data), before)
})

test('a descendant commit cannot downgrade the canvas VERSION', async (t) => {
  const data = await fixture(t)
  await writeFile(path.join(data.upstream, 'VERSION'), 'v0.9.0\n')
  git(data.upstream, ['add', '--all'])
  git(data.upstream, ['commit', '-m', 'lower version on descendant commit'])
  git(data.upstream, ['tag', 'v0.9.0'])
  git(data.upstream, ['push', data.remote, 'refs/tags/v0.9.0'])
  const before = await snapshot(data)
  await assert.rejects(syncInfiniteCanvas(options(data, {
    apply: true,
    fetchRelease: async () => release('v0.9.0'),
    validate: async () => assert.fail('A version downgrade must fail before validation'),
  })))
  assert.deepEqual(await snapshot(data), before)
})

test('a moved release tag cannot advance to a descendant with the same VERSION', async (t) => {
  const data = await fixture(t)
  git(data.canvas, ['checkout', '--detach', data.latestSha])
  git(data.canvas, ['tag', '--delete', 'v1.1.0'])
  git(data.temporaryRoot, [`--git-dir=${data.remote}`, 'update-ref', 'refs/tags/v1.1.0', data.mainSha])
  const before = await snapshot(data)
  await assert.rejects(syncInfiniteCanvas(options(data, {
    apply: true,
    validate: async () => assert.fail('A moved same-version release must fail before validation'),
  })))
  assert.deepEqual(await snapshot(data), before)
})

test('checkout preserves ignored local files when a release starts tracking the same path', async (t) => {
  const data = await fixture(t)
  const exclude = git(data.canvas, ['rev-parse', '--git-path', 'info/exclude'])
  await writeFile(path.isAbsolute(exclude) ? exclude : path.resolve(data.canvas, exclude), 'local-cache.txt\n')
  await writeFile(path.join(data.canvas, 'local-cache.txt'), 'user ignored cache\n')
  await writeFile(path.join(data.upstream, 'VERSION'), 'v1.2.0\n')
  await writeFile(path.join(data.upstream, 'local-cache.txt'), 'upstream tracked file\n')
  git(data.upstream, ['add', '--all'])
  git(data.upstream, ['commit', '-m', 'track former local file'])
  git(data.upstream, ['tag', 'v1.2.0'])
  git(data.upstream, ['push', data.remote, 'refs/tags/v1.2.0'])
  const before = await snapshot(data)
  await assert.rejects(syncInfiniteCanvas(options(data, {
    apply: true,
    fetchRelease: async () => release('v1.2.0'),
  })))
  assert.deepEqual(await snapshot(data), before)
  assert.equal(await readFile(path.join(data.canvas, 'local-cache.txt'), 'utf8'), 'user ignored cache\n')
})

test('CLI defaults to check and exposes the selected release through JSON and GitHub outputs', async (t) => {
  const data = await fixture(t)
  const output = path.join(data.temporaryRoot, 'github-output.txt')
  const before = await snapshot(data)
  const result = spawnSync(process.execPath, [scriptPath,
    '--root', data.root, '--release-tag', 'v1.1.0', '--expected-sha', data.latestSha,
    '--github-output', output,
  ], { encoding: 'utf8', windowsHide: true })
  assert.equal(result.status, 0, result.stderr)
  const descriptor = JSON.parse(result.stdout)
  assert.equal(descriptor.current_sha, data.currentSha)
  assert.equal(descriptor.latest_sha, data.latestSha)
  assert.equal(descriptor.release_tag, 'v1.1.0')
  assert.equal(descriptor.changed, true)
  assert.equal(descriptor.version, 'v1.1.0')
  const outputs = Object.fromEntries((await readFile(output, 'utf8')).trim().split('\n').map((line) => line.split('=')))
  assert.equal(outputs.latest_sha, descriptor.latest_sha)
  assert.equal(outputs.release_tag, descriptor.release_tag)
  assert.equal(outputs.changed, 'true')
  assert.deepEqual(await snapshot(data), before)

  for (const args of [['--check', '--apply'], ['--root'], ['--unknown']]) {
    const invalid = spawnSync(process.execPath, [scriptPath, ...args], { encoding: 'utf8', windowsHide: true })
    assert.notEqual(invalid.status, 0)
    assert.notEqual(invalid.stderr.trim(), '')
    assert.deepEqual(await snapshot(data), before)
  }
})

test('a pinned apply reuses the selected release without querying latest again', async (t) => {
  const data = await fixture(t)
  const result = await syncInfiniteCanvas(options(data, {
    apply: true,
    releaseTag: 'v1.1.0',
    expectedSha: data.latestSha,
    fetchRelease: async () => assert.fail('Pinned apply must not rediscover latest'),
  }))
  assert.equal(result.latest_sha, data.latestSha)
  assert.equal(git(data.canvas, ['rev-parse', 'HEAD']), data.latestSha)
})

test('incomplete or mismatched pinned targets are rejected without changing the checkout', async (t) => {
  const data = await fixture(t)
  const before = await snapshot(data)
  for (const target of [
    { releaseTag: 'v1.1.0' },
    { expectedSha: data.latestSha },
    { releaseTag: 'v1.1.0', expectedSha: data.mainSha },
  ]) {
    await assert.rejects(syncInfiniteCanvas(options(data, { apply: true, ...target })))
    assert.deepEqual(await snapshot(data), before)
  }
})

test('missing formal releases and discovery errors never fall back to main', async (t) => {
  const data = await fixture(t)
  const before = await snapshot(data)
  for (const fetchRelease of [
    async () => ({ found: false, tag: '', id: '', publishedAt: '' }),
    async () => { throw new Error('GitHub authentication failed') },
    async () => { throw new Error('GitHub rate limit exceeded') },
    async () => { throw new Error('GitHub transport failed') },
  ]) {
    await assert.rejects(syncInfiniteCanvas(options(data, {
      apply: true,
      fetchRelease,
      validate: async () => assert.fail('Failed discovery must not validate a branch'),
    })))
    assert.deepEqual(await snapshot(data), before)
  }
})

test('invalid release references do not reach checkout or validation', async (t) => {
  const data = await fixture(t)
  const before = await snapshot(data)
  for (const tag of ['--upload-pack=malicious', '../main', 'v1.1.0\nmain', 'missing-release']) {
    await assert.rejects(syncInfiniteCanvas(options(data, {
      apply: true,
      fetchRelease: async () => release(tag),
      validate: async () => assert.fail('Invalid release must not validate'),
    })))
    assert.deepEqual(await snapshot(data), before)
  }
})

test('dirty tracked or untracked canvas files are preserved and stop synchronization', async (t) => {
  const data = await fixture(t)
  await writeFile(path.join(data.canvas, 'source.txt'), 'user canvas changes\n')
  await writeFile(path.join(data.canvas, 'user-note.txt'), 'keep this untracked file\n')
  const before = await snapshot(data)
  await assert.rejects(syncInfiniteCanvas(options(data, { apply: true })))
  assert.deepEqual(await snapshot(data), before)
  assert.equal(await readFile(path.join(data.canvas, 'user-note.txt'), 'utf8'), 'keep this untracked file\n')
})

test('an exported canvas directory without its own Git metadata cannot fall back to the parent repository', async (t) => {
  const data = await fixture(t)
  const parentHead = git(data.root, ['rev-parse', 'HEAD'])
  const gitlink = git(data.root, ['ls-files', '--stage', '--', submodulePath])
  await rm(path.join(data.canvas, '.git'))
  assert.equal(path.resolve(git(data.canvas, ['rev-parse', '--show-toplevel'])), path.resolve(data.root))
  await assert.rejects(syncInfiniteCanvas(options(data, { apply: true })))
  assert.equal(git(data.root, ['rev-parse', 'HEAD']), parentHead)
  assert.equal(git(data.root, ['ls-files', '--stage', '--', submodulePath]), gitlink)
  assert.equal(await readFile(path.join(data.canvas, 'source.txt'), 'utf8'), 'original canvas\n')
})

test('a canvas directory must be the registered Git submodule', async (t) => {
  const data = await fixture(t)
  git(data.root, ['rm', '--cached', submodulePath])
  const before = await snapshot(data)
  await assert.rejects(syncInfiniteCanvas(options(data, { apply: true })))
  assert.deepEqual(await snapshot(data), before)
})

test('a different submodule origin is rejected before source is updated', async (t) => {
  const data = await fixture(t)
  git(data.canvas, ['remote', 'set-url', 'origin', path.join(data.temporaryRoot, 'different-upstream.git')])
  const before = await snapshot(data)
  await assert.rejects(syncInfiniteCanvas(options(data, { apply: true })))
  assert.deepEqual(await snapshot(data), before)
})

test('downgrades and unrelated release histories are rejected', async (t) => {
  const data = await fixture(t)
  git(data.canvas, ['checkout', '--detach', data.latestSha])
  const newer = await snapshot(data)
  await assert.rejects(syncInfiniteCanvas(options(data, {
    apply: true,
    fetchRelease: async () => release('v1.0.0'),
  })))
  assert.deepEqual(await snapshot(data), newer)

  git(data.upstream, ['checkout', '--orphan', 'unrelated'])
  await writeFile(path.join(data.upstream, 'VERSION'), 'v2.0.0\n')
  git(data.upstream, ['add', '--all'])
  git(data.upstream, ['commit', '-m', 'unrelated release'])
  git(data.upstream, ['tag', 'v2.0.0'])
  git(data.upstream, ['push', data.remote, 'refs/tags/v2.0.0'])
  await assert.rejects(syncInfiniteCanvas(options(data, {
    apply: true,
    fetchRelease: async () => release('v2.0.0'),
  })))
  assert.deepEqual(await snapshot(data), newer)
})

test('a local release tag that disagrees with the remote cannot be silently replaced', async (t) => {
  const data = await fixture(t)
  git(data.canvas, ['tag', '--force', 'v1.1.0', data.currentSha])
  const before = await snapshot(data)
  await assert.rejects(syncInfiniteCanvas(options(data, { apply: true })))
  assert.deepEqual(await snapshot(data), before)
  assert.equal(git(data.canvas, ['rev-parse', 'refs/tags/v1.1.0']), data.currentSha)
})

for (const failure of ['adapter marker missing', 'typecheck failed', 'production build failed', 'integration check failed']) {
  test(`failed isolated validation preserves source and gitlink: ${failure}`, async (t) => {
    const data = await fixture(t)
    const before = await snapshot(data)
    let candidate
    await assert.rejects(syncInfiniteCanvas(options(data, {
      apply: true,
      validate: async ({ candidateRoot }) => {
        candidate = candidateRoot
        await writeFile(path.join(candidateRoot, 'source.txt'), 'incomplete adapter patch\n')
        throw new Error(failure)
      },
    })), { message: failure })
    assert.deepEqual(await snapshot(data), before)
    await assert.rejects(readFile(path.join(candidate, 'source.txt')), { code: 'ENOENT' })
  })
}

test('a release tag moving during validation cannot advance the canvas checkout', async (t) => {
  const data = await fixture(t)
  const before = await snapshot(data)
  await assert.rejects(syncInfiniteCanvas(options(data, {
    apply: true,
    validate: async () => {
      git(data.temporaryRoot, [`--git-dir=${data.remote}`, 'update-ref', 'refs/tags/v1.1.0', data.mainSha])
    },
  })))
  assert.deepEqual(await snapshot(data), before)
})

test('canvas edits made during validation are preserved rather than overwritten', async (t) => {
  const data = await fixture(t)
  const parentHead = git(data.root, ['rev-parse', 'HEAD'])
  const gitlink = git(data.root, ['ls-files', '--stage', '--', submodulePath])
  await assert.rejects(syncInfiniteCanvas(options(data, {
    apply: true,
    validate: async () => {
      await writeFile(path.join(data.canvas, 'source.txt'), 'user edit during build\n')
    },
  })))
  assert.equal(git(data.canvas, ['rev-parse', 'HEAD']), data.currentSha)
  assert.equal(git(data.root, ['rev-parse', 'HEAD']), parentHead)
  assert.equal(git(data.root, ['ls-files', '--stage', '--', submodulePath]), gitlink)
  assert.equal(await readFile(path.join(data.canvas, 'source.txt'), 'utf8'), 'user edit during build\n')
})
