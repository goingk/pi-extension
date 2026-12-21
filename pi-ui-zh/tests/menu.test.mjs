import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const install = new URL("../../../install/", import.meta.url);
const version = (await readFile(new URL("current-version", install), "utf8")).trim();
const modules = new URL(`releases/${version}/node_modules/`, install);
const chunks = new URL("@earendil-works/pi-coding-agent/dist/bundle/chunks/", modules);
const virtualEntry = (await readdir(chunks)).find((name) => /^virtual-modules-.*\.js$/.test(name));
const { VIRTUAL_MODULES } = await import(new URL(virtualEntry, chunks));
const { createJiti } = await import(new URL("jiti/lib/jiti-static.mjs", modules));
const jiti = createJiti(import.meta.url, { virtualModules: VIRTUAL_MODULES, tryNative: false, moduleCache: false });
const load = (file) => jiti.import(fileURLToPath(new URL(`../${file}`, import.meta.url)));
const { Storage, translateBatch } = await load("storage.ts");
const { getHooks } = await load("render.ts");
const { localizeText, localizeLines } = await load("adapters.ts");
const { inventory } = await load("inventory.ts");
const { InteractiveMode, VERSION } = VIRTUAL_MODULES["@earendil-works/pi-coding-agent"];
const { SettingsList, Editor, visibleWidth } = VIRTUAL_MODULES["@earendil-works/pi-tui"];

const identity = (text) => text;
const theme = { label: identity, value: identity, description: identity, selectedText: identity, scrollInfo: identity, noMatch: identity, hint: identity, cursor: "> " };

const providerModel = Object.freeze({
  provider: "opencode-go",
  id: "deepseek-v4.1-flash",
  name: "DeepSeek V4.1 Flash",
  maxTokens: 7000,
});
const activeModel = Object.freeze({ provider: "active-provider", id: "unchanged-active-model" });
const customTheme = new Proxy({}, { get: () => (...parts) => parts.at(-1) });
const customKeys = { matches: () => false };

function findSelectList(component) {
  if (!component) return undefined;
  if (Array.isArray(component.filteredItems) && typeof component.onSelect === "function") return component;
  for (const child of component.children ?? []) {
    const found = findSelectList(child);
    if (found) return found;
  }
  return undefined;
}

async function startRegisteredSession({ descriptions, streamSimple }) {
  const extension = (await load("index.ts")).default;
  const host = Object.create(InteractiveMode.prototype);
  host.ui = { requestRender() {}, invalidate() {}, setFocus() {}, clear() {}, addChild() {} };
  host.disposeActiveSelector = () => {};
  host.editorContainer = { clear() {}, addChild() {} };
  Object.defineProperty(host, "session", {
    value: {
      id: "user-session-must-not-be-forwarded",
      resourceLoader: { getExtensions: () => [], getSkills: () => [] },
      extensionRunner: { getRegisteredCommands: () => [], getAllRegisteredTools: () => [] },
    },
  });
  host.createBaseAutocompleteProvider = () => ({
    commands: descriptions.map((description, index) => ({ name: `synthetic-setting-${index}`, description })),
  });

  const handlers = new Map();
  const commands = new Map();
  const messages = [];
  let selections = [];
  const ui = {
    custom: (factory, options) => new Promise((resolve, reject) => {
      let settled = false;
      const done = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      try {
        const component = factory(host.ui, customTheme, customKeys, done);
        if (options?.overlay) {
          done();
          return;
        }
        const list = findSelectList(component);
        if (!list) return;
        const selection = selections.shift();
        if (selection === null) {
          list.onCancel?.();
          return;
        }
        const item = list.filteredItems.find((entry) => entry.value === selection);
        assert.ok(item, `Synthetic selector is missing ${selection}`);
        list.onSelect(item);
      } catch (error) {
        reject(error);
      }
    }),
    notify: (message, level = "info") => messages.push({ message, level }),
  };
  const ctx = {
    hasUI: true,
    mode: "tui",
    model: activeModel,
    sessionId: "user-session-must-not-be-forwarded",
    modelRegistry: { getAvailable: () => [providerModel], streamSimple },
    ui,
  };
  const api = {
    on: (name, handler) => handlers.set(name, handler),
    registerCommand: (name, command) => commands.set(name, command),
  };
  extension(api);
  host.createExtensionUIContext();
  await handlers.get("session_start")({ reason: "startup" }, ctx);
  let closed = false;
  return {
    host,
    ctx,
    messages,
    async run(panelSelections = ["update", null]) {
      selections = [...panelSelections];
      await commands.get("ui-zh").handler("", ctx);
    },
    async close() {
      if (closed) return;
      closed = true;
      await handlers.get("session_shutdown")?.();
    },
  };
}

test("real Pi list renderers display Chinese and retain original input values", () => {
  const hooks = getHooks();
  const host = Object.create(InteractiveMode.prototype);
  host.ui = { setFocus() {}, requestRender() {} };
  host.disposeActiveSelector = () => {};
  host.editorContainer = { clear() {}, addChild() {} };
  host.createExtensionUIContext();
  let enabled = false;
  const lookup = new Map([
    ["Max background concurrency", "最大后台并发"],
    ["Maximum concurrent tasks", "最大并发任务数"],
    ["Open settings menu", "打开设置菜单"],
    ["Go back", "返回"],
  ]);
  const render = {
    ownerFromStack: () => "pi",
    commandOwner: () => "pi",
    lookup: (_owner, _role, source) => enabled ? lookup.get(source) ?? source : source,
    text: (text) => text,
    lines: (lines) => lines,
    unsupported() {},
  };
  assert.equal(hooks.attach(host.ui, render), host);
  const option = Object.freeze({ value: "settings", label: "settings", description: "Open settings menu" });
  const editor = Object.create(Editor.prototype);
  editor.tui = host.ui;
  editor.autocompleteMaxVisible = 5;
  editor.theme = { selectList: theme };
  const commands = editor.createAutocompleteList("/", [option]);
  let chosen;
  commands.onSelect = (value) => { chosen = value; };
  assert.match(commands.render(72)[0], /Open settings menu/);
  enabled = true;
  assert.match(commands.render(72)[0], /settings\s+打开设置菜单/);
  commands.handleInput("\r");
  assert.equal(chosen, option);

  const item = {
    id: "maxConcurrent", label: "Max background concurrency", description: "Maximum concurrent tasks",
    currentValue: "10", values: ["10", "20"],
  };
  let saved;
  const settings = new SettingsList([item], 8, theme, (...args) => { saved = args; }, () => {}, { enableSearch: true });
  settings.applyFilter("Max background");
  host.showSelector(() => ({ component: settings, focus: settings }));
  const lines = settings.render(62);
  assert.match(lines.join("\n"), /最大后台并发\s+10/);
  assert.match(lines.join("\n"), /最大并发任务数/);
  assert.ok(lines.every((line) => visibleWidth(line) <= 62));
  settings.handleInput("\r");
  assert.deepEqual(saved, ["maxConcurrent", "20"]);
  assert.equal(item.label, "Max background concurrency");
  assert.equal(item.description, "Maximum concurrent tasks");
  hooks.detach(host.ui, render);
  assert.match(commands.render(72)[0], /Open settings menu/);
});

test("cache survives restart and concurrent updates; upgrade is local to its owner", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-ui-zh-test-"));
  try {
    const a = { owner: "a", role: "description", source: "Original one" };
    const b = { owner: "b", role: "label", source: "Original two" };
    const owners = new Map([["a", "1"], ["b", "1"]]);
    const first = new Storage(root, "1.7.0");
    const second = new Storage(root, "1.7.0");
    await Promise.all([first.init(owners), second.init(owners)]);
    assert.equal(first.enabled, false);
    await Promise.all([
      first.save([{ candidate: a, text: "第一条" }]),
      second.save([{ candidate: b, text: "第二条" }]),
      first.setEnabled(true),
      second.setModel({ provider: "provider", id: "model" }),
    ]);
    const restart = new Storage(root, "1.7.0");
    await restart.init(owners);
    assert.equal(restart.enabled, true);
    assert.deepEqual(restart.model, { provider: "provider", id: "model" });
    assert.equal(restart.lookup(a), "第一条");
    assert.equal(restart.lookup(b), "第二条");
    assert.equal(restart.lookup({ ...a, source: "Edited one" }), undefined);
    await restart.init(new Map([["a", "2"], ["b", "1"]]));
    assert.equal(restart.lookup(a), undefined);
    assert.equal(restart.lookup(b), "第二条");
    const upgraded = new Storage(root, "1.8.0");
    await upgraded.init(owners);
    assert.equal(upgraded.lookup(b), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("translation errors and cancellation do not produce a usable returned translation", async () => {
  const candidate = { owner: "pi", role: "description", source: "Open <provider/model> with Ctrl+P" };
  const controller = new AbortController();
  await assert.rejects(translateBatch([candidate], async (_system, input) => {
    assert.ok(!input.includes("<provider/model>"));
    assert.ok(!input.includes("Ctrl+P"));
    throw new Error("synthetic offline provider failure");
  }, controller.signal), /synthetic offline/);
  controller.abort();
  let called = false;
  await translateBatch([candidate], async () => { called = true; return "invalid"; }, controller.signal).catch(() => {});
  assert.equal(called, false);
});

test("translation accepts only JSON with intact opaque tokens", async () => {
  const candidate = { owner: "pi", role: "description", source: "Open <provider/model> with Ctrl+P" };
  const signal = new AbortController().signal;
  const translate = (replaced) => async (instruction, input) => {
    assert.match(instruction, /Pi terminal interface/);
    const [{ id, text }] = JSON.parse(input).items;
    const tokens = text.match(/\[\[UIZH_[^\]]+\]\]/g);
    assert.equal(tokens?.length, 2);
    return JSON.stringify({ items: [{ id, text: replaced(tokens) }] });
  };
  const request = translate(([a, b]) => `用 ${b} 打开 ${a}`);
  const result = await translateBatch([candidate], (system, text, requestSignal) => {
    assert.ok(!text.includes("PrivateModelNameForTest"));
    assert.deepEqual(Object.keys(JSON.parse(text)), ["items"]);
    return request(system, text, requestSignal);
  }, signal, ["PrivateModelNameForTest"]);
  assert.deepEqual(result, [{ candidate, text: "用 Ctrl+P 打开 <provider/model>" }]);
  await assert.rejects(translateBatch([candidate], translate(([a]) => `打开 ${a}`), signal));
});

test("local extension inventory invalidates only an owner with a changed imported source", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-ui-zh-inventory-"));
  try {
    const a = join(root, "a.ts");
    const b = join(root, "b.ts");
    const dependency = join(root, "labels.ts");
    await Promise.all([
      writeFile(a, 'import { label } from "./labels.js";\nexport default () => label;'),
      writeFile(b, 'export default () => "Other menu";'),
      writeFile(dependency, 'export const label = "Old label";'),
    ]);
    const extensions = [a, b].map((path) => ({ resolvedPath: path, sourceInfo: { path, source: "local", origin: "top-level" } }));
    const before = await inventory(extensions);
    const ownerA = before.pathOwner(a);
    const ownerB = before.pathOwner(b);
    assert.ok(ownerA && ownerB && ownerA !== ownerB);
    await writeFile(dependency, 'export const label = "New label";');
    const after = await inventory(extensions);
    assert.notEqual(after.versions.get(ownerA), before.versions.get(ownerA));
    assert.equal(after.versions.get(ownerB), before.versions.get(ownerB));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("global extension registration and reload leave the active model alone", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-ui-zh-session-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  try {
    const extension = (await load("index.ts")).default;
    const host = Object.create(InteractiveMode.prototype);
    Object.defineProperty(host, "session", { value: {} });
    host.ui = { requestRender() {}, invalidate() {} };
    host.createExtensionUIContext();
    host.createBaseAutocompleteProvider = () => ({ commands: [{ name: "settings", description: "Open settings menu" }] });
    const handlers = new Map();
    const commands = new Map();
    const messages = [];
    const model = Object.freeze({ provider: "active", id: "existing" });
    let requests = 0;
    const ctx = {
      hasUI: true, mode: "tui", model,
      modelRegistry: { streamSimple() { requests += 1; throw new Error("Unexpected request"); } },
      ui: {
        custom: async (factory) => new Promise((resolve) => { factory(host.ui, {}, {}, resolve); }),
        notify: (message) => messages.push(message),
      },
    };
    const api = { on: (name, handler) => handlers.set(name, handler), registerCommand: (name, command) => commands.set(name, command) };
    extension(api);
    await handlers.get("session_start")({ reason: "startup" }, ctx);
    await commands.get("ui-zh").handler("toggle", ctx);
    assert.equal(messages.at(-1), "中文显示已开启");
    await handlers.get("session_shutdown")();
    extension(api);
    await handlers.get("session_start")({ reason: "reload" }, ctx);
    await commands.get("ui-zh").handler("toggle", ctx);
    assert.equal(messages.at(-1), "已切换到原文");
    assert.equal(ctx.model, model);
    assert.equal(requests, 0);
    await handlers.get("session_shutdown")();
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("registered manual updates use one fresh provider session per refresh and save valid translations", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-ui-zh-refresh-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  let session;
  try {
    const owners = new Map([["pi", VERSION], ["ui-zh", VERSION]]);
    const cache = new Storage(join(root, "ui-zh"), VERSION);
    await cache.init(owners);
    await cache.setModel({ provider: providerModel.provider, id: providerModel.id });
    const existing = { owner: "pi", role: "description", source: "Existing cached menu" };
    await cache.save([{ candidate: existing, text: "已有缓存菜单" }]);

    const firstDescriptions = Array.from({ length: 30 }, (_, index) => `Synthetic first setting ${index}`);
    const sessionIds = [];
    const streamSimple = (model, context, options) => {
      assert.equal(model, providerModel);
      assert.match(options.sessionId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
      assert.notEqual(options.sessionId, "user-session-must-not-be-forwarded");
      assert.equal(options.reasoning, "off");
      sessionIds.push(options.sessionId);
      const items = JSON.parse(context.messages[0].content).items;
      return {
        result: async () => ({
          stopReason: "stop",
          content: [{
            type: "text",
            text: JSON.stringify({ items: items.map(({ id, text }) => ({ id, text: `中文 ${text}` })) }),
          }],
        }),
      };
    };
    session = await startRegisteredSession({ descriptions: firstDescriptions, streamSimple });

    let start = sessionIds.length;
    await session.run();
    const firstRefreshIds = sessionIds.slice(start);
    assert.ok(firstRefreshIds.length > 1, "expected multiple provider batches in the first refresh");
    assert.equal(new Set(firstRefreshIds).size, 1);

    const secondSettings = Array.from({ length: 30 }, (_, index) => ({
      id: `second-${index}`,
      label: `Second refresh label ${index}`,
      description: `Second refresh description ${index}`,
      currentValue: "off",
      values: ["off", "on"],
    }));
    const settings = new SettingsList(secondSettings, 8, theme, () => {}, () => {}, { enableSearch: true });
    session.host.showSelector(() => ({ component: settings, focus: settings }));
    settings.render(90);

    start = sessionIds.length;
    await session.run();
    const secondRefreshIds = sessionIds.slice(start);
    assert.ok(secondRefreshIds.length > 1, "expected multiple provider batches in the second refresh");
    assert.equal(new Set(secondRefreshIds).size, 1);
    assert.notEqual(firstRefreshIds[0], secondRefreshIds[0]);
    assert.equal(session.ctx.model, activeModel);

    await session.close();
    const persisted = new Storage(join(root, "ui-zh"), VERSION);
    await persisted.init(owners);
    assert.deepEqual(persisted.model, { provider: providerModel.provider, id: providerModel.id });
    assert.equal(persisted.lookup(existing), "已有缓存菜单");
    for (const source of firstDescriptions.slice(0, 3)) {
      assert.equal(persisted.lookup({ owner: "pi", role: "description", source }), `中文 ${source}`);
    }
    for (const source of secondSettings.slice(0, 3).map((item) => item.description)) {
      assert.equal(persisted.lookup({ owner: "pi", role: "description", source }), `中文 ${source}`);
    }
  } finally {
    await session?.close();
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("manual update converges timed-out batches to single items and saves every entry", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-ui-zh-timeout-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  let session;
  try {
    const owners = new Map([["pi", VERSION], ["ui-zh", VERSION]]);
    const cache = new Storage(join(root, "ui-zh"), VERSION);
    await cache.init(owners);
    await cache.setModel({ provider: providerModel.provider, id: providerModel.id });

    const descriptions = Array.from({ length: 30 }, (_, index) => `Timed out setting ${index}`);
    const batchSizes = [];
    const attemptsByText = new Map();
    const streamSimple = (_model, context, options) => {
      assert.equal(options.reasoning, "off");
      const items = JSON.parse(context.messages[0].content).items;
      batchSizes.push(items.length);
      for (const { text } of items) attemptsByText.set(text, (attemptsByText.get(text) ?? 0) + 1);
      if (items.length > 1) {
        return {
          result: async () => {
            const error = new Error("synthetic translation timeout");
            error.name = "TimeoutError";
            throw error;
          },
        };
      }
      return {
        result: async () => ({
          stopReason: "stop",
          content: [{
            type: "text",
            text: JSON.stringify({ items: items.map(({ id, text }) => ({ id, text: `中文 ${text}` })) }),
          }],
        }),
      };
    };

    session = await startRegisteredSession({ descriptions, streamSimple });
    await session.run();

    assert.equal(batchSizes[0], 12);
    assert.ok(batchSizes.slice(1).every((size) => size <= 6), "timed-out group should shrink later batches");
    for (const size of [6, 3, 2, 1]) {
      assert.ok(batchSizes.includes(size), `timed-out batch should shrink to ${size}`);
    }
    const syntheticAttempts = [...attemptsByText].filter(([text]) => descriptions.includes(text));
    assert.equal(syntheticAttempts.length, descriptions.length);
    assert.ok(syntheticAttempts.every(([, count]) => count <= 5), "each item must have a bounded attempt count");
    assert.match(session.messages.at(-1).message, /更新完成/);

    const persisted = new Storage(join(root, "ui-zh"), VERSION);
    await persisted.init(owners);
    for (const source of descriptions) {
      assert.equal(persisted.lookup({ owner: "pi", role: "description", source }), `中文 ${source}`);
    }
  } finally {
    await session?.close();
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("manual update splits an invalid response and saves every entry without a second refresh", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-ui-zh-invalid-response-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  let session;
  try {
    const owners = new Map([["pi", VERSION], ["ui-zh", VERSION]]);
    const cache = new Storage(join(root, "ui-zh"), VERSION);
    await cache.init(owners);
    await cache.setModel({ provider: providerModel.provider, id: providerModel.id });

    const descriptions = Array.from({ length: 18 }, (_, index) => `Invalid response setting ${index}`);
    const batchSizes = [];
    const streamSimple = (_model, context, options) => {
      assert.equal(options.reasoning, "off");
      const items = JSON.parse(context.messages[0].content).items;
      batchSizes.push(items.length);
      if (items.length > 6) {
        return {
          result: async () => ({ stopReason: "stop", content: [{ type: "text", text: "not valid translation JSON" }] }),
        };
      }
      return {
        result: async () => ({
          stopReason: "stop",
          content: [{
            type: "text",
            text: JSON.stringify({ items: items.map(({ id, text }) => ({ id, text: `中文 ${text}` })) }),
          }],
        }),
      };
    };

    session = await startRegisteredSession({ descriptions, streamSimple });
    await session.run();

    assert.equal(batchSizes[0], 12);
    assert.ok(batchSizes.includes(6), "invalid batch should be retried in smaller requests");
    assert.match(session.messages.at(-1).message, /更新完成/);

    const persisted = new Storage(join(root, "ui-zh"), VERSION);
    await persisted.init(owners);
    for (const source of descriptions) {
      assert.equal(persisted.lookup({ owner: "pi", role: "description", source }), `中文 ${source}`);
    }
  } finally {
    await session?.close();
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("registered manual update reports a safe MissingSessionID reason", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-ui-zh-missing-session-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  let session;
  try {
    const owners = new Map([["pi", VERSION], ["ui-zh", VERSION]]);
    const cache = new Storage(join(root, "ui-zh"), VERSION);
    await cache.init(owners);
    await cache.setModel({ provider: providerModel.provider, id: providerModel.id });
    const descriptions = Array.from({ length: 30 }, (_, index) => `Missing session setting ${index}`);
    const sessionIds = [];
    const streamSimple = (_model, _context, options) => {
      assert.match(options.sessionId, /^[0-9a-f-]{36}$/i);
      assert.notEqual(options.sessionId, "user-session-must-not-be-forwarded");
      sessionIds.push(options.sessionId);
      return { result: async () => ({
        stopReason: "error",
        content: [],
        errorMessage: '400: {"type":"MissingSessionID","message":"Request is missing x-opencode-session","detail":"synthetic-provider-private-detail"}',
      }) };
    };
    session = await startRegisteredSession({ descriptions, streamSimple });
    await session.run();

    assert.equal(sessionIds.length, 1);
    const warning = session.messages.at(-1);
    assert.equal(warning.level, "warning");
    assert.match(warning.message, /会话标识/);
    assert.doesNotMatch(warning.message, /synthetic-provider-private-detail/);
    assert.equal(session.ctx.model, activeModel);
    const persisted = new Storage(join(root, "ui-zh"), VERSION);
    await persisted.init(owners);
    assert.equal(persisted.lookup({ owner: "pi", role: "description", source: descriptions[0] }), undefined);
  } finally {
    await session?.close();
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("custom settings preserve the right column and unrecognized dynamic content", () => {
  const owner = "@narumitw/pi-plan-mode";
  const value = "Off — conversation history";
  const row = `  Plan reinj…    \x1b[2m${value}\x1b[0m`;
  const lookup = (_role, source) => source.startsWith("Plan reinj") ? "计划注入" : "不应替换这个值";
  const [rendered] = localizeLines([row], owner, lookup, 80);
  assert.match(rendered, /计划注入/);
  assert.ok(rendered.endsWith(`\x1b[2m${value}\x1b[0m`));
  const question = "Do you want to retain the original QA choice?";
  assert.equal(localizeText(question, "@juicesharp/rpiv-ask-user-question", lookup), question);
  assert.equal(localizeText(`\x1b[2m${question}\x1b[0m`, "pi", identity, 20), `\x1b[2m${question}\x1b[0m`);
});
