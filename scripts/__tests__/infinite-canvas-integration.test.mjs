import test from 'node:test'
import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { patchCanvasSPAFallback, patchDockerfile } from '../apply-sub2-infinite-canvas-integration.mjs'

import {
  applyInfiniteCanvasPatches,
  patchModelScriptEditorModalStyles,
} from '../apply-infinite-canvas-patches.mjs'

const legacyFixtures = {
  'web/index.html': '        <script>\n        </script>\n',
  'web/src/router.tsx': 'export const router = createBrowserRouter([\n]);\n',
  'web/src/components/layout/client-root-init.tsx': 'import { usePromptSourceScheduler } from "@/hooks/use-prompt-source-scheduler";\nfunction Init() {\n    usePromptSourceScheduler();\n}\n',
  'web/src/layouts/user-layout.tsx': 'export default function UserLayout({ children }: { children: ReactNode }) {\n    return (\n                <AppTopNav />\n    );\n}\n',
  'web/src/components/agent/agent-chat.tsx': '<Working detail={"detail" in working ? working.detail : undefined} />\n',
  'web/src/pages/home/index.tsx': '<main>\n    <Button size="large" onClick={() => navigate("/canvas")}>\n        Open canvas\n    </Button>\n</main>\n',
  'web/src/services/api/image.ts': 'function request() {\n                response_format: "b64_json",\n    formData.set("response_format", "b64_json");\n    files.forEach((file) => formData.append("image", file));\n}\n',
  'web/src/services/image-storage.ts': 'export async function imageToDataUrl(image: { url?: string; dataUrl?: string; storageKey?: string }, options?: ImageReadOptions) {\n    const url = image.dataUrl || (await resolveImageUrl(image.storageKey, image.url || ""));\n    return blobToDataUrl(await fetchImageBlob(url, options));\n}\n',
  'canvas-agent/src/agent/codex-history.test.ts': `const invalidUtf8 = "${String.fromCharCode(0xfffd).repeat(2)}";\n`,
}

test('v1 workspace adapter preserves immutable upstream contracts and applies twice', { skip: !existsSync('integrations/infinite-canvas/apps/web/package.json') }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'infinite-canvas-workspace-'))
  try {
    const patches = JSON.parse(await readFile('scripts/infinite-canvas-integration/workspace-type-compatibility.json', 'utf8'))
    const files = [...new Set([
      ...patches.map((patch) => patch.file),
      'packages/model-runtime/src/script.ts', 'packages/shared/src/model-http.ts',
      'apps/web/index.html', 'apps/web/src/router.tsx',
      'packages/workbench/src/components/layout/client-root-init.tsx',
      'packages/workbench/src/layouts/user-layout.tsx',
    ])]
    for (const file of files) {
      const original = spawnSync('git', ['-C', 'integrations/infinite-canvas', 'show', `HEAD:${file}`], { encoding: 'utf8', windowsHide: true })
      assert.equal(original.status, 0, original.stderr)
      await mkdir(path.dirname(path.join(root, file)), { recursive: true })
      await writeFile(path.join(root, file), original.stdout.replace(/\r?\n/g, '\r\n'), 'utf8')
    }
    await applyInfiniteCanvasPatches({ root })
    const first = await Promise.all(files.map((file) => readFile(path.join(root, file), 'utf8')))
    await applyInfiniteCanvasPatches({ root })
    assert.deepEqual(await Promise.all(files.map((file) => readFile(path.join(root, file), 'utf8'))), first)
    const bridge = await readFile(path.join(root, 'packages/workbench/src/lib/sub2-bridge.ts'), 'utf8')
    assert.match(bridge, /await updateChannels\(gatewayChannels\)/)
    assert.match(bridge, /autoFetchGroupId: unconfigured\.group\.id/)
    assert.doesNotMatch(bridge, /updateConfig\("apiFormat"/)
    assert.match(await readFile(path.join(root, 'apps/web/src/router.tsx'), 'utf8'), /basename: routerBasename/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Canvas Docker migration replaces a CRLF legacy stage without duplicate Bun ARGs', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'canvas-docker-migration-'))
  const file = path.join(root, 'Dockerfile')
  try {
    const divider = '# -----------------------------------------------------------------------------'
    const legacy = [
      'ARG NODE_IMAGE=node:24-alpine', 'ARG BUN_IMAGE=oven/bun:1.3.13',
      divider, '# Stage 0: Infinite Canvas Builder', divider,
      'FROM --platform=${BUILDPLATFORM} ${BUN_IMAGE} AS canvas-builder',
      divider, '# Stage 1: Frontend Builder', divider, 'RUN pnpm run build',
      'COPY --from=canvas-builder /app/infinite-canvas/web/dist /app/backend/internal/web/dist/canvas-app', '',
    ].join('\r\n')
    await writeFile(file, legacy, 'utf8')
    await assert.rejects(patchDockerfile(file, true), /drift/)
    assert.equal(await readFile(file, 'utf8'), legacy)
    await patchDockerfile(file, false)
    const migrated = await readFile(file, 'utf8')
    await patchDockerfile(file, true)
    await patchDockerfile(file, false)
    assert.equal(await readFile(file, 'utf8'), migrated)
    assert.equal((migrated.match(/^ARG BUN_IMAGE=/gm) || []).length, 1)
    assert.match(migrated, /ARG BUN_IMAGE=oven\/bun:1\.3\.13-alpine\r\n/)
    assert.match(migrated, /node \.\/scripts\/build-infinite-canvas\.mjs --root \/app\/infinite-canvas/)
    assert.doesNotMatch(migrated, /(^|[^\r])\n/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('infinite canvas adapter removes the Ant Design 6 modal content style key', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'infinite-canvas-model-script-editor-'))
  const file = path.join(root, 'model-script-editor.tsx')
  try {
    await writeFile(file, `
<Modal
  styles={{
    wrapper: { overflow: "hidden" },
    content: { height: "100dvh", maxHeight: "100dvh", margin: 0, padding: 0, borderRadius: 0, overflow: "hidden" },
    body: { height: "100dvh", maxHeight: "100dvh", padding: 0, overflow: "hidden" },
  }}
>
</Modal>
`)

    await patchModelScriptEditorModalStyles(file)
    await patchModelScriptEditorModalStyles(file)

    const patched = await readFile(file, 'utf8')
    assert.doesNotMatch(patched, /content: \{ height: "100dvh"/)
    assert.match(patched, /wrapper: \{ overflow: "hidden" \}/)
    assert.match(patched, /body: \{ height: "100dvh"/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('infinite canvas adapter applies cleanly and remains idempotent', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'infinite-canvas-adapter-'))
  try {
    for (const relative of [
      'web/index.html',
      'web/src/router.tsx',
      'web/src/components/layout/client-root-init.tsx',
      'web/src/layouts/user-layout.tsx',
      'web/src/components/agent/agent-chat.tsx',
      'web/src/pages/home/index.tsx',
      'web/src/services/api/image.ts',
      'web/src/services/image-storage.ts',
      'canvas-agent/src/agent/codex-history.test.ts',
    ]) {
      const target = path.join(root, relative)
      await mkdir(path.dirname(target), { recursive: true })
      await writeFile(target, legacyFixtures[relative], 'utf8')
    }

    await applyInfiniteCanvasPatches({ root })
    await applyInfiniteCanvasPatches({ root })

    const indexHtml = await readFile(path.join(root, 'web/index.html'), 'utf8')
    const router = await readFile(path.join(root, 'web/src/router.tsx'), 'utf8')
    const init = await readFile(path.join(root, 'web/src/components/layout/client-root-init.tsx'), 'utf8')
    const layout = await readFile(path.join(root, 'web/src/layouts/user-layout.tsx'), 'utf8')
    const agentChat = await readFile(path.join(root, 'web/src/components/agent/agent-chat.tsx'), 'utf8')
    const home = await readFile(path.join(root, 'web/src/pages/home/index.tsx'), 'utf8')
    const historyTest = await readFile(path.join(root, 'canvas-agent/src/agent/codex-history.test.ts'), 'utf8')
    const bridge = await readFile(path.join(root, 'web/src/lib/sub2-bridge.ts'), 'utf8')
    const imageApi = await readFile(path.join(root, 'web/src/services/api/image.ts'), 'utf8')
    const imageStorage = await readFile(path.join(root, 'web/src/services/image-storage.ts'), 'utf8')
    const sub2CanvasView = await readFile('scripts/infinite-canvas-integration/sub2-files/frontend/src/views/user/InfiniteCanvasView.vue', 'utf8')
    const childBridge = await readFile('scripts/infinite-canvas-integration/canvas-files/web/src/lib/sub2-bridge.ts', 'utf8')

    assert.match(indexHtml, /nonce="__CSP_NONCE_VALUE__"/)
    assert.match(router, /basename: routerBasename/)
    assert.match(init, /installSub2Bridge/)
    assert.match(layout, /window\.parent !== window/)
    assert.match(agentChat, /typeof working\.detail === \"string\"/)
    assert.match(home, /navigate\(\"\/image\"\)/)
    assert.match(home, /\u8fdb\u5165\u751f\u56fe\u5de5\u4f5c\u53f0/)
    assert.equal((home.match(/\u8fdb\u5165\u751f\u56fe\u5de5\u4f5c\u53f0/g) || []).length, 1)
    assert.doesNotMatch(historyTest, /\uFFFD/)
    assert.match(historyTest, /\\uFFFD\\uFFFD/)
    assert.match(bridge, /event\.origin !== targetOrigin/)
    assert.match(
      bridge,
      /state\.config\.channels\.map\(\(channel\) => \(\{ \.\.\.channel, baseUrl: gatewayBaseUrl, apiKey: gatewayApiKey, apiFormat: "openai"(?: as const)? \}\)\)/
    )
    assert.match(bridge, /state\.updateConfig\("apiFormat", "openai"\)/)
    assert.match(imageStorage, /const storedUrl = image\.storageKey \? await resolveImageUrl\(image\.storageKey, ""\) : "";/)
    assert.match(imageStorage, /if \(originalBlob\) return blobToDataUrl\(originalBlob\)/)
    assert.match(imageStorage, /apiErrors\.referenceImageReadFailed/)
    assert.match(imageApi, /const imageField = files\.length > 1 \? "image\[\]" : "image";/)
    assert.match(
      bridge,
      /state\.config\.channels\.map\(\(channel\) => \(\{ \.\.\.channel, baseUrl: gatewayBaseUrl, apiKey: gatewayApiKey, apiFormat: "openai"(?: as const)? \}\)\)/
    )
    assert.match(bridge, /state\.updateConfig\("apiFormat", "openai"\)/)
    assert.match(sub2CanvasView, /buildCanvasEntryUrl\(window\.location\.origin\)/)
    assert.match(sub2CanvasView, /window\.open\(canvasEntryUrl, 'sub2-infinite-canvas'\)/)
    assert.match(sub2CanvasView, /standaloneWindow/)
    assert.match(sub2CanvasView, /@click\.prevent="openStandalone"/)
    assert.match(sub2CanvasView, /baseUrl: buildGatewayBaseUrl\(window\.location\.origin\)/)
    assert.doesNotMatch(sub2CanvasView, /cachedPublicSettings\?\.api_base_url/)
    assert.match(childBridge, /import \{ changeAppLocale, type AppLocale \} from "@\/i18n"/)
    assert.match(childBridge, /const \{ baseUrl, apiKey, theme, locale \} = event\.data\.payload/)
    assert.match(childBridge, /changeAppLocale\(locale(?: as AppLocale)?\)/)
    assert.match(
      childBridge,
      /state\.config\.channels\.map\(\(channel\) => \(\{ \.\.\.channel, baseUrl: gatewayBaseUrl, apiKey: gatewayApiKey, apiFormat: "openai"(?: as const)? \}\)\)/
    )
    assert.match(childBridge, /state\.updateConfig\("apiFormat", "openai"\)/)
    assert.match(childBridge, /window\.parent !== window \? window\.parent : window\.opener/)
    assert.match(childBridge, /event\.source !== host/)
    assert.equal((init.match(/installSub2Bridge/g) || []).length, 2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('infinite canvas adapter accepts the translated v0.14 home button', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'infinite-canvas-adapter-i18n-'))
  try {
    for (const relative of [
      'web/index.html',
      'web/src/router.tsx',
      'web/src/components/layout/client-root-init.tsx',
      'web/src/layouts/user-layout.tsx',
      'web/src/components/agent/agent-chat.tsx',
      'web/src/pages/home/index.tsx',
      'web/src/services/image-storage.ts',
      'canvas-agent/src/agent/codex-history.test.ts',
    ]) {
      const target = path.join(root, relative)
      await mkdir(path.dirname(target), { recursive: true })
      await writeFile(target, legacyFixtures[relative], 'utf8')
    }

    const homePath = path.join(root, 'web/src/pages/home/index.tsx')
    const home = await readFile(homePath, 'utf8')
    const translatedHome = home.includes('{t("home.openCanvas")}')
      ? home
      : home.replace(
          /(<Button size="large" onClick=\{\(\) => navigate\("\/canvas"\)\}>\r?\n)(\s*)[^\r\n]+(\r?\n\s*<\/Button>)/,
          (_, opening, indentation, closing) => `${opening}${indentation}{t("home.openCanvas")}${closing}`,
        )
    assert.match(translatedHome, /\{t\("home\.openCanvas"\)\}/, 'fixture must model the v0.14 translated home button')
    await writeFile(homePath, translatedHome, 'utf8')

    await applyInfiniteCanvasPatches({ root })
    await applyInfiniteCanvasPatches({ root })

    const patchedHome = await readFile(homePath, 'utf8')
    assert.match(patchedHome, /navigate\("\/image"\)/)
    assert.equal((patchedHome.match(/navigate\("\/image"\)/g) || []).length, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Canvas SPA fallback keeps missing assets ahead of both application shells', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'canvas-assets-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = path.join(root, 'embed_on.go')
  const guard = [
    '\t\tif !s.fileExists(cleanPath) {',
    '\t\t\tif isEmbeddedAssetPath(cleanPath) {',
    '\t\t\t\tserveMissingAsset(c)',
    '\t\t\t\treturn',
    '\t\t\t}',
    '',
  ].join('\n')
  const fallback = '\t\t\ts.serveIndexHTML(c)\n\t\t\treturn\n\t\t}\n'
  await writeFile(file, guard + fallback)
  assert.equal(await patchCanvasSPAFallback(file), true)
  const result = await readFile(file, 'utf8')
  assert.ok(result.startsWith(guard))
  assert.match(result.slice(guard.length), /resolveEmbeddedSPARequest\(path\)[\s\S]*s\.serveStaticHTML\(c, indexPath\)/)
  assert.ok(result.endsWith(fallback))
  assert.equal(await patchCanvasSPAFallback(file, true), false)
  await writeFile(file, result.replace('isEmbeddedAssetPath(cleanPath)', 'false'))
  await assert.rejects(patchCanvasSPAFallback(file), /integration drift/)
})
