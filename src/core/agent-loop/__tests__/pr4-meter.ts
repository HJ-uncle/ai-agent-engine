// One record per physical attempt. Input includes cache reads and writes.
export type Attempt = {
  mode: 'B' | 'D'; lane: 'main' | 'foreground' | 'background'; failed?: boolean
  headersMs?: number; firstTextMs?: number; elapsedMs: number
  input?: number; output?: number; read?: number; write?: number
  billed?: number; perMillion?: { input: number; output: number; read: number; write: number }
}
const known = (n?: number): n is number => n !== undefined && Number.isFinite(n) && n >= 0
function estimate(a: Attempt) {
  const { input, output, read, write, perMillion: p } = a
  if (!p || !known(input) || !known(output) || !known(read) || !known(write) || read + write > input || !Object.values(p).every(known)) return
  return ((input-read-write)*p.input + read*p.read + write*p.write + output*p.output)/1e6
}
function latency(values: (number | undefined)[]) {
  const x = values.filter(known).sort((a,b) => a-b)
  return { n:x.length, p50:x[Math.ceil(x.length*.5)-1] ?? null, p95:x[Math.ceil(x.length*.95)-1] ?? null }
}
// One currency per experiment. Never mix provider bills and price estimates.
export function summarizeAttempts(rows: Attempt[]) {
  const groups = new Map<string, Attempt[]>()
  for (const row of rows) for (const key of [row.mode, row.mode + ':' + row.lane]) {
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key)!.push(row)
  }
  return Object.fromEntries(Array.from(groups, ([key, a]) => {
    const sum = (pick: (r: Attempt) => number | undefined) => {
      const values = a.map(pick)
      return values.every(known) ? values.reduce((s,v) => s+v,0) : null
    }
    const input = sum(r => r.input), read = sum(r => known(r.input) && known(r.read) && r.read <= r.input ? r.read : undefined)
    const ok = a.filter(r => !r.failed)
    return [key, { requests:a.length, failed:a.length-ok.length, input, output:sum(r => r.output), read,
      cacheFraction:input && read !== null ? read/input : null, billed:sum(r => r.billed), estimated:sum(estimate),
      headers:latency(ok.map(r => r.headersMs)), firstText:latency(ok.map(r => r.firstTextMs)), full:latency(ok.map(r => r.elapsedMs)) }]
  }))
}
