import assert from 'node:assert/strict'
import { analyze } from '../engine/analysis.mjs'

const labels = {
  healthy: 'Healthy hold',
  retry: 'Inventory retry',
  catalog: 'Slow catalog',
  timeout: 'Inventory timeout',
  mitigated: 'Shorter retry',
}
const tick = ms => Math.round(ms * 1000)

function layout(id) {
  const retry = id === 'retry' || id === 'mitigated'
  const timeout = id === 'timeout'
  const specs = new Map()
  function span(role, parent, name, service, kind, code, extra = {}) {
    const attrs = kind === 'internal' ? extra : {
      'http.request.method': name.split(' ')[0],
      'http.response.status_code': code,
      ...extra,
    }
    const status = code >= 400 ? 'error' : 'ok'
    specs.set(role, { parent, name, service, kind, status, attrs })
  }
  span('gateway', null, 'POST /holds', 'gateway', 'server', timeout ? 504 : 201)
  for (const service of ['inventory', 'catalog']) {
    const inventory = service === 'inventory'
    span(service, 'gateway', 'Check ' + service, 'gateway', 'internal', inventory && timeout ? 504 : 200)
    for (let attempt = 1; attempt <= (inventory && retry ? 2 : 1); attempt++) {
      const suffix = inventory ? '.' + attempt : ''
      const client = service + '.client' + suffix
      const server = service + '.server' + suffix
      const code = !inventory ? 200 : timeout ? 504 : retry && attempt === 1 ? 503 : 200
      const hint = code === 503 ? { retry_hint_ms: 20 } : {}
      const work = inventory ? 'Check shelf' : 'Read catalog'
      const delay = inventory ? (code === 503 ? 8 : 28) : (id === 'catalog' ? 330 : 80)
      const timing = code === 504 ? { deadline_ms: 300 } : { delay_ms: delay }
      span(client, service, 'GET /' + service, 'gateway', 'client', code, { attempt })
      span(server, client, 'GET /' + service, service, 'server', code, { attempt, ...hint })
      span(service + '.read' + suffix, server, work, service, 'internal', code, timing)
    }
  }
  if (retry) {
    const plan = id === 'retry'
      ? { delay_ms: 240, retry_policy: 'fixed' }
      : { delay_ms: 20, retry_policy: 'service hint' }
    span('backoff', 'inventory', 'Retry backoff', 'gateway', 'internal', 200, plan)
  }
  if (!timeout) span('confirm', 'gateway', 'Confirm hold', 'gateway', 'internal', 201, { delay_ms: 10 })
  return specs
}

function checkTiming(trace) {
  const analysis = analyze(trace)
  const rows = new Map(analysis.rows.map(row => [row.role, row]))
  const byId = new Map(analysis.rows.map(row => [row.id, row]))
  const end = new Map()
  for (const row of analysis.rows) {
    if (!row.parentId) continue
    const parent = byId.get(row.parentId)
    assert(row.start >= parent.start && row.end <= parent.end, 'Span escapes parent')
    const previous = end.get(row.parentId) ?? 0
    const lookup = row.role === 'inventory' || row.role === 'catalog'
    if (!lookup) assert(previous <= row.start, 'Unexpected parallel activity')
    end.set(row.parentId, Math.max(row.end, previous))
  }
  if (rows.has('backoff')) {
    assert(rows.get('inventory.client.1').end <= rows.get('backoff').start)
    assert(rows.get('backoff').end <= rows.get('inventory.client.2').start)
  }
  if (rows.has('confirm')) {
    assert(rows.get('confirm').start >= Math.max(rows.get('catalog').end, rows.get('inventory').end))
  }
  assert(analysis.overlap > 0, 'No parallel work')
  assert.equal(analysis.rows.reduce((us, s) => us + tick(s.blocking), 0), tick(trace.duration))
}

export function validate(traces) {
  assert.deepEqual(traces.map(trace => trace.id), Object.keys(labels))
  assert.equal(new Set(traces.map(t => t.traceId)).size, traces.length)
  for (const {id, label, traceId, duration, status, spans, ...unknown} of traces) {
    assert.deepEqual(unknown, {})
    assert.match(traceId, /^[a-f0-9]{32}$/)
    assert.equal(label, labels[id])
    assert.equal(status, id === 'timeout' ? 504 : 201)
    const byRole = new Map(spans.map(span => [span.role, span]))
    const expected = layout(id)
    assert.equal(byRole.size, spans.length)
    assert.equal(new Set(spans.map(s => s.id)).size, spans.length)
    assert.deepEqual(new Set(byRole.keys()), new Set(expected.keys()))
    const root = byRole.get('gateway')
    assert.equal(root.start, 0)
    assert.equal(root.duration, duration)
    for (const {id: spanId, parentId, role, start, duration: length, ...recorded} of spans) {
      assert.match(spanId, /^[a-f0-9]{16}$/)
      assert(Number.isFinite(start) && start >= 0 && tick(start) / 1000 === start)
      assert(Number.isFinite(length) && length > 0 && tick(length) / 1000 === length)
      const {parent, ...spec} = expected.get(role)
      assert.equal(parentId, parent ? byRole.get(parent).id : null)
      assert.deepEqual(recorded, spec)
    }
    checkTiming({ spans, duration })
  }
}
