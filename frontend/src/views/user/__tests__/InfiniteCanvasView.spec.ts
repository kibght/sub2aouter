import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import InfiniteCanvasView from '../InfiniteCanvasView.vue'
import { CANVAS_CONFIGURED_MESSAGE, CANVAS_INIT_MESSAGE, CANVAS_READY_MESSAGE } from '@/features/infiniteCanvas/bridge'

declare const jsdom: { reconfigure: (options: { url: string }) => void }

const { listKeys, showError, publicSettings, fetchAgentConfig, writeClipboard } = vi.hoisted(() => ({
  listKeys: vi.fn(),
  showError: vi.fn(),
  publicSettings: { api_base_url: 'https://api.kinght.top' },
  fetchAgentConfig: vi.fn(),
  writeClipboard: vi.fn(),
}))

vi.mock('@/api/keys', () => ({
  keysAPI: { list: listKeys },
}))

vi.mock('@/stores/app', () => ({
  useAppStore: () => ({ showError, cachedPublicSettings: publicSettings }),
}))

vi.mock('@/i18n', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/i18n')>()
  return { ...actual, getLocale: () => 'zh' }
})

vi.mock('vue-i18n', async () => {
  const actual = await vi.importActual<typeof import('vue-i18n')>('vue-i18n')
  return {
    ...actual,
    useI18n: () => ({ t: (key: string) => key }),
  }
})

const activeKey = {
  id: 7,
  user_id: 1,
  key: 'sk-canvas-secret',
  name: 'Canvas key',
  group_id: null,
  status: 'active',
  ip_whitelist: [],
  ip_blacklist: [],
  last_used_at: null,
  last_used_ip: null,
  quota: 0,
  quota_used: 0,
  expires_at: null,
  created_at: '2026-08-03T00:00:00Z',
  updated_at: '2026-08-03T00:00:00Z',
  current_concurrency: 0,
  rate_limit_5h: 0,
  rate_limit_1d: 0,
  rate_limit_7d: 0,
  usage_5h: 0,
  usage_1d: 0,
  usage_7d: 0,
  window_5h_start: null,
  window_1d_start: null,
  window_7d_start: null,
  reset_5h_at: null,
  reset_1d_at: null,
  reset_7d_at: null,
}

describe.each(['https://api.kinght.top', 'https://api.aouter.top'])('InfiniteCanvasView (%s)', (origin) => {
  beforeEach(() => {
    jsdom.reconfigure({ url: `${origin}/workspace/canvas` })
    vi.clearAllMocks()
    localStorage.clear()
    publicSettings.api_base_url = 'https://api.kinght.top'
    fetchAgentConfig.mockRejectedValue(new TypeError('Agent unavailable'))
    vi.stubGlobal('fetch', fetchAgentConfig)
    writeClipboard.mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeClipboard },
    })
    listKeys.mockResolvedValue({ items: [activeKey], total: 1, page: 1, page_size: 100, pages: 1 })
  })

  it('provides first-stage Codex Agent guidance and reports a local Agent check failure', async () => {
    const wrapper = mount(InfiniteCanvasView, {
      global: {
        stubs: {
          AppLayout: { template: '<div><slot /></div>' },
          RouterLink: { template: '<a><slot /></a>' },
          Icon: true,
        },
      },
    })
    await flushPromises()

    expect(fetchAgentConfig).not.toHaveBeenCalled()
    const iframe = wrapper.get('iframe').element as HTMLIFrameElement
    const targetWindow = { postMessage: vi.fn() } as unknown as Window
    Object.defineProperty(iframe, 'contentWindow', { value: targetWindow })
    window.dispatchEvent(new MessageEvent('message', {
      origin: window.location.origin,
      source: iframe.contentWindow,
      data: { type: CANVAS_READY_MESSAGE, version: 1 },
    }))
    await flushPromises()

    expect(fetchAgentConfig).toHaveBeenCalledWith(
      'http://127.0.0.1:17371/config',
      expect.objectContaining({ credentials: 'omit', cache: 'no-store' }),
    )

    await wrapper.get('[data-test="codex-agent-toggle"]').trigger('click')
    const card = wrapper.get('[data-test="codex-agent-card"]')
    const link = card.get('[data-test="codex-agent-entry"]')

    expect(card.text()).toContain('infiniteCanvas.connectCodex')
    expect(card.text()).toContain('npx -y @basketikun/canvas-agent')
    expect(card.text()).toContain('infiniteCanvas.downloadStartAgent')
    expect(link.attributes('href')).toBe(`${window.location.origin}/canvas-app/canvas?mode=new`)
    expect(link.attributes('href')).not.toMatch(/token|api[_-]?key|secret/i)

    await card.get('[data-test="codex-agent-copy"]').trigger('click')
    expect(writeClipboard).toHaveBeenCalledWith('npx -y @basketikun/canvas-agent')
  })

  it('hides the legacy CLI guide and avoids localhost probes for Canvas v1', async () => {
    const wrapper = mount(InfiniteCanvasView, {
      global: {
        stubs: {
          AppLayout: { template: '<div><slot /></div>' },
          RouterLink: { template: '<a><slot /></a>' },
          Icon: true,
        },
      },
    })
    await flushPromises()
    expect(wrapper.find('[data-test="codex-agent-toggle"]').exists()).toBe(false)
    const iframe = wrapper.get('iframe').element as HTMLIFrameElement
    const targetWindow = { postMessage: vi.fn() } as unknown as Window
    Object.defineProperty(iframe, 'contentWindow', { value: targetWindow })
    window.dispatchEvent(new MessageEvent('message', {
      origin: window.location.origin,
      source: iframe.contentWindow,
      data: { type: CANVAS_READY_MESSAGE, version: 1, capabilities: { legacyAgent: false } },
    }))
    await flushPromises()
    expect(wrapper.find('[data-test="codex-agent-toggle"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="codex-agent-card"]').exists()).toBe(false)
    expect(targetWindow.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: CANVAS_INIT_MESSAGE }), window.location.origin)
    expect(fetchAgentConfig).not.toHaveBeenCalled()
  })

  it('opens the Infinite Canvas home page in a new window', async () => {
    const openWindow = vi.spyOn(window, 'open').mockReturnValue(null)
    const wrapper = mount(InfiniteCanvasView, {
      global: {
        stubs: {
          AppLayout: { template: '<div><slot /></div>' },
          RouterLink: { template: '<a><slot /></a>' },
          Icon: true,
        },
      },
    })
    await flushPromises()

    const openButton = wrapper
      .findAll('button')
      .find((button) => button.text().includes('infiniteCanvas.openStandalone'))
    expect(openButton).toBeDefined()

    await openButton!.trigger('click')

    expect(openWindow).toHaveBeenCalledWith(
      `${window.location.origin}/canvas-app/canvas?mode=new`,
      'sub2-infinite-canvas',
    )
    openWindow.mockRestore()
  })

  it('hands the API key to a standalone window after its trusted ready event', async () => {
    const targetWindow = { postMessage: vi.fn(), closed: false } as unknown as Window
    const openWindow = vi.spyOn(window, 'open').mockReturnValue(targetWindow)
    const wrapper = mount(InfiniteCanvasView, {
      global: {
        stubs: {
          AppLayout: { template: '<div><slot /></div>' },
          RouterLink: { template: '<a><slot /></a>' },
          Icon: true,
        },
      },
    })
    await flushPromises()

    const openButton = wrapper
      .findAll('button')
      .find((button) => button.text().includes('infiniteCanvas.openStandalone'))
    expect(openButton).toBeDefined()
    await openButton!.trigger('click')
    vi.mocked(targetWindow.postMessage).mockClear()

    window.dispatchEvent(
      new MessageEvent('message', {
        origin: window.location.origin,
        source: targetWindow,
        data: { type: CANVAS_READY_MESSAGE, version: 1 },
      }),
    )

    expect(targetWindow.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: CANVAS_INIT_MESSAGE,
        payload: expect.objectContaining({
          apiKey: 'sk-canvas-secret',
          baseUrl: `${origin}/v1`,
        }),
      }),
      window.location.origin,
    )

    const foreignWindow = { postMessage: vi.fn(), closed: false } as unknown as Window
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: window.location.origin,
        source: foreignWindow,
        data: { type: CANVAS_READY_MESSAGE, version: 1 },
      }),
    )
    expect(foreignWindow.postMessage).not.toHaveBeenCalled()
    openWindow.mockRestore()
  })

  it('keeps the AppLayout-to-iframe height chain shrinkable on desktop and mobile', async () => {
    const [viewSource, layoutSource] = await Promise.all([
      readFile(resolve('src/views/user/InfiniteCanvasView.vue'), 'utf8'),
      readFile(resolve('src/components/layout/AppLayout.vue'), 'utf8'),
    ])

    expect(viewSource).toContain('<AppLayout full-height>')
    expect(viewSource).toContain('flex: 1 1 auto;')
    expect(viewSource).toContain('min-height: 0;')
    expect(viewSource).not.toContain('min-height: 34rem;')
    expect(layoutSource).toContain('app-content--full-height')
    expect(layoutSource).toContain('app-shell--full-height')
  })

  it('never places the API key in the iframe URL and sends it only after a trusted ready event', async () => {
    const wrapper = mount(InfiniteCanvasView, {
      global: {
        stubs: {
          AppLayout: { template: '<div><slot /></div>' },
          RouterLink: { template: '<a><slot /></a>' },
          Icon: true,
        },
      },
    })
    await flushPromises()

    const iframe = wrapper.get('iframe')
    expect(iframe.attributes('src')).toBe('/canvas-app/')
    expect(iframe.attributes('src')).not.toContain('sk-canvas-secret')

    const targetWindow = { postMessage: vi.fn() } as unknown as Window
    Object.defineProperty(iframe.element, 'contentWindow', { value: targetWindow })
    const postMessage = vi.mocked(targetWindow.postMessage)

    window.dispatchEvent(
      new MessageEvent('message', {
        origin: window.location.origin,
        source: targetWindow,
        data: { type: CANVAS_READY_MESSAGE, version: 1 },
      })
    )

    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: CANVAS_INIT_MESSAGE,
        payload: expect.objectContaining({
          apiKey: 'sk-canvas-secret',
          baseUrl: `${origin}/v1`,
          locale: 'zh-CN',
        }),
      }),
      window.location.origin
    )
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: window.location.origin,
        source: targetWindow,
        data: { type: CANVAS_CONFIGURED_MESSAGE, version: 1 },
      })
    )
    await nextTick()
    expect(wrapper.text()).toContain('infiniteCanvas.statusReady')

    await iframe.trigger('load')
    await nextTick()
    expect(wrapper.text()).toContain('infiniteCanvas.statusReady')
  })

})
