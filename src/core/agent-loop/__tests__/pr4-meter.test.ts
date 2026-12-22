import { it, expect } from 'vitest'
import { summarizeAttempts, type Attempt } from './pr4-meter.js'

const row: Attempt = { mode:'D', lane:'main', input:100, read:80, write:10, output:10, elapsedMs:200, headersMs:60, firstTextMs:90,
  perMillion:{ input:2, read:1, write:3, output:4 } }
it('weights hits by input, separates lanes and does not double count reads or writes', () => {
  const report = summarizeAttempts([row, {...row, lane:'background', input:300, read:0, firstTextMs:undefined}])
  expect(report.D.cacheFraction).toBe(.2)
  expect(report['D:main'].estimated).toBeCloseTo(.00017,8)
  expect(report.D.billed).toBeNull()
  expect(report.D.firstText).toEqual({ n:1,p50:90,p95:90 })
})
it('counts failed attempts, preserves unknown usage, separates controls', () => {
  const report = summarizeAttempts([row,{...row, failed:true, read:undefined},{...row, mode:'B', billed:0}])
  expect(report.D).toMatchObject({requests:2,failed:1,cacheFraction:null,estimated:null,full:{n:1}})
  expect(report.B).toMatchObject({requests:1,billed:0,cacheFraction:.8})
})
