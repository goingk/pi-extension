import { readFileSync, realpathSync, statSync } from 'node:fs'
import { relative } from 'node:path'
import {
  createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager,
  type AgentSession,
} from '@earendil-works/pi-coding-agent'
import type { Runner, RunnerOptions } from './contracts.ts'
import { createRules, physicalPath, within } from './rules-agents.ts'
import { selectTools } from './runner-tools.ts'
import { sharedRuntime } from './pi-compat.ts'
import { projectHandoffs } from './handoff.ts'
import { workReads } from './work-read.ts'

const temporary = new Map<string, SessionManager>()

export function forgetSession(id: string) {
  temporary.delete(id)
}

function openSession(opts: RunnerOptions) {
  const { parentFile, childFile, childId, cwd, dir } = opts
  if (!parentFile) {
    if (childFile) throw Error('Temporary parent cannot open a persistent child session')
    if (childId) {
      const found = temporary.get(childId)
      if (!found || relative(found.getCwd(), cwd)) throw Error('Temporary child session expired')
      return found
    }
    return SessionManager.inMemory(cwd)
  }
  if (!childFile && !childId) return SessionManager.create(cwd, dir, { parentSession: parentFile })
  if (!childFile || !childId) throw Error('Missing child session ID or path')
  // Pi opens missing paths as new sessions and ignores malformed JSONL lines.
  // Validate before opening so a broken transcript never starts fresh work.
  const file = realpathSync.native(childFile)
  if (!within(physicalPath(dir), file) || !statSync(file).isFile()) throw Error('Invalid child session path')
  const lines = readFileSync(file, 'utf8').trim().split(/\r?\n/)
  const ids = new Set<string>()
  for (const [index, line] of lines.entries()) {
    let entry
    try { entry = JSON.parse(line) } catch { throw Error('Corrupt child session at line ' + (index + 1)) }
    if (!index) {
      if (entry?.type !== 'session' || entry.id !== childId ||
          !entry.parentSession || relative(parentFile, entry.parentSession) ||
          !entry.cwd || relative(cwd, entry.cwd)) throw Error('Child ID, parent or working directory mismatch')
    } else {
      if (!entry?.id || ids.has(entry.id) || (entry.parentId !== null && !ids.has(entry.parentId)))
        throw Error('Corrupt child branch at line ' + (index + 1))
      ids.add(entry.id)
    }
  }
  if (!ids.size) throw Error('Child session has no history')
  const manager = SessionManager.open(file, dir)
  if (manager.getSessionId() !== childId) throw Error('Child session ID changed')
  return manager
}

async function resolveModel({ role, ctx }: RunnerOptions) {
  const name = role.model
  const slash = name?.indexOf('/') ?? -1
  const model = name ? ctx.modelRegistry.find(name.slice(0, slash), name.slice(slash + 1)) : ctx.model
  if (!model) throw Error('Model unavailable ' + (name ?? 'no parent model selected'))
  const label = model.provider + '/' + model.id
  if (name && label !== name) throw Error('Model name mismatch ' + name)
  const runtime = sharedRuntime(ctx.modelRegistry)
  if (!ctx.modelRegistry.hasConfiguredAuth(model) && await runtime.checkAuth(model.provider) === undefined)
    throw Error('Missing model credentials ' + label)
  return { model, label, runtime, thinkingLevel: role.thinking ?? ctx.thinkingLevel ?? 'off' }
}

async function release(session: AgentSession) {
  try {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' })
  } finally {
    session.dispose()
  }
}

function cancelled() {
  return new DOMException('Subtask aborted', 'AbortError')
}

function messageText(content: string | Array<{ type: string; text?: string }>) {
  return typeof content === 'string' ? content : content.flatMap(c => c.type === 'text' ? [c.text] : []).join('\n')
}

function attach(session: AgentSession, opts: RunnerOptions, label: string): Runner {
  let stopped = false
  let disposed = false
  let running: Promise<string> | undefined
  let accepting = false
  let finalText = ''
  let failure: Error | undefined
  const deliveries = new Set<Promise<void>>()
  const manager = session.sessionManager

  function cancel() {
    stopped = true
    accepting = false
    return session.abort()
  }
  const onAbort = () => { void cancel() }
  opts.signal.addEventListener('abort', onAbort, { once: true })
  const unsubscribe = session.subscribe(event => {
    if (event.type === 'agent_start' && stopped) void cancel()
    if (event.type === 'agent_settled') {
      accepting = false
      if (event.aborted) failure = cancelled()
    }
    if (event.type === 'tool_execution_start' || event.type === 'tool_execution_end') {
      const started = event.type === 'tool_execution_start'
      opts.onTool?.(event.toolCallId, event.toolName, started)
      opts.onActivity(started ? 'Calling ' + event.toolName : 'Processing results')
    }
    if (event.type !== 'message_end') return
    const message = event.message
    if (message.role === 'user' && opts.onDelivered) {
      const text = messageText(message.content)
      // message_end listeners run immediately before Pi appends this entry.
      queueMicrotask(() => {
        const entry = manager.getLeafEntry()
        if (entry?.type === 'message' && entry.message.role === 'user' && entry.message.timestamp === message.timestamp) {
          try { opts.onDelivered?.(text) } catch (err) {
            failure = err instanceof Error ? err : Error(String(err))
            void cancel()
          }
        }
      })
    }
    if (message.role === 'assistant') {
      finalText = message.content.flatMap(c => c.type === 'text' ? [c.text] : []).join('\n').trim()
      failure = message.stopReason === 'aborted' ? cancelled() :
        message.stopReason === 'error' ? Error('Model request failed ' + label + (message.errorMessage ? ' ' + message.errorMessage : '')) :
        message.stopReason === 'length' ? Error('Child output truncated') : undefined
    }
  })

  async function execute(prompt: string) {
    accepting = true
    finalText = ''
    failure = undefined
    try {
      await session.prompt(prompt, { source: 'extension', expandPromptTemplates: false })
    } finally {
      accepting = false
      await session.waitForIdle()
      await Promise.allSettled(deliveries)
    }
    if (stopped || opts.signal.aborted) throw cancelled()
    if (failure) throw failure
    if (!finalText) throw Error('No text returned by child')
    return finalText
  }

  return {
    file: manager.getSessionFile(), id: manager.getSessionId(), model: label, thinking: session.thinkingLevel,
    async run(prompt) {
      if (disposed || stopped || opts.signal.aborted) throw cancelled()
      if (running) throw Error('Child session already running')
      running = execute(prompt)
      try { return await running } finally { running = undefined }
    },
    async steer(message) {
      if (!accepting || stopped || disposed || opts.signal.aborted) throw Error('Child session no longer accepts messages')
      const delivery = session.steer(message, undefined, { source: 'extension' }).then(result => {
        if (result !== 'queued') throw Error('Extension intercepted follow-up')
      })
      deliveries.add(delivery)
      try { await delivery } finally { deliveries.delete(delivery) }
    },
    pending: () => [...session.getSteeringMessages(), ...session.getFollowUpMessages()],
    hasMessage(id) {
      return manager.getBranch().some(entry => entry.type === 'message' && entry.message.role === 'user' &&
        messageText(entry.message.content).includes('[message ' + id + ']'))
    },
    async abort() {
      await cancel()
      await running?.catch(() => {})
    },
    async dispose() {
      if (disposed) return
      disposed = true
      opts.signal.removeEventListener('abort', onAbort)
      if (running) await this.abort()
      unsubscribe()
      await release(session)
    },
  }
}

export async function createRunner(opts: RunnerOptions): Promise<Runner> {
  const { ctx, role, agentDir, cwd, signal } = opts
  signal.throwIfAborted()
  const { model, label, runtime, thinkingLevel } = await resolveModel(opts)
  const scope = await selectTools(opts)
  const rules = createRules(cwd, agentDir, role.instructions)
  const reads = opts.currentWork && role.tools.includes('read') ? workReads(opts.currentWork, opts.refsOnly) : undefined
  const settingsManager = SettingsManager.inMemory({
    ...opts.pi.getSettings(), packages: [], extensions: [], prompts: [], skills: [], themes: [],
    cacheWarming: 'off',
  }, { projectTrusted: ctx.isProjectTrusted() })
  const loader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    additionalExtensionPaths: scope.paths,
    extensionFactories: [
      ...scope.factories, rules.extension, ...(opts.currentWork && opts.childId ? [projectHandoffs] : []),
      ...(reads ? [reads.resolve, reads.verify] : []),
    ],
    extensionsOverride: reads?.order,
    noContextFiles: true, agentsFilesOverride: () => ({ agentsFiles: rules.initial }),
    systemPrompt: '', systemPromptOverride: () => !reads ? role.prompt : role.prompt +
      '\n\nFor Work index details, reuse visible reads of the same ref/version. Read missing sections at <ref>/<counts key>. ' +
      (opts.refsOnly ? 'Only assigned work sections are readable.' :
        'Use assigned records only by default. Search files only for project work requested by the parent. Parent plans live in a separate session.') +
      ' Report missing criteria as unverified.',
    appendSystemPrompt: [],
  })
  await loader.reload()
  signal.throwIfAborted()
  const error = loader.getExtensions().errors[0]
  if (error) throw Error('Extension load failed ' + error.path + ' ' + error.error)
  const manager = openSession(opts)
  const { session } = await createAgentSession({
    cwd, agentDir, settingsManager, sessionManager: manager, resourceLoader: loader,
    tools: scope.names, excludeTools: scope.exclude, model, modelRuntime: runtime, thinkingLevel,
  })
  try {
    if (role.thinking && session.thinkingLevel !== role.thinking)
      throw Error(label + ' does not support thinking level ' + role.thinking)
    signal.throwIfAborted()
    let extensionError: string | undefined
    await session.bindExtensions({ onError: error => { extensionError = error.error } })
    if (extensionError) throw Error('Child extension initialization failed ' + extensionError)
    if (session.model?.id !== model.id || session.model.provider !== model.provider)
      throw Error('Child extension changed model ' + label)
    scope.validate(session.getAllTools())
    signal.throwIfAborted()
    if (!opts.parentFile) temporary.set(manager.getSessionId(), manager)
    return attach(session, opts, label)
  } catch (err) {
    await release(session)
    throw err
  }
}
