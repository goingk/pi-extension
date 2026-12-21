import {
  CURSOR_MARKER,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";

export type AdapterRole = string;

export interface CatalogItem {
  owner: string;
  role: AdapterRole;
  source: string;
}

export type TranslationLookup = (role: AdapterRole, source: string) => string;

interface CatalogSeed {
  role: AdapterRole;
  source: string;
}

interface TemplateSpec {
  role: AdapterRole;
  source: string;
  pattern: RegExp;
}

interface AdapterSpec {
  entries: readonly CatalogSeed[];
  exactBySource: ReadonlyMap<string, readonly CatalogSeed[]>;
  templates: readonly TemplateSpec[];
  taggedSettingsLabels?: ReadonlySet<string>;
  paddedSettingsRoles?: ReadonlySet<string>;
  settingsLabels?: readonly string[];
  hintActionSources: ReadonlySet<string>;
}

const SUBAGENTS_OWNER = "@tintinweb/pi-subagents";
const PLAN_OWNER = "@narumitw/pi-plan-mode";
const PLAN_KIT_OWNER = "@narumitw/pi-tui-kit";
const RPIV_OWNER = "@juicesharp/rpiv-ask-user-question";
const WEB_ACCESS_OWNER = "pi-web-access";
const SMART_OWNER = "pi-smart-compact";

export const SUPPORTED_OWNERS = Object.freeze([
  SUBAGENTS_OWNER,
  PLAN_OWNER,
  PLAN_KIT_OWNER,
  RPIV_OWNER,
  WEB_ACCESS_OWNER,
  SMART_OWNER,
  "pi",
] as const);

function seeds(role: AdapterRole, ...sources: string[]): CatalogSeed[] {
  return sources.map((source) => ({ role, source }));
}

const COMMON_ACTIONS = seeds(
  "hint.action",
  "navigate",
  "select",
  "back",
  "close",
  "cancel",
  "confirm",
  "submit",
  "save",
  "filter",
  "toggle",
  "reset",
  "change",
  "choose",
  "move",
);

const SUBAGENT_SETTINGS_LABELS = seeds(
  "subagents.settings-label",
  "Max background concurrency",
  "Max foreground concurrency",
  "Max nested concurrency",
  "Nested depth",
  "Default max turns",
  "Grace turns",
  "Headless wait (min)",
  "Join mode",
  "Background by default",
  "Fallback agent",
  "Disable defaults",
  "Scope models",
  "Tool description",
  "Scheduling",
  "Workflows",
  "Workflow tool exposure",
  "Worktree isolation",
  "Agent mentions",
  "Remember agents",
  "Prompt cache retention",
  "Package agents",
  "Package workflows",
  "Strict agent files",
  "Output transcript",
  "Widget",
  "Fleet view",
  "Show model",
  "Show cost",
  "Viewer markdown",
  "Report usage to session",
);

const SUBAGENT_TEMPLATES: readonly TemplateSpec[] = [
  {
    role: "subagents.template",
    source: "Running agents ({total}) — {running} running, {done} done",
    pattern: /^Running agents \((?<total>\d+)\) — (?<running>\d+) running, (?<done>\d+) done$/u,
  },
  {
    role: "subagents.template",
    source: "Agent types ({count})",
    pattern: /^Agent types \((?<count>\d+)\)$/u,
  },
  {
    role: "subagents.template",
    source: "Scheduled jobs ({count})",
    pattern: /^Scheduled jobs \((?<count>\d+)\)$/u,
  },
  {
    role: "subagents.template",
    source: "Workflows ({count})",
    pattern: /^Workflows \((?<count>\d+)\)$/u,
  },
  {
    role: "subagents.template",
    source: "⚙  Subagent Settings · Saving to: Global · {key} to switch",
    pattern: /^⚙\s{2}Subagent Settings · Saving to: Global · (?<key>.+?) to switch$/u,
  },
  {
    role: "subagents.template",
    source: "⚙  Subagent Settings · Saving to: Project · {key} to switch",
    pattern: /^⚙\s{2}Subagent Settings · Saving to: Project · (?<key>.+?) to switch$/u,
  },
  {
    role: "subagents.template",
    source: "⚙  Subagent Settings · Saving to: Global",
    pattern: /^⚙\s{2}Subagent Settings · Saving to: Global$/u,
  },
  {
    role: "subagents.template",
    source: "⚙  Subagent Settings · Saving to: Project",
    pattern: /^⚙\s{2}Subagent Settings · Saving to: Project$/u,
  },
  {
    role: "subagents.template",
    source: "{file} · tagged rows are set in a file",
    pattern: /^(?<file>.+?) · tagged rows are set in a file$/u,
  },
  {
    role: "subagents.template",
    source: "Personal ({directory})",
    pattern: /^Personal \((?<directory>.+)\)$/u,
  },
  {
    role: "subagents.template",
    source: "Enter a whole number from {minimum} to {maximum}",
    pattern: /^Enter a whole number from (?<minimum>-?\d+) to (?<maximum>-?\d+)$/u,
  },
  {
    role: "subagents.template",
    source: "{key} or Enter to the list",
    pattern: /^(?<key>\S+) or Enter to the list$/u,
  },
  {
    role: "subagents.template",
    source: "{key} to reset",
    pattern: /^(?<key>\S+) to reset$/u,
  },
];

const SUBAGENTS_ENTRIES: readonly CatalogSeed[] = [
  ...seeds(
    "subagents.title",
    "Agents",
    "Agent types",
    "Running agents",
    "Scheduled jobs",
    "Create new agent",
    "Choose location",
    "Delete agent",
    "Overwrite",
  ),
  ...seeds(
    "subagents.menu-item",
    "Create new agent",
    "Settings",
    "Back",
    "Edit",
    "Disable",
    "Enable",
    "Reset to default",
    "Delete",
    "Eject (export as .md)",
    "Project (.pi/agents/)",
  ),
  ...seeds(
    "subagents.notice",
    "No agents.",
    "No matching settings",
  ),
  ...seeds(
    "subagents.description",
    "Use these selections when a new agent does not specify its own.",
  ),
  ...SUBAGENT_SETTINGS_LABELS,
  ...seeds(
    "subagents.settings-chrome",
    "Subagent Settings",
    "Global",
    "Project",
    "global",
    "project",
    "Type to filter",
    "Enter/Space to change",
    "Esc to clear",
    "Esc to close",
    "tagged rows are set in a file",
  ),
  ...seeds(
    "subagents.hint",
    "Enter to select",
    "Esc to cancel",
  ),
  ...COMMON_ACTIONS,
  ...SUBAGENT_TEMPLATES.map(({ role, source }) => ({ role, source })),
];

const PLAN_SETTINGS_LABELS = seeds(
  "plan.settings-label",
  "Plan thinking",
  "Plan policy tools",
  "Plan reinjection",
  "Fresh model",
  "Fresh thinking",
  "Export destination",
  "Plan mode shortcut",
  "Plan pane",
);

const PLAN_TEMPLATES: readonly TemplateSpec[] = [
  {
    role: "plan.template",
    source: "User settings · {file}",
    pattern: /^User settings · (?<file>.+)$/u,
  },
  {
    role: "plan.template",
    source: "Configured: {current}",
    pattern: /^Configured: (?<current>.+)$/u,
  },
  {
    role: "plan.template",
    source: "Resolves here to: {path}",
    pattern: /^Resolves here to: (?<path>.+)$/u,
  },
  {
    role: "plan.template",
    source: "Loaded at startup: {current}",
    pattern: /^Loaded at startup: (?<current>.+)$/u,
  },
  {
    role: "plan.template",
    source: "Default: {path}",
    pattern: /^Default: (?<path>.+)$/u,
  },
  {
    role: "plan.template",
    source: "Resolves to: {path}",
    pattern: /^Resolves to: (?<path>.+)$/u,
  },
  {
    role: "plan.template",
    source: "Invalid settings file. Fix {path} before saving.",
    pattern: /^Invalid settings file\. Fix (?<path>.+) before saving\.$/u,
  },
  {
    role: "plan.template",
    source: "Configured default {model} is unavailable; using same as plan.",
    pattern: /^Configured default (?<model>.+?) is unavailable; using same as plan\.$/u,
  },
];

const PLAN_ENTRIES: readonly CatalogSeed[] = [
  ...seeds(
    "plan.title",
    "Plan mode",
    "Plan Mode Settings",
    "Plan Mode Settings · Read only",
    "Saved plan",
    "Active implementation plan",
    "Proposed plan ready. What next?",
    "Fresh implementation settings",
    "Implementation model",
    "Implementation thinking level",
    "Export plan",
    "Export destination",
    "Fresh implementation model",
    "Choose Plan policy allowlist",
    "Default Plan policy allowlist",
    "How Plan mode works",
    "Plan mode shortcut",
  ),
  ...seeds(
    "plan.menu-item",
    "Start Plan mode",
    "Choose tools, then start…",
    "Settings",
    "How Plan mode works",
    "Done — start with this policy",
    "Show latest proposed plan",
    "Implement here",
    "Start fresh and implement",
    "Export plan…",
    "Save for later",
    "Stay in Plan mode",
    "Discard plan and exit",
    "Request final plan",
    "Exit Plan mode",
    "Enable questionnaires",
    "Switch to free discussion",
    "Start fresh implementation",
    "Model",
    "Thinking level",
    "Same as plan",
    "Show saved plan",
    "Clear saved plan",
    "Show active implementation plan",
    "Start a new plan",
    "Clear active implementation plan",
    "Use automatic safe built-ins",
  ),
  ...seeds(
    "plan.description",
    "Implement here keeps this planning conversation.",
    "Start fresh transfers only the approved plan to a new session.",
    "Continue in this session with the planning conversation.",
    "Configure one-shot model and thinking choices first.",
    "Create the linked session and begin implementation.",
    "Open a new linked session; transfer only the approved plan.",
    "This choice applies once to the new implementation session.",
    "These choices apply once to the new implementation session.",
    "Same as plan is the default and fallback when a configured model is unavailable.",
    "Existing paths are never overwritten.",
    "Submit an empty value to reset to PLAN.md. Changes affect the next export.",
    "TUI only. Use Pi key identifiers; Pi may reject conflicting shortcuts.",
    "Submit an empty value to remove the saved shortcut.",
    "Run /reload or restart Pi to apply changes; the current binding stays unchanged until then.",
    "Plan mode uses read-only exploration to understand the project before implementation.",
    "The agent can ask important decision questions, then returns a complete implementation-ready plan.",
    "Project files stay read-only until implementation. Eligible workflows can edit a private Markdown draft.",
    "Policy changes apply only when you start Plan mode; first use may also reveal Plan helpers.",
    "Available tools can be chosen now; retained names resolve before the first request.",
    "Plan mode never activates tools; tools outside its reviewed core policy run at user risk.",
    "Changes apply when a later Plan workflow starts; model-visible tools stay unchanged.",
    "Retained inactive names resolve before that workflow's first request.",
    "Set the thinking level when the next Plan workflow starts.",
    "Choose the default model for a fresh implementation session.",
    "Choose the default thinking level for a fresh implementation session.",
    "Set the destination used when an export omits its path.",
    "Show the plan in a fullscreen split or floating preview, or turn it off.",
    "No reasoning",
    "Very brief reasoning (~1k tokens)",
    "Light reasoning (~2k tokens)",
    "Moderate reasoning (~8k tokens)",
    "Deep reasoning (~16k tokens)",
    "Extra-high reasoning (~32k tokens)",
    "Maximum reasoning",
  ),
  ...PLAN_SETTINGS_LABELS,
  ...seeds(
    "plan.hint",
    "Search:",
    "Type to search",
    "No settings available",
    "No matching settings",
    "No matching settings; edit search",
    "No matching commands",
  ),
  ...COMMON_ACTIONS,
  ...PLAN_TEMPLATES.map(({ role, source }) => ({ role, source })),
];

const RPIV_TEMPLATES: readonly TemplateSpec[] = [
  {
    role: "rpiv.template",
    source: "{key} to add notes",
    pattern: /^(?<key>\S+) to add notes$/u,
  },
  {
    role: "rpiv.template",
    source: "{key} to collapse",
    pattern: /^(?<key>\S+) to collapse$/u,
  },
  {
    role: "rpiv.template",
    source: "{key} to expand · Esc to cancel",
    pattern: /^(?<key>\S+) to expand · Esc to cancel$/u,
  },
  {
    role: "rpiv.template",
    source: "{key} to add a note",
    pattern: /^(?<key>\S+) to add a note$/u,
  },
  {
    role: "rpiv.template",
    source: "Notes: press {key} to add notes",
    pattern: /^Notes: press (?<key>\S+) to add notes$/u,
  },
  {
    role: "rpiv.template",
    source: "Note saved: press {key} to edit",
    pattern: /^Note saved: press (?<key>\S+) to edit$/u,
  },
  {
    role: "rpiv.template",
    source: "Question {number}",
    pattern: /^Question (?<number>\d+)$/u,
  },
  {
    role: "rpiv.template",
    source: "Answer must be {limit} characters or fewer.",
    pattern: /^Answer must be (?<limit>[\d,]+) characters or fewer\.$/u,
  },
  {
    role: "rpiv.template",
    source: "Note must be {limit} characters or fewer.",
    pattern: /^Note must be (?<limit>[\d,]+) characters or fewer\.$/u,
  },
];

const RPIV_ENTRIES: readonly CatalogSeed[] = [
  ...seeds(
    "rpiv.chrome",
    "Type something.",
    "Next",
    "Submit answers",
    "Cancel",
    "Review",
    "Review answers",
    "Enter to select",
    "↑/↓ to navigate",
    "Shift+Enter for newline",
    "Ctrl+U to clear",
    "Space to toggle",
    "Tab to switch questions",
    "Esc to cancel",
    "Review your answers",
    "Ready to submit your answers?",
    "⚠ Answer remaining questions before submitting:",
    "Note",
    "No preview available",
    "Notes:",
    "Note for this answer:",
    "Global note:",
    "External editor failed",
    "Answer every question before submitting.",
    "Select an answer before adding a note.",
    "Custom answer cannot be empty.",
    "Note saved.",
    "Note cleared.",
    "Use editor keybindings",
    "not answered",
    "no answer",
    "Waiting for your answer",
    "Type your answer:",
  ),
  ...seeds(
    "rpiv.description",
    "Enter the numbers of all that apply, comma-separated (e.g. \"1,3\"). Add \"; custom answer\" to include your own text, or type only custom text.",
  ),
  ...RPIV_TEMPLATES.map(({ role, source }) => ({ role, source })),
];

const WEB_ACCESS_TEMPLATES: readonly TemplateSpec[] = [
  {
    role: "web-access.template",
    source: "Result {id}",
    pattern: /^Result (?<id>[a-z0-9]{6})$/u,
  },
];

const WEB_ACCESS_ENTRIES: readonly CatalogSeed[] = [
  ...seeds("web-access.title", "Stored Search Results"),
  ...seeds("web-access.menu-item", "View details", "Delete"),
  ...seeds("web-access.hint", "navigate", "select", "cancel"),
  ...WEB_ACCESS_TEMPLATES.map(({ role, source }) => ({ role, source })),
];

const SMART_SETTINGS_LABELS = seeds(
  "smart.settings-label",
  "Compaction",
  "Automatic compaction",
  "Start when",
  "Start at context %",
  "Context cap for start % (tokens)",
  "Cleanup / prepare at context %",
  "Engine",
  "Mode",
  "Ask before applying",
  "Agent can compact",
  "Models & thinking",
  "Summary thinking",
  "Topic split thinking",
  "Memory",
  "Project memory",
  "Memory store",
  "Agent tools & navigation",
  "Agent tools",
  "Session navigation",
  "Search other sessions",
  "Return to an anchor",
  "Anchor prompt cache",
  "Anchor status",
  "Navigation guide",
  "Tool output cleanup",
  "Automatic cleanup",
  "Cleanup timing",
  "Anthropic server cleanup",
  "Offload huge outputs",
  "Image snapshots",
  "Privacy & safety",
  "Scrub secrets",
  "Scrub personal data",
  "Backups",
  "Backup folder",
  "Advanced",
  "Footer status",
  "Prioritize current task",
  "Summary model",
  "Topic split model",
  "Check & repair model",
  "This branch only",
);

const SMART_TEMPLATES: readonly TemplateSpec[] = [
  {
    role: "smart.template",
    source: "Context: {status}",
    pattern: /^Context: (?<status>.+)$/u,
  },
  {
    role: "smart.template",
    source: "Automatic: {mode} · Agent: {access}",
    pattern: /^Automatic: (?<mode>.+?) · Agent: (?<access>.+)$/u,
  },
];

const SMART_ENTRIES: readonly CatalogSeed[] = [
  ...seeds(
    "smart.title",
    "Smart Compact",
    "Smart Compact Settings",
    "Smart Compact Dashboard",
  ),
  ...seeds(
    "smart.menu-item",
    "Compact now",
    "Clean up tool output",
    "Settings",
    "History & recovery",
    "Status & help",
    "Readiness & details",
    "How it runs",
    "Summary format",
    "Models",
    "Memory",
    "Advanced settings",
    "This branch",
    "This branch only",
    "Session navigation",
    "Hand off to a new session",
    "Restore a backup",
    "Unfinished tasks",
    "Storage",
    "Forget local project memory",
    "Metrics",
    "Report",
    "Dashboard",
    "Which action should I use?",
    "Advanced model routing",
    "Chat model",
    "Choose summary model",
    "Current setup",
    "No models",
    "Back",
  ),
  ...SMART_SETTINGS_LABELS,
  ...seeds(
    "smart.description",
    "Summarize older messages while keeping recent context. Choose an approach before starting.",
    "Queue cleanup for the next completed turn. Older output stays retrievable; the next model request is still sent untrimmed. No summarizer call, but a history rewrite can incur cache cost.",
    "Check what can run, resolve setup issues, or review recent results. Nothing is sent to a provider.",
    "Choose how it runs, summary format, models and optional memory. Changes save when applied; Esc goes back.",
    "Browse or return to anchors in this session, hand off to a new session, restore a backup, review unfinished tasks, or inspect saved tool output.",
    "Hand off to a new session, restore a backup, review unfinished tasks, or inspect saved tool output.",
    "Report and dashboard, including the effective state.",
    "Every setting by category, and overrides for this branch only.",
    "Overrides kept with this conversation branch only; saved settings stay unchanged.",
    "Continue in a fresh session seeded with this session's anchor, ledger, always-kept files and memory. You add a note and review the seed first; nothing opens until you confirm.",
    "Pick an earlier conversation state to restore.",
    "Review unresolved tasks kept across compactions.",
    "Read-only inventory of saved tool output and retention. Nothing is deleted.",
    "Choose what to delete and confirm; other stores and backups are not affected.",
    "Effective state, recent issues and the metrics report as a message.",
    "Interactive metrics dashboard.",
    "Local checks, effective settings and setup guidance. No connection or billing check.",
    "Compaction, local cleanup and recovery in plain language.",
    "Changes are saved for all projects; This branch only changes just this branch.",
    "/smart-compact always works. • = changed from default.",
    "global = use the saved setting.",
    "Nothing changes until you press A. C or Esc keeps the conversation as it is.",
  ),
  ...seeds(
    "smart.hint",
    "Type to filter",
    "↑↓ move · Enter change/open · r reset · Esc back",
    "↑↓ choose · Enter select · Esc back",
    "Type to filter · Enter select · Esc cancel",
    "Enter save · Esc cancel",
    "Enter continue · Esc back",
    "Enter again to use",
    "No settings available",
    "No matching settings; edit search",
  ),
  ...COMMON_ACTIONS,
  ...seeds("hint.action", "change/open"),
  ...SMART_TEMPLATES.map(({ role, source }) => ({ role, source })),
];

const NATIVE_ENTRIES: readonly CatalogSeed[] = [
  ...seeds(
    "native.hint",
    "Enter to select",
    "↑/↓ to navigate",
    "Shift+Enter for newline",
    "Ctrl+U to clear",
    "Space to toggle",
    "Esc to cancel",
    "Esc to close",
    "Esc to go back",
    "Tab to switch questions",
  ),
  ...COMMON_ACTIONS,
];

function uniqueEntries(entries: readonly CatalogSeed[]): CatalogSeed[] {
  const seen = new Set<string>();
  const unique: CatalogSeed[] = [];
  for (const entry of entries) {
    const key = `${entry.role}\u0000${entry.source}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(entry);
  }
  return unique;
}

function sharedRole(role: AdapterRole): AdapterRole {
  if (role.endsWith(".settings-label") || role.endsWith(".menu-item")) return "label";
  if (role.endsWith(".description")) return "description";
  if (role.endsWith(".hint") || role === "hint.action") return "hint";
  if (role.endsWith(".template")) return "template";
  if (role.endsWith(".title") || role.endsWith(".notice") || role.endsWith(".chrome") || role.endsWith(".settings-chrome")) {
    return "chrome";
  }
  return role;
}

function indexExact(entries: readonly CatalogSeed[]): Map<string, CatalogSeed[]> {
  const index = new Map<string, CatalogSeed[]>();
  for (const entry of entries) {
    if (entry.source.includes("{")) continue;
    const existing = index.get(entry.source);
    if (existing) existing.push(entry);
    else index.set(entry.source, [entry]);
  }
  return index;
}

function makeAdapter(options: {
  entries: readonly CatalogSeed[];
  templates: readonly TemplateSpec[];
  labelRole?: AdapterRole;
  paddedSettingsRole?: AdapterRole;
  hintActionSources?: readonly string[];
}): AdapterSpec {
  const entries = uniqueEntries([
    ...options.entries.map((entry) => ({ ...entry, role: sharedRole(entry.role) })),
    ...options.templates.map(({ role, source }) => ({ role, source })),
  ].map((entry) => ({ ...entry, role: sharedRole(entry.role) })));
  const templates = options.templates.map((template) => ({ ...template, role: sharedRole(template.role) }));
  const taggedSettingsLabels = options.labelRole
    ? new Set(
        options.entries
          .filter(({ role }) => role === options.labelRole)
          .map(({ source }) => source),
      )
    : undefined;
  const settingsLabels = options.paddedSettingsRole
    ? options.entries
        .filter(({ role }) => role === options.paddedSettingsRole)
        .map(({ source }) => source)
        .sort((left, right) => visibleWidth(right) - visibleWidth(left))
    : undefined;
  return {
    entries,
    exactBySource: indexExact(entries),
    templates,
    taggedSettingsLabels,
    paddedSettingsRoles: options.paddedSettingsRole
      ? new Set([sharedRole(options.paddedSettingsRole)])
      : undefined,
    settingsLabels,
    hintActionSources: new Set(options.hintActionSources ?? []),
  };
}

const ACTION_SOURCES = COMMON_ACTIONS.map(({ source }) => source);

const SUBAGENTS_ADAPTER = makeAdapter({
  entries: SUBAGENTS_ENTRIES,
  templates: SUBAGENT_TEMPLATES,
  labelRole: "subagents.settings-label",
  hintActionSources: [...ACTION_SOURCES, "change", "reset"],
});

const PLAN_ADAPTER = makeAdapter({
  entries: PLAN_ENTRIES,
  templates: PLAN_TEMPLATES,
  paddedSettingsRole: "plan.settings-label",
  hintActionSources: ACTION_SOURCES,
});

const RPIV_ADAPTER = makeAdapter({
  entries: RPIV_ENTRIES,
  templates: RPIV_TEMPLATES,
  hintActionSources: [],
});

const WEB_ACCESS_ADAPTER = makeAdapter({
  entries: WEB_ACCESS_ENTRIES,
  templates: WEB_ACCESS_TEMPLATES,
  hintActionSources: ["navigate", "select", "cancel"],
});

const SMART_ADAPTER = makeAdapter({
  entries: SMART_ENTRIES,
  templates: SMART_TEMPLATES,
  paddedSettingsRole: "smart.settings-label",
  hintActionSources: [...ACTION_SOURCES, "change/open"],
});

const NATIVE_ADAPTER = makeAdapter({
  entries: NATIVE_ENTRIES,
  templates: [],
  hintActionSources: ACTION_SOURCES,
});

const OWNER_ADAPTERS = new Map<string, AdapterSpec>([
  [SUBAGENTS_OWNER, SUBAGENTS_ADAPTER],
  [PLAN_OWNER, PLAN_ADAPTER],
  [PLAN_KIT_OWNER, PLAN_ADAPTER],
  [RPIV_OWNER, RPIV_ADAPTER],
  [WEB_ACCESS_OWNER, WEB_ACCESS_ADAPTER],
  [SMART_OWNER, SMART_ADAPTER],
  ["pi", NATIVE_ADAPTER],
]);

const CONTROL_CHARACTER = /\p{Cc}/u;
const PLACEHOLDER = /\{([A-Za-z][A-Za-z0-9]*)\}/gu;

function adapterFor(owner: string): AdapterSpec | undefined {
  return OWNER_ADAPTERS.get(owner);
}

export function catalog(owner: string): CatalogItem[] {
  const adapter = adapterFor(owner);
  if (!adapter) return [];
  return adapter.entries.map(({ role, source }) => ({ owner, role, source }));
}

function readTranslation(
  role: AdapterRole,
  source: string,
  lookup: TranslationLookup,
): string | undefined {
  let translated: string;
  try {
    translated = lookup(role, source);
  } catch {
    return undefined;
  }
  if (typeof translated !== "string") return undefined;
  const oneLine = translated.trim();
  if (!oneLine || oneLine === source || CONTROL_CHARACTER.test(translated)) return undefined;
  return oneLine;
}

function exactTranslation(
  source: string,
  adapter: AdapterSpec,
  lookup: TranslationLookup,
  allowedRoles?: ReadonlySet<AdapterRole>,
  allowedSources?: ReadonlySet<string>,
): string | undefined {
  if (allowedSources && !allowedSources.has(source)) return undefined;
  for (const entry of adapter.exactBySource.get(source) ?? []) {
    if (allowedRoles && !allowedRoles.has(entry.role)) continue;
    const translated = readTranslation(entry.role, entry.source, lookup);
    if (translated !== undefined) return translated;
  }
  return undefined;
}

function templatePlaceholders(source: string): string[] {
  return [...source.matchAll(PLACEHOLDER)].map((match) => match[1]);
}

function translatedTemplate(
  translated: string,
  source: string,
  captures: Record<string, string | undefined>,
): string | undefined {
  const required = templatePlaceholders(source);
  const present = templatePlaceholders(translated);
  if (required.length !== present.length) return undefined;
  for (const name of required) {
    if (present.filter((candidate) => candidate === name).length !== 1) return undefined;
    if (captures[name] === undefined) return undefined;
  }
  for (const name of present) {
    if (!required.includes(name)) return undefined;
  }
  return translated.replace(PLACEHOLDER, (_match, name: string) => captures[name] ?? "");
}

function templateTranslation(
  source: string,
  adapter: AdapterSpec,
  lookup: TranslationLookup,
): string | undefined {
  for (const template of adapter.templates) {
    const match = template.pattern.exec(source);
    if (!match?.groups) continue;
    const translated = readTranslation(template.role, template.source, lookup);
    if (translated === undefined) continue;
    const result = translatedTemplate(translated, template.source, match.groups);
    if (result !== undefined) return result;
  }
  return undefined;
}

function splitOuterWhitespace(text: string): {
  leading: string;
  core: string;
  trailing: string;
} {
  const leading = /^[ \t]*/u.exec(text)?.[0] ?? "";
  const afterLeading = text.slice(leading.length);
  const trailing = /[ \t]*$/u.exec(afterLeading)?.[0] ?? "";
  return {
    leading,
    core: afterLeading.slice(0, afterLeading.length - trailing.length),
    trailing,
  };
}

function fitExactWidth(text: string, cells: number): string {
  const maximum = Math.max(0, Math.floor(cells));
  if (maximum === 0) return "";
  const fitted = stripTerminalSequences(truncateToWidth(text, maximum, "…"));
  return fitted + " ".repeat(Math.max(0, maximum - visibleWidth(fitted)));
}

interface SettingsRowSpan {
  label: string;
  start: number;
  end: number;
}

function settingsRowSpan(
  plainLine: string,
  adapter: AdapterSpec,
): SettingsRowSpan | undefined {
  const labels = adapter.settingsLabels;
  if (!labels?.length) return undefined;

  const prefix = /^[ \t]*(?:[>→›][ \t]*)?/u.exec(plainLine)?.[0] ?? "";
  const body = plainLine.slice(prefix.length);

  for (const label of labels) {
    if (!body.startsWith(label)) continue;
    const remaining = body.slice(label.length);
    if (remaining.length === 0 || /^[ \t]{2,}/u.test(remaining)) {
      return {
        label,
        start: prefix.length,
        end: prefix.length + label.length,
      };
    }
  }

  const clipped = /^(.*?)(…|\.\.\.)/u.exec(body);
  if (!clipped) return undefined;
  const stem = clipped[1].trimEnd();
  if (visibleWidth(stem) < 4) return undefined;
  const label = labels.find((candidate) => candidate.startsWith(stem));
  if (!label) return undefined;
  return {
    label,
    start: prefix.length,
    end: prefix.length + clipped[1].length + clipped[2].length,
  };
}

function translateSettingsRow(
  plainLine: string,
  adapter: AdapterSpec,
  lookup: TranslationLookup,
): string | undefined {
  const span = settingsRowSpan(plainLine, adapter);
  if (!span) return undefined;
  const translated = exactTranslation(
    span.label,
    adapter,
    lookup,
    adapter.paddedSettingsRoles,
  );
  if (translated === undefined) return undefined;
  const original = plainLine.slice(span.start, span.end);
  return plainLine.slice(0, span.start)
    + fitExactWidth(translated, visibleWidth(original))
    + plainLine.slice(span.end);
}

function translateHintSegment(
  text: string,
  adapter: AdapterSpec,
  lookup: TranslationLookup,
): string {
  const direct = exactTranslation(text, adapter, lookup);
  if (direct !== undefined) return direct;

  const templated = templateTranslation(text, adapter, lookup);
  if (templated !== undefined) return templated;

  const keyed = /^(\S+)[ \t]+(.+)$/u.exec(text);
  if (!keyed) return text;
  const [, keys, action] = keyed;
  if (!/^[A-Za-z0-9↑↓←→+\/\-]+$/u.test(keys)) return text;
  if (!adapter.hintActionSources.has(action)) return text;
  const translatedAction = exactTranslation(
    action,
    adapter,
    lookup,
    new Set(["hint"]),
    adapter.hintActionSources,
  );
  return translatedAction === undefined ? text : `${keys} ${translatedAction}`;
}

function hintLineTranslation(
  text: string,
  adapter: AdapterSpec,
  lookup: TranslationLookup,
): string | undefined {
  const parts = text.split(/([ \t]+[·•][ \t]+)/u);
  let changed = false;
  const translated = parts.map((part) => {
    if (!part || /^[ \t]+[·•][ \t]+$/u.test(part)) return part;
    const split = splitOuterWhitespace(part);
    if (!split.core) return part;
    const next = translateHintSegment(split.core, adapter, lookup);
    if (next === split.core) return part;
    changed = true;
    return split.leading + next + split.trailing;
  }).join("");
  return changed ? translated : undefined;
}

function translateTaggedSettingsRow(
  text: string,
  adapter: AdapterSpec,
  lookup: TranslationLookup,
): string | undefined {
  const labels = adapter.taggedSettingsLabels;
  if (!labels) return undefined;

  const match = /^([ \t]*(?:[>→›][ \t]*)?)(.+?)([ \t]{2,})(global|project)(?=$|[ \t])(.*)$/u.exec(text);
  if (!match) return undefined;
  const [, prefix, label, gapBeforeTag, tag, suffix] = match;
  if (!labels.has(label)) return undefined;

  const translatedLabel = exactTranslation(label, adapter, lookup, new Set(["label"]));
  if (translatedLabel === undefined) return undefined;
  const translatedTag = exactTranslation(
    tag,
    adapter,
    lookup,
    new Set(["chrome"]),
  );

  const labelWidth = visibleWidth(label);
  const tagWidth = visibleWidth(tag);
  return prefix
    + fitExactWidth(translatedLabel, labelWidth)
    + gapBeforeTag
    + fitExactWidth(translatedTag ?? tag, tagWidth)
    + suffix;
}

function translateLineCore(
  text: string,
  adapter: AdapterSpec,
  lookup: TranslationLookup,
): string {
  const settingsRow = translateSettingsRow(text, adapter, lookup);
  if (settingsRow !== undefined) return settingsRow;

  const taggedRow = translateTaggedSettingsRow(text, adapter, lookup);
  if (taggedRow !== undefined) return taggedRow;

  const exact = exactTranslation(text, adapter, lookup);
  if (exact !== undefined) return exact;

  const template = templateTranslation(text, adapter, lookup);
  if (template !== undefined) return template;

  return hintLineTranslation(text, adapter, lookup) ?? text;
}

function localizePlainText(
  text: string,
  adapter: AdapterSpec,
  lookup: TranslationLookup,
  width?: number,
): string {
  const split = splitOuterWhitespace(text);
  if (!split.core) return text;
  const translated = translateLineCore(split.core, adapter, lookup);
  if (translated === split.core) return text;
  const result = split.leading + translated + split.trailing;
  if (width === undefined || !Number.isFinite(width) || width <= 0) return result;
  return visibleWidth(result) > Math.max(1, Math.floor(width)) ? text : result;
}

interface TerminalRun {
  sequence: boolean;
  text: string;
}

function completeSequenceEnd(line: string, start: number): number {
  const first = line.charCodeAt(start);
  if (first === 0x1b) {
    if (start + 1 >= line.length) return line.length;
    const command = line[start + 1];
    if (command === "[") {
      for (let index = start + 2; index < line.length; index += 1) {
        const code = line.charCodeAt(index);
        if (code >= 0x40 && code <= 0x7e) return index + 1;
      }
      return line.length;
    }
    if (command === "]" || command === "_" || command === "P" || command === "X" || command === "^") {
      for (let index = start + 2; index < line.length; index += 1) {
        if (line.charCodeAt(index) === 0x07) return index + 1;
        if (line.charCodeAt(index) === 0x1b && line[index + 1] === "\\") return index + 2;
      }
      return line.length;
    }
    return Math.min(start + 2, line.length);
  }

  if (first === 0x9b) {
    for (let index = start + 1; index < line.length; index += 1) {
      const code = line.charCodeAt(index);
      if (code >= 0x40 && code <= 0x7e) return index + 1;
    }
    return line.length;
  }
  if (first === 0x9d || first === 0x90 || first === 0x98 || first === 0x9e || first === 0x9f) {
    for (let index = start + 1; index < line.length; index += 1) {
      if (line.charCodeAt(index) === 0x07) return index + 1;
      if (line.charCodeAt(index) === 0x1b && line[index + 1] === "\\") return index + 2;
    }
    return line.length;
  }
  return 0;
}

function splitTerminalRuns(line: string): TerminalRun[] {
  const runs: TerminalRun[] = [];
  let textStart = 0;
  let index = 0;
  const pushText = (end: number) => {
    if (end > textStart) runs.push({ sequence: false, text: line.slice(textStart, end) });
  };

  while (index < line.length) {
    const code = line.charCodeAt(index);
    const sequenceEnd = completeSequenceEnd(line, index);
    if (sequenceEnd > index) {
      pushText(index);
      runs.push({ sequence: true, text: line.slice(index, sequenceEnd) });
      index = sequenceEnd;
      textStart = index;
      continue;
    }
    if ((code < 0x20 && code !== 0x09) || (code >= 0x7f && code <= 0x9f)) {
      pushText(index);
      runs.push({ sequence: true, text: line[index] });
      index += 1;
      textStart = index;
      continue;
    }
    index += 1;
  }
  pushText(line.length);
  return runs;
}

function localizeRun(
  text: string,
  adapter: AdapterSpec,
  lookup: TranslationLookup,
  plainLine: string,
  standalone: boolean,
): string {
  const split = splitOuterWhitespace(text);
  if (!split.core) return text;

  let translated = standalone ? translateLineCore(split.core, adapter, lookup) : undefined;
  if (translated === split.core) translated = undefined;
  const tagged = /^[ \t]*(?:[>→›][ \t]*)?(.+?)[ \t]{2,}(?:global|project)(?=$|[ \t])/u.exec(plainLine);
  if (translated === undefined && tagged && adapter.taggedSettingsLabels?.has(tagged[1])) {
    translated = exactTranslation(
      split.core,
      adapter,
      lookup,
      new Set(["label", "chrome"]),
    );
  }

  if (!standalone) {
    translated ??= exactTranslation(split.core, adapter, lookup);
    translated ??= templateTranslation(split.core, adapter, lookup);
  }

  if (translated === undefined && adapter.paddedSettingsRoles) {
    translated = exactTranslation(
      split.core,
      adapter,
      lookup,
      adapter.paddedSettingsRoles,
    );
  }

  if (translated === undefined) {
    translated = hintLineTranslation(split.core, adapter, lookup);
  }

  if (translated === undefined) return text;
  const sourceWidth = visibleWidth(split.core);
  if (visibleWidth(translated) > sourceWidth) return text;
  return split.leading + fitExactWidth(translated, sourceWidth) + split.trailing;
}

function localizeSettingsRowRuns(
  runs: readonly TerminalRun[],
  line: string,
  plainLine: string,
  adapter: AdapterSpec,
  lookup: TranslationLookup,
): string | undefined {
  const span = settingsRowSpan(plainLine, adapter);
  if (!span) return undefined;

  const translated = exactTranslation(
    span.label,
    adapter,
    lookup,
    adapter.paddedSettingsRoles,
  );
  if (translated === undefined) return line;

  const labelWidth = visibleWidth(plainLine.slice(span.start, span.end));
  let offset = 0;
  let overlapIndex = -1;
  let overlapCount = 0;
  for (let index = 0; index < runs.length; index += 1) {
    const run = runs[index];
    if (run.sequence) continue;
    const start = offset;
    const end = start + run.text.length;
    if (start < span.end && end > span.start) {
      overlapCount += 1;
      overlapIndex = index;
    }
    offset = end;
  }
  if (overlapCount !== 1) return line;

  let runStart = 0;
  for (let index = 0; index < overlapIndex; index += 1) {
    const run = runs[index];
    if (!run.sequence) runStart += run.text.length;
  }
  const target = runs[overlapIndex];
  const localStart = span.start - runStart;
  const localEnd = span.end - runStart;
  if (localStart < 0 || localEnd > target.text.length) return line;

  return runs.map((run, index) => {
    if (index !== overlapIndex) return run.text;
    return run.text.slice(0, localStart)
      + fitExactWidth(translated, labelWidth)
      + run.text.slice(localEnd);
  }).join("");
}

function localizeStyledLine(
  line: string,
  adapter: AdapterSpec,
  lookup: TranslationLookup,
  width?: number,
): string {
  if (line.includes(CURSOR_MARKER)) return line;
  const plainLine = stripTerminalSequences(line);
  if (!plainLine.trim()) return line;

  const runs = splitTerminalRuns(line);
  const settingsRow = localizeSettingsRowRuns(runs, line, plainLine, adapter, lookup);
  if (settingsRow !== undefined) return settingsRow;
  const standalone = runs.filter((run) => !run.sequence && run.text.trim().length > 0).length === 1;
  const result = runs.map((run) => run.sequence
    ? run.text
    : localizeRun(run.text, adapter, lookup, plainLine, standalone)).join("");

  // This function receives already-laid-out rows. A width passed by a caller is
  // only a hint: clipping here can destroy dynamic paths after static chrome was
  // translated. Each changed run is fitted to its own original span instead.
  void width;
  return result === line ? line : result;
}

export function localizeText(
  text: string,
  owner: string,
  lookup: TranslationLookup,
  width?: number,
): string {
  if (typeof text !== "string" || text.length === 0) return text;
  if (/[\r\n]/u.test(text)) return text;
  const adapter = adapterFor(owner);
  if (!adapter) return text;
  if (text.includes("\x1b") || text.includes("\x07") || text.includes(CURSOR_MARKER)) {
    return localizeStyledLine(text, adapter, lookup, width);
  }
  return localizePlainText(text, adapter, lookup, width);
}

export function localizeLines(
  lines: readonly string[],
  owner: string,
  lookup: TranslationLookup,
  width: number,
): readonly string[] {
  const adapter = adapterFor(owner);
  if (!adapter) return lines;
  if (!Number.isFinite(width) || width <= 0) return lines;

  const cellLimit = Math.max(1, Math.floor(width));
  return lines.map((line) => {
    if (line.length === 0 || line.includes(CURSOR_MARKER)) return line;
    const plain = stripTerminalSequences(line);
    if (!plain.trim()) return line;
    if (line.includes("\x1b") || line.includes("\x07")) {
      return localizeStyledLine(line, adapter, lookup, cellLimit);
    }
    const split = splitOuterWhitespace(line);
    if (!split.core) return line;
    const translated = translateLineCore(split.core, adapter, lookup);
    if (translated === split.core) return line;
    const result = split.leading + translated + split.trailing;
    return visibleWidth(result) > cellLimit ? line : result;
  });
}
