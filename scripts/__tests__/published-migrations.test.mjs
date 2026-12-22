import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { reconcilePublishedMigrations } from '../reconcile-published-migrations.mjs'

const scriptPath = fileURLToPath(new URL('../reconcile-published-migrations.mjs', import.meta.url))
const workflowPath = fileURLToPath(new URL('../../.github/workflows/upstream-theme-sync.yml', import.meta.url))
const publishedSQL = {
  '247_scoped_admin_api_keys.sql': 'CREATE TABLE scoped_admin_api_keys (id BIGINT);\n',
  '253_bot_bindings.sql': Buffer.from('\uFEFF-- Preserve UTF-8 bytes: \u7ed1\u5b9a\r\nCREATE UNIQUE INDEX uq_bot_bindings_active_external ON bot_bindings (external_id);\r\n'),
  '254_bot_bindings_scope_unique_to_user.sql': 'DROP INDEX uq_bot_bindings_active_external;\nCREATE UNIQUE INDEX uq_bot_bindings_active_user_external ON bot_bindings (user_id, external_id);\n',
  '255_bot_checkins.sql': 'CREATE TABLE bot_checkins (id BIGINT);\n',
}

function fixture(t, published = publishedSQL) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'published-migrations-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const directory = path.join(root, 'backend/migrations')
  mkdirSync(directory, { recursive: true })
  const put = (name, bytes) => writeFileSync(path.join(directory, name), bytes)
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: 'pipe', windowsHide: true })
  git('init', '-q')
  git('config', 'core.autocrlf', 'false')
  git('config', 'user.name', 'Published Migration Test')
  git('config', 'user.email', 'migration-test@example.invalid')
  for (const [name, bytes] of Object.entries(published)) put(name, bytes)
  git('add', '.')
  git('commit', '-qm', 'published migration baseline')
  const baseline = git('rev-parse', 'HEAD').trim()
  const replace = (files) => {
    for (const name of readdirSync(directory)) rmSync(path.join(directory, name))
    for (const [name, bytes] of Object.entries(files)) put(name, bytes)
  }
  const snapshot = () => new Map(readdirSync(directory).sort().map((name) => [name, readFileSync(path.join(directory, name))]))
  return { root, directory, baseline, put, replace, snapshot, run: (options = {}) => reconcilePublishedMigrations({ root, baseline, ...options }) }
}

function renumbered() {
  return {
    '247_scoped_admin_api_keys.sql': publishedSQL['247_scoped_admin_api_keys.sql'],
    '247_bot_bindings.sql': publishedSQL['253_bot_bindings.sql'],
    '248_bot_bindings_scope_unique_to_user.sql': publishedSQL['254_bot_bindings_scope_unique_to_user.sql'],
    '250_bot_checkins.sql': publishedSQL['255_bot_checkins.sql'],
    '256_new_upstream_feature.sql': 'ALTER TABLE users ADD COLUMN new_feature BOOLEAN;\n',
  }
}

test('restores published identities without replaying SQL and preserves new upstream migrations byte for byte', (t) => {
  const f = fixture(t)
  const generated = renumbered()
  f.replace(generated)
  const result = f.run()
  assert.deepEqual(result.renames, [
    { from: '247_bot_bindings.sql', to: '253_bot_bindings.sql' },
    { from: '248_bot_bindings_scope_unique_to_user.sql', to: '254_bot_bindings_scope_unique_to_user.sql' },
    { from: '250_bot_checkins.sql', to: '255_bot_checkins.sql' },
  ])
  for (const [name, bytes] of Object.entries(publishedSQL)) assert.deepEqual(readFileSync(path.join(f.directory, name)), Buffer.from(bytes))
  assert.deepEqual(readFileSync(path.join(f.directory, '256_new_upstream_feature.sql')), Buffer.from(generated['256_new_upstream_feature.sql']))
  const ledger = new Set(Object.keys(publishedSQL))
  assert.deepEqual([...f.snapshot().keys()].filter((name) => !ledger.has(name)), ['256_new_upstream_feature.sql'])
  const reconciled = f.snapshot()
  assert.equal(f.run().renames.length, 0)
  assert.equal(f.run({ checkOnly: true }).renames.length, 0)
  assert.deepEqual(f.snapshot(), reconciled)
})

test('check mode reports renamed migrations without changing any bytes', (t) => {
  const f = fixture(t)
  f.replace(renumbered())
  const before = f.snapshot()
  assert.throws(() => f.run({ checkOnly: true }), /filenames must be reconciled/)
  assert.deepEqual(f.snapshot(), before)
})

test('pre-overlay reconciliation permits missing feature SQL while final verification requires every published identity', (t) => {
  const f = fixture(t)
  f.replace({ '247_scoped_admin_api_keys.sql': publishedSQL['247_scoped_admin_api_keys.sql'] })
  const before = f.snapshot()
  assert.deepEqual(f.run({ allowMissing: true }).missing, Object.keys(publishedSQL).slice(1))
  assert.throws(() => f.run({ checkOnly: true }), /Published migrations are missing: 253_bot_bindings/)
  assert.deepEqual(f.snapshot(), before)
  for (const [name, bytes] of Object.entries(publishedSQL)) f.put(name, bytes)
  assert.equal(f.run({ checkOnly: true }).missing.length, 0)
})

test('detects immutable published SQL changes before performing a valid earlier rename', (t) => {
  const f = fixture(t)
  const files = renumbered()
  files['255_bot_checkins.sql'] = 'CREATE TABLE modified_checkins (id BIGINT);\n'
  delete files['250_bot_checkins.sql']
  f.replace(files)
  const before = f.snapshot()
  assert.throws(() => f.run(), /Published migration has changed bytes: 255_bot_checkins/)
  assert.deepEqual(f.snapshot(), before)
})

test('rejects the same description with changed SQL instead of treating it as a new migration', (t) => {
  const f = fixture(t)
  const files = renumbered()
  files['247_bot_bindings.sql'] = Buffer.concat([Buffer.from(files['247_bot_bindings.sql']), Buffer.from('-- changed\n')])
  f.replace(files)
  const before = f.snapshot()
  assert.throws(() => f.run(), /Published migration description has changed SQL: 247_bot_bindings/)
  assert.deepEqual(f.snapshot(), before)
})

for (const duplicateBytes of [true, false]) {
  test(`rejects ambiguous generated descriptions with ${duplicateBytes ? 'identical' : 'different'} bytes`, (t) => {
    const f = fixture(t)
    f.put('247_bot_bindings.sql', duplicateBytes ? publishedSQL['253_bot_bindings.sql'] : 'SELECT 1;\n')
    const before = f.snapshot()
    assert.throws(() => f.run(), /Ambiguous generated migration description/)
    assert.deepEqual(f.snapshot(), before)
  })
}

test('rejects ambiguous published descriptions rather than choosing a migration identity', (t) => {
  const f = fixture(t, { ...publishedSQL, '247_bot_bindings.sql': publishedSQL['253_bot_bindings.sql'] })
  const before = f.snapshot()
  assert.throws(() => f.run(), /Ambiguous published migration description/)
  assert.deepEqual(f.snapshot(), before)
})

test('rejects published SQL copied under an unknown description', (t) => {
  const f = fixture(t)
  f.put('256_unknown_copy.sql', publishedSQL['253_bot_bindings.sql'])
  const before = f.snapshot()
  assert.throws(() => f.run(), /Published SQL appeared under an unknown description/)
  assert.deepEqual(f.snapshot(), before)
})

test('new migrations may share a numeric prefix with preserved published migrations', (t) => {
  const f = fixture(t)
  f.put('253_new_upstream_feature.sql', 'CREATE TABLE upstream_feature (id BIGINT);\n')
  assert.equal(f.run({ checkOnly: true }).renames.length, 0)
})

test('Windows LF-to-CRLF checkout changes preserve all SQL bytes when restoring filenames', (t) => {
  const content = Buffer.from('-- Preserve UTF-8: \u7ed1\u5b9a\nSELECT 1;\n')
  const f = fixture(t, { '253_bot_bindings.sql': content })
  const checkout = Buffer.from(content.toString('utf8').replaceAll('\n', '\r\n'))
  f.replace({ '247_bot_bindings.sql': checkout })
  assert.equal(f.run({ windowsCheckout: true }).renames.length, 1)
  assert.deepEqual(readFileSync(path.join(f.directory, '253_bot_bindings.sql')), checkout)
  assert.equal(f.run({ checkOnly: true, windowsCheckout: true }).renames.length, 0)
})

test('Linux release checks reject CRLF changes to bytes that will be embedded in the binary', (t) => {
  const f = fixture(t, { '253_bot_bindings.sql': 'SELECT 1;\nSELECT 2;\n' })
  f.put('253_bot_bindings.sql', 'SELECT 1;\r\nSELECT 2;\r\n')
  const before = f.snapshot()
  assert.throws(() => f.run({ checkOnly: true, windowsCheckout: false }), /Published migration has changed bytes/)
  assert.deepEqual(f.snapshot(), before)
})

test('invalid UTF-8 is rejected even in a newly added migration before any rename', (t) => {
  const f = fixture(t)
  f.replace(renumbered())
  f.put('256_new_upstream_feature.sql', Buffer.from([0xc3, 0x28]))
  const before = f.snapshot()
  assert.throws(() => f.run(), /Migration contains invalid UTF-8/)
  assert.deepEqual(f.snapshot(), before)
})

test('baseline must be an available immutable full commit SHA', (t) => {
  const f = fixture(t)
  for (const baseline of [undefined, 'HEAD', f.baseline.slice(0, 12), 'a'.repeat(40)]) {
    assert.throws(() => f.run({ baseline }), /baseline commit/)
  }
})

test('CLI supports the staged and strict checks and rejects missing or unknown arguments', (t) => {
  const f = fixture(t)
  const run = (...args) => spawnSync(process.execPath, [scriptPath, '--root', f.root, ...args], { encoding: 'utf8', windowsHide: true })
  const result = run('--baseline', f.baseline, '--allow-missing')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /Reconciled 4 published migration identities/)
  assert.equal(run('--baseline', f.baseline, '--check').status, 0)
  for (const args of [[], ['--baseline'], ['--baseline', f.baseline, '--unknown']]) {
    assert.notEqual(run(...args).status, 0)
  }
})

test('release workflow freezes its published baseline and reconciles before feature overlays with a final strict gate', () => {
  const workflow = readFileSync(workflowPath, 'utf8').replaceAll('\r\n', '\n')
  const resolve = workflow.indexOf('MIGRATION_BASELINE_SHA="$(git rev-parse "${LATEST_RELEASE_REF}^{commit}")"')
  const persist = workflow.indexOf('echo "MIGRATION_BASELINE_SHA=$MIGRATION_BASELINE_SHA" >> "$GITHUB_ENV"')
  const before = workflow.indexOf('name: Reconcile published migration filenames before feature overlays')
  const botBinding = workflow.indexOf('name: Apply bot binding integration')
  const notification = workflow.indexOf('name: Apply balance notification reliability integration')
  const final = workflow.indexOf('name: Verify published migration identities')
  const metadata = workflow.indexOf('name: Write unified release metadata')
  assert.ok(resolve >= 0 && persist > resolve && before > persist)
  assert.ok(before < botBinding && final > notification && final < metadata)
  const preStep = workflow.slice(before, workflow.indexOf('\n      - name:', before + 1))
  const finalStep = workflow.slice(final, workflow.indexOf('\n      - name:', final + 1))
  for (const step of [preStep, finalStep]) {
    assert.match(step, /if: env\.SHOULD_PUBLISH == 'true'/)
    assert.doesNotMatch(step, /repository_release/)
    assert.match(step, /node scripts\/reconcile-published-migrations\.mjs --root "\$GENERATED_DIR" --baseline "\$MIGRATION_BASELINE_SHA"/)
  }
  assert.match(preStep, /--allow-missing/)
  const command = 'node scripts/reconcile-published-migrations.mjs --root "$GENERATED_DIR" --baseline "$MIGRATION_BASELINE_SHA"'
  assert.deepEqual(finalStep.split('\n').map((line) => line.trim()).filter((line) => line.startsWith(command)), [
    command, command + ' --check',
  ])
  assert.doesNotMatch(finalStep, /--allow-missing/)
})

test('bot binding tests follow restored SQL names after upstream takes the next number', (t) => {
  const f = fixture(t)
  const name = 'bot_bindings_migration_test.go'
  const stale = 'FS.ReadFile("254_bot_bindings.sql")\nFS.ReadFile("255_bot_bindings_scope_unique_to_user.sql")\n'
  const expected = 'FS.ReadFile("253_bot_bindings.sql")\nFS.ReadFile("254_bot_bindings_scope_unique_to_user.sql")\n'
  f.replace({
    '247_scoped_admin_api_keys.sql': publishedSQL['247_scoped_admin_api_keys.sql'],
    '253_group_image_price_8k.sql': 'SELECT 1;\n',
    '254_bot_bindings.sql': publishedSQL['253_bot_bindings.sql'],
    '255_bot_bindings_scope_unique_to_user.sql': publishedSQL['254_bot_bindings_scope_unique_to_user.sql'],
    '256_bot_checkins.sql': publishedSQL['255_bot_checkins.sql'],
    [name]: stale,
  })
  assert.equal(f.run().renames.length, 3)
  assert.equal(f.snapshot().get(name).toString(), expected)
  assert.equal(f.run({ checkOnly: true }).renames.length, 0)
  f.put(name, stale)
  assert.throws(() => f.run({ checkOnly: true }), /stale SQL filenames/)
  assert.equal(f.snapshot().get(name).toString(), stale)
  f.run()
  assert.equal(f.snapshot().get(name).toString(), expected)
})
