import path from "node:path";

/**
 * Codex runs a project's hooks only after the user trusted them, and skips untrusted hooks
 * silently: an untrusted Codex reviewer still runs, but Entire does not record it. Codex saves
 * trust in its `config.toml`:
 *
 *   [projects."<main checkout>"]
 *   trust_level = "trusted"
 *
 *   [hooks.state."<main checkout>/.codex/hooks.json:<event>:<group>:<hook>"]
 *   trusted_hash = "sha256:…"
 *
 * Codex reads a directory's own `[projects."<path>"]` entry before the repository root's, so an
 * explicit entry for a worktree (trusted or not) wins over the main checkout's.
 *
 * In a linked worktree Codex runs the main checkout's hooks file and keys their trust by that
 * file's path, so the checks read that file (as `entire status` names it) rather than the
 * worktree's own.
 *
 * The plugin only reads this file; it never grants trust. The saved hash covers the hook's
 * content and cannot be recomputed here, so saved trust is never reported as confirmed: only
 * missing trust is reported.
 */

type TomlValue = string | number | boolean;

/** Splits a TOML table header (`hooks.state."a.b"`) into its keys. */
export function parseTableHeader(header: string): string[] | null {
  const keys: string[] = [];
  let index = 0;
  const text = header.trim();
  while (index < text.length) {
    while (text[index] === " " || text[index] === "\t") index += 1;
    const quote = text[index];
    if (quote === '"' || quote === "'") {
      let key = "";
      index += 1;
      while (index < text.length && text[index] !== quote) {
        if (quote === '"' && text[index] === "\\" && index + 1 < text.length) {
          const next = text[index + 1] as string;
          key += next === "n" ? "\n" : next === "t" ? "\t" : next;
          index += 2;
          continue;
        }
        key += text[index];
        index += 1;
      }
      if (text[index] !== quote) return null;
      index += 1;
      keys.push(key);
    } else {
      const match = /^[A-Za-z0-9_-]+/.exec(text.slice(index));
      if (!match) return null;
      keys.push(match[0]);
      index += match[0].length;
    }
    while (text[index] === " " || text[index] === "\t") index += 1;
    if (index < text.length) {
      if (text[index] !== ".") return null;
      index += 1;
    }
  }
  return keys.length > 0 ? keys : null;
}

/**
 * The index of the `]` that closes a table header: the first one outside quoted keys, so a
 * trailing comment such as `# note [local]` is not part of the header. -1 when there is none.
 */
export function headerEnd(line: string): number {
  let quote: string | null = null;
  for (let index = 1; index < line.length; index += 1) {
    const character = line[index] as string;
    if (quote) {
      if (quote === '"' && character === "\\") {
        index += 1;
      } else if (character === quote) {
        quote = null;
      }
      continue;
    }
    if (character === '"' || character === "'") quote = character;
    else if (character === "]") return index;
    else if (character === "#") return -1;
  }
  return -1;
}

function parseScalar(raw: string): TomlValue | undefined {
  const value = raw.trim();
  const basic = /^"((?:[^"\\]|\\.)*)"/.exec(value);
  if (basic) return (basic[1] as string).replace(/\\(.)/g, "$1");
  const literal = /^'([^']*)'/.exec(value);
  if (literal) return literal[1];
  if (/^(true|false)\b/.test(value)) return value.startsWith("true");
  const number = /^[+-]?\d+(\.\d+)?\b/.exec(value);
  if (number) return Number(number[0]);
  return undefined;
}

/**
 * The tables of a TOML document with their simple `key = value` entries. Only what trust checks
 * need: arrays, inline tables and multi-line strings are skipped, not interpreted.
 */
export function readTomlTables(text: string): Map<string, Map<string, TomlValue>> {
  const tables = new Map<string, Map<string, TomlValue>>();
  let current = new Map<string, TomlValue>();
  tables.set(JSON.stringify([]), current);
  let inMultiline: string | null = null;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (inMultiline) {
      if (line.includes(inMultiline)) inMultiline = null;
      continue;
    }
    if (line === "" || line.startsWith("#")) continue;
    if (line.startsWith("[[")) {
      current = new Map();
      continue;
    }
    if (line.startsWith("[")) {
      const end = headerEnd(line);
      const keys = end > 0 ? parseTableHeader(line.slice(1, end)) : null;
      current = new Map();
      if (keys) tables.set(JSON.stringify(keys), current);
      continue;
    }
    const assignment = /^([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(line);
    if (!assignment) continue;
    const value = assignment[2] as string;
    const multiline = /^("""|''')/.exec(value);
    if (multiline && !value.slice(3).includes(multiline[1] as string)) {
      inMultiline = multiline[1] as string;
      continue;
    }
    const parsed = parseScalar(value);
    if (parsed !== undefined) current.set(assignment[1] as string, parsed);
  }
  return tables;
}

/** `PostToolUse` → `post_tool_use`, as Codex names hook events in its trust keys. */
export function snakeCaseEvent(event: string): string {
  return event
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();
}

/** The `<event>:<group>:<hook>` suffixes of every hook in a `.codex/hooks.json` document. */
export function hookIdentifiers(hooksJson: unknown): string[] {
  if (typeof hooksJson !== "object" || hooksJson === null) return [];
  const hooks = (hooksJson as { hooks?: unknown }).hooks;
  if (typeof hooks !== "object" || hooks === null) return [];
  const identifiers: string[] = [];
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    groups.forEach((group, groupIndex) => {
      const entries = (group as { hooks?: unknown } | null)?.hooks;
      if (!Array.isArray(entries)) return;
      entries.forEach((_hook, hookIndex) => {
        identifiers.push(`${snakeCaseEvent(event)}:${groupIndex}:${hookIndex}`);
      });
    });
  }
  return identifiers;
}

export interface CodexTrust {
  /** The directory whose project entry Codex uses, and where trust should be saved. */
  effectivePath: string;
  /** Whether the checkout has its own `[projects."<checkout>"]` entry (which wins). */
  hasOwnEntry: boolean;
  projectTrusted: boolean;
  totalHooks: number;
  /** Hooks with a saved trust hash; whether it still matches their content is unknown. */
  savedHooks: number;
}

function projectEntry(tables: Map<string, Map<string, TomlValue>>, directory: string) {
  return tables.get(JSON.stringify(["projects", path.resolve(directory)]));
}

/** Where Codex looks for this checkout's trust: its own entry if it has one, else the main checkout. */
export function codexTrustPath(configText: string | null, checkout: string, mainCheckout: string): string {
  if (configText === null || path.resolve(checkout) === path.resolve(mainCheckout)) return mainCheckout;
  return projectEntry(readTomlTables(configText), checkout) ? checkout : mainCheckout;
}

/** Trust for the hooks of one checkout, with Codex's precedence. */
export function evaluateCodexTrust(options: {
  configText: string;
  hooksJson: unknown;
  checkout: string;
  mainCheckout: string;
  /**
   * The hooks file Codex runs. When given, only approval records for this file count: Codex keys
   * them by the file's path. Without it, records under either checkout count.
   */
  hooksFile?: string;
}): CodexTrust {
  const tables = readTomlTables(options.configText);
  const own = path.resolve(options.checkout) === path.resolve(options.mainCheckout) ? undefined : projectEntry(tables, options.checkout);
  const entry = own ?? projectEntry(tables, options.mainCheckout);
  const effectivePath = own ? options.checkout : options.mainCheckout;
  const files = options.hooksFile
    ? [options.hooksFile]
    : [effectivePath, options.mainCheckout, options.checkout].map((root) => path.join(root, ".codex", "hooks.json"));
  const hookFiles = [...new Set(files.map((file) => path.resolve(file)))];
  const identifiers = hookIdentifiers(options.hooksJson);
  const savedHooks = identifiers.filter((identifier) =>
    hookFiles.some((file) => {
      const state = tables.get(JSON.stringify(["hooks", "state", `${file}:${identifier}`]));
      return typeof state?.get("trusted_hash") === "string";
    }),
  ).length;
  return {
    effectivePath,
    hasOwnEntry: own !== undefined,
    projectTrusted: entry?.get("trust_level") === "trusted",
    totalHooks: identifiers.length,
    savedHooks,
  };
}

export function codexConfigPath(env: NodeJS.ProcessEnv, homeDir: string): string {
  const codexHome = env.CODEX_HOME?.trim();
  return path.join(codexHome ? codexHome : path.join(homeDir, ".codex"), "config.toml");
}
