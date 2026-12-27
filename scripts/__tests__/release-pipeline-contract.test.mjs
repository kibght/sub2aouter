import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

import {
  RELEASE_PIPELINE_FILES,
  verifyReleasePipelineContract,
} from '../lib/release-pipeline-contract.mjs'

async function loadContractFiles() {
  const entries = await Promise.all(
    RELEASE_PIPELINE_FILES.map(async (path) => [path, await readFile(path, 'utf8')]),
  )
  return new Map(entries)
}

function readerFor(files) {
  return async (path) => {
    if (!files.has(path)) {
      throw new Error(`fixture is missing ${path}`)
    }
    return files.get(path)
  }
}

test('current repository satisfies the automatic release and frontend update contract', async () => {
  const violations = await verifyReleasePipelineContract('.')
  assert.deepEqual(violations, [])
})

test('contract binds concrete Canvas notes to the writer and restricted source-range helper', async () => {
  const writerPath = 'scripts/write-release-notes.mjs'
  const libraryPath = 'scripts/lib/release-notes.mjs'
  const mutations = [
    ['.github/workflows/upstream-theme-sync.yml', 'Compose concrete release notes', 'Compose release metadata'],
    [writerPath, 'const sourceNotes = canvasNotesFromRevisions({', 'const sourceNotes = uncheckedCanvasNotes({'],
    [writerPath, 'currentCanvas: env.CURRENT_CANVAS_SHA,', 'currentCanvas: previousCanvas,'],
    [writerPath, 'canvas = sourceNotes.canvas', "canvas = 'Source updated'"],
    [libraryPath, 'let canvas = changelogChanges(previousChangelog, currentChangelog)', "let canvas = ''"],
    [libraryPath, 'if (!canvas && sameVersion) {', 'if (!canvas) {'],
    [libraryPath, "'--is-ancestor', previousCanvas, currentCanvas", "'--is-ancestor', currentCanvas, previousCanvas"],
    [libraryPath, 'if (changed) canvas = concreteCanvasSubjects(', 'canvas = concreteCanvasSubjects('],
    [libraryPath, 'canvas = concreteCanvasSubjects(', 'canvas = concreteSubjects('],
    [libraryPath, '`${previousCanvas}..${currentCanvas}`', '`${previousCanvas}..HEAD`'],
    [libraryPath, "if (!canvas) throw new Error('Canvas changed without concrete changelog entries or same-version source changes; publication requires release notes.')", ''],
  ]
  for (const [path, marker, replacement] of mutations) {
    const files = await loadContractFiles()
    assert.ok(files.get(path).includes(marker), marker)
    files.set(path, files.get(path).replace(marker, replacement))
    const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
    assert.ok(violations.some((entry) => entry.code === 'sync.repository_notes'), path + ': ' + marker)
  }
})

test('manual upstream synchronization requires the awaited Canvas updater without a recursive dispatch', async () => {
  const workflowPath = '.github/workflows/upstream-theme-sync.yml'
  for (const [marker, replacement] of [
    ['uses: ./.github/workflows/infinite-canvas-upstream-sync.yml', 'uses: ./.github/workflows/backend-ci.yml'],
    ['skip_release_dispatch: true', 'skip_release_dispatch: false'],
    ['inputs.repository_release != true && inputs.scheduled_round != true', 'inputs.repository_release != true'],
    ['inputs.repository_release != true && inputs.scheduled_round != true', 'inputs.scheduled_round != true'],
  ]) {
    const files = await loadContractFiles()
    const source = files.get(workflowPath)
    const changed = source.replace(marker, replacement)
    assert.notEqual(changed, source, `Mutation must change the workflow: ${marker}`)
    files.set(workflowPath, changed)
    const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
    assert.ok(violations.some((entry) => entry.code === 'sync.canvas_entry'), marker)
  }
})

test('Sub2 source sync cannot bypass failed or missing Canvas prerequisites', async () => {
  const workflowPath = '.github/workflows/upstream-theme-sync.yml'
  for (const [marker, replacement] of [
    ['needs: sync-canvas', 'needs: []'],
    ["needs.sync-canvas.result == 'success' ||", "needs.sync-canvas.result == 'failure' ||"],
    ["inputs.scheduled_round == true && needs.sync-canvas.result == 'skipped'", "needs.sync-canvas.result == 'skipped'"],
    ["!cancelled() && inputs.repository_release != true && (needs.sync-canvas.result", "inputs.repository_release != true && (needs.sync-canvas.result"],
  ]) {
    const files = await loadContractFiles()
    const source = files.get(workflowPath)
    const changed = source.replace(marker, replacement)
    assert.notEqual(changed, source, `Mutation must change the workflow: ${marker}`)
    files.set(workflowPath, changed)
    const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
    assert.ok(violations.some((entry) => entry.code === 'sync.canvas_gate'), marker)
  }
})

test('the upstream caller must grant permission for Canvas pull requests', async () => {
  const files = await loadContractFiles()
  const workflowPath = '.github/workflows/upstream-theme-sync.yml'
  const source = files.get(workflowPath)
  const changed = source.replace('  pull-requests: write', '  pull-requests: read')
  assert.notEqual(changed, source)
  files.set(workflowPath, changed)
  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((entry) => entry.code === 'sync.canvas_permissions'))
})

test('the reusable Canvas suppression input must preserve boolean and standalone defaults', async () => {
  const workflowPath = '.github/workflows/infinite-canvas-upstream-sync.yml'
  for (const [marker, replacement] of [
    ['        type: boolean', '        type: string'],
    ['        default: false', '        default: true'],
    ['  workflow_call:', '  disabled_workflow_call:'],
  ]) {
    const files = await loadContractFiles()
    const source = files.get(workflowPath)
    const changed = source.replace(marker, replacement)
    assert.notEqual(changed, source, `Mutation must change the workflow: ${marker}`)
    files.set(workflowPath, changed)
    const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
    assert.ok(violations.some((entry) => entry.code === 'canvas_sync.reusable'), marker)
  }
})

test('nested Canvas execution must suppress the dispatch back to its waiting upstream caller', async () => {
  const files = await loadContractFiles()
  const workflowPath = '.github/workflows/infinite-canvas-upstream-sync.yml'
  const source = files.get(workflowPath)
  const changed = source.replace('inputs.skip_release_dispatch != true', 'true')
  assert.notEqual(changed, source)
  files.set(workflowPath, changed)
  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((entry) => entry.code === 'canvas_sync.no_recursive_dispatch'))
})

test('Canvas prerequisite failures must remain visible in the unified summary and alert', async () => {
  const workflowPath = '.github/workflows/upstream-theme-sync.yml'
  for (const [marker, replacement] of [
    ['CANVAS_SYNC_RESULT: ${{ needs.sync-canvas.result }}', 'CANVAS_SYNC_RESULT: skipped'],
    ["needs.sync-canvas.result == 'failure'", "needs.sync-canvas.result == 'success'"],
    ['canvas=${{ needs.sync-canvas.result }}', 'canvas=unknown'],
  ]) {
    const files = await loadContractFiles()
    const source = files.get(workflowPath)
    const changed = source.replace(marker, replacement)
    assert.notEqual(changed, source, `Mutation must change the workflow: ${marker}`)
    files.set(workflowPath, changed)
    const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
    assert.ok(violations.some((entry) => entry.code === 'sync.canvas_observability'), marker)
  }
})

test('contract requires the permanent notification overlay and feature revision release gates', async () => {
  const workflowPath = '.github/workflows/upstream-theme-sync.yml'
  for (const [marker, replacement, code] of [
    ['+refs/heads/fix/balance-notification-reliability:refs/remotes/origin/fix/balance-notification-reliability', 'missing', 'sync.balance_notification_overlay'],
    ['node scripts/apply-balance-notification-reliability.mjs --root . --ref origin/fix/balance-notification-reliability --check', 'true', 'sync.balance_notification_overlay'],
    ['FEATURE_SOURCE_CHANGED=true', 'FEATURE_SOURCE_CHANGED=false', 'sync.feature_source_identity'],
  ]) {
    const files = await loadContractFiles()
    files.set(workflowPath, files.get(workflowPath).replace(marker, replacement))
    const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
    assert.ok(violations.some((entry) => entry.code === code), code)
  }
})

test('publication gates reject missing scans and tags advanced before scanning', async () => {
  for (const [path, marker, replacement, code] of [
    ['.github/workflows/upstream-theme-sync.yml', 'bash scripts/ci/check-security.sh backend', 'true', 'security.generated_source'],
    ['.github/workflows/theme-binary-release.yml', 'bash scripts/ci/check-security.sh frontend', 'true', 'security.binary_source'],
    ['.github/workflows/release.yml', 'needs: [update-version, build-frontend, security]', 'needs: [update-version, build-frontend]', 'security.tag_release'],
  ]) {
    const files = await loadContractFiles()
    files.set(path, files.get(path).replace(marker, replacement))
    const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
    assert.ok(violations.some((entry) => entry.code === code), code)
  }
  const files = await loadContractFiles()
  const path = '.github/workflows/theme-binary-release.yml'
  const source = files.get(path).replace('git tag -f "$RELEASE_TAG"', '')
  files.set(path, source.replace('bash scripts/ci/check-security.sh frontend', 'git tag -f "$RELEASE_TAG"\n          bash scripts/ci/check-security.sh frontend'))
  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((entry) => entry.code === 'security.binary_source'))
})

test('contract requires Docker builds to use the generated Go module version', async () => {
  const files = await loadContractFiles()
  const path = '.github/workflows/upstream-theme-sync.yml'
  files.set(
    path,
    files.get(path).replace('--build-arg "GOLANG_IMAGE=golang:${GO_VERSION}-alpine" \\', ''),
  )

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'sync.go_builder_version'))
})

test('contract requires preserving non-owned upstream workflow files', async () => {
  const helperPath = 'scripts/ci/restore-workflow-snapshots.sh'
  assert.ok(RELEASE_PIPELINE_FILES.includes(helperPath))
  const files = await loadContractFiles()
  files.set(
    helperPath,
    files.get(helperPath).replace('for workflow in "$WORKFLOW_DIR"/*.yml "$WORKFLOW_DIR"/*.yaml; do\n', ''),
  )

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'sync.workflow_preservation'))
})

test('contract requires fetching, applying, and verifying bot check-in rewards', async () => {
  for (const [marker, replacement] of [
    ['git fetch origin "refs/heads/feat/bot-checkin-rewards:refs/remotes/origin/feat/bot-checkin-rewards"', 'true'],
    ['node scripts/apply-bot-checkin-rewards.mjs --root . --ref origin/feat/bot-checkin-rewards\n', ''],
    ['node scripts/apply-bot-checkin-rewards.mjs --root . --ref origin/feat/bot-checkin-rewards --check', 'true'],
  ]) {
    const files = await loadContractFiles()
    const workflowPath = '.github/workflows/upstream-theme-sync.yml'
    files.set(workflowPath, files.get(workflowPath).replace(marker, replacement))
    const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
    assert.ok(violations.some((entry) => entry.code === 'sync.bot_checkin_rewards_overlay'))
  }
})

test('contract requires fetching, applying, and verifying bot personal-info', async () => {
  for (const [marker, replacement] of [
    ['git fetch --depth=1 origin "refs/heads/QQbot:refs/remotes/origin/QQbot"', 'true'],
    ['node scripts/apply-bot-personal-info.mjs --root . --ref origin/QQbot\n', ''],
    ['node scripts/apply-bot-personal-info.mjs --root . --ref origin/QQbot --check', 'true'],
  ]) {
    const files = await loadContractFiles()
    const workflowPath = '.github/workflows/upstream-theme-sync.yml'
    files.set(workflowPath, files.get(workflowPath).replace(marker, replacement))
    const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
    assert.ok(violations.some((entry) => entry.code === 'sync.bot_personal_info_overlay'))
  }
})

test('QQ bot overlay permits all known generated wiring conflicts after bot binding', async () => {
  const files = await loadContractFiles()
  const qqScript = files.get('scripts/apply-qq-bot-binding.mjs')
  for (const path of [
    'backend/cmd/server/wire_gen.go',
    'backend/internal/handler/wire.go',
    'backend/internal/repository/wire.go',
    'backend/internal/server/router.go',
    'backend/internal/service/balance_notify_service.go',
    'backend/internal/service/wire.go',
  ]) {
    assert.match(qqScript, new RegExp(path.replaceAll('/', '\\/')))
  }
  assert.match(qqScript, /git\(\['checkout', '--ours'/)
  assert.match(qqScript, /applyQQChanges/)
  assert.match(qqScript, /EnqueueBalanceLow/)
  assert.match(qqScript, /ProvideBalanceNotifyService\(nil, nil, nil, nil, nil\)/)
})

test('bot check-in overlay permits known wiring conflicts after QQ integration', async () => {
  const script = (await loadContractFiles()).get('scripts/apply-bot-checkin-rewards.mjs')
  for (const path of [
    'backend/cmd/server/wire_gen.go',
    'backend/internal/handler/bot_handler.go',
    'backend/internal/handler/wire.go',
    'backend/internal/repository/wire.go',
    'backend/internal/server/routes/bot.go',
    'backend/internal/server/routes/bot_test.go',
  ]) {
    assert.match(script, new RegExp(path.replaceAll('/', '\\/')))
  }
})

test('bot check-in overlay check mode tolerates composed wiring while requiring feature markers', async () => {
  const script = (await loadContractFiles()).get('scripts/apply-bot-checkin-rewards.mjs')
  assert.match(script, /if \(!reverseApplies\) verifyOverlayMarkers\(migrationPath, migrationText\)/)
  for (const marker of [
    'type BotCheckInService',
    'botCheckInService :=',
    'BotCheckInRedeemType',
    'bot_checkin_enabled',
  ]) {
    assert.match(script, new RegExp(marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  }
})

test('bot overlays preserve isolated integration fixture cleanup', async () => {
  const files = await loadContractFiles()
  const binding = files.get('scripts/apply-bot-binding.mjs') || ''
  assert.match(binding, /normalizeBotBindingIntegrationTest/)
  assert.match(binding, /must clean up its own fixture users and rewards/)
})

test('contract rejects literal question-mark placeholders in upstream release notes', async () => {
  const files = await loadContractFiles()
  const path = '.github/workflows/upstream-theme-sync.yml'
  files.set(
    path,
    files.get(path).replace(
      "node scripts/write-release-notes.mjs",
      "printf '???????%s\\n\\n' \"$UPSTREAM_RELEASE_URL\"",
    ),
  )

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'sync.release_notes_encoding'))
})

test('contract rejects any long literal question-mark sequence in release workflows', async () => {
  const files = await loadContractFiles()
  const path = '.github/workflows/upstream-theme-sync.yml'
  files.set(path, `${files.get(path)}
printf '?????????'
`)

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'sync.release_notes_encoding'))
})

test('contract rejects a coordinator that moves off the hourly schedule', async () => {
  const files = await loadContractFiles()
  const path = '.github/workflows/infinite-canvas-upstream-sync.yml'
  files.set(path, files.get(path).replace("cron: '17 * * * *'", "cron: '0 * * * *'"))

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'canvas_sync.schedule'))
})

test('contract requires a reusable binary entry and forbids workflow_run recursion', async () => {
  const files = await loadContractFiles()
  const path = '.github/workflows/theme-binary-release.yml'
  files.set(
    path,
    files.get(path)
      .replace('workflow_call:', 'disabled_workflow_call:')
      .replace('workflow_dispatch:', 'workflow_dispatch:\n  workflow_run:'),
  )

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'binary.reusable_entry'))
})

test('contract rejects a frontend that checks the upstream repository instead of themed releases', async () => {
  const files = await loadContractFiles()
  const path = 'frontend/src/components/common/VersionBadge.vue'
  files.set(path, files.get(path).replace('kibght/sub2aouter', 'Wei-Shaw/sub2api'))

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'frontend.repository'))
})

test('contract rejects an explicit contributor card in the shipped frontend template', async () => {
  const files = await loadContractFiles()
  const path = 'frontend/src/views/HomeView.vue'
  files.set(path, `${files.get(path)}\n<section><h2>Contributors</h2><span>KKBK-233</span></section>\n`)

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'template.contributors'))
})
test('contract rejects a return to calendar release versions', async () => {
  const files = await loadContractFiles()
  const path = '.github/workflows/upstream-theme-sync.yml'
  files.set(
    path,
    files.get(path).replace(
      'node scripts/next-release-version.mjs "$LATEST_RELEASE_VERSION"',
      'date -u +%Y.%m.%d',
    ),
  )

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'sync.release_version'))
})

test('contract requires stable upstream release identity deduplication', async () => {
  const files = await loadContractFiles()
  const path = '.github/workflows/upstream-theme-sync.yml'
  const workflow = files.get(path)
  files.set(path, workflow.replaceAll('UPSTREAM_RELEASE_ID', 'REMOVED_UPSTREAM_RELEASE_ID'))

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'sync.upstream_release_identity'))
})

test('contract requires Canvas sync to dispatch the themed release workflow', async () => {
  const files = await loadContractFiles()
  const path = '.github/workflows/infinite-canvas-upstream-sync.yml'
  files.set(path, files.get(path).replace('gh workflow run upstream-theme-sync.yml', 'echo downstream-release-disabled'))

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'canvas_sync.release_dispatch'))
})

test('contract requires the coordinated dispatch to fetch the current Sub2API release', async () => {
  const files = await loadContractFiles()
  const path = '.github/workflows/infinite-canvas-upstream-sync.yml'
  files.set(path, files.get(path).replace('-f scheduled_round=true', '-f scheduled_round=false'))

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'canvas_sync.release_dispatch'))
})

test('contract requires scheduled recovery for repository and Canvas drift', async () => {
  const files = await loadContractFiles()
  const path = '.github/workflows/upstream-theme-sync.yml'
  files.set(path, files.get(path).replaceAll('PREVIOUS_CANVAS_SHA', 'DISABLED_CANVAS_BASELINE'))

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'sync.repository_recovery'))
})

test('contract rejects binary publication without repository and Canvas source guards', async () => {
  const files = await loadContractFiles()
  const path = '.github/workflows/theme-binary-release.yml'
  files.set(path, files.get(path).replaceAll('MAIN_CANVAS_SHA', 'DISABLED_CANVAS_HEAD'))

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'binary.source_guard'))
})

test('contract blocks publication when main is behind the latest Canvas release', async () => {
  const files = await loadContractFiles()
  const path = '.github/workflows/upstream-theme-sync.yml'
  files.set(path, files.get(path).replaceAll('LATEST_CANVAS_SHA', 'DISABLED_LATEST_CANVAS_HEAD'))

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'sync.canvas_freshness'))
})

test('publication contracts require the pinned read-only Canvas snapshot check and its no-update result', async () => {
  const mutations = [
    ['node scripts/sync-infinite-canvas.mjs --root . --check', 'node scripts/sync-infinite-canvas.mjs --root . --apply'],
    ['--release-tag "$CANVAS_RELEASE_TAG" --expected-sha "$LATEST_CANVAS_SHA"', '--release-tag "$CANVAS_RELEASE_TAG"'],
    [".changed == false and .ahead_of_release == true", '.changed == true'],
    [".changed == false and .ahead_of_release == true", '.ahead_of_release == true'],
    [".changed == false and .ahead_of_release == true", '.changed == false'],
  ]
  for (const [path, code] of [
    ['.github/workflows/upstream-theme-sync.yml', 'sync.canvas_freshness'],
    ['.github/workflows/theme-binary-release.yml', 'binary.canvas_freshness'],
  ]) {
    for (const [marker, replacement] of mutations) {
      const files = await loadContractFiles()
      assert.ok(files.get(path).includes(marker), marker)
      files.set(path, files.get(path).replace(marker, replacement))
      const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
      assert.ok(violations.some((violation) => violation.code === code), `${path}: ${replacement}`)
    }
  }
})

test('same-version Canvas snapshots still require exact binary repository and Canvas source equality', async () => {
  const path = '.github/workflows/theme-binary-release.yml'
  for (const marker of [
    'if [[ "$RELEASE_REPOSITORY_SHA" != "$MAIN_REPOSITORY_SHA" ]]; then',
    'if [[ "$RELEASE_CANVAS_SHA" != "$MAIN_CANVAS_SHA" ]]; then',
  ]) {
    const files = await loadContractFiles()
    files.set(path, files.get(path).replace(marker, 'if false; then'))
    const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
    assert.ok(violations.some((violation) => violation.code === 'binary.source_guard'), marker)
  }
})

test('contract requires binary release recovery and post-publication verification', async () => {
  const files = await loadContractFiles()
  const syncPath = '.github/workflows/upstream-theme-sync.yml'
  const binaryPath = '.github/workflows/theme-binary-release.yml'
  files.set(syncPath, files.get(syncPath).replaceAll('NEEDS_BINARY_RELEASE', 'DISABLED_BINARY_RELEASE'))
  files.set(binaryPath, files.get(binaryPath).replace('Verify published GitHub release', 'disabled verification'))

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'sync.binary_recovery'))
  assert.ok(violations.some((violation) => violation.code === 'binary.release_recovery'))
})

test('contract requires awaited binary publication and final latest promotion', async () => {
  const files = await loadContractFiles()
  const path = '.github/workflows/upstream-theme-sync.yml'
  files.set(
    path,
    files.get(path)
      .replace('uses: ./.github/workflows/theme-binary-release.yml', 'uses: ./.github/workflows/disabled-binary-release.yml')
      .replace("needs.binary-release.result == 'success'", 'true'),
  )

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'sync.binary_call'))
  assert.ok(violations.some((violation) => violation.code === 'sync.latest_promotion'))
})

test('contract binds manual repository publication to the checked out main head', async () => {
  const files = await loadContractFiles()
  const path = '.github/workflows/upstream-theme-sync.yml'
  files.set(
    path,
    files.get(path)
      .replace('ref: main', 'ref: stale-branch')
      .replace('RELEASE_SOURCE_SHA="$(git rev-parse HEAD)"', 'RELEASE_SOURCE_SHA="${{ github.sha }}"'),
  )

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'sync.repository_checkout'))
  assert.ok(violations.some((violation) => violation.code === 'sync.repository_source_sha'))
})

test('contract requires generated workflows to pass a final snapshot gate', async () => {
  const files = await loadContractFiles()
  const path = '.github/workflows/upstream-theme-sync.yml'
  files.set(
    path,
    files.get(path)
      .replace('cmp "$GITHUB_WORKSPACE/.github/workflows/theme-binary-release.yml" .github/workflows/theme-binary-release.yml', 'true # disabled binary workflow comparison')
      .replace(`node scripts/verify-release-pipeline.mjs --root .
          git config user.name`, `true # disabled final contract
          git config user.name`),
  )

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'sync.verified_workflow_snapshot'))
})

test('contract requires reusable CI to verify an immutable Canvas update ref', async () => {
  const files = await loadContractFiles()
  const path = '.github/workflows/backend-ci.yml'
  const workflow = await readFile(path, 'utf8')
  files.set(path, workflow.replace('workflow_call:', 'disabled_workflow_call:'))

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'ci.reusable_ref'))
})

test('contract requires complete CI before merging a Canvas update', async () => {
  const files = await loadContractFiles()
  const path = '.github/workflows/infinite-canvas-upstream-sync.yml'
  files.set(
    path,
    files.get(path).replace('uses: ./.github/workflows/backend-ci.yml', 'uses: ./.github/workflows/disabled-ci.yml'),
  )

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'canvas_sync.full_ci_gate'))
})

test('contract requires explicit repository selection for Canvas automation commands', async () => {
  const files = await loadContractFiles()
  const path = '.github/workflows/infinite-canvas-upstream-sync.yml'
  files.set(path, files.get(path).replaceAll('--repo "$GITHUB_REPOSITORY"', '--repo "Wei-Shaw/sub2api"'))

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'canvas_sync.repository_selection'))
})


test('contract requires fail-closed release discovery and a private upstream release ref', async () => {
  const files = await loadContractFiles()
  const path = '.github/workflows/upstream-theme-sync.yml'
  files.set(
    path,
    files.get(path)
      .replaceAll('steps.upstream_release.outputs.found', 'steps.upstream_release.outputs.disabled')
      .replaceAll('refs/apophis/upstream-release', 'refs/tags/${UPSTREAM_RELEASE_TAG}'),
  )

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'sync.release_fail_closed'))
  assert.ok(violations.some((violation) => violation.code === 'sync.upstream_release_ref'))
})

test('contract rejects branch and commit overrides for upstream source selection', async () => {
  const files = await loadContractFiles()
  const path = '.github/workflows/upstream-theme-sync.yml'
  files.set(path, files.get(path).replaceAll('DISCOVERED_UPSTREAM_RELEASE_TAG', 'UPSTREAM_REF'))

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'sync.release_source_tag'))
})

test('contract requires monotonic upstream source and identity plus SHA deduplication', async () => {
  const files = await loadContractFiles()
  const path = '.github/workflows/upstream-theme-sync.yml'
  files.set(
    path,
    files.get(path)
      .replace(
        'merge-base --is-ancestor "$PREVIOUS_UPSTREAM_SHA" "$UPSTREAM_SHA"',
        'merge-base --is-ancestor "$UPSTREAM_SHA" "$PREVIOUS_UPSTREAM_SHA"',
      )
      .replaceAll('UPSTREAM_IDENTITY_AND_SHA_MATCH', 'DISABLED_IDENTITY_AND_SHA_MATCH'),
  )

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'sync.upstream_monotonic'))
  assert.ok(violations.some((violation) => violation.code === 'sync.upstream_release_identity'))
})

test('contract requires a narrow recovery path from unreleased upstream snapshots to published releases', async () => {
  const files = await loadContractFiles()
  const path = '.github/workflows/upstream-theme-sync.yml'
  files.set(
    path,
    files.get(path)
      .replaceAll('UPSTREAM_RECOVERY_FROM_UNRELEASED', 'DISABLED_RELEASE_RECOVERY')
      .replace(
        'merge-base --is-ancestor "$UPSTREAM_SHA" "$PREVIOUS_UPSTREAM_SHA"',
        'merge-base --is-ancestor "$PREVIOUS_UPSTREAM_SHA" "$UPSTREAM_SHA"',
      ),
  )

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'sync.upstream_release_recovery'))
})

test('contract requires fail-closed Canvas discovery and tested-head merge binding', async () => {
  const files = await loadContractFiles()
  const path = '.github/workflows/infinite-canvas-upstream-sync.yml'
  files.set(
    path,
    files.get(path)
      .replaceAll('steps.upstream.outputs.latest_sha', 'steps.upstream.outputs.disabled')
      .replaceAll('--match-head-commit "$UPDATE_SHA"', '--admin'),
  )

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'canvas_sync.release_fail_closed'))
  assert.ok(violations.some((violation) => violation.code === 'canvas_sync.merge_identity'))
})

test('contract requires the standalone Canvas sync script in the generated snapshot', async () => {
  assert.ok(RELEASE_PIPELINE_FILES.includes('scripts/sync-infinite-canvas.mjs'))
  const files = await loadContractFiles()
  const path = '.github/workflows/upstream-theme-sync.yml'
  files.set(path, files.get(path).replace(
    'cmp "$GITHUB_WORKSPACE/scripts/sync-infinite-canvas.mjs" scripts/sync-infinite-canvas.mjs',
    'true',
  ))
  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'sync.verified_workflow_snapshot'))
})

test('contract requires isolated Canvas validation before the submodule is staged', async () => {
  const files = await loadContractFiles()
  const path = '.github/workflows/infinite-canvas-upstream-sync.yml'
  files.set(path, files.get(path).replace('--root . --apply', '--root . --check'))
  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'canvas_sync.adapter_gate'))
})

test('contract requires the tested fail-closed release discovery CLI', async () => {
  const files = await loadContractFiles()
  const path = '.github/workflows/upstream-theme-sync.yml'
  files.set(path, files.get(path).replaceAll('node scripts/resolve-github-release.mjs', 'node scripts/legacy-release-query.mjs'))

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'sync.release_discovery_cli'))
})

test('contract requires bounded retry for synchronization network operations', async () => {
  const files = await loadContractFiles()
  const path = '.github/workflows/infinite-canvas-upstream-sync.yml'
  files.set(path, files.get(path).replaceAll('source scripts/ci/retry.sh', ''))

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'sync.network_retry'))
})

test('contract requires primary workflow failure alerts', async () => {
  const files = await loadContractFiles()
  const path = '.github/workflows/upstream-theme-sync.yml'
  files.set(path, files.get(path).replace('uses: ./.github/workflows/automation-alert.yml', ''))

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'sync.failure_alert'))
})

test('contract requires synchronization step summaries', async () => {
  const files = await loadContractFiles()
  const path = '.github/workflows/upstream-theme-sync.yml'
  files.set(path, files.get(path).replace('$GITHUB_STEP_SUMMARY', '/tmp/missing-summary'))

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'sync.workflow_summary'))
})

test('contract requires immutable remote action pins', async () => {
  const files = await loadContractFiles()
  const path = '.github/workflows/backend-ci.yml'
  files.set(path, files.get(path).replace(/actions\/checkout@[^\s#]+/, 'actions/checkout@v6'))

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'sync.action_pins'))
})

test('contract owns the alert and watchdog workflow snapshots', async () => {
  assert.ok(RELEASE_PIPELINE_FILES.includes('.github/workflows/automation-alert.yml'))
  assert.ok(RELEASE_PIPELINE_FILES.includes('.github/workflows/sync-watchdog.yml'))
  const helperPath = 'scripts/ci/restore-workflow-snapshots.sh'
  assert.ok(RELEASE_PIPELINE_FILES.includes(helperPath))

  const files = await loadContractFiles()
  files.set(helperPath, files.get(helperPath).replace('automation-alert.yml|sync-watchdog.yml', ''))

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'sync.owned_workflows'))
})

test('contract requires a watchdog that only dispatches the coordinator', async () => {
  assert.ok(RELEASE_PIPELINE_FILES.includes('.github/workflows/sync-watchdog.yml'))
  const files = await loadContractFiles()
  const path = '.github/workflows/sync-watchdog.yml'
  files.set(path, files.get(path).replace('gh workflow run infinite-canvas-upstream-sync.yml', 'gh workflow run upstream-theme-sync.yml'))

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'sync.watchdog'))
})

test('contract requires reusable CI to validate the generated Go module version', async () => {
  const files = await loadContractFiles()
  const path = '.github/workflows/backend-ci.yml'
  files.set(path, files.get(path).replaceAll("GO_VERSION=\"$(awk '$1 == \"go\" { print $2; exit }' backend/go.mod)\"", 'GO_VERSION=disabled'))

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'ci.go_version'))
})

test('contract requires latest-release versioning and recovery when release metadata lags the source branch', async () => {
  const files = await loadContractFiles()
  const path = '.github/workflows/upstream-theme-sync.yml'
  files.set(
    path,
    files.get(path)
      .replaceAll('LATEST_RELEASE_VERSION', 'PREVIOUS_RELEASE_VERSION')
      .replaceAll('UPSTREAM_PUBLICATION_PENDING', 'DISABLED_PUBLICATION_PENDING'),
  )

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'sync.release_version'))
  assert.ok(violations.some((violation) => violation.code === 'sync.published_release_recovery'))
})

test('contract requires the binary job to verify expected upstream tag and SHA metadata', async () => {
  const files = await loadContractFiles()
  const path = '.github/workflows/theme-binary-release.yml'
  files.set(
    path,
    files.get(path)
      .replaceAll('EXPECTED_UPSTREAM_RELEASE_TAG', 'DISABLED_EXPECTED_TAG')
      .replaceAll('EXPECTED_UPSTREAM_SHA', 'DISABLED_EXPECTED_SHA')
      .replaceAll('VERIFIED_UPSTREAM_SHA', 'DISABLED_VERIFIED_SHA'),
  )

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'binary.upstream_source_identity'))
})

test('contract rejects missing, bypassed, or late Canvas browser smoke gates', async () => {
  const workflowPath = '.github/workflows/theme-binary-release.yml'
  const smokeCommand = 'node scripts/verify-canvas-csp-smoke.mjs --root . --report "$RUNNER_TEMP/canvas-csp-smoke.json"'
  for (const disableGate of [
    (workflow) => workflow.replace(smokeCommand, 'true'),
    (workflow) => workflow.replace(smokeCommand, `${smokeCommand} || true`),
    (workflow) => workflow.replace('      - name: Verify Canvas CSP and image generation', '      - name: Verify Canvas CSP and image generation\n        continue-on-error: true'),
    (workflow) => {
      const step = workflow.match(/      - name: Verify Canvas CSP and image generation\r?\n[\s\S]*?(?=\r?\n      - |$)/)[0]
      return workflow.replace(step, '').replace('      - name: Verify GoReleaser artifacts', `${step}\n      - name: Verify GoReleaser artifacts`)
    },
  ]) {
    const files = await loadContractFiles()
    files.set(workflowPath, disableGate(files.get(workflowPath)))
    const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
    assert.ok(violations.some((violation) => violation.code === 'binary.canvas_csp_smoke'))
  }
})

test('contract requires the sync job to pass its selected source identity to binary publication', async () => {
  const files = await loadContractFiles()
  const path = '.github/workflows/upstream-theme-sync.yml'
  files.set(
    path,
    files.get(path)
      .replaceAll('expected_upstream_release_tag:', 'disabled_upstream_release_tag:')
      .replaceAll('expected_upstream_sha:', 'disabled_upstream_sha:'),
  )

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'sync.binary_source_identity'))
})

test('contract requires duplicate-release checks to compare source metadata before skipping', async () => {
  const files = await loadContractFiles()
  const path = '.github/workflows/theme-binary-release.yml'
  files.set(
    path,
    files.get(path)
      .replaceAll('EXISTING_RELEASE_SOURCE_MATCH', 'DISABLED_SOURCE_MATCH')
      .replaceAll('EXISTING_UPSTREAM_SHA', 'DISABLED_UPSTREAM_SHA'),
  )

  const violations = await verifyReleasePipelineContract('.', { readText: readerFor(files) })
  assert.ok(violations.some((violation) => violation.code === 'binary.release_source_recovery'))
})
