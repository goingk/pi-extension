import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { cleanupSessionResources } from "@earendil-works/pi-ai";
import { getAgentDir, VERSION, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, SelectList, Spacer, Text } from "@earendil-works/pi-tui";
import { catalog, localizeLines, localizeText } from "./adapters.ts";
import { inventory, staticFields } from "./inventory.ts";
import { getHooks, nativeHints, type RenderState } from "./render.ts";
import { Storage, translateBatch, type Candidate } from "./storage.ts";

type Choice = { value: string; label: string; description?: string };
type AvailableModel = ReturnType<ExtensionContext["modelRegistry"]["getAvailable"]>[number];
type BatchOutcome = {
  fatal: boolean;
  recoverable: boolean;
  failure?: string;
};
const noItems = { render: () => [], invalidate() {} };
const INITIAL_BATCH_ITEMS = 12;
const INITIAL_BATCH_CHARS = 3000;
// 12 -> 6 -> 3 -> 2 -> 1 keeps every recoverable failure bounded to five requests.
const MAX_TIMEOUT_SPLITS = 4;
const REQUEST_TIMEOUT_MS = 45000;
const extraGlossary = ["Pi", "Subagents", "Smart Compact", "Plan Mode", "Tool", "Skill", "MCP", "TUI", "GitHub", "HTML", "JSONL", "OAuth", "API", "JSON", "Markdown", "Windows", "macOS", "Linux", "Agent", "OpenAI", "Anthropic", "Google", "Radius", "Ctrl", "Alt", "Shift", "Enter", "Esc", "Tab", "Backspace", "Space", "PageUp", "PageDown"];

function candidateKey(entry: Candidate): string {
  return JSON.stringify([entry.owner, entry.role, entry.source]);
}

function providerFailure(errorMessage: string | undefined): string {
  const detail = errorMessage ?? "";
  if (/MissingSessionID|missing x-opencode-session/i.test(detail)) return "模型服务未收到翻译请求的会话标识";
  const status = /^\s*(?:HTTP\s+)?([45]\d\d)\b/i.exec(detail)?.[1];
  if (status === "401" || status === "403") return `模型服务拒绝访问（HTTP ${status}）`;
  if (status === "429") return "模型服务请求受限（HTTP 429）";
  if (status) return `模型服务拒绝了请求（HTTP ${status}）`;
  if (/fetch failed|ECONN|ENOTFOUND|ETIMEDOUT|\bnetwork\b/i.test(detail)) return "无法连接到模型服务";
  return "翻译模型请求失败";
}

function refreshFailure(error: unknown, validated: boolean, received: boolean): string {
  if (validated) return "无法保存本地译文";
  if (errorName(error) === "TimeoutError") return "翻译模型请求超时";
  if (received) return "模型返回的译文格式或占位符未通过校验";
  return providerFailure(error instanceof Error ? error.message : undefined);
}

function errorName(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || !("name" in value)) return undefined;
  return typeof value.name === "string" ? value.name : undefined;
}

function isTimeoutFailure(error: unknown, signal?: AbortSignal): boolean {
  return errorName(error) === "TimeoutError" || errorName(signal?.reason) === "TimeoutError";
}

async function choose(ctx: ExtensionContext, title: string, items: Choice[], selected?: string) {
  if (!items.length) return undefined;
  return ctx.ui.custom<string | undefined>((tui, theme, _kb, done) => {
    const list = new SelectList(items, Math.min(items.length, 12), {
      selectedPrefix: (text) => theme.fg("accent", text),
      selectedText: (text) => theme.fg("accent", text),
      description: (text) => theme.fg("muted", text),
      scrollInfo: (text) => theme.fg("dim", text),
      noMatch: (text) => theme.fg("warning", text),
    });
    const index = items.findIndex((item) => item.value === selected);
    if (index >= 0) list.setSelectedIndex(index);
    list.onSelect = (item) => done(item.value);
    list.onCancel = () => done(undefined);
    const panel = new Container();
    panel.addChild(new Text(theme.bold(theme.fg("accent", title)), 1, 0));
    panel.addChild(new Spacer(1));
    panel.addChild(list);
    return Object.assign(panel, {
      capturesViewportInput: true,
      handleInput(data: string) { list.handleInput(data); tui.requestRender(); },
      handleMouse(event: any) {
        if (event.y < 2) return undefined;
        return list.handleMouse?.({ ...event, y: event.y - 2 });
      },
    });
  });
}

class SessionUI {
  readonly store = new Storage(join(getAgentDir(), "ui-zh"), VERSION);
  readonly pending = new Map<string, Candidate>();
  readonly unsupported = new Set<string>();
  readonly abort = new AbortController();
  host: any;
  tui?: { requestRender(force?: boolean): void };
  paint?: RenderState;
  refresh?: AbortController;
  ready = false;

  async start(ctx: ExtensionContext) {
    const hooks = getHooks();
    await ctx.ui.custom<void>((tui, _theme, _keys, done) => {
      this.host = hooks.attach(tui, this.createDormantState());
      this.tui = tui;
      done();
      return noItems;
    }, { overlay: true });
    if (!this.host || !this.tui || this.abort.signal.aborted) return;
    const resourceLoader = this.host.session?.resourceLoader;
    const sources = await inventory(resourceLoader?.getExtensions?.().extensions ?? []);
    if (this.abort.signal.aborted) return;
    await this.store.init(sources.versions);
    if (this.abort.signal.aborted) return;

    const descriptions = new Map<string, string>();
    const runner = this.host.session?.extensionRunner;
    const commandSources = new Map<string, string>();
    for (const command of runner?.getRegisteredCommands?.() ?? []) {
      const owner = sources.pathOwner(command.sourceInfo?.path ?? "") ?? (command.sourceInfo?.source === "builtin" ? "pi" : undefined);
      if (owner) commandSources.set(command.invocationName, owner);
    }
    for (const skill of resourceLoader?.getSkills?.().skills ?? []) {
      commandSources.set(`skill:${skill.name}`, sources.pathOwner(skill.sourceInfo?.path ?? "") ?? "pi");
    }
    for (const command of this.host.createBaseAutocompleteProvider?.()?.commands ?? []) {
      const name = command.name ?? command.value;
      if (typeof name !== "string") continue;
      const owner = commandSources.get(name) ?? "pi";
      descriptions.set(name, owner);
      const source = command.description?.replace(/^\[[upt](?::[^\]\n]+)?\]\s*/, "");
      if (source) this.lookup(owner, "description", source);
    }
    for (const [owner] of sources.versions) {
      if (owner === "ui-zh") continue;
      const adapter = sources.packages.get(owner) ?? owner;
      for (const item of catalog(adapter)) this.lookup(owner, item.role, item.source);
      for (const [source, role] of nativeHints) if (owner === "pi" || role !== "chrome") this.lookup(owner, role, source);
    }
    for (const item of await staticFields(sources.roots, sources.packages)) this.lookup(item.owner, item.role, item.source);
    if (this.abort.signal.aborted) return;

    const plan = [...sources.packages].find(([, name]) => name === "@narumitw/pi-plan-mode")?.[0];
    if (plan) {
      for (const tool of runner?.getAllRegisteredTools?.() ?? []) {
        const description = tool.definition?.description;
        if (typeof description === "string") this.lookup(plan, "description", description);
      }
    }
    this.paint = {
      ownerFromStack: sources.ownerFromStack,
      commandOwner: (command) => descriptions.get(command) ?? commandSources.get(command),
      lookup: (owner, role, source) => this.lookup(owner, role, source),
      text: (text, owner, lookup, width) => localizeText(text, sources.packages.get(owner) ?? owner, lookup, width),
      lines: (lines, owner, lookup, width) => localizeLines(lines, sources.packages.get(owner) ?? owner, lookup, width),
      unsupported: (owner) => this.unsupported.add(owner),
    };
    hooks.attach(this.tui, this.paint);
    this.ready = true;
    hooks.repaint(this.host);
  }

  createDormantState(): RenderState {
    return this.paint = {
      ownerFromStack: () => undefined,
      commandOwner: () => undefined,
      lookup: (_owner, _role, source) => source,
      text: (text) => text,
      lines: (lines) => lines,
      unsupported: () => {},
    };
  }

  close() {
    this.abort.abort();
    this.refresh?.abort();
    if (this.tui && this.paint) getHooks().detach(this.tui, this.paint);
  }

  lookup(owner: string, role: string, source: string): string {
    if (owner === "ui-zh" || !/[a-z]{2,}/i.test(source) || /[\x00-\x08\x0b-\x1f\x7f-\x9f]/u.test(source) || source.length > 3200) return source;
    const candidate = { owner, role: role.endsWith(".settings-label") ? "label" : role, source };
    const translation = this.store.lookup(candidate);
    if (translation === undefined) {
      if (this.pending.size < 6000) this.pending.set(candidateKey(candidate), candidate);
      return source;
    }
    return this.store.enabled ? translation : source;
  }

  async toggle(ctx: ExtensionContext) {
    await this.store.setEnabled(!this.store.enabled);
    getHooks().repaint(this.host);
    ctx.ui.notify(this.store.enabled ? "中文显示已开启" : "已切换到原文", "info");
  }

  async pickModel(ctx: ExtensionContext): Promise<AvailableModel | undefined> {
    const models = ctx.modelRegistry.getAvailable();
    const key = (model: AvailableModel) => `${model.provider}/${model.id}`;
    if (!models.length) {
      ctx.ui.notify("Pi 当前没有可用的聊天模型", "warning");
      return;
    }
    const current = this.store.model;
    const id = await choose(ctx, "选择翻译模型", models.map((model) => ({ value: key(model), label: key(model) })),
      current ? `${current.provider}/${current.id}` : ctx.model && key(ctx.model));
    const model = models.find((entry) => key(entry) === id);
    if (model) await this.store.setModel({ provider: model.provider, id: model.id });
    return model;
  }

  async update(ctx: ExtensionContext) {
    if (this.refresh) return;
    const pending = [...this.pending.values()].filter((entry) => this.store.lookup(entry) === undefined);
    if (!pending.length) {
      ctx.ui.notify("已识别的菜单文案都有译文", "info");
      return;
    }
    const selected = this.store.model;
    const available = selected && ctx.modelRegistry.getAvailable().find((model) => model.provider === selected.provider && model.id === selected.id);
    const model = available ?? await this.pickModel(ctx);
    if (!model || this.abort.signal.aborted) return;
    const controller = new AbortController();
    this.refresh = controller;
    // Pi uses this ID to route provider requests, independently of the chat session.
    const sessionId = randomUUID();
    const glossary = [...extraGlossary];
    for (const tool of this.host.session?.extensionRunner?.getAllRegisteredTools?.() ?? []) if (tool.definition?.name) glossary.push(tool.definition.name);
    for (const skill of this.host.session?.resourceLoader?.getSkills?.().skills ?? []) if (skill.name) glossary.push(skill.name);
    for (const item of ctx.modelRegistry.getAvailable()) glossary.push(item.id, item.provider, item.name);
    let completed = 0;
    let visited = 0;
    let failure: string | undefined;
    const signal = AbortSignal.any([controller.signal, this.abort.signal]);
    try {
      await ctx.ui.custom<void>((tui, theme, kb, done) => {
        let finished = false;
        const finish = () => { if (!finished) { finished = true; done(); } };
        const run = async () => {
          const requestBatch = async (batch: Candidate[], timeoutMs: number): Promise<BatchOutcome> => {
            let received = false;
            let validated = false;
            let requestFailure: string | undefined;
            let requestSignal: AbortSignal | undefined;
            try {
              requestSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
              const translated = await translateBatch(batch, async (systemPrompt, content, batchSignal) => {
                const message = await ctx.modelRegistry.streamSimple(model, {
                  systemPrompt, messages: [{ role: "user", content, timestamp: Date.now() }],
                }, {
                  maxTokens: Math.min(model.maxTokens, 7000),
                  cacheRetention: "none",
                  sessionId,
                  reasoning: "off",
                  signal: batchSignal,
                }).result();
                received = message.stopReason === "stop" || message.stopReason === "length";
                if (message.stopReason !== "stop" || message.content.some((part) => part.type === "toolCall")) {
                  requestFailure = message.stopReason === "length" ? "模型的译文输出被截断" : providerFailure(message.errorMessage);
                  throw new Error(requestFailure);
                }
                return message.content.filter((part) => part.type === "text").map((part) => part.text).join("");
              }, requestSignal, glossary);
              validated = true;
              if (signal.aborted) return { fatal: false, recoverable: false };
              await this.store.save(translated);
              for (const { candidate } of translated) this.pending.delete(candidateKey(candidate));
              completed += translated.length;
              return { fatal: false, recoverable: false };
            } catch (error) {
              if (signal.aborted) return { fatal: false, recoverable: false };
              const timedOut = isTimeoutFailure(error, requestSignal);
              const invalidResponse = received && !validated;
              const message = timedOut
                ? refreshFailure(requestSignal?.reason ?? error, false, false)
                : requestFailure ?? refreshFailure(error, validated, received);
              return {
                fatal: validated || (!received && !timedOut),
                recoverable: timedOut || invalidResponse,
                failure: message,
              };
            }
          };

          const requestWithRecovery = async (batch: Candidate[], splitDepth: number): Promise<BatchOutcome> => {
            const outcome = await requestBatch(batch, REQUEST_TIMEOUT_MS);
            if (signal.aborted || !outcome.recoverable || outcome.fatal || batch.length <= 1 || splitDepth >= MAX_TIMEOUT_SPLITS) {
              return outcome;
            }

            const splitAt = Math.ceil(batch.length / 2);
            const left = await requestWithRecovery(batch.slice(0, splitAt), splitDepth + 1);
            if (signal.aborted) return left;
            const right = await requestWithRecovery(batch.slice(splitAt), splitDepth + 1);
            if (signal.aborted) return right;
            return {
              fatal: left.fatal || right.fatal,
              recoverable: true,
              failure: right.failure ?? left.failure,
            };
          };

          let batchItems = INITIAL_BATCH_ITEMS;
          let batchChars = INITIAL_BATCH_CHARS;
          for (let start = 0; start < pending.length && !signal.aborted; ) {
            const batch: Candidate[] = [];
            let chars = 0;
            while (start < pending.length && batch.length < batchItems && chars < batchChars) {
              const entry = pending[start++];
              batch.push(entry);
              chars += entry.source.length;
            }
            const outcome = await requestWithRecovery(batch, 0);
            if (outcome.recoverable) {
              batchItems = Math.max(1, Math.floor(batch.length / 2));
              batchChars = Math.max(800, Math.floor(chars / 2));
            }
            if (outcome.failure) failure = outcome.failure;
            visited += batch.length;
            if (!signal.aborted) tui.requestRender();
            if (outcome.fatal) break;
          }
        };
        void Promise.resolve().then(run).finally(finish);
        return {
          render: (width: number) => new Text(theme.fg("accent", `正在更新译文 ${visited}/${pending.length}`) + "\nEsc 取消", 1, 0).render(width),
          invalidate() {},
          handleInput(data: string) { if (kb.matches(data, "tui.select.cancel")) controller.abort(); },
          dispose() { if (!finished) controller.abort(); },
        };
      });
      if (!this.abort.signal.aborted) {
        getHooks().repaint(this.host);
        let status = "更新完成";
        if (controller.signal.aborted) status = "更新已取消";
        else if (failure) status = completed > 0 ? "有部分译文待重试" : "更新失败";
        const detail = failure && !controller.signal.aborted ? `。${failure}` : "";
        ctx.ui.notify(`${status}，保存 ${completed} 条，余 ${this.pending.size} 条待更新${detail}`, detail ? "warning" : "info");
      }
    } finally {
      this.refresh = undefined;
      try { cleanupSessionResources(sessionId); } catch { /* Provider cleanup must not discard saved translations. */ }
    }
  }

  async panel(ctx: ExtensionContext) {
    let selected = "toggle";
    while (!this.abort.signal.aborted) {
      const model = this.store.model;
      const title = this.unsupported.size ? `Pi 菜单翻译 · ${this.unsupported.size} 个来源的自绘菜单待适配` : "Pi 菜单翻译";
      const action = await choose(ctx, title, [
        { value: "toggle", label: `中文显示 ${this.store.enabled ? "开" : "关"}`, description: "按 Enter 切换" },
        { value: "model", label: "翻译模型", description: model ? `${model.provider}/${model.id}` : "未选择" },
        { value: "update", label: "更新译文", description: `${this.pending.size} 条待更新` },
        ...(this.unsupported.size ? [{ value: "details", label: "待适配菜单", description: "查看来源" }] : []),
      ], selected);
      if (!action || this.abort.signal.aborted) return;
      selected = action;
      if (action === "toggle") await this.toggle(ctx);
      if (action === "model") await this.pickModel(ctx);
      if (action === "update") await this.update(ctx);
      if (action === "details") await choose(ctx, "待适配菜单", [...this.unsupported].sort().map((source) => ({ value: source, label: source })));
    }
  }
}

export default function (pi: ExtensionAPI) {
  getHooks();
  let session: SessionUI | undefined;
  pi.on("session_start", async (_event, ctx) => {
    if (ctx.mode !== "tui" || !ctx.hasUI) return;
    session?.close();
    const instance = new SessionUI();
    session = instance;
    try { await instance.start(ctx); } catch {
      instance.close();
      ctx.ui.notify("菜单翻译初始化失败，当前显示原文", "warning");
    }
  });
  pi.on("session_shutdown", () => { session?.close(); session = undefined; });
  pi.registerCommand("ui-zh", {
    description: "Configure Chinese menu translation",
    handler: async (args, ctx) => {
      if (!session?.ready) {
        if (ctx.mode === "tui") ctx.ui.notify("此 Pi 界面暂时无法启用菜单翻译", "warning");
        return;
      }
      if (args.trim() === "toggle") await session.toggle(ctx);
      else await session.panel(ctx);
    },
  });
}
