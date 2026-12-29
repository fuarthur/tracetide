import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { traces } from '../dist/trace.mjs'
import { validate } from '../scripts/validate.mjs'

test('published recordings match the capture file exactly', () => {
  const stored = JSON.parse(readFileSync(new URL('../recordings/traces.json', import.meta.url)))
  validate(stored)
  assert.deepEqual(traces, stored)
})

for (const [problem, mutate] of Object.entries({
  'unexpected label': t => { t.label = 'someone else' },
  'unexpected resource': t => { t.resource = 'private' },
  'unknown attribute': t => { t.spans[0].attrs['http.url'] = 'private' },
  'missing parent': t => { t.spans[2].parentId = null },
  'duplicate span': t => { t.spans.push(t.spans[1]) },
  'unknown role': t => { t.spans[0].role = 'unknown' },
  'impossible timestamp': t => { t.spans[1].duration = t.duration + 1 },
  'missing server': t => { t.spans = t.spans.filter(s => s.role !== 'inventory.server.1') },
  'premature confirmation': t => { t.spans.find(s => s.role === 'confirm').start = t.spans.find(s => s.role === 'backoff').start },
  'lost 503': t => { t.spans.find(s => s.role === 'inventory.client.1').attrs['http.response.status_code'] = 200 },
  'wrong method': t => { t.spans[0].attrs['http.request.method'] = 'GET' },
  'wrong delay policy': t => { t.spans.find(s => s.role === 'backoff').attrs.retry_policy = 'service hint' },
  'invalid duration precision': t => { t.spans[1].duration += 0.0001 },
  'missing retry hint': t => { delete t.spans.find(s => s.role === 'inventory.server.1').attrs.retry_hint_ms },
})) {
  test('rejects ' + problem, () => {
    const changed = structuredClone(traces)
    mutate(changed[1])
    assert.throws(() => validate(changed), assert.AssertionError)
  })
}
