import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { applyTheme, checkTheme } from '../lib/theme-overlay.mjs'

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const normalize = (text) => text.replace(/\r\n/g, '\n')

test('private release updater survives upstream generation and repeated theme application', async (t) => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'sub2api-private-updater-'))
  t.after(() => rm(temporary, { recursive: true, force: true }))
  const root = path.join(temporary, 'root')
  const overlay = path.join(temporary, 'overlay')
  const sourceOverlay = path.join(repository, 'theme/apophis')
  const manifest = JSON.parse(await readFile(path.join(sourceOverlay, 'manifest.json'), 'utf8'))
  const patches = manifest.patches.filter((entry) => entry.target.startsWith('backend/'))
  const files = manifest.files.filter((entry) => entry.target.startsWith('backend/'))
  await mkdir(overlay, { recursive: true })
  await writeFile(path.join(overlay, 'manifest.json'), JSON.stringify({ patches, files }))
  for (const entry of [...patches, ...files]) {
    const destination = path.join(overlay, entry.source)
    await mkdir(path.dirname(destination), { recursive: true })
    await writeFile(destination, await readFile(path.join(sourceOverlay, entry.source)))
  }
  for (const target of new Set(patches.map((entry) => entry.target))) {
    const fixture = path.join(repository, 'scripts/__tests__/fixtures/private-updater', path.basename(target) + '.txt')
    await mkdir(path.dirname(path.join(root, target)), { recursive: true })
    await writeFile(path.join(root, target), await readFile(fixture))
  }

  assert.equal((await applyTheme({ root, overlay })).changed, true)
  assert.equal((await checkTheme({ root, overlay })).ok, true)
  assert.equal((await applyTheme({ root, overlay })).changed, false)
  for (const { target } of files) {
    assert.equal(normalize(await readFile(path.join(root, target), 'utf8')),
      normalize(await readFile(path.join(repository, target), 'utf8')), target)
  }
  for (const { target, source } of patches) {
    const replacement = normalize(await readFile(path.join(overlay, source), 'utf8'))
    assert.ok(normalize(await readFile(path.join(root, target), 'utf8')).includes(replacement), source)
    assert.ok(normalize(await readFile(path.join(repository, target), 'utf8')).includes(replacement), target)
  }

  const clientPath = path.join(root, 'backend/internal/repository/github_release_service.go')
  const modified = (await readFile(clientPath, 'utf8')) + '\n// Unrelated upstream addition.\n'
  await writeFile(clientPath, modified)
  assert.equal((await applyTheme({ root, overlay })).changed, false)
  assert.equal(await readFile(clientPath, 'utf8'), modified)
})

test('the complete release overlay remains valid with the private updater', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sub2api-release-overlay-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const overlay = path.join(repository, 'theme/apophis')
  const manifest = JSON.parse(await readFile(path.join(overlay, 'manifest.json'), 'utf8'))
  for (const target of new Set([...manifest.files, ...manifest.patches].map((entry) => entry.target))) {
    let content
    try {
      content = await readFile(path.join(repository, target))
    } catch (error) {
      if (error.code === 'ENOENT') continue
      throw error
    }
    await mkdir(path.dirname(path.join(root, target)), { recursive: true })
    await writeFile(path.join(root, target), content)
  }
  await applyTheme({ root, overlay })
  assert.equal((await checkTheme({ root, overlay })).ok, true)
  assert.equal((await applyTheme({ root, overlay })).changed, false)
})
