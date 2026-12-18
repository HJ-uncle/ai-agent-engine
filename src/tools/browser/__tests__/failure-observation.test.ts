import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentContext } from '../../../core/agent-context/index.js'
import { browserTools } from '../browser-tools.js'
import { browserBridge } from '../browser-bridge.js'
import { extractLightweightObservation } from '../failure-observation.js'

const ctx = { tenantId: 'test', sessionId: 'chat', modelName: 'gpt-4o' } as AgentContext
const getTool = (name: string) => browserTools.find(tool => tool.name === name)!

afterEach(() => {
  vi.restoreAllMocks()
})

describe('browser interaction failure lightweight observation (B03)', () => {
  it.each([
    ['browser_click', { tabId: 'tab-1', navigationId: 3, ref: 'e12' }, 'click', 'Element ref e12 not found'],
    ['browser_fill', { tabId: 'tab-1', navigationId: 3, selector: '#email', text: 'a@b.com' }, 'fill', 'Element selector matched 0 nodes'],
    ['browser_press_key', { tabId: 'tab-1', navigationId: 3, key: 'Enter' }, 'press_key', 'Input.dispatchKeyEvent timed out'],
    ['browser_scroll', { tabId: 'tab-1', navigationId: 3, deltaY: 400 }, 'scroll', '页面已经变化，请重新读取快照后操作'],
  ])('attaches lightweight observation on %s failure without retrying the interaction', async (toolName, args, expectedAction, error) => {
    const executeSpy = vi.spyOn(browserBridge, 'execute').mockImplementation(async (action) => {
      if (action === expectedAction) {
        return { success: false, output: 'null', error }
      }
      if (action === 'snapshot') {
        return {
          success: true,
          output: JSON.stringify({
            tab: {
              tabId: 'tab-1',
              navigationId: 4,
              url: 'https://example.com/checkout',
              title: 'Checkout - Example',
              loading: false,
              readyState: 'complete',
            },
            dialog: { type: 'confirm', message: 'Leave page?' },
            elements: [{ ref: 'e1', role: 'button', name: 'Huge list should not be copied' }],
            dataUrl: 'data:image/png;base64,AAAA',
          }),
        }
      }
      throw new Error(`Unexpected action: ${action}`)
    })

    const result = await getTool(toolName).execute(args, ctx)

    expect(result.success).toBe(false)
    expect(result.error).toBe(error)
    expect(executeSpy).toHaveBeenCalledTimes(2)
    expect(executeSpy).toHaveBeenNthCalledWith(1, expectedAction, args, ctx)
    expect(executeSpy).toHaveBeenNthCalledWith(2, 'snapshot', { tabId: 'tab-1' }, ctx)

    const payload = JSON.parse(result.output)
    expect(payload.success).toBe(false)
    expect(payload.error).toBe(error)
    expect(payload.observation).toMatchObject({
      url: 'https://example.com/checkout',
      title: 'Checkout - Example',
      navigationId: 4,
      loading: false,
      readyState: 'complete',
      hasDialog: true,
      dialogMessage: 'Leave page?',
    })
    expect(payload.observation.hint).toContain('browser_snapshot')
    expect(result.output).not.toContain('data:image/png')
    expect(result.output).not.toContain('Huge list should not be copied')
  })

  it('silently degrades without masking original error when snapshot fails or throws', async () => {
    const originalError = 'Element ref e9 is detached'
    vi.spyOn(browserBridge, 'execute').mockImplementation(async (action) => {
      if (action === 'click') return { success: false, output: 'null', error: originalError }
      if (action === 'snapshot') throw new Error('snapshot IPC timeout')
      return { success: false, output: 'null', error: 'unexpected' }
    })

    const result = await getTool('browser_click').execute({ tabId: 'tab-1', navigationId: 2, ref: 'e9' }, ctx)
    expect(result.success).toBe(false)
    expect(result.error).toBe(originalError)
    const payload = JSON.parse(result.output)
    expect(payload.error).toBe(originalError)
    expect(payload.observation).toBeUndefined()
  })

  it('skips observation for unobservable failures and non-interaction tools', async () => {
    const executeSpy = vi.spyOn(browserBridge, 'execute').mockResolvedValue({
      success: false,
      output: 'null',
      error: '浏览器标签已关闭，请重新打开',
    })

    const closedResult = await getTool('browser_click').execute({ tabId: 'tab-closed', navigationId: 1, ref: 'e1' }, ctx)
    expect(closedResult.success).toBe(false)
    expect(executeSpy).toHaveBeenCalledTimes(1)

    executeSpy.mockClear()
    executeSpy.mockResolvedValue({
      success: false,
      output: 'null',
      error: 'wait timed out',
    })
    const waitResult = await getTool('browser_wait').execute({ tabId: 'tab-1', selector: '#ready', timeoutMs: 100 }, ctx)
    expect(waitResult.success).toBe(false)
    expect(executeSpy).toHaveBeenCalledTimes(1)
  })

  it('returns undefined when snapshot payload has no lightweight observation fields or invalid JSON', () => {
    expect(extractLightweightObservation('not-json')).toBeUndefined()
    expect(extractLightweightObservation(JSON.stringify({ elements: [] }))).toBeUndefined()
  })
})
