import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { composeLotteryLifecycle, composeSharedConflicts, migrateBotRoutePaths, HELPER_FILES, MANIFEST_PATH } from '../apply-qqbot-website.mjs'

const scriptPath = fileURLToPath(new URL('../apply-qqbot-website.mjs', import.meta.url))
const testPath = fileURLToPath(import.meta.url)
const baseFiles = {
  'backend/internal/server/routes/bot.go': `package routes
func RegisterBotRoutes() {
 v1.POST("/admin/bot-bindings/redeem", gin.HandlerFunc(adminAuth), panelRateLimiter.PublicIP(), h.Bot.Redeem)
 bot := v1.Group("/admin/bot")
 bot.Use(gin.HandlerFunc(adminAuth))
 bot.Use(gin.HandlerFunc(botAuth))
 bot.Use(panelRateLimiter.Global())
 bot.POST("/check-in", h.Bot.CheckIn)
 bot.GET("/balance-alerts", h.Bot.BalanceLowAlerts)
 bot.GET("/personal-info", panelRateLimiter.Heavy(), h.Bot.PersonalInfo)
}
`,
  'backend/internal/server/routes/bot_lottery.go': `package routes
func RegisterBotLotteryRoutes() {
 bot := v1.Group("/admin/bot")
 bot.Use(gin.HandlerFunc(adminAuth))
 bot.Use(gin.HandlerFunc(botAuth), panelRateLimiter.Global())
 bot.GET("/lottery", h.BotConfig)
}
`,
  'backend/internal/server/routes/bot_recharge.go': `package routes
func RegisterBotRechargeRoutes() {
 bot := v1.Group("/admin/bot")
 bot.Use(gin.HandlerFunc(adminAuth))
 bot.Use(gin.HandlerFunc(botAuth))
 bot.Use(middleware.BackendModeUserGuard(settingService))
 bot.Use(panelRateLimiter.Global())
 bot.GET("/recharge/options", h.Options)
}
`,
  'backend/internal/handler/wire.go': `package handler
func ProvideBotHandler() {
 h.SetCheckInService(checkIn)
 h.SetBalanceNotifyQQRepository(qqBalanceNotifyRepo)
 h.SetConcurrencyReader(concurrencyCache)
}
var ProviderSet = wire.NewSet(NewBotLotteryHandler, NewBotRechargeHandler)
`,
  'backend/internal/handler/handler.go': 'package handler\ntype Handlers struct { BotLottery *BotLotteryHandler; BotRecharge *BotRechargeHandler }\n',
  'backend/internal/repository/wire.go': 'package repository\nvar ProviderSet = wire.NewSet(NewBotLotteryRepository, NewBotRechargeRepository)\n',
  'backend/internal/service/wire.go': 'package service\nvar ProviderSet = wire.NewSet(ProvideBotLotteryService, NewBotRechargeService)\n',
  'backend/internal/server/router.go': 'package server\nfunc registerRoutes() { routes.RegisterBotRoutes(); routes.RegisterBotLotteryRoutes(); routes.RegisterBotRechargeRoutes() }\n',
  'backend/cmd/server/wire.go': 'package main\nfunc provideCleanup(botLottery *service.BotLotteryService) { botLottery.Stop() }\n',
  'backend/cmd/server/wire_gen.go': 'package main\nfunc initialize() { service.ProvideBotLotteryService(); service.NewBotRechargeService() }\nfunc provideCleanup(botLottery *service.BotLotteryService) { botLottery.Stop() }\n',
  'frontend/src/views/HomeView.vue': '<template>\n<header>Base home</header>\n' + '<section>Content</section>\n'.repeat(12) + '<footer>Base footer</footer>\n</template>\n',
  'backend/internal/service/payment_order.go': 'package service\n// unchanged payment boundary\nconst paymentGuard = true\n' + '// preserved upstream context\n'.repeat(12) + 'const transportGuard = false\n',
  'frontend/src/original.ts': 'export const label = "原文"\n',
  'backend/internal/service/balance_notify_service.go': 'package service\ntype BalanceNotifyService struct {\n\temailService *EmailService\n\tusageNotifications *usageNotificationWorker\n}\n',
}

async function fixture(t, options = {}) {
  const baseline = { ...baseFiles, ...options.baseFiles }
  const root = await mkdtemp(path.join(os.tmpdir(), 'qqbot-website-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: 'pipe' })
  git('init', '-q'); git('config', 'user.name', 'QQ Overlay Test'); git('config', 'user.email', 'qq-overlay@example.invalid'); git('config', 'core.autocrlf', 'false')
  const put = async (file, content) => { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), content) }
  for (const [file, content] of Object.entries(baseline)) await put(file, content)
  git('add', '.'); git('commit', '-qm', 'website baseline')
  const base = git('rev-parse', 'HEAD').trim()
  let carriedBase
  if (options.carriedFiles) {
    for (const [file, content] of Object.entries(options.carriedFiles)) await put(file, content)
    git('add', '.'); git('commit', '-qm', 'reviewed prior QQbot source')
    carriedBase = git('rev-parse', 'HEAD').trim()
  }
  const source = new Map([...Object.entries(baseline), ...Object.entries(options.carriedFiles || {})])
  source.set('frontend/src/views/HomeView.vue', source.get('frontend/src/views/HomeView.vue').replace('Base home', 'QQ website home'))
  source.set('backend/internal/service/payment_order.go', source.get('backend/internal/service/payment_order.go').replace('transportGuard = false', 'transportGuard = true'))
  source.set('frontend/src/api/admin/botLottery.ts', 'export const lotteryEnabled = true\n')
  source.set('frontend/public/homepage-assets/hero.png', Buffer.from([137, 80, 78, 71, 0, 1, 2, 3]))
  if (options.alterSource) options.alterSource(source)
  const paths = []
  for (const [file, content] of source) {
    if (content !== baseline[file]) { await put(file, content); paths.push(file) }
  }
  for (const [file, content] of [
    [HELPER_FILES[0], await readFile(scriptPath)],
    [HELPER_FILES[1], await readFile(testPath)],
    [MANIFEST_PATH, JSON.stringify({ base_sha: base, ...(carriedBase ? { carried_base_sha: options.carriedBaseOverride || carriedBase } : {}), paths: options.manifestPaths ? options.manifestPaths(paths) : paths }, null, 2) + '\n'],
  ]) await put(file, content)
  git('add', '.'); git('commit', '-qm', 'QQ website features'); git('branch', 'QQbot')
  git('checkout', '--detach', '-q', base)
  let home = baseline['frontend/src/views/HomeView.vue'].replace('Base footer', 'Current upstream footer')
  if (options.crlf) home = home.replaceAll('\n', '\r\n')
  await put('frontend/src/views/HomeView.vue', home)
  await put('backend/internal/service/payment_order.go', baseline['backend/internal/service/payment_order.go'].replace('paymentGuard = true', 'paymentGuard = secureUpstreamDefault'))
  const allPaths = [...new Set([...Object.keys(baseline), ...source.keys(), ...HELPER_FILES])]
  const snapshot = async () => new Map(await Promise.all(allPaths.map(async (file) => {
    try { return [file, (await readFile(path.join(root, file))).toString('hex')] } catch (error) { if (error.code !== 'ENOENT') throw error; return [file, null] }
  })))
  const run = (...args) => execFileSync(process.execPath, [scriptPath, '--root', root, '--ref', 'QQbot', ...args], { encoding: 'utf8', stdio: 'pipe' })
  return { root, put, run, snapshot, git }
}

for (const crlf of [false, true]) {
  test('merges all website features while preserving upstream and legacy bot integration' + (crlf ? ' with CRLF' : ''), async (t) => {
    const f = await fixture(t, { crlf })
    assert.match(f.run(), /Applied QQbot website overlay/)
    const home = await readFile(path.join(f.root, 'frontend/src/views/HomeView.vue'), 'utf8')
    assert.match(home, /QQ website home/); assert.match(home, /Current upstream footer/)
    if (crlf) assert.equal(home.replaceAll('\r\n', '').includes('\n'), false)
    const payment = await readFile(path.join(f.root, 'backend/internal/service/payment_order.go'), 'utf8')
    assert.match(payment, /paymentGuard = secureUpstreamDefault/); assert.match(payment, /transportGuard = true/)
    assert.equal(await readFile(path.join(f.root, 'frontend/src/original.ts'), 'utf8'), baseFiles['frontend/src/original.ts'])
    assert.deepEqual(await readFile(path.join(f.root, 'frontend/public/homepage-assets/hero.png')), Buffer.from([137, 80, 78, 71, 0, 1, 2, 3]))
    for (const file of HELPER_FILES) assert.ok((await readFile(path.join(f.root, file))).length > 0)
    const before = await f.snapshot(); assert.match(f.run('--check'), /Verified QQbot website overlay/); assert.deepEqual(await f.snapshot(), before)
    f.run(); assert.deepEqual(await f.snapshot(), before, 'a repeated application must be idempotent')
  })
}

test('check reports a missing overlay without any target writes', async (t) => {
  const f = await fixture(t); const before = await f.snapshot()
  assert.throws(() => f.run('--check'), /overlay is not current/); assert.deepEqual(await f.snapshot(), before)
})

test('preflights every file and never partially copies on a text conflict', async (t) => {
  const f = await fixture(t)
  await f.put('frontend/src/views/HomeView.vue', baseFiles['frontend/src/views/HomeView.vue'].replace('Base home', 'Different generated home'))
  const before = await f.snapshot(); assert.throws(() => f.run(), /Three-way merge conflict/); assert.deepEqual(await f.snapshot(), before)
})

test('rejects collisions for newly introduced binary assets', async (t) => {
  const f = await fixture(t); await f.put('frontend/public/homepage-assets/hero.png', Buffer.from([0, 9, 9, 9]))
  const before = await f.snapshot(); assert.throws(() => f.run(), /New source file collides/); assert.deepEqual(await f.snapshot(), before)
})

for (const forbidden of ['frontend/.env.production', 'backend/config.local.yaml', 'frontend/../outside.ts', 'scripts/unsafe.mjs', 'backend/private.pem']) {
  test('rejects an unsafe or sensitive reviewed path: ' + forbidden, async (t) => {
    const f = await fixture(t, { manifestPaths: (paths) => [...paths, forbidden] }); const before = await f.snapshot()
    assert.throws(() => f.run(), /Unsafe manifest path|outside the reviewed website scope|Sensitive or generated path/); assert.deepEqual(await f.snapshot(), before)
  })
}

test('rejects omitted changed application files', async (t) => {
  const f = await fixture(t, { manifestPaths: (paths) => paths.filter((file) => !file.endsWith('botLottery.ts')) }); const before = await f.snapshot()
  assert.throws(() => f.run(), /manifest omits a changed website file/); assert.deepEqual(await f.snapshot(), before)
})

test('rejects invalid UTF-8 without writing another planned file', async (t) => {
  const f = await fixture(t, { alterSource: (source) => source.set('frontend/src/broken.ts', Buffer.from([255, 254])) }); const before = await f.snapshot()
  assert.throws(() => f.run(), /Invalid UTF-8/); assert.deepEqual(await f.snapshot(), before)
})

test('rejects embedded private keys without echoing their contents', async (t) => {
  const canary = 'never-print-this-fixture-key'
  const f = await fixture(t, { alterSource: (source) => source.set('frontend/src/private.txt', '-----BEGIN ' + 'PRIVATE KEY-----\n' + canary + '\n') }); const before = await f.snapshot()
  try { f.run(); assert.fail('expected secret rejection') } catch (error) { assert.match(String(error.stderr), /Potential embedded credential rejected/); assert.ok(!String(error.stderr).includes(canary)); assert.ok(!String(error.stdout).includes(canary)) }
  assert.deepEqual(await f.snapshot(), before)
})

for (const [name, file, transform] of [
  ['administrator authentication', 'backend/internal/server/routes/bot_lottery.go', (value) => value.replace(' bot.Use(gin.HandlerFunc(adminAuth))\n', '')],
  ['bound-user authentication', 'backend/internal/server/routes/bot_recharge.go', (value) => value.replace(' bot.Use(gin.HandlerFunc(botAuth))\n', '')],
  ['administrator-first middleware order', 'backend/internal/server/routes/bot.go', (value) => value.replace(' bot.Use(gin.HandlerFunc(adminAuth))\n bot.Use(gin.HandlerFunc(botAuth))', ' bot.Use(gin.HandlerFunc(botAuth))\n bot.Use(gin.HandlerFunc(adminAuth))')],
]) {
  test('preserves existing bot ' + name, async (t) => {
    const f = await fixture(t, { alterSource: (source) => source.set(file, transform(baseFiles[file])) }); const before = await f.snapshot()
    assert.throws(() => f.run(), /Required integration or security anchor/); assert.deepEqual(await f.snapshot(), before)
  })
}

test('rejects removal of a legacy bot capability', async (t) => {
  const f = await fixture(t, { alterSource: (source) => source.set('backend/internal/handler/wire.go', baseFiles['backend/internal/handler/wire.go'].replace(' h.SetConcurrencyReader(concurrencyCache)\n', '')) }); const before = await f.snapshot()
  assert.throws(() => f.run(), /existing SetConcurrencyReader/); assert.deepEqual(await f.snapshot(), before)
})

test('workflow stages the maintained helper and verifies older layers before the website delta', async () => {
  const workflow = await readFile(new URL('../../.github/workflows/upstream-theme-sync.yml', import.meta.url), 'utf8')
  assert.ok(workflow.indexOf('Verify legacy overlays before QQ website integration') < workflow.indexOf('Apply QQ website integration'))
  assert.match(workflow, /cp "\$GITHUB_WORKSPACE\/scripts\/apply-qqbot-website\.mjs" "\$RUNNER_TEMP\/apply-qqbot-website\.mjs"/)
  assert.match(workflow, /test "\$\(git rev-parse origin\/QQbot\)" = "\$QQBOT_SOURCE_SHA"/)
  assert.match(workflow, /git fetch --unshallow origin/)
  assert.match(workflow, /apply-qqbot-website\.mjs" --root .* --ref origin\/QQbot --check/)
  assert.match(workflow, /cp "\$GITHUB_WORKSPACE\/scripts\/apply-qqbot-website\.mjs" "\$GENERATED_DIR\/scripts\/apply-qqbot-website\.mjs"/)
  assert.match(workflow, /cp "\$GITHUB_WORKSPACE\/scripts\/__tests__\/qqbot-website-overlay\.test\.mjs" "\$GENERATED_DIR\/scripts\/__tests__\/qqbot-website-overlay\.test\.mjs"/)
})

const conflict = (ours, base, theirs) => ['<<<<<<< generated', ...ours, '||||||| base', ...base, '=======', ...theirs, '>>>>>>> QQbot'].join('\n')

function splitWireFixture() {
  const old = ['\tbotHandler := handler.ProvideBotHandler(botBindingService, botCheckInService, usageService, apiKeyService, userService)']
  const ours = [old[0].replace('userService)', 'userService, balanceNotifyQQRepository, concurrencyCache)')]
  const source = [...ours,
    '\tbotLotteryRepository := repository.NewBotLotteryRepository(db)',
    '\tbotLotteryService := service.ProvideBotLotteryService(botLotteryRepository, billingCacheService, apiKeyAuthCacheInvalidator)',
    '\tbotLotteryHandler := handler.NewBotLotteryHandler(botLotteryService)',
    '\tbotRechargeRepository := repository.NewBotRechargeRepository(db)',
    '\tbotRechargeService := service.NewBotRechargeService(paymentService, paymentConfigService, botRechargeRepository)',
    '\tbotRechargeHandler := handler.NewBotRechargeHandler(botRechargeService)',
  ]
  const originalHandler = '\thandlers := handler.ProvideHandlers(userHandler, botHandler, idempotencyCleanupService)'
  const sourceHandler = originalHandler.replace('botHandler, ', 'botHandler, botLotteryHandler, botRechargeHandler, ')
  const full = (constructors, handlers) => ['package main', 'func initialize() {', ...constructors,
    '\tidempotencyCleanupService := service.ProvideIdempotencyCleanupService(idempotencyRepository, configConfig)',
    '\topenAIQuotaAutoResetService := service.ProvideOpenAIQuotaAutoResetService(accountRepository, settingService)',
    handlers, '}', 'func provideCleanup(botLottery *service.BotLotteryService) { botLottery.Stop() }', '',
  ].join('\n')
  return { old, ours, source, originalHandler, sourceHandler, base: full(old, originalHandler), generated: full(ours, originalHandler), upstream: full(source, sourceHandler), merged: full([conflict(ours, old, source)], sourceHandler) }
}

test('composes the observed split bot constructors while preserving the independently merged Handlers call', () => {
  const w = splitWireFixture()
  const context = { base: w.base, ours: w.generated, theirs: w.upstream }
  const compose = (merged = w.merged, values = context) => composeSharedConflicts('backend/cmd/server/wire_gen.go', merged, values)
  assert.equal(compose(), w.upstream)
  for (const part of ['base', 'ours', 'theirs']) {
    assert.throws(() => compose(w.merged, { ...context, [part]: context[part].replace(/^\thandlers :=.*\n/m, '') }), /Expected one generated Handlers construction/)
  }
  for (const changed of [
    w.sourceHandler.replace('botLotteryHandler, botRechargeHandler', 'botRechargeHandler, botLotteryHandler'),
    w.sourceHandler.replace('userHandler, ', ''),
    w.sourceHandler.replace('botRechargeHandler, ', ''),
  ]) {
    assert.throws(() => compose(w.merged.replace(w.sourceHandler, changed)), /Unsupported shared Handlers context/)
    assert.throws(() => compose(w.merged, { ...context, theirs: w.upstream.replace(w.sourceHandler, changed) }), /Unsupported shared Handlers context/)
  }
  assert.throws(() => compose(w.merged, { ...context, ours: w.generated.replace(w.originalHandler, w.originalHandler.replace('userHandler', 'unknownHandler')) }), /Unsupported shared Handlers context/)
  assert.throws(() => compose(w.merged + '\n' + w.sourceHandler), /Expected one generated Handlers construction/)
  assert.throws(() => compose(w.merged.replace(w.old[0], w.old[0].replace('userService)', 'unknownService)'))), /Unsupported split bot Wire conflict/)
  assert.throws(() => compose(w.merged.replace(w.source.slice(1).join('\n'), w.source.slice(1).reverse().join('\n'))), /Unsupported split bot Wire conflict/)
  assert.throws(() => compose(w.merged.replace(w.source[1], w.source[1].replace('db)', 'unknownDB)'))), /unknown new Wire constructor/)
})

for (const crlf of [false, true]) test('replays the observed split Wire conflict through the overlay and check mode' + (crlf ? ' with CRLF' : ''), async (t) => {
  const w = splitWireFixture(), file = 'backend/cmd/server/wire_gen.go'
  const f = await fixture(t, { baseFiles: { [file]: w.base }, alterSource: (source) => source.set(file, w.upstream) })
  await f.put(file, crlf ? w.generated.replaceAll('\n', '\r\n') : w.generated)
  const unapplied = await f.snapshot(); assert.throws(() => f.run('--check'), /overlay is not current/); assert.deepEqual(await f.snapshot(), unapplied)
  f.run(); f.run('--check')
  assert.equal(await readFile(path.join(f.root, file), 'utf8'), crlf ? w.upstream.replaceAll('\n', '\r\n') : w.upstream)
  const before = await f.snapshot(); f.run(); assert.deepEqual(await f.snapshot(), before)
})

test('composes only the six known bot constructors while preserving moved services and extra upstream handlers', () => {
  const moved = '\tidempotencyCleanupService := service.ProvideIdempotencyCleanupService(idempotencyRepository, configConfig)'
  const old = ['\tbotHandler := handler.ProvideBotHandler(botBindingService, userService)', moved, '\thandlers := handler.ProvideHandlers(botHandler, idempotencyCleanupService)']
  const ours = ['\tbotHandler := handler.ProvideBotHandler(botBindingService, userService, balanceNotifyQQRepository, concurrencyCache)', '\thandlers := handler.ProvideHandlers(billingHandler, botHandler, idempotencyCleanupService)']
  const source = [ours[0], '\tbotLotteryRepository := repository.NewBotLotteryRepository(db)', '\tbotLotteryService := service.ProvideBotLotteryService(botLotteryRepository, billingCacheService, apiKeyAuthCacheInvalidator)', '\tbotLotteryHandler := handler.NewBotLotteryHandler(botLotteryService)', '\tbotRechargeRepository := repository.NewBotRechargeRepository(db)', '\tbotRechargeService := service.NewBotRechargeService(paymentService, paymentConfigService, botRechargeRepository)', '\tbotRechargeHandler := handler.NewBotRechargeHandler(botRechargeService)', moved, '\thandlers := handler.ProvideHandlers(botHandler, botLotteryHandler, botRechargeHandler, idempotencyCleanupService)']
  const result = composeSharedConflicts('backend/cmd/server/wire_gen.go', moved + '\n' + conflict(ours, old, source), { ours: moved + '\n' + ours.join('\n') })
  assert.equal(result.split(moved).length - 1, 1)
  assert.match(result, /ProvideHandlers\(billingHandler, botHandler, botLotteryHandler, botRechargeHandler, idempotencyCleanupService\)/)
  assert.ok(result.includes(ours[0]))
  for (const name of ['botLotteryRepository', 'botLotteryService', 'botLotteryHandler', 'botRechargeRepository', 'botRechargeService', 'botRechargeHandler']) assert.equal((result.match(new RegExp('\\b' + name + ' :=' ,'g')) || []).length, 1)
  assert.throws(() => composeSharedConflicts('backend/cmd/server/wire_gen.go', conflict(ours, old, [...source.slice(0, -1), '\tunsafeService := service.DisableBilling(db)', source.at(-1)]), { ours: moved + '\n' + ours.join('\n') }), /unknown new Wire constructor/)
})

test('preserves generated BotHandler field types and exactly one maintained QQ setter', () => {
  const ours = ['\tbindings botBindingManager', '\tcheckIn botCheckInReader', '\tbalanceNotifyQQRepo service.BalanceNotifyQQRepository', '\tconcurrency botConcurrencyReader']
  const base = ours.slice(0, 2)
  const source = [ours[0], ours[2], ours[1], ours[3], '}', '', 'func (h *BotHandler) SetBalanceNotifyQQRepository(repo service.BalanceNotifyQQRepository) {', '\th.balanceNotifyQQRepo = repo']
  const setter = 'func (h *BotHandler) SetBalanceNotifyQQRepository(repo service.BalanceNotifyQQRepository) {\n\th.balanceNotifyQQRepo = repo\n}'
  const context = { ours: 'type BotHandler struct {\n' + ours.join('\n') + '\n}\n' + setter }
  const result = composeSharedConflicts('backend/internal/handler/bot_handler.go', 'type BotHandler struct {\n' + conflict(ours, base, source) + '\n}\n', context)
  assert.equal(result.split('func (h *BotHandler) SetBalanceNotifyQQRepository(').length - 1, 1)
  assert.ok(result.includes(ours.join('\n')))
  assert.throws(() => composeSharedConflicts('backend/internal/handler/bot_handler.go', 'type BotHandler struct {\n' + conflict(ours, base, source.map((line) => line.replace('concurrency botConcurrencyReader', 'concurrency unsafeReader'))) + '\n}\n', context), /Different BotHandler field definitions/)
})

test('composes provider additions and removes only the duplicated legacy QQ provider', () => {
  const merged = 'var ProviderSet = wire.NewSet(\n\tNewBalanceNotifyQQRepository,\n' + conflict(['\tNewBalanceNotifyQQRepository,'], [], ['\tNewBotLotteryRepository,', '\tNewBotRechargeRepository,']) + '\n\tNewBillingRepository,\n)'
  const result = composeSharedConflicts('backend/internal/repository/wire.go', merged, { ours: '' })
  assert.equal(result.split('NewBalanceNotifyQQRepository,').length - 1, 1)
  assert.match(result, /NewBotLotteryRepository,/); assert.match(result, /NewBotRechargeRepository,/); assert.match(result, /NewBillingRepository,/)
})

test('keeps the maintained bot registration position and adds only lottery and recharge beside it', () => {
  const bot = '\troutes.RegisterBotRoutes(v1, h, adminAuth, botAuth, panelRateLimiter)'
  const newRoutes = [bot, '\troutes.RegisterBotLotteryRoutes(v1, h.BotLottery, adminAuth, botAuth, panelRateLimiter)', '\troutes.RegisterBotRechargeRoutes(v1, h.BotRecharge, adminAuth, botAuth, settingService, panelRateLimiter)']
  const merged = conflict([], [bot], newRoutes) + '\n\troutes.RegisterMCPOAuthRoutes(r, v1, h, redisClient)\n' + bot + '\n'
  const result = composeSharedConflicts('backend/internal/server/router.go', merged, { ours: bot })
  assert.equal(result.split('routes.RegisterBotRoutes(').length - 1, 1)
  assert.ok(result.indexOf('RegisterMCPOAuthRoutes') < result.indexOf('RegisterBotRoutes'))
  assert.ok(result.includes(newRoutes.join('\n')))
  const repeated = composeSharedConflicts('backend/internal/server/router.go', conflict([], [bot], newRoutes) + '\n\troutes.RegisterMCPOAuthRoutes(r, v1, h, redisClient)\n' + newRoutes.join('\n') + '\n', { ours: bot })
  assert.equal(repeated, result)
})

test('composes homepage and check-in form fields without changing either type', () => {
  const ours = ['  bot_checkin_required_tokens: number | "";', '  bot_checkin_required_amount: number | "";']
  const result = composeSharedConflicts('frontend/src/views/admin/SettingsView.vue', conflict(ours, [], ['  home_hero_image: string;']), { ours: '' })
  for (const line of [...ours, '  home_hero_image: string;']) assert.ok(result.includes(line))
  assert.throws(() => composeSharedConflicts('frontend/src/views/admin/SettingsView.vue', conflict(ours, [], ['  bot_checkin_required_tokens: string;']), { ours: '' }), /Conflicting form property type/)
})

test('a bot route test conflict may only retain a superset of existing assertions and request cases', () => {
  const ours = ['\trequests := []struct {', '\t\t{method: http.MethodGet, path: "/api/v1/admin/bot/profile"},', '\t}', '\tfor _, test := range requests {', '\t\trequire.Equal(t, http.StatusUnauthorized, rec.Code)', '\t}']
  const source = [...ours.slice(0, 2), '\t\t{method: http.MethodGet, path: "/api/v1/admin/bot/personal-info"},', ...ours.slice(2)]
  assert.equal(composeSharedConflicts('backend/internal/server/routes/bot_test.go', conflict(ours, [], source), { ours: '' }), source.join('\n'))
  assert.throws(() => composeSharedConflicts('backend/internal/server/routes/bot_test.go', conflict(ours, [], source.filter((line) => !line.includes('require.Equal'))), { ours: '' }), /remove an existing assertion/)
})

test('accepts an already-carried new text file differing only by CRLF', async (t) => {
  const f = await fixture(t)
  await f.put('frontend/src/api/admin/botLottery.ts', 'export const lotteryEnabled = true\r\n')
  f.run(); f.run('--check')
  assert.equal(await readFile(path.join(f.root, 'frontend/src/api/admin/botLottery.ts'), 'utf8'), 'export const lotteryEnabled = true\r\n')
})

test('deduplicates identical maintained QQ fields and routes after clean merges', async (t) => {
  const file = 'backend/internal/service/balance_notify_service.go'
  const routeFile = 'backend/internal/server/routes/bot.go'
  const field = '\tqqNotificationRepo BalanceNotifyQQRepository\n'
  const f = await fixture(t, { alterSource: (source) => { source.set(file, baseFiles[file].replace('\tusageNotifications', field + '\tusageNotifications')); source.set(routeFile, baseFiles[routeFile] + '// website integration\n') } })
  await f.put(file, baseFiles[file].replace('\n}', '\n' + field + '}'))
  await f.put(routeFile, baseFiles[routeFile].replace('\n}', '\n bot.GET("/balance-alerts", h.Bot.BalanceLowAlerts)\n}'))
  f.run(); f.run('--check')
  const result = await readFile(path.join(f.root, file), 'utf8')
  assert.equal((result.match(/qqNotificationRepo/g) || []).length, 1)
  assert.match(result, /usageNotifications \*usageNotificationWorker/)
  assert.equal((await readFile(path.join(f.root, routeFile), 'utf8')).split('bot.GET("/balance-alerts",').length - 1, 1)
})


test('migrates legacy bot paths before composing overlapping generated endpoints', async (t) => {
  const routeFiles = ['bot.go', 'bot_lottery.go', 'bot_recharge.go'].map((name) => 'backend/internal/server/routes/' + name)
  const f = await fixture(t, { alterSource: (source) => {
    for (const file of routeFiles) source.set(file, baseFiles[file] + '// maintained bot namespace\n')
  } })
  for (const file of routeFiles) await f.put(file, baseFiles[file].replaceAll('/admin/bot', '/bot'))
  f.run(); f.run('--check')
  for (const file of routeFiles) {
    const result = await readFile(path.join(f.root, file), 'utf8')
    assert.match(result, /Group\("\/admin\/bot"\)/)
    assert.doesNotMatch(result, /Group\("\/bot"\)/)
    assert.equal((result.match(/gin\.HandlerFunc\(adminAuth\)/g) || []).length, file.endsWith('/bot.go') ? 2 : 1)
  }
  const before = await f.snapshot(); f.run(); assert.deepEqual(await f.snapshot(), before)
})

test('migrates only bot transport routes and leaves user binding management untouched', () => {
  const original = 'bot := v1.Group("/bot")\nv1.POST("/bot-bindings/redeem", auth)\n'
  const actual = migrateBotRoutePaths('backend/internal/server/routes/bot.go', original)
  assert.match(actual, /Group\("\/admin\/bot"\)/)
  assert.match(actual, /POST\("\/admin\/bot-bindings\/redeem"/)
  assert.equal(migrateBotRoutePaths('backend/internal/server/routes/user.go', 'user.POST("/bot-bindings/code", handler)'), 'user.POST("/bot-bindings/code", handler)')
  assert.equal(migrateBotRoutePaths('backend/internal/server/routes/bot.go', actual), actual)
})


const observedIgnoreMerge = {
  "base": "# 本地杂项文档、测试数据和外部项目副本\n/docs-local/\n.codex\n\n# ===================\n# Go 后端\n# ===================\n# 二进制文件\n*.exe\n*.exe~\n*.dll\n*.so\n*.dylib\nbackend/bin/\nbackend/server\nbackend/sub2api\nbackend/main\n\n# Go 测试二进制\n*.test\n\n# 测试覆盖率\n*.out\ncoverage.html\n\n# 依赖（使用 go mod）\nvendor/\n\n# Go 编译缓存\nbackend/.gocache/\n\n# ===================\n# Node.js / Vue 前端\n# ===================\nnode_modules/\nfrontend/node_modules/\nfrontend/dist/\n*.local\n*.tsbuildinfo\nvite.config.d.ts\nvite.config.js.timestamp-*\n\n# 日志\nnpm-debug.log*\nyarn-debug.log*\nyarn-error.log*\npnpm-debug.log*\n\n# ===================\n# 环境配置\n# ===================\n.env\n.env.local\n.env.*.local\n*.env\n!.env.example\ndocker-compose.override.yml\n\n# ===================\n# IDE / 编辑器\n# ===================\n.idea/\n.vscode/\n*.swp\n*.swo\n*~\n.project\n.settings/\n.classpath\n\n# ===================\n# 操作系统\n# ===================\n.DS_Store\nThumbs.db\nDesktop.ini\n\n# ===================\n# 临时文件\n# ===================\ntmp/\ntemp/\n*.tmp\n*.temp\n*.log\n*.bak\n.cache/\n.dev/\n.serena/\n\n# ===================\n# 构建产物\n# ===================\ndist/\nbuild/\nrelease/\n\n# 后端嵌入的前端构建产物\n# Keep a placeholder file so `//go:embed all:dist` always has a match in CI/lint,\n# while still ignoring generated frontend build outputs.\nbackend/internal/web/dist/\n!backend/internal/web/dist/\nbackend/internal/web/dist/*\n!backend/internal/web/dist/.keep\n\n# 后端运行时缓存数据\nbackend/data/\n\n# ===================\n# 本地配置文件（包含敏感信息）\n# ===================\nbackend/config.yaml\ndeploy/config.yaml\nbackend/.installed\n\n# ===================\n# 其他\n# ===================\ntests\n!deploy/tests/\n!deploy/tests/**\nCLAUDE.md\n.claude\nscripts\n!scripts/\n!scripts/**\n!backend/scripts/\n!backend/scripts/resolve-version.sh\n.code-review-state\n#openspec/\ncode-reviews/\nAGENTS.md\nbackend/cmd/server/server\ndeploy/docker-compose.override.yml\n.gocache/\nvite.config.js\ndocs/*\n!docs/agent-resource-safety.md\n!docs/moego-json-batching.md\n!docs/mcp.md\n!docs/images/\n!docs/images/theme-overview.png\n!docs/admin-api-keys.md\n!docs/PAYMENT.md\n!docs/PAYMENT_CN.md\n!docs/ADMIN_PAYMENT_INTEGRATION_API.md\n!docs/ASYNC_IMAGE_TASKS.md\n!docs/BATCH_IMAGE_MVP.md\n!docs/COMPOSITE_GROUPS.md\n!docs/PLUGIN_DEVELOPMENT.md\n!docs/channel-monitor-v2-safe-defaults.md\n!docs/codex-credits.md\n!docs/legal/\n!docs/legal/*.md\n!docs/infinite-canvas.md\n!docs/screenshots/\ndocs/screenshots/*\n!docs/screenshots/mobile-account-actions-menu.png\n!docs/screenshots/codex-referral-dialog.png\n!docs/screenshots/codex-referral-success.png\n.serena/\n.codex/\nfrontend/coverage/\naicodex\noutput/\ntools/windows-local/.env\n.codegraph/\nissues/\n\n# Vitest / Vite cache at repo root\n.vite/\n# 本地闭源插件开发目录及构建产物不进入 Sub2API 仓库\n/plugins/\n.worktrees/\n",
  "generated": "# 本地杂项文档、测试数据和外部项目副本\n/docs-local/\n.codex\n\n# ===================\n# Go 后端\n# ===================\n# 二进制文件\n*.exe\n*.exe~\n*.dll\n*.so\n*.dylib\nbackend/bin/\nbackend/server\nbackend/sub2api\nbackend/main\n\n# Go 测试二进制\n*.test\n\n# 测试覆盖率\n*.out\ncoverage.html\n\n# 依赖（使用 go mod）\nvendor/\n\n# Go 编译缓存\nbackend/.gocache/\n\n# ===================\n# Node.js / Vue 前端\n# ===================\nnode_modules/\nfrontend/node_modules/\nfrontend/dist/\n*.local\n*.tsbuildinfo\nvite.config.d.ts\nfrontend/vite.home-preview.config.js\nfrontend/vite.home-preview.config.d.ts\nfrontend/dev/home-preview.js\nfrontend/dev/home-preview.d.ts\nvite.config.js.timestamp-*\n\n# 日志\nnpm-debug.log*\nyarn-debug.log*\nyarn-error.log*\npnpm-debug.log*\n\n# ===================\n# 环境配置\n# ===================\n.env\n.env.local\n.env.*.local\n*.env\n!.env.example\ndocker-compose.override.yml\n\n# ===================\n# IDE / 编辑器\n# ===================\n.idea/\n.vscode/\n*.swp\n*.swo\n*~\n.project\n.settings/\n.classpath\n\n# ===================\n# 操作系统\n# ===================\n.DS_Store\nThumbs.db\nDesktop.ini\n\n# ===================\n# 临时文件\n# ===================\ntmp/\ntemp/\n*.tmp\n*.temp\n*.log\n*.bak\n.cache/\n.dev/\n.serena/\n\n# ===================\n# 构建产物\n# ===================\ndist/\nbuild/\nrelease/\n\n# 后端嵌入的前端构建产物\n# Keep a placeholder file so `//go:embed all:dist` always has a match in CI/lint,\n# while still ignoring generated frontend build outputs.\nbackend/internal/web/dist/\n!backend/internal/web/dist/\nbackend/internal/web/dist/*\n!backend/internal/web/dist/.keep\n\n# 后端运行时缓存数据\nbackend/data/\n\n# ===================\n# 本地配置文件（包含敏感信息）\n# ===================\nbackend/config.yaml\ndeploy/config.yaml\nbackend/.installed\n\n# ===================\n# 其他\n# ===================\ntests\n!deploy/tests/\n!deploy/tests/**\nCLAUDE.md\n.claude\nscripts\n!scripts/\n!scripts/**\n!backend/scripts/\n!backend/scripts/resolve-version.sh\n.code-review-state\n#openspec/\ncode-reviews/\nAGENTS.md\nbackend/cmd/server/server\ndeploy/docker-compose.override.yml\n.gocache/\nvite.config.js\ndocs/*\n!docs/images/\n!docs/images/theme-overview.png\n!docs/agent-resource-safety.md\n!docs/moego-json-batching.md\n!docs/admin-api-keys.md\n!docs/mcp.md\n!docs/PAYMENT.md\n!docs/PAYMENT_CN.md\n!docs/ADMIN_PAYMENT_INTEGRATION_API.md\n!docs/ASYNC_IMAGE_TASKS.md\n!docs/OPENAI_IMAGES_CODEX.md\n!docs/BATCH_IMAGE_MVP.md\n!docs/COMPOSITE_GROUPS.md\n!docs/PLUGIN_DEVELOPMENT.md\n!docs/channel-monitor-v2-safe-defaults.md\n!docs/codex-credits.md\n!docs/bot-personal-info.md\n!docs/legal/\n!docs/legal/*.md\n!docs/infinite-canvas.md\n!docs/screenshots/\ndocs/screenshots/*\n!docs/screenshots/mobile-account-actions-menu.png\n!docs/screenshots/codex-referral-dialog.png\n!docs/screenshots/codex-referral-success.png\n.serena/\n.codex/\nfrontend/coverage/\naicodex\noutput/\ntools/windows-local/.env\n.codegraph/\nissues/\n\n# Vitest / Vite cache at repo root\n.vite/\n# 本地闭源插件开发目录及构建产物不进入 Sub2API 仓库\n/plugins/\n!docs/bot-personal-info.md\n",
  "source": "# 本地杂项文档、测试数据和外部项目副本\n/docs-local/\n.codex\n\n# ===================\n# Go 后端\n# ===================\n# 二进制文件\n*.exe\n*.exe~\n*.dll\n*.so\n*.dylib\nbackend/bin/\nbackend/server\nbackend/sub2api\nbackend/main\n\n# Go 测试二进制\n*.test\n\n# 测试覆盖率\n*.out\ncoverage.html\n\n# 依赖（使用 go mod）\nvendor/\n\n# Go 编译缓存\nbackend/.gocache/\n\n# ===================\n# Node.js / Vue 前端\n# ===================\nnode_modules/\nfrontend/node_modules/\nfrontend/dist/\n*.local\n*.tsbuildinfo\nvite.config.d.ts\nfrontend/vite.home-preview.config.js\nfrontend/vite.home-preview.config.d.ts\nfrontend/dev/home-preview.js\nfrontend/dev/home-preview.d.ts\nvite.config.js.timestamp-*\n\n# 日志\nnpm-debug.log*\nyarn-debug.log*\nyarn-error.log*\npnpm-debug.log*\n\n# ===================\n# 环境配置\n# ===================\n.env\n.env.local\n.env.*.local\n*.env\n!.env.example\ndocker-compose.override.yml\n\n# ===================\n# IDE / 编辑器\n# ===================\n.idea/\n.vscode/\n*.swp\n*.swo\n*~\n.project\n.settings/\n.classpath\n\n# ===================\n# 操作系统\n# ===================\n.DS_Store\nThumbs.db\nDesktop.ini\n\n# ===================\n# 临时文件\n# ===================\ntmp/\ntemp/\n*.tmp\n*.temp\n*.log\n*.bak\n.cache/\n.dev/\n.serena/\n\n# ===================\n# 构建产物\n# ===================\ndist/\nbuild/\nrelease/\n\n# 后端嵌入的前端构建产物\n# Keep a placeholder file so `//go:embed all:dist` always has a match in CI/lint,\n# while still ignoring generated frontend build outputs.\nbackend/internal/web/dist/\n!backend/internal/web/dist/\nbackend/internal/web/dist/*\n!backend/internal/web/dist/.keep\n\n# 后端运行时缓存数据\nbackend/data/\n\n# ===================\n# 本地配置文件（包含敏感信息）\n# ===================\nbackend/config.yaml\ndeploy/config.yaml\nbackend/.installed\n\n# ===================\n# 其他\n# ===================\ntests\n!deploy/tests/\n!deploy/tests/**\nCLAUDE.md\n.claude\nscripts\n!scripts/\n!scripts/**\n!backend/scripts/\n!backend/scripts/resolve-version.sh\n.code-review-state\n#openspec/\ncode-reviews/\nAGENTS.md\nbackend/cmd/server/server\ndeploy/docker-compose.override.yml\n.gocache/\nvite.config.js\ndocs/*\n!docs/agent-resource-safety.md\n!docs/moego-json-batching.md\n!docs/mcp.md\n!docs/images/\n!docs/images/theme-overview.png\n!docs/admin-api-keys.md\n!docs/PAYMENT.md\n!docs/PAYMENT_CN.md\n!docs/ADMIN_PAYMENT_INTEGRATION_API.md\n!docs/ASYNC_IMAGE_TASKS.md\n!docs/BATCH_IMAGE_MVP.md\n!docs/COMPOSITE_GROUPS.md\n!docs/PLUGIN_DEVELOPMENT.md\n!docs/channel-monitor-v2-safe-defaults.md\n!docs/codex-credits.md\n!docs/bot-personal-info.md\n!docs/legal/\n!docs/legal/*.md\n!docs/infinite-canvas.md\n!docs/screenshots/\ndocs/screenshots/*\n!docs/screenshots/mobile-account-actions-menu.png\n!docs/screenshots/codex-referral-dialog.png\n!docs/screenshots/codex-referral-success.png\n.serena/\n.codex/\nfrontend/coverage/\naicodex\noutput/\ntools/windows-local/.env\n.codegraph/\nissues/\n\n# Vitest / Vite cache at repo root\n.vite/\n# 本地闭源插件开发目录及构建产物不进入 Sub2API 仓库\n/plugins/\n.worktrees/\n\n# Reviewed standalone QQ bot plugin regression tests\n!integrations/qqbot/tests/\n!integrations/qqbot/tests/**\n/integrations/qqbot/**/__pycache__/\n/integrations/qqbot/**/*.py[cod]\n/integrations/qqbot/**/.pytest_cache/\n"
}


const observedIgnoreWithSharedWorktree = observedIgnoreMerge.generated.replace('/plugins/\n!docs/bot-personal-info.md\n', '/plugins/\n.worktrees/\n!docs/bot-personal-info.md\n')

for (const sharedWorktree of [false, true]) for (const crlf of [false, true]) {
  test('composes the observed generated, base, and QQbot ignore files without changing upstream rules' + (sharedWorktree ? ' with shared worktree context' : '') + (crlf ? ' with CRLF' : ''), async (t) => {
    const generated = sharedWorktree ? observedIgnoreWithSharedWorktree : observedIgnoreMerge.generated
    if (sharedWorktree) assert.notEqual(generated, observedIgnoreMerge.generated)
    const f = await fixture(t, { baseFiles: { '.gitignore': observedIgnoreMerge.base }, alterSource: (source) => source.set('.gitignore', observedIgnoreMerge.source) })
    await f.put('.gitignore', crlf ? generated.replaceAll('\n', '\r\n') : generated)
    const unapplied = await f.snapshot(); assert.throws(() => f.run('--check'), /overlay is not current/); assert.deepEqual(await f.snapshot(), unapplied)
    f.run(); f.run('--check')
    const raw = await readFile(path.join(f.root, '.gitignore'), 'utf8')
    const result = raw.replaceAll('\r\n', '\n')
    const rules = (value) => value.split('\n').filter((line) => line && !line.startsWith('#'))
    for (const rule of [...rules(generated), ...rules(observedIgnoreMerge.source)]) assert.ok(result.split('\n').includes(rule), 'preserves reviewed rule: ' + rule)
    assert.equal(result.split('!docs/bot-personal-info.md').length, generated.split('!docs/bot-personal-info.md').length, 'preserves generated duplicate rules')
    assert.equal(result.split('\n').filter((line) => line === '.worktrees/').length, 1)
    assert.ok(result.indexOf('!docs/images/') < result.indexOf('!docs/agent-resource-safety.md'), 'preserves generated documentation order')
    assert.match(result, /!docs\/OPENAI_IMAGES_CODEX\.md/)
    if (crlf) assert.equal(raw.replaceAll('\r\n', '').includes('\n'), false)
    const before = await f.snapshot(); f.run(); assert.deepEqual(await f.snapshot(), before, 'ignore composition must be idempotent')
  })
}


for (const sharedWorktree of [false, true]) test('rejects an unknown ignore conflict without writing any planned file' + (sharedWorktree ? ' with shared worktree context' : ''), async (t) => {
  const f = await fixture(t, { baseFiles: { '.gitignore': observedIgnoreMerge.base }, alterSource: (source) => source.set('.gitignore', observedIgnoreMerge.source + '!unreviewed-secret-file\n') })
  await f.put('.gitignore', sharedWorktree ? observedIgnoreWithSharedWorktree : observedIgnoreMerge.generated)
  const before = await f.snapshot(); assert.throws(() => f.run(), /Unsupported \.gitignore conflict/); assert.deepEqual(await f.snapshot(), before)
})

test('rejects removal or reordering inside the reviewed ignore additions', () => {
  const original = observedIgnoreMerge.source.split('\n')
  const start = original.indexOf('.worktrees/')
  const source = original.slice(start)
  for (const changed of [source.filter((line) => line !== '.worktrees/'), source.map((line) => line === '/integrations/qqbot/**/*.py[cod]' ? '!integrations/qqbot/**/*.py[cod]' : line), [...source].reverse()]) {
    assert.throws(() => composeSharedConflicts('.gitignore', conflict(['!docs/bot-personal-info.md'], ['.worktrees/'], changed), {}), /Unsupported \.gitignore conflict/)
  }
})

test('rejects changed shared-context ignore additions or a missing common worktree rule', () => {
  const lines = observedIgnoreMerge.source.split('\n')
  const source = lines.slice(lines.indexOf('.worktrees/') + 1)
  const context = { ours: observedIgnoreWithSharedWorktree, base: observedIgnoreMerge.base, theirs: observedIgnoreMerge.source }
  const merged = conflict(['!docs/bot-personal-info.md'], [], source)
  for (const part of ['ours', 'base', 'theirs']) {
    for (const replacement of ['', '.worktrees/\n.worktrees/\n']) {
      assert.throws(() => composeSharedConflicts('.gitignore', merged, { ...context, [part]: context[part].replace('.worktrees/\n', replacement) }), /Unsupported \.gitignore conflict/)
    }
  }
  assert.throws(() => composeSharedConflicts('.gitignore', merged, {}), /Unsupported \.gitignore conflict/)
  for (const changed of [source.filter((line) => line !== '/integrations/qqbot/**/*.py[cod]'), source.map((line) => line === '/integrations/qqbot/**/*.py[cod]' ? '!integrations/qqbot/**/*.py[cod]' : line), [...source].reverse(), [...source, '!unreviewed-secret-file']]) {
    assert.throws(() => composeSharedConflicts('.gitignore', conflict(['!docs/bot-personal-info.md'], [], changed), context), /Unsupported \.gitignore conflict/)
  }
  assert.throws(() => composeSharedConflicts('.gitignore', conflict(['!docs/bot-personal-info.md', '!.env'], [], source), context), /Unsupported \.gitignore conflict/)
})


const carriedTestPath = 'backend/internal/server/routes/bot_lottery_test.go'
const carriedTestBase = 'package routes\n// preserved test header\nfunc test() {\n' + ' checkExistingAssertion()\n'.repeat(12) + ' checkOldContract("/api/v1/bot/lottery")\n}\n'
const carriedTestSource = carriedTestBase.replace('/api/v1/bot/', '/api/v1/admin/bot/').replace('}\n', ' checkNewContract()\n}\n')

test('uses the reviewed prior source only for an already-carried new file and preserves extra upstream assertions', async (t) => {
  const f = await fixture(t, { carriedFiles: { [carriedTestPath]: carriedTestBase }, alterSource: (source) => source.set(carriedTestPath, carriedTestSource) })
  await f.put(carriedTestPath, carriedTestBase.replace('// preserved test header', '// preserved test header\nfunc upstreamOnlyAssertion() {}'))
  f.run(); f.run('--check')
  const result = await readFile(path.join(f.root, carriedTestPath), 'utf8')
  assert.match(result, /upstreamOnlyAssertion/); assert.match(result, /checkNewContract/)
  assert.match(result, /\/api\/v1\/admin\/bot\/lottery/)
  const before = await f.snapshot(); f.run(); assert.deepEqual(await f.snapshot(), before)
})

test('installs the full new feature on a fresh tree even when a reviewed carried base exists', async (t) => {
  const f = await fixture(t, { carriedFiles: { [carriedTestPath]: carriedTestBase }, alterSource: (source) => source.set(carriedTestPath, carriedTestSource) })
  f.run(); f.run('--check')
  assert.equal(await readFile(path.join(f.root, carriedTestPath), 'utf8'), carriedTestSource)
})

test('rejects conflicting unknown assertions against the reviewed carried base without partial writes', async (t) => {
  const f = await fixture(t, { carriedFiles: { [carriedTestPath]: carriedTestBase }, alterSource: (source) => source.set(carriedTestPath, carriedTestBase.replace('checkOldContract(', 'sourceChangedContract(')) })
  await f.put(carriedTestPath, carriedTestBase.replace('checkOldContract(', 'upstreamChangedContract('))
  const before = await f.snapshot(); assert.throws(() => f.run(), /Three-way merge conflict/); assert.deepEqual(await f.snapshot(), before)
})

test('rejects an unreviewed collision when the carried snapshot did not contain that file', async (t) => {
  const f = await fixture(t, { carriedFiles: { 'frontend/src/reviewedPrior.ts': 'reviewed\n' }, alterSource: (source) => source.set(carriedTestPath, carriedTestSource) })
  await f.put(carriedTestPath, carriedTestBase)
  const before = await f.snapshot(); assert.throws(() => f.run(), /New source file collides/); assert.deepEqual(await f.snapshot(), before)
})

test('rejects a carried base outside the reviewed source ancestry', async (t) => {
  const f = await fixture(t, { carriedFiles: { [carriedTestPath]: carriedTestBase }, carriedBaseOverride: 'f'.repeat(40), alterSource: (source) => source.set(carriedTestPath, carriedTestSource) })
  const before = await f.snapshot(); assert.throws(() => f.run(), /Git operation failed|Reviewed carried_base_sha/); assert.deepEqual(await f.snapshot(), before)
})

const balanceFile = 'backend/internal/service/balance_notify_service.go'
const balanceWebsiteBase = `package service
type BalanceNotifyService struct {
\tnotificationEmailService *NotificationEmailService
\tusageNotifications       *usageNotificationWorker
}
func (s *BalanceNotifyService) SetNotificationEmailService(notificationEmailService *NotificationEmailService) {
\ts.notificationEmailService = notificationEmailService
}
func (s *BalanceNotifyService) canNotifyBalance(user *User) bool {
\tif user == nil || s.emailService == nil || s.settingRepo == nil {
\t\treturn false
\t}
\treturn user.BalanceNotifyEnabled
}
func (s *BalanceNotifyService) dispatchBalanceLowEmail(ctx context.Context, user *User, newBalance, threshold float64, rechargeURL string) {
\tsiteName := s.getSiteName(ctx)
\trecipients := s.collectBalanceNotifyRecipients(user)
\ts.sendBalanceLowEmails(ctx, recipients, user.ID, user.Username, user.Email, newBalance, threshold, siteName, rechargeURL)
}
`
const balanceWebsiteQueue = `\tif s.qqNotificationRepo != nil {
\t\tqueueCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
\t\terr := s.qqNotificationRepo.EnqueueBalanceLow(queueCtx, user.ID, BalanceLowQQAlert{
\t\t\tBalance:     newBalance,
\t\t\tThreshold:   threshold,
\t\t\tSiteName:    siteName,
\t\t\tRechargeURL: rechargeURL,
\t\t\tCreatedAt:   time.Now().UTC(),
\t\t})
\t\tcancel()
\t\tif err != nil {
\t\t\tslog.Error("failed to queue QQ low balance notification", "user_id", user.ID, "error", err)
\t\t}
\t}
`
const balanceWebsiteQQ = balanceWebsiteBase.replace(
  '\tnotificationEmailService *NotificationEmailService\n',
  '\tnotificationEmailService *NotificationEmailService\n\tqqNotificationRepo       BalanceNotifyQQRepository\n',
).replace(
  'func (s *BalanceNotifyService) canNotifyBalance',
  'func (s *BalanceNotifyService) SetBalanceNotifyQQRepository(repo BalanceNotifyQQRepository) {\n\ts.qqNotificationRepo = repo\n}\nfunc (s *BalanceNotifyService) canNotifyBalance',
).replace(
  '\ts.notificationEmailService = notificationEmailService\n}\n',
  '\ts.notificationEmailService = notificationEmailService\n}\n\n',
).replace(
  'user == nil || s.emailService == nil || s.settingRepo == nil',
  'user == nil || s.settingRepo == nil || (s.emailService == nil && s.qqNotificationRepo == nil)',
).replace(
  '\trecipients := s.collectBalanceNotifyRecipients(user)\n',
  '\trecipients := s.collectBalanceNotifyRecipients(user)\n' + balanceWebsiteQueue,
).replace(
  '\ts.sendBalanceLowEmails(ctx, recipients, user.ID, user.Username, user.Email, newBalance, threshold, siteName, rechargeURL)\n',
  '\tif s.emailService != nil {\n\t\ts.sendBalanceLowEmails(ctx, recipients, user.ID, user.Username, user.Email, newBalance, threshold, siteName, rechargeURL)\n\t}\n',
)
const upstreamBalanceQQ = balanceWebsiteQQ.replaceAll('rechargeURL)', 'rechargeURL, deductionKey)').replace(
  'rechargeURL string) {', 'rechargeURL, deductionKey string) {',
) + `
func (s *BalanceNotifyService) CheckBalanceAfterDeduction(ctx context.Context, user *User, oldBalance, cost float64) {
\ts.CheckBalanceAfterDeductionWithKey(ctx, user, oldBalance, cost, "")
}
func (s *BalanceNotifyService) CheckBalanceAfterDeductionWithKey(ctx context.Context, user *User, oldBalance, cost float64, deductionKey string) {
\tif s.durableBalanceNotifications != nil {
\t\treturn
\t}
\ts.dispatchBalanceLowEmail(ctx, user, oldBalance-cost, 5, "", deductionKey)
}
`

for (const crlf of [false, true]) {
  test('preserves already-carried QQ balance features and upstream deduction identity' + (crlf ? ' with CRLF' : ''), async (t) => {
    const f = await fixture(t, {
      baseFiles: { [balanceFile]: balanceWebsiteBase },
      alterSource: (source) => source.set(balanceFile, balanceWebsiteQQ),
    })
    const generated = crlf ? upstreamBalanceQQ.replaceAll('\n', '\r\n') : upstreamBalanceQQ
    await f.put(balanceFile, generated)

    f.run(); f.run('--check')

    assert.equal(await readFile(path.join(f.root, balanceFile), 'utf8'), generated)
    assert.match(await readFile(path.join(f.root, 'frontend/src/views/HomeView.vue'), 'utf8'), /QQ website home/)
    const before = await f.snapshot(); f.run(); assert.deepEqual(await f.snapshot(), before)
  })
}

test('rejects an additional source balance change instead of ignoring it', async (t) => {
  const f = await fixture(t, {
    baseFiles: { [balanceFile]: balanceWebsiteBase },
    alterSource: (source) => source.set(balanceFile, balanceWebsiteQQ.replace('threshold, siteName, rechargeURL)', 'threshold, siteName, rechargeURL, unknownKey)')),
  })
  await f.put(balanceFile, upstreamBalanceQQ)
  const before = await f.snapshot()

  assert.throws(() => f.run(), /Three-way merge conflict/)
  assert.deepEqual(await f.snapshot(), before)
})

test('requires every carried QQ balance feature before keeping the generated file', async (t) => {
  const f = await fixture(t, {
    baseFiles: { [balanceFile]: balanceWebsiteBase },
    alterSource: (source) => source.set(balanceFile, balanceWebsiteQQ),
  })
  await f.put(balanceFile, upstreamBalanceQQ.replace(balanceWebsiteQueue, ''))
  const before = await f.snapshot()

  assert.throws(() => f.run(), /Three-way merge conflict/)
  assert.deepEqual(await f.snapshot(), before)
})

test('lottery worker joins the background lifecycle exactly once', () => {
  const file = 'backend/cmd/server/wire_gen.go'
  const plugin = '\tpluginManager *service.PluginManager,\n'
  const cleanup = 'func provideCleanup(\n' + plugin + ') func() {\n'
  const base = '\tv := provideCleanup(client, pluginManager)\n' + cleanup + '\t\tparallelSteps := []cleanupStep{\n'
  const theirs = base.replace('pluginManager)', 'pluginManager, botLotteryService)')
    .replace(plugin, plugin + '\tbotLottery *service.BotLotteryService,\n') + [
      '\t\t\t{"BotLotteryService", func() error {',
      '\t\t\t\tif botLottery != nil {',
      '\t\t\t\t\tbotLottery.Stop()',
      '\t\t\t\t}',
      '\t\t\t\treturn nil',
      '\t\t\t}},',
      '',
    ].join('\n')
  const ours = '\tappLifecycle := provideAppLifecycle(client, pluginManager)\n' + cleanup +
    '\treturn provideAppLifecycle(\n\t\tpluginManager,\n\t).Cleanup\n}\n' +
    'func provideAppLifecycle(\n' + plugin + ') *AppLifecycle {\n\tbackgroundSteps := []cleanupStep{\n'
  const [updated, , remaining] = composeLotteryLifecycle(file, ours, base, theirs)
  assert.equal(remaining, base)
  assert.match(updated, /provideAppLifecycle\(client, pluginManager, botLotteryService\)/)
  assert.match(updated, /pluginManager,\n\t\tbotLottery,\n\t\)\.Cleanup/)
  assert.match(updated, /backgroundSteps := [\s\S]*botLottery\.Stop\(\)/)
  assert.equal(composeLotteryLifecycle(file, updated, base, theirs)[0], updated)
  assert.throws(() => composeLotteryLifecycle(file, ours, base, theirs + 'extra'), /Unexpected QQ lottery cleanup/)
  assert.throws(() => composeLotteryLifecycle(file, ours.replace('backgroundSteps', 'renamed'), base, theirs), /lifecycle anchor/)
})

test('independent 401 tests survive both passes of the website overlay', () => {
  const file = 'frontend/src/api/__tests__/client.spec.ts'
  const quota = ["    it.each(['OPENAI_QUOTA_UPSTREAM_ERROR', 'OPENAI_QUOTA_RESET_UPSTREAM_ERROR'])(", '    )', '']
  const home = ["    it.each([true, false])('preserves opt-in home navigation on anonymous 401: %s', async () => {})", '']
  const expected = [...quota, ...home].join('\n')
  for (const ours of [quota, [...quota, ...home]]) {
    assert.equal(composeSharedConflicts(file, conflict(ours, [], home), {}), expected)
  }
  assert.throws(() => composeSharedConflicts(file, conflict(quota, ['existing test'], home), {}), /Unexpected API client/)
})
