import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { readFile, realpath, readdir } from "node:fs/promises";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { getPackageDir, VERSION } from "@earendil-works/pi-coding-agent";

const exec = promisify(execFile);
const sourceExtension = /\.(?:[cm]?[jt]sx?|json)$/i;
const gitOptions = { timeout: 3500, maxBuffer: 2_000_000, windowsHide: true, encoding: "buffer" as const };
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

function canonicalForMatch(path: string): string {
  const normalized = path.replaceAll("\\", "/").replace(/^file:\/\/\/(?=[a-z]:)/i, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

async function findPackage(entry: string, base?: string) {
  const candidates = [base, dirname(entry)].filter((path): path is string => Boolean(path));
  for (const candidate of candidates) {
    let path = candidate;
    while (path !== dirname(path)) {
      try {
        const manifest = JSON.parse(await readFile(join(path, "package.json"), "utf8"));
        if (typeof manifest.name === "string") return { path, name: manifest.name as string, version: manifest.version as string | undefined };
      } catch { /* local files need no manifest */ }
      if (path === base || path.endsWith(`${sep}node_modules`)) break;
      path = dirname(path);
    }
  }
}

async function fileDigest(entry: string, root: string): Promise<string> {
  const seen = new Map<string, string>();
  async function visit(path: string) {
    if (seen.has(path)) return;
    const source = await readFile(path, "utf8");
    seen.set(path, hash(source));
    if (!/\.[cm]?[jt]sx?$/.test(path)) return;
    for (const [, target] of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s*)["'](\.\.?\/[^"']+)["']/g)) {
      const resolved = resolve(dirname(path), target);
      const location = relative(root, resolved);
      if (location.startsWith(`..${sep}`) || location === "..") continue;
      const stem = resolved.replace(/\.[cm]?js$/, "");
      for (const file of new Set([resolved, `${stem}.ts`, `${resolved}.js`, `${resolved}.ts`, join(resolved, "index.ts"), join(resolved, "index.js")])) {
        if (!sourceExtension.test(file)) continue;
        try { await visit(file); break; } catch (error) {
          if (!["ENOENT", "EISDIR", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        }
      }
    }
  }
  await visit(entry);
  return hash(JSON.stringify([...seen].sort()));
}

async function gitVersion(root: string): Promise<string> {
  const [head, changed] = await Promise.all([
    exec("git", ["-C", root, "rev-parse", "HEAD"], gitOptions),
    exec("git", ["-C", root, "diff", "--no-ext-diff", "--binary", "HEAD", "--", "."], gitOptions),
  ]);
  return `${head.stdout.toString().trim()}:${hash(changed.stdout)}`;
}

export async function inventory(loaded: readonly any[]) {
  const versions = new Map<string, string>([["pi", VERSION], ["ui-zh", VERSION]]);
  const roots = new Map<string, string>();
  const entries = new Map<string, string>();
  const packages = new Map<string, string>();
  const rootsByLength: Array<[string, string]> = [];

  await Promise.all(loaded.map(async (extension) => {
    const info = extension.sourceInfo;
    const path = extension.resolvedPath ?? info?.path;
    if (typeof path !== "string" || /^(builtin:|<)/.test(path)) return;
    try {
      const entry = await realpath(path);
      const localizer = canonicalForMatch(entry).endsWith("/extensions/ui-zh/index.ts");
      const manifest = info?.origin === "package" ? await findPackage(entry, info?.baseDir) : undefined;
      const scope = info?.scope ?? "user";
      const owner = localizer ? "ui-zh" : manifest
        ? scope === "user" ? manifest.name : `${manifest.name}@${scope}:${hash(manifest.path).slice(0, 12)}`
        : `local:${hash(entry).slice(0, 24)}`;
      const source = String(info?.source ?? "");
      const root = manifest?.path ?? dirname(entry);
      let version: string;
      if (localizer) version = VERSION;
      else if (source.startsWith("npm:") && manifest?.version) version = `npm:${manifest.version}`;
      else if (/^(?:git:|git\+|https?:|ssh:|git@)/.test(source)) version = `git:${await gitVersion(root)}:${await fileDigest(entry, root)}`;
      else version = `local:${await fileDigest(entry, root)}`;
      if (manifest?.name === "@narumitw/pi-plan-mode") {
        const kit = join(root, "..", "pi-tui-kit", "package.json");
        const kitManifest = JSON.parse(await readFile(kit, "utf8"));
        version += `:tui-kit:${kitManifest.version}`;
        rootsByLength.push([canonicalForMatch(dirname(kit)) + "/", owner]);
      }
      roots.set(owner, root);
      if (manifest) packages.set(owner, manifest.name);
      entries.set(canonicalForMatch(entry), owner);
      if (manifest || localizer) rootsByLength.push([canonicalForMatch(root) + "/", owner]);
      return { owner, entry: relative(root, entry), version };
    } catch {
      // An unverified extension gets its original text until its identity is available.
    }
  })).then((rows) => {
    const grouped = new Map<string, string[]>();
    for (const row of rows) {
      if (!row) continue;
      const values = grouped.get(row.owner) ?? [];
      values.push(JSON.stringify([row.entry, row.version]));
      grouped.set(row.owner, values);
    }
    for (const [owner, values] of grouped) versions.set(owner, hash(JSON.stringify(values.sort())));
  });

  rootsByLength.sort(([a], [b]) => b.length - a.length);
  function pathOwner(path: string): string | undefined {
    if (path.startsWith("builtin:")) return "pi";
    const normalized = canonicalForMatch(path);
    return entries.get(normalized) ?? rootsByLength.find(([prefix]) => normalized.startsWith(prefix))?.[1];
  }
  function ownerFromStack(stack: string): string | undefined {
    for (const line of stack.split("\n").slice(1)) {
      const location = /((?:file:\/\/\/)?(?:[a-z]:[\\/]|\/)[^\r\n]*?):\d+:\d+\)?$/i.exec(line)?.[1];
      if (!location) continue;
      const owner = pathOwner(location);
      if (owner === "ui-zh" && /\/index\.ts$/i.test(canonicalForMatch(location))) return owner;
      if (owner && owner !== "ui-zh") return owner;
    }
  }
  return { versions, roots, packages, pathOwner, ownerFromStack };
}

function literal(value: string, quote: string): string {
  if (quote === '"') {
    try { return JSON.parse(`"${value}"`); } catch { /* accept plain source below */ }
  }
  return value.replace(/\\(["'`\\])/g, "$1");
}

type Entry = { owner: string; role: string; source: string };

async function fields(path: string, owner: string, allowed: RegExp, section?: RegExp): Promise<Entry[]> {
  const file = await readFile(path, "utf8");
  const source = section ? section.exec(file)?.[0] ?? "" : file;
  const items: Entry[] = [];
  for (const match of source.matchAll(/\b(label|description|title|disabledReason|placeholder)\s*:\s*(["'`])((?:\\.|(?!\2)[^\n\\])*?)\2/g)) {
    const [, field, quote, raw] = match;
    if (!allowed.test(field) || raw.includes("${")) continue;
    items.push({ owner, role: field === "title" || field === "placeholder" ? "chrome" : field === "disabledReason" ? "description" : field, source: literal(raw, quote) });
  }
  return items;
}

export async function staticFields(roots: Map<string, string>, packages: Map<string, string>): Promise<Entry[]> {
  const native = join(getPackageDir(), "dist", "modes", "interactive", "components");
  const sources: Array<Promise<Entry[]>> = [];
  for (const name of await readdir(native).catch(() => [] as string[])) {
    if (extname(name) === ".js" && /settings|selector/.test(name)) sources.push(fields(join(native, name), "pi", /^(?:label|description|disabledReason|title|placeholder)$/));
  }
  for (const [owner, root] of roots) {
    const name = packages.get(owner);
    if (name === "@tintinweb/pi-subagents") {
      sources.push(fields(join(root, "src", "index.ts"), owner, /^(?:label|description)$/, /function buildItems\(\): SettingItem\[\][\s\S]*?(?=function applyValue\()/));
    }
    if (name === "@narumitw/pi-plan-mode") {
      for (const file of await readdir(join(root, "src")).catch(() => [] as string[])) {
        if (/menu.*\.ts$/.test(file)) sources.push(fields(join(root, "src", file), owner, /^(?:label|description|disabledReason|title)$/));
      }
    }
    if (name === "pi-smart-compact") {
      sources.push(fields(join(root, "dist", "index.js"), owner, /^(?:label|description)$/, /var MODEL_SETTINGS = [\s\S]*?(?=function invalidSettingsLine\()/));
    }
  }
  return (await Promise.all(sources.map((source) => source.catch(() => [])))).flat();
}
