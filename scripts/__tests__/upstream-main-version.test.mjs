import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const workflowPath = new URL('../../.github/workflows/upstream-theme-sync.yml', import.meta.url)

const workflow = await readFile(workflowPath, 'utf8')

test('all upstream syncs build the discovered latest published release tag', () => {
  assert.match(workflow, /steps\.upstream_release\.outputs\.tag/)
  assert.match(workflow, /refs\/tags\/\$\{UPSTREAM_RELEASE_TAG\}:\$\{UPSTREAM_RELEASE_REF\}/)
  assert.match(workflow, /git worktree add --detach \"\$GENERATED_DIR\" \"\$UPSTREAM_RELEASE_REF\"/)
  assert.match(workflow, /\[\[ \"\$DISCOVERED_UPSTREAM_RELEASE\" != \"true\" \]\]/)
  assert.doesNotMatch(workflow, /upstream_ref:|UPSTREAM_REF|FETCH_HEAD/)
  assert.doesNotMatch(workflow, /MAIN_UPSTREAM_VERSION/)
})

test('latest themed release validation accepts the v0.2 release line', () => {
  assert.match(workflow, /\^v\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+\$/)
  assert.doesNotMatch(workflow, /\^v0\\\.1\\\.\[0-9\]\+\$/)
})

test('upstream sync validates the source VERSION inside a published release tag', () => {
  assert.match(workflow, /TAG_UPSTREAM_VERSION=.*git show "\$UPSTREAM_RELEASE_REF":backend\/cmd\/server\/VERSION/)
  assert.match(workflow, /RELEASE_VERSION_FROM_TAG=/)
  assert.match(workflow, /contains invalid VERSION/)
})

test('published upstream releases keep source VERSION metadata', () => {
  assert.match(workflow, /UPSTREAM_SOURCE_VERSION=.*git -C "\$GENERATED_DIR" show HEAD:backend\/cmd\/server\/VERSION/)
  assert.match(workflow, /echo "UPSTREAM_SOURCE_VERSION=\$UPSTREAM_SOURCE_VERSION"/)
  assert.match(workflow, /UPSTREAM_RELEASE_PUBLISHED/)
  assert.match(workflow, /No published Sub2API release was found; refusing to build a branch snapshot/)
})

test('repository releases initialize upstream release metadata before exporting it', () => {
  const repositorySourceBlock = workflow.match(
    /if \[\[ "\$REPOSITORY_RELEASE" == "true" \]\]; then([\s\S]*?)\n          else/
  )?.[1]

  assert.ok(repositorySourceBlock)
  assert.match(repositorySourceBlock, /UPSTREAM_RELEASE_PUBLISHED=false/)
  assert.match(repositorySourceBlock, /RELEASE_KIND=\"repository\"/)
})

test('repository releases derive the actual upstream version from the synchronized release marker', async (t) => {
  const normalized = workflow.replaceAll('\r\n', '\n')
  const start = normalized.indexOf('            if [[ -f "$GENERATED_DIR/.apophis-repository-upstream-tag" ]]; then')
  const end = normalized.indexOf('\n            UPSTREAM_SHA=', start)
  assert.ok(start >= 0 && end > start)
  const block = normalized.slice(start, end)
  const root = await mkdtemp(path.join(os.tmpdir(), 'repository upstream version '))
  t.after(() => rm(root, { recursive: true, force: true }))
  const marker = path.join(root, '.apophis-repository-upstream-tag')
  const bash = process.env.BASH_PATH || (process.platform === 'win32' ? 'D:/Program Files/Git/bin/bash.exe' : 'bash')
  const run = () => spawnSync(bash, ['-c', block + '\nprintf "%s" "$UPSTREAM_SOURCE_VERSION"'], {
    encoding: 'utf8', windowsHide: true,
    env: { ...process.env, GENERATED_DIR: root.replaceAll('\\', '/'), UPSTREAM_SOURCE_VERSION: '0.2.29' },
  })
  assert.equal(run().stdout, '0.2.29')
  await writeFile(marker, 'v0.2.30\r\n')
  const current = run()
  assert.equal(current.status, 0, current.stderr)
  assert.equal(current.stdout, '0.2.30')
  for (const invalid of ['', 'main', '0.2.30', 'v0.2.30-rc.1', 'v0.2.30;exit 0']) {
    await writeFile(marker, invalid)
    const result = run()
    assert.notEqual(result.status, 0, invalid)
    assert.match(result.stderr, /Invalid synchronized repository upstream release tag/)
  }
})

test('the next themed version increments from the latest published themed Release', () => {
  assert.match(workflow, /repos\/\$\{GITHUB_REPOSITORY\}\/releases\/latest/)
  assert.match(workflow, /LATEST_RELEASE_TAG=.*jq -r '\.tag_name \/\/ \"\"'/)
  assert.match(workflow, /LATEST_RELEASE_VERSION=\"\$\{LATEST_RELEASE_TAG#v\}\"/)
  assert.match(workflow, /node scripts\/next-release-version\.mjs \"\$LATEST_RELEASE_VERSION\"/)
})
