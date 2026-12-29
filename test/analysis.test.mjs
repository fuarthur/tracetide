import assert from 'node:assert/strict'
import { test } from 'node:test'
import { analyze, compare, traces } from '../dist/trace.mjs'

function sample(id, parentId, start, duration) {
  return { id, role: id, parentId, start, duration, status: 'ok' }
}

const fork = {
  duration: 100,
  spans: [
    sample('gateway', null, 0, 100),
    sample('catalog', 'gateway', 5, 60),
    sample('inventory', 'gateway', 12, 58),
    sample('read', 'inventory', 13, 50),
    sample('confirm', 'gateway', 85, 10),
  ],
}

test('the last branch to finish gates confirmation even if it ran for less time', () => {
  const result = analyze(fork)
  assert.deepEqual(result.path, ['gateway', 'inventory', 'read', 'confirm'])
  assert.deepEqual(result.branches, { catalog: 60, inventory: 58 })
  assert.equal(result.elapsed, 100)
  assert.equal(result.total, 278)
  assert.equal(result.overlap, 53)
  const [root, catalog, inventory, read, confirm] = result.rows
  assert.equal(root.self, 25)
  assert.equal(root.blocking, 32)
  assert.equal(catalog.self, 60)
  assert.equal(catalog.blocking, 0)
  assert.equal(inventory.blocking, 8)
  assert.equal(read.blocking, 50)
  assert.equal(confirm.blocking, 10)
  assert.equal(result.bottleneck.role, 'read')
})

test('input ordering is immaterial and input is not mutated', () => {
  const reversed = { ...fork, spans: [...fork.spans].reverse() }
  const before = structuredClone(reversed)
  assert.deepEqual(analyze(reversed), analyze(fork))
  assert.deepEqual(reversed, before)
})

test('nested concurrent branches do not inflate the elapsed time', () => {
  const nested = structuredClone(fork)
  nested.spans[1].duration = 72
  const result = analyze(nested)
  assert.equal(result.overlap, 58)
  assert.equal(result.rows[0].self, 18)
  assert.equal(result.bottleneck.role, 'catalog')
  assert.equal(result.rows.reduce((sum, row) => sum + row.blocking, 0), 100)
})

test('duration accounting is exact at microsecond boundaries', () => {
  const tiny = {
    duration: 0.123,
    spans: [
      sample('gateway', null, 0, 0.123),
      sample('catalog', 'gateway', 0.001, 0.119),
      sample('inventory', 'gateway', 0.011, 0.11),
    ],
  }
  const result = analyze(tiny)
  assert.equal(result.overlap, 0.109)
  assert.equal(result.rows[0].self, 0.003)
  assert.equal(result.rows[0].blocking, 0.013)
  assert.equal(result.bottleneck.end, 0.121)
})

test('recordings distinguish recovered errors, slow successes, and the deadline', () => {
  assert.deepEqual(traces.map(t => analyze(t).errors), [0, 3, 0, 5, 3])
  for (const trace of traces) {
    const analysis = analyze(trace)
    assert.equal(analysis.rows.length, trace.spans.length)
    assert.equal(analysis.rows.some(s => s.role === 'confirm'), trace.status === 201)
    assert.equal(analysis.rows.reduce((sum, row) => sum + Math.round(1000 * row.blocking), 0), Math.round(1000 * trace.duration))
    assert(analysis.rows.every(row => row.self >= 0 && row.blocking >= 0))
    assert.equal(analysis.bottleneck.onPath, true)
    assert.equal(analysis.rows[0].id, trace.spans[0].id)
  }
})

test('comparisons are signed and relative to the requested reference', () => {
  const [base, retry, , , short] = traces
  assert.deepEqual(compare(base), { delta: 0, percent: 0, catalog: 0, inventory: 0 })
  const difference = compare(short, retry)
  assert.equal(difference.delta, -compare(retry, short).delta)
  assert.equal(difference.percent, 100 * difference.delta / retry.duration)
  assert.equal(difference.inventory, -compare(retry, short).inventory)
})

test('equal finish times assign the blocking interval to the catalog once', () => {
  const tied = structuredClone(fork)
  tied.spans[1].duration = 65
  const result = analyze(tied)
  assert.deepEqual(result.path, ['gateway', 'catalog', 'confirm'])
  assert.equal(result.rows.find(row => row.role === 'inventory').blocking, 0)
  assert.equal(result.rows.reduce((sum, row) => sum + row.blocking, 0), result.elapsed)
})
