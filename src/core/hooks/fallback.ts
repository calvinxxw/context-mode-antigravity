// D-HNE-GUARD-1 (owner decision 2026-10-29): a hook never errors. On any internal failure the hook still exits 0 with a
// valid decision for its host, built from the tool-name table alone: no project, no store, no policy module.
//   - own ctx_* tools and tools that cannot flood the context: allowed (ctx_doctor and the sandbox stay reachable);
//   - shell, large Read, grep and fetch tools: denied with the usual redirect plus one line naming the error.
//   D-1370-OLDNODE-ALLOW-1: on Node below NODE_MIN the server hosts get allowOutput instead (the server is degraded too).
// The error and its stack go to <data root>/hook-errors.log (append only, never cut), never only to stderr.
// Imports: contracts and the adapter table only. Nothing here throws.
const fs = process.getBuiltinModule("node:fs") as typeof import("node:fs");
import { basename, extname, join, resolve, sep } from "node:path";
import type { AgentId } from "../contracts/agents.ts";
import { dataRootOf } from "../project/config-dir.ts";
import {
  ANTIGRAVITY_DOC_EXTS, ANTIGRAVITY_DOC_RANGE_MAX_LINES, ANTIGRAVITY_DOC_READ_CAP,
  ANTIGRAVITY_PLUGIN_ROOT_ENV, ANTIGRAVITY_READ_CAP, ANTIGRAVITY_RULE_CAP_BYTES,
  ANTIGRAVITY_TRANSCRIPT_FILES, ANTIGRAVITY_TRANSCRIPT_RANGE_MAX_LINES,
  DATA_DIR_ENV, HOOK_ERROR_LOG_FILE, HOOK_FAULT_ENV, HOOK_FAULT_STAGES, NODE_MIN, HOOK_FAIL_CWD_KEYS, HOOK_FAIL_EVENT_KEYS, HOOK_FAIL_INPUT_KEYS, HOOK_FAIL_LINE, HOOK_FAIL_PRE_EVENTS, HOOK_FAIL_REDIRECT, PATH_RANGE_AGENT,
  HOOK_FAIL_TOOLS, HOOK_FAIL_TOOL_KEYS, HOOK_LOG_TAIL_BYTES, OUTPUT_CAP, OWN_TOOL_PREFIX, prefixToolNames, READ_PATH_KEYS, READ_PATH_LIST_KEY, REQUIRE_SECURITY_ENV,
} from "../contracts/constants.ts";
import type { AdapterRow, HookOutput } from "../contracts/types.ts";
import { PLUGIN_TOOL_NAME_PREFIX as ANTIGRAVITY_PLUGIN_TOOL_PREFIX } from "../../adapters/antigravity.ts";
import { getAdapter } from "../../adapters/table.ts";
import { isMediaRead } from "../policy/read-media.ts";
import { isOwnFile } from "../policy/own-file.ts";

type Rec = Record<string, unknown>;
const STRICT_OWN_TOOLS: readonly string[] = ["ctx_execute", "ctx_batch", "ctx_index"];
type Kind = "shell" | "read" | "grep" | "fetch";

function isRec(v: unknown): v is Rec {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function firstString(o: Rec, keys: readonly string[]): string {
  for (const k of keys) if (typeof o[k] === "string") return o[k] as string;
  return "";
}

/** The tool input as an object: a JSON string (Copilot toolArgs) is parsed, Antigravity toolCall.args is unwrapped, anything else unreadable gives {}. */
function inputOf(o: Rec): Rec {
  const tc = o.toolCall;
  if (isRec(tc) && isRec(tc.args)) return tc.args;
  for (const k of HOOK_FAIL_INPUT_KEYS) {
    let v = o[k];
    if (typeof v === "string") {
      try { v = JSON.parse(v); } catch { v = undefined; }
    }
    if (isRec(v)) return v;
  }
  return {};
}

function toolNameOf(o: Rec): string {
  const tc = o.toolCall;
  if (isRec(tc) && typeof tc.name === "string") return tc.name;
  return firstString(o, HOOK_FAIL_TOOL_KEYS);
}

function homeOf(env: NodeJS.ProcessEnv): string {
  return env.HOME ?? env.USERPROFILE ?? "";
}

/** <data root>/hook-errors.log ($CONTEXT_MODE_DATA_DIR or <home>/.context-mode, #1318), or "" when neither is known. */
export function hookLogPath(env: NodeJS.ProcessEnv): string {
  const dir = env[DATA_DIR_ENV];
  if (dir !== undefined && dir !== "") return join(dataRootOf(env, ""), HOOK_ERROR_LOG_FILE);
  const home = homeOf(env);
  return home === "" ? "" : join(dataRootOf(env, home), HOOK_ERROR_LOG_FILE);
}

/** A short, stable label: the CtxError code, else the error name. */
export function errorLabel(err: unknown): string {
  const code = isRec(err) ? err.code : undefined;
  if (typeof code === "string" && code !== "") return code;
  return err instanceof Error ? err.name : "Error";
}

/** Append one JSON line (time, agent, stage, label, message, stack). Never throws. */
export function logHookError(env: NodeJS.ProcessEnv, agent: string, stage: string, err: unknown): void {
  try {
    const file = hookLogPath(env);
    if (file === "") return;
    fs.mkdirSync(join(file, ".."), { recursive: true });
    const line = JSON.stringify({
      ts: new Date().toISOString(), agent, stage, label: errorLabel(err),
      message: err instanceof Error ? err.message : String(err), stack: err instanceof Error ? err.stack ?? "" : "",
    });
    fs.appendFileSync(file, line + "\n");
  } catch {
    process.stderr.write("hooks: " + stage + " failed: " + (err instanceof Error ? err.message : String(err)) + "\n"); // no log possible
  }
}

/**
 * D-1477-INPROC-STDERR-1 (#1477): a failure off the answer path (detached write, spool drain, own-call row). A subprocess
 * hook prints `line` on stderr; an in-process host (Pi, OMP, OpenCode) owns that stderr, its TUI, so there the error goes
 * to hook-errors.log (doctor D5). Never throws.
 */
export function reportDetached(agent: AgentId, stage: string, err: unknown, line: string): void {
  if (getAdapter(agent)?.installMode === "in-process") logHookError(process.env, agent, stage, err);
  else process.stderr.write(line);
}

/** The last logged hook error as {ts, stage, label}, read from the tail of the log; null when none. Never throws. */
export function lastHookError(env: NodeJS.ProcessEnv): { ts: string; stage: string; label: string } | null {
  try {
    const file = hookLogPath(env);
    if (file === "" || !fs.existsSync(file)) return null;
    const fd = fs.openSync(file, "r");
    try {
      const size = fs.fstatSync(fd).size;
      const start = Math.max(0, size - HOOK_LOG_TAIL_BYTES);
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      const lines = buf.toString("utf8").split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const j = JSON.parse(lines[i] ?? "") as Rec;
          if (typeof j.ts === "string" && typeof j.stage === "string" && typeof j.label === "string") return { ts: j.ts, stage: j.stage, label: j.label };
        } catch { /* partial first line of the tail, or a foreign line */ }
      }
      return null;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

let fired = false;
/** Test seam (HOOK_FAULT_ENV): throws once when `stage` is the named one. A no-op in production. */
export function fault(env: NodeJS.ProcessEnv, stage: (typeof HOOK_FAULT_STAGES)[number]): void {
  if (fired || env[HOOK_FAULT_ENV] !== stage) return;
  fired = true;
  throw new Error("injected fault at " + stage);
}

/** True when `version` (e.g. "v22.1.0") is below NODE_MIN. Numeric parts only; an unparsable part counts as 0. */
export function nodeTooOld(version: string): boolean {
  const a = (version.startsWith("v") ? version.slice(1) : version).split(".");
  const b = NODE_MIN.split(".");
  for (let i = 0; i < b.length; i++) {
    const x = Number(a[i] ?? 0) || 0;
    const y = Number(b[i]);
    if (x !== y) return x < y;
  }
  return false;
}

function has(list: readonly string[] | undefined, name: string): boolean {
  return list !== undefined && list.some((n) => n.toLowerCase() === name);
}

function kindOf(row: AdapterRow, name: string): Kind | null {
  const n = name.toLowerCase();
  if (has(row.nativeTools.shell, n) || has(HOOK_FAIL_TOOLS.shell, n)) return "shell";
  if (has(row.nativeTools.read, n) || has(HOOK_FAIL_TOOLS.read, n)) return "read";
  if (has(row.nativeTools.grep, n) || has(HOOK_FAIL_TOOLS.grep, n)) return "grep";
  if (has(row.nativeTools.webfetch, n) || has(HOOK_FAIL_TOOLS.fetch, n)) return "fetch";
  return null;
}

function isPreTool(row: AdapterRow, event: string): boolean {
  const e = event.toLowerCase();
  return HOOK_FAIL_PRE_EVENTS.includes(e) || (row.eventMap.PreToolUse ?? "").toLowerCase() === e;
}

function fileSize(abs: string): number {
  try {
    const st = fs.statSync(abs);
    return st.isFile() ? st.size : -1;
  } catch {
    return -1;
  }
}

function insideCwd(cwd: string, abs: string): boolean {
  if (cwd === "") return false;
  const root = resolve(cwd);
  const a = process.platform === "win32" ? abs.toLowerCase() : abs;
  const r = process.platform === "win32" ? root.toLowerCase() : root;
  const prefix = r.endsWith(sep) ? r : r + sep;
  return a === r || a.startsWith(prefix);
}

function antigravitySpan(input: Rec): number | null {
  const startRaw = input.StartLine ?? input.offset;
  const endRaw = input.EndLine ?? input.limit;
  if ((startRaw ?? null) === null && (endRaw ?? null) === null) return null;
  const start = typeof startRaw === "number" && Number.isFinite(startRaw) ? startRaw : undefined;
  const end = typeof endRaw === "number" && Number.isFinite(endRaw) ? endRaw : undefined;
  if (start !== undefined && end !== undefined) return end >= start ? end - start + 1 : 1;
  if (end !== undefined) return end > 0 ? end : 1;
  return Number.POSITIVE_INFINITY;
}

/** True when the Read target is a whole file over the output cap (or violates Antigravity's doc/transcript guards). */
function bigRead(agent: AgentId, input: Rec, cwd: string): boolean {
  const many = Array.isArray(input[READ_PATH_LIST_KEY]) ? (input[READ_PATH_LIST_KEY] as unknown[]).filter((x): x is string => typeof x === "string") : [];
  const paths = [firstString(input, READ_PATH_KEYS), ...many].filter((p) => p !== "");
  if (paths.length === 0) return false;
  if (agent === "antigravity") {
    const span = antigravitySpan(input);
    const hasByteOffset = typeof input.ByteOffset === "number" && Number.isFinite(input.ByteOffset) && input.ByteOffset > 0;
    for (const p of paths) {
      const abs = resolve(cwd, p);
      const size = fileSize(abs);
      if (size <= 0) continue;
      if (ANTIGRAVITY_TRANSCRIPT_FILES.includes(basename(abs).toLowerCase()) && size > OUTPUT_CAP) {
        if (span === null || span > ANTIGRAVITY_TRANSCRIPT_RANGE_MAX_LINES) return true;
        continue;
      }
      const isDoc = ANTIGRAVITY_DOC_EXTS.includes(extname(abs).toLowerCase());
      const wsRule = size <= ANTIGRAVITY_RULE_CAP_BYTES && (process.platform === "win32" ? abs.toLowerCase() === resolve(cwd, "GEMINI.md").toLowerCase() : abs === resolve(cwd, "GEMINI.md"));
      if (
        isDoc
        && size > ANTIGRAVITY_DOC_READ_CAP
        && insideCwd(cwd, abs)
        && !isOwnFile(agent, cwd, p)
        && !wsRule
        && !isMediaRead(agent, abs)
        && (span === null || span > ANTIGRAVITY_DOC_RANGE_MAX_LINES)
      ) {
        return true;
      }
      if (span === null && !hasByteOffset && size > ANTIGRAVITY_READ_CAP && !isMediaRead(agent, abs) && !isOwnFile(agent, cwd, p)) {
        return true;
      }
    }
    return false;
  }
  if ((input.offset ?? null) !== null || (input.limit ?? null) !== null || (input.StartLine ?? null) !== null || (input.EndLine ?? null) !== null) return false; // a ranged Read is never denied (same as decide)
  // D-R47-READ-MEDIA-1: an image or PDF the host shows as a block is not denied (same as decide).
  // D-R48-OWN-FILE-1 (#1326): the agent's own skill and rule files are not denied (same as decide).
  return paths.some((p) => fileSize(resolve(cwd, p)) > OUTPUT_CAP
    && !isMediaRead(agent, resolve(cwd, p)) && !isOwnFile(agent, cwd, p));
}

/** This host's allow reply, in its own shape (a valid document for every host). Never throws. */
export function allowOutput(agent: AgentId): HookOutput {
  try {
    return getAdapter(agent).encode({ event: "PreToolUse", agent, sessionId: "", cwd: "", turn: 0 }, { kind: "allow" });
  } catch {
    return { stdout: "", exitCode: 0 };
  }
}

/**
 * The host-shaped answer to a hook that failed. `raw` is the parsed stdin (any shape). Never throws.
 * A PreToolUse call that could flood the context is denied; everything else is this host's allow shape.
 */
export function failureOutput(agent: AgentId, raw: unknown, err: unknown, cwdFallback = "", env: NodeJS.ProcessEnv = process.env): HookOutput {
  const baseRow = getAdapter(agent);
  const row = agent === "antigravity" && (env[ANTIGRAVITY_PLUGIN_ROOT_ENV] ?? "") !== ""
    ? { ...baseRow, toolNamePrefix: ANTIGRAVITY_PLUGIN_TOOL_PREFIX }
    : baseRow;
  try {
    if (!isRec(raw)) return allowOutput(agent);
    if (!isPreTool(row, firstString(raw, HOOK_FAIL_EVENT_KEYS))) return allowOutput(agent);
    const name = toolNameOf(raw);
    // D-SEC-TOOL-RULES-1 (M1): under CONTEXT_MODE_REQUIRE_SECURITY=1 a failed hook checked no rule, so the own tools that
    // run commands or read files are denied too; ctx_search and the rest stay reachable (ctx_doctor names the fix).
    if (name !== "" && process.env[REQUIRE_SECURITY_ENV] === "1" && STRICT_OWN_TOOLS.some((t) => name.endsWith(t))) {
      const cwd = firstString(raw, HOOK_FAIL_CWD_KEYS) || cwdFallback;
      return row.encode({ event: "PreToolUse", agent, sessionId: "", cwd, turn: 0 }, { kind: "deny", reason: HOOK_FAIL_LINE(errorLabel(err), row.toolNamePrefix) });
    }
    if (name === "" || name.includes(OWN_TOOL_PREFIX)) return allowOutput(agent);
    const kind = kindOf(row, name);
    if (kind === null) return allowOutput(agent);
    const cwd = firstString(raw, HOOK_FAIL_CWD_KEYS) || cwdFallback;
    if (kind === "read" && !bigRead(agent, inputOf(raw), cwd)) return allowOutput(agent);
    const redirect = kind === "read" ? (agent === PATH_RANGE_AGENT ? HOOK_FAIL_REDIRECT.readPath : HOOK_FAIL_REDIRECT.read) : HOOK_FAIL_REDIRECT[kind];
    const reason = prefixToolNames(redirect, row.toolNamePrefix) + "\n" + HOOK_FAIL_LINE(errorLabel(err), row.toolNamePrefix);
    return row.encode({ event: "PreToolUse", agent, sessionId: "", cwd, turn: 0 }, { kind: "deny", reason });
  } catch {
    return { stdout: "", exitCode: 0 };
  }
}
