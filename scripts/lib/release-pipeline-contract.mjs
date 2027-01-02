import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

export const RELEASE_PIPELINE_FILES = Object.freeze([
  '.github/workflows/upstream-theme-sync.yml',
  '.github/workflows/infinite-canvas-upstream-sync.yml',
  '.github/workflows/theme-binary-release.yml',
  '.github/workflows/backend-ci.yml',
  '.github/workflows/automation-alert.yml',
  '.github/workflows/sync-watchdog.yml',
  '.github/workflows/security-scan.yml',
  '.github/workflows/release.yml',
  'scripts/ci/check-security.sh',
  'tools/check_pnpm_audit_exceptions.py',
  'scripts/resolve-github-release.mjs',
  'scripts/check-sync-health.mjs',
  'scripts/build-infinite-canvas.mjs',
  'scripts/ci/retry.sh',
  'scripts/ci/release-identity.sh',
  'scripts/ci/preserve-upstream-metadata.sh',
  'scripts/sync-published-upstream.mjs',
  'scripts/sync-infinite-canvas.mjs',
  'scripts/lib/upstream-wire-merge.mjs',
  'scripts/ci/image-digest.sh',
  'scripts/ci/align-release-image.sh',
  'scripts/verify-release-assets.mjs',
  'scripts/write-release-notes.mjs',
  'scripts/lib/release-notes.mjs',
  'scripts/ci/restore-workflow-snapshots.sh',
  'scripts/apply-bot-binding.mjs',
  'scripts/apply-qq-bot-binding.mjs',
  'scripts/apply-bot-checkin-rewards.mjs',
  'scripts/apply-bot-personal-info.mjs',
  'scripts/apply-balance-notification-reliability.mjs',
  'scripts/balance-notification-overlay.json',
  'scripts/lib/github-release.mjs',
  'scripts/lib/sync-health.mjs',
  'backend/internal/service/update_service.go',
  'Dockerfile',
  'frontend/src/components/common/VersionBadge.vue',
  'frontend/src/views/HomeView.vue',
  'README.md',
  'scripts/lib/release-version.mjs',
  'scripts/next-release-version.mjs',
  'theme/apophis/files/frontend/src/views/HomeView.vue',
  'theme/apophis/files/README.md',
  'theme/apophis/files/.github/workflows/theme-binary-release.yml',
  'theme/apophis/manifest.json',
])

function violation(code, path, message) {
  return { code, path, message }
}

function hasPattern(text, pattern) {
  return pattern.test(text)
}

function indentedBlock(text, key, indentation) {
  const lines = text.split(/\r?\n/)
  const prefix = ' '.repeat(indentation)
  const start = lines.indexOf(`${prefix}${key}:`)
  if (start < 0) return ''
  let end = start + 1
  while (end < lines.length) {
    const line = lines[end]
    if (line.trim() && line.search(/\S/) <= indentation) break
    end++
  }
  return lines.slice(start, end).join('\n')
}

function hasJobDependency(job, dependency) {
  const needs = job.match(/^    needs:\s*(.+)$/m)?.[1] || ''
  return needs.replace(/[\[\]]/g, '').split(',').map((name) => name.trim()).includes(dependency)
}

function hasOrderedMarkers(text, markers) {
  let cursor = -1
  for (const marker of markers) {
    const index = text.indexOf(marker, cursor + 1)
    if (index < 0 || index <= cursor) {
      return false
    }
    cursor = index
  }
  return true
}

function hasPinnedCanvasFreshnessCheck(workflow, sourceSha) {
  const mismatch = `if [[ "$${sourceSha}" != "$LATEST_CANVAS_SHA" ]]; then`
  const start = workflow.indexOf(mismatch)
  if (start < 0) return false
  const nextStep = workflow.indexOf('\n      - name:', start)
  const guard = workflow.slice(start, nextStep < 0 ? undefined : nextStep)
  return hasOrderedMarkers(guard, [
    mismatch,
    'CANVAS_CHECK_JSON="$(mktemp)"',
    'node scripts/sync-infinite-canvas.mjs --root . --check',
    '--release-tag "$CANVAS_RELEASE_TAG" --expected-sha "$LATEST_CANVAS_SHA" > "$CANVAS_CHECK_JSON"',
    "if ! jq -e '.changed == false and .ahead_of_release == true' \"$CANVAS_CHECK_JSON\" > /dev/null; then",
    'exit 1',
    'fi',
    'rm -f "$CANVAS_CHECK_JSON"',
    'fi',
  ]) && !guard.includes('--apply')
}

function hasConcreteCanvasNotes(writer, library) {
  const start = library.indexOf('export function canvasNotesFromRevisions(')
  const end = library.indexOf('\nexport function ', start + 1)
  const helper = start < 0 ? '' : library.slice(start, end < 0 ? undefined : end)
  return /import \{[^}]*\bcanvasNotesFromRevisions\b[^}]*\} from ["']\.\/lib\/release-notes\.mjs["']/.test(writer) &&
    hasOrderedMarkers(writer, [
      'const sourceNotes = canvasNotesFromRevisions({',
      'git, canvasRoot, previousCanvas, currentCanvas: env.CURRENT_CANVAS_SHA,',
      'previousChangelog: git(canvasRoot, "show",',
      'currentChangelog: git(canvasRoot, "show",',
      'canvas = sourceNotes.canvas',
      'canvasSourceVersion = sourceNotes.canvasSourceVersion',
      'composeReleaseNotes({ upstream, canvas, repository, integrations, canvasTag:',
      'canvasSourceVersion })',
    ]) &&
    hasOrderedMarkers(helper, [
      "const sameVersion = previousVersion.replace(/^v/, '') === currentVersion.replace(/^v/, '')",
      'let canvas = changelogChanges(previousChangelog, currentChangelog)',
      'if (!canvas && sameVersion) {',
      "git(canvasRoot, 'merge-base', '--is-ancestor', previousCanvas, currentCanvas)",
      "const changed = git(canvasRoot, 'diff', '--name-only', previousCanvas, currentCanvas)",
      "if (changed) canvas = concreteCanvasSubjects(git(canvasRoot, 'log', '--reverse', '--format=%s',",
      "`${previousCanvas}..${currentCanvas}`",
      "if (!canvas) throw new Error('Canvas changed without concrete changelog entries or same-version source changes; publication requires release notes.')",
      "return { canvas, canvasSourceVersion: sameVersion ? currentVersion : '' }",
    ])
}

function manifestHasPatch(manifest, target, sentinel) {
  return (manifest.patches || []).some(
    (entry) => entry.target === target && entry.sentinel === sentinel,
  )
}

function manifestHasFile(manifest, target) {
  return (manifest.files || []).some((entry) => entry.target === target)
}

function remoteActionsPinned(workflows) {
  for (const workflow of workflows) {
    for (const match of workflow.matchAll(/^\s*(?:-\s*)?uses:\s*([^\s#]+)/gm)) {
      const reference = match[1]
      if (reference.startsWith('./')) {
        continue
      }
      if (!/^[^@\s]+@[0-9a-f]{40}$/.test(reference)) {
        return false
      }
    }
  }
  return true
}

export async function verifyReleasePipelineContract(root = '.', options = {}) {
  const base = resolve(root)
  const readText = options.readText || ((path) => readFile(resolve(base, path), 'utf8'))
  const files = new Map()
  const violations = []

  for (const path of RELEASE_PIPELINE_FILES) {
    try {
      files.set(path, await readText(path))
    } catch (error) {
      violations.push(violation('file.missing', path, `Unable to read required file: ${error.message}`))
    }
  }

  const check = (code, path, condition, message) => {
    if (!condition) {
      violations.push(violation(code, path, message))
    }
  }

  const syncPath = '.github/workflows/upstream-theme-sync.yml'
  const sync = files.get(syncPath) || ''
  const workflowRestorePath = 'scripts/ci/restore-workflow-snapshots.sh'
  const workflowRestore = files.get(workflowRestorePath) || ''
  check('sync.no_push_release', syncPath, !sync.includes('\n  push:') && hasPattern(sync, /\non:\n  workflow_dispatch:/), 'Repository pushes must never publish a themed release automatically.')
  check('sync.coordinated_round', syncPath, !sync.includes('  schedule:') && sync.includes('scheduled_round:') && sync.includes('SCHEDULED_ROUND'), 'Theme sync must be dispatched by the single hourly coordinator.')
  const canvasEntry = indentedBlock(sync, 'sync-canvas', 2)
  const repositoryCodeSync = indentedBlock(sync, 'sync-repository-code', 2)
  check('sync.canvas_entry', syncPath,
    canvasEntry.includes('if: ${{ inputs.repository_release != true && inputs.scheduled_round != true }}') &&
    canvasEntry.includes('uses: ./.github/workflows/infinite-canvas-upstream-sync.yml') &&
    canvasEntry.includes('skip_release_dispatch: true') &&
    canvasEntry.includes('secrets: inherit') &&
    !canvasEntry.includes('continue-on-error:'),
    'Manual upstream sync must await the reusable Canvas updater without repeating coordinated or repository-only rounds.')
  check('sync.canvas_permissions', syncPath,
    hasPattern(indentedBlock(sync, 'permissions', 0), /^  pull-requests: write$/m),
    'The upstream workflow must grant the pull request permission required by its reusable Canvas updater.')
  check('sync.canvas_gate', syncPath,
    hasJobDependency(repositoryCodeSync, 'sync-canvas') &&
    repositoryCodeSync.includes("if: ${{ !cancelled() && inputs.repository_release != true && (needs.sync-canvas.result == 'success' || (inputs.scheduled_round == true && needs.sync-canvas.result == 'skipped')) }}") &&
    !repositoryCodeSync.includes('continue-on-error:'),
    'Sub2 source synchronization must wait for Canvas success and allow a skipped Canvas job only in a coordinated round.')
  check('sync.upstream', syncPath, sync.includes('https://github.com/Wei-Shaw/sub2api.git'), 'Sync must fetch the canonical upstream repository.')
  const releaseCliPath = 'scripts/resolve-github-release.mjs'
  const releaseCli = files.get(releaseCliPath) || ''
  const releaseLibraryPath = 'scripts/lib/github-release.mjs'
  const releaseLibrary = files.get(releaseLibraryPath) || ''
  check('sync.upstream_release_metadata', syncPath, sync.includes('node scripts/resolve-github-release.mjs') && sync.includes('--repository Wei-Shaw/sub2api') && sync.includes('UPSTREAM_RELEASE_TAG') && sync.includes('UPSTREAM_RELEASE_ID'), 'Scheduled Sub2API syncs must read one immutable latest-release descriptor before fetching source.')
  check('sync.release_discovery_cli', syncPath, sync.includes('node scripts/resolve-github-release.mjs') && releaseCli.includes('fetchLatestRelease') && releaseLibrary.includes('response.status === 404') && releaseLibrary.includes('response.status === 429') && releaseLibrary.includes('response.status >= 500'), 'Synchronization must use the tested fail-closed latest-release discovery CLI with bounded transient retry.')
  check('sync.release_fail_closed', syncPath, sync.includes('steps.upstream_release.outputs.found') && sync.includes('steps.upstream_release.outputs.tag') && !/releases\/latest[^\n]*\|\| true/.test(sync), 'Sub2API release discovery must fall back only on an explicit no-release result and fail on other API errors.')
  check('sync.upstream_release_ref', syncPath, sync.includes('refs/apophis/upstream-release') && !sync.includes(':refs/tags/${UPSTREAM_RELEASE_TAG}'), 'Upstream release tags must use a private ref and never collide with themed release tags.')
  check('sync.release_source_tag', syncPath,
    sync.includes('UPSTREAM_RELEASE_TAG') &&
    sync.includes('DISCOVERED_UPSTREAM_RELEASE_TAG') &&
    sync.includes('git fetch --depth=1 --force upstream "refs/tags/${UPSTREAM_RELEASE_TAG}:${UPSTREAM_RELEASE_REF}"') &&
    sync.includes('git worktree add --detach "$GENERATED_DIR" "$UPSTREAM_RELEASE_REF"') &&
    sync.includes('TAG_UPSTREAM_VERSION') &&
    !sync.includes('upstream_ref:') &&
    !sync.includes('UPSTREAM_REF') &&
    !sync.includes('FETCH_HEAD'),
    'Every upstream synchronization must build only the discovered published release tag.')
  check('sync.release_version_metadata', syncPath,
    sync.includes('RELEASE_VERSION_FROM_TAG') &&
    sync.includes('TAG_UPSTREAM_VERSION') &&
    sync.includes('UPSTREAM_RELEASE_PUBLISHED'),
    'Published upstream releases must validate and persist the version carried by the release tag.')
  check('sync.upstream_monotonic', syncPath, sync.includes('merge-base --is-ancestor "$PREVIOUS_UPSTREAM_SHA" "$UPSTREAM_SHA"'), 'Scheduled Sub2API synchronization must reject downgrades and unrelated release history.')
  check('sync.upstream_release_recovery', syncPath, sync.includes('UPSTREAM_RECOVERY_FROM_UNRELEASED') && sync.includes('\"$PREVIOUS_UPSTREAM_RELEASE_TAG\" == unreleased-*') && sync.includes('\"$UPSTREAM_RELEASE_TAG\" != unreleased-*') && sync.includes('\"$UPSTREAM_RELEASE_ID\"') && sync.includes('merge-base --is-ancestor \"$UPSTREAM_SHA\" \"$PREVIOUS_UPSTREAM_SHA\"'), 'Scheduled Sub2API synchronization may recover only from a descendant unreleased snapshot to its published upstream Release ancestor.')
  check('sync.upstream_release_identity', syncPath, sync.includes('UPSTREAM_RELEASE_ID') && sync.includes('PREVIOUS_UPSTREAM_RELEASE_ID') && sync.includes('PREVIOUS_UPSTREAM_RELEASE_TAG') && sync.includes('.apophis-upstream-release-id') && sync.includes('UPSTREAM_IDENTITY_AND_SHA_MATCH') && sync.includes('"$PREVIOUS_UPSTREAM_SHA" == "$UPSTREAM_SHA"'), 'Scheduled Sub2API syncs must deduplicate only when Release identity and source SHA match.')
  check('sync.skip_unchanged', syncPath, sync.includes('SCHEDULED_ROUND') && hasPattern(sync, /PREVIOUS_UPSTREAM_SHA[^\n]+UPSTREAM_SHA/), 'Upstream runs must skip unchanged source revisions once the latest binary Release includes them.')
  check('sync.theme_overlay', syncPath, sync.includes('node scripts/apply-theme.mjs --root .'), 'Sync must apply the Apophis overlay to fetched upstream source.')
  const botBindingFetch = sync.indexOf('git fetch --depth=2 origin "refs/heads/feat/qq-bot-binding:refs/remotes/origin/feat/qq-bot-binding"')
  const botBindingApply = sync.indexOf('node scripts/apply-bot-binding.mjs --root . --ref origin/feat/qq-bot-binding')
  const botBindingCheck = sync.indexOf('node scripts/apply-bot-binding.mjs --root . --ref origin/feat/qq-bot-binding --check')
  check('sync.bot_binding_overlay', syncPath,
    botBindingFetch >= 0 && botBindingFetch < botBindingApply && botBindingApply < botBindingCheck &&
    (files.get('scripts/apply-bot-binding.mjs') || '').includes("origin/feat/qq-bot-binding"),
    'Sync must fetch the bot binding branch, apply its overlay, and verify the generated integration.')
  const qqBotApply = sync.indexOf('node scripts/apply-qq-bot-binding.mjs --root . --ref origin/feat/qq-bot-binding')
  const qqBotCheck = sync.indexOf('node scripts/apply-qq-bot-binding.mjs --root . --ref origin/feat/qq-bot-binding --check')
  check('sync.qq_bot_binding_overlay', syncPath,
    qqBotApply >= 0 && qqBotApply < qqBotCheck &&
    (files.get('scripts/apply-qq-bot-binding.mjs') || '').includes("origin/feat/qq-bot-binding"),
    'Sync must apply and verify the QQ balance-alert delta from the unified bot branch.')
  const checkinFetch = sync.indexOf('git fetch origin "refs/heads/feat/bot-checkin-rewards:refs/remotes/origin/feat/bot-checkin-rewards"')
  const checkinApply = sync.indexOf('node scripts/apply-bot-checkin-rewards.mjs --root . --ref origin/feat/bot-checkin-rewards')
  const checkinCheck = sync.indexOf('node scripts/apply-bot-checkin-rewards.mjs --root . --ref origin/feat/bot-checkin-rewards --check')
  check('sync.bot_checkin_rewards_overlay', syncPath,
    checkinFetch >= 0 && checkinFetch < checkinApply && checkinApply > qqBotApply && checkinApply < checkinCheck && checkinCheck > qqBotCheck &&
    (files.get('scripts/apply-bot-checkin-rewards.mjs') || '').includes("origin/feat/bot-checkin-rewards"),
    'Sync must fetch, apply, and verify the bot check-in rewards overlay after the other bot integrations.')
  const personalInfoFetch = sync.indexOf('git fetch --depth=1 origin "refs/heads/QQbot:refs/remotes/origin/QQbot"')
  const personalInfoApply = sync.indexOf('node scripts/apply-bot-personal-info.mjs --root . --ref origin/QQbot')
  const personalInfoCheck = sync.indexOf('node scripts/apply-bot-personal-info.mjs --root . --ref origin/QQbot --check')
  check('sync.bot_personal_info_overlay', syncPath,
    personalInfoFetch >= 0 && personalInfoFetch < personalInfoApply && personalInfoApply > checkinApply &&
    personalInfoApply < personalInfoCheck && personalInfoCheck > checkinCheck &&
    (files.get('scripts/apply-bot-personal-info.mjs') || '').includes('origin/QQbot'),
    'Sync must fetch, apply, and verify personal-info from QQbot after the other bot integrations.')
  const notificationOverlayPath = 'scripts/apply-balance-notification-reliability.mjs'
  const notificationOverlay = files.get(notificationOverlayPath) || ''
  const notificationFetch = sync.indexOf('+refs/heads/fix/balance-notification-reliability:refs/remotes/origin/fix/balance-notification-reliability')
  const releaseDecision = sync.indexOf('name: Decide whether a release is needed')
  const qqWebsiteApply = sync.indexOf('name: Apply QQ website integration')
  const qqWebsiteCheck = sync.indexOf('--root "$GENERATED_DIR" --ref origin/QQbot --check')
  const notificationApply = sync.indexOf('node scripts/apply-balance-notification-reliability.mjs --root "$GENERATED_DIR" --ref origin/fix/balance-notification-reliability\n')
  const notificationCheck = sync.indexOf('node scripts/apply-balance-notification-reliability.mjs --root . --ref origin/fix/balance-notification-reliability --check')
  check('sync.balance_notification_overlay', syncPath,
    notificationFetch >= 0 && notificationFetch < releaseDecision &&
    qqWebsiteApply > personalInfoApply && qqWebsiteCheck > qqWebsiteApply && notificationApply > qqWebsiteCheck && notificationCheck > notificationApply &&
    sync.includes('cp -a scripts/. "$GENERATED_DIR/scripts/"') &&
    notificationOverlay.includes('origin/fix/balance-notification-reliability') &&
    notificationOverlay.includes("['merge-file', '-p', '--diff3'") && notificationOverlay.includes('verifyRequiredAnchors'),
    'Sync must pin notification fixes, compose their reviewed delta after QQ, and verify both capabilities without replaying an older shared file.')
  const unchangedGuards = sync.split('\n').filter((line) => line.includes('if [[') && line.includes('UPSTREAM_ALREADY_SYNCHRONIZED') && line.includes('-z "$RELEASE_VERSION_OVERRIDE"'))
  check('sync.feature_source_identity', syncPath,
    sync.includes('.apophis-qqbot-source-sha') && sync.includes('.apophis-balance-notification-source-sha') &&
    sync.includes('FEATURE_SOURCE_CHANGED=true') && unchangedGuards.length >= 3 && unchangedGuards.every((line) => line.includes('"$FEATURE_SOURCE_CHANGED" != "true"')),
    'A changed QQ or notification source must rebuild even when the upstream Release is unchanged, and both source SHAs must be recorded.')
  check('sync.metadata', syncPath, sync.includes('.apophis-upstream-sha') && sync.includes('.apophis-repository-sha') && sync.includes('.apophis-canvas-sha') && sync.includes('scripts/write-release-notes.mjs') && sync.includes('scripts/ci/preserve-upstream-metadata.sh'), 'Sync must persist upstream, repository, Canvas, and release notes metadata.')
  check('sync.repository_recovery', syncPath, sync.includes('repository_release:') && sync.includes('PREVIOUS_CANVAS_SHA') && sync.includes('Repository source drift is intentionally not published') && sync.includes('UPSTREAM_ALREADY_SYNCHRONIZED'), 'Scheduled syncs may publish Canvas drift, while repository-only changes require explicit repository_release=true.')
  check('sync.canvas_freshness', syncPath,
    sync.includes('name: Verify Infinite Canvas dependency is current') &&
    sync.includes('node scripts/resolve-github-release.mjs') &&
    sync.includes('--repository basketikun/infinite-canvas') &&
    hasPinnedCanvasFreshnessCheck(sync, 'CURRENT_CANVAS_SHA'),
    'Theme publication must verify the pinned published release and only allow a same-version descendant snapshot without applying source changes.')
  check('sync.release_notes_encoding', syncPath, sync.includes('node scripts/write-release-notes.mjs') && !/\?{4,}/.test(sync), 'Release notes must use the concrete notes composer without encoding placeholders.')
  check('sync.repository_source', syncPath,
    sync.includes('git worktree add --detach "$GENERATED_DIR" "$(git rev-parse HEAD)"') &&
    sync.includes('RELEASE_KIND="repository"') &&
    sync.includes('[[ "$REPOSITORY_RELEASE" == "true" ]]') &&
    sync.includes('Repository push: reusing themed-release without fetching upstream.'),
    'Explicit repository releases must build the checked out main commit without fetching upstream source.')
  check('sync.repository_checkout', syncPath, hasPattern(sync, /name: Checkout theme source[\s\S]{0,300}ref: main/) && !sync.includes("github.event_name == 'push'"), 'Manual and coordinated publication must checkout main explicitly.')
  check('sync.repository_source_sha', syncPath, sync.includes('RELEASE_SOURCE_SHA="$(git rev-parse HEAD)"') && !sync.includes('RELEASE_SOURCE_SHA="${{ github.sha }}"'), 'Repository release metadata must come from the commit actually checked out and built.')
  check('sync.repository_notes', syncPath,
    sync.includes('Compose concrete release notes') &&
    hasConcreteCanvasNotes(files.get('scripts/write-release-notes.mjs') || '', files.get('scripts/lib/release-notes.mjs') || ''),
    'Repository and Canvas publications must include concrete changelog entries or verified same-version forward source changes.')
  check('sync.release_version', syncPath,
    sync.includes('LATEST_RELEASE_VERSION') &&
    sync.includes('repos/${GITHUB_REPOSITORY}/releases/latest') &&
    sync.includes('node scripts/next-release-version.mjs \"$LATEST_RELEASE_VERSION\"'),
    'New release versions must increment from the latest published themed Release.')
  check('sync.published_release_recovery', syncPath,
    sync.includes('LATEST_RELEASE_UPSTREAM_SHA') &&
    sync.includes('LATEST_RELEASE_UPSTREAM_TAG') &&
    sync.includes('UPSTREAM_PUBLICATION_PENDING') &&
    sync.includes('\"$UPSTREAM_PUBLICATION_PENDING\" != \"true\"'),
    'A source already recorded on themed-release must be republished when the latest binary Release contains older upstream metadata.')
  check('sync.binary_source_identity', syncPath,
    sync.includes('upstream_release_tag: ${{ steps.release_outputs.outputs.upstream_release_tag }}') &&
    sync.includes('upstream_sha: ${{ steps.release_outputs.outputs.upstream_sha }}') &&
    sync.includes('expected_upstream_release_tag: ${{ needs.sync-build-publish.outputs.upstream_release_tag }}') &&
    sync.includes('expected_upstream_sha: ${{ needs.sync-build-publish.outputs.upstream_sha }}') &&
    sync.includes('if [[ \"${RELEASE_KIND:-}\" == \"upstream\" ]]') &&
    sync.includes('repository_sync_release_tag: ${{ steps.release_outputs.outputs.repository_sync_release_tag }}') &&
    sync.includes('if [[ \"${UPSTREAM_RELEASE_PUBLISHED:-false}\" == \"true\" ]]') &&
    sync.includes('INITIAL_UPSTREAM_RELEASE_TAG: v0.2.18'),
    'The sync job must pass the selected upstream Release tag and SHA to binary publication.')
  const repositorySync = files.get('scripts/sync-published-upstream.mjs') || ''
  check('sync.repository_upstream_delta', 'scripts/sync-published-upstream.mjs',
    sync.includes('sync-repository-code:') &&
    sync.includes('Apply only the published upstream release delta to main') &&
    sync.includes('node scripts/resolve-github-release.mjs') &&
    sync.includes('--repository Wei-Shaw/sub2api') &&
    sync.includes('steps.upstream_release.outputs.tag') &&
    sync.includes('git fetch --depth=1000 --force upstream') &&
    repositorySync.includes('.apophis-repository-upstream-sha') &&
    repositorySync.includes('.apophis-repository-upstream-tag') &&
    repositorySync.includes('INITIAL_UPSTREAM_RELEASE_TAG') &&
    repositorySync.includes("'diff', '--binary', '--no-ext-diff', baseSha, upstreamSha, '--', '.',") &&
    repositorySync.includes("':(exclude)backend/cmd/server/VERSION'") &&
    repositorySync.includes("['apply', '--3way', '--index']") &&
    repositorySync.includes('`HEAD:refs/heads/${TARGET_BRANCH}`'),
    'After a verified upstream release, only the delta since the last main sync may be applied and pushed to main.')
  check('sync.explicit_release_version', syncPath,
    sync.includes('release_version:') &&
    sync.includes('RELEASE_VERSION_OVERRIDE') &&
    sync.includes('Invalid explicit release version'),
    'Verified repository republishing must support an explicit validated release version.')
  const binaryJobIndex = sync.indexOf('\n  binary-release:\n')
  const promoteLatestIndex = sync.indexOf('\n  promote-latest:\n')
  const latestPushIndex = promoteLatestIndex >= 0 ? sync.indexOf('docker push "${IMAGE}:latest"', promoteLatestIndex) : -1
  const sourceJob = binaryJobIndex >= 0 ? sync.slice(0, binaryJobIndex) : sync
  check('sync.publish_order', syncPath,
    hasOrderedMarkers(sync, [
      'name: Push immutable themed image',
      'name: Update generated release branch',
      '\n  binary-release:\n',
      '\n  promote-latest:\n',
      'docker push "${IMAGE}:latest"',
    ]) && !sourceJob.includes('docker push "${IMAGE}:latest"'),
  'Immutable image and release branch must publish before awaited binaries and final latest promotion.')
  check('sync.latest_image', syncPath, latestPushIndex > promoteLatestIndex && sync.includes('docker pull "${IMAGE}:${RELEASE_VERSION}"'), 'Sync must promote the immutable Docker version to latest only in the final job.')
  check('sync.go_builder_version', syncPath,
    sync.includes("GO_VERSION=\"$(awk '$1 == \"go\" { print $2; exit }' backend/go.mod)\"") &&
    sync.includes('test -n "$GO_VERSION"') &&
    sync.includes('--build-arg "GOLANG_IMAGE=golang:${GO_VERSION}-alpine"'),
  'Docker sync builds must derive the builder image from the generated Go module version.')
  const workflowRestoreInvocations = sync.match(/bash "\$GITHUB_WORKSPACE\/scripts\/ci\/restore-workflow-snapshots\.sh" "\$GENERATED_DIR"/g) || []
  check('sync.workflow_preservation', workflowRestorePath,
    workflowRestoreInvocations.length === 2 &&
    workflowRestore.includes('WORKFLOW_DIR=.github/workflows') &&
    workflowRestore.includes('for workflow in "$WORKFLOW_DIR"/*.yml "$WORKFLOW_DIR"/*.yaml; do') &&
    workflowRestore.includes('git checkout origin/themed-release -- "$workflow"') &&
    workflowRestore.includes('rm -f "$workflow"'),
  'Sync must restore non-owned workflow snapshots through one shared helper before verification and final publication.')
  check('sync.binary_recovery', syncPath,
    sync.includes('NEEDS_BINARY_RELEASE') &&
    sync.includes('gh release view "$BINARY_RELEASE_TAG"') &&
    sync.includes('LATEST_RELEASE_VERSION') &&
    sync.includes('targetCommitish') &&
    sync.includes('run_binary=$RUN_BINARY') &&
    sync.includes('effective_version=$EFFECTIVE_VERSION'),
    'Sync must inspect and repair the latest published binary Release without minting another version.')
  check('sync.binary_call', syncPath,
    sync.includes('binary-release:') &&
    sync.includes('uses: ./.github/workflows/theme-binary-release.yml') &&
    sync.includes('release_ref: ${{ needs.sync-build-publish.outputs.release_ref }}') &&
    sync.includes('force_republish: ${{ inputs.release_version != \'\' }}') &&
    !sync.includes('gh workflow run theme-binary-release.yml'),
  'Source publication must await the local reusable binary workflow at the generated immutable commit.')
  check('sync.latest_promotion', syncPath,
    sync.includes('promote-latest:') &&
    sync.includes('needs: [sync-build-publish, binary-release]') &&
    ['sync-build-publish', 'binary-release', 'promote-latest', 'sync-repository-code', 'sync-canvas'].every(
      (dependency) => hasJobDependency(indentedBlock(sync, 'summary', 2), dependency),
    ) &&
    sync.includes("needs.binary-release.result == 'success'") &&
    sync.includes('needs.sync-build-publish.outputs.should_promote_latest') &&
    latestPushIndex > promoteLatestIndex &&
    !sourceJob.includes('docker push "${IMAGE}:latest"'),
  'The latest image must be promoted only after the reusable binary publication succeeds.')

  const releaseBranchIndex = sync.indexOf('name: Update generated release branch')
  const releaseTreeIndex = sync.indexOf('RELEASE_TREE="$(git write-tree)"', releaseBranchIndex)
  const finalContractIndex = sync.indexOf('node scripts/verify-release-pipeline.mjs --root .', releaseBranchIndex)
  const workflowComparisonIndexes = [
    'cmp "$GITHUB_WORKSPACE/.github/workflows/upstream-theme-sync.yml" .github/workflows/upstream-theme-sync.yml',
    'cmp "$GITHUB_WORKSPACE/.github/workflows/infinite-canvas-upstream-sync.yml" .github/workflows/infinite-canvas-upstream-sync.yml',
    'cmp "$GITHUB_WORKSPACE/scripts/sync-infinite-canvas.mjs" scripts/sync-infinite-canvas.mjs',
    'cmp "$GITHUB_WORKSPACE/.github/workflows/backend-ci.yml" .github/workflows/backend-ci.yml',
    'cmp "$GITHUB_WORKSPACE/.github/workflows/theme-binary-release.yml" .github/workflows/theme-binary-release.yml',
    'cmp "$GITHUB_WORKSPACE/.github/workflows/automation-alert.yml" .github/workflows/automation-alert.yml',
    'cmp "$GITHUB_WORKSPACE/.github/workflows/sync-watchdog.yml" .github/workflows/sync-watchdog.yml',
  ].map((marker) => sync.indexOf(marker, releaseBranchIndex))
  check('sync.verified_workflow_snapshot', syncPath,
    releaseBranchIndex >= 0 &&
    !sync.includes('rm -rf "$GENERATED_DIR/.github/workflows"') &&
    !sync.includes('git checkout origin/themed-release -- .github/workflows') &&
    workflowComparisonIndexes.every((index) => index > releaseBranchIndex) &&
    finalContractIndex > Math.max(...workflowComparisonIndexes) &&
    releaseTreeIndex > finalContractIndex,
  'Generated workflows must remain current and pass byte comparison plus the release contract before snapshot creation.')

  const ciPath = '.github/workflows/backend-ci.yml'
  const ci = files.get(ciPath) || ''
  const reusableCheckoutRefs = ci.match(/ref: \$\{\{ inputs\.ref \|\| github\.sha \}\}/g) || []
  check('ci.reusable_ref', ciPath, hasPattern(ci, /\n  workflow_call:\n/) && ci.includes('description: Commit, branch, or tag to verify') && ci.includes('type: string') && reusableCheckoutRefs.length === 5, 'CI must be reusable and every checkout must verify the requested immutable ref.')
  check('ci.go_version', ciPath, ci.includes("GO_VERSION=\"$(awk '$1 == \"go\" { print $2; exit }' backend/go.mod)\"") && ci.includes('test \"$(go env GOVERSION)\" = \"go${GO_VERSION}\"'), 'Reusable CI must validate the Go toolchain against the generated module version.')

  const canvasSyncPath = '.github/workflows/infinite-canvas-upstream-sync.yml'
  const canvasSync = files.get(canvasSyncPath) || ''
  const canvasScriptPath = 'scripts/sync-infinite-canvas.mjs'
  const canvasScript = files.get(canvasScriptPath) || ''
  const canvasCall = indentedBlock(canvasSync, 'workflow_call', 2)
  const skipCanvasDispatch = indentedBlock(canvasCall, 'skip_release_dispatch', 6)
  const canvasReleaseDispatch = indentedBlock(canvasSync, 'dispatch-release', 2)
  check('canvas_sync.reusable', canvasSyncPath,
    hasPattern(skipCanvasDispatch, /^        type: boolean$/m) &&
    hasPattern(skipCanvasDispatch, /^        default: false$/m),
    'The reusable Canvas workflow must expose a boolean dispatch suppression input that keeps standalone rounds enabled by default.')
  check('canvas_sync.no_recursive_dispatch', canvasSyncPath,
    canvasReleaseDispatch.includes('inputs.skip_release_dispatch != true') &&
    canvasReleaseDispatch.includes("needs.update.result == 'success'") &&
    canvasReleaseDispatch.includes("needs.update.outputs.changed == 'false'") &&
    canvasReleaseDispatch.includes("needs.full-ci.result == 'success'") &&
    canvasReleaseDispatch.includes("needs.merge.result == 'success'") &&
    !canvasReleaseDispatch.includes("github.event_name == 'workflow_call'"),
    'An upstream-invoked Canvas update must suppress its return dispatch while standalone rounds retain the full success gate.')
  const syncSummary = indentedBlock(sync, 'summary', 2)
  const syncAlert = indentedBlock(sync, 'alert-failure', 2)
  check('sync.canvas_observability', syncPath,
    hasJobDependency(syncSummary, 'sync-canvas') &&
    syncSummary.includes('CANVAS_SYNC_RESULT: ${{ needs.sync-canvas.result }}') &&
    hasJobDependency(syncAlert, 'sync-canvas') &&
    syncAlert.includes("needs.sync-canvas.result == 'failure'") &&
    syncAlert.includes('canvas=${{ needs.sync-canvas.result }}'),
    'The unified upstream summary and failure alert must report the Canvas synchronization result.')
  check('canvas_sync.schedule', canvasSyncPath, hasPattern(canvasSync, /cron:\s*'17 \* \* \* \*'/), 'The unified upstream coordinator must run hourly off the load boundary.')
  check('canvas_sync.release_metadata', canvasSyncPath,
    canvasSync.includes('CANVAS_REPOSITORY: basketikun/infinite-canvas') &&
    canvasSync.includes('node scripts/sync-infinite-canvas.mjs --root . --check') &&
    canvasScript.includes('fetchLatestRelease'),
    'Infinite Canvas sync must inspect published release metadata through the standalone sync script.')
  check('canvas_sync.release_fail_closed', canvasSyncPath,
    canvasSync.includes('RELEASE_TAG: ${{ steps.upstream.outputs.release_tag }}') &&
    canvasSync.includes('EXPECTED_SHA: ${{ steps.upstream.outputs.latest_sha }}') &&
    canvasSync.includes('--release-tag "$RELEASE_TAG" --expected-sha "$EXPECTED_SHA"') &&
    !canvasSync.includes('falling back to main') &&
    !canvasSync.includes('RELEASE_TAG="${{'),
    'Infinite Canvas apply must use the exact published tag and SHA discovered by the standalone check.')
  check('canvas_sync.adapter_gate', canvasSyncPath,
    hasOrderedMarkers(canvasSync, [
      'node scripts/sync-infinite-canvas.mjs --root . --apply',
      'git add integrations/infinite-canvas',
    ]) &&
    canvasScript.includes('applyInfiniteCanvasPatches') &&
    canvasScript.includes('applySub2InfiniteCanvasIntegration') &&
    canvasScript.includes("new URL('./build-infinite-canvas.mjs', import.meta.url)") &&
    canvasScript.includes("[buildScript, '--root', candidateRoot, '--install']") &&
    canvasScript.includes("[buildScript, '--root', candidateRoot, '--typecheck', '--build']") &&
    (files.get('scripts/build-infinite-canvas.mjs') || '').includes("'run', 'typecheck'") &&
    (files.get('scripts/build-infinite-canvas.mjs') || '').includes("'run', 'build'") &&
    canvasScript.includes('version.txt') &&
    !canvasSync.includes('reset --hard') &&
    !canvasSync.includes('git -C integrations/infinite-canvas clean'),
    'Infinite Canvas updates must pass isolated validation through the standalone script before staging the submodule.')
  check('canvas_sync.full_ci_gate', canvasSyncPath,
    canvasSync.includes('uses: ./.github/workflows/backend-ci.yml') &&
    canvasSync.includes('ref: ${{ needs.update.outputs.update_sha }}') &&
    canvasSync.includes('needs: [update, full-ci]') &&
    hasOrderedMarkers(canvasSync, ['uses: ./.github/workflows/backend-ci.yml', 'gh pr merge']) &&
    canvasSync.includes("needs.full-ci.result == 'success'") &&
    canvasSync.includes("needs.merge.result == 'success'"),
    'Canvas updates must run the complete CI workflow at the pushed update SHA before merge and release dispatch.')
  check('canvas_sync.merge_identity', canvasSyncPath, canvasSync.includes('UPDATE_SHA: ${{ needs.update.outputs.update_sha }}') && canvasSync.includes('--json headRefOid') && canvasSync.includes('[[ "$PR_HEAD_SHA" == "$UPDATE_SHA" ]]') && canvasSync.includes('--match-head-commit "$UPDATE_SHA"'), 'Canvas merge must bind the pull request head to the exact SHA that passed full CI.')
  check('canvas_sync.repository_selection', canvasSyncPath,
    hasPattern(canvasSync, /gh pr list --repo "\$GITHUB_REPOSITORY"/) &&
    hasPattern(canvasSync, /gh pr create[^\n]*\n\s+--repo "\$GITHUB_REPOSITORY"/) &&
    hasPattern(canvasSync, /gh pr merge[^\n]*--repo "\$GITHUB_REPOSITORY"/) &&
    hasPattern(canvasSync, /gh pr view[^\n]*--repo "\$GITHUB_REPOSITORY"/) &&
    hasPattern(canvasSync, /gh workflow run upstream-theme-sync\.yml[^\n]*\n\s+--repo "\$GITHUB_REPOSITORY"/),
    'Canvas automation must explicitly target the current repository for PR and workflow commands.')
  check('canvas_sync.release_dispatch', canvasSyncPath, canvasSync.includes('actions: write') && canvasSync.includes('gh workflow run upstream-theme-sync.yml') && canvasSync.includes('repository_release=false') && canvasSync.includes('scheduled_round=true') && canvasSync.includes('needs.update.outputs.changed') && canvasSync.includes('always()'), 'The coordinator must dispatch one combined Canvas and Sub2API release round after every successful check.')


  const retryPath = 'scripts/ci/retry.sh'
  const retry = files.get(retryPath) || ''
  const alertPath = '.github/workflows/automation-alert.yml'
  const alert = files.get(alertPath) || ''
  const watchdogPath = '.github/workflows/sync-watchdog.yml'
  const watchdog = files.get(watchdogPath) || ''
  check('sync.network_retry', retryPath,
    retry.includes('retry_with_backoff()') &&
    retry.includes('MAX_ATTEMPTS') &&
    sync.includes('source scripts/ci/retry.sh') &&
    canvasSync.includes('source scripts/ci/retry.sh') &&
    hasPattern(sync, /retry_with_backoff[^\n]+git[^\n]+fetch/) &&
    hasPattern(canvasSync, /retry_with_backoff[^\n]+gh workflow run/) &&
    canvasScript.includes('fetchLatestRelease') &&
    canvasScript.includes('retryNetwork'),
  'Synchronization network fetches and dispatches must use the bounded retry helper.')
  check('sync.failure_alert', alertPath,
    sync.includes('uses: ./.github/workflows/automation-alert.yml') &&
    canvasSync.includes('uses: ./.github/workflows/automation-alert.yml') &&
    alert.includes('workflow_call:') &&
    alert.includes('gh issue') &&
    alert.includes('TELEGRAM_BOT_TOKEN'),
  'Primary synchronization workflow failures must call the reusable issue and Telegram alert workflow.')
  check('sync.workflow_summary', syncPath,
    sync.includes('$GITHUB_STEP_SUMMARY') &&
    canvasSync.includes('$GITHUB_STEP_SUMMARY') &&
    watchdog.includes('$GITHUB_STEP_SUMMARY'),
  'Synchronization workflows and the watchdog must emit operator-readable step summaries.')
  check('sync.owned_workflows', workflowRestorePath,
    workflowRestore.includes('automation-alert.yml|sync-watchdog.yml') &&
    sync.includes('cmp "$GITHUB_WORKSPACE/.github/workflows/automation-alert.yml" .github/workflows/automation-alert.yml') &&
    sync.includes('cmp "$GITHUB_WORKSPACE/.github/workflows/sync-watchdog.yml" .github/workflows/sync-watchdog.yml'),
  'The generated release snapshot must own and verify the alert and watchdog workflows.')
  check('sync.watchdog', watchdogPath,
    hasPattern(watchdog, /cron:\s*'41 \* \* \* \*'/) &&
    watchdog.includes('node scripts/check-sync-health.mjs') &&
    watchdog.includes('stale-after-minutes 75') &&
    watchdog.includes('stuck-after-minutes 90') &&
    watchdog.includes('--release-ref themed-release') &&
    watchdog.includes('gh workflow run infinite-canvas-upstream-sync.yml') &&
    !watchdog.includes('gh workflow run upstream-theme-sync.yml') &&
    watchdog.includes('uses: ./.github/workflows/automation-alert.yml'),
  'The watchdog must inspect both workflows, use fixed thresholds, and recover only through the coordinator.')

  const binaryPath = '.github/workflows/theme-binary-release.yml'
  const binary = files.get(binaryPath) || ''
  check('security.generated_source', syncPath,
    hasOrderedMarkers(sync, ['bash scripts/ci/check-security.sh frontend', 'name: Reconcile upstream backend security dependencies', 'go mod edit -require=github.com/andybalholm/brotli@v1.2.7', 'go mod edit -require=github.com/klauspost/compress@v1.20.2', 'go mod edit -require=golang.org/x/crypto@v0.58.1-0.20261009181718-2f1f834330b2', 'go mod edit -require=golang.org/x/image@v0.45.0', 'bash scripts/ci/check-security.sh backend', 'name: Push immutable themed image']) &&
    sync.includes('cp tools/check_pnpm_audit_exceptions.py') &&
    sync.includes('cp .github/audit-exceptions.yml') &&
    sync.includes('cmp "$GITHUB_WORKSPACE/.github/workflows/security-scan.yml"') &&
    workflowRestore.includes('security-scan.yml|release.yml'),
    'Generated source must retain the current audit policy and pass both scans before publishing images.')
  check('security.binary_source', binaryPath,
    hasOrderedMarkers(binary, ['bash scripts/ci/check-security.sh frontend', 'bash scripts/ci/check-security.sh backend', 'git tag -f "$RELEASE_TAG"', 'gh release create']),
    'Binary publication must scan the checked out source before updating tags or releases.')
  const canvasSmokeStep = binary.match(/      - name: Verify Canvas CSP and image generation\r?\n[\s\S]*?(?=\r?\n      - |$)/)?.[0] || ''
  check('binary.canvas_csp_smoke', binaryPath,
    hasOrderedMarkers(binary, [
      'name: Build Infinite Canvas',
      'go-version-file: backend/go.mod',
      'name: Install Canvas smoke browser',
      'playwright@1.66.0',
      'install --with-deps chromium',
      'name: Verify Canvas CSP and image generation',
      'node scripts/verify-canvas-csp-smoke.mjs --root . --report "$RUNNER_TEMP/canvas-csp-smoke.json"',
      'name: Align verified release tag',
      'gh release create',
    ]) &&
    canvasSmokeStep.includes("if: env.SHOULD_PUBLISH == 'true'") &&
    canvasSmokeStep.includes('PLAYWRIGHT_MODULE_PATH:') &&
    canvasSmokeStep.includes('set -euo pipefail') &&
    !canvasSmokeStep.includes('continue-on-error:') &&
    !canvasSmokeStep.includes('||'),
    'Binary publication must pass the browser Canvas CSP and image generation smoke before changing release tags or assets.')
  const security = files.get('.github/workflows/security-scan.yml') || ''
  const legacyRelease = files.get('.github/workflows/release.yml') || ''
  check('security.tag_release', '.github/workflows/release.yml',
    legacyRelease.includes('needs: [update-version, build-frontend, security]') &&
    legacyRelease.includes('uses: ./.github/workflows/security-scan.yml') &&
    legacyRelease.includes('ref: ${{ github.event.inputs.tag || github.sha }}') &&
    security.includes('workflow_call:') && security.includes('ref: ${{ inputs.ref || github.sha }}'),
    'Tag releases must await security scans of the same selected source.')
  check('binary.reusable_entry', binaryPath,
    hasPattern(binary, /\n  workflow_call:\n[\s\S]*release_ref:/) &&
    binary.includes('force_republish:') &&
    hasPattern(binary, /\n  workflow_dispatch:\n[\s\S]*release_ref:/) &&
    !binary.includes('workflow_run:'),
  'Binary release must expose reusable and manual inputs without recursive workflow_run triggers.')
  check('binary.source_guard', binaryPath,
    binary.includes('name: Verify themed release matches main repository and canvas') &&
    binary.includes('if [[ "$RELEASE_REPOSITORY_SHA" != "$MAIN_REPOSITORY_SHA" ]]; then') &&
    binary.includes('if [[ "$RELEASE_CANVAS_SHA" != "$MAIN_CANVAS_SHA" ]]; then'),
    'Binary release must reject a themed snapshot that does not match main repository and Canvas revisions.')
  check('binary.upstream_source_identity', binaryPath,
    binary.includes('expected_upstream_release_tag:') &&
    binary.includes('expected_upstream_sha:') &&
    binary.includes('EXPECTED_UPSTREAM_RELEASE_TAG') &&
    binary.includes('EXPECTED_UPSTREAM_SHA') &&
    binary.includes('RELEASE_UPSTREAM_TAG') &&
    binary.includes('RELEASE_UPSTREAM_SHA') &&
    binary.includes('refs/tags/${RELEASE_UPSTREAM_TAG}:refs/apophis/verified-upstream-release') &&
    binary.includes('VERIFIED_UPSTREAM_SHA') &&
    binary.includes('Themed release source SHA does not match upstream Release'),
    'Binary publication must verify the generated source metadata against the exact upstream Release selected for the run.')
  check('binary.canvas_freshness', binaryPath,
    binary.includes('node scripts/resolve-github-release.mjs') &&
    binary.includes('--repository basketikun/infinite-canvas') &&
    hasPinnedCanvasFreshnessCheck(binary, 'RELEASE_CANVAS_SHA'),
    'Binary publication must verify the pinned published release and only allow a same-version descendant snapshot without applying source changes.')
  check('binary.checkout', binaryPath, binary.includes("ref: ${{ inputs.release_ref || 'themed-release' }}"), 'Binary release must build the requested immutable generated release ref.')
  check('binary.version', binaryPath, binary.includes('cat backend/cmd/server/VERSION'), 'Binary release must reuse the generated version.')
  check('binary.publish', binaryPath, binary.includes('gh release create') && binary.includes('--target themed-release') && binary.includes('--latest'), 'Binary release must publish the themed branch as the latest GitHub Release.')
  check('binary.notes', binaryPath, binary.includes('.apophis-release-title') && binary.includes('.apophis-release-notes.md') && binary.includes('--notes-file'), 'Binary release must include the generated repository or upstream notes file.')
  check('binary.artifacts', binaryPath, binary.includes('name: Verify GoReleaser artifacts') && binary.includes('linux_amd64.tar.gz') && binary.includes('linux_arm64.tar.gz') && binary.includes('windows_amd64.zip') && binary.includes('darwin_amd64.tar.gz') && binary.includes('darwin_arm64.tar.gz') && binary.includes('dist/checksums.txt'), 'Binary release must verify Linux, Windows, macOS, and checksum artifacts before publishing.')
  check('binary.release_recovery', binaryPath, binary.includes('RELEASE_EXISTS') && binary.includes('gh release upload "$RELEASE_TAG"') && binary.includes('--clobber') && binary.includes('gh release edit "$RELEASE_TAG"') && binary.includes('name: Verify published GitHub release') && binary.includes('Missing published release asset'), 'Binary publication must repair incomplete releases and verify the final GitHub Release state.')
  check('binary.release_source_recovery', binaryPath,
    binary.includes('EXISTING_RELEASE_SOURCE_MATCH') &&
    binary.includes('EXISTING_UPSTREAM_SHA') &&
    binary.includes('EXISTING_UPSTREAM_TAG') &&
    binary.includes('\"$EXISTING_RELEASE_SOURCE_MATCH\" == \"true\"'),
    'Binary publication must rebuild a complete existing tag when its upstream source metadata is stale.')
  check('binary.force_republish', binaryPath,
    binary.includes('FORCE_REPUBLISH') &&
    binary.includes('inputs.force_republish || false') &&
    binary.includes('"$FORCE_REPUBLISH" != "true"'),
    'Binary publication must support explicit republishing of an existing release version.')
  check('binary.tag_alignment', binaryPath,
    binary.includes('git tag -f "$RELEASE_TAG"') &&
    binary.includes('git push --force origin "refs/tags/${RELEASE_TAG}:refs/tags/${RELEASE_TAG}"'),
    'Binary publication must align an existing release tag with the generated themed commit before uploading assets.')


  const ownedWorkflowPaths = [
    syncPath,
    canvasSyncPath,
    binaryPath,
    ciPath,
    alertPath,
    watchdogPath,
  ]
  check('sync.action_pins', '.github/workflows', remoteActionsPinned(ownedWorkflowPaths.map((path) => files.get(path) || '')), 'Remote actions in the synchronization release gate must be pinned to immutable commit SHAs.')

  const overlayBinaryPath = 'theme/apophis/files/.github/workflows/theme-binary-release.yml'
  check('binary.overlay_copy', overlayBinaryPath, files.get(overlayBinaryPath) === binary, 'The permanent theme copy of the binary workflow must match the active workflow.')

  const releaseVersionPath = 'scripts/lib/release-version.mjs'
  const releaseVersion = files.get(releaseVersionPath) || ''
  check('release_version.bootstrap', releaseVersionPath, releaseVersion.includes('FIRST_RELEASE_PATCH = 200'), 'Release version generation must bootstrap at v0.1.200.')
  check('release_version.cutover', releaseVersionPath,
    releaseVersion.includes('RELEASE_CUTOVER_PATCH = 270') &&
    releaseVersion.includes('NEXT_RELEASE_MINOR = 2'),
    'Release version generation must cut over from v0.1.270 to v0.2.0.')

  const servicePath = 'backend/internal/service/update_service.go'
  const service = files.get(servicePath) || ''
  check('backend.repository', servicePath, hasPattern(service, /githubRepo\s+=\s+"kibght\/sub2aouter"/), 'Backend update checks must use themed Releases.')

  const dockerfilePath = 'Dockerfile'
  const dockerfile = files.get(dockerfilePath) || ''
  check('docker.build_type', dockerfilePath, dockerfile.includes('-X main.BuildType=release'), 'Docker builds must use the official release build type.')

  const badgePath = 'frontend/src/components/common/VersionBadge.vue'
  const badge = files.get(badgePath) || ''
  check('frontend.repository', badgePath, badge.includes("const GITHUB_REPO = 'kibght/sub2aouter'"), 'Frontend release links must use the themed repository.')
  check('frontend.image', badgePath, badge.includes("const DOCKER_IMAGE = 'ghcr.io/kibght/sub2aouter'"), 'Frontend Docker commands must use the themed image.')
  check('frontend.refresh', badgePath, badge.includes("const isReleaseBuild = computed(() => buildType.value === 'release')") && !badge.includes('VERSION_REFRESH_INTERVAL_MS') && !hasPattern(badge, /setInterval\([\s\S]*fetchVersion\(true\)/), 'Frontend update behavior must stay aligned with the official source.')
  check('frontend.docker_update', badgePath, badge.includes("const isReleaseBuild = computed(() => buildType.value === 'release')") && badge.includes('@click="handleUpdate"') && badge.includes('@click="toggleRollbackPanel"') && !badge.includes("buildType.value === 'release' || buildType.value === 'docker'") && !badge.includes('const isDockerBuild = computed') && !badge.includes('dockerUpdateCommand'), 'Docker builds must keep the official manual-update flow instead of in-place replacement.')

  const contributorPattern = /KKBK-233|<h[1-6][^>]*>\s*Contributors\s*<\/h[1-6]>|^\s*#{1,6}\s+Contributors\s*$/im
  for (const path of [
    'frontend/src/views/HomeView.vue',
    'README.md',
    'theme/apophis/files/frontend/src/views/HomeView.vue',
    'theme/apophis/files/README.md',
  ]) {
    check('template.contributors', path, !contributorPattern.test(files.get(path) || ''), 'The shipped template must not add an explicit contributor card or account.')
  }

  const manifestPath = 'theme/apophis/manifest.json'
  const manifestText = files.get(manifestPath) || ''
  try {
    const manifest = JSON.parse(manifestText)
    check('manifest.backend_repository', manifestPath, manifestHasPatch(manifest, servicePath, 'githubRepo     = "kibght/sub2aouter"'), 'Theme manifest must preserve the custom update repository.')
    check('manifest.frontend_repository', manifestPath, manifestHasPatch(manifest, badgePath, "const GITHUB_REPO = 'kibght/sub2aouter'"), 'Theme manifest must preserve frontend release discovery.')
    check('manifest.frontend_refresh', manifestPath, !manifestHasPatch(manifest, badgePath, 'const VERSION_REFRESH_INTERVAL_MS = 30 * 60 * 1000'), 'Theme manifest must not alter the official frontend refresh behavior.')
    check('manifest.frontend_direct_update', manifestPath, !manifestHasPatch(manifest, badgePath, "buildType.value === 'release' || buildType.value === 'docker'") && !manifestHasPatch(manifest, badgePath, 'dockerUpdateCommand'), 'Theme manifest must not replace the official Docker update flow.')
    const dockerBuildTypeMigration = (manifest.patches || []).find(
      (entry) => entry.target === dockerfilePath && entry.source === 'patches/dockerfile-build-type-migration.txt',
    )
    check('manifest.docker_build_type', manifestPath,
      !manifestHasPatch(manifest, dockerfilePath, '-X main.BuildType=release') &&
      !manifestHasPatch(manifest, dockerfilePath, '-X main.BuildType=docker') ||
      Boolean(dockerBuildTypeMigration &&
        dockerBuildTypeMigration.marker === '-X main.BuildType=docker' &&
        dockerBuildTypeMigration.sentinel === '-X main.BuildType=release'),
      'Theme manifest must keep the official Docker build type and may only migrate stale generated snapshots.')
    check('manifest.binary_workflow', manifestPath, manifestHasFile(manifest, binaryPath), 'Theme manifest must carry the binary release workflow into generated releases.')
  } catch (error) {
    violations.push(violation('manifest.invalid', manifestPath, `Theme manifest is invalid JSON: ${error.message}`))
  }

  return violations
}
