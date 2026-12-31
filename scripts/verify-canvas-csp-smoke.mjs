#!/usr/bin/env node
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { checkWorkspaceScriptCsp } from './apply-infinite-canvas-patches.mjs'

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII='

function run(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: 'inherit', windowsHide: true })
    child.on('error', reject)
    child.on('exit', (code) => code === 0 ? resolve() : reject(new Error(command + ' exited with ' + code)))
  })
}

async function availablePort() {
  const server = net.createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
  await new Promise((resolve) => server.close(resolve))
  return port
}

function scriptSources(policy) {
  return policy.split(';').map((item) => item.trim().split(/\s+/)).find(([name]) => name === 'script-src')?.slice(1) || []
}

// Use the patched production runtime and built-in script, never a duplicate implementation.
const browserEntry = [
  'import { executeModel } from "@infinite-canvas/model-runtime/execute";',
  'import { builtinCallScripts } from "@infinite-canvas/model-runtime/call-scripts/builtin";',
  'const script = builtinCallScripts.find((item) => item.id === "openai-image");',
  'if (!script) throw new Error("The built-in Images script is missing");',
  'const host = { mapUrl: (url) => url, toBlob: async (url) => (await fetch(url)).blob(), toDataUrl: async (url) => url, toPublicUrl: async (url) => url };',
  'const controls = document.createElement("section");',
  'controls.style.cssText = "position:fixed;left:0;top:0;z-index:2147483647;background:white;color:black";',
  'controls.innerHTML = \'<textarea id="csp-smoke-input" aria-label="CSP smoke input"></textarea><button id="csp-smoke-run">Run CSP smoke</button><div id="csp-smoke-images"></div>\';',
  'document.body.append(controls);',
  'document.getElementById("csp-smoke-run").addEventListener("click", async () => {',
  '  window.canvasCspSmokeResult = undefined;',
  '  const settings = JSON.parse(document.getElementById("csp-smoke-input").value);',
  '  const controller = new AbortController();',
  '  window.canvasCspSmokeAbort = () => controller.abort();',
  '  if (settings.abort) controller.abort();',
  '  const source = settings.source ?? script.source;',
  '  const saved = settings.source ? [{ ...script, source }] : [];',
  '  try {',
  '    const images = await executeModel({',
  '      action: "image", call: { scriptId: script.id, script: source },',
  '      config: { model: "gpt-image-1", baseUrl: location.origin, apiKey: "csp-smoke-fake-key", systemPrompt: "", reasoningEffort: "auto" },',
  '      scripts: { scripts: saved, removedBuiltinIds: [], pluginScripts: [] },',
  '      prompt: "canvas csp smoke", options: { size: "1024x1024", count: 1 }, signal: controller.signal,',
  '      inputs: async () => ({ images: Array(settings.references || 0).fill(settings.reference) }),',
  '    }, host);',
  '    const container = document.getElementById("csp-smoke-images");',
  '    container.replaceChildren(...images.map((src) => Object.assign(document.createElement("img"), { src })));',
  '    await Promise.all([...container.children].map((image) => image.decode()));',
  '    window.canvasCspSmokeResult = { ok: true, images: images.length };',
  '  } catch (error) {',
  '    window.canvasCspSmokeResult = { ok: false, code: error.code, name: error.name, message: error.message };',
  '  }',
  '});',
  'window.canvasCspSmokeReady = true;',
].join('\n')

export async function verifyCanvasCspSmoke({ root, report, binary }) {
  root = path.resolve(root)
  const canvas = path.join(root, 'integrations/infinite-canvas')
  const temp = await mkdtemp(path.join(os.tmpdir(), 'canvas-csp-smoke-'))
  const result = { ok: false, checks: [], paidUpstreamRequests: 0 }
  let server, browser, serverExit
  let serverLog = ''
  try {
    await checkWorkspaceScriptCsp(canvas)
    const appRequire = createRequire(path.join(canvas, 'apps/web/package.json'))
    const viteRequire = createRequire(appRequire.resolve('vite'))
    const { build } = await import(pathToFileURL(viteRequire.resolve('esbuild')).href)
    const bundle = await build({
      stdin: { contents: browserEntry, resolveDir: path.join(canvas, 'packages/model-runtime'), loader: 'ts' },
      bundle: true, write: false, format: 'iife', platform: 'browser', target: 'es2022',
    })
    const bundleSource = bundle.outputFiles[0].text
    const playwright = process.env.PLAYWRIGHT_MODULE_PATH
      ? await import(pathToFileURL(path.resolve(process.env.PLAYWRIGHT_MODULE_PATH)).href)
      : await import('playwright')
    const executable = binary ? path.resolve(binary) : path.join(temp, process.platform === 'win32' ? 'sub2api.exe' : 'sub2api')
    if (!binary) {
      await run('go', ['build', '-tags=embed', '-o', executable, './cmd/server'], {
        cwd: path.join(root, 'backend'), env: { ...process.env, CGO_ENABLED: '0' },
      })
    }
    const base = 'http://127.0.0.1:' + await availablePort()
    server = spawn(executable, [], {
      cwd: temp, windowsHide: true,
      env: { ...process.env, DATA_DIR: temp, AUTO_SETUP: 'false', SKIP_SETUP: 'false', SERVER_HOST: '127.0.0.1', SERVER_PORT: new URL(base).port, GIN_MODE: 'release' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    serverExit = new Promise((resolve) => server.once('exit', resolve))
    let startupError
    server.once('error', (error) => { startupError = error })
    for (const stream of [server.stdout, server.stderr]) {
      stream.on('data', (chunk) => { serverLog = (serverLog + chunk.toString()).slice(-8000) })
    }
    const deadline = Date.now() + 60_000
    for (;;) {
      if (startupError) throw startupError
      if (server.exitCode !== null) throw new Error('Smoke binary exited: ' + serverLog)
      try { if ((await fetch(base + '/canvas-app/', { signal: AbortSignal.timeout(2000) })).ok) break } catch {}
      if (Date.now() > deadline) throw new Error('Smoke binary failed to start: ' + serverLog)
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    for (const route of ['/canvas-app', '/canvas-app/', '/canvas-app/canvas/smoke', '/', '/admin', '/canvas-app-other', '/v1/images/generations']) {
      const response = await fetch(base + route, { signal: AbortSignal.timeout(10_000) })
      const policy = response.headers.get('content-security-policy') || ''
      const expected = route === '/canvas-app' || route.startsWith('/canvas-app/')
      assert.equal(scriptSources(policy).filter((source) => source === "'unsafe-eval'").length, expected ? 1 : 0, route)
      if (expected) {
        assert.match(policy, /'nonce-[^']+'/)
        assert.equal(response.headers.get('x-frame-options'), 'SAMEORIGIN')
        assert.doesNotMatch(await response.text(), /__CSP_NONCE_VALUE__/)
      }
      result.checks.push({ name: 'header:' + route, ok: true })
    }
    const options = { headless: true }
    if (process.env.CANVAS_SMOKE_CHROME_PATH) options.executablePath = process.env.CANVAS_SMOKE_CHROME_PATH
    browser = await playwright.chromium.launch(options)
    const context = await browser.newContext()
    // Isolated profile and fake credentials; only loopback, data and blob requests are allowed.
    await context.route('**/*', async (route) => {
      const url = new URL(route.request().url())
      if (url.origin !== base && !['data:', 'blob:'].includes(url.protocol)) return route.abort()
      return route.continue()
    })
    for (const strict of [false, true]) {
      const page = await context.newPage()
      let requests = []
      let status = 200
      await page.addInitScript(() => {
        window.canvasCspViolations = []
        document.addEventListener('securitypolicyviolation', (event) => {
          window.canvasCspViolations.push({ blockedURI: event.blockedURI, directive: event.effectiveDirective })
        })
      })
      await page.route(base + '/v1/images/**', async (route) => {
        requests.push({ url: route.request().url(), body: route.request().postData() || '', headers: route.request().headers() })
        await route.fulfill({
          status, contentType: 'application/json',
          body: JSON.stringify(status === 200 ? { data: [{ b64_json: png }] } : { error: { message: 'smoke upstream ' + status, type: 'smoke_error' } }),
        })
      })
      await page.route(base + '/canvas-app/csp-smoke.js', (route) => route.fulfill({ contentType: 'text/javascript', body: bundleSource }))
      if (strict) {
        await page.route(base + '/canvas-app/', async (route) => {
          const response = await route.fetch()
          const headers = response.headers()
          headers['content-security-policy'] = headers['content-security-policy'].replaceAll(" 'unsafe-eval'", '')
          await route.fulfill({ response, headers })
        })
      }
      const documentResponse = await page.goto(base + '/canvas-app/')
      assert.equal(scriptSources(documentResponse.headers()['content-security-policy']).includes("'unsafe-eval'"), !strict)
      await page.addScriptTag({ url: base + '/canvas-app/csp-smoke.js' })
      await page.waitForFunction(() => window.canvasCspSmokeReady)
      async function attempt(settings = {}) {
        requests = []
        await page.locator('#csp-smoke-input').fill(JSON.stringify({ ...settings, reference: 'data:image/png;base64,' + png }))
        await page.locator('#csp-smoke-run').click()
        await page.waitForFunction(() => window.canvasCspSmokeResult !== undefined)
        return page.evaluate(() => window.canvasCspSmokeResult)
      }
      if (strict) {
        const failed = await attempt()
        assert.equal(failed.code, 'SCRIPT_CSP_BLOCKED', JSON.stringify(failed))
        assert.equal(requests.length, 0)
        await page.waitForFunction(() => window.canvasCspViolations.some((event) => event.blockedURI === 'eval'))
        result.checks.push({ name: 'strict-csp-specific-error-without-network', ok: true })
      } else {
        for (const references of [0, 1, 2]) {
          const generated = await attempt({ references })
          assert.deepEqual(generated, { ok: true, images: 1 })
          assert.equal(requests.length, 1)
          assert.equal(new URL(requests[0].url).pathname, references ? '/v1/images/edits' : '/v1/images/generations')
          assert.equal(requests[0].headers.authorization, 'Bearer csp-smoke-fake-key')
          if (references) {
            const field = references > 1 ? 'name="image[]"' : 'name="image"'
            assert.equal(requests[0].body.split(field).length - 1, references)
          } else {
            const body = JSON.parse(requests[0].body)
            assert.equal(body.model, 'gpt-image-1')
            assert.equal(body.response_format, undefined)
          }
          result.checks.push({ name: 'images:' + references + '-references', ok: true })
        }
        for (const [httpStatus, code] of [[401, 'MODEL_AUTH'], [429, 'MODEL_LIMITED'], [502, 'MODEL_BAD_GATEWAY']]) {
          status = httpStatus
          const failed = await attempt()
          assert.equal(failed.code, code)
          assert.equal(failed.message, 'smoke upstream ' + status)
          result.checks.push({ name: 'http:' + status, ok: true })
        }
        status = 200
        for (const source of ['function main(', 'throw new EvalError("Content Security Policy");', 'function main() { throw new EvalError("unsafe-eval"); }']) {
          const failed = await attempt({ source })
          assert.equal(failed.code, 'MODEL_FAILED')
          assert.equal(requests.length, 0)
        }
        const cancelled = await attempt({ abort: true })
        assert.equal(cancelled.name, 'AbortError')
        assert.equal(requests.length, 0)
        result.checks.push({ name: 'syntax-business-errors-and-abort-preserved', ok: true })
      }
      await page.close()
    }
    // Exercise the actual embedded application as well as the runtime harness.
    for (const strict of [false, true]) {
      const uiContext = await browser.newContext()
      const page = await uiContext.newPage()
      let imageRequests = 0
      await uiContext.route('**/*', async (route) => {
        const request = route.request()
        const url = new URL(request.url())
        if (url.origin !== base && !['data:', 'blob:'].includes(url.protocol)) return route.abort()
        if (url.pathname.startsWith('/v1/images/')) {
          imageRequests++
          return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ data: [{ b64_json: png }] }) })
        }
        if (strict && request.isNavigationRequest()) {
          const response = await route.fetch()
          const headers = response.headers()
          if (headers['content-security-policy']) headers['content-security-policy'] = headers['content-security-policy'].replaceAll(" 'unsafe-eval'", '')
          return route.fulfill({ response, headers })
        }
        return route.continue()
      })
      await page.goto(base + '/canvas-app/canvas')
      await page.getByRole('button', { name: '新建画布', exact: true }).first().waitFor()
      await page.evaluate(async () => {
        const channels = [{ id: 'smoke', name: 'smoke', baseUrl: location.origin, groups: [{
          id: 'smoke-group', name: 'smoke', apiKey: 'csp-smoke-fake-key', hasApiKey: true,
          models: [{ name: 'gpt-image-1', capability: 'image', scriptId: 'openai-image' }],
        }] }]
        await new Promise((resolve, reject) => {
          const request = indexedDB.open('infinite-canvas-v1')
          request.onerror = () => reject(request.error)
          request.onsuccess = () => {
            const db = request.result
            const transaction = db.transaction('channels', 'readwrite')
            transaction.objectStore('channels').put(channels, 'channels')
            transaction.oncomplete = () => { db.close(); resolve() }
            transaction.onerror = () => { db.close(); reject(transaction.error) }
          }
        })
        localStorage.setItem('infinite-canvas-v1:ai_config_store', JSON.stringify({
          state: { config: { imageModel: 'smoke-group::gpt-image-1', canvasImageCount: '1' } }, version: 3,
        }))
      })
      await page.goto(base + '/canvas-app/canvas?mode=new')
      await page.locator('button[data-canvas-action="create:image"]').click()
      await page.locator('[data-node-panel] [contenteditable=true][role=textbox]').fill('canvas csp smoke')
      await page.getByRole('button', { name: '生成', exact: true }).click()
      if (strict) {
        await page.getByText('画布脚本被站点安全策略阻止，请联系管理员检查画布 CSP', { exact: true }).first().waitFor()
        assert.equal(imageRequests, 0)
      } else {
        await page.waitForFunction(() => [...document.querySelectorAll('[data-node-id] img[draggable="false"]')].some((image) =>
          !image.closest('[data-node-panel]') && image.complete && image.naturalWidth === 1 && image.naturalHeight === 1 && /^(?:blob:|data:)/.test(image.currentSrc || image.src),
        ))
        assert.equal(imageRequests, 1)
      }
      result.checks.push({ name: strict ? 'embedded-canvas-specific-csp-error' : 'embedded-canvas-node-generation', ok: true })
      await uiContext.close()
    }
    result.ok = true
    return result
  } catch (error) {
    result.error = error.message
    throw error
  } finally {
    try {
      await browser?.close()
    } finally {
      try {
        if (server && server.exitCode === null && server.pid) {
          server.kill()
          let timer
          try {
            await Promise.race([
              serverExit,
              new Promise((resolve) => { timer = setTimeout(() => { server.kill('SIGKILL'); resolve() }, 5000) }),
            ])
          } finally { clearTimeout(timer) }
        }
      } finally {
        try {
          if (report) {
            await mkdir(path.dirname(path.resolve(report)), { recursive: true })
            await writeFile(report, JSON.stringify(result, null, 2) + '\n')
          }
        } finally { await rm(temp, { recursive: true, force: true }) }
      }
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const value = (name) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined
  verifyCanvasCspSmoke({ root: value('--root') || '.', report: value('--report'), binary: value('--binary') })
    .then((result) => console.log('Canvas binary CSP smoke passed (' + result.checks.length + ' checks).'))
    .catch((error) => { console.error(error); process.exitCode = 1 })
}
