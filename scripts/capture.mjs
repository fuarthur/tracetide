import { execFileSync } from 'node:child_process'
import { writeFileSync, renameSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { analyze } from '../engine/analysis.mjs'
import { validate } from './validate.mjs'

process.chdir(fileURLToPath(new URL('..', import.meta.url)))
const mode = process.argv[2]
if (process.argv.length !== 3 || !['--save', '--measure', '--check'].includes(mode)) {
  throw new Error('Use --check to verify, --measure to repeat, or --save to replace the recordings')
}

function capture() {
  const data = execFileSync('go', ['run', './cmd/capture'], { encoding: 'utf8' })
  const traces = JSON.parse(data)
  validate(traces)
  return traces
}

function save(traces) {
  const folder = mkdtempSync(join('recordings', '.pending-'))
  const file = join(folder, 'traces.json')
  try {
    writeFileSync(file, JSON.stringify(traces, null, 2) + '\n')
    renameSync(file, 'recordings/traces.json')
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

function summary(values) {
  const sorted = [...values].sort((a, b) => a - b)
  return { min: sorted[0], median: sorted[Math.floor(values.length / 2)], max: sorted.at(-1) }
}

function measure() {
  const pairs = []
  for (let round = 0; round < 5; round++) {
    const traces = capture()
    for (const trace of traces.filter(t => ['retry', 'mitigated'].includes(t.id))) {
      const timing = analyze(trace)
      pairs.push({
        round: round + 1,
        scenario: trace.id,
        status: trace.status,
        elapsedMs: trace.duration,
        backoffMs: timing.rows.find(span => span.role === 'backoff').duration,
        overlapMs: timing.overlap,
        blockingStep: timing.bottleneck.name,
      })
    }
  }
  console.table(pairs)
  for (const scenario of ['retry', 'mitigated']) {
    const requests = pairs.filter(r => r.scenario === scenario)
    console.log(scenario, {
      requests: requests.length,
      elapsedMs: summary(requests.map(r => r.elapsedMs)),
      backoffMs: summary(requests.map(r => r.backoffMs)),
    })
  }
  console.log('Injected delays in local HTTP fixtures. Each request includes both calls and the final confirmation.')
}

if (mode === '--measure') {
  measure()
} else {
  const traces = capture()
  if (mode === '--save') save(traces)
  for (const t of traces) console.log(t.id, 'HTTP', t.status, t.spans.length, 'spans', t.duration, 'ms')
}
