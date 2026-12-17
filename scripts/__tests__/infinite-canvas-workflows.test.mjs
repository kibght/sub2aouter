import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

function workflowJob(workflow, name) {
  const normalized = workflow.replaceAll('\r\n', '\n')
  const marker = `  ${name}:\n`
  const start = normalized.indexOf(marker)
  assert.ok(start >= 0, `Missing workflow job: ${name}`)
  return normalized.slice(start).split(/\n(?=  [\w-]+:\n)/)[0]
}

function jobRuns(job, { inputs = {}, needs = {}, cancelled = false } = {}) {
  const match = /^    if: \$\{\{ (.+) \}\}$/m.exec(job)
  assert.ok(match, 'An explicit workflow condition is required')
  const expression = match[1].replace(/\bneeds\.([\w-]+)/g, 'needs["$1"]')
  return new Function('inputs', 'needs', 'cancelled', 'always', `return (${expression})`)(
    inputs, needs, () => cancelled, () => true,
  )
}

test('manual Sub2 synchronization awaits Canvas and blocks failed or cancelled updates', async () => {
  const workflow = await readFile('.github/workflows/upstream-theme-sync.yml', 'utf8')
  const canvas = workflowJob(workflow, 'sync-canvas')
  const repository = workflowJob(workflow, 'sync-repository-code')
  const publish = workflowJob(workflow, 'sync-build-publish')

  assert.equal(jobRuns(canvas), true)
  assert.match(canvas, /uses: \.\/\.github\/workflows\/infinite-canvas-upstream-sync\.yml/)
  assert.match(canvas, /skip_release_dispatch: true/)
  assert.match(repository, /^    needs: sync-canvas$/m)
  assert.match(publish, /^    needs: sync-repository-code$/m)
  assert.equal(jobRuns(repository, { needs: { 'sync-canvas': { result: 'success' } } }), true)
  for (const result of ['failure', 'cancelled', 'skipped']) {
    assert.equal(jobRuns(repository, { needs: { 'sync-canvas': { result } } }), false, result)
  }
  for (const result of ['failure', 'cancelled', 'skipped']) {
    assert.equal(jobRuns(publish, { needs: { 'sync-repository-code': { result } } }), false, result)
  }
  assert.equal(jobRuns(repository, { cancelled: true, needs: { 'sync-canvas': { result: 'success' } } }), false)
})

test('coordinated rounds skip duplicate Canvas sync while repository releases retain their source', async () => {
  const workflow = await readFile('.github/workflows/upstream-theme-sync.yml', 'utf8')
  const canvas = workflowJob(workflow, 'sync-canvas')
  const repository = workflowJob(workflow, 'sync-repository-code')
  const publish = workflowJob(workflow, 'sync-build-publish')
  const scheduled = { scheduled_round: true }
  const repositoryRelease = { repository_release: true }

  assert.equal(jobRuns(canvas, { inputs: scheduled }), false)
  assert.equal(jobRuns(repository, { inputs: scheduled, needs: { 'sync-canvas': { result: 'skipped' } } }), true)
  for (const result of ['failure', 'cancelled']) {
    assert.equal(jobRuns(repository, { inputs: scheduled, needs: { 'sync-canvas': { result } } }), false)
  }
  assert.equal(jobRuns(publish, { inputs: scheduled, needs: { 'sync-repository-code': { result: 'success' } } }), true)
  assert.equal(jobRuns(canvas, { inputs: repositoryRelease }), false)
  assert.equal(jobRuns(repository, { inputs: repositoryRelease, needs: { 'sync-canvas': { result: 'skipped' } } }), false)
  assert.equal(jobRuns(publish, { inputs: repositoryRelease, needs: { 'sync-repository-code': { result: 'skipped' } } }), true)
  assert.equal(jobRuns(publish, { inputs: repositoryRelease, cancelled: true, needs: { 'sync-repository-code': { result: 'skipped' } } }), false)
})

test('reusable Canvas sync returns to Sub2 without dispatching a recursive release round', async () => {
  const workflow = await readFile('.github/workflows/infinite-canvas-upstream-sync.yml', 'utf8')
  const dispatch = workflowJob(workflow, 'dispatch-release')
  assert.match(workflow, /workflow_call:\n    inputs:\n      skip_release_dispatch:[\s\S]*type: boolean/)
  for (const changed of ['true', 'false']) {
    const needs = {
      update: { result: 'success', outputs: { changed } },
      'full-ci': { result: changed === 'true' ? 'success' : 'skipped' },
      merge: { result: changed === 'true' ? 'success' : 'skipped' },
    }
    assert.equal(jobRuns(dispatch, { needs }), true, `Standalone Canvas check: ${changed}`)
    assert.equal(jobRuns(dispatch, { inputs: { skip_release_dispatch: true }, needs }), false)
  }
  const needs = {
    update: { result: 'success', outputs: { changed: 'true' } },
    'full-ci': { result: 'success' },
    merge: { result: 'success' },
  }
  for (const job of ['update', 'full-ci', 'merge']) {
    for (const result of ['failure', 'cancelled', 'skipped']) {
      assert.equal(jobRuns(dispatch, { needs: { ...needs, [job]: { ...needs[job], result } } }), false, `${job}: ${result}`)
    }
  }
})

test('Sub2 upstream releases carry and verify the Infinite Canvas integration', async () => {
  const workflow = await readFile('.github/workflows/upstream-theme-sync.yml', 'utf8')
  assert.match(workflow, /git rev-parse HEAD:integrations\/infinite-canvas/)
  assert.match(workflow, /apply-sub2-infinite-canvas-integration\.mjs --root "\$GENERATED_DIR"/)
  assert.match(workflow, /apply-sub2-infinite-canvas-integration\.mjs --root \. --check/)
  assert.match(workflow, /submodule update --init --depth=1/)
  assert.match(workflow, /cp \.github\/workflows\/infinite-canvas-upstream-sync\.yml/)
  assert.match(workflow, /cp \.github\/workflows\/backend-ci\.yml/)
  assert.match(workflow, /cp -a scripts\/\. "\$GENERATED_DIR\/scripts\/"/)
  assert.match(workflow, /cmp "\$GITHUB_WORKSPACE\/scripts\/sync-infinite-canvas\.mjs" scripts\/sync-infinite-canvas\.mjs/)
  assert.match(workflow, /apply-infinite-canvas-patches\.mjs --root \"\$GENERATED_DIR\/integrations\/infinite-canvas\"/)
})

test('Infinite Canvas upstream updates are gated by adapter checks and pull requests', async () => {
  const workflow = await readFile('.github/workflows/infinite-canvas-upstream-sync.yml', 'utf8')
  assert.match(workflow, /schedule:/)
  assert.match(workflow, /node scripts\/sync-infinite-canvas\.mjs --root \. --check/)
  assert.match(workflow, /node scripts\/sync-infinite-canvas\.mjs --root \. --apply/)
  assert.match(workflow, /--release-tag "\$RELEASE_TAG" --expected-sha "\$EXPECTED_SHA"/)
  assert.doesNotMatch(workflow, /reset --hard|git -C integrations\/infinite-canvas clean/)
  assert.doesNotMatch(workflow, /cd \.\.\/\.\./)
  assert.match(workflow, /gh pr create/)
  assert.match(workflow, /actions:\s*write/)
  assert.match(workflow, /PR_HEAD_SHA=.*headRefOid/)
  assert.match(workflow, /\[\[ "\$PR_HEAD_SHA" == "\$UPDATE_SHA" \]\]/)
  assert.match(workflow, /gh pr merge "\$PR_NUMBER"[^\n]*--match-head-commit "\$UPDATE_SHA"/)
  assert.match(workflow, /gh workflow run upstream-theme-sync\.yml/)
  assert.match(workflow, /repository_release=false/)
  assert.match(workflow, /scheduled_round=true/)
  assert.match(workflow, /needs\.update\.outputs\.changed/)
  const patchScript = await readFile('scripts/apply-infinite-canvas-patches.mjs', 'utf8')
  const integrationScript = await readFile('scripts/apply-sub2-infinite-canvas-integration.mjs', 'utf8')
  assert.match(integrationScript, /reconcileInfiniteCanvasLocaleBlock/)
  assert.match(patchScript, /web\/src\/pages\/home\/index\.tsx/)
  assert.match(patchScript, /navigate\(\"\/image\"\)/)
})


test('both upstream workflows inspect published release metadata before syncing', async () => {
  const sub2Workflow = await readFile('.github/workflows/upstream-theme-sync.yml', 'utf8')
  const canvasWorkflow = await readFile('.github/workflows/infinite-canvas-upstream-sync.yml', 'utf8')

  assert.match(sub2Workflow, /node scripts\/resolve-github-release\.mjs[\s\S]*--repository Wei-Shaw\/sub2api/)
  assert.match(sub2Workflow, /UPSTREAM_RELEASE_TAG/)
  assert.match(canvasWorkflow, /CANVAS_REPOSITORY: basketikun\/infinite-canvas/)
  assert.match(canvasWorkflow, /node scripts\/sync-infinite-canvas\.mjs --root \. --check/)
  assert.match(canvasWorkflow, /RELEASE_TAG: \$\{\{ steps\.upstream\.outputs\.release_tag \}\}/)
})

test('repository and canvas drift are recovered before release publication', async () => {
  const syncWorkflow = await readFile('.github/workflows/upstream-theme-sync.yml', 'utf8')
  const binaryWorkflow = await readFile('.github/workflows/theme-binary-release.yml', 'utf8')

  assert.match(syncWorkflow, /repository_release:/)
  assert.match(syncWorkflow, /CURRENT_REPOSITORY_SHA/)
  assert.match(syncWorkflow, /PREVIOUS_CANVAS_SHA/)
  assert.match(syncWorkflow, /PREVIOUS_REPOSITORY_SHA.*PREVIOUS_CANVAS_SHA/)
  assert.match(syncWorkflow, /PREVIOUS_CANVAS_SHA.*CURRENT_CANVAS_SHA/)
  assert.match(syncWorkflow, /Repository source drift is intentionally not published/)
  assert.match(syncWorkflow, /\.apophis-canvas-sha/)
  assert.match(syncWorkflow, /name: Verify Infinite Canvas dependency is current/)
  assert.match(syncWorkflow, /LATEST_CANVAS_SHA/)
  assert.match(binaryWorkflow, /name: Verify themed release matches main repository and canvas/)
  assert.match(binaryWorkflow, /RELEASE_REPOSITORY_SHA/)
  assert.match(binaryWorkflow, /MAIN_CANVAS_SHA/)
  assert.match(binaryWorkflow, /RELEASE_CANVAS_SHA/)
  assert.match(binaryWorkflow, /LATEST_CANVAS_SHA/)
})

test('publication accepts manually advanced Canvas snapshots through the pinned release-only checker', async () => {
  const workflows = await Promise.all([
    readFile('.github/workflows/upstream-theme-sync.yml', 'utf8'),
    readFile('.github/workflows/theme-binary-release.yml', 'utf8'),
  ])
  for (const workflow of workflows) {
    assert.match(workflow, /node scripts\/resolve-github-release\.mjs[\s\S]*--repository basketikun\/infinite-canvas/)
    assert.match(workflow, /node scripts\/sync-infinite-canvas\.mjs --root \. --check/)
    assert.match(workflow, /--release-tag "\$CANVAS_RELEASE_TAG" --expected-sha "\$LATEST_CANVAS_SHA" > "\$CANVAS_CHECK_JSON"/)
    assert.match(workflow, /if ! jq -e '\.changed == false and \.ahead_of_release == true' "\$CANVAS_CHECK_JSON" > \/dev\/null; then/)
  }
  assert.match(workflows[1], /if \[\[ "\$RELEASE_REPOSITORY_SHA" != "\$MAIN_REPOSITORY_SHA" \]\]; then/)
  assert.match(workflows[1], /if \[\[ "\$RELEASE_CANVAS_SHA" != "\$MAIN_CANVAS_SHA" \]\]; then/)
  assert.equal(await readFile('theme/apophis/files/.github/workflows/theme-binary-release.yml', 'utf8'), workflows[1])
})

test('the themed binary release verifies all requested platform artifacts before publishing', async () => {
  const workflow = await readFile('.github/workflows/theme-binary-release.yml', 'utf8')
  const goreleaser = await readFile('.goreleaser.theme.yaml', 'utf8')

  assert.match(goreleaser, /goos: \[linux, windows, darwin\]/)
  assert.match(goreleaser, /goarch: \[amd64, arm64\]/)
  assert.match(workflow, /name: Verify GoReleaser artifacts/)
  assert.match(workflow, /linux.*amd64/)
  assert.match(workflow, /windows.*amd64/)
  assert.match(workflow, /darwin.*arm64/)
  assert.match(workflow, /dist\/checksums\.txt/)
})


test('theme sync awaits one reusable binary publication before promoting latest', async () => {
  const [syncWorkflow, binaryWorkflow] = await Promise.all([
    readFile('.github/workflows/upstream-theme-sync.yml', 'utf8'),
    readFile('.github/workflows/theme-binary-release.yml', 'utf8'),
  ])

  assert.match(syncWorkflow, /outputs:[\s\S]*run_binary:[\s\S]*should_promote_latest:[\s\S]*release_ref:[\s\S]*release_version:/)
  assert.match(syncWorkflow, /binary-release:\n\s+needs: sync-build-publish/)
  assert.match(syncWorkflow, /uses: \.\/\.github\/workflows\/theme-binary-release\.yml/)
  assert.match(syncWorkflow, /release_ref: \$\{\{ needs\.sync-build-publish\.outputs\.release_ref \}\}/)
  assert.doesNotMatch(syncWorkflow, /gh workflow run theme-binary-release\.yml/)
  assert.match(syncWorkflow, /promote-latest:\n\s+needs: \[sync-build-publish, binary-release\]/)
  assert.match(syncWorkflow, /needs\.binary-release\.result == 'success'/)
  assert.match(syncWorkflow, /docker pull "\$\{IMAGE\}:\$\{RELEASE_VERSION\}"/)
  assert.match(syncWorkflow, /docker push "\$\{IMAGE\}:latest"/)

  assert.match(binaryWorkflow, /workflow_call:[\s\S]*release_ref:/)
  assert.match(binaryWorkflow, /workflow_dispatch:[\s\S]*release_ref:/)
  assert.doesNotMatch(binaryWorkflow, /workflow_run:/)
  assert.match(binaryWorkflow, /ref: \$\{\{ inputs\.release_ref \|\| 'themed-release' \}\}/)
  assert.match(binaryWorkflow, /group: themed-binary-release\n/)
})


test('hourly sync checks the latest binary release and repairs it without minting another version', async () => {
  const workflow = await readFile('.github/workflows/upstream-theme-sync.yml', 'utf8')

  assert.match(workflow, /NEEDS_BINARY_RELEASE/)
  assert.match(workflow, /gh release view "\$BINARY_RELEASE_TAG"/)
  assert.match(workflow, /targetCommitish/)
  assert.match(workflow, /\.assets\[\]\.name/)
  assert.match(workflow, /sub2api_\$\{BINARY_RELEASE_VERSION\}_linux_amd64\.tar\.gz/)
  assert.match(workflow, /run_binary=\$RUN_BINARY/)
  assert.match(workflow, /effective_version=\$EFFECTIVE_VERSION/)
})

test('binary release repairs incomplete assets and verifies the published result', async () => {
  const workflow = await readFile('.github/workflows/theme-binary-release.yml', 'utf8')

  assert.match(workflow, /RELEASE_EXISTS/)
  assert.match(workflow, /gh release upload "\$RELEASE_TAG"[\s\S]*--clobber/)
  assert.match(workflow, /gh release edit "\$RELEASE_TAG"/)
  assert.match(workflow, /name: Verify published GitHub release/)
  assert.match(workflow, /Missing published release asset/)
  assert.match(workflow, /grep -Fqx/)
})

test('new upstream releases are not mistaken for binary-only repairs', async () => {
  const workflow = await readFile('.github/workflows/upstream-theme-sync.yml', 'utf8')

  const identityIndex = workflow.indexOf('UPSTREAM_IDENTITY_AND_SHA_MATCH=false')
  const repairIndex = workflow.indexOf('Upstream source is synchronized, but its binary release needs repair.')
  const nextVersionIndex = workflow.indexOf('node scripts/next-release-version.mjs')
  assert.ok(identityIndex >= 0)
  assert.ok(repairIndex > identityIndex)
  assert.ok(nextVersionIndex > repairIndex)
  assert.match(workflow, /\$UPSTREAM_ALREADY_SYNCHRONIZED" == "true"/)
})

test('the Canvas workflow is the single hourly upstream coordinator', async () => {
  const sub2Workflow = await readFile('.github/workflows/upstream-theme-sync.yml', 'utf8')
  const canvasWorkflow = await readFile('.github/workflows/infinite-canvas-upstream-sync.yml', 'utf8')

  assert.match(canvasWorkflow, /cron:\s*'17 \* \* \* \*'/)
  assert.doesNotMatch(sub2Workflow, /schedule:/)
  assert.match(canvasWorkflow, /needs\.update\.outputs\.changed/)
  assert.match(canvasWorkflow, /gh workflow run upstream-theme-sync\.yml[\s\S]*repository_release=false/)
  assert.doesNotMatch(canvasWorkflow, /repository_release=true/)
  assert.match(sub2Workflow, /workflow_dispatch:/)
  assert.doesNotMatch(sub2Workflow, /head_commit\.message/)
})

test('Infinite Canvas merge waits for reusable full CI at the update commit', async () => {
  const [workflow, ciWorkflow] = await Promise.all([
    readFile('.github/workflows/infinite-canvas-upstream-sync.yml', 'utf8'),
    readFile('.github/workflows/backend-ci.yml', 'utf8'),
  ])

  assert.match(ciWorkflow, /workflow_call:/)
  assert.match(ciWorkflow, /ref:\n\s+description: Commit, branch, or tag to verify/)
  assert.equal(
    (ciWorkflow.match(/ref: \$\{\{ inputs\.ref \|\| github\.sha \}\}/g) || []).length,
    5,
  )
  assert.match(workflow, /full-ci:\n[\s\S]*uses: \.\/\.github\/workflows\/backend-ci\.yml/)
  assert.match(workflow, /ref: \$\{\{ needs\.update\.outputs\.update_sha \}\}/)
  assert.match(workflow, /merge:\n[\s\S]*needs: \[update, full-ci\]/)
  assert.match(workflow, /gh pr merge[^\n]*--repo "\$GITHUB_REPOSITORY"/)
  assert.match(workflow, /gh workflow run upstream-theme-sync\.yml[^\n]*\n\s+--repo "\$GITHUB_REPOSITORY"/)

  const reusableGate = workflow.indexOf('uses: ./.github/workflows/backend-ci.yml')
  const merge = workflow.indexOf('gh pr merge')
  assert.ok(reusableGate >= 0 && merge > reusableGate)
})

test('Infinite Canvas documentation describes the reusable CI merge gate', async () => {
  const docs = await Promise.all([
    readFile('docs/infinite-canvas.md', 'utf8'),
    readFile('scripts/infinite-canvas-integration/sub2-files/docs/infinite-canvas.md', 'utf8'),
  ])

  for (const document of docs) {
    assert.match(document, /backend-ci\.yml/)
    assert.doesNotMatch(document, /auto-merge/)
    assert.match(document, /sync-infinite-canvas\.mjs --root \. --check/)
    assert.match(document, /sync-infinite-canvas\.mjs --root \. --apply/)
    assert.doesNotMatch(document, /fall back to `main`/)
  }
})


test('release discovery fails closed and keeps external tags out of run templates', async () => {
  const [sub2Workflow, canvasWorkflow] = await Promise.all([
    readFile('.github/workflows/upstream-theme-sync.yml', 'utf8'),
    readFile('.github/workflows/infinite-canvas-upstream-sync.yml', 'utf8'),
  ])

  assert.match(sub2Workflow, /node scripts\/resolve-github-release\.mjs[\s\S]*--repository Wei-Shaw\/sub2api/)
  assert.match(sub2Workflow, /steps\.upstream_release\.outputs\.found/)
  assert.doesNotMatch(sub2Workflow, /releases\/latest[^\n]*\|\| true/)
  assert.match(sub2Workflow, /refs\/apophis\/upstream-release/)
  assert.doesNotMatch(sub2Workflow, /:refs\/tags\/\$\{UPSTREAM_RELEASE_TAG\}/)
  assert.match(
    sub2Workflow,
    /merge-base --is-ancestor "\$PREVIOUS_UPSTREAM_SHA" "\$UPSTREAM_SHA"/,
  )
  assert.match(
    sub2Workflow,
    /PREVIOUS_UPSTREAM_RELEASE_ID[\s\S]*UPSTREAM_RELEASE_ID[\s\S]*PREVIOUS_UPSTREAM_SHA[\s\S]*UPSTREAM_SHA/,
  )

  assert.match(canvasWorkflow, /node scripts\/sync-infinite-canvas\.mjs --root \. --check/)
  assert.doesNotMatch(canvasWorkflow, /releases\/latest[^\n]*\|\| true/)
  assert.match(canvasWorkflow, /RELEASE_TAG: \$\{\{ steps\.upstream\.outputs\.release_tag \}\}/)
  assert.match(canvasWorkflow, /EXPECTED_SHA: \$\{\{ steps\.upstream\.outputs\.latest_sha \}\}/)
  assert.doesNotMatch(canvasWorkflow, /RELEASE_TAG="\$\{\{/)
  assert.match(canvasWorkflow, /--release-tag "\$RELEASE_TAG" --expected-sha "\$EXPECTED_SHA"/)
})

test('Canvas merge is bound to the exact SHA that passed full CI', async () => {
  const workflow = await readFile('.github/workflows/infinite-canvas-upstream-sync.yml', 'utf8')

  assert.match(workflow, /UPDATE_SHA: \$\{\{ needs\.update\.outputs\.update_sha \}\}/)
  assert.match(workflow, /--json headRefOid --jq '\.headRefOid'/)
  assert.match(workflow, /\[\[ "\$PR_HEAD_SHA" == "\$UPDATE_SHA" \]\]/)
  assert.match(workflow, /--match-head-commit "\$UPDATE_SHA"/)
})

test('synchronization workflows use reusable incident alerts', async () => {
  const canvas = await readFile('.github/workflows/infinite-canvas-upstream-sync.yml', 'utf8')
  const sync = await readFile('.github/workflows/upstream-theme-sync.yml', 'utf8')
  const alert = await readFile('.github/workflows/automation-alert.yml', 'utf8')

  assert.match(canvas, /uses: \.\/\.github\/workflows\/automation-alert\.yml/)
  assert.match(sync, /uses: \.\/\.github\/workflows\/automation-alert\.yml/)
  assert.match(alert, /workflow_call:/)
  assert.match(alert, /gh issue (create|comment)/)
  assert.match(alert, /TELEGRAM_BOT_TOKEN/)
})

test('the watchdog detects stale synchronization and dispatches only the coordinator', async () => {
  const watchdog = await readFile('.github/workflows/sync-watchdog.yml', 'utf8')

  assert.match(watchdog, /cron:\s*'41 \* \* \* \*'/)
  assert.match(watchdog, /node scripts\/check-sync-health\.mjs/)
  assert.match(watchdog, /--release-ref themed-release/)
  assert.match(watchdog, /gh workflow run infinite-canvas-upstream-sync\.yml/)
  assert.doesNotMatch(watchdog, /gh workflow run upstream-theme-sync\.yml/)
  assert.match(watchdog, /actions\/upload-artifact@/)
  assert.match(watchdog, /uses: \.\/\.github\/workflows\/automation-alert\.yml/)
  assert.match(watchdog, /steps\.health\.outputs\.state == 'healthy'/)
})

test('network-facing synchronization steps source the bounded retry helper', async () => {
  const canvas = await readFile('.github/workflows/infinite-canvas-upstream-sync.yml', 'utf8')
  const sync = await readFile('.github/workflows/upstream-theme-sync.yml', 'utf8')
  const retry = await readFile('scripts/ci/retry.sh', 'utf8')

  assert.match(retry, /retry_with_backoff\(\)/)
  assert.match(retry, /MAX_ATTEMPTS/)
  assert.match(canvas, /source scripts\/ci\/retry\.sh/)
  assert.match(sync, /source scripts\/ci\/retry\.sh/)
  assert.match(canvas, /retry_with_backoff .*gh workflow run/)
  assert.match(sync, /retry_with_backoff .*git .*fetch/)
})

test('Canvas checks keep the discovered target visible and validate before staging', async () => {
  const workflow = await readFile('.github/workflows/infinite-canvas-upstream-sync.yml', 'utf8')
  assert.match(workflow, /current_sha: \$\{\{ steps\.upstream\.outputs\.current_sha \}\}/)
  assert.match(workflow, /version: \$\{\{ steps\.upstream\.outputs\.version \}\}/)
  assert.match(workflow, /Published Canvas release:/)
  const apply = workflow.indexOf('node scripts/sync-infinite-canvas.mjs --root . --apply')
  const contract = workflow.indexOf('node --test scripts/__tests__/infinite-canvas-integration.test.mjs')
  const stage = workflow.indexOf('git add integrations/infinite-canvas')
  assert.ok(contract >= 0 && apply > contract && stage > apply)
  assert.doesNotMatch(workflow, /falling back to main/)
})
