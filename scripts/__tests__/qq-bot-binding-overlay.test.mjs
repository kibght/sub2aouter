import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const scriptPath = fileURLToPath(new URL('../apply-qq-bot-binding.mjs', import.meta.url))
const balanceFile = 'backend/internal/service/balance_notify_service.go'
const markerFile = 'backend/internal/repository/balance_notify_qq_repo.go'
const handlerWireFile = 'backend/internal/handler/wire.go'
const injectorFile = 'backend/cmd/server/wire_gen.go'
const legacySend = '\ts.sendBalanceLowEmails(recipients, user.ID, user.Username, user.Email, newBalance, threshold, siteName, rechargeURL)\n'
const directSend = (extra = '') => legacySend.replace('(recipients,', '(ctx, recipients,').replace('rechargeURL)', `rechargeURL${extra})`)
const baseBalance = [
  'package service',
  '',
  'type BalanceNotifyService struct {',
  '\tnotificationEmailService *NotificationEmailService',
  '}',
  '',
  'func (s *BalanceNotifyService) SetNotificationEmailService(notificationEmailService *NotificationEmailService) {',
  '\ts.notificationEmailService = notificationEmailService',
  '}',
  '',
  'func (s *BalanceNotifyService) canNotifyBalance(user *User) bool {',
  '\tif user == nil || s.emailService == nil || s.settingRepo == nil {',
  '\t\treturn false',
  '\t}',
  '\treturn user.BalanceNotifyEnabled',
  '}',
  '',
  'func (s *BalanceNotifyService) dispatchBalanceLowEmail(ctx context.Context, user *User, newBalance, threshold float64, rechargeURL string) {',
  '\tsiteName := s.getSiteName(ctx)',
  '\trecipients := s.collectBalanceNotifyRecipients(user)',
  legacySend.trimEnd(),
  '}',
  '',
].join('\n')

async function fixture(t, extra = '', wiring = null) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'qq-balance-overlay-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: 'pipe' })
  const put = async (file, contents) => {
    const target = path.join(root, file)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, contents)
  }
  git('init', '-q')
  git('config', 'user.name', 'QQ Overlay Test')
  git('config', 'user.email', 'qq-overlay@example.invalid')
  git('config', 'core.autocrlf', 'false')
  await put(balanceFile, baseBalance)
  await put(injectorFile, wiring ? injectorSource(false, false) : 'package main\nfunc initialize() { service.ProvideSettingService(scopedAdminKeyRepository, settingRepository, groupRepository, proxyRepository, configConfig) }\n')
  if (wiring) await put(handlerWireFile, handlerSource(false, false, { ...wiring, direct: true }))
  git('add', '.')
  git('commit', '-qm', 'legacy binding base')
  const base = git('rev-parse', 'HEAD').trim()
  await put(balanceFile, baseBalance.replace(legacySend, '\tif s.emailService != nil {\n\t' + legacySend + '\t}\n'))
  await put(markerFile, 'package repository\n// QQ balance repository marker\n')
  if (wiring) {
    await put(injectorFile, injectorSource(false, true))
    await put(handlerWireFile, handlerSource(false, true, wiring))
  }
  git('add', '.')
  git('commit', '-qm', 'QQ balance overlay')
  git('branch', 'qq-overlay')
  git('checkout', '--detach', '-q', base)
  const upstream = baseBalance.replace(
    '\tnotificationEmailService *NotificationEmailService\n',
    '\tnotificationEmailService *NotificationEmailService\n\tusageNotifications       *usageNotificationWorker\n',
  ).replace('rechargeURL string) {', `rechargeURL${extra} string) {`).replace(legacySend, directSend(extra))
  await put(balanceFile, upstream)
  if (wiring) {
    await put(injectorFile, injectorSource(wiring.checkIn, false, wiring.invalid === 'injector'))
    await put(handlerWireFile, handlerSource(wiring.checkIn, false, { ...wiring, upstream: true }))
  }
  git('add', '.')
  git('commit', '-qm', 'upstream bounded notification changes')
  const run = (...args) => spawnSync(process.execPath, [scriptPath, '--root', root, '--ref', 'qq-overlay', ...args], {
    encoding: 'utf8',
    windowsHide: true,
  })
  return { root, run, upstream }
}

for (const extra of ['', ', deductionKey']) {
  test('QQ overlay preserves bounded balance email delivery' + (extra ? ' and the deduction dedup key' : ''), async (t) => {
    const f = await fixture(t, extra)

    const result = f.run()

    assert.equal(result.status, 0, result.stderr)
    const source = await readFile(path.join(f.root, balanceFile), 'utf8')
    assert.ok(source.includes('\tusageNotifications       *usageNotificationWorker\n'))
    assert.ok(source.includes(`rechargeURL${extra} string) {`))
    assert.ok(source.includes('\tif s.emailService != nil {\n\t' + directSend(extra) + '\t}\n'))
    assert.ok(source.includes('s.qqNotificationRepo.EnqueueBalanceLow(queueCtx, user.ID, BalanceLowQQAlert{'))
    assert.ok(source.includes('(s.emailService == nil && s.qqNotificationRepo == nil)'))
    assert.equal((source.match(/EnqueueBalanceLow/g) || []).length, 1)
    assert.equal((source.match(/s\.sendBalanceLowEmails\(/g) || []).length, 1)
    assert.equal((await readFile(path.join(f.root, markerFile), 'utf8')).includes('QQ balance repository marker'), true)
    assert.equal(f.run('--check').status, 0)
    assert.equal(f.run().status, 0)
    assert.equal(await readFile(path.join(f.root, balanceFile), 'utf8'), source)
  })
}

test('QQ overlay rejects an unknown balance email call signature', async (t) => {
  const f = await fixture(t, ', unsupportedKey')

  const result = f.run()

  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /unsupported balance notification email guard wiring/)
  assert.equal(await readFile(path.join(f.root, balanceFile), 'utf8'), f.upstream)
})

function handlerSource(checkIn, qq, { direct = false, newline = '\n', invalid, upstream = false } = {}) {
  const lines = [
    '\uFEFFpackage handler',
    '',
    '// ProvideBotHandler 创建机器人接口处理器。',
    'func ProvideBotHandler(',
    '\tbindings *service.BotBindingService,',
    ...(checkIn ? ['\tcheckIn *service.BotCheckInService,'] : []),
    '\tusage *service.UsageService,',
    '\tapiKeys *service.APIKeyService,',
    '\tusers *service.UserService,',
    ...(qq ? ['\tqqBalanceNotifyRepo service.BalanceNotifyQQRepository,'] : []),
    ') *BotHandler {',
    ...(direct ? ['\treturn NewBotHandler(bindings, usage, apiKeys, users)'] : [
      '\th := NewBotHandler(bindings, usage, apiKeys, users)',
      ...(checkIn ? ['\th.SetCheckInService(checkIn)'] : []),
      ...(upstream && invalid === 'handler' ? ['\th.SetUnknownService(unknown)'] : []),
      ...(qq ? ['\th.SetBalanceNotifyQQRepository(qqBalanceNotifyRepo)'] : []),
      '\treturn h',
    ]),
    '}',
    '',
    ...(upstream ? ['// Preserve the newer upstream provider.', 'func ProvideOtherHandler() {}', ''] : []),
  ]
  return lines.join(newline)
}

function injectorSource(checkIn, qq, invalid = false) {
  return [
    'package main',
    'func initialize() {',
    '\tsettingService := service.ProvideSettingService(scopedAdminKeyRepository, settingRepository, groupRepository, proxyRepository, configConfig)',
    ...(qq ? ['\tbalanceNotifyQQRepository := repository.NewBalanceNotifyQQRepository(db)'] : []),
    qq
      ? '\tuserService := service.ProvideUserService(userRepository, settingRepository, apiKeyAuthCacheInvalidator, billingCache, balanceNotifyQQRepository)'
      : '\tuserService := service.NewUserService(userRepository, settingRepository, apiKeyAuthCacheInvalidator, billingCache)',
    `\tbalanceNotifyService := service.ProvideBalanceNotifyService(emailService, settingRepository, accountRepository, notificationEmailService${qq ? ', balanceNotifyQQRepository' : ''})`,
    ...(checkIn ? ['\tbotCheckInService := service.NewBotCheckInService(botCheckInRepository, settingService, billingCacheService, apiKeyAuthCacheInvalidator)'] : []),
    `\tbotHandler := handler.ProvideBotHandler(botBindingService, ${invalid ? 'unknownService, ' : checkIn ? 'botCheckInService, ' : ''}usageService, apiKeyService, userService${qq ? ', balanceNotifyQQRepository' : ''})`,
    '}',
    '',
  ].join('\n')
}

for (const checkIn of [false, true]) {
  for (const newline of ['\n', '\r\n']) {
    test(`QQ overlay preserves ${checkIn ? 'existing check-in' : 'legacy'} handler wiring and ${newline === '\n' ? 'LF' : 'CRLF'} encoding`, async (t) => {
      const f = await fixture(t, '', { checkIn, newline })

      const result = f.run()

      assert.equal(result.status, 0, result.stderr)
      const handler = await readFile(path.join(f.root, handlerWireFile), 'utf8')
      const injector = await readFile(path.join(f.root, injectorFile), 'utf8')
      assert.equal(handler, handlerSource(checkIn, true, { newline, upstream: true }))
      assert.equal(injector, injectorSource(checkIn, true))
      assert.equal((handler.match(/h\.SetBalanceNotifyQQRepository\(/g) || []).length, 1)
      assert.equal((handler.match(/h\.SetCheckInService\(/g) || []).length, checkIn ? 1 : 0)
      assert.equal(f.run('--check').status, 0)
      assert.equal(f.run().status, 0)
      assert.equal(await readFile(path.join(f.root, handlerWireFile), 'utf8'), handler)
      assert.equal(await readFile(path.join(f.root, injectorFile), 'utf8'), injector)
    })
  }
}

for (const invalid of ['handler', 'injector']) {
  test(`QQ overlay rejects unknown ${invalid} wiring`, async (t) => {
    const f = await fixture(t, '', { checkIn: true, invalid })

    const result = f.run()

    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /unsupported bot handler wiring/)
    const file = invalid === 'handler' ? handlerWireFile : injectorFile
    const expected = invalid === 'handler'
      ? handlerSource(true, false, { invalid, upstream: true })
      : injectorSource(true, false, true)
    assert.equal(await readFile(path.join(f.root, file), 'utf8'), expected)
  })
}
