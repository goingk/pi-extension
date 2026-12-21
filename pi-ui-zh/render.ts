import { InteractiveMode } from "@earendil-works/pi-coding-agent";
import { Editor, SelectList, SettingsList, Text, TruncatedText, TuiMainScreen, TuiAltScreen, stripTerminalSequences, visibleWidth, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

type Lookup = (role: string, source: string) => string;
export interface RenderState {
  ownerFromStack(stack: string): string | undefined;
  commandOwner(command: string): string | undefined;
  lookup(owner: string, role: string, source: string): string;
  text(text: string, owner: string, lookup: Lookup, width?: number): string;
  lines(lines: readonly string[], owner: string, lookup: Lookup, width: number): readonly string[];
  unsupported(name: string): void;
}

type Host = any;
type Method = (...args: any[]) => any;
type Scope = { host: Host; owner?: string; found: boolean; laidOut: Set<string> };
type Mounted = { owner?: string; custom: boolean };
interface Hooks {
  attach(ui: object, state: RenderState): Host | undefined;
  detach(ui: object, state: RenderState): void;
  repaint(host: Host): void;
}

const hookKey = Symbol.for("pi.ui-zh.render.v1");
export const nativeHints = new Map([
  ["No settings available", "empty"], ["No matching settings", "empty"],
  ["No matching commands", "empty"], ["Type to search", "hint"],
  ["to change", "hint"], ["to cancel", "hint"], ["Type to filter", "hint"],
  ...[
    "Fork from Message", "Select a user message to copy the active path up to that point into a new session",
    "Thinking Level", "Model Configuration", "No matching models", "No user messages found", "No entries found",
    "Label (empty to remove):", "Rename Session", "Project trust", "Automatic Theme",
    "Choose themes for terminal light and dark appearance.", "Light/dark detection requires terminal support.",
    "Select provider to configure:", "Select provider to logout:", "No providers available",
    "No providers logged in. Use /login first.", "No matching providers", "Summarize branch?",
    "Type to search models", "Yes", "No", "Go back",
  ].map((source): [string, string] => [source, "chrome"]),
]);

function smartDescription(source: string, translate: Lookup): string {
  return source.split("\n").map((line) => {
    if (line.startsWith("Current: ")) return translate("label", "Current:") + line.slice("Current:".length);
    const current = line.lastIndexOf(" Now: ");
    if (current === -1) return translate("description", line);
    return `${translate("description", line.slice(0, current))} ${translate("label", "Now:")}${line.slice(current + " Now:".length)}`;
  }).join("\n");
}

function method(target: any, name: string, wrap: (original: Method) => Method): void {
  const original = target?.[name];
  if (typeof original === "function") target[name] = wrap(original);
}

function decorateText(text: string, source: string, translated: string, width?: number): string {
  if (source === translated) return text;
  const offset = text.indexOf(source);
  if (offset < 0) return text;
  const replacement = width === undefined ? translated : truncateToWidth(translated, width, "");
  return text.slice(0, offset) + replacement + text.slice(offset + source.length);
}

function settingLabel(text: string, translate: Lookup): string {
  const bare = stripTerminalSequences(text).trim();
  if (bare === text) return translate("label", text);
  // Subagents appends an ANSI-styled scope tag and pads each label to a fixed column.
  const tagged = /^(\S.*?) {2,}(?=\x1b\[)/.exec(text);
  if (tagged) {
    const label = tagged[1];
    const end = visibleWidth(tagged[0]);
    const value = translate("label", label);
    if (value === label) return text;
    const translated = truncateToWidth(value, Math.max(1, end - 2), "");
    return translated + " ".repeat(Math.max(2, end - visibleWidth(translated))) + text.slice(tagged[0].length);
  }
  const label = text.trim();
  if (bare === label) {
    const value = translate("label", bare);
    if (value === bare) return text;
    const translated = truncateToWidth(value, visibleWidth(text), "");
    return translated + " ".repeat(Math.max(0, visibleWidth(text) - visibleWidth(translated)));
  }
  return decorateText(text, bare, translate("label", bare));
}

function install(): Hooks {
  const hosts = new WeakMap<object, Host>();
  const states = new WeakMap<object, RenderState>();
  const mounted = new WeakMap<object, Mounted>();
  const submenuText = new WeakMap<object, string>();
  const autocomplete = new WeakMap<object, {host: Host; argumentCommand?: string}>();
  let current: Scope | undefined;

  function track(host: Host): void {
    if (host.ui) hosts.set(host.ui, host);
    if (host.renderer) hosts.set(host.renderer, host);
  }

  function decorate(host: Host, component: any, details: Mounted): void {
    if (!component || typeof component.render !== "function" || mounted.has(component)) return;
    mounted.set(component, details);
    const draw = component.render;
    try {
      component.render = function (width: number) {
        const state = states.get(host);
        if (!state) return draw.call(this, width);
        const previous = current;
        const scope: Scope = { host, owner: details.owner, found: false, laidOut: new Set() };
        current = scope;
        try {
          const lines: string[] = draw.call(this, width);
          const owner = scope.owner;
          const candidates = scope.laidOut.size ? lines.map((line: string) => scope.laidOut.has(line) ? "" : line) : lines;
          const adapted = owner ? state.lines(candidates, owner, (role, source) => state.lookup(owner, role, source), width) : candidates;
          const translated = adapted === candidates ? lines : adapted.map((line, i) => scope.laidOut.has(lines[i]) ? lines[i] : line);
          if (details.custom && !scope.found && translated === lines && component.handleInput && !isKnownMenu(owner, component)) {
            state.unsupported(owner ?? "未识别的扩展");
          }
          if (previous) for (const line of translated) previous.laidOut.add(line);
          return translated;
        } finally {
          current = previous;
        }
      };
    } catch {
      mounted.delete(component);
    }
  }

  function isKnownMenu(owner: string | undefined, component: any): boolean {
    return component.__piTuiKitScreen === true || owner === "@juicesharp/rpiv-ask-user-question" || owner === "pi-smart-compact";
  }

  const proto = InteractiveMode.prototype as any;
  method(proto, "createExtensionUIContext", (original) => function (this: Host, ...args) {
    track(this);
    return original.apply(this, args);
  });
  method(proto, "switchTuiMode", (original) => function (this: Host, ...args) {
    const result = original.apply(this, args);
    track(this);
    return result;
  });
  method(proto, "showSelector", (original) => function (this: Host, create: Method) {
    return original.call(this, (done: Method) => {
      const built = create(done);
      decorate(this, built?.component, { owner: "pi", custom: false });
      return built;
    });
  });
  method(proto, "pushExtensionDialog", (original) => function (this: Host, component: any, ...args) {
    const state = states.get(this);
    if (state && !mounted.has(component)) {
      decorate(this, component, { owner: state.ownerFromStack(new Error().stack ?? "") ?? "pi", custom: false });
    }
    return original.call(this, component, ...args);
  });
  method(proto, "showExtensionCustom", (original) => function (this: Host, factory: Method, ...args) {
    track(this);
    const state = states.get(this);
    if (!state) return original.call(this, factory, ...args);
    const owner = state.ownerFromStack(new Error().stack ?? "");
    return original.call(this, (...factoryArgs: any[]) => {
      const accept = (component: any) => {
        decorate(this, component, { owner, custom: owner !== "ui-zh" });
        return component;
      };
      const result = factory(...factoryArgs);
      return typeof result?.then === "function" ? result.then(accept) : accept(result);
    }, ...args);
  });
  for (const renderer of [TuiMainScreen, TuiAltScreen]) {
    method(renderer?.prototype, "showOverlay", (original) => function (this: object, component: any, ...args) {
      const host = hosts.get(this);
      const state = host ? states.get(host) : undefined;
      if (state && component?.handleInput && !mounted.has(component)) {
        const owner = state.ownerFromStack(new Error().stack ?? "");
        if (owner) decorate(host, component, { owner, custom: true });
      }
      return original.call(this, component, ...args);
    });
  }

  method(Editor.prototype, "createAutocompleteList", (original) => function (this: any, prefix: string, items: any[]) {
    const list = original.call(this, prefix, items);
    const host = hosts.get(this.tui);
    const editorLine = this.state?.lines?.[this.state.cursorLine]?.slice(0, this.state.cursorCol) ?? "";
    const argumentCommand = !prefix.startsWith("@") ? /^\s*\/([\w-]+)\s/.exec(editorLine)?.[1] : undefined;
    if (host && (argumentCommand || /^\/[\w:-]*$/.test(prefix))) autocomplete.set(list, { host, argumentCommand });
    return list;
  });

  method(SelectList.prototype, "render", (original) => function (this: any, width: number) {
    const auto = autocomplete.get(this);
    const host = auto?.host ?? current?.host;
    const state = host ? states.get(host) : undefined;
    if (!state || !Array.isArray(this.filteredItems)) return original.call(this, width);
    const scopeOwner = current?.owner;
    if (!auto && !scopeOwner) return original.call(this, width);
    if (!auto && current) current.found = true;
    const items = this.filteredItems.map((item: any) => {
      const owner = auto ? state.commandOwner(auto.argumentCommand ?? item.value) : scopeOwner;
      if (!owner) return item;
      const description = typeof item.description === "string" ? item.description : undefined;
      const prefix = description?.match(/^(?:<[^>\n]+>\s+[—–-]\s+)?(?:\[[upt](?::[^\]\n]+)?\]\s+)?/)?.[0] ?? "";
      const body = description?.slice(prefix.length);
      const adapterOnly = Boolean(auto?.argumentCommand) || owner === "@juicesharp/rpiv-ask-user-question" || owner === "pi-smart-compact";
      const translated = body
        ? prefix + (adapterOnly ? state.text(body, owner, (role, source) => state.lookup(owner, role, source)) : state.lookup(owner, "description", body))
        : description;
      let label = item.label;
      if (!auto && typeof label === "string") {
        const lookup: Lookup = (role, source) => state.lookup(owner, role, source);
        label = state.text(label, owner, lookup);
        // Independent labels in a standard action list can be localized while its value is returned verbatim.
        if (label === item.label && !["pi", "@juicesharp/rpiv-ask-user-question"].includes(owner)
          && /^[\w.-]{1,64}$/.test(item.value) && item.label !== item.value && /^[A-Za-z][A-Za-z '\u2019()-]+$/.test(label)) {
          label = lookup("label", label);
        }
      }
      return translated === description && label === item.label ? item : { ...item, description: translated, label };
    });
    let lines;
    if (items.every((item: any, i: number) => item === this.filteredItems[i])) {
      lines = original.call(this, width);
      if (current) for (const line of lines) current.laidOut.add(line);
      return lines;
    }
    const layout = this.layout?.truncatePrimary ? {
      ...this.layout,
      truncatePrimary: (args: any) => {
        const item = this.filteredItems[items.indexOf(args.item)];
        return item && args.item.label === item.label
          ? this.layout.truncatePrimary({ ...args, item }) : truncateToWidth(args.text, args.maxWidth, "");
      },
    } : this.layout;
    const view = Object.create(this, { filteredItems: { value: items }, layout: { value: layout } });
    lines = original.call(view, width);
    if (current) for (const line of lines) current.laidOut.add(line);
    return lines;
  });

  method(SettingsList.prototype, "renderMainList", (original) => function (this: any, width: number) {
    const scope = current;
    const owner = scope?.owner;
    const state = scope && states.get(scope.host);
    if (!owner || !state || !Array.isArray(this.items) || !Array.isArray(this.filteredItems)) return original.call(this, width);
    scope.found = true;
    const translate: Lookup = (role, source) => state.lookup(owner, role, source);
    const map = (item: any) => {
      const agentName = owner === "@tintinweb/pi-subagents" && typeof item.id === "string" && typeof item.label === "string"
        && stripTerminalSequences(item.label).replace(/^[\s▪●○*]+/u, "").trimEnd() === item.id;
      const label = !agentName && typeof item.label === "string" ? settingLabel(item.label, translate) : item.label;
      const bare = typeof item.description === "string" ? stripTerminalSequences(item.description) : "";
      const translated = owner === "pi-smart-compact" ? smartDescription(bare, translate) : translate("description", bare);
      let description = bare ? decorateText(item.description, bare, translated) : item.description;
      if (owner === "@tintinweb/pi-subagents" && description && description !== item.description) {
        const cells = Math.max(1, width - 4);
        const rows = wrapTextWithAnsi(item.description, cells).length;
        description = wrapTextWithAnsi(description, cells).slice(0, rows).join("\n");
      }
      return { ...item, label, description };
    };
    const items = this.items.map(map);
    const filteredItems = this.filteredItems === this.items ? items : this.filteredItems.map(map);
    const theme = Object.create(this.theme, { hint: { value: (text: string) => {
      const rendered = [...nativeHints].reduce((line, [part, role]) => role !== "chrome" && line.includes(part)
        ? line.replace(part, translate(role, part)) : line, text);
      return this.theme.hint(rendered);
    } } });
    const lines = original.call(Object.create(this, { items: { value: items }, filteredItems: { value: filteredItems }, theme: { value: theme } }), width);
    for (const line of lines) scope.laidOut.add(line);
    return lines;
  });

  method(SettingsList.prototype, "render", (original) => function (this: any, width: number) {
    const submenu = this.submenuComponent?.activeComponent ?? this.submenuComponent;
    if (current?.owner === "pi" && submenu?.selectList && typeof submenu.listChildIndex === "number") {
      const [title, , description] = submenu.children ?? [];
      if (title instanceof Text) submenuText.set(title, "label");
      if (description instanceof Text) submenuText.set(description, "description");
    }
    return original.call(this, width);
  });

  for (const component of [Text, TruncatedText]) {
    method(component?.prototype, "render", (original) => function (this: any, width: number) {
      const owner = current?.owner;
      const state = current && states.get(current.host);
      if (!owner || !state || typeof this.text !== "string") return original.call(this, width);
      const lookup: Lookup = (role, source) => state.lookup(owner, role, source);
      const bare = stripTerminalSequences(this.text).trim();
      const role = submenuText.get(this) ?? (owner === "pi" ? nativeHints.get(bare) : undefined);
      const text = role ? decorateText(this.text, bare, lookup(role, bare)) : state.text(this.text, owner, lookup);
      if (text === this.text) return original.call(this, width);
      const view = Object.assign(Object.create(this), { text, cachedText: undefined, cachedWidth: undefined, cachedLines: undefined });
      return original.call(view, width);
    });
  }

  return {
    attach(ui, state) {
      const host = hosts.get(ui);
      if (host) states.set(host, state);
      return host;
    },
    detach(ui, state) {
      const host = hosts.get(ui);
      if (host && states.get(host) === state) states.delete(host);
    },
    repaint(host) {
      host?.ui?.invalidate?.();
      host?.ui?.requestRender?.(true);
    },
  };
}

export function getHooks(): Hooks {
  const prototype = InteractiveMode.prototype as any;
  return prototype[hookKey] ??= install();
}
