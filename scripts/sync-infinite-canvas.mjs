#!/usr/bin/env node

import { spawn } from 'node:child_process'
import { appendFile, lstat, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { fetchLatestRelease } from './lib/github-release.mjs'
import { applyInfiniteCanvasPatches } from './apply-infinite-canvas-patches.mjs'
import { applySub2InfiniteCanvasIntegration } from './apply-sub2-infinite-canvas-integration.mjs'

const CANVAS_PATH = 'integrations/infinite-canvas'
const RELEASE_REF = 'refs/canvas-sync/release'
const SHA_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/

function commandEnvironment(extra = {}) {
  const env = { ...process.env, ...extra, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) {
    delete env[name]
  }
  return env
}

async function runCommand(command, args, { cwd, env = {}, log = false, allowFailure = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd, env: commandEnvironment(env), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (data) => { if (log) process.stderr.write(data); else stdout += data })
    child.stderr.on('data', (data) => { if (log) process.stderr.write(data); else stderr += data })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code !== 0 && !allowFailure) {
        reject(new Error(`${command} ${args[0]} failed (exit ${code}). ${stderr.trim()}`))
      } else resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() })
    })
  })
}

async function git(cwd, args, options = {}) {
  return runCommand('git', args, { cwd, ...options })
}

// Keep the existing workflow's 5/5 Git and 3/10 dependency-install retry policy.
async function retryNetwork(operation, attempts = 5, baseDelaySeconds = 5) {
  for (let attempt = 1; ; attempt += 1) {
    try { return await operation() } catch (error) {
      if (attempt >= attempts) throw error
      const seconds = Math.min(120, baseDelaySeconds * (2 ** (attempt - 1)) + Math.floor(Math.random() * 4))
      console.error(`Network operation failed; retry ${attempt + 1}/${attempts} in ${seconds}s.`)
      await sleep(seconds * 1_000)
    }
  }
}

async function sameDirectory(left, right) {
  const [a, b] = await Promise.all([realpath(left), realpath(right)])
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

async function inspectRepository(root) {
  if (!await sameDirectory(root, (await git(root, ['rev-parse', '--show-toplevel'])).stdout)) {
    throw new Error('--root must name the repository root.')
  }
  const canvasRoot = path.join(root, CANVAS_PATH)
  try { await lstat(path.join(canvasRoot, '.git')) } catch (error) {
    if (error.code !== 'ENOENT') throw error
    throw new Error('Infinite Canvas submodule is not initialized. Preserve any existing files and initialize it in a clean checkout with git submodule update --init --recursive. No files were removed.')
  }
  const canvasTop = (await git(canvasRoot, ['rev-parse', '--show-toplevel'])).stdout
  const superproject = (await git(canvasRoot, ['rev-parse', '--show-superproject-working-tree'])).stdout
  if (!superproject || !await sameDirectory(canvasRoot, canvasTop) || !await sameDirectory(root, superproject)) {
    throw new Error('Infinite Canvas is not the initialized submodule of this repository; refusing to operate on the parent repository.')
  }
  const head = (await git(root, ['rev-parse', 'HEAD'])).stdout
  const recorded = (await git(root, ['ls-tree', 'HEAD', '--', CANVAS_PATH])).stdout
  const index = (await git(root, ['ls-files', '--stage', '--', CANVAS_PATH])).stdout
  if (!/^160000 commit [a-f0-9]+\t/.test(recorded) || !/^160000 [a-f0-9]+ 0\t[^\r\n]+$/.test(index)) {
    throw new Error('Infinite Canvas must be a tracked gitlink without unresolved index conflicts.')
  }
  const currentSha = (await git(canvasRoot, ['rev-parse', 'HEAD'])).stdout
  if ((await git(canvasRoot, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'])).stdout) {
    throw new Error('Infinite Canvas submodule has local changes; preserve or commit them before synchronizing.')
  }
  const origin = (await git(canvasRoot, ['remote', 'get-url', 'origin'])).stdout
  const configured = (await git(root, ['config', '-f', '.gitmodules', '--get', `submodule.${CANVAS_PATH}.url`])).stdout
  if (origin.replace(/\/$/, '') !== configured.replace(/\/$/, '')) {
    throw new Error('Infinite Canvas origin does not match .gitmodules; synchronize the submodule configuration first.')
  }
  return { canvasRoot, head, index, currentSha, origin }
}

async function resolveRemoteTag(state, tag) {
  const ref = `refs/tags/${tag}`
  const output = await retryNetwork(() => git(state.canvasRoot, ['ls-remote', '--tags', '--', state.origin, ref, `${ref}^{}`]))
  const refs = new Map(output.stdout.split(/\r?\n/).filter(Boolean).map((line) => {
    const [sha, name] = line.split(/\s+/)
    return [name, sha]
  }))
  const tagSha = refs.get(ref)
  const sha = refs.get(`${ref}^{}`) || tagSha
  if (!SHA_PATTERN.test(sha || '') || !SHA_PATTERN.test(tagSha || '')) {
    throw new Error(`Published Infinite Canvas release tag is missing or invalid: ${tag}`)
  }
  const local = await git(state.canvasRoot, ['rev-parse', '--verify', '--quiet', ref], { allowFailure: true })
  if (local.code === 0 && local.stdout !== tagSha) {
    throw new Error(`Infinite Canvas release tag moved: ${tag}. Refusing to overwrite the existing local tag.`)
  }
  return { sha, tagSha }
}

async function assertTagUnchanged(state, tag, target) {
  const current = await resolveRemoteTag(state, tag)
  if (current.sha !== target.sha || current.tagSha !== target.tagSha) {
    throw new Error(`Infinite Canvas release tag moved during synchronization: ${tag}`)
  }
}

async function releaseVersion(repositoryRoot, sha, tag) {
  const version = (await git(repositoryRoot, ['show', `${sha}:VERSION`])).stdout
  if (!/^v?\d+\.\d+\.\d+$/.test(version) || version.replace(/^v/, '') !== tag.replace(/^v/, '')) {
    throw new Error(`Infinite Canvas VERSION does not match published release ${tag}: ${version}`)
  }
  return version
}

async function assertVersionNotDowngraded(canvasRoot, currentSha, version) {
  const current = (await git(canvasRoot, ['show', `${currentSha}:VERSION`])).stdout
  if (!/^v?\d+\.\d+\.\d+$/.test(current)) throw new Error(`Invalid current Infinite Canvas VERSION: ${current}`)
  const previous = current.replace(/^v/, '').split('.').map(BigInt)
  const next = version.replace(/^v/, '').split('.').map(BigInt)
  for (let index = 0; index < previous.length; index += 1) {
    if (next[index] > previous[index]) return
    if (next[index] < previous[index]) throw new Error(`Refusing to downgrade Infinite Canvas VERSION: ${current} -> ${version}`)
  }
  throw new Error(`Infinite Canvas release version ${version} was reused for a different source SHA; refusing a moved tag.`)
}

async function aheadOfReleaseVersion(repositoryRoot, currentSha, version) {
  const current = (await git(repositoryRoot, ['show', `${currentSha}:VERSION`])).stdout
  if (!/^v?\d+\.\d+\.\d+$/.test(current)) throw new Error(`Invalid current Infinite Canvas VERSION: ${current}`)
  const currentParts = current.replace(/^v/, '').split('.').map(BigInt)
  const releaseParts = version.replace(/^v/, '').split('.').map(BigInt)
  if (!currentParts.every((part, index) => part === releaseParts[index])) {
    throw new Error(`Infinite Canvas ahead-of-release VERSION must match the published release: ${current} != ${version}`)
  }
  return current
}

export async function validateCanvasCandidate({ root, candidateRoot, version }) {
  await applySub2InfiniteCanvasIntegration({ root, check: true })
  await applyInfiniteCanvasPatches({ root: candidateRoot })
  const buildScript = fileURLToPath(new URL('./build-infinite-canvas.mjs', import.meta.url))
  const options = { cwd: candidateRoot, env: { VITE_BASE: '/canvas-app/' }, log: true }
  await retryNetwork(() => runCommand(process.execPath, [buildScript, '--root', candidateRoot, '--install'], options), 3, 10)
  await runCommand(process.execPath, [buildScript, '--root', candidateRoot, '--typecheck', '--build'], options)
  if ((await readFile(path.join(candidateRoot, 'web/dist/version.txt'), 'utf8')).trim() !== version) {
    throw new Error('Built Infinite Canvas version.txt does not match the selected release.')
  }
}

export async function syncInfiniteCanvas({
  root = '.', apply = false, releaseTag = '', expectedSha = '',
  repository = process.env.CANVAS_REPOSITORY || 'basketikun/infinite-canvas',
  fetchRelease = fetchLatestRelease, validate = validateCanvasCandidate,
} = {}) {
  root = await realpath(path.resolve(root))
  if (Boolean(releaseTag) !== Boolean(expectedSha)) {
    throw new Error('--release-tag and --expected-sha must be supplied together.')
  }
  if (expectedSha && !SHA_PATTERN.test(expectedSha)) throw new Error('Invalid expected Infinite Canvas SHA.')
  const state = await inspectRepository(root)
  if (!releaseTag) {
    const release = await fetchRelease({ repository, token: process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '' })
    if (!release.found || !release.tag) throw new Error('No published Infinite Canvas release was found; refusing to fall back to main.')
    releaseTag = release.tag
  }
  if ((await git(root, ['check-ref-format', `refs/tags/${releaseTag}`], { allowFailure: true })).code !== 0) {
    throw new Error('Invalid Infinite Canvas release tag.')
  }
  const target = await resolveRemoteTag(state, releaseTag)
  if (expectedSha && expectedSha !== target.sha) throw new Error('Infinite Canvas release tag moved or does not match the expected SHA.')
  const result = { current_sha: state.currentSha, latest_sha: target.sha, release_tag: releaseTag, changed: state.currentSha !== target.sha, ahead_of_release: false }
  if (!result.changed) return { ...result, version: await releaseVersion(state.canvasRoot, target.sha, releaseTag) }

  const temporaryBase = await realpath(os.tmpdir())
  const temporaryRoot = await mkdtemp(path.join(temporaryBase, 'infinite-canvas-sync-'))
  try {
    const mirror = path.join(temporaryRoot, 'source.git')
    await git(root, ['clone', '--bare', '--shared', '--no-tags', '--', state.canvasRoot, mirror])
    const fetchArgs = ['fetch', '--no-tags']
    if ((await git(mirror, ['rev-parse', '--is-shallow-repository'])).stdout === 'true') fetchArgs.push('--unshallow')
    fetchArgs.push('--', state.origin, `refs/tags/${releaseTag}:${RELEASE_REF}`)
    await retryNetwork(() => git(mirror, fetchArgs))
    if ((await git(mirror, ['rev-parse', `${RELEASE_REF}^{commit}`])).stdout !== target.sha ||
        (await git(mirror, ['rev-parse', RELEASE_REF])).stdout !== target.tagSha) {
      throw new Error('Infinite Canvas release tag moved while fetching source.')
    }
    result.version = await releaseVersion(mirror, target.sha, releaseTag)
    if ((await git(mirror, ['merge-base', '--is-ancestor', state.currentSha, target.sha], { allowFailure: true })).code !== 0) {
      if ((await git(mirror, ['merge-base', '--is-ancestor', target.sha, state.currentSha], { allowFailure: true })).code === 0) {
        result.version = await aheadOfReleaseVersion(mirror, state.currentSha, result.version)
        return { ...result, changed: false, ahead_of_release: true }
      }
      throw new Error('Refusing to downgrade or cross-grade Infinite Canvas; the current SHA must be an ancestor of the published release.')
    }
    await assertVersionNotDowngraded(state.canvasRoot, state.currentSha, result.version)
    if (!apply) return result

    const candidateRoot = path.join(temporaryRoot, 'candidate')
    await git(root, ['clone', '--shared', '--no-checkout', '--', mirror, candidateRoot])
    await git(candidateRoot, ['checkout', '--detach', target.sha])
    await validate({ root, candidateRoot, version: result.version, targetSha: target.sha })
    await assertTagUnchanged(state, releaseTag, target)
    const current = await inspectRepository(root)
    if (current.head !== state.head || current.index !== state.index || current.currentSha !== state.currentSha || current.origin !== state.origin) {
      throw new Error('Repository or submodule changed during validation; refusing to overwrite concurrent changes.')
    }
    await git(state.canvasRoot, ['fetch', '--no-tags', '--', mirror, target.sha])
    await git(state.canvasRoot, ['checkout', '--detach', '--no-overwrite-ignore', target.sha])
    return result
  } finally {
    if (path.dirname(temporaryRoot) !== temporaryBase || !path.basename(temporaryRoot).startsWith('infinite-canvas-sync-')) {
      throw new Error('Refusing to remove a temporary directory outside the synchronization workspace.')
    }
    await rm(temporaryRoot, { recursive: true, force: true })
  }
}

function parseArguments(argv) {
  const options = {}
  let mode = ''
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--check' || argument === '--apply') {
      if (mode && mode !== argument) throw new Error('Choose either --check or --apply.')
      mode = argument
      options.apply = argument === '--apply'
    } else {
      const key = { '--root': 'root', '--release-tag': 'releaseTag', '--expected-sha': 'expectedSha', '--github-output': 'githubOutput' }[argument]
      const value = argv[++index]
      if (!key || !value || value.startsWith('--')) throw new Error(`Unknown option or missing value: ${argument}`)
      options[key] = value
    }
  }
  return options
}

async function main() {
  const { githubOutput, ...options } = parseArguments(process.argv.slice(2))
  const result = await syncInfiniteCanvas(options)
  if (githubOutput) await appendFile(githubOutput, Object.entries(result).map(([key, value]) => `${key}=${value}\n`).join(''), 'utf8')
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
