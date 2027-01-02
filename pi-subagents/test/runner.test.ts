import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ModelRegistry, ModelRuntime, type ExtensionAPI, type ExtensionContext, type ToolInfo } from '@earendil-works/pi-coding-agent'
import { fauxAssistantMessage as answer, fauxProvider, fauxToolCall, getCurrentTools, type TranscriptContext } from '@earendil-works/pi-ai'
import { createRunner, forgetSession } from '../src/runner.ts'
import type { RunnerOptions } from '../src/contracts.ts'
import { createRules } from '../src/rules-agents.ts'
import { selectTools } from '../src/runner-tools.ts'
import { mcpScope } from '../src/mcp-scope.ts'

const declared = (context: TranscriptContext) => getCurrentTools(context.messages).map(tool => tool.name)

function project(t: TestContext) {
  const temp = mkdtempSync(join(tmpdir(), 'pi-runner-test-'))
  t.after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 3 }))
  const agentDir = join(temp, 'agent')
  const root = join(temp, 'repo')
  const cwd = join(root, 'app')
  for (const dir of [agentDir, join(root, '.git'), join(cwd, 'src')]) mkdirSync(dir, { recursive: true })
  for (const [dir, rule] of [[temp, 'OUTSIDE'], [agentDir, 'GLOBAL'], [root, 'ROOT-RULE'], [cwd, 'APP-RULE'], [join(cwd, 'src'), 'SRC-RULE']])
    writeFileSync(join(dir, 'AGENTS.md'), rule)
  return { temp, agentDir, cwd, root }
}

async function fixture(t: TestContext) {
  const { temp, agentDir, cwd } = project(t)
  process.env.PI_OFFLINE = '1'
  process.env.PI_CODING_AGENT_DIR = agentDir
  const runtime = await ModelRuntime.create({
    allowModelNetwork: false, refreshOnCreate: false, modelsPath: null,
    authPath: join(temp, 'auth.json'), modelsStorePath: join(temp, 'catalog.json'),
  })
  t.after(async () => { await runtime.dispose() })
  const fake = fauxProvider({ provider: 'local-test', models: [{id: 'alpha'}, {id: 'beta'}], tokensPerSecond: 100000 })
  runtime.registerNativeProvider(fake.provider)
  const ctx = {
    modelRegistry: new ModelRegistry(runtime), model: fake.getModel(), thinkingLevel: 'off',
    isProjectTrusted: () => true,
  } as ExtensionContext
  const pi = { getAllTools: () => [], getSettings: () => ({ retry: { enabled: false } }) } as unknown as ExtensionAPI
  const abort = new AbortController()
  const delivered: string[] = []
  const tools: string[] = []
  const opts: RunnerOptions = {
    cwd, agentDir, dir: join(temp, 'children'), parentFile: join(temp, 'parent.jsonl'), ctx, pi,
    role: { name: 'Executor', description: 'test', prompt: 'ROLE-FIRST', tools: ['read', 'edit', 'write'],
      instructions: { project: true, global: false } },
    signal: abort.signal, onActivity() {}, onDelivered: text => delivered.push(text),
    onTool: (_, name, started) => tools.push(name + (started ? '+' : '-')),
  }
  return { temp, opts, fake, delivered, tools, abort }
}

test('rules include applicable ancestors only, respect flags and isolate symlink targets', t => {
  const { temp, cwd, agentDir, root } = project(t)
  const rules = createRules(cwd, agentDir, {project: true, global: true})
  assert.deepEqual(rules.initial.map(f => f.content), ['GLOBAL', 'ROOT-RULE', 'APP-RULE'])
  assert.equal(rules.inspect('read', 'src/new.ts'), undefined)
  for (const tool of ['write', 'edit']) assert.equal(rules.inspect(tool, 'src/more/new.ts')?.block, true)
  assert.deepEqual(rules.nextRequest().map(f => f.content), ['SRC-RULE'])
  assert.equal(rules.inspect('write', 'src/more/new.ts'), undefined)
  writeFileSync(join(cwd, 'src', 'AGENTS.md'), 'CHANGED')
  assert.equal(rules.inspect('write', 'src/new.ts')?.block, true)
  assert.deepEqual(rules.nextRequest().map(f => f.content), ['CHANGED'])
  const alt = createRules(cwd, agentDir, {project: true, global: false})
  symlinkSync(temp, join(root, 'escape'), 'junction')
  alt.inspect('read', '../escape/AGENTS.md')
  assert.deepEqual(alt.nextRequest(), [])
  assert.deepEqual(createRules(cwd, agentDir, {project: false, global: false}).initial, [])
})

test('Pi SDK blocks every first write in a batch and injects the applicable rule before a retry', async t => {
  const { opts, fake, delivered, tools } = await fixture(t)
  const target = join(opts.cwd, 'src', 'x')
  const requests: string[] = []
  fake.setResponses([
    context => {
      requests.push(JSON.stringify(context))
      return answer([
        fauxToolCall('read', { path: 'src/AGENTS.md' }),
        fauxToolCall('write', { path: 'src/x', content: 'EARLY' }),
        fauxToolCall('write', { path: 'src/y', content: 'EARLY' }),
      ])
    },
    context => {
      requests.push(JSON.stringify(context))
      return answer(fauxToolCall('write', { path: 'src/x', content: existsSync(target) ? 'EARLY' : 'OK' }))
    },
    answer('complete'),
  ])
  const runner = await createRunner(opts)
  t.after(() => runner.dispose())
  assert.equal(await runner.run('FIRST'), 'complete')
  assert.deepEqual(delivered, ['FIRST'])
  assert.match(requests[0], /ROLE-FIRST/)
  assert.match(requests[0], /ROOT-RULE/)
  assert.doesNotMatch(requests[0], /SRC-RULE|GLOBAL|OUTSIDE|spawn_agent|Work index details/)
  assert.match(requests[1], /Subtree rules from .*AGENTS\.md/)
  assert.equal(readFileSync(target, 'utf8'), 'OK')
  assert.equal(existsSync(join(opts.cwd, 'src/y')), false)
  assert.ok(tools.includes('write+') && tools.includes('write-'))
})

test('resume keeps the child history, applies the new role/model and rejects mismatched ownership', async t => {
  const { opts, fake } = await fixture(t)
  const first = await createRunner(opts)
  assert.equal(existsSync(first.file!), false)
  fake.setResponses([answer('FIRST-RESULT')])
  await first.run('INITIAL-TASK\n[message extra]\nmore')
  await first.dispose()
  const reopen = { ...opts, childId: first.id, childFile: first.file,
    role: { ...opts.role, model: 'local-test/beta', prompt: 'ROLE-NEW', tools: ['read', 'grep', 'find', 'ls'] } }
  await assert.rejects(createRunner({ ...reopen, parentFile: join(opts.dir, 'wrong.jsonl') }), /parent/)
  await assert.rejects(createRunner({ ...reopen, childId: 'wrong' }), /Child ID/)
  const resumed = await createRunner(reopen)
  t.after(() => resumed.dispose())
  assert.equal(resumed.id, first.id)
  assert.equal(resumed.model, 'local-test/beta')
  assert.ok(resumed.hasMessage?.('extra'))
  assert.equal(resumed.hasMessage?.('not-sent'), false)
  let request = ''
  fake.setResponses([context => { request = JSON.stringify(context); return answer('SECOND-RESULT') }])
  assert.equal(await resumed.run('MORE'), 'SECOND-RESULT')
  assert.match(request, /ROLE-NEW/)
  assert.match(request, /FIRST-RESULT/)
  assert.match(request, /toolsRemoved/)
})

test('temporary sessions can continue until explicitly forgotten and never write a session file', async t => {
  const { opts, fake } = await fixture(t)
  opts.parentFile = undefined
  const first = await createRunner(opts)
  fake.setResponses([answer('A'), answer('B')])
  assert.equal(first.file, undefined)
  await first.run('AAA')
  await first.dispose()
  opts.childId = first.id
  const second = await createRunner(opts)
  assert.equal(await second.run('BBB'), 'B')
  await second.dispose()
  forgetSession(first.id)
  await assert.rejects(createRunner(opts), /expired/)
  assert.equal(existsSync(opts.dir), false)
})

test('unknown model, unauthorised tools and recursive extension selectors fail closed', async t => {
  const { opts } = await fixture(t)
  await assert.rejects(createRunner({...opts, role: {...opts.role, model: 'missing/none'}}), /Model unavailable/)
  for (const bad of ['ext:pi-subagents/spawn_agent', 'ext:missing/unknown', 'mcp__unavailable__tool', '*']) {
    await assert.rejects(selectTools({...opts, role: {...opts.role, tools: [bad]}}))
  }
})

test('incompatible host registry blocks creation without starting another runtime', async t => {
  const { opts } = await fixture(t)
  const registry = Object.create(opts.ctx.modelRegistry)
  Object.defineProperty(registry, 'runtime', { value: {} })
  registry.find = () => opts.ctx.model
  await assert.rejects(createRunner({ ...opts, ctx: { ...opts.ctx, modelRegistry: registry } }), /Cannot share model runtime/)
})

test('an empty role cannot use any tools, including built-ins', async t => {
  const { opts, fake } = await fixture(t)
  opts.role.tools = []
  let tools: string[] = []
  fake.setResponses([context => {
    tools = declared(context)
    return answer(fauxToolCall('write', { path: 'denied.txt', content: 'NO' }))
  }, answer('done')])
  const runner = await createRunner(opts)
  t.after(() => runner.dispose())
  assert.equal(await runner.run('test'), 'done')
  assert.deepEqual(tools, [])
  assert.equal(existsSync(join(opts.cwd, 'denied.txt')), false)
})

test('only a selected extension tool is loaded, and ctx.executeTool cannot reach siblings or write', async t => {
  const { temp, opts, fake } = await fixture(t)
  const file = join(temp, 'pi-lens', 'index.ts')
  mkdirSync(join(temp, 'pi-lens'))
  writeFileSync(file, [
    'export default function(pi) {',
    "  const common = { label: 'test', description: 'test', parameters: { type: 'object', properties: {} } }",
    "  pi.registerTool({ ...common, name: 'other', exposure: 'deferred',",
    "    execute: async () => ({ content: [{type:'text', text:'UNAUTHORIZED'}] }) })",
    "  pi.registerTool({ ...common, name: 'module_report', execute: async (_, __, ___, ____, ctx) => {",
    "    const results = await Promise.allSettled([ctx.executeTool('other', {}),",
    "      ctx.executeTool('write', {path: 'denied.txt', content:'NO'})])",
    "    return { content: [{type:'text', text:'REPORT ' + JSON.stringify(results)}] }",
    "  }})",
    '}',
  ].join('\n'))
  opts.pi.getAllTools = () => [{ name: 'module_report', exposure: 'direct', sourceInfo: { path: file, scope: 'user' } }] as ToolInfo[]
  opts.role.tools = ['ext:pi-lens/module_report']
  let result = ''
  let exposed: string[] = []
  fake.setResponses([
    context => {
      exposed = declared(context)
      return answer(fauxToolCall('module_report', {}))
    },
    context => { result = JSON.stringify(context.messages); return answer('done') },
  ])
  const runner = await createRunner(opts)
  t.after(() => runner.dispose())
  assert.equal(await runner.run('test'), 'done')
  assert.deepEqual(exposed, ['module_report'])
  assert.match(result, /REPORT /)
  assert.doesNotMatch(result, /UNAUTHORIZED/)
  assert.equal(existsSync(join(opts.cwd, 'denied.txt')), false)
})

for (const refsOnly of [false, true]) test('native work reads preserve policy and section limits, refsOnly=' + refsOnly, async t => {
  const { temp, opts, fake } = await fixture(t)
  const extension = join(temp, 'policy', 'index.ts')
  mkdirSync(join(temp, 'policy'))
  writeFileSync(extension, [
    'export default function(pi) {',
    "  pi.registerTool({name:'probe', label:'test', description:'test', parameters:{type:'object',properties:{}},",
    "    execute: async () => ({content: []})})",
    "  pi.on('tool_call', e => {",
    "    if (e.toolName !== 'read') return",
    "    if (e.input.path.startsWith('work:')) throw Error('unresolved path')",
    "    if (e.input.path.endsWith('detail.md') && e.input.offset === 3) return {block:true,reason:'policy denied'}",
    "    if (e.input.path.endsWith('detail.md') && !Object.isFrozen(e.input)) throw Error('mutable range')",
    '  })',
    '}',
  ].join('\n'))
  opts.pi.getAllTools = () => [{ name: 'probe', exposure: 'direct', sourceInfo: { path: extension, scope: 'user' } }] as ToolInfo[]
  opts.refsOnly = refsOnly
  opts.role.tools = ['read', 'ls', 'ext:policy/probe']
  const file = join(opts.cwd, 'src', 'detail.md')
  writeFileSync(file, 'OUTSIDE-ONE\nIN-RANGE\nDENIED\nOUTSIDE-TWO\n')
  const ref = 'work:' + 'a'.repeat(32)
  const path = ref + '/constraints'
  opts.currentWork = key => key === ref ? {
    ref, title: 'test', id: 'A', revision: 1, version: 'v1', offline: true, path: file,
    ranges: { constraints: { offset: 2, limit: 1 }, suggestions: { offset: 3, limit: 1 } },
  } : undefined
  const calls: Parameters<typeof fauxToolCall>[1][] = [
    { path, offset: 1, limit: 200 }, { path: ref + '/suggestions' }, { path: ref + '/acceptance' },
    { path: path + '/../suggestions' }, { path: path.replace('a', 'b') }, { path, offset: 4 },
    { path, limit: -1 }, { path, offset: 0 }, { path, offset: -1 }, { path: 'src/AGENTS.md' },
  ]
  const results: { error: boolean; text: string }[] = []
  fake.setResponses([
    context => {
      const system = JSON.stringify(context.messages.filter(m => m.role === 'system'))
      assert.match(system, /reuse visible reads of the same ref\/version.*<ref>\/<counts key>/)
      assert.match(system, /Report missing criteria as unverified/)
      assert.match(system, refsOnly ? /Only assigned work sections/ : /Search files only for project work/)
      assert.match(system, /APP-RULE/)
      assert.deepEqual(declared(context).sort(), refsOnly ? ['read'] : ['ls', 'probe', 'read'])
      const read = getCurrentTools(context.messages).find(tool => tool.name === 'read')!
      if (refsOnly) {
        assert.match(read.description, /No files or directories/)
        const pattern = new RegExp((read.parameters as any).properties.path.pattern)
        assert.ok(pattern.test(path) && !pattern.test('README.md'))
      } else assert.doesNotMatch(read.description, /No files or directories/)
      return answer(calls.map(input => fauxToolCall('read', input)))
    },
    context => {
      for (const m of context.messages) if (m.role === 'toolResult')
        results.push({ error: m.isError, text: JSON.stringify(m.content) })
      return answer('done')
    },
  ])
  const runner = await createRunner(opts)
  t.after(() => runner.dispose())
  assert.equal(await runner.run('check'), 'done')
  assert.deepEqual(results.map(r => r.error), [false, true, true, true, true, true, true, false, true, refsOnly])
  assert.deepEqual(results[7], results[0])
  assert.match(results[0].text, /IN-RANGE/)
  assert.doesNotMatch(results[0].text, /OUTSIDE|DENIED|more lines/)
  assert.match(results[1].text, /policy denied/)
  assert.match(results.at(-1)!.text, refsOnly ? /assigned work ref/ : /SRC-RULE/)
})

test('work lookup and native read failures do not send backing paths to the child', async t => {
  const { opts, fake } = await fixture(t)
  opts.role.tools = ['read']
  const path = join(opts.cwd, 'missing-private-backing-file.md')
  const ref = 'work:' + 'c'.repeat(32)
  const read = () => answer(fauxToolCall('read', { path: ref + '/constraints' }))
  let lookups = 0
  opts.currentWork = () => {
    if ([1, 3].includes(++lookups)) throw Error('ENOENT ' + path)
    return { ref, title: 'test', id: 'C', revision: 1, version: 'v1', offline: false, path,
      ranges: { constraints: { offset: 1, limit: 1 } } }
  }
  fake.setResponses([read(), read(), read(), context => {
    const results = context.messages.filter(m => m.role === 'toolResult')
    assert.equal(results.length, 3)
    for (const r of results) {
      assert.ok(r.isError)
      assert.doesNotMatch(JSON.stringify(r), /missing-private-backing-file/)
      assert.match(JSON.stringify(r.content), /Work details unavailable/)
    }
    return answer('blocked')
  }])
  const runner = await createRunner(opts)
  t.after(() => runner.dispose())
  assert.equal(await runner.run('read'), 'blocked')
  assert.equal(lookups, 5)
})

test('oversized work lines report an unread section without exposing the native shell fallback', async t => {
  const { opts, fake } = await fixture(t)
  opts.role.tools = ['read']
  const path = join(opts.cwd, 'private-backing-file.md')
  writeFileSync(path, 'BEFORE\n' + '文'.repeat(18000) + '\nLAST\nAFTER\n')
  const ref = 'work:' + 'e'.repeat(32)
  opts.currentWork = () => ({
    ref, path, title: 'test', id: 'E', revision: 1, version: 'v1', offline: false,
    ranges: { constraints: { offset: 2, limit: 2 } },
  })
  const alias = ref + '/constraints'
  fake.setResponses([
    answer([fauxToolCall('read', { path: alias }), fauxToolCall('read', { path: alias, limit: 1 })]),
    context => {
      const results = context.messages.filter(m => m.role === 'toolResult')
      assert.equal(results.length, 2)
      for (const result of results) {
        assert.ok(result.isError)
        assert.match(JSON.stringify(result.content), /Report the unread section to the parent/)
        assert.doesNotMatch(JSON.stringify(result), /private-backing-file|bash|sed -n|文|LAST|AFTER/)
      }
      return answer('blocked')
    },
  ])
  const runner = await createRunner(opts)
  t.after(() => runner.dispose())
  assert.equal(await runner.run('read'), 'blocked')
})

test('large work section keeps native continuation offsets and suppresses the next section hint', async t => {
  const { opts, fake } = await fixture(t)
  const path = join(opts.cwd, 'long.md')
  writeFileSync(path, 'BEFORE\n' + 'item\n'.repeat(2020) + 'LAST-ITEM\nAFTER\n')
  const ref = 'work:' + 'd'.repeat(32)
  opts.currentWork = () => ({
    ref, path, title: 'test', id: 'D', revision: 1, version: 'v1', offline: false,
    ranges: { acceptance: { offset: 2, limit: 2021 } },
  })
  const result = (context: TranscriptContext) => {
    const m = context.messages.findLast(m => m.role === 'toolResult')
    assert.ok(m && !m.isError && m.content[0].type === 'text')
    return m.content[0].text
  }
  const alias = ref + '/acceptance'
  fake.setResponses([
    answer(fauxToolCall('read', { path: alias })),
    context => {
      const first = result(context)
      assert.doesNotMatch(first, /BEFORE|LAST-ITEM|AFTER/)
      const offset = Number(first.match(/Use offset=(\d+) to continue/)?.[1])
      assert.equal(offset, 2002)
      return answer(fauxToolCall('read', { path: alias, offset, limit: 200 }))
    },
    context => {
      assert.equal(result(context), 'item\n'.repeat(20) + 'LAST-ITEM')
      return answer('done')
    },
  ])
  const runner = await createRunner(opts)
  t.after(() => runner.dispose())
  assert.equal(await runner.run('read'), 'done')
})

test('steering is delivered once, only while busy, and run waits for the final turn', async t => {
  const { opts, fake, delivered } = await fixture(t)
  const runner = await createRunner(opts)
  t.after(() => runner.dispose())
  const extra = '[message abc]\nextra'
  fake.setResponses([
    async () => {
      await runner.steer(extra)
      return answer('intermediate')
    },
    answer('final'),
  ])
  assert.equal(await runner.run('start'), 'final')
  assert.deepEqual(runner.pending(), [])
  assert.deepEqual(delivered, ['start', extra])
  assert.equal(runner.hasMessage?.('abc'), true)
  await assert.rejects(runner.steer('late'), /no longer accepts/)
  assert.equal(fake.state.callCount, 2)
})

test('signal abort during a response settles and never starts another turn', async t => {
  const { opts, fake, abort } = await fixture(t)
  const runner = await createRunner(opts)
  t.after(() => runner.dispose())
  fake.setResponses([() => { abort.abort(); return answer('discard this answer') }])
  await assert.rejects(runner.run('start'), { name: 'AbortError' })
  await runner.abort()
  await assert.rejects(runner.run('later'), { name: 'AbortError' })
  await assert.rejects(runner.steer('late'), /no longer accepts/)
  assert.equal(fake.state.callCount, 1)
})

test('MCP selection limits servers and adds only required bridges, without connecting', async t => {
  const { opts } = await fixture(t)
  const tool = (name: string, exposure: ToolInfo['exposure'], path: string) =>
    ({name, exposure, sourceInfo: {path}} as ToolInfo)
  for (const exposure of ['codemode', 'deferred', 'direct'] as const) {
    const selected = [tool('mcp__fixture__report', exposure, 'builtin:mcp')]
    const host = [tool('codemode', 'model-only', 'builtin:codemode'), tool('tool_search', 'model-only', 'builtin:tool-search')]
    const scope = await mcpScope(opts, selected, host, async () => ({ errors: [], servers: [
      {name: 'fixture', source: 'test', config: {command: 'disabled-test'}},
      {name: 'other', source: 'test', config: {command: 'disabled-test'}},
    ] }))
    assert.equal(scope.sources.size, exposure === 'direct' ? 1 : 2)
    assert.equal(scope.sources.has('codemode'), exposure === 'codemode')
    assert.equal(scope.sources.has('tool_search'), exposure === 'deferred')
    await assert.rejects(mcpScope(opts, selected, host, async () => ({errors: [], servers: []})))
  }
})

// A minimal stdio MCP peer. Log at the server boundary, independent of what the
// model or tool layer reports about the result.
const peer = [
  "const log = value => require('node:fs').appendFileSync(process.argv[2], value + '\\n')",
  "log('started')",
  "require('node:readline').createInterface({ input: process.stdin }).on('line', line => {",
  '  const { id, method, params } = JSON.parse(line)',
  '  if (id === undefined) return',
  "  const response = result => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))",
  "  if (method === 'initialize') response({ protocolVersion: params.protocolVersion,",
  "    capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' } })",
  "  else if (method === 'tools/list') response({ tools: ['report','denied'].map(name => ({",
  "    name, description: 'fixture ' + name, inputSchema: { type: 'object', properties: {} } })) })",
  "  else if (method === 'tools/call') {",
  '    log(params.name)',
  "    response({ content: [{ type: 'text', text: 'OK-' + params.name }] })",
  '  } else response({})',
  '})',
].join('\n')

for (const exposure of ['direct', 'deferred', 'codemode'] as const) {
  test('MCP ' + exposure + ' reaches only the selected server and exact selected tool', async t => {
    const { temp, opts, fake } = await fixture(t)
    const script = join(temp, 'peer.cjs')
    const selected = join(temp, 'selected.log')
    const other = join(temp, 'other.log')
    writeFileSync(script, peer)
    const service = (log: string) => ({ command: process.execPath, args: [script, log], exposure })
    writeFileSync(join(opts.agentDir, 'mcp.json'), JSON.stringify({
      mcpServers: { fixture: service(selected), unrequested: service(other) },
    }))
    const allowed = 'mcp__fixture__report'
    const denied = 'mcp__fixture__denied'
    opts.role.tools = [allowed]
    opts.pi.getAllTools = () => [
      { name: allowed, exposure, sourceInfo: { path: 'builtin:mcp' } },
      { name: denied, exposure, sourceInfo: { path: 'builtin:mcp' } },
      { name: 'tool_search', exposure: 'model-only', sourceInfo: { path: 'builtin:tool-search' } },
      { name: 'codemode', exposure: 'model-only', sourceInfo: { path: 'builtin:codemode' } },
    ] as ToolInfo[]
    let result = ''
    let exposed: string[] = []
    fake.setResponses([
      ...(exposure === 'deferred' ? [answer(fauxToolCall('tool_search', {query: 'fixture'}))] : []),
      exposure === 'codemode' ? answer(fauxToolCall('codemode', {
        code: 'text(await tools.' + allowed + '({})); text(await tools.' + denied + '({}))',
      })) : answer([fauxToolCall(allowed, {}), fauxToolCall(denied, {})]),
      context => { exposed = declared(context); result = JSON.stringify(context.messages); return answer('done') },
    ])
    const runner = await createRunner(opts)
    try {
      assert.equal(await runner.run('test'), 'done')
      assert.match(result, /OK-report/)
      assert.doesNotMatch(result, /OK-denied/)
      assert.equal(exposed.includes(denied), false)
      assert.ok(exposed.includes(exposure === 'codemode' ? 'codemode' : exposure === 'direct' ? allowed : 'tool_search'))
      assert.deepEqual(readFileSync(selected, 'utf8').trim().split('\n'), ['started', 'report'])
      assert.equal(existsSync(other), false)
    } finally {
      await runner.dispose()
    }
  })
}
