function entries(markdown = "") {
  return markdown.replace(/\r\n/g, "\n").split(/\n(?=[+*-] )/)
    .map((block) => block.match(/^[+*-] .*(?:\n[ \t]+.+)*/m)?.[0]?.trim())
    .filter(Boolean)
}

export function changelogChanges(previous, current) {
  const before = new Set(entries(previous))
  return entries(current).filter((entry) => !before.has(entry)).join("\n")
}

export function concreteSubjects(subjects = []) {
  return subjects.filter((subject) => subject.trim() &&
    !/^(?:Merge |chore(?:\([^)]*\))?: (?:update .* upstream|sync|bump|release)|[0-9a-f]{7,40}$)/i.test(subject)
  ).map((subject) => `- ${subject}`).join("\n")
}

export function concreteCanvasSubjects(subjects = []) {
  return concreteSubjects(subjects.filter((subject) => {
    const detail = subject.trim().replace(/^[a-z]+(?:\([^)]*\))?!?:\s*/i, '').replace(/\s*\(#\d+\)$/, '')
    return detail && !/^[0-9a-f]{7,64}$/i.test(detail) &&
      !/^(?:sync|bump|release)(?:\b|:)/i.test(detail) &&
      !/^(?:update|sync)\b.*\bupstream\b/i.test(detail) &&
      !/^(?:update|modify|change)(?:\s+(?:readme(?:\.md)?|changelog(?:\.md)?|docs?|files?|source))?\.?$/i.test(detail)
  }))
}

export function canvasNotesFromRevisions({ git, canvasRoot, previousCanvas, currentCanvas, previousChangelog, currentChangelog }) {
  if (![previousCanvas, currentCanvas].every((sha) => /^[0-9a-f]{40}$/.test(sha || ''))) {
    throw new Error('Canvas notes require both immutable source revisions.')
  }
  const previousVersion = git(canvasRoot, 'show', `${previousCanvas}:VERSION`)
  const currentVersion = git(canvasRoot, 'show', `${currentCanvas}:VERSION`)
  if (![previousVersion, currentVersion].every((version) => /^v?\d+\.\d+\.\d+$/.test(version))) {
    throw new Error('Canvas source notes require valid VERSION values.')
  }
  const sameVersion = previousVersion.replace(/^v/, '') === currentVersion.replace(/^v/, '')
  let canvas = changelogChanges(previousChangelog, currentChangelog)
  if (!canvas && sameVersion) {
    // CI initializes the submodule with depth=1. Fetch the pinned current
    // revision's full history before inspecting the exact forward range.
    if (git(canvasRoot, 'rev-parse', '--is-shallow-repository') === 'true') {
      git(canvasRoot, 'fetch', '--unshallow', '--no-tags', 'origin', currentCanvas)
    }
    try { git(canvasRoot, 'merge-base', '--is-ancestor', previousCanvas, currentCanvas) } catch {
      throw new Error('Canvas source notes require a forward ancestor range; refusing downgrade or cross-grade notes.')
    }
    const changed = git(canvasRoot, 'diff', '--name-only', previousCanvas, currentCanvas)
    if (changed) canvas = concreteCanvasSubjects(git(canvasRoot, 'log', '--reverse', '--format=%s', `${previousCanvas}..${currentCanvas}`).split('\n'))
  }
  if (!canvas) throw new Error('Canvas changed without concrete changelog entries or same-version source changes; publication requires release notes.')
  return { canvas, canvasSourceVersion: sameVersion ? currentVersion : '' }
}

export function reviewedRepositoryNotes(commits = []) {
  if (commits.some((sha) => !/^[0-9a-f]{40}$/.test(sha))) throw new Error('Repository details require immutable commit revisions.')
  if (!commits.includes('5bff288443f21de2fe5ce2c995316264763e6903')) return []
  return [`### Canvas Script Execution Fix

- Restore model-call script execution by allowing unsafe-eval only on /canvas-app and its subroutes; preserve nonce handling and the main site's existing policy.
- Report SCRIPT_CSP_BLOCKED when browser policy blocks script construction, while preserving ordinary script, HTTP and cancellation error handling.
- Require a browser smoke check of the binary with embedded Canvas resources before publishing release tags or assets.`]
}

export function upstreamChanges(markdown) {
  return markdown.replace(/\r\n/g, "\n")
    .split(/^##[^\n]*(?:Installation|Documentation|New Contributors|Contributors|安装|文档)/mi)[0]
    .replace(/^>.*\n?/gm, "")
    .replace(/^\*\*Full Changelog\*\*:.*$/gm, "")
    .replace(/(?:\n---\s*)+$/, "").trim()
}

export function previousReleaseTag(releases, version) {
  const parse = (value) => /^v?\d+\.\d+\.\d+$/.test(value || '') ? value.replace(/^v/, '').split('.').map(Number) : null
  const compare = (left, right) => left[0] - right[0] || left[1] - right[1] || left[2] - right[2]
  const target = parse(version)
  if (!target) throw new Error('Invalid release version.')
  return releases.flat().filter((release) => !release.draft && !release.prerelease && parse(release.tag_name) && compare(parse(release.tag_name), target) < 0)
    .sort((a, b) => compare(parse(b.tag_name), parse(a.tag_name)))[0]?.tag_name || ''
}

export function featureIntegrationNotes({ qqbotSource = '', previousQQbotSource = '', notificationSource = '', previousNotificationSource = '', repository = 'kibght/sub2aouter' }) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) throw new Error('Invalid feature source repository.')
  for (const sha of [qqbotSource, previousQQbotSource, notificationSource, previousNotificationSource]) {
    if (sha && !/^[a-f0-9]{40}$/.test(sha)) throw new Error('Invalid immutable feature source revision.')
  }
  const sourceLink = (sha) => `- Source: [${sha.slice(0, 12)}](https://github.com/${repository}/commit/${sha}).`
  const notes = []
  if (qqbotSource && qqbotSource !== previousQQbotSource) {
    notes.push(`### QQ Bot API Migration

- Bot APIs now use /api/v1/admin/bot/*, and binding redemption uses /api/v1/admin/bot-bindings/redeem. This server release requires the matching QQ bot plugin 1.4.12.
- Full-access scoped administrator keys can authorize these routes while each user's Bot token still enforces account ownership; existing bindings remain valid.
${sourceLink(qqbotSource)}`)
  }
  if (notificationSource && notificationSource !== previousNotificationSource) {
    notes.push(`### Balance Notification Reliability

- Persist low-balance events and delivery results, retry pending emails after failures and restarts, and reconcile missed notifications.
- Invalidate notification preference caches and keep email and QQ delivery states independent, including QQ claim and acknowledgement checks.
${sourceLink(notificationSource)}`)
  }
  return notes
}

export function composeReleaseNotes({ upstream = "", canvas = "", repository = "", integrations = [], canvasTag = "", canvasSourceVersion = "" }) {
  const sections = []
  if (upstream.trim()) sections.push(upstreamChanges(upstream))
  if (canvas.trim()) sections.push(`### Infinite Canvas ${canvasSourceVersion ? `source updates (VERSION ${canvasSourceVersion})` : canvasTag}\n\n${canvas.trim()}`)
  if (repository.trim()) sections.push(repository.trim())
  for (const integration of integrations) {
    if (integration?.trim()) sections.push(integration.trim())
  }
  const body = sections.join("\n\n").trim()
  if (!/^[+*-] \S/m.test(body)) throw new Error("Concrete release changes are required; refusing a hash-only or empty release.")
  if (body.includes("\uFFFD") || /\?{4,}/.test(body)) throw new Error("Invalid release notes encoding.")
  return `## 本次修复内容\n\n${body}\n`
}
