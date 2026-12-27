import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { initConfig, readRoles, readSettings, writeSettings } from '../src/config.ts'

function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-subagents-config-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function role(frontmatter: string, body = 'Only this prompt.') {
  return '\uFEFF---\r\ndescription: Test role\r\n' + frontmatter + '\r\n---\r\n\r\n' + body + '\r\n'
}

test('first run creates just three roles and never restores deleted roles', t => {
  const root = join(temp(t), 'subagents')
  initConfig(root)
  const { roles, errors } = readRoles(root)
  assert.deepEqual(errors, [])
  assert.deepEqual(roles.map(r => r.name), ['Executor', 'Explorer', 'Reviewer'])
  const read = ['read', 'grep', 'find', 'ls']
  assert.deepEqual(roles.map(r => r.tools), [[...read, 'bash', 'edit', 'write'], read, [...read, 'bash']])
  assert.deepEqual(roles.map(r => [r.model, r.thinking]), [
    ['opencode-go/deepseek-v4.1-flash', 'max'], ['opencode-go/deepseek-v4.1-flash', 'max'],
    ['openai-codex/gpt-6.3-astra', 'medium'],
  ])
  for (const r of roles) assert.deepEqual(r.instructions, { project: true, global: false })
  assert.ok(existsSync(join(root, 'settings.json')))
  rmSync(join(root, 'Explorer.md'))
  initConfig(root)
  assert.deepEqual(readRoles(root).roles.map(r => r.name), ['Executor', 'Reviewer'])
  for (const file of ['Executor.md', 'Reviewer.md', 'settings.json']) rmSync(join(root, file))
  initConfig(root)
  assert.deepEqual(readRoles(root).roles, [])
  assert.match(readRoles(root).errors.join(' '), /no role files/)
})

test('initialization preserves user roles, edits and settings', t => {
  const root = temp(t)
  const file = join(root, 'executor.md')
  const custom = role('tools: []')
  writeFileSync(file, custom)
  writeFileSync(join(root, 'settings.json'), '{"widget":true}')
  initConfig(root)
  assert.equal(readFileSync(file, 'utf8'), custom)
  assert.equal(readRoles(root).roles.length, 3)
  assert.equal(readSettings(root).widget, true)
  writeFileSync(file, role('tools: [read]'))
  initConfig(root)
  assert.deepEqual(readRoles(root).roles.find(r => r.name === 'executor')?.tools, ['read'])
})

test('only direct Markdown files define roles, each optional model field inherits independently', t => {
  const root = temp(t)
  mkdirSync(join(root, 'nested'))
  writeFileSync(join(root, 'nested', 'Other.md'), 'invalid')
  writeFileSync(join(root, 'Other.txt'), 'invalid')
  writeFileSync(join(root, 'A.md'), role('name: Override\ntools: []'))
  writeFileSync(join(root, 'B.md'), role('tools: [ext:pi-lens/module_report, mcp__server__tool]\nthinking: off'))
  writeFileSync(join(root, 'C.md'), role('tools: [ext:@org/tool-kit/check]\nmodel: p/org/id\ninstructions: {project: false, global: true}'))
  const { roles, errors } = readRoles(root)
  assert.deepEqual(errors, [])
  assert.deepEqual(roles.map(r => [r.name, r.model, r.thinking, r.tools]), [
    ['A', undefined, undefined, []],
    ['B', undefined, 'off', ['ext:pi-lens/module_report', 'mcp__server__tool']],
    ['C', 'p/org/id', undefined, ['ext:@org/tool-kit/check']],
  ])
  assert.equal(roles[0].prompt, 'Only this prompt.')
  assert.deepEqual(roles[0].instructions, { project: true, global: false })
  assert.deepEqual(roles[2].instructions, { project: false, global: true })
})

test('invalid roles report filenames, other roles stay available', t => {
  const root = temp(t)
  writeFileSync(join(root, 'Valid.md'), role('tools: [bash]'))
  const invalid = [
    'no frontmatter', '---\ntools: []\n---\nprompt', role(''), role('tools: []', '  '),
    ...['tools: [', 'tools: read', 'tools: [123]', 'tools: [unknown]', 'tools: [mcp__server__*]',
      'tools: [ext:pkg/*]', 'tools: []\nmodel: id', 'tools: []\nthinking: ultra',
      'tools: []\ninstructions: false', 'tools: []\ninstructions: {global: 1}'].map(f => role(f)),
  ]
  invalid.forEach((text, i) => writeFileSync(join(root, 'Bad' + i + '.md'), text))
  const { roles, errors } = readRoles(root)
  assert.deepEqual(roles.map(r => r.name), ['Valid'])
  assert.equal(errors.length, invalid.length)
  invalid.forEach((_, i) => assert.ok(errors.some(e => e.includes('Bad' + i + '.md'))))
})

test('case collisions exclude both names', t => {
  const root = temp(t)
  writeFileSync(join(root, 'K.md'), role('tools: []'))
  // On NTFS the Kelvin sign and K have distinct names but both lower-case to k.
  const second = existsSync(join(root, 'k.md')) ? '\u212a.md' : 'k.md'
  if (existsSync(join(root, second))) return t.skip('filesystem normalizes both spellings')
  writeFileSync(join(root, second), role('tools: [write]'))
  const { roles, errors } = readRoles(root)
  assert.deepEqual(roles, [])
  assert.match(errors.join(' '), /Case-insensitive role conflict/)
  assert.ok(errors[0].includes('K.md') && errors[0].includes(second))
})

test('settings use fresh defaults, preserve unknown fields and replace the entire role map', t => {
  const root = temp(t)
  const file = join(root, 'settings.json')
  readSettings(root).concurrency.roles.Executor = 99
  assert.deepEqual(readSettings(root), { widget: false, concurrency: { total: 4, roles: { Executor: 3, Reviewer: 1 } } })
  writeFileSync(file, '\uFEFF{"extra":"keep","concurrency":{"extra":12,"roles":{"Other":2}}}')
  assert.deepEqual(readSettings(root).concurrency, { total: 4, roles: { Other: 2 } })
  const value = { widget: true, concurrency: { total: 1, roles: {} } }
  writeSettings(root, value)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
    extra: 'keep', widget: true, concurrency: { extra: 12, total: 1, roles: {} },
  })
  assert.deepEqual(readSettings(root), value)
  assert.deepEqual(readdirSync(root), ['settings.json'])
})

test('invalid JSON, types and limits fail explicitly and a rejected save leaves settings intact', t => {
  const root = temp(t)
  const file = join(root, 'settings.json')
  const defaults = readSettings(root)
  for (const value of [null, [], { widget: 0 }, { concurrency: null },
    ...[0, -2, 0.5, '3', Number.MAX_SAFE_INTEGER + 1].map(total => ({ concurrency: { total } })),
    ...[[], null, { A: -1 }, { A: 1, a: 2 }, { '': 2 }].map(roles => ({ concurrency: { roles } })),
  ]) {
    writeFileSync(file, JSON.stringify(value))
    assert.throws(() => readSettings(root), /settings\.json/)
  }
  writeFileSync(file, '{')
  assert.throws(() => readSettings(root), /settings\.json/)
  assert.throws(() => writeSettings(root, defaults), /settings\.json/)
  assert.equal(readFileSync(file, 'utf8'), '{')
  writeFileSync(file, '{}')
  assert.throws(() => writeSettings(root, { widget: false, concurrency: { total: 0, roles: {} } }), /total/)
  assert.equal(readFileSync(file, 'utf8'), '{}')
})
