import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { extname, join } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright'
import { traces } from '../dist/trace.mjs'

const contentTypes = {
  '.html': 'text/html', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.mjs': 'text/javascript', '.js': 'text/javascript', '.woff2': 'font/woff2',
}

function fileserver() {
  const files = new Map()
  for (const name of readdirSync('dist', { recursive: true })) {
    const path = join('dist', name)
    if (statSync(path).isFile()) files.set('/tracetide/' + name.replaceAll('\\', '/'), path)
  }
  return createServer((req, res) => {
    const path = files.get(req.url === '/tracetide/' ? '/tracetide/index.html' : req.url)
    if (!path) return res.writeHead(404).end()
    res.setHeader('Content-Type', contentTypes[extname(path)] ?? 'text/plain')
    res.end(readFileSync(path))
  })
}

async function audit(page) {
  await page.addScriptTag({ path: createRequire(import.meta.url).resolve('axe-core/axe.min.js') })
  const issues = await page.evaluate(async () => {
    const audit = await window.axe.run(document, {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
    })
    return audit.violations.map(v => [v.id, v.nodes.map(n => n.target.join(' '))])
  })
  assert.deepEqual(issues, [])
}

for (const width of [320, 1280]) {
  test('inspect, diagnose, compare and download at ' + width + 'px', async t => {
    const server = fileserver()
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => server.close())
    const url = 'http://127.0.0.1:' + server.address().port + '/tracetide/'
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
    t.after(() => browser.close())
    const page = await browser.newPage({ viewport: { width, height: 800 }, reducedMotion: 'reduce' })
    page.setDefaultTimeout(5000)
    const errors = []
    page.on('pageerror', err => errors.push(err.message))
    page.on('response', response => {
      if (!response.ok() || !response.url().startsWith(url)) errors.push(response.url())
    })
    await page.goto(url)
    await page.waitForSelector('#lab')
    assert.equal(await page.locator('#cases button').count(), traces.length)
    assert.equal(await page.getAttribute('#retry', 'aria-pressed'), 'true')
    assert.equal(await page.getAttribute('nav a', 'href'), 'https://github.com/fuarthur/tracetide')
    const checkWidth = async () => assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
    await checkWidth()
    await audit(page)

    await page.click('[data-role="backoff"]')
    assert.match(await page.innerText('#selection'), /240/)
    await page.click('#expand')
    assert.equal(await page.locator('[data-role]').count(), traces[1].spans.length)
    await page.click('#timeout')
    assert.match(await page.innerText('#outcome'), /504/)
    assert(await page.locator('#selection').isHidden())
    assert.equal(await page.locator('[data-role="confirm"]').count(), 0)
    await checkWidth()

    await page.click('#catalog')
    await page.click('[data-answer="inventory"]')
    assert(await page.locator('#result .wrong').isVisible())
    await page.click('[data-answer="catalog"]')
    assert(await page.locator('#result .correct').isVisible())
    await page.click('#retry')
    await page.click('[data-answer="inventory"]')
    await page.click('#result .next')
    assert.equal(await page.getAttribute('#mitigated', 'aria-pressed'), 'true')
    assert.equal(await page.inputValue('#reference'), 'retry')
    await page.selectOption('#reference', 'healthy')
    assert.equal(await page.inputValue('#reference'), 'healthy')
    await page.click('#scrubber')
    assert(Number(await page.inputValue('#scrubber')) < 1000)
    await page.click('#reset')
    assert.equal(await page.inputValue('#scrubber'), '1000')
    assert.equal(await page.getAttribute('#retry', 'aria-pressed'), 'true')
    assert.equal(await page.getAttribute('#expand', 'aria-pressed'), 'false')
    await page.click('#guide')
    assert(await page.locator('#help').isVisible())
    await page.keyboard.press('Escape')
    await page.click('#healthy')
    const downloading = page.waitForEvent('download')
    await page.click('#download')
    const file = await downloading
    assert.equal(file.suggestedFilename(), 'tracetide-healthy.json')
    assert.deepEqual(JSON.parse(readFileSync(await file.path())), traces[0])
    await checkWidth()
    assert.deepEqual(errors, [])
  })
}
