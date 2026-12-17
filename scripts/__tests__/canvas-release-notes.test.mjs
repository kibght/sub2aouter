import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { canvasNotesFromRevisions, composeReleaseNotes, concreteCanvasSubjects, reviewedRepositoryNotes } from '../lib/release-notes.mjs'

const originalChangelog = '# Changelog\n\n## v1.0.0\n\n- Existing image generation support.\n'
const cspCommit = '5bff288443f21de2fe5ce2c995316264763e6903'

function fixture(t, { subjects = ['feat(sponsors): add Compshare as a new channel sponsor', 'feat(sponsors): add Klong as a new channel sponsor'], version = 'v1.0.0', changelog = originalChangelog, shallow = false } = {}) {
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'canvas-release-notes-'))
  t.after(() => rmSync(temporary, { recursive: true, force: true }))
  const source = path.join(temporary, 'source')
  mkdirSync(source)
  const commands = []
  const git = (cwd, ...args) => {
    commands.push(args)
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: 'pipe', windowsHide: true }).trim()
  }
  git(source, 'init', '-q', '--initial-branch=main')
  git(source, 'config', 'user.name', 'Canvas Notes Test')
  git(source, 'config', 'user.email', 'canvas-notes@example.invalid')
  git(source, 'config', 'core.autocrlf', 'false')
  writeFileSync(path.join(source, 'VERSION'), 'v1.0.0\n')
  writeFileSync(path.join(source, 'CHANGELOG.md'), originalChangelog)
  git(source, 'add', '.')
  git(source, 'commit', '-qm', 'published Canvas release')
  const previousCanvas = git(source, 'rev-parse', 'HEAD')
  for (const [index, subject] of subjects.entries()) {
    writeFileSync(path.join(source, 'sponsors.json'), JSON.stringify({ revision: index }))
    writeFileSync(path.join(source, 'VERSION'), version + '\n')
    writeFileSync(path.join(source, 'CHANGELOG.md'), changelog)
    git(source, 'add', '.')
    git(source, 'commit', '-qm', subject)
  }
  const currentCanvas = git(source, 'rev-parse', 'HEAD')
  let canvasRoot = source
  if (shallow) {
    canvasRoot = path.join(temporary, 'shallow')
    git(temporary, 'clone', '--depth=1', '--', pathToFileURL(source).href, canvasRoot)
    // Match the writer's exact-SHA fetch of the previous binary's source.
    git(canvasRoot, 'fetch', '--depth=1', 'origin', previousCanvas)
  }
  commands.length = 0
  const run = (options = {}) => canvasNotesFromRevisions({
    git, canvasRoot, previousCanvas, currentCanvas,
    previousChangelog: git(canvasRoot, 'show', `${previousCanvas}:CHANGELOG.md`),
    currentChangelog: git(canvasRoot, 'show', `${currentCanvas}:CHANGELOG.md`),
    ...options,
  })
  return { git, source, canvasRoot, previousCanvas, currentCanvas, commands, run }
}

test('same-version source notes recover the full pinned range from a depth-one CI clone', (t) => {
  const f = fixture(t, { shallow: true })
  assert.equal(f.git(f.canvasRoot, 'rev-parse', '--is-shallow-repository'), 'true')
  const result = f.run()
  assert.equal(result.canvasSourceVersion, 'v1.0.0')
  assert.equal(result.canvas, '- feat(sponsors): add Compshare as a new channel sponsor\n- feat(sponsors): add Klong as a new channel sponsor')
  const fetch = f.commands.findIndex((args) => args[0] === 'fetch')
  const ancestry = f.commands.findIndex((args) => args[0] === 'merge-base')
  assert.ok(fetch >= 0 && ancestry > fetch)
  assert.deepEqual(f.commands[fetch], ['fetch', '--unshallow', '--no-tags', 'origin', f.currentCanvas])
  assert.ok(f.commands.some((args) => args.join(' ') === `log --reverse --format=%s ${f.previousCanvas}..${f.currentCanvas}`))
  const body = composeReleaseNotes({ ...result, canvasTag: 'v1.0.0' })
  assert.match(body, /### Infinite Canvas source updates \(VERSION v1\.0\.0\)/)
  assert.doesNotMatch(body, /### Infinite Canvas v1\.0\.0\n|published Canvas release/)
})

test('same-version source notes use only commits after the last deployed source', (t) => {
  const f = fixture(t)
  const firstAddition = f.git(f.source, 'rev-parse', `${f.currentCanvas}^`)
  const result = f.run({ previousCanvas: firstAddition })
  assert.match(result.canvas, /Klong/)
  assert.doesNotMatch(result.canvas, /Compshare|published Canvas release/)
})

test('new concrete changelog entries remain the preferred source for a new Canvas version', (t) => {
  const f = fixture(t, { version: 'v1.1.0', changelog: originalChangelog + '\n- Preserve image reference order.\n' })
  const result = f.run()
  assert.deepEqual(result, { canvas: '- Preserve image reference order.', canvasSourceVersion: '' })
  assert.ok(!f.commands.some((args) => args[0] === 'log' || args[0] === 'fetch'))
  assert.match(composeReleaseNotes({ ...result, canvasTag: 'v1.1.0' }), /### Infinite Canvas v1\.1\.0/)
})

test('a changed Canvas version still requires actual changelog entries', (t) => {
  const f = fixture(t, { version: 'v1.1.0' })
  assert.throws(() => f.run(), /publication requires release notes/)
})

test('same-version synchronization, hash-only and generic subjects cannot replace concrete changes', (t) => {
  const f = fixture(t, { subjects: ['chore: update Infinite Canvas upstream to ' + 'a'.repeat(40), 'Update README.md', 'b'.repeat(40)] })
  assert.throws(() => f.run(), /publication requires release notes/)
  assert.equal(concreteCanvasSubjects(['Merge branch main', 'chore: sync', 'feat(canvas): update upstream to deadbeef', 'fix: update', 'docs: change files', 'chore: release v1.0.0']), '')
})

test('same-version fallback refuses backward history even when commits have concrete subjects', (t) => {
  const f = fixture(t)
  assert.throws(() => f.run({ previousCanvas: f.currentCanvas, currentCanvas: f.previousCanvas }), /refusing downgrade or cross-grade/)
})

test('same-version fallback refuses unrelated history instead of combining branch notes', (t) => {
  const f = fixture(t)
  f.git(f.source, 'checkout', '-qb', 'other', f.previousCanvas)
  writeFileSync(path.join(f.source, 'other.json'), '{}\n')
  f.git(f.source, 'add', '.')
  f.git(f.source, 'commit', '-qm', 'feat(sponsors): add another sponsor')
  const sibling = f.git(f.source, 'rev-parse', 'HEAD')
  assert.throws(() => f.run({ previousCanvas: sibling }), /refusing downgrade or cross-grade/)
})

test('same-version source notes reject revisions with no net source changes', (t) => {
  const f = fixture(t)
  assert.throws(() => f.run({ previousCanvas: f.currentCanvas }), /publication requires release notes/)
})

test('source notes validate immutable revisions and VERSION values', (t) => {
  const f = fixture(t)
  assert.throws(() => f.run({ currentCanvas: 'main' }), /immutable source revisions/)
  assert.throws(() => f.run({ git: () => 'invalid' }), /valid VERSION/)
})

test('source subjects retain upstream UTF-8 and the final notes reject invalid encoding', () => {
  const subject = 'feat(sponsors): 新增卡拉 Khala 赞助商'
  assert.equal(concreteCanvasSubjects([subject]), '- ' + subject)
  assert.throws(() => composeReleaseNotes({ canvas: '- invalid \uFFFD', canvasSourceVersion: 'v1.0.0' }), /encoding/)
})

test('reviewed CSP details appear only when the fix commit is in the unpublished repository range', () => {
  const notes = reviewedRepositoryNotes([cspCommit, 'a'.repeat(40)])
  assert.equal(notes.length, 1)
  const body = composeReleaseNotes({ integrations: notes })
  assert.match(body, /unsafe-eval only on \/canvas-app and its subroutes/)
  assert.match(body, /SCRIPT_CSP_BLOCKED/)
  assert.match(body, /HTTP and cancellation/)
  assert.match(body, /binary with embedded Canvas resources/)
  assert.deepEqual(reviewedRepositoryNotes(['a'.repeat(40)]), [])
  assert.deepEqual(reviewedRepositoryNotes(), [])
  assert.throws(() => reviewedRepositoryNotes(['main']), /immutable commit/)
})

test('writer connects immutable Canvas histories, source headings and reviewed repository details', () => {
  const source = readFileSync(fileURLToPath(new URL('../write-release-notes.mjs', import.meta.url)), 'utf8')
  assert.match(source, /canvasNotesFromRevisions\(\{[\s\S]*previousCanvas, currentCanvas: env\.CURRENT_CANVAS_SHA/)
  assert.match(source, /previousChangelog: git\(canvasRoot, "show", `\$\{previousCanvas\}:CHANGELOG\.md`\)/)
  assert.match(source, /currentChangelog: git\(canvasRoot, "show", `\$\{env\.CURRENT_CANVAS_SHA\}:CHANGELOG\.md`\)/)
  assert.match(source, /git\('\.', 'rev-list', `\$\{base\}\.\.\$\{head\}`\)/)
  assert.match(source, /reviewedRepositoryNotes\(repositoryCommits\)/)
  assert.match(source, /composeReleaseNotes\(\{[^\n]*canvasSourceVersion \}\)/)
})
