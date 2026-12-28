import test from 'node:test'
import assert from 'node:assert/strict'
import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui'
import { review, updatePanel } from '../src/ui.ts'
import type { ReviewAction, ReviewData } from '../src/ui.ts'

const KEYS = {
  up: '\x1b[A',
  down: '\x1b[B',
  right: '\x1b[C',
  left: '\x1b[D',
  escape: '\x1b',
  enter: '\r',
  tab: '\t',
  space: ' ',
  pageUp: '\x1b[5~',
  pageDown: '\x1b[6~',
  home: '\x1b[H',
  end: '\x1b[F',
}

const ansiTheme = {
  fg: (_color: string, text: string) => `\x1b[36m${text}\x1b[39m`,
  bg: (_color: string, text: string) => `\x1b[44m${text}\x1b[49m`,
  bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
}

const plainTheme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
}

function planFixture(overrides: Partial<ReviewData> = {}): ReviewData {
  return {
    title: '中文审阅计划',
    revision: 3,
    goal: '交付清晰可折叠的审阅体验',
    body: '## 方案\n- 使用原生 TUI\n- 支持长行滚动',
    decisions: [
      { id: 'D1', text: '采用可折叠树与详情页' },
      { id: 'D2', text: '批准操作必须显式选择' },
    ],
    tasks: [
      {
        id: 'T1',
        title: '实现审阅组件',
        goal: '支持键盘与鼠标',
        dependsOn: [],
        detail: { revision: 2, counts: { constraints: 2, suggestions: 1, acceptance: 3 } },
      },
      { id: 'T2', title: '补充测试', goal: '覆盖安全文本与滚动', dependsOn: ['T1'] },
    ],
    acceptance: ['可展开与折叠', '危险操作不会默认执行'],
    changes: ['新增中文审阅界面'],
    approved: false,
    ...overrides,
  }
}

function withTimeout<T>(promise: Promise<T>, ms = 1000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

interface TuiHarnessOptions {
  readOnly?: boolean
  detail?: (id: string) => string
  columns?: number
  rows?: number
}

function createTuiHarness(plan: ReviewData, options: TuiHarnessOptions = {}) {
  const tui = {
    mode: 'regular',
    terminal: { columns: options.columns ?? 80, rows: options.rows ?? 24 },
    children: [],
    renders: 0,
    requestRender() {
      this.renders += 1
    },
  }
  let component: any
  let capturedOptions: any
  let doneCalls = 0
  let settled = false
  let resolvedValue: ReviewAction | undefined
  const detailCalls: string[] = []
  const detail = options.detail ?? ((id: string) => `详细内容 ${id}`)
  const ctx: any = {
    mode: 'tui',
    hasUI: true,
    ui: {
      custom(factory: any, customOptions: any) {
        capturedOptions = customOptions
        return new Promise<ReviewAction>((resolve, reject) => {
          try {
            component = factory(tui, ansiTheme, {}, (action: ReviewAction) => {
              doneCalls += 1
              resolve(action)
            })
          } catch (error) {
            reject(error)
          }
        })
      },
      select() {
        throw new Error('select must not be used in TUI overlay mode')
      },
      confirm() {
        throw new Error('confirm must not be used in TUI overlay mode')
      },
      notify() {
        throw new Error('review UI must not notify')
      },
    },
  }
  const resultPromise = review(
    ctx,
    plan,
    (id: string) => {
      detailCalls.push(id)
      return detail(id)
    },
    options.readOnly ?? false,
  )
  resultPromise.then(
    (value) => {
      settled = true
      resolvedValue = value
    },
    () => {
      settled = true
    },
  )
  return {
    tui,
    ctx,
    detailCalls,
    get component() {
      return component
    },
    get options() {
      return capturedOptions
    },
    get doneCalls() {
      return doneCalls
    },
    get settled() {
      return settled
    },
    get resolvedValue() {
      return resolvedValue
    },
    resultPromise,
  }
}

function press(harness: ReturnType<typeof createTuiHarness>, key: keyof typeof KEYS, repeat = 1): void {
  for (let index = 0; index < repeat; index++) harness.component.handleInput(KEYS[key])
}

function render(harness: ReturnType<typeof createTuiHarness>, width = 80): string[] {
  return [...harness.component.render(width)]
}

function plain(value: string[] | string): string {
  return stripTerminalSequences(Array.isArray(value) ? value.join('\n') : value)
}

test('TUI review defaults to safe content, lists all actions, and never approves on open', async () => {
  const harness = createTuiHarness(planFixture())
  const lines = render(harness)
  const text = plain(lines)

  assert.equal(harness.options.overlay, true)
  assert.equal(harness.options.overlayOptions.anchor, 'center')
  assert.ok(lines.every((line) => visibleWidth(line) <= 80))
  assert.match(text, /计划审阅/)
  assert.match(text, /中文审阅计划/)
  for (const label of [
    '批准并仅保存',
    '批准并在当前会话执行',
    '批准并新会话执行',
    '继续修改',
    '导出计划',
    '返回',
  ]) {
    assert.ok(text.includes(label), `missing action ${label}`)
  }

  press(harness, 'enter')
  await Promise.resolve()
  assert.equal(harness.settled, false, 'opening or pressing Enter on the first section must not approve')
  assert.equal(harness.doneCalls, 0)
  assert.match(plain(render(harness)), /计划审阅 \/ 目标/)

  press(harness, 'escape')
  await Promise.resolve()
  assert.equal(harness.settled, false, 'Escape in a detail returns to the list')
  assert.match(plain(render(harness)), /状态 待审阅/)

  press(harness, 'escape')
  assert.equal(await withTimeout(harness.resultPromise), 'back')
  assert.equal(harness.doneCalls, 1)
  assert.deepEqual(harness.detailCalls, [], 'detail loader must stay lazy')
})

test('TUI review returns every action only after explicit selection and Enter', async () => {
  const cases: Array<{ action: ReviewAction; upsFromBack: number }> = [
    { action: 'back', upsFromBack: 0 },
    { action: 'export', upsFromBack: 1 },
    { action: 'revise', upsFromBack: 2 },
    { action: 'fresh', upsFromBack: 3 },
    { action: 'execute', upsFromBack: 4 },
    { action: 'save', upsFromBack: 5 },
  ]
  for (const item of cases) {
    const harness = createTuiHarness(planFixture())
    press(harness, 'end')
    const header = plain(render(harness).slice(0, 2))
    assert.match(header, /第 16\/16 项/)
    assert.ok(plain(render(harness)).includes('返回'))
    if (item.upsFromBack > 0) press(harness, 'up', item.upsFromBack)
    press(harness, 'enter')
    assert.equal(await withTimeout(harness.resultPromise), item.action)
    assert.equal(harness.doneCalls, 1)
    assert.deepEqual(harness.detailCalls, [])
  }
})

test('TUI review Tab focuses safe Back instead of executing a dangerous default', async () => {
  const harness = createTuiHarness(planFixture())
  press(harness, 'tab')
  assert.match(plain(render(harness).slice(0, 2)), /第 16\/16 项/)
  assert.ok(plain(render(harness)).includes('返回'))
  press(harness, 'enter')
  assert.equal(await withTimeout(harness.resultPromise), 'back')
})

test('TUI readOnly only exposes viewing, export, and back', async () => {
  const harness = createTuiHarness(planFixture(), { readOnly: true })
  const text = render(harness).join('\n')
  assert.match(text, /只读/)
  for (const forbidden of ['批准并仅保存', '批准并在当前会话执行', '批准并新会话执行', '继续修改']) {
    assert.equal(text.includes(forbidden), false, `readOnly must hide ${forbidden}`)
  }
  assert.ok(text.includes('导出计划'))
  assert.ok(text.includes('返回'))

  press(harness, 'end')
  press(harness, 'enter')
  assert.equal(await withTimeout(harness.resultPromise), 'back')

  const exportHarness = createTuiHarness(planFixture(), { readOnly: true })
  press(exportHarness, 'end')
  press(exportHarness, 'up')
  press(exportHarness, 'enter')
  assert.equal(await withTimeout(exportHarness.resultPromise), 'export')

  const unsafeCtx: any = {
    mode: 'tui',
    hasUI: true,
    ui: { custom: async () => 'execute' },
  }
  assert.equal(await review(unsafeCtx, planFixture(), () => '', true), 'back')
})

test('TUI task details load lazily, cache, and scroll horizontally with wide characters', async () => {
  const longLine = '前缀ABC🙂中文测试'.repeat(28) + '-END_MARKER'
  const plan = planFixture({ decisions: [] })
  const harness = createTuiHarness(plan, {
    detail: (id) => `## 详细说明\n${longLine}\n${'内容行\n'.repeat(8)}末行`,
  })
  assert.deepEqual(harness.detailCalls, [])

  // goal, body, tasks, task T1
  press(harness, 'down', 3)
  press(harness, 'enter')
  assert.deepEqual(harness.detailCalls, ['T1'])
  let lines = render(harness)
  let text = plain(lines)
  assert.ok(lines.every((line) => visibleWidth(line) <= 80))
  assert.match(text, /计划审阅 \/ 任务详情/)
  assert.match(text, /前缀ABC/)
  assert.equal(text.includes('末行'), false, 'overflowing detail line starts below the viewport')

  press(harness, 'end')
  lines = render(harness)
  text = plain(lines)
  assert.ok(text.includes('末行'))
  assert.match(text, /列 1-/)

  press(harness, 'right')
  const afterRight = plain(render(harness))
  assert.notEqual(afterRight.match(/列 (\d+)-/)?.[1], '1', 'Right should move the horizontal viewport')
  harness.component.handleInput('$')
  const atEnd = plain(render(harness))
  assert.ok(atEnd.includes('-END_MARKER'), 'horizontal end reveals the long line suffix')
  harness.component.handleInput('0')
  assert.match(plain(render(harness)), /列 1-/)

  press(harness, 'escape')
  assert.match(plain(render(harness)), /状态 待审阅/)
  press(harness, 'enter')
  assert.deepEqual(harness.detailCalls, ['T1'], 'reopening uses the per-review detail cache')
})

test('TUI review sanitizes terminal controls in plan, user text, and loaded details', async () => {
  const malicious = planFixture({
    title: '安全标题\x1b[31m红字\x1b[0m\x1b]0;TITLE_PWN\x07\u202eRTL',
    goal: '安全目标\x1b[2J\u2066',
    body: '安全正文\x1b]8;;https://evil.test\x07链接\x1b]8;;\x07',
    decisions: [{ id: 'D1', text: '安全决策\x07' }],
    tasks: [
      {
        id: 'T1',
        title: '任务标题\x1b[31m',
        goal: '任务目标\x07',
        dependsOn: ['X\x1b[0m'],
        detail: { revision: 1, counts: { constraints: 1, suggestions: 0, acceptance: 1 } },
      },
    ],
    acceptance: ['验收标准\x1b[31m'],
    changes: ['变更内容\x07'],
  })
  const harness = createTuiHarness(malicious, {
    detail: () => '详细说明\x1b[31mRED_DETAIL\x1b[0m\n\x1b]0;DETAIL_PWN\x07安全结尾\u202e',
  })
  const mainRaw = render(harness).join('\n')
  const main = plain(mainRaw)
  assert.ok(main.includes('安全标题') && main.includes('安全目标') && main.includes('安全决策'))
  for (const raw of [
    '\x1b[31m',
    '\x1b[2J',
    '\x07',
    'TITLE_PWN',
    ']8;;',
    'https://evil.test',
    '\u202e',
    '\u2066',
  ]) {
    assert.equal(mainRaw.includes(raw), false, `leaked control payload: ${JSON.stringify(raw)}`)
  }

  // Open body detail, then task T1 (goal, body, decisions, D1, tasks, T1).
  press(harness, 'down', 1)
  press(harness, 'enter')
  const bodyRaw = render(harness).join('\n')
  const bodyText = plain(bodyRaw)
  assert.ok(bodyText.includes('安全正文') && bodyText.includes('链接'))
  for (const raw of ['\x1b[31m', '\x1b[2J', '\x07', ']8;;', 'https://evil.test', '\u202e', '\u2066']) {
    assert.equal(bodyRaw.includes(raw), false, `leaked body control payload: ${JSON.stringify(raw)}`)
  }
  press(harness, 'escape')
  press(harness, 'down', 4)
  press(harness, 'enter')
  const detailRaw = render(harness).join('\n')
  const detail = plain(detailRaw)
  assert.ok(detail.includes('RED_DETAIL') && detail.includes('安全结尾'))
  for (const raw of ['\x1b[31m', '\x07', 'DETAIL_PWN', '\u202e']) {
    assert.equal(detailRaw.includes(raw), false, `leaked detail control payload: ${JSON.stringify(raw)}`)
  }

  const failing = createTuiHarness(planFixture({ decisions: [] }), {
    detail: () => {
      throw new Error('读取失败\x1b[31m\x07\u202e')
    },
  })
  press(failing, 'down', 4)
  press(failing, 'enter')
  const failureRaw = render(failing).join('\n')
  const failureText = plain(failureRaw)
  assert.match(failureText, /读取失败/)
  assert.equal(failureRaw.includes('\x07'), false)
  assert.equal(failureRaw.includes('\u202e'), false)
})

test('review without UI returns back without reading details or calling dialogs', async () => {
  let touched = false
  const ctx: any = {
    mode: 'print',
    hasUI: false,
    ui: {
      select() {
        touched = true
        return 'x'
      },
      confirm() {
        touched = true
        return true
      },
      custom() {
        touched = true
        throw new Error('should not be called')
      },
      notify() {
        touched = true
      },
    },
  }
  assert.equal(
    await review(ctx, planFixture(), () => {
      touched = true
      return 'detail'
    }),
    'back',
  )
  assert.equal(touched, false)
})

interface RpcCall {
  method: string
  title?: string
  options?: string[]
  message?: string
}

function createRpcCtx(handler: (call: RpcCall) => unknown) {
  const calls: RpcCall[] = []
  const ctx: any = {
    mode: 'rpc',
    hasUI: true,
    ui: {
      custom() {
        calls.push({ method: 'custom' })
        throw new Error('RPC review must use built-in dialogs')
      },
      notify() {
        calls.push({ method: 'notify' })
      },
      async select(title: string, options: string[]) {
        const call = { method: 'select', title, options: [...options] }
        calls.push(call)
        return await handler(call)
      },
      async confirm(title: string, message: string) {
        const call = { method: 'confirm', title, message }
        calls.push(call)
        return await handler(call)
      },
    },
  }
  return { ctx, calls }
}

function createGuardedRpcCtx(handler: (call: RpcCall) => unknown, limit = 30) {
  const state = { exceeded: false, total: 0 }
  const created = createRpcCtx((call) => {
    state.total += 1
    if (state.total > limit) {
      state.exceeded = true
      throw new Error(`RPC loop guard exceeded after ${limit} calls`)
    }
    return handler(call)
  })
  return { ...created, state }
}

test('RPC review paginates built-in dialogs and requires confirm for dangerous execution', async () => {
  const malicious = planFixture({
    title: 'RPC标题\x1b[31m红\x1b[0m\x1b]0;RPC_PWN\x07',
    body: '正文\x07' + '长内容'.repeat(120),
  })
  let pageSelections = 0
  let confirmCalls = 0
  const harness = createRpcCtx((call) => {
    if (call.method === 'confirm') {
      confirmCalls += 1
      assert.match(call.message ?? '', /危险|离开审阅/)
      return true
    }
    if (call.method === 'select') {
      assert.ok(call.title && call.options)
      if (call.title.startsWith('【计划审阅】')) {
        pageSelections += 1
        if (pageSelections === 1) return '下一页'
        return '选择审阅操作…'
      }
      if (call.title.startsWith('选择审阅操作')) return '批准并在当前会话执行'
    }
    throw new Error(`unexpected RPC call: ${JSON.stringify(call)}`)
  })
  const result = await withTimeout(review(harness.ctx, malicious, () => 'detail', false))
  assert.equal(result, 'execute')
  assert.equal(confirmCalls, 1)
  assert.equal(
    harness.calls.some((call) => call.method === 'custom' || call.method === 'notify'),
    false,
  )
  const selects = harness.calls.filter((call) => call.method === 'select')
  assert.equal(selects.length, 3)
  assert.match(selects[0].title ?? '', /（1\//)
  assert.match(selects[1].title ?? '', /（2\//)
  assert.ok(selects[0].options?.includes('下一页'))
  assert.ok(selects[0].options?.includes('选择审阅操作…'))
  assert.deepEqual(selects[2].options, [
    '批准并仅保存',
    '批准并在当前会话执行',
    '批准并新会话执行',
    '继续修改',
    '导出计划',
    '返回',
  ])
  const allText = harness.calls
    .flatMap((call) => [call.title ?? '', call.message ?? '', ...(call.options ?? [])])
    .join('\n')
  for (const raw of ['\x1b[31m', '\x07', 'RPC_PWN']) {
    assert.equal(allText.includes(raw), false, `RPC dialog leaked ${JSON.stringify(raw)}`)
  }
})

test('RPC dangerous confirm cancel returns to review hub and can safely go back', async () => {
  let mainSelections = 0
  const harness = createRpcCtx((call) => {
    if (call.method === 'confirm') return false
    if (call.method === 'select' && call.title.startsWith('【计划审阅】')) {
      mainSelections += 1
      if (mainSelections === 1) return '选择审阅操作…'
      return '返回'
    }
    if (call.method === 'select' && call.title.startsWith('选择审阅操作')) return '批准并新会话执行'
    throw new Error(`unexpected RPC call: ${JSON.stringify(call)}`)
  })
  assert.equal(await withTimeout(review(harness.ctx, planFixture(), () => '', false)), 'back')
  assert.equal(mainSelections, 2)
  assert.equal(harness.calls.filter((call) => call.method === 'confirm').length, 1)
})

test('RPC readOnly uses only built-in dialogs and loads task detail on demand', async () => {
  const detailCalls: string[] = []
  let sawDetailBody = false
  let finishedTaskDetail = false
  const harness = createRpcCtx((call) => {
    if (call.method !== 'select') throw new Error('readOnly flow must not confirm')
    assert.ok(call.title && call.options)
    if (call.title.startsWith('【计划审阅】')) {
      if (call.options.includes('打开任务详情…')) {
        if (call.title.includes('选择只读操作') || finishedTaskDetail) return '选择只读操作…'
        return '打开任务详情…'
      }
      throw new Error('unexpected main page')
    }
    if (call.title.includes('选择任务')) {
      if (finishedTaskDetail) return '返回'
      return call.options.find((option) => option.includes('1. 实现审阅组件'))
    }
    if (call.title.startsWith('【任务详情】（')) {
      if (call.title.includes('DETAIL_BODY')) sawDetailBody = true
      if (!sawDetailBody && call.options.includes('下一页')) return '下一页'
      finishedTaskDetail = true
      return '返回'
    }
    if (call.title.includes('选择只读操作')) {
      assert.deepEqual(call.options, ['导出计划', '返回'])
      return '导出计划'
    }
    throw new Error(`unexpected RPC readOnly call: ${JSON.stringify(call)}`)
  })
  const result = await withTimeout(
    review(
      harness.ctx,
      planFixture(),
      (id) => {
        detailCalls.push(id)
        return 'DETAIL_BODY'
      },
      true,
    ),
  )
  assert.equal(result, 'export')
  assert.equal(sawDetailBody, true, 'task detail body is reachable through RPC pagination')
  assert.deepEqual(detailCalls, ['T1'])
  assert.equal(harness.calls.filter((call) => call.method === 'confirm').length, 0)
  assert.equal(
    harness.calls.some((call) => call.method === 'custom'),
    false,
  )
})

test('RPC missing, throwing, or malformed confirm exits safely without looping', async () => {
  const selectHandler = (call: RpcCall) => {
    if (call.method !== 'select') throw new Error(`unexpected confirm: ${call.title}`)
    if (call.title?.startsWith('【计划审阅】')) {
      return call.options?.includes('选择审阅操作…') ? '选择审阅操作…' : '返回'
    }
    if (call.title?.startsWith('选择审阅操作')) return '批准并在当前会话执行'
    return '返回'
  }
  const modes: Array<{ name: string; setup: (ctx: any) => void }> = [
    { name: 'missing', setup: (ctx) => delete ctx.ui.confirm },
    {
      name: 'throwing',
      setup: (ctx) => {
        ctx.ui.confirm = async () => {
          throw new Error('confirm failed')
        }
      },
    },
    {
      name: 'string',
      setup: (ctx) => {
        ctx.ui.confirm = async () => 'yes'
      },
    },
    {
      name: 'null',
      setup: (ctx) => {
        ctx.ui.confirm = async () => null
      },
    },
  ]

  for (const mode of modes) {
    const harness = createGuardedRpcCtx(selectHandler, 6)
    mode.setup(harness.ctx)
    const result = await withTimeout(
      review(harness.ctx, planFixture(), () => 'detail', false),
      500,
    )
    assert.equal(result, 'back', mode.name)
    assert.equal(harness.state.exceeded, false, `${mode.name} confirm must not cause a loop`)
    const mainCalls = harness.calls.filter(
      (call) => call.method === 'select' && call.title?.startsWith('【计划审阅】'),
    ).length
    assert.equal(mainCalls, 1, `${mode.name} confirm exits instead of returning to the main page`)
  }
})

test('RPC rejects unavailable, throwing, malformed, and unknown select responses', async () => {
  let harness = createGuardedRpcCtx(() => '不存在的选项', 3)
  assert.equal(
    await withTimeout(
      review(harness.ctx, planFixture(), () => '', false),
      500,
    ),
    'back',
  )
  assert.equal(harness.state.exceeded, false)
  assert.equal(harness.state.total, 1)

  harness = createGuardedRpcCtx(() => 42, 3)
  assert.equal(
    await withTimeout(
      review(harness.ctx, planFixture(), () => '', false),
      500,
    ),
    'back',
  )
  assert.equal(harness.state.exceeded, false)
  assert.equal(harness.state.total, 1)

  let throwingCalls = 0
  const throwingCtx: any = {
    mode: 'rpc',
    hasUI: true,
    ui: {
      select() {
        throwingCalls += 1
        throw new Error('select failed')
      },
      confirm() {
        throw new Error('confirm must not be reached')
      },
      notify() {
        throw new Error('notify must not be reached')
      },
    },
  }
  assert.equal(
    await withTimeout(
      review(throwingCtx, planFixture(), () => '', false),
      500,
    ),
    'back',
  )
  assert.equal(throwingCalls, 1)

  const missingSelectCtx: any = {
    mode: 'rpc',
    hasUI: true,
    ui: {
      confirm() {
        throw new Error('confirm must not be reached')
      },
      notify() {
        throw new Error('notify must not be reached')
      },
    },
  }
  assert.equal(
    await withTimeout(
      review(missingSelectCtx, planFixture(), () => '', false),
      500,
    ),
    'back',
  )
})

test('RPC task and decision navigation terminate on invalid choices and last-page pagination', async () => {
  const mainNext = createGuardedRpcCtx(() => '下一页', 40)
  assert.equal(
    await withTimeout(
      review(mainNext.ctx, planFixture(), () => '', false),
      500,
    ),
    'back',
  )
  assert.equal(mainNext.state.exceeded, false, 'main pagination must stop at the last page')
  assert.ok(mainNext.state.total >= 2 && mainNext.state.total <= 20)

  const invalidTask = createGuardedRpcCtx((call) => {
    if (call.method !== 'select') throw new Error('unexpected confirm')
    if (call.title?.startsWith('【计划审阅】')) return '打开任务详情…'
    if (call.title?.includes('选择任务')) return '不存在的任务'
    throw new Error(`unexpected RPC call: ${JSON.stringify(call)}`)
  }, 8)
  assert.equal(
    await withTimeout(
      review(invalidTask.ctx, planFixture(), () => '', false),
      500,
    ),
    'back',
  )
  assert.equal(invalidTask.state.exceeded, false)
  assert.equal(invalidTask.state.total, 2)

  const invalidDetail = createGuardedRpcCtx((call) => {
    if (call.method !== 'select') throw new Error('unexpected confirm')
    if (call.title?.startsWith('【计划审阅】')) return '打开任务详情…'
    if (call.title?.includes('选择任务')) {
      return call.options?.find((option) => option.includes('1. 实现审阅组件'))
    }
    if (call.title?.startsWith('【任务详情】（')) return '不存在的详情操作'
    throw new Error(`unexpected RPC call: ${JSON.stringify(call)}`)
  }, 8)
  assert.equal(
    await withTimeout(
      review(invalidDetail.ctx, planFixture(), () => 'detail', false),
      500,
    ),
    'back',
  )
  assert.equal(invalidDetail.state.exceeded, false)
  assert.equal(invalidDetail.state.total, 3)

  const manyTasks = planFixture({
    decisions: [],
    tasks: Array.from({ length: 9 }, (_, index) => ({
      id: `T${index + 1}`,
      title: `任务 ${index + 1}`,
      dependsOn: [],
    })),
  })
  let taskListSelections = 0
  const taskPagination = createGuardedRpcCtx((call) => {
    if (call.method !== 'select') throw new Error('unexpected confirm')
    if (call.title?.startsWith('【计划审阅】')) return '打开任务详情…'
    if (call.title?.includes('选择任务')) {
      taskListSelections += 1
      return '下一页'
    }
    throw new Error(`unexpected RPC call: ${JSON.stringify(call)}`)
  }, 8)
  assert.equal(
    await withTimeout(
      review(taskPagination.ctx, manyTasks, () => '', false),
      500,
    ),
    'back',
  )
  assert.equal(taskPagination.state.exceeded, false)
  assert.equal(taskListSelections, 2, 'task pagination advances once and rejects an unoffered next page')

  const manyDecisions = planFixture({
    tasks: [],
    decisions: Array.from({ length: 9 }, (_, index) => ({ id: `D${index + 1}`, text: `决策 ${index + 1}` })),
  })
  let decisionListSelections = 0
  const decisionPagination = createGuardedRpcCtx((call) => {
    if (call.method !== 'select') throw new Error('unexpected confirm')
    if (call.title?.startsWith('【计划审阅】')) return '打开决策详情…'
    if (call.title?.includes('选择决策')) {
      decisionListSelections += 1
      return '下一页'
    }
    throw new Error(`unexpected RPC call: ${JSON.stringify(call)}`)
  }, 8)
  assert.equal(
    await withTimeout(
      review(decisionPagination.ctx, manyDecisions, () => '', false),
      500,
    ),
    'back',
  )
  assert.equal(decisionPagination.state.exceeded, false)
  assert.equal(decisionListSelections, 2, 'decision pagination must stop at the last page')

  const longDetail = Array.from({ length: 90 }, (_, index) => `详情行 ${index + 1}`).join('\n')
  let detailLoads = 0
  let detailSelections = 0
  const detailPagination = createGuardedRpcCtx((call) => {
    if (call.method !== 'select') throw new Error('unexpected confirm')
    if (call.title?.startsWith('【计划审阅】')) return '打开任务详情…'
    if (call.title?.includes('选择任务')) {
      return call.options?.find((option) => option.includes('1. 实现审阅组件'))
    }
    if (call.title?.startsWith('【任务详情】（')) {
      detailSelections += 1
      return '下一页'
    }
    throw new Error(`unexpected RPC call: ${JSON.stringify(call)}`)
  }, 40)
  assert.equal(
    await withTimeout(
      review(
        detailPagination.ctx,
        planFixture(),
        () => {
          detailLoads += 1
          return longDetail
        },
        false,
      ),
      500,
    ),
    'back',
  )
  assert.equal(detailPagination.state.exceeded, false, 'detail pagination must stop at the last page')
  assert.ok(detailSelections >= 2 && detailSelections <= 20)
  assert.equal(detailLoads, 1, 'detail loader is cached during RPC pagination')
})

function createPanelHarness(
  options: { mode?: 'fullscreen' | 'regular'; columns?: number; rows?: number } = {},
) {
  const makeLine = (text: string) => ({
    children: [] as any[],
    render(width: number) {
      return [text.padEnd(Math.max(0, width)).slice(0, Math.max(0, width))]
    },
    invalidate() {},
  })
  const doc = makeLine('transcript')
  const transcript = {
    children: [doc],
    primary: true,
    render(width: number) {
      return doc.render(width)
    },
    invalidate() {},
  }
  const widgetBox = {
    children: [] as any[],
    render(width: number) {
      return this.children.flatMap((child: any) => [...child.render(width)])
    },
    invalidate() {},
  }
  const editor = makeLine('editor')
  const footer = makeLine('footer')
  const rendererChildren = [doc, widgetBox, editor, footer]
  const dock = {
    children: [widgetBox, editor, footer],
    render(width: number) {
      return this.children.flatMap((child: any) => [...child.render(width)])
    },
    invalidate() {},
  }
  const originalRoot = {
    children: [transcript, dock],
    render(width: number) {
      return [...transcript.render(width), ...dock.render(width)]
    },
    invalidate() {},
  }
  const tui: any = {
    mode: options.mode ?? 'fullscreen',
    terminal: { columns: options.columns ?? 120, rows: options.rows ?? 30 },
    children: rendererChildren,
    layoutRoot: originalRoot,
    renders: 0,
    setLayoutRoot(component: any) {
      this.layoutRoot = component
    },
    requestRender() {
      this.renders += 1
    },
  }
  const setWidgetCalls: Array<{ key: string; content: any; options?: any }> = []
  const ctx: any = {
    mode: 'tui',
    hasUI: true,
    ui: {
      setWidget(key: string, content: any, widgetOptions?: any) {
        setWidgetCalls.push({ key, content, options: widgetOptions })
        if (typeof content === 'function') {
          widgetBox.children = [content(tui, plainTheme)]
        } else if (content === undefined) {
          widgetBox.children = []
        } else {
          widgetBox.children = []
        }
      },
    },
  }
  return { tui, ctx, widgetBox, originalRoot, setWidgetCalls }
}

test('shared panel uses right pane, prioritizes plan, falls back compactly on narrow screens, and restores root', async () => {
  const harness = createPanelHarness()
  const todoLines = Array.from({ length: 36 }, (_, index) => {
    const prefix = `待办 ${String(index + 1).padStart(2, '0')}`
    return index === 0 ? `${prefix}\x1b[31m红\x1b[0m` : prefix
  })
  updatePanel(harness.ctx, 'todo', todoLines)
  assert.equal(harness.setWidgetCalls.length, 1)
  await Promise.resolve()
  assert.notEqual(harness.tui.layoutRoot, harness.originalRoot, 'fullscreen host receives a split layout')

  let wide = harness.tui.layoutRoot.render(120).join('\n')
  assert.equal(harness.tui.layoutRoot.render(120).length, 30)
  assert.ok(wide.includes('任务状态') && wide.includes('待办 01红'))
  assert.equal(wide.includes('\x1b[31m'), false)
  assert.ok(wide.includes('还有 9 行'), 'overflowing todo lines are summarized')
  assert.equal(wide.includes('待办 36'), false, 'pane viewport only shows what fits')

  updatePanel(harness.ctx, 'plan', ['计划一', '计划二\x07'])
  assert.equal(harness.setWidgetCalls.length, 1, 'owner updates reuse the mounted controller')
  wide = harness.tui.layoutRoot.render(120).join('\n')
  assert.ok(wide.includes('计划状态') && wide.includes('计划一'))
  assert.equal(wide.includes('待办 01红'), false, 'plan takes priority over todo')
  assert.equal(
    plain(wide).includes('\x07'),
    false,
    'user control characters are stripped before pane composition',
  )

  harness.tui.terminal.columns = 70
  const narrow = harness.tui.layoutRoot.render(70)
  assert.ok(narrow.length <= 7, 'narrow fallback uses only a few widget rows')
  assert.ok(narrow.some((line: string) => line.includes('计划状态')))
  assert.ok(narrow.some((line: string) => line.includes('计划一')))
  assert.ok(narrow.every((line: string) => visibleWidth(line) <= 70))
  assert.equal(harness.tui.layoutRoot.render(70).length, 6)

  harness.tui.terminal.columns = 120
  assert.equal(harness.tui.layoutRoot.render(120).length, 30, 'widening restores the right pane')

  updatePanel(harness.ctx, 'plan', [])
  wide = harness.tui.layoutRoot.render(120).join('\n')
  assert.ok(wide.includes('任务状态') && wide.includes('待办 01红'), 'removing plan restores todo')

  updatePanel(harness.ctx, 'todo', [])
  assert.equal(
    harness.tui.layoutRoot,
    harness.originalRoot,
    'removing the last owner restores the original layout root',
  )
  assert.equal(harness.widgetBox.children.length, 0, 'widget registration is released')
  assert.equal(harness.setWidgetCalls.at(-1)?.content, undefined)
})

test('shared panel falls back to a compact widget outside fullscreen and uses string widgets in RPC', async () => {
  const regular = createPanelHarness({ mode: 'regular' })
  updatePanel(regular.ctx, 'todo', ['进行中', '下一步', '更多事项'])
  await Promise.resolve()
  const controller = regular.widgetBox.children[0]
  assert.ok(controller, 'widget factory creates a controller')
  const lines = [...controller.render(60)]
  assert.equal(lines.length, 3)
  assert.ok(lines.every((line: string) => visibleWidth(line) <= 60))
  assert.match(lines.join('\n'), /任务状态/)
  assert.equal(regular.tui.layoutRoot, regular.originalRoot)

  updatePanel(regular.ctx, 'todo', [])
  assert.equal(regular.setWidgetCalls.at(-1)?.content, undefined)

  const calls: Array<{ key: string; content: any }> = []
  const rpcCtx: any = {
    mode: 'rpc',
    hasUI: true,
    ui: {
      setWidget(key: string, content: any) {
        calls.push({ key, content })
      },
    },
  }
  updatePanel(rpcCtx, 'plan', ['A\x1b[31mX\x1b[0m', 'B', 'C', 'D'])
  const content = calls.at(-1)?.content
  assert.ok(Array.isArray(content))
  assert.equal(content.length, 3)
  assert.ok(content.join('\n').includes('计划状态'))
  assert.ok(content.join('\n').includes('还有 3 行'))
  assert.equal(content.join('\n').includes('\x1b[31m'), false)
  updatePanel(rpcCtx, 'plan', [])
  assert.equal(calls.at(-1)?.content, undefined)
})

test('shared panel state survives independent bundles and remounts after host disposal', async () => {
  const bundleA: any = await import('../src/common/panel.ts?bundle=shared-a')
  const bundleB: any = await import('../src/common/panel.ts?bundle=shared-b')
  const harness = createPanelHarness()

  bundleA.updatePanel(harness.ctx, 'plan', ['方案甲'])
  assert.equal(harness.setWidgetCalls.length, 1)
  await Promise.resolve()
  assert.notEqual(harness.tui.layoutRoot, harness.originalRoot)

  bundleB.updatePanel(harness.ctx, 'todo', ['待办乙'])
  assert.equal(harness.setWidgetCalls.length, 1, 'independent bundles reuse one controller')
  let wide = harness.tui.layoutRoot.render(120).join('\n')
  assert.ok(wide.includes('计划状态') && wide.includes('方案甲'))
  assert.equal(wide.includes('待办乙'), false, 'plan priority is shared across bundles')

  bundleB.updatePanel(harness.ctx, 'plan', [])
  assert.equal(harness.setWidgetCalls.length, 1, 'clearing one owner must not replace the widget')
  wide = harness.tui.layoutRoot.render(120).join('\n')
  assert.ok(wide.includes('任务状态') && wide.includes('待办乙'), 'bundle B can clear plan and reveal todo')

  const oldController = harness.widgetBox.children[0]
  assert.equal(typeof oldController?.dispose, 'function')
  oldController.dispose()
  assert.equal(harness.tui.layoutRoot, harness.originalRoot, 'host disposal restores the original root')

  bundleA.updatePanel(harness.ctx, 'todo', ['重载后的待办'])
  await Promise.resolve()
  assert.equal(harness.setWidgetCalls.length, 2, 'disposed shared controller is replaced after reload')
  assert.notEqual(harness.tui.layoutRoot, harness.originalRoot)
  wide = harness.tui.layoutRoot.render(120).join('\n')
  assert.ok(wide.includes('任务状态') && wide.includes('重载后的待办'))

  bundleB.updatePanel(harness.ctx, 'todo', [])
  assert.equal(harness.tui.layoutRoot, harness.originalRoot)
  assert.equal(harness.widgetBox.children.length, 0)
  assert.equal(harness.setWidgetCalls.at(-1)?.content, undefined)
})

test('shared panel state is isolated by the actual UI instance across bundles', async () => {
  const bundleA: any = await import('../src/common/panel.ts?bundle=isolated-a')
  const bundleB: any = await import('../src/common/panel.ts?bundle=isolated-b')
  const first = createPanelHarness()
  const second = createPanelHarness()

  bundleA.updatePanel(first.ctx, 'plan', ['界面甲'])
  bundleB.updatePanel(second.ctx, 'todo', ['界面乙'])
  await Promise.resolve()
  assert.equal(first.setWidgetCalls.length, 1)
  assert.equal(second.setWidgetCalls.length, 1)
  assert.notEqual(first.tui.layoutRoot, first.originalRoot)
  assert.notEqual(second.tui.layoutRoot, second.originalRoot)

  bundleB.updatePanel(first.ctx, 'plan', [])
  assert.equal(first.tui.layoutRoot, first.originalRoot)
  assert.notEqual(second.tui.layoutRoot, second.originalRoot)
  const wide = second.tui.layoutRoot.render(120).join('\n')
  assert.ok(wide.includes('任务状态') && wide.includes('界面乙'))
  assert.equal(wide.includes('界面甲'), false)

  bundleA.updatePanel(second.ctx, 'todo', [])
  assert.equal(second.tui.layoutRoot, second.originalRoot)
})

test('short plans skip empty review sections in TUI and RPC', async () => {
  const plan = planFixture({ decisions: [], tasks: [], changes: [], acceptance: [] })
  const tui = createTuiHarness(plan)
  const text = plain(render(tui))
  assert.doesNotMatch(text, /关键决策|任务 \(0\)|变更摘要|验收标准/)
  assert.match(text, /批准并仅保存/)
  press(tui, 'escape')
  assert.equal(await withTimeout(tui.resultPromise), 'back')

  const rpc = createRpcCtx(({ options }) => options?.includes('下一页') ? '下一页' : '返回')
  assert.equal(await review(rpc.ctx, plan, () => ''), 'back')
  assert.equal(rpc.calls.length, 2)
  assert.match(rpc.calls[1].title!, /计划正文/)
  assert.doesNotMatch(JSON.stringify(rpc.calls), /打开任务|打开决策|验收标准/)
})
