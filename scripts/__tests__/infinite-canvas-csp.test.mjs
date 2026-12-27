import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { patchCanvasDefaultCSP, patchCanvasImageCSP, patchCanvasScriptCSP } from "../apply-sub2-infinite-canvas-integration.mjs"

for (const lineEnding of ["\n", "\r\n"]) {
  test(`patches Canvas script CSP independently and preserves ${JSON.stringify(lineEnding)} line endings`, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "canvas-script-csp-"))
    const file = path.join(root, "security_headers.go")
    const source = [
      '\t\tc.Header("X-Content-Type-Options", "nosniff")',
      '\t\tc.Header("Referrer-Policy", "strict-origin-when-cross-origin")',
      '',
    ].join(lineEnding)
    try {
      await writeFile(file, source, "utf8")
      await assert.rejects(() => patchCanvasScriptCSP(file, true), /missing/i)
      assert.equal(await readFile(file, "utf8"), source)
      assert.equal(await patchCanvasScriptCSP(file), true)
      await patchCanvasImageCSP(file)
      const once = await readFile(file, "utf8")
      assert.equal(await patchCanvasScriptCSP(file), false)
      await patchCanvasImageCSP(file)
      await patchCanvasScriptCSP(file, true)
      await patchCanvasImageCSP(file, true)
      assert.equal(await readFile(file, "utf8"), once)
      assert.match(once, /if canvasAppRoute && !directiveHasValue\(finalPolicy, "script-src", "'unsafe-eval'"\)/)
      assert.equal((once.match(/addToDirective\(finalPolicy, "script-src", "'unsafe-eval'"\)/g) || []).length, 1)
      if (lineEnding === "\r\n") assert.equal(once.replaceAll("\r\n", "").includes("\n"), false)
      else assert.equal(once.includes("\r"), false)
      for (const drifted of [
        once.replace(/addToDirective\(finalPolicy, "script-src", "'unsafe-eval'"\)/, 'addToDirective(finalPolicy, "script-src", "blocked")'),
        once.replace('if canvasAppRoute && !directiveHasValue(finalPolicy, "script-src",', 'if !directiveHasValue(finalPolicy, "script-src",'),
        once + once,
        once + `\t\tfinalPolicy = addToDirective(finalPolicy, "script-src", "'unsafe-eval'")${lineEnding}`,
      ]) {
        await writeFile(file, drifted, "utf8")
        await assert.rejects(() => patchCanvasScriptCSP(file, true), /drift/i)
        await assert.rejects(() => patchCanvasScriptCSP(file), /drift/i)
        assert.equal(await readFile(file, "utf8"), drifted)
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
}

test("Canvas script CSP rejects missing patch anchors without changing the file", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "canvas-script-csp-anchor-"))
  const file = path.join(root, "security_headers.go")
  const source = 'package middleware\n'
  try {
    await writeFile(file, source, "utf8")
    await assert.rejects(() => patchCanvasScriptCSP(file), /marker not found/i)
    assert.equal(await readFile(file, "utf8"), source)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("Canvas script CSP upgrades an already image-patched file and rejects duplicate anchors", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "canvas-script-csp-upgrade-"))
  const file = path.join(root, "security_headers.go")
  const source = '\t\tc.Header("X-Content-Type-Options", "nosniff")\n\t\tc.Header("Referrer-Policy", "strict-origin-when-cross-origin")\n'
  try {
    await writeFile(file, source, "utf8")
    await patchCanvasImageCSP(file)
    const imagePatched = await readFile(file, "utf8")
    assert.equal(imagePatched.includes("'unsafe-eval'"), false)
    await assert.rejects(() => patchCanvasScriptCSP(file, true), /missing/i)
    assert.equal(await patchCanvasScriptCSP(file), true)
    const upgraded = await readFile(file, "utf8")
    await patchCanvasImageCSP(file, true)
    await patchCanvasScriptCSP(file, true)
    assert.equal(await patchCanvasScriptCSP(file), false)
    assert.equal(await readFile(file, "utf8"), upgraded)
    await writeFile(file, source + source, "utf8")
    await assert.rejects(() => patchCanvasScriptCSP(file), /ambiguous/i)
    assert.equal(await readFile(file, "utf8"), source + source)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("patches Canvas image fetch CSP and rejects drift in check mode", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "canvas-image-csp-"))
  const file = path.join(root, "security_headers.go")
  const source = [
    '\t\tc.Header("Referrer-Policy", "strict-origin-when-cross-origin")',
    '',
  ].join("\n")
  try {
    await writeFile(file, source, "utf8")
    await assert.rejects(() => patchCanvasImageCSP(file, true), /drift|missing/i)
    await patchCanvasImageCSP(file)
    const once = await readFile(file, "utf8")
    await patchCanvasImageCSP(file)
    await patchCanvasImageCSP(file, true)
    assert.equal(await readFile(file, "utf8"), once)
    assert.match(once, /\[\]string\{"blob:", "data:"\}/)
    assert.match(once, /!directiveHasValue\(finalPolicy, "connect-src", scheme\)/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

const vulnerableConfig = `package config

const DefaultCSPPolicy = "default-src 'self'; connect-src 'self' https://turing.captcha.qcloud.com https:; frame-src https://challenges.cloudflare.com https://turing.captcha.qcloud.com; frame-ancestors 'none'"
`

const existingCanvasAgentConfig = `package config

const DefaultCSPPolicy = "default-src 'self'; connect-src 'self' https: http://127.0.0.1:17371; frame-src https://challenges.cloudflare.com; frame-ancestors 'none'"
`

test("keeps the default CSP aligned with Canvas-required directives", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "sub2-canvas-csp-"))
  const file = path.join(root, "config.go")

  try {
    await writeFile(file, vulnerableConfig, "utf8")
    assert.equal(await patchCanvasDefaultCSP(file), true)
    const patched = await readFile(file, "utf8")
    assert.match(patched, /connect-src 'self' http:\/\/127\.0\.0\.1:17371/)
    assert.match(patched, /frame-src 'self' https:\/\/challenges\.cloudflare\.com/)
    assert.equal(await patchCanvasDefaultCSP(file), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("check mode rejects an unpatched default CSP", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "sub2-canvas-csp-check-"))
  const file = path.join(root, "config.go")

  try {
    await writeFile(file, vulnerableConfig, "utf8")
    await assert.rejects(() => patchCanvasDefaultCSP(file, true), /default CSP drift/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
test("does not duplicate an existing Canvas Agent source", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "sub2-canvas-csp-existing-"))
  const file = path.join(root, "config.go")

  try {
    await writeFile(file, existingCanvasAgentConfig, "utf8")
    assert.equal(await patchCanvasDefaultCSP(file), true)
    const patched = await readFile(file, "utf8")
    assert.equal((patched.match(/http:\/\/127\.0\.0\.1:17371/g) || []).length, 1)
    assert.match(patched, /frame-src 'self' https:\/\/challenges\.cloudflare\.com/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
