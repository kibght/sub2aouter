import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { runInNewContext } from 'node:vm'

import {
  applyInfiniteCanvasPatches,
  checkWorkspaceScriptCsp,
  patchWorkspaceScriptCsp,
} from '../apply-infinite-canvas-patches.mjs'

const runtimePath = 'packages/model-runtime/src/script.ts'
const messagesPath = 'packages/shared/src/model-http.ts'
const originalMessage = '    MODEL_FAILED: "本次生成未完成，请检查模型配置或稍后重试。",'
const cspMessage = '画布脚本被站点安全策略阻止，请联系管理员检查画布 CSP'
const fixtures = {
  [runtimePath]: [
    'import { ModelExecutionError } from "@infinite-canvas/shared/model-http";',
    '',
    'export async function runScript<T = unknown>(args: ScriptArgs, host: ScriptHost): Promise<T> {',
    '    const { config, signal } = args;',
    '    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");',
    '    const main = new Function(`"use strict";\\n${args.script}\\nreturn typeof main === "function" ? main : undefined;`)();',
    '    if (typeof main !== "function") throw new Error("SCRIPT_ENTRY_REQUIRED");',
    '    return await main({ model: config.model, signal });',
    '}',
    '',
  ].join('\n'),
  [messagesPath]: [
    'export const modelErrorMessages = {',
    originalMessage,
    '} as const;',
    'export type ModelErrorCode = keyof typeof modelErrorMessages;',
    '',
  ].join('\n'),
}

async function withWorkspace(action, newline = '\n', bom = '') {
  const root = await mkdtemp(path.join(os.tmpdir(), 'canvas-workspace-csp-'))
  try {
    for (const [relative, source] of Object.entries(fixtures)) {
      const file = path.join(root, relative)
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(file, bom + source.replaceAll('\n', newline), 'utf8')
    }
    await action(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function snapshot(root) {
  return Promise.all(Object.keys(fixtures).map((relative) => readFile(path.join(root, relative))))
}

test('workspace CSP patch migrates old workspaces, is strict and idempotent, and preserves UTF-8 and line endings', async () => {
  for (const newline of ['\n', '\r\n']) {
    for (const bom of ['', '\uFEFF']) {
      await withWorkspace(async (root) => {
        const before = await snapshot(root)
        await assert.rejects(checkWorkspaceScriptCsp(root), /patch missing/)
        assert.deepEqual(await snapshot(root), before)
        assert.equal(await patchWorkspaceScriptCsp(root), true)
        const first = await snapshot(root)
        assert.equal(await patchWorkspaceScriptCsp(root), false)
        assert.equal(await checkWorkspaceScriptCsp(root), false)
        assert.deepEqual(await snapshot(root), first)
        for (const file of first) {
          const content = new TextDecoder('utf-8', { fatal: true }).decode(file)
          assert.equal(content.includes('\uFFFD'), false)
          assert.equal(file.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), Boolean(bom))
          if (newline === '\r\n') assert.doesNotMatch(content, /(^|[^\r])\n/)
          else assert.equal(content.includes('\r'), false)
        }
        const messages = first[1].toString('utf8')
        assert.ok(messages.includes(originalMessage))
        assert.ok(messages.includes(`SCRIPT_CSP_BLOCKED: "${cspMessage}"`))
      }, newline, bom)
    }
  }
})

test('workspace CSP patch rejects missing files and original source drift before writing', async () => {
  await withWorkspace(async (root) => {
    const messages = path.join(root, messagesPath)
    await writeFile(messages, fixtures[messagesPath].replace('modelErrorMessages = {', 'modelErrorMessages = Object.freeze({'), 'utf8')
    const before = await snapshot(root)
    await assert.rejects(patchWorkspaceScriptCsp(root), /marker drift/)
    assert.deepEqual(await snapshot(root), before)
    await rm(messages)
    await assert.rejects(patchWorkspaceScriptCsp(root), /file missing/)
    assert.deepEqual(await readFile(path.join(root, runtimePath)), before[0])
  })
  await withWorkspace(async (root) => {
    const runtime = path.join(root, runtimePath)
    await writeFile(runtime, fixtures[runtimePath].replace('const main = new Function', 'const main = compileFunction'), 'utf8')
    const before = await snapshot(root)
    await assert.rejects(patchWorkspaceScriptCsp(root), /marker drift/)
    assert.deepEqual(await snapshot(root), before)
  })
})

test('workspace CSP patch fails closed for changed, duplicate or legacy patch markers', async () => {
  const mutations = [
    [runtimePath, (source) => source.replace('let createMain: Function;', 'let createMain: unknown;')],
    [runtimePath, (source) => source.replace('sub2-canvas-script-csp:v1', 'sub2-canvas-script-csp:v0')],
    [runtimePath, (source) => `${source}\n// SCRIPT_CSP_BLOCKED\n`],
    [runtimePath, (source) => source.replace('import { ModelExecutionError }', 'import { ModelExecutionError as RuntimeError }')],
    [messagesPath, (source) => source.replace(cspMessage, 'changed')],
    [messagesPath, (source) => source.replace('keyof typeof modelErrorMessages', 'string')],
    [messagesPath, (source) => `${source}\n// SCRIPT_CSP_BLOCKED\n`],
  ]
  for (const [relative, mutate] of mutations) {
    await withWorkspace(async (root) => {
      await patchWorkspaceScriptCsp(root)
      const file = path.join(root, relative)
      await writeFile(file, mutate(await readFile(file, 'utf8')), 'utf8')
      const before = await snapshot(root)
      await assert.rejects(patchWorkspaceScriptCsp(root), /drift/)
      await assert.rejects(checkWorkspaceScriptCsp(root), /drift/)
      assert.deepEqual(await snapshot(root), before)
    })
  }
})

test('workspace adapter requires the model runtime patch before modifying the UI', async () => {
  await withWorkspace(async (root) => {
    const router = path.join(root, 'apps/web/src/router.tsx')
    await mkdir(path.dirname(router), { recursive: true })
    await writeFile(router, 'export const router = createBrowserRouter([]);\n', 'utf8')
    await writeFile(path.join(root, runtimePath), fixtures[runtimePath].replace('const main = new Function', 'const main = compileFunction'), 'utf8')
    await assert.rejects(applyInfiniteCanvasPatches({ root }), /script CSP marker drift/)
    assert.equal(await readFile(router, 'utf8'), 'export const router = createBrowserRouter([]);\n')
  })
})

test('model script classifies only explicit CSP EvalError during construction', async () => {
  await withWorkspace(async (root) => {
    await patchWorkspaceScriptCsp(root)
    const runtime = await readFile(path.join(root, runtimePath), 'utf8')
    const source = runtime.slice(runtime.indexOf('export async function runScript'))
      .replace('export async function runScript<T = unknown>(args: ScriptArgs, host: ScriptHost): Promise<T>', 'async function runScript(args, host)')
      .replace('let createMain: Function;', 'let createMain;')
    class ModelExecutionError extends Error {
      constructor(code) { super(cspMessage); this.code = code }
    }
    const args = { config: { model: 'test' }, script: 'function main(params) { return params.model; }' }
    const load = (FunctionOverride = Function) => runInNewContext(`${source}\nrunScript`, { Function: FunctionOverride, EvalError, DOMException, ModelExecutionError })
    assert.equal(await load()(args, {}), 'test')
    for (const message of [
      'Evaluating a string as JavaScript violates the following Content Security Policy directive because unsafe-eval is not an allowed source',
      'call to Function() blocked by CSP',
      'Refused to evaluate a string as JavaScript because unsafe-eval is not allowed',
    ]) {
      const runScript = load(function () { throw new EvalError(message) })
      await assert.rejects(runScript(args, {}), (error) => error instanceof ModelExecutionError && error.code === 'SCRIPT_CSP_BLOCKED' && error.message === cspMessage)
    }
    for (const error of [new EvalError('other evaluation failure'), new SyntaxError('unsafe-eval'), new Error('Content Security Policy'), new DOMException('CSP', 'AbortError')]) {
      await assert.rejects(load(function () { throw error })(args, {}), (actual) => actual === error)
    }
    const scriptError = new EvalError('blocked by CSP')
    await assert.rejects(load(function () { return () => { throw scriptError } })(args, {}), (error) => error === scriptError)
    await assert.rejects(load()({ ...args, script: 'function main() { throw new EvalError("blocked by CSP"); }' }, {}), (error) => error instanceof EvalError && !('code' in error))
    await assert.rejects(load()({ ...args, script: 'function main(' }, {}), (error) => error instanceof SyntaxError && !('code' in error))
    const controller = new AbortController()
    controller.abort()
    let constructed = false
    await assert.rejects(load(function () { constructed = true })({ ...args, signal: controller.signal }, {}), (error) => error.name === 'AbortError')
    assert.equal(constructed, false)
  })
})
