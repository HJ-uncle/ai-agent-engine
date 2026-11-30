import { describe, expect, it } from 'vitest'
import { inspectionBody, inspectionFailure, inspectionPayload } from '../data-inspection.js'

describe('safe gateway inspection diagnostics', () => {
  it('does not classify prose, a quoted error inside a normal message, malformed or oversized SSE', () => {
    for (const value of [ '400 invalid temperature: DataInspectionFailed', '400 event:error\ndata:{"message":"DataInspectionFailed"}',
      'event:message\ndata:{"code":"DataInspectionFailed"}', 'event:error\ndata:{broken', `event:error\ndata:${' '.repeat(9000)}{"code":"DataInspectionFailed"}` ]) {
      expect(inspectionBody(value)).toBeUndefined()
    }
    expect(inspectionPayload({ code: 'BadRequest', message: 'Input data may contain inappropriate content.' })).toBeUndefined()
    expect(inspectionFailure(new Error('Example: 400 event:error\ndata:{"code":"DataInspectionFailed"}'))).toBeUndefined()
  })
  it('matches multiline JSON data and keeps ambiguous direction and arbitrary identifiers private', () => {
    const result=inspectionBody('400 event: error\r\ndata: {"request_id":"private/path",\r\ndata: "error":{"code":"DataInspectionFailed","message":"Input or output data may contain inappropriate content. PRIVATE"}}\r\n')
    expect(result).toMatchObject({ code:'DATA_INSPECTION_FAILED', retryable:false, direction:'unknown', providerRequestId:undefined })
    expect(String(result)).not.toMatch(/PRIVATE|private\/path|event:/)
  })
})
