#!/usr/bin/env node

import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const templateRoot = path.join(scriptDir, 'infinite-canvas-integration', 'canvas-files')

async function replaceOnce(file, marker, replacement, sentinel) {
  let content = await readFile(file, 'utf8')
  if (sentinel && (content.includes(sentinel) || content.includes(sentinel.replaceAll('\n', '\r\n')))) return false
  let effectiveMarker = marker
  let effectiveReplacement = replacement
  let index = content.indexOf(effectiveMarker)
  if (index < 0 && marker.includes('\n')) {
    effectiveMarker = marker.replaceAll('\n', '\r\n')
    effectiveReplacement = replacement.replaceAll('\n', '\r\n')
    index = content.indexOf(effectiveMarker)
  }
  if (index < 0) throw new Error(`Infinite Canvas adapter marker not found in ${file}: ${marker.slice(0, 80)}`)
  content = `${content.slice(0, index)}${effectiveReplacement}${content.slice(index + effectiveMarker.length)}`
  await writeFile(file, content, 'utf8')
  return true
}

export async function patchCanvasGenerationHelpers(file) {
  let content
  try {
    content = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
  if (content.includes('node.metadata?.images')) return false
  if (!content.includes('node.metadata.images')) return false
  content = content.replaceAll('node.metadata.images', 'node.metadata?.images')
  await writeFile(file, content, 'utf8')
  return true
}

export async function patchModelScriptEditorModalStyles(file) {
  let content
  try {
    content = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }

  const contentStyle = /[ \t]*content: \{ height: "100dvh", maxHeight: "100dvh", margin: 0, padding: 0, borderRadius: 0, overflow: "hidden" \},\r?\n/
  if (!contentStyle.test(content)) return false

  await writeFile(file, content.replace(contentStyle, ''), 'utf8')
  return true
}

export async function patchCanvasReferenceImageRead(file) {
  const newline = (await readFile(file, 'utf8')).includes('\r\n') ? '\r\n' : '\n'
  return replaceOnce(
    file,
    'export async function imageToDataUrl(image: { url?: string; dataUrl?: string; storageKey?: string }, options?: ImageReadOptions) {',
    [
      'export async function imageToDataUrl(image: { url?: string; dataUrl?: string; storageKey?: string }, options?: ImageReadOptions) {',
      '    throwIfAborted(options?.signal);',
      '    const originalBlob = image.storageKey ? await getImageBlob(image.storageKey) : null;',
      '    throwIfAborted(options?.signal);',
      '    if (originalBlob) return blobToDataUrl(originalBlob);',
    ].join(newline),
    '    if (originalBlob) return blobToDataUrl(originalBlob);'
  )
}

export async function patchCanvasImageStorage(file) {
  let content
  try {
    content = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }

  let changed = false
  const storageMarker = '    const url = image.dataUrl || (await resolveImageUrl(image.storageKey, image.url || ""));\n'
  const storageReplacement = [
    '    const storedUrl = image.storageKey ? await resolveImageUrl(image.storageKey, "") : "";',
    '    const url = storedUrl || image.dataUrl || image.url || "";',
    '',
  ].join('\n')
  if (!content.includes('const storedUrl = image.storageKey ? await resolveImageUrl(image.storageKey, "")')) {
    const effectiveMarker = content.includes(storageMarker) ? storageMarker : storageMarker.replaceAll('\n', '\r\n')
    if (!content.includes(effectiveMarker)) throw new Error(`Infinite Canvas image storage marker not found in ${file}`)
    const effectiveReplacement = content.includes('\r\n') ? storageReplacement.replaceAll('\n', '\r\n') : storageReplacement
    content = content.replace(effectiveMarker, effectiveReplacement)
    changed = true
  }

  const errorSentinel = 'apiErrors.referenceImageReadFailed'
  if (!content.includes(errorSentinel)) {
    const fetchMarker = '    return blobToDataUrl(await fetchImageBlob(url, options));\n'
    const legacyFetchMarker = '    return blobToDataUrl(await (await fetch(url)).blob());\n'
    const effectiveFetchMarker = content.includes(fetchMarker) ? fetchMarker : fetchMarker.replaceAll('\n', '\r\n')
    const effectiveLegacyFetchMarker = content.includes(legacyFetchMarker) ? legacyFetchMarker : legacyFetchMarker.replaceAll('\n', '\r\n')
    const usesFetchImageBlob = content.includes(effectiveFetchMarker)
    const effectiveMarker = usesFetchImageBlob ? effectiveFetchMarker : effectiveLegacyFetchMarker
    if (!content.includes(effectiveMarker)) throw new Error(`Infinite Canvas image read marker not found in ${file}`)
    const expression = usesFetchImageBlob ? 'await fetchImageBlob(url, options)' : 'await (await fetch(url)).blob()'
    const replacement = [
      '    try {',
      `        return blobToDataUrl(${expression});`,
      '    } catch (error) {',
      '        if (error instanceof Error && error.name === "AbortError") throw error;',
      '        throw new Error(i18n.t("apiErrors.referenceImageReadFailed"));',
      '    }',
      '',
    ].join('\n')
    const effectiveReplacement = content.includes('\r\n') ? replacement.replaceAll('\n', '\r\n') : replacement
    content = content.replace(effectiveMarker, effectiveReplacement)
    changed = true
  }

  if (changed) await writeFile(file, content, 'utf8')
  return changed
}

export async function patchCanvasImageApi(file) {
  let content
  try {
    content = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }

  let changed = false
  const imageResponseFormat = '                response_format: "b64_json",'
  const compatibleImageResponseFormat = '                ...(/gpt-image/.test(requestConfig.model) ? {} : { response_format: "b64_json" }),'
  if (content.includes(imageResponseFormat)) {
    content = content.replaceAll(imageResponseFormat, compatibleImageResponseFormat)
    changed = true
  }

  const formResponseMarker = '\n    formData.set("response_format", "b64_json");\n'
  const formResponseSentinel = '\n    if (!/gpt-image/.test(requestConfig.model)) {'
  if (!content.includes(formResponseSentinel) && !content.includes(formResponseSentinel.replaceAll('\n', '\r\n'))) {
    const effectiveMarker = content.includes(formResponseMarker) ? formResponseMarker : formResponseMarker.replaceAll('\n', '\r\n')
    if (content.includes(effectiveMarker)) {
      const replacement = [
        '',
        '    if (!/gpt-image/.test(requestConfig.model)) {',
        '        formData.set("response_format", "b64_json");',
        '    }',
        '',
      ].join('\n')
      const effectiveReplacement = content.includes('\r\n') ? replacement.replaceAll('\n', '\r\n') : replacement
      content = content.replace(effectiveMarker, effectiveReplacement)
      changed = true
    }
  }

  const imageAppendMarker = '\n    files.forEach((file) => formData.append("image", file));\n'
  if (!content.includes('const imageField = files.length > 1 ? "image[]" : "image";')) {
    const effectiveMarker = content.includes(imageAppendMarker) ? imageAppendMarker : imageAppendMarker.replaceAll('\n', '\r\n')
    if (content.includes(effectiveMarker)) {
      const replacement = [
        '',
        '    const imageField = files.length > 1 ? "image[]" : "image";',
        '    files.forEach((file) => formData.append(imageField, file));',
        '',
      ].join('\n')
      const effectiveReplacement = content.includes('\r\n') ? replacement.replaceAll('\n', '\r\n') : replacement
      content = content.replace(effectiveMarker, effectiveReplacement)
      changed = true
    }
  }

  if (changed) await writeFile(file, content, 'utf8')
  return changed
}

function findJsxOpeningTagEnd(content, start) {
  let quote = null
  let escaped = false
  let braceDepth = 0

  for (let index = start; index < content.length; index += 1) {
    const character = content[index]

    if (quote) {
      if (escaped) {
        escaped = false
      } else if (character === '\\') {
        escaped = true
      } else if (character === quote) {
        quote = null
      }
      continue
    }

    if (character === '"' || character === "'" || character === '`') {
      quote = character
    } else if (character === '{') {
      braceDepth += 1
    } else if (character === '}') {
      braceDepth = Math.max(0, braceDepth - 1)
    } else if (character === '>' && braceDepth === 0) {
      return index
    }
  }

  return -1
}

async function insertImageWorkspaceButton(file) {
  let content = await readFile(file, 'utf8')
  if (/navigate\s*\(\s*["']\/image["']\s*\)/.test(content)) return false

  const routePattern = /navigate\s*\(\s*["']\/canvas["']\s*\)/g
  const candidates = new Map()

  for (const routeMatch of content.matchAll(routePattern)) {
    const buttonStart = content.lastIndexOf('<Button', routeMatch.index)
    if (buttonStart < 0) continue

    const openingEnd = findJsxOpeningTagEnd(content, buttonStart)
    if (openingEnd < routeMatch.index) continue

    const previousClosing = content.lastIndexOf('</Button>', routeMatch.index)
    if (previousClosing > buttonStart) continue

    const closingStart = content.indexOf('</Button>', openingEnd + 1)
    if (closingStart < 0) continue

    candidates.set(buttonStart, { buttonStart, closingStart })
  }

  if (candidates.size !== 1) {
    throw new Error(`Infinite Canvas adapter expected one /canvas Button in ${file}, found ${candidates.size}`)
  }

  const [{ buttonStart, closingStart }] = candidates.values()
  const lineStart = content.lastIndexOf('\n', buttonStart - 1) + 1
  const indentation = content.slice(lineStart, buttonStart)
  if (!/^[\t ]*$/.test(indentation)) {
    throw new Error(`Infinite Canvas adapter could not determine Button indentation in ${file}`)
  }

  const newline = content.includes('\r\n') ? '\r\n' : '\n'
  const insertion = [
    `${indentation}<Button type="primary" size="large" onClick={() => navigate("/image")}>`,
    `${indentation}    \u8fdb\u5165\u751f\u56fe\u5de5\u4f5c\u53f0`,
    `${indentation}</Button>`,
  ].join(newline)
  const closingEnd = closingStart + '</Button>'.length

  content = `${content.slice(0, closingEnd)}${newline}${insertion}${content.slice(closingEnd)}`
  await writeFile(file, content, 'utf8')
  return true
}

async function copyTemplate(root, relative) {
  const source = path.join(templateRoot, relative)
  const target = path.join(root, relative)
  await mkdir(path.dirname(target), { recursive: true })
  await copyFile(source, target)
}

export async function applyInfiniteCanvasPatches({ root }) {
  const resolvedRoot = path.resolve(root)
  if (existsSync(path.join(resolvedRoot, 'apps/web/src/router.tsx'))) {
    await applyWorkspacePatches(resolvedRoot)
    return
  }
  const indexPath = path.join(resolvedRoot, 'web/index.html')
  const routerPath = path.join(resolvedRoot, 'web/src/router.tsx')
  const initPath = path.join(resolvedRoot, 'web/src/components/layout/client-root-init.tsx')
  const layoutPath = path.join(resolvedRoot, 'web/src/layouts/user-layout.tsx')
  const agentChatPath = path.join(resolvedRoot, 'web/src/components/agent/agent-chat.tsx')
  const homePath = path.join(resolvedRoot, 'web/src/pages/home/index.tsx')
  const historyTestPath = path.join(resolvedRoot, 'canvas-agent/src/agent/codex-history.test.ts')

  await copyTemplate(resolvedRoot, 'web/src/lib/sub2-bridge.ts')
  await patchCanvasGenerationHelpers(path.join(resolvedRoot, 'web/src/lib/canvas/canvas-generation-helpers.ts'))
  await patchModelScriptEditorModalStyles(path.join(resolvedRoot, 'web/src/components/layout/model-script-editor.tsx'))
  await patchCanvasImageStorage(path.join(resolvedRoot, 'web/src/services/image-storage.ts'))
  await patchCanvasReferenceImageRead(path.join(resolvedRoot, 'web/src/services/image-storage.ts'))
  await patchCanvasImageApi(path.join(resolvedRoot, 'web/src/services/api/image.ts'))

  await replaceOnce(
    indexPath,
    '        <script>\n',
    '        <script nonce="__CSP_NONCE_VALUE__">\n',
    'nonce="__CSP_NONCE_VALUE__"'
  )

  await replaceOnce(
    routerPath,
    'export const router = createBrowserRouter([',
    'const routerBasename = import.meta.env.BASE_URL.replace(/\\/$/, "") || "/";\n\nexport const router = createBrowserRouter([',
    'const routerBasename = import.meta.env.BASE_URL'
  )

  let router = await readFile(routerPath, 'utf8')
  if (!router.includes('basename: routerBasename')) {
    const closing = /\]\);\s*$/
    if (!closing.test(router)) throw new Error(`Infinite Canvas router closing marker not found in ${routerPath}`)
    router = router.replace(closing, '], { basename: routerBasename });\n')
    await writeFile(routerPath, router, 'utf8')
  }

  await replaceOnce(
    initPath,
    'import { usePromptSourceScheduler } from "@/hooks/use-prompt-source-scheduler";',
    'import { usePromptSourceScheduler } from "@/hooks/use-prompt-source-scheduler";\nimport { installSub2Bridge } from "@/lib/sub2-bridge";',
    'import { installSub2Bridge } from "@/lib/sub2-bridge";'
  )

  await replaceOnce(
    initPath,
    '    usePromptSourceScheduler();\n',
    '    usePromptSourceScheduler();\n\n    useEffect(() => installSub2Bridge(), []);\n',
    'useEffect(() => installSub2Bridge(), []);'
  )

  await replaceOnce(
    layoutPath,
    'export default function UserLayout({ children }: { children: ReactNode }) {\n    return (',
    'export default function UserLayout({ children }: { children: ReactNode }) {\n    const embedded = typeof window !== "undefined" && window.parent !== window;\n\n    return (',
    'const embedded = typeof window !== "undefined" && window.parent !== window;'
  )


  const historyTest = await readFile(historyTestPath, 'utf8')
  if (historyTest.includes('\uFFFD')) {
    await writeFile(historyTestPath, historyTest.replaceAll('\uFFFD', '\\uFFFD'), 'utf8')
  }

  await insertImageWorkspaceButton(homePath)

  await replaceOnce(
    agentChatPath,
    'detail={"detail" in working ? working.detail : undefined}',
    'detail={"detail" in working && typeof working.detail === "string" ? working.detail : undefined}',
    'typeof working.detail === "string"'
  )

  await replaceOnce(
    layoutPath,
    '                <AppTopNav />',
    '                {!embedded && <AppTopNav />}',
    '{!embedded && <AppTopNav />}'
  )
}

const workspaceScriptCspPatches = [
  {
    file: 'packages/model-runtime/src/script.ts',
    marker: [
      'export async function runScript<T = unknown>(args: ScriptArgs, host: ScriptHost): Promise<T> {',
      '    const { config, signal } = args;',
      '    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");',
      '    const main = new Function(`"use strict";\\n${args.script}\\nreturn typeof main === "function" ? main : undefined;`)();',
      '    if (typeof main !== "function") throw new Error("SCRIPT_ENTRY_REQUIRED");',
    ].join('\n'),
    replacement: [
      'export async function runScript<T = unknown>(args: ScriptArgs, host: ScriptHost): Promise<T> {',
      '    const { config, signal } = args;',
      '    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");',
      '    // sub2-canvas-script-csp:v1',
      '    let createMain: Function;',
      '    try {',
      '        createMain = new Function(`"use strict";\\n${args.script}\\nreturn typeof main === "function" ? main : undefined;`);',
      '    } catch (error) {',
      '        if (error instanceof EvalError && /(?:unsafe-eval|content security policy|\\bcsp\\b)/i.test(error.message)) {',
      '            throw new ModelExecutionError("SCRIPT_CSP_BLOCKED");',
      '        }',
      '        throw error;',
      '    }',
      '    const main = createMain();',
      '    if (typeof main !== "function") throw new Error("SCRIPT_ENTRY_REQUIRED");',
    ].join('\n'),
    sentinels: ['sub2-canvas-script-csp', 'SCRIPT_CSP_BLOCKED'],
    required: 'import { ModelExecutionError } from "@infinite-canvas/shared/model-http";',
  },
  {
    file: 'packages/shared/src/model-http.ts',
    marker: 'export const modelErrorMessages = {\n',
    replacement: [
      'export const modelErrorMessages = {',
      '    SCRIPT_CSP_BLOCKED: "画布脚本被站点安全策略阻止，请联系管理员检查画布 CSP",',
      '',
    ].join('\n'),
    sentinels: ['SCRIPT_CSP_BLOCKED'],
    required: 'export type ModelErrorCode = keyof typeof modelErrorMessages;',
  },
]

function strictWorkspaceScriptCspPatch(content, patch, check) {
  const newline = content.includes('\r\n') ? '\r\n' : '\n'
  const marker = patch.marker.replaceAll('\n', newline)
  const replacement = patch.replacement.replaceAll('\n', newline)
  const occurrences = (value, search) => value.split(search).length - 1
  const fail = (reason) => { throw new Error(`Infinite Canvas workspace script CSP ${reason} in ${patch.file}`) }

  if (occurrences(content, patch.required) !== 1) fail('contract drift')
  const applied = occurrences(content, replacement)
  if (applied === 1) {
    const remaining = content.replace(replacement, '')
    if (remaining.includes(marker) || patch.sentinels.some((sentinel) => remaining.includes(sentinel))) fail('patch drift')
    return content
  }
  if (applied || patch.sentinels.some((sentinel) => content.includes(sentinel))) fail('patch drift')
  if (occurrences(content, marker) !== 1) fail('marker drift')
  if (check) fail('patch missing')
  return content.replace(marker, replacement)
}

export async function patchWorkspaceScriptCsp(root, check = false) {
  const updates = []
  for (const patch of workspaceScriptCspPatches) {
    const file = path.join(root, patch.file)
    let content
    try {
      content = await readFile(file, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') throw new Error(`Infinite Canvas workspace script CSP file missing: ${patch.file}`)
      throw error
    }
    const patched = strictWorkspaceScriptCspPatch(content, patch, check)
    if (patched !== content) updates.push({ file, content: patched })
  }
  for (const update of updates) await writeFile(update.file, update.content, 'utf8')
  return updates.length > 0
}

export async function checkWorkspaceScriptCsp(root) {
  return patchWorkspaceScriptCsp(root, true)
}

async function applyWorkspacePatches(root) {
  await patchWorkspaceScriptCsp(root)
  const compatibility = JSON.parse(await readFile(path.join(scriptDir, 'infinite-canvas-integration/workspace-type-compatibility.json'), 'utf8'))
  for (const patch of compatibility) {
    await replaceOnce(path.join(root, patch.file), patch.marker, patch.replacement, patch.replacement)
  }
  const workbench = path.join(root, 'packages/workbench/src')
  const bridgePath = path.join(workbench, 'lib/sub2-bridge.ts')
  await copyFile(path.join(templateRoot, 'workspace/sub2-bridge.ts'), bridgePath)
  const routerPath = path.join(root, 'apps/web/src/router.tsx')
  await replaceOnce(
    routerPath,
    'export const router = createBrowserRouter([',
    'const routerBasename = import.meta.env.BASE_URL.replace(/\\/$/, "") || "/";\n\nexport const router = createBrowserRouter([',
    'const routerBasename = import.meta.env.BASE_URL'
  )
  let router = await readFile(routerPath, 'utf8')
  if (!router.includes('basename: routerBasename')) {
    if (!/\]\);\s*$/.test(router)) throw new Error(`Infinite Canvas router closing marker not found in ${routerPath}`)
    router = router.replace(/\]\);\s*$/, '], { basename: routerBasename });\n')
    await writeFile(routerPath, router, 'utf8')
  }
  await replaceOnce(path.join(root, 'apps/web/index.html'), '        <script>\n', '        <script nonce="__CSP_NONCE_VALUE__">\n', 'nonce="__CSP_NONCE_VALUE__"')
  await replaceOnce(path.join(root, 'apps/web/index.html'), 'src="/config.js"', 'src="%BASE_URL%config.js"', 'src="%BASE_URL%config.js"')
  const initPath = path.join(workbench, 'components/layout/client-root-init.tsx')
  await replaceOnce(
    initPath,
    'import { usePromptSourceScheduler } from "@workbench/hooks/use-prompt-source-scheduler";',
    'import { usePromptSourceScheduler } from "@workbench/hooks/use-prompt-source-scheduler";\nimport { installSub2Bridge } from "@workbench/lib/sub2-bridge";',
    'import { installSub2Bridge } from "@workbench/lib/sub2-bridge";'
  )
  await replaceOnce(initPath, '    usePromptSourceScheduler();\n', '    usePromptSourceScheduler();\n    useEffect(() => installSub2Bridge(), []);\n', 'useEffect(() => installSub2Bridge(), []);')
  const layoutPath = path.join(workbench, 'layouts/user-layout.tsx')
  await replaceOnce(
    layoutPath,
    '    const sidebar = !canvas;',
    '    const embedded = typeof window !== "undefined" && window.parent !== window;\n    const sidebar = !canvas && !embedded;',
    'const embedded = typeof window !== "undefined" && window.parent !== window;'
  )
  await replaceOnce(layoutPath, '{!canvas && layout && binding ?', '{!canvas && !embedded && layout && binding ?', '{!canvas && !embedded && layout && binding ?')
  // v1 reads reference originals through StorageAdapter and already exposes /create.
  // The former image-storage, /image, Ant Design, and CLI-history patches are obsolete.
}

async function main() {
  const args = process.argv.slice(2)
  const rootIndex = args.indexOf('--root')
  const root = rootIndex >= 0 ? args[rootIndex + 1] : args[0]
  if (!root) throw new Error('Usage: node scripts/apply-infinite-canvas-patches.mjs --root <path>')
  await applyInfiniteCanvasPatches({ root })
  console.log(`Infinite Canvas adapter applied: ${path.resolve(root)}`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
}
