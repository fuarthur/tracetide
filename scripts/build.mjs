import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { validate } from './validate.mjs'

process.chdir(fileURLToPath(new URL('..', import.meta.url)))
const traces = JSON.parse(readFileSync('recordings/traces.json', 'utf8'))
validate(traces)
if (!existsSync('web/index.html')) throw new Error('Missing web/index.html')
rmSync('dist', { recursive: true, force: true })
mkdirSync('dist')
cpSync('web', 'dist', { recursive: true, filter: path => !path.split('/').some(part => part.startsWith('.')) })
cpSync('engine', 'dist', { recursive: true })
writeFileSync('dist/recordings.mjs', 'export const traces = ' + JSON.stringify(traces) + '\n')
console.log('Built', traces.length, 'recorded requests in dist/')
