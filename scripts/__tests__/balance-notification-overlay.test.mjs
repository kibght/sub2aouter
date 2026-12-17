import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { applyBalanceNotificationReliability } from '../apply-balance-notification-reliability.mjs'

const servicePath = 'backend/internal/service/balance_notify_service.go'
const newPath = 'backend/internal/service/balance_notification_reliability.go'
const routePath = 'backend/internal/server/routes/bot.go'
const baseService = 'package service\nconst delivery = "old"\n' + '// upstream context\n'.repeat(15) + 'const upstream = "old"\n'

async function fixture(t, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'balance-notification-overlay-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim()
  const put = async (file, value) => { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), value) }
  git('init', '-q'); git('config', 'user.name', 'Overlay Test'); git('config', 'user.email', 'overlay@example.invalid'); git('config', 'core.autocrlf', 'false')
  const initialService = options.baseService ?? baseService
  await put(servicePath, initialService)
  await put(routePath, 'bot := v1.Group("/bot")\n')
  git('add', '.'); git('commit', '-qm', 'base')
  const base = git('rev-parse', 'HEAD')
  await put(servicePath, options.sourceService ?? initialService.replace('delivery = "old"', 'delivery = "reliable"'))
  await put(newPath, options.invalidUTF8 ? Buffer.from([255]) : 'package service\nconst durableDelivery = true\n')
  if (options.unreviewed) await put(routePath, 'bot := v1.Group("/unsafe")\n')
  git('add', '.'); git('commit', '-qm', 'reliability'); git('branch', 'fix/reliability')
  git('checkout', '--detach', '-q', base)
  let generated = options.generatedService ?? initialService.replace('upstream = "old"', 'upstream = "current"')
  if (options.crlf) generated = generated.replaceAll('\n', '\r\n')
  await put(servicePath, generated)
  await put(routePath, 'bot := v1.Group("/admin/bot")\n')
  const manifest = { base_sha: base, paths: [servicePath, newPath] }
  const verify = (read) => assert.match(read(routePath), /\/admin\/bot/)
  const run = (args = {}) => applyBalanceNotificationReliability({ root, ref: 'fix/reliability', manifest, verify, ...args })
  const snapshot = async () => Promise.all([servicePath, newPath, routePath].map(async (file) => {
    try { return (await readFile(path.join(root, file))).toString('hex') } catch (error) { if (error.code === 'ENOENT') return null; throw error }
  }))
  return { root, put, run, manifest, snapshot }
}

const deductionSignature = 'func (s *BalanceNotifyService) CheckBalanceAfterDeduction(ctx context.Context, user *User, oldBalance, cost float64) {\n'
const keyedSignature = 'func (s *BalanceNotifyService) CheckBalanceAfterDeductionWithKey(ctx context.Context, user *User, oldBalance, cost float64, deductionKey string) {\n'
const transitionSignature = 'func (s *BalanceNotifyService) checkBalanceTransitionWithKey(ctx context.Context, user *User, oldBalance, newBalance float64, deductionKey string) {\n'
const durableGuard = '\t// Production registers durable events in the balance transaction\'s trigger.\n' +
  '\t// Keep the legacy path for integrations that do not attach durable storage.\n' +
  '\tif s.reliabilityRepo != nil {\n\t\treturn\n\t}\n'
const originalDeduction = 'package service\n\n' + deductionSignature +
  '\tif !s.canNotifyBalance(user) {\n\t\treturn\n\t}\n' +
  '\teffectiveThreshold, rechargeURL, ok := s.resolveUserEffectiveThreshold(ctx, user)\n' +
  '\tif !ok {\n\t\treturn\n\t}\n' +
  '\tnewBalance := oldBalance - cost\n' +
  '\tif !crossedDownward(oldBalance, newBalance, effectiveThreshold) {\n\t\treturn\n\t}\n' +
  '\ts.dispatchBalanceLowEmail(ctx, user, newBalance, effectiveThreshold, rechargeURL)\n}\n'
const keyedDeduction = originalDeduction.replace(deductionSignature, deductionSignature +
  '\ts.CheckBalanceAfterDeductionWithKey(ctx, user, oldBalance, cost, "")\n}\n\n' +
  '// CheckBalanceAfterDeductionWithKey is CheckBalanceAfterDeduction with the\n' +
  '// committed deduction identity. The identity scopes the delivery dedup key, so\n' +
  '// a later deduction that crosses the threshold again alerts even on the same\n' +
  '// UTC day, while a replay of the same deduction stays deduplicated.\n' + keyedSignature,
).replace('effectiveThreshold, rechargeURL)\n', 'effectiveThreshold, rechargeURL, deductionKey)\n')
const transitionDeduction = keyedDeduction.replace(keyedSignature, keyedSignature +
  '\ts.checkBalanceTransitionWithKey(ctx, user, oldBalance, oldBalance-cost, deductionKey)\n}\n\n' +
  '// checkBalanceTransitionWithKey alerts when the balance moved from at-or-above\n' +
  '// the threshold to below it. Usage billing passes the committed post-deduction\n' +
  '// balance directly, so no float re-derivation can shift either side.\n' + transitionSignature,
).replace('\tnewBalance := oldBalance - cost\n', '')

for (const crlf of [false, true]) {
  test('retains deduction identity and guards direct WithKey calls before durable notification delivery' + (crlf ? ' with CRLF' : ''), async (t) => {
    const f = await fixture(t, {
      crlf,
      baseService: originalDeduction,
      sourceService: originalDeduction.replace(deductionSignature, deductionSignature + durableGuard),
      generatedService: keyedDeduction,
    })
    assert.equal((await f.run()).changed, true)
    const service = await readFile(path.join(f.root, servicePath), 'utf8')
    assert.equal(service.replaceAll('\r\n', '\n'), keyedDeduction.replace(keyedSignature, keyedSignature + durableGuard))
    if (crlf) assert.equal(service.replaceAll('\r\n', '').includes('\n'), false)
    const before = await f.snapshot()
    assert.equal((await f.run({ check: true })).changed, false)
    assert.equal((await f.run()).changed, false)
    assert.deepEqual(await f.snapshot(), before)
  })
}

test('unknown deduction delegation or durable guard changes refuse the whole notification batch', async (t) => {
  for (const [generatedService, sourceService] of [
    [keyedDeduction.replace('cost, "")', 'cost, "different")'), originalDeduction.replace(deductionSignature, deductionSignature + durableGuard)],
    [keyedDeduction, originalDeduction.replace(deductionSignature, deductionSignature + durableGuard.replace('s.reliabilityRepo != nil', 's.reliabilityRepo == nil'))],
  ]) {
    const f = await fixture(t, { baseService: originalDeduction, generatedService, sourceService })
    const before = await f.snapshot()
    await assert.rejects(f.run(), /Three-way notification merge conflict/)
    assert.deepEqual(await f.snapshot(), before)
  }
})

for (const crlf of [false, true]) {
  test('composes reordered QQ fields with durable delivery and upstream deduction identities' + (crlf ? ' with CRLF' : ''), async (t) => {
    const qq = '\tqqNotificationRepo       BalanceNotifyQQRepository\n'
    const usage = '\tusageNotifications       *usageNotificationWorker\n'
    const durable = '\treliabilityRepo          BalanceNotificationRepository\n\treliability              *balanceNotificationWorker\n'
    const service = (fields, deduction) => 'package service\n\ntype BalanceNotifyService struct {\n' + fields + '}\n\n' + deduction.slice('package service\n\n'.length)
    const generated = service(usage + qq, keyedDeduction)
    const expected = service(usage + qq + durable, keyedDeduction.replace(keyedSignature, keyedSignature + durableGuard))
    const f = await fixture(t, {
      crlf,
      baseService: service(qq + usage, originalDeduction),
      sourceService: service(qq + usage + durable, originalDeduction.replace(deductionSignature, deductionSignature + durableGuard)),
      generatedService: generated,
    })
    assert.equal((await f.run()).changed, true)
    const result = await readFile(path.join(f.root, servicePath), 'utf8')
    assert.equal(result.replaceAll('\r\n', '\n'), expected)
    if (crlf) assert.equal(result.replaceAll('\r\n', '').includes('\n'), false)
    const before = await f.snapshot()
    assert.equal((await f.run({ check: true })).changed, false)
    assert.equal((await f.run()).changed, false)
    assert.deepEqual(await f.snapshot(), before)
  })
}

for (const crlf of [false, true]) {
  test('merges only the notification delta, preserves migrated QQ routes and upstream edits' + (crlf ? ' with CRLF' : ''), async (t) => {
    const f = await fixture(t, { crlf })
    assert.equal((await f.run()).changed, true)
    const service = await readFile(path.join(f.root, servicePath), 'utf8')
    assert.match(service, /delivery = "reliable"/); assert.match(service, /upstream = "current"/)
    if (crlf) assert.equal(service.replaceAll('\r\n', '').includes('\n'), false)
    const before = await f.snapshot()
    assert.equal((await f.run({ check: true })).changed, false)
    assert.equal((await f.run()).changed, false)
    assert.deepEqual(await f.snapshot(), before)
  })
}

test('check and conflicting source updates never partially write the generated tree', async (t) => {
  const f = await fixture(t), before = await f.snapshot()
  await assert.rejects(f.run({ check: true }), /overlay is not current/)
  assert.deepEqual(await f.snapshot(), before)
  await f.put(servicePath, baseService.replace('delivery = "old"', 'delivery = "different"'))
  const conflicting = await f.snapshot()
  await assert.rejects(f.run(), /Three-way notification merge conflict/)
  assert.deepEqual(await f.snapshot(), conflicting)
})

test('unreviewed source changes cannot alter migrated routes', async (t) => {
  const f = await fixture(t, { unreviewed: true }), before = await f.snapshot()
  await assert.rejects(f.run(), /unreviewed/)
  assert.deepEqual(await f.snapshot(), before)
})

test('invalid UTF-8 and integration guard failures leave every source untouched', async (t) => {
  const f = await fixture(t, { invalidUTF8: true }), before = await f.snapshot()
  await assert.rejects(f.run(), /Invalid UTF-8/)
  assert.deepEqual(await f.snapshot(), before)
  const valid = await fixture(t), validBefore = await valid.snapshot()
  await assert.rejects(valid.run({ verify: () => { throw new Error('missing QQ capability') } }), /missing QQ capability/)
  assert.deepEqual(await valid.snapshot(), validBefore)
})

test('manifest paths cannot escape the reviewed notification subsystem', async (t) => {
  const f = await fixture(t), before = await f.snapshot()
  for (const forbidden of ['../outside.go', routePath, 'backend/internal/service/../../outside.go']) {
    await assert.rejects(f.run({ manifest: { ...f.manifest, paths: [...f.manifest.paths, forbidden] } }), /scope|Unsafe/)
  }
  assert.deepEqual(await f.snapshot(), before)
})

for (const crlf of [false, true]) {
  test('guards the committed balance transition shared by gateway and deduction wrappers' + (crlf ? ' with CRLF' : ''), async (t) => {
    const qq = '\tqqNotificationRepo       BalanceNotifyQQRepository\n'
    const usage = '\tusageNotifications       *usageNotificationWorker\n'
    const durable = '\treliabilityRepo          BalanceNotificationRepository\n\treliability              *balanceNotificationWorker\n'
    const service = (fields, deduction) => 'package service\n\ntype BalanceNotifyService struct {\n' + fields + '}\n\n' + deduction.slice('package service\n\n'.length)
    const expected = service(usage + qq + durable, transitionDeduction.replace(transitionSignature, transitionSignature + durableGuard))
    const f = await fixture(t, {
      crlf,
      baseService: service(qq + usage, originalDeduction),
      sourceService: service(qq + usage + durable, originalDeduction.replace(deductionSignature, deductionSignature + durableGuard)),
      generatedService: service(usage + qq, transitionDeduction),
    })
    assert.equal((await f.run()).changed, true)
    const result = await readFile(path.join(f.root, servicePath), 'utf8')
    assert.equal(result.replaceAll('\r\n', '\n'), expected)
    assert.equal(result.match(/if s\.reliabilityRepo != nil/g).length, 1)
    if (crlf) assert.equal(result.replaceAll('\r\n', '').includes('\n'), false)
    const before = await f.snapshot()
    assert.equal((await f.run({ check: true })).changed, false)
    assert.equal((await f.run()).changed, false)
    assert.deepEqual(await f.snapshot(), before)
  })
}

test('unknown balance transition splits refuse the whole notification batch', async (t) => {
  for (const generatedService of [
    transitionDeduction.replace('oldBalance-cost, deductionKey)', 'user.Balance, deductionKey)'),
    transitionDeduction.replace('\ts.checkBalanceTransitionWithKey(', '\tauditDeduction()\n\ts.checkBalanceTransitionWithKey('),
    transitionDeduction.replace(transitionSignature, transitionSignature.replace('newBalance float64', 'balance float64')),
    transitionDeduction.replace(transitionSignature, transitionSignature + '\tauditBalance()\n'),
  ]) {
    const f = await fixture(t, {
      baseService: originalDeduction,
      sourceService: originalDeduction.replace(deductionSignature, deductionSignature + durableGuard),
      generatedService,
    })
    const before = await f.snapshot()
    await assert.rejects(f.run(), /Unsupported notification .* delegation/)
    assert.deepEqual(await f.snapshot(), before)
  }
})
