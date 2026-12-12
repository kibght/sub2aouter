#!/usr/bin/env node
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export function canvasBuildLayout(root) {
  const workspace = existsSync(path.join(root, 'apps/web/package.json'))
  return { workspace, app: path.join(root, workspace ? 'apps/web' : 'web'), output: path.join(root, 'web/dist') }
}

function run(command, args, cwd) {
  let executable = command
  if (process.platform === 'win32' && command === 'npx') {
    const cli = path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npx-cli.js')
    if (!existsSync(cli)) throw new Error('The Node.js npm/npx runtime is missing.')
    executable = process.execPath
    args = [cli, ...args]
  }
  const result = spawnSync(executable, args, {
    cwd, stdio: 'inherit', windowsHide: true,
    env: { ...process.env, VITE_BASE: '/canvas-app/', COREPACK_ENABLE_DOWNLOAD_PROMPT: '0' },
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed with exit code ${result.status}`)
}

export async function buildInfiniteCanvas({ root, install = true, typecheck = true, build = true }) {
  root = path.resolve(root)
  const layout = canvasBuildLayout(root)
  if (layout.workspace) {
    const { packageManager } = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
    if (!/^pnpm@\d+\.\d+\.\d+$/.test(packageManager)) throw new Error('Infinite Canvas must pin its pnpm package manager.')
    const prefix = ['--yes', `--package=${packageManager}`, 'pnpm']
    if (install) run('npx', [...prefix, 'install', '--frozen-lockfile'], root)
    if (typecheck) run('npx', [...prefix, '--dir', layout.app, 'run', 'typecheck'], root)
    if (build) {
      run('npx', [...prefix, '--dir', layout.app, 'run', 'build'], root)
      await rm(layout.output, { recursive: true, force: true })
      await mkdir(layout.output, { recursive: true })
      await cp(path.join(layout.app, 'dist'), layout.output, { recursive: true })
    }
  } else {
    if (install) run('bun', ['install', '--frozen-lockfile'], layout.app)
    if (typecheck) run('bun', ['run', 'typecheck'], layout.app)
    if (build) run('bun', ['run', 'build'], layout.app)
  }
  if (build) await writeFile(path.join(layout.output, 'version.txt'), await readFile(path.join(root, 'VERSION')))
  return layout
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const rootIndex = args.indexOf('--root')
  const root = rootIndex >= 0 ? args[rootIndex + 1] : null
  const phases = ['--install', '--typecheck', '--build']
  const selected = phases.some((phase) => args.includes(phase))
  if (!root) throw new Error('Usage: node scripts/build-infinite-canvas.mjs --root <path> [--install] [--typecheck] [--build]')
  buildInfiniteCanvas({ root, install: !selected || args.includes('--install'), typecheck: !selected || args.includes('--typecheck'), build: !selected || args.includes('--build') })
    .then(() => console.log('Infinite Canvas requested build steps completed.'))
    .catch((error) => { console.error(error.message); process.exitCode = 1 })
}
