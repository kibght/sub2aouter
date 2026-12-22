#!/usr/bin/env node

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { TextDecoder } from 'node:util'

const migrationDirectory = 'backend/migrations'
const fail = (message) => { throw new Error(message) }
const utf8 = new TextDecoder('utf-8', { fatal: true })
const descriptionOf = (name) => {
  const match = /^\d+[a-z]*_([a-z0-9_]+)\.sql$/.exec(name)
  if (!match) fail('Unsupported migration filename: ' + name)
  return match[1]
}
const blobHash = (bytes) => createHash('sha1')
  .update(`blob ${bytes.length}\0`)
  .update(bytes)
  .digest('hex')

function uniqueDescriptions(entries, label) {
  const descriptions = new Map()
  for (const entry of entries) {
    const existing = descriptions.get(entry.description)
    if (existing) fail(`Ambiguous ${label} migration description: ${existing.name}, ${entry.name}`)
    descriptions.set(entry.description, entry)
  }
  return descriptions
}

// Only filenames change. SQL bytes, including comments and line endings, stay intact.
// Missing feature migrations are allowed only before their overlays have run.
export function reconcilePublishedMigrations({ root = '.', baseline, allowMissing = false, checkOnly = false, windowsCheckout = process.platform === 'win32' } = {}) {
  root = path.resolve(root)
  if (!/^[0-9a-f]{40}$/.test(baseline || '')) fail('A full published baseline commit SHA is required')
  const git = (...args) => execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  })
  let resolved
  try { resolved = git('rev-parse', '--verify', baseline + '^{commit}').trim() } catch {
    fail('Published migration baseline commit is unavailable: ' + baseline)
  }
  if (resolved !== baseline) fail('Published migration baseline must identify a commit directly')

  const published = git('ls-tree', '-r', '-z', baseline, '--', migrationDirectory)
    .split('\0').filter(Boolean).flatMap((row) => {
      const separator = row.indexOf('\t')
      const metadata = row.slice(0, separator)
      const file = row.slice(separator + 1)
      if (!file.endsWith('.sql')) return []
      const match = /^(100644|100755) blob ([0-9a-f]{40})$/.exec(metadata)
      const name = file.slice(migrationDirectory.length + 1)
      if (!match || name.includes('/') || file !== migrationDirectory + '/' + name) {
        fail('Published migration must be a regular SQL file: ' + file)
      }
      return [{ name, description: descriptionOf(name), hash: match[2] }]
    })
  if (published.length === 0) fail('Published baseline contains no SQL migrations')
  const publishedByDescription = uniqueDescriptions(published, 'published')
  const publishedByName = new Map(published.map((entry) => [entry.name, entry]))
  const publishedHashes = new Set(published.map((entry) => entry.hash))

  for (const directory of [path.join(root, 'backend'), path.join(root, migrationDirectory)]) {
    const info = lstatSync(directory)
    if (!info.isDirectory() || info.isSymbolicLink()) fail('Migration directory must be a regular directory: ' + directory)
  }
  const directory = path.join(root, migrationDirectory)
  const current = readdirSync(directory).sort().filter((name) => name.endsWith('.sql')).map((name) => {
    const file = path.join(directory, name)
    const info = lstatSync(file)
    if (!info.isFile() || info.isSymbolicLink()) fail('Migration must be a regular SQL file: ' + name)
    const bytes = readFileSync(file)
    try { utf8.decode(bytes) } catch { fail('Migration contains invalid UTF-8: ' + name) }
    const hash = blobHash(bytes)
    // Windows checkouts can expand LF blobs to CRLF. Linux publication must
    // compare the exact bytes that go:embed will include in the release.
    const checkoutHash = windowsCheckout ? blobHash(Buffer.from(bytes.toString('utf8').replaceAll('\r\n', '\n'))) : hash
    return { name, description: descriptionOf(name), hash, checkoutHash }
  })
  uniqueDescriptions(current, 'generated')

  const matched = new Set()
  const renames = []
  for (const entry of current) {
    const sameName = publishedByName.get(entry.name)
    const matches = (original) => original.hash === entry.hash || original.hash === entry.checkoutHash
    if (sameName && !matches(sameName)) fail('Published migration has changed bytes: ' + entry.name)
    const original = publishedByDescription.get(entry.description)
    if (!original) {
      if (publishedHashes.has(entry.hash) || publishedHashes.has(entry.checkoutHash)) fail('Published SQL appeared under an unknown description: ' + entry.name)
      continue
    }
    if (!matches(original)) fail(`Published migration description has changed SQL: ${entry.name} (published as ${original.name})`)
    matched.add(original.name)
    if (original.name !== entry.name) renames.push({ from: entry.name, to: original.name })
  }

  const missing = published.filter((entry) => !matched.has(entry.name)).map((entry) => entry.name)
  if (!allowMissing && missing.length > 0) fail('Published migrations are missing: ' + missing.join(', '))
  if (checkOnly && renames.length > 0) {
    fail('Migration filenames must be reconciled: ' + renames.map(({ from, to }) => from + ' -> ' + to).join(', '))
  }
  // Binding tests are generated before the final SQL filenames are restored.
  const bindingsTest = 'bot_bindings_migration_test.go'
  const testPath = path.join(directory, bindingsTest)
  let updatedTest
  if (!allowMissing && readdirSync(directory).includes(bindingsTest)) {
    if (!lstatSync(testPath).isFile()) fail('Expected a regular file: ' + bindingsTest)
    const original = readFileSync(testPath, 'utf8')
    const updated = original.replace(/FS\.ReadFile\("\d+[a-z]*_(bot_bindings(?:_scope_unique_to_user)?)\.sql"\)/g, (call, description) => {
      const publishedFile = publishedByDescription.get(description)
      return publishedFile ? 'FS.ReadFile("' + publishedFile.name + '")' : call
    })
    if (updated !== original) {
      if (checkOnly) fail('Binding migration test references stale SQL filenames')
      updatedTest = updated
    }
  }
  if (!checkOnly) {
    // All identities and collisions are checked before the first rename.
    for (const { from, to } of renames) renameSync(path.join(directory, from), path.join(directory, to))
    if (updatedTest !== undefined) writeFileSync(testPath, updatedTest)
  }
  return { baseline, renames, missing, publishedCount: published.length }
}

function main(argv) {
  const options = {}
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    if (flag === '--check') options.checkOnly = true
    else if (flag === '--allow-missing') options.allowMissing = true
    else if (flag === '--root' || flag === '--baseline') {
      const value = argv[++index]
      if (!value || value.startsWith('--')) fail('Missing value for ' + flag)
      options[flag.slice(2)] = value
    } else fail('Unknown argument: ' + flag)
  }
  const result = reconcilePublishedMigrations(options)
  console.log(`${options.checkOnly ? 'Verified' : 'Reconciled'} ${result.publishedCount} published migration identities against ${result.baseline}; renamed ${result.renames.length}, pending feature overlays ${result.missing.length}.`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)) } catch (error) {
    console.error('reconcile-published-migrations: ' + error.message)
    process.exitCode = 1
  }
}
