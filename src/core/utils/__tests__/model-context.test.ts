import { describe, expect, it } from 'vitest'
import { estimateRequestInput } from '../../agent-loop/finalization.js'
import { estimateModelHistoryTokens, modelMessageInput, modelRequestObservationMessage } from '../model-context.js'
import { estimateProviderRequestInput } from '../multimodal-context.js'
import { estimateTokens } from '../tokens.js'
import type { Message } from '../../agent-context/types.js'

describe('model request fields', () => {
  it('counts large tool arguments once while retaining raw replay evidence', () => {
    const args = { filePath: 'src/feature.ts', fileContent: 'export const feature = true\n'.repeat(8_000) }
    const toolCall = { id: 'write', name: 'write_file', args,
      _rawArgs: JSON.stringify(args), diagnosticPayload: 'private replay data '.repeat(8_000) }
    const message: Message = { role: 'assistant', content: '', toolCall }
    const projected: Message = { ...message, toolCall: { id: toolCall.id, name: toolCall.name, args } }
    expect(modelMessageInput(message).toolCall).toEqual(projected.toolCall)
    expect(estimateRequestInput([message], undefined, [])).toBe(estimateRequestInput([projected], undefined, []))
    expect(estimateRequestInput([{ ...projected, toolCall: { ...projected.toolCall!, args: {} } }], undefined, []))
      .toBeLessThan(estimateRequestInput([message], undefined, []) / 100)
    expect(message.toolCall).toBe(toolCall)
    expect(toolCall._rawArgs).toBe(JSON.stringify(args))
  })

  it('uses the provider request envelope and applies its safety margin once', () => {
    const messages: Message[] = [
      { role: 'user', content: 'Inspect the patch.', metadata: { outputPreview: 'not model input '.repeat(100) } },
      { role: 'assistant', content: '', toolCall: { id: 'read-1', name: 'read_file', args: { path: 'a.ts' } } },
      { role: 'tool', toolCallId: 'read-1', toolName: 'read_file', content: 'retained evidence' },
    ]
    const system = 'Retain the approved scope.'
    const tools = [{ name: 'read_file', description: 'Read a file.', parameters: { type: 'object' } }]
    const observation = { messages: messages.map(modelRequestObservationMessage), system, tools }
    expect(estimateRequestInput(messages, system, tools)).toBe(estimateProviderRequestInput(observation))
    expect(observation.messages[0]).not.toHaveProperty('metadata')
    expect(observation.messages[1].tool_calls).toEqual([{ id: 'read-1', type: 'function',
      function: { name: 'read_file', arguments: JSON.stringify({ path: 'a.ts' }) } }])
    expect(observation.messages[2]).toMatchObject({ role: 'tool', tool_call_id: 'read-1' })
    expect(estimateRequestInput(messages, system, tools, 'Fresh task state')).toBeGreaterThan(
      estimateRequestInput(messages, system, tools))
    expect(JSON.stringify(observation)).not.toContain('not model input')
  })
})
