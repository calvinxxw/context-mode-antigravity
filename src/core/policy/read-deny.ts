// D-DU-DENY-1: the Read (or one-file shell dump) deny over OUTPUT_CAP, impl/08 §6.1 step 6.
// One line from src/prompt/hooks/read-deny.md (inlined by build/build.mjs, lint-covered by build/prompt-lint.mjs):
// the exact ctx_execute call for this file. A ranged Read stays allowed (decide.ts); the text no longer lists it.
// D-1538-LITERAL-CALL-1 (#1538): the call is a literal object a model copies as is; the path goes in JSON-escaped, so a
// Windows backslash or a quote in it keeps the call valid.
import { extname } from "node:path";
import { READ_DENY_PATH_RANGE_TEMPLATE, READ_DENY_RANGE_TEMPLATE, READ_DENY_TEMPLATE } from "../../prompt/_generated.ts";
import { ANTIGRAVITY_PROSE_DOC_EXTS, prefixToolNames } from "../contracts/constants.ts";

export { READ_DENY_PATH_RANGE_TEMPLATE, READ_DENY_RANGE_TEMPLATE, READ_DENY_TEMPLATE };
const SIZE = "{size}";
const PATH = "{path}";

/** Size first, path last: the path is never re-scanned for a placeholder. */
/** D-HL-NAMES-1: tool names take the host prefix before the path goes in, so the path is never rewritten. */
export function READ_DENY_MESSAGE(path: string, size: number | string, prefix = ""): string {
  return prefixToolNames(READ_DENY_TEMPLATE, prefix).split(SIZE).join(String(size)).split(PATH).join(JSON.stringify(path).slice(1, -1));
}

/** D-R48-DENY-ROUTE-1 (#1326): a file ctx_execute(file=) cannot open (outside the project) gets the route that works
 *  for it: the host's own ranged read, or a bounded sed range, both of which the hooks always allow. */
export function READ_DENY_RANGE_MESSAGE(path: string, size: number | string): string {
  return READ_DENY_RANGE_TEMPLATE.split(SIZE).join(String(size)).split(PATH).join(path);
}

/** #1620 D-1620-OMP-RANGE-HINT-1: OMP's read takes `path` only, with the line range inline (D-1392-OMP-RANGE-1), so its
 *  range deny shows one literal read call; the path goes in JSON-escaped, so a Windows backslash or a quote keeps it valid. */
export function READ_DENY_PATH_RANGE_MESSAGE(path: string, size: number | string): string {
  return READ_DENY_PATH_RANGE_TEMPLATE.split(SIZE).join(String(size)).split(PATH).join(JSON.stringify(path).slice(1, -1));
}

/** Antigravity read_file deny (>46 KB): preserves ctx_execute guidance and adds StartLine/EndLine + quick_outline route. */
export function ANTIGRAVITY_READ_DENY_MESSAGE(path: string, size: number | string, prefix = ""): string {
  return READ_DENY_MESSAGE(path, size, prefix) + " Or read in ranges with StartLine/EndLine (use quick_outline first for code).";
}

/** Antigravity out-of-workspace read_file / shell-dump deny (>cap): names StartLine/EndLine + quick_outline(cwd) instead of POSIX offset/limit/sed. */
export function ANTIGRAVITY_READ_DENY_RANGE_MESSAGE(path: string, size: number | string): string {
  return `context-mode: ${size}-byte file, over the one-read limit. Read "${path}" in ranges with StartLine/EndLine (use quick_outline with cwd set to its directory first for code).`;
}

/** Antigravity in-workspace doc/data deny (>20 KB unranged or >250-line slice): routes to ctx_index / ctx_execute with NO StartLine/EndLine escape hatch. */
export function ANTIGRAVITY_DOC_DENY_MESSAGE(path: string, size: number | string, prefix = ""): string {
  const ext = extname(path).toLowerCase();
  if (ANTIGRAVITY_PROSE_DOC_EXTS.includes(ext)) {
    return `context-mode: ${size}-byte doc, over the 20 KB one-read limit. Index it with ${prefix}ctx_index(path="${path}") then query via ${prefix}ctx_search, or summarize with ${prefix}ctx_execute(language, code, file="${path}").`;
  }
  return READ_DENY_MESSAGE(path, size, prefix);
}

/** Antigravity conversation transcript guard (>16 KB unranged or >50-line slice): redirects to ctx_resume + ctx_search(scope:"session"). */
export function ANTIGRAVITY_TRANSCRIPT_DENY_MESSAGE(path: string, size: number | string, prefix = ""): string {
  return `context-mode: ${size}-byte transcript ("${path}"). Use ${prefix}ctx_resume and ${prefix}ctx_search(scope="session", sort="timeline") instead of reading raw transcripts into context (pinpoint <=50-line reads stay allowed).`;
}
