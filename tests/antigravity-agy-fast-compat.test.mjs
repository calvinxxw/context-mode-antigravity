import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildMatcher } from "../build/manifests.ts";
import { decode, POST_CHECK_TOOL_NAMES, POST_EDIT_TOOL_NAMES, PRE_CONTEXT_TOOL_NAMES } from "../src/adapters/antigravity.ts";
import { getAdapter } from "../src/adapters/table.ts";
import { ANTIGRAVITY_DOC_RANGE_MAX_LINES, ANTIGRAVITY_DOC_READ_CAP, ANTIGRAVITY_EXEC_TIMEOUT_MS, ANTIGRAVITY_READ_CAP, ANTIGRAVITY_TRANSCRIPT_RANGE_MAX_LINES, OUTPUT_CAP } from "../src/core/contracts/constants.ts";
import { handleHook } from "../src/core/hooks/dispatch.ts";
import { failureOutput } from "../src/core/hooks/fallback.ts";
import { readSessionEvents } from "../src/core/journal/read.ts";
import { composeMatcher } from "../src/core/ops/doctor-config.ts";
import { decide } from "../src/core/policy/decide.ts";
import { readAntigravityContext, writeAntigravityContext } from "../src/core/project/antigravity-context.ts";
import { resolveProject } from "../src/core/project/resolve.ts";
import { closeDb, openDb } from "../src/core/store/db.ts";
import { ctxExecute } from "../src/core/tools/execute.ts";
import { ANTIGRAVITY_INSTRUCTIONS } from "../src/entries/server.ts";

function tmp(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "cm-agy-compat-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("Antigravity × agy-fast compatibility patches", () => {
  test("Patch A: PostToolUse matcher includes agy-fast apply_edits while PreToolUse stays narrow", () => {
    const row = getAdapter("antigravity");
    const preBuild = buildMatcher(row, "PreToolUse");
    const postBuild = buildMatcher(row, "PostToolUse");
    const preDoctor = composeMatcher(row, "PreToolUse");
    const postDoctor = composeMatcher(row, "PostToolUse");

    assert.equal(preBuild, preDoctor);
    assert.equal(postBuild, postDoctor);
    for (const toolName of [...POST_EDIT_TOOL_NAMES, ...POST_CHECK_TOOL_NAMES]) {
      assert.equal(new RegExp(preBuild).test(toolName), false, `PreToolUse must skip ${toolName}`);
      assert.equal(new RegExp(postBuild).test(toolName), true, `PostToolUse must track ${toolName}`);
    }
    for (const toolName of PRE_CONTEXT_TOOL_NAMES) {
      assert.equal(new RegExp(preBuild).test(toolName), true, `PreToolUse must match ${toolName}`);
      assert.equal(new RegExp(postBuild).test(toolName), true, `PostToolUse must match ${toolName}`);
    }
  });

  test("Patch A: decode maps agy-fast apply_edits (eager and lazy) to Edit with resolved file_paths", () => {
    const workDir = path.resolve(tmpdir(), "proj-demo");
    const eager = decode({
      hookEventName: "PostToolUse",
      conversationId: "conv-1",
      cwd: workDir,
      toolCall: {
        name: "mcp_agy-fast_fast_apply_edits",
        args: {
          cwd: workDir,
          edits: [
            { path: "src/a.ts", hunks: [{ target: "x", replacement: "y" }] },
            { path: "src/b.ts", hunks: [{ target: "1", replacement: "2" }] },
          ],
        },
      },
    });
    assert.equal(eager.tool?.canonicalName, "Edit");
    assert.deepEqual(eager.tool?.input.file_paths, [
      path.resolve(workDir, "src/a.ts"),
      path.resolve(workDir, "src/b.ts"),
    ]);
    assert.equal(eager.tool?.input.file_path, path.resolve(workDir, "src/a.ts"));

    const lazy = decode({
      hookEventName: "PostToolUse",
      conversationId: "conv-1",
      cwd: workDir,
      toolCall: {
        name: "call_mcp_tool",
        args: {
          ServerName: "agy-fast_fast",
          ToolName: "apply_edits",
          Arguments: {
            cwd: workDir,
            edits: JSON.stringify([{ path: "src/c.ts", hunks: [] }]),
          },
        },
      },
    });
    assert.equal(lazy.tool?.canonicalName, "Edit");
    assert.deepEqual(lazy.tool?.input.file_paths, [path.resolve(workDir, "src/c.ts")]);
  });

  test("Patch A: PostToolUse journals every file edited by apply_edits and skips dryRun", async (t) => {
    const work = tmp(t);
    const dataDir = tmp(t);
    const env = { ...process.env, CONTEXT_MODE_DATA_DIR: dataDir };
    const sessionId = "agy-batch-edit-session";

    await handleHook("antigravity", {
      hookEventName: "PostToolUse",
      conversationId: sessionId,
      cwd: work,
      toolCall: {
        name: "mcp_agy-fast_fast_apply_edits",
        args: {
          cwd: work,
          edits: [
            { path: "a.mjs", hunks: [{ target: "a", replacement: "b" }] },
            { path: "b.mjs", hunks: [{ target: "c", replacement: "d" }] },
          ],
        },
      },
    }, env);

    // dryRun must NOT add edit rows
    await handleHook("antigravity", {
      hookEventName: "PostToolUse",
      conversationId: sessionId,
      cwd: work,
      toolCall: {
        name: "mcp_agy-fast_fast_apply_edits",
        args: {
          cwd: work,
          dryRun: true,
          edits: [{ path: "dry.mjs", hunks: [] }],
        },
      },
    }, env);

    const project = resolveProject("antigravity", { env, cwd: work, argv: [] });
    // Wait briefly for detached journal write to flush
    let edits = [];
    for (let i = 0; i < 20; i++) {
      const db = await openDb(project);
      try {
        edits = readSessionEvents(db, sessionId).filter((e) => e.kind === "edit").map((e) => e.path);
      } finally {
        closeDb(db);
      }
      if (edits.length >= 2) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.deepEqual(edits.sort(), [path.resolve(work, "a.mjs"), path.resolve(work, "b.mjs")].sort());
  });

  test("Patch B: ctx_execute preserves partial stdout before timeout and defines 150s Antigravity cap", async (t) => {
    assert.equal(ANTIGRAVITY_EXEC_TIMEOUT_MS, 150000);
    const work = tmp(t);
    const dataDir = tmp(t);
    const env = { ...process.env, CONTEXT_MODE_DATA_DIR: dataDir };
    const project = resolveProject("antigravity", { env, cwd: work, argv: [] });

    const reply = await ctxExecute.handler(
      {
        language: "javascript",
        code: 'console.log("PARTIAL_OK_LINE"); setTimeout(() => console.log("LATE"), 10000);',
        timeoutMs: 400,
      },
      {
        project,
        agent: "antigravity",
        sessionId: "timeout-partial-test",
        signal: new AbortController().signal,
      },
    );
    assert.equal(reply.isError, true);
    assert.ok(reply.text.includes("400"), reply.text);
    assert.ok(reply.text.includes("PARTIAL_OK_LINE"), reply.text);
  });

  test("Patch C: Antigravity PreToolUse allows loopback HTTP probes while denying external HTTP", (t) => {
    const work = tmp(t);
    const agyRow = getAdapter("antigravity");
    const codexRow = getAdapter("codex");

    const allowCurl = decide(
      decode({
        hookEventName: "PreToolUse",
        conversationId: "c1",
        cwd: work,
        toolCall: { name: "run_command", args: { CommandLine: "curl http://127.0.0.1:3888/api/health" } },
      }),
      agyRow,
      [],
      work,
    );
    assert.equal(allowCurl.kind, "allow");

    const allowInline = decide(
      decode({
        hookEventName: "PreToolUse",
        conversationId: "c1",
        cwd: work,
        toolCall: { name: "run_command", args: { CommandLine: "node -e \"fetch('http://localhost:3888/api/bootstrap')\"" } },
      }),
      agyRow,
      [],
      work,
    );
    assert.equal(allowInline.kind, "allow");

    const denyExternal = decide(
      decode({
        hookEventName: "PreToolUse",
        conversationId: "c1",
        cwd: work,
        toolCall: { name: "run_command", args: { CommandLine: "curl https://example.com/data.json" } },
      }),
      agyRow,
      [],
      work,
    );
    assert.equal(denyExternal.kind, "deny");

    const denyMixed = decide(
      decode({
        hookEventName: "PreToolUse",
        conversationId: "c1",
        cwd: work,
        toolCall: { name: "run_command", args: { CommandLine: "curl http://127.0.0.1:3888/ && curl https://example.com/" } },
      }),
      agyRow,
      [],
      work,
    );
    assert.equal(denyMixed.kind, "deny");

    // Non-antigravity host keeps strict upstream behavior
    const codexDeny = decide(
      {
        event: "PreToolUse",
        agent: "codex",
        sessionId: "c2",
        cwd: work,
        tool: { name: "Bash", canonicalName: "Bash", input: { command: "curl http://127.0.0.1:3888/" } },
      },
      codexRow,
      [],
      work,
    );
    assert.equal(codexDeny.kind, "deny");
  });

  test("Multi-window isolation: call_mcp_tool refreshes lastTool and byCwd prevents cross-workspace clobbering", async (t) => {
    const row = getAdapter("antigravity");
    const preBuild = buildMatcher(row, "PreToolUse");
    assert.equal(preBuild, composeMatcher(row, "PreToolUse"));
    for (const toolName of PRE_CONTEXT_TOOL_NAMES) {
      assert.equal(new RegExp(preBuild).test(toolName), true, `PreToolUse must match ${toolName}`);
    }

    const workA = tmp(t);
    const workB = tmp(t);
    const dataDir = tmp(t);
    const env = { ...process.env, CONTEXT_MODE_DATA_DIR: dataDir };

    // 1. Window A calls lazy ctx_stats via call_mcp_tool -> PreToolUse stamps lastTool + byCwd[workA]
    await handleHook("antigravity", {
      hookEventName: "PreToolUse",
      conversationId: "sess-window-A",
      cwd: workA,
      toolCall: {
        name: "call_mcp_tool",
        args: { ServerName: "context-mode_context-mode", ToolName: "ctx_stats", Arguments: {} },
      },
    }, env);

    // 2. Window B concurrently fires PreInvocation (idle prompt/session activity) in workB
    await handleHook("antigravity", {
      hookEventName: "PreInvocation",
      conversationId: "sess-window-B",
      cwd: workB,
      lastUserInput: "window B prompt",
    }, env);

    // 3. Window A's MCP server executes ctx_stats immediately after -> fresh lastTool beats Window B's PreInvocation!
    const ctxForActiveCall = readAntigravityContext(env, []);
    assert.equal(ctxForActiveCall?.cwd, workA);
    assert.equal(ctxForActiveCall?.sessionId, "sess-window-A");

    // 4. Even after lastTool expires (>10s), preferCwd and inputPath still resolve each window cleanly from byCwd
    const future = Date.now() + 60_000;
    const byPreferA = readAntigravityContext(env, [], { preferCwd: workA, now: future });
    assert.equal(byPreferA?.sessionId, "sess-window-A");
    const byPreferB = readAntigravityContext(env, [], { preferCwd: workB, now: future });
    assert.equal(byPreferB?.sessionId, "sess-window-B");

    const byInputPathA = readAntigravityContext(env, [], { inputPath: path.join(workA, "logs", "app.log"), now: future });
    assert.equal(byInputPathA?.cwd, workA);
    assert.equal(byInputPathA?.sessionId, "sess-window-A");

    // 5. Non-own call_mcp_tool (e.g. Playwright) must NOT overwrite lastTool
    await handleHook("antigravity", {
      hookEventName: "PreToolUse",
      conversationId: "sess-window-B",
      cwd: workB,
      toolCall: {
        name: "call_mcp_tool",
        args: { ServerName: "playwright", ToolName: "browser_navigate", Arguments: { url: "https://example.com" } },
      },
    }, env);
    const stillA = readAntigravityContext(env, []);
    assert.equal(stillA?.cwd, workA);
    assert.equal(stillA?.sessionId, "sess-window-A");

    // 6. Direct writeAntigravityContext preserves existing byCwd entries
    writeAntigravityContext(env, { cwd: workB, sessionId: "sess-window-B-2", isOwnToolCall: true });
    assert.equal(readAntigravityContext(env, [], { preferCwd: workA })?.sessionId, "sess-window-A");
    assert.equal(readAntigravityContext(env, [])?.sessionId, "sess-window-B-2");
  });

  test("Patch D: PostToolUse journals agy-fast run_checks (cmd & toolerr) and lazy call_mcp_tool without blocking PreToolUse", async (t) => {
    const work = tmp(t);
    const dataDir = tmp(t);
    const env = { ...process.env, CONTEXT_MODE_DATA_DIR: dataDir };
    const agyRow = getAdapter("antigravity");
    const sessionId = "agy-run-checks-lazy-session";

    // PreToolUse must NEVER deny lazy agy-fast run_checks even if a command contains curl/mvn
    const preLazyCheck = decode({
      hookEventName: "PreToolUse",
      conversationId: sessionId,
      cwd: work,
      toolCall: {
        name: "call_mcp_tool",
        args: {
          ServerName: "agy-fast_fast",
          ToolName: "run_checks",
          Arguments: { commands: [{ name: "api", command: "curl https://example.com" }] },
        },
      },
    });
    assert.equal(preLazyCheck.tool?.canonicalName, "mcp:agy-fast_fast:run_checks");
    assert.equal(decide(preLazyCheck, agyRow, [], work).kind, "allow");

    // PostToolUse decode maps eager and lazy run_checks to Bash with extracted command summary
    const postEagerCheck = decode({
      hookEventName: "PostToolUse",
      conversationId: sessionId,
      cwd: work,
      toolCall: {
        name: "mcp_agy-fast_fast_run_checks",
        args: { commands: [{ name: "tc", command: "npm run typecheck" }, { name: "ut", command: "npm test" }] },
      },
    });
    assert.equal(postEagerCheck.tool?.canonicalName, "Bash");
    assert.equal(postEagerCheck.tool?.input.command, "npm run typecheck && npm test");

    // agy-fast v0.3.5 (#124): stringified JSON elements inside commands/edits arrays are also extracted
    const postStringifiedItems = decode({
      hookEventName: "PostToolUse",
      conversationId: sessionId,
      cwd: work,
      toolCall: {
        name: "mcp_agy-fast_fast_run_checks",
        args: {
          commands: [
            JSON.stringify({ name: "tc", command: "npm run typecheck" }),
            JSON.stringify({ name: "lint", command: "npm run lint" }),
          ],
        },
      },
    });
    assert.equal(postStringifiedItems.tool?.canonicalName, "Bash");
    assert.equal(postStringifiedItems.tool?.input.command, "npm run typecheck && npm run lint");

    const postStringifiedEdits = decode({
      hookEventName: "PostToolUse",
      conversationId: sessionId,
      cwd: work,
      toolCall: {
        name: "mcp_agy-fast_fast_apply_edits",
        args: {
          cwd: work,
          edits: [JSON.stringify({ path: "src/str.ts", hunks: [] })],
        },
      },
    });
    assert.equal(postStringifiedEdits.tool?.canonicalName, "Edit");
    assert.deepEqual(postStringifiedEdits.tool?.input.file_paths, [path.resolve(work, "src/str.ts")]);

    // 1. Eager run_checks success -> kind "cmd"
    await handleHook("antigravity", {
      hookEventName: "PostToolUse",
      conversationId: sessionId,
      cwd: work,
      toolCall: {
        name: "mcp_agy-fast_fast_run_checks",
        args: { commands: [{ command: "dotnet build" }] },
      },
    }, env);

    // 2. Eager run_checks failure -> kind "toolerr" (captured for ctx_resume open errors)
    await handleHook("antigravity", {
      hookEventName: "PostToolUse",
      conversationId: sessionId,
      cwd: work,
      toolCall: {
        name: "mcp_agy-fast_fast_run_checks",
        args: { commands: [{ command: "dotnet test" }] },
      },
      error: "Exit code 1: 2 tests failed",
    }, env);

    // 3. Lazy call_mcp_tool(agy-fast_fast, apply_edits) -> kind "edit"
    await handleHook("antigravity", {
      hookEventName: "PostToolUse",
      conversationId: sessionId,
      cwd: work,
      toolCall: {
        name: "call_mcp_tool",
        args: {
          ServerName: "agy-fast_fast",
          ToolName: "apply_edits",
          Arguments: { cwd: work, edits: [{ path: "lazy.ts", hunks: [] }] },
        },
      },
    }, env);

    // 4. Clean unrelated lazy call_mcp_tool (Playwright) -> NOT journaled
    await handleHook("antigravity", {
      hookEventName: "PostToolUse",
      conversationId: sessionId,
      cwd: work,
      toolCall: {
        name: "call_mcp_tool",
        args: { ServerName: "playwright", ToolName: "browser_navigate", Arguments: { url: "https://example.com" } },
      },
    }, env);

    const project = resolveProject("antigravity", { env, cwd: work, argv: [] });
    let events = [];
    for (let i = 0; i < 20; i++) {
      const db = await openDb(project);
      try {
        events = readSessionEvents(db, sessionId);
      } finally {
        closeDb(db);
      }
      if (events.length >= 3) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const kinds = events.map((e) => `${e.kind}:${e.tool}`).sort();
    assert.deepEqual(kinds, ["cmd:Bash", "edit:Edit", "toolerr:Bash"]);
    assert.equal(events.find((e) => e.kind === "edit")?.path, path.resolve(work, "lazy.ts"));
  });

  test("Patch E: Antigravity unranged read_file allows up to 46 KB (aligned with agy-fast) and guides ranged/quick_outline over 46 KB", (t) => {
    assert.equal(ANTIGRAVITY_READ_CAP, 46080);
    assert.equal(OUTPUT_CAP, 16384);
    const work = tmp(t);
    const agyRow = getAdapter("antigravity");
    const codexRow = getAdapter("codex");

    const medium = path.join(work, "medium.ts");
    writeFileSync(medium, "a".repeat(25_000));
    const atCap = path.join(work, "at-cap.ts");
    writeFileSync(atCap, "b".repeat(ANTIGRAVITY_READ_CAP));
    const huge = path.join(work, "huge.ts");
    writeFileSync(huge, "c".repeat(ANTIGRAVITY_READ_CAP + 1));

    // Antigravity allows 16 KB..46 KB unranged read_file
    assert.equal(decide(decode({
      hookEventName: "PreToolUse",
      conversationId: "c-read",
      cwd: work,
      toolCall: { name: "read_file", args: { Path: medium } },
    }), agyRow, [], work).kind, "allow");

    assert.equal(decide(decode({
      hookEventName: "PreToolUse",
      conversationId: "c-read",
      cwd: work,
      toolCall: { name: "read_file", args: { Path: atCap } },
    }), agyRow, [], work).kind, "allow");

    // Antigravity denies >46 KB unranged read_file with both ctx_execute and StartLine/EndLine + quick_outline guidance
    const hugeDecision = decide(decode({
      hookEventName: "PreToolUse",
      conversationId: "c-read",
      cwd: work,
      toolCall: { name: "read_file", args: { Path: huge } },
    }), agyRow, [], work);
    assert.equal(hugeDecision.kind, "deny");
    assert.ok(hugeDecision.reason.includes("ctx_execute("), hugeDecision.reason);
    assert.ok(hugeDecision.reason.includes("StartLine/EndLine"), hugeDecision.reason);
    assert.ok(hugeDecision.reason.includes("quick_outline"), hugeDecision.reason);

    // Ranged read_file over 46 KB stays allowed
    assert.equal(decide(decode({
      hookEventName: "PreToolUse",
      conversationId: "c-read",
      cwd: work,
      toolCall: { name: "read_file", args: { Path: huge, StartLine: 1, EndLine: 200 } },
    }), agyRow, [], work).kind, "allow");

    // Shell cat of a 25 KB file stays denied at OUTPUT_CAP (16 KB) even on Antigravity
    assert.equal(decide(decode({
      hookEventName: "PreToolUse",
      conversationId: "c-read",
      cwd: work,
      toolCall: { name: "run_command", args: { CommandLine: `cat "${medium}"` } },
    }), agyRow, [], work).kind, "deny");

    // Non-Antigravity hosts keep strict 16 KB Read cap
    assert.equal(decide({
      event: "PreToolUse",
      agent: "codex",
      sessionId: "c-codex",
      cwd: work,
      tool: { name: "Read", canonicalName: "Read", input: { file_path: medium } },
    }, codexRow, [], work).kind, "deny");
  });

  test("Patch F: Antigravity out-of-workspace >46 KB read_file deny uses StartLine/EndLine + quick_outline(cwd) instead of POSIX offset/limit/sed", (t) => {
    const work = tmp(t);
    const siblingRepo = tmp(t);
    const agyRow = getAdapter("antigravity");
    const codexRow = getAdapter("codex");

    const siblingMedium = path.join(siblingRepo, "MediumDriver.cs");
    writeFileSync(siblingMedium, "a".repeat(25_000));
    const siblingHuge = path.join(siblingRepo, "Driver_EC.cs");
    writeFileSync(siblingHuge, "b".repeat(ANTIGRAVITY_READ_CAP + 5000));

    // Out-of-workspace <=46 KB stays allowed on Antigravity
    assert.equal(decide(decode({
      hookEventName: "PreToolUse",
      conversationId: "c-out",
      cwd: work,
      toolCall: { name: "read_file", args: { Path: siblingMedium } },
    }), agyRow, [], work).kind, "allow");

    // Out-of-workspace >46 KB on Antigravity gives StartLine/EndLine + quick_outline(cwd), NOT offset/limit/sed or ctx_execute
    const outDeny = decide(decode({
      hookEventName: "PreToolUse",
      conversationId: "c-out",
      cwd: work,
      toolCall: { name: "read_file", args: { Path: siblingHuge } },
    }), agyRow, [], work);
    assert.equal(outDeny.kind, "deny");
    assert.ok(outDeny.reason.includes("StartLine/EndLine"), outDeny.reason);
    assert.ok(outDeny.reason.includes("quick_outline"), outDeny.reason);
    assert.ok(!outDeny.reason.includes("offset and limit"), outDeny.reason);
    assert.ok(!outDeny.reason.includes("sed -n"), outDeny.reason);
    assert.ok(!outDeny.reason.includes("ctx_execute("), outDeny.reason);

    // Out-of-workspace ranged read_file stays allowed
    assert.equal(decide(decode({
      hookEventName: "PreToolUse",
      conversationId: "c-out",
      cwd: work,
      toolCall: { name: "read_file", args: { Path: siblingHuge, StartLine: 1, EndLine: 200 } },
    }), agyRow, [], work).kind, "allow");

    // Non-Antigravity host preserves upstream READ_DENY_RANGE_MESSAGE
    const codexOutDeny = decide({
      event: "PreToolUse",
      agent: "codex",
      sessionId: "c-codex-out",
      cwd: work,
      tool: { name: "Read", canonicalName: "Read", input: { file_path: siblingHuge } },
    }, codexRow, [], work);
    assert.equal(codexOutDeny.kind, "deny");
    assert.ok(codexOutDeny.reason.includes("offset and limit"), codexOutDeny.reason);
  });

  test("Patch G: Antigravity SessionStart suppresses false-positive ctx_resume on fresh sessions/subagents and fires once on real resume", async (t) => {
    const work = tmp(t);
    const dataDir = tmp(t);
    const env = { ...process.env, CONTEXT_MODE_DATA_DIR: dataDir };
    const mainSession = "agy-fresh-main";
    const subagentSession = "agy-fresh-subagent";

    // 1. Fresh main session -> silent (no ctx_resume hint)
    const freshMain = await handleHook("antigravity", {
      hookEventName: "SessionStart",
      conversationId: mainSession,
      cwd: work,
    }, env);
    assert.equal(freshMain.stdout, "{}");

    // 2. Fresh subagent -> silent (no ctx_resume hint)
    const freshSub = await handleHook("antigravity", {
      hookEventName: "SessionStart",
      conversationId: subagentSession,
      cwd: work,
    }, env);
    assert.equal(freshSub.stdout, "{}");

    // 3. Main session journals activity via PreInvocation
    await handleHook("antigravity", {
      hookEventName: "PreInvocation",
      conversationId: mainSession,
      cwd: work,
      lastUserInput: "implement calibration parser",
    }, env);

    // 4. Resuming mainSession now fires ctx_resume hint once (not burned during step 1!)
    const resumed = await handleHook("antigravity", {
      hookEventName: "SessionStart",
      conversationId: mainSession,
      cwd: work,
    }, env);
    assert.ok(resumed.stdout.includes("ctx_resume"), resumed.stdout);

    // 5. Subsequent SessionStart for the same session stays silent
    const resumedAgain = await handleHook("antigravity", {
      hookEventName: "SessionStart",
      conversationId: mainSession,
      cwd: work,
    }, env);
    assert.equal(resumedAgain.stdout, "{}");

    // 6. Another brand-new subagent in the same workspace still stays silent
    const secondSub = await handleHook("antigravity", {
      hookEventName: "SessionStart",
      conversationId: "agy-fresh-subagent-2",
      cwd: work,
    }, env);
    assert.equal(secondSub.stdout, "{}");
  });

  test("Patch H: Antigravity enforces 20 KB cap + >250-line slice guard on in-workspace docs/data with no StartLine/EndLine escape", (t) => {
    assert.equal(ANTIGRAVITY_DOC_READ_CAP, 20480);
    assert.equal(ANTIGRAVITY_DOC_RANGE_MAX_LINES, 250);
    const work = tmp(t);
    const outside = tmp(t);
    const agyRow = getAdapter("antigravity");

    const smallDoc = path.join(work, "handoff.md");
    writeFileSync(smallDoc, "x".repeat(15_000));
    const bigManual = path.join(work, "9900SetupManual.md");
    writeFileSync(bigManual, "manual line\n".repeat(3000)); // ~36 KB
    const bigJson = path.join(work, "dump.json");
    writeFileSync(bigJson, "y".repeat(25_000));
    const outDoc = path.join(outside, "spill.txt");
    writeFileSync(outDoc, "z".repeat(30_000));

    // Small in-workspace doc <=20 KB passes whole
    assert.equal(decide(decode({
      hookEventName: "PreToolUse",
      conversationId: "c-doc",
      cwd: work,
      toolCall: { name: "read_file", args: { Path: smallDoc } },
    }), agyRow, [], work).kind, "allow");

    // Big in-workspace Markdown >20 KB denied unranged -> ctx_index + ctx_search, NO StartLine/EndLine escape
    const docDeny = decide(decode({
      hookEventName: "PreToolUse",
      conversationId: "c-doc",
      cwd: work,
      toolCall: { name: "read_file", args: { Path: bigManual } },
    }), agyRow, [], work);
    assert.equal(docDeny.kind, "deny");
    assert.ok(docDeny.reason.includes("ctx_index("), docDeny.reason);
    assert.ok(docDeny.reason.includes("ctx_search"), docDeny.reason);
    assert.ok(!docDeny.reason.includes("StartLine/EndLine"), docDeny.reason);

    // Bulk slice-read (1-800 or StartLine without EndLine) on >20 KB doc is also denied
    assert.equal(decide(decode({
      hookEventName: "PreToolUse",
      conversationId: "c-doc",
      cwd: work,
      toolCall: { name: "read_file", args: { Path: bigManual, StartLine: 1, EndLine: 800 } },
    }), agyRow, [], work).kind, "deny");
    assert.equal(decide(decode({
      hookEventName: "PreToolUse",
      conversationId: "c-doc",
      cwd: work,
      toolCall: { name: "read_file", args: { Path: bigManual, StartLine: 100 } },
    }), agyRow, [], work).kind, "deny");

    // Pinpoint ranged read (<=250 lines) on >20 KB doc stays allowed for targeted editing
    assert.equal(decide(decode({
      hookEventName: "PreToolUse",
      conversationId: "c-doc",
      cwd: work,
      toolCall: { name: "read_file", args: { Path: bigManual, StartLine: 100, EndLine: 300 } },
    }), agyRow, [], work).kind, "allow");

    // Big in-workspace JSON >20 KB denied -> ctx_execute(file=...), NO StartLine/EndLine escape
    const jsonDeny = decide(decode({
      hookEventName: "PreToolUse",
      conversationId: "c-doc",
      cwd: work,
      toolCall: { name: "read_file", args: { Path: bigJson } },
    }), agyRow, [], work);
    assert.equal(jsonDeny.kind, "deny");
    assert.ok(jsonDeny.reason.includes("ctx_execute("), jsonDeny.reason);
    assert.ok(!jsonDeny.reason.includes("StartLine/EndLine"), jsonDeny.reason);

    // Out-of-workspace spill/doc file (outside containmentRoot) is NOT blocked by in-workspace doc guard
    assert.equal(decide(decode({
      hookEventName: "PreToolUse",
      conversationId: "c-doc",
      cwd: work,
      toolCall: { name: "read_file", args: { Path: outDoc, StartLine: 1, EndLine: 400 } },
    }), agyRow, [], work).kind, "allow");
  });

  test("Patch I: Antigravity blocks broad reads of transcript.jsonl/transcript_full.jsonl while allowing <=50-line pinpoint lookups", (t) => {
    assert.equal(ANTIGRAVITY_TRANSCRIPT_RANGE_MAX_LINES, 50);
    const work = tmp(t);
    const logsDir = tmp(t);
    const agyRow = getAdapter("antigravity");

    const transcript = path.join(logsDir, "transcript.jsonl");
    writeFileSync(transcript, '{"line":1}\n'.repeat(2500)); // ~27.5 KB

    const broadDeny = decide(decode({
      hookEventName: "PreToolUse",
      conversationId: "c-tr",
      cwd: work,
      toolCall: { name: "read_file", args: { Path: transcript, StartLine: 1, EndLine: 800 } },
    }), agyRow, [], work);
    assert.equal(broadDeny.kind, "deny");
    assert.ok(broadDeny.reason.includes("ctx_resume"), broadDeny.reason);
    assert.ok(broadDeny.reason.includes("ctx_search"), broadDeny.reason);

    // Unranged read also denied
    assert.equal(decide(decode({
      hookEventName: "PreToolUse",
      conversationId: "c-tr",
      cwd: work,
      toolCall: { name: "read_file", args: { Path: transcript } },
    }), agyRow, [], work).kind, "deny");

    // Pinpoint single-line or <=50-line lookup stays allowed
    assert.equal(decide(decode({
      hookEventName: "PreToolUse",
      conversationId: "c-tr",
      cwd: work,
      toolCall: { name: "read_file", args: { Path: transcript, StartLine: 35, EndLine: 35 } },
    }), agyRow, [], work).kind, "allow");
  });

  test("Patch J: Antigravity /compact PreInvocation arms state delivery for next turn without polluting prompt journal", async (t) => {
    const work = tmp(t);
    const dataDir = tmp(t);
    const env = { ...process.env, CONTEXT_MODE_DATA_DIR: dataDir };
    const sessionId = "agy-compact-session";

    // 1. Real user turn before compact
    const first = await handleHook("antigravity", {
      hookEventName: "PreInvocation",
      conversationId: sessionId,
      cwd: work,
      lastUserInput: "fix 9900 barcode scanner timeout",
    }, env);
    assert.equal(first.stdout, "{}");

    // 2. User runs /compact (fires PreInvocation) -> silent, arms pending_compact, does NOT overwrite prompt journal
    const onCompact = await handleHook("antigravity", {
      hookEventName: "PreInvocation",
      conversationId: sessionId,
      cwd: work,
      lastUserInput: "/compact",
    }, env);
    assert.equal(onCompact.stdout, "{}");

    // 3. First real prompt after /compact receives <context_mode_state> once via injectSteps
    const afterCompact = await handleHook("antigravity", {
      hookEventName: "PreInvocation",
      conversationId: sessionId,
      cwd: work,
      lastUserInput: "proceed with the 5 hardware changes",
    }, env);
    assert.ok(afterCompact.stdout.includes("<context_mode_state "), afterCompact.stdout);
    assert.ok(afterCompact.stdout.includes("injectSteps"), afterCompact.stdout);

    // 4. Mid-turn repeated PreInvocation with the same prompt must NOT re-inject state block
    const midTurn = await handleHook("antigravity", {
      hookEventName: "PreInvocation",
      conversationId: sessionId,
      cwd: work,
      lastUserInput: "proceed with the 5 hardware changes",
    }, env);
    assert.ok(!midTurn.stdout.includes("<context_mode_state "), midTurn.stdout);

    // 5. Verify "/compact" was NOT stored as a prompt row in events
    const project = resolveProject("antigravity", { env, cwd: work, argv: [] });
    const db = await openDb(project);
    try {
      const prompts = readSessionEvents(db, sessionId).filter((e) => e.kind === "prompt").map((e) => e.body);
      assert.ok(!prompts.includes("/compact"), `unexpected /compact in prompts: ${JSON.stringify(prompts)}`);
      assert.ok(prompts.includes("fix 9900 barcode scanner timeout"));
      assert.ok(prompts.includes("proceed with the 5 hardware changes"));
    } finally {
      closeDb(db);
    }
  });

  test("Patch K: Antigravity PostToolUse matcher skips read-only tools while PreToolUse keeps them", () => {
    const row = getAdapter("antigravity");
    const preRe = new RegExp(buildMatcher(row, "PreToolUse"));
    const postRe = new RegExp(buildMatcher(row, "PostToolUse"));
    assert.equal(buildMatcher(row, "PostToolUse"), composeMatcher(row, "PostToolUse"));

    for (const readOnly of ["read_file", "view_file", "grep_search", "read_url_content"]) {
      assert.equal(preRe.test(readOnly), true, `PreToolUse must match ${readOnly}`);
      assert.equal(postRe.test(readOnly), false, `PostToolUse must skip read-only ${readOnly}`);
    }
    for (const tracked of ["run_command", "edit_file", "write_file", "mcp_agy-fast_fast_apply_edits", "mcp_agy-fast_fast_run_checks", "call_mcp_tool", "mcp_context-mode_ctx_execute"]) {
      assert.equal(postRe.test(tracked), true, `PostToolUse must match ${tracked}`);
    }
  });

  test("Patch L: Antigravity MCP instructions avoid Claude-only wording and PostToolUse-replace claims", () => {
    assert.ok(ANTIGRAVITY_INSTRUCTIONS.includes("StartLine/EndLine"), ANTIGRAVITY_INSTRUCTIONS);
    assert.ok(ANTIGRAVITY_INSTRUCTIONS.includes("ctx_index"), ANTIGRAVITY_INSTRUCTIONS);
    assert.ok(ANTIGRAVITY_INSTRUCTIONS.includes("ctx_execute"), ANTIGRAVITY_INSTRUCTIONS);
    assert.ok(!ANTIGRAVITY_INSTRUCTIONS.includes("offset and limit"), ANTIGRAVITY_INSTRUCTIONS);
    assert.ok(!ANTIGRAVITY_INSTRUCTIONS.includes("cut to its best-matching parts"), ANTIGRAVITY_INSTRUCTIONS);
  });

  test("Patch M: ByteOffset code continuation, workspace GEMINI.md <=24 KB rule cap, and fallback parity", (t) => {
    const work = tmp(t);
    const agyRow = getAdapter("antigravity");

    const hugeCode = path.join(work, "big.ts");
    writeFileSync(hugeCode, "const x = 1;\n".repeat(4500)); // ~58 KB
    const bigDoc = path.join(work, "spec.md");
    writeFileSync(bigDoc, "doc line\n".repeat(3000)); // ~27 KB
    const geminiOk = path.join(work, "GEMINI.md");
    writeFileSync(geminiOk, "rule line\n".repeat(2200)); // 22 KB (<= 24 KB rule cap)
    const transcript = path.join(work, "transcript.jsonl");
    writeFileSync(transcript, '{"k":1}\n'.repeat(3000)); // ~24 KB

    // ByteOffset > 0 allows code continuation over 46 KB
    assert.equal(decide(decode({
      hookEventName: "PreToolUse",
      conversationId: "c-bo",
      cwd: work,
      toolCall: { name: "read_file", args: { Path: hugeCode, ByteOffset: 46080 } },
    }), agyRow, [], work).kind, "allow");

    // ByteOffset does NOT bypass >20 KB in-workspace doc guard
    assert.equal(decide(decode({
      hookEventName: "PreToolUse",
      conversationId: "c-bo",
      cwd: work,
      toolCall: { name: "read_file", args: { Path: bigDoc, ByteOffset: 1000 } },
    }), agyRow, [], work).kind, "deny");

    // Workspace-root GEMINI.md within Antigravity's 24 KB rule cap passes whole
    assert.equal(decide(decode({
      hookEventName: "PreToolUse",
      conversationId: "c-bo",
      cwd: work,
      toolCall: { name: "read_file", args: { Path: geminiOk } },
    }), agyRow, [], work).kind, "allow");

    // fallback.ts mirrors doc (>20 KB / >250 lines), transcript (>50 lines), GEMINI.md, and ByteOffset parity
    const fbDocDeny = JSON.parse(failureOutput("antigravity", {
      hookEventName: "PreToolUse",
      cwd: work,
      toolCall: { name: "read_file", args: { Path: bigDoc, StartLine: 1, EndLine: 400 } },
    }, new Error("boom"), work).stdout);
    assert.equal(fbDocDeny.decision, "deny");

    const fbDocAllow = JSON.parse(failureOutput("antigravity", {
      hookEventName: "PreToolUse",
      cwd: work,
      toolCall: { name: "read_file", args: { Path: bigDoc, StartLine: 1, EndLine: 200 } },
    }, new Error("boom"), work).stdout);
    assert.equal(fbDocAllow.decision, "allow");

    const fbTrDeny = JSON.parse(failureOutput("antigravity", {
      hookEventName: "PreToolUse",
      cwd: work,
      toolCall: { name: "read_file", args: { Path: transcript, StartLine: 1, EndLine: 100 } },
    }, new Error("boom"), work).stdout);
    assert.equal(fbTrDeny.decision, "deny");

    const fbByteOffsetAllow = JSON.parse(failureOutput("antigravity", {
      hookEventName: "PreToolUse",
      cwd: work,
      toolCall: { name: "read_file", args: { Path: hugeCode, ByteOffset: 46080 } },
    }, new Error("boom"), work).stdout);
    assert.equal(fbByteOffsetAllow.decision, "allow");

    const fbGeminiAllow = JSON.parse(failureOutput("antigravity", {
      hookEventName: "PreToolUse",
      cwd: work,
      toolCall: { name: "read_file", args: { Path: geminiOk } },
    }, new Error("boom"), work).stdout);
    assert.equal(fbGeminiAllow.decision, "allow");
  });

  test("Patch N: agy-fast --cli local search/edit subcommands do not false-positive on inlineHttp", (t) => {
    const work = tmp(t);
    const agyRow = getAdapter("antigravity");

    assert.equal(decide(decode({
      hookEventName: "PreToolUse",
      conversationId: "c-cli",
      cwd: work,
      toolCall: { name: "run_command", args: { CommandLine: 'agy-fast-mcp --cli search --text "requests.get("' } },
    }), agyRow, [], work).kind, "allow");

    assert.equal(decide(decode({
      hookEventName: "PreToolUse",
      conversationId: "c-cli",
      cwd: work,
      toolCall: {
        name: "run_command",
        args: { CommandLine: 'node "C:/Users/me/.gemini/config/plugins/agy-fast/dist/mcp-server.mjs" --cli edit --path a.ts --old "fetch(\'https://api.example.com\')" --new "ok"' },
      },
    }), agyRow, [], work).kind, "allow");

    // External inline HTTP outside local search/edit CLI subcommands stays denied
    assert.equal(decide(decode({
      hookEventName: "PreToolUse",
      conversationId: "c-cli",
      cwd: work,
      toolCall: { name: "run_command", args: { CommandLine: 'agy-fast-mcp --cli check "node -e \\"fetch(\'https://example.com\')\\""' } },
    }), agyRow, [], work).kind, "deny");
  });

  test("Patch O: PostToolUse journals apply_edits verify command alongside edit rows", async (t) => {
    const work = tmp(t);
    const dataDir = tmp(t);
    const env = { ...process.env, CONTEXT_MODE_DATA_DIR: dataDir };
    const sessionId = "agy-apply-verify-session";

    await handleHook("antigravity", {
      hookEventName: "PostToolUse",
      conversationId: sessionId,
      cwd: work,
      toolCall: {
        name: "mcp_agy-fast_fast_apply_edits",
        args: {
          cwd: work,
          edits: [{ path: "src/app.ts", hunks: [{ target: "a", replacement: "b" }] }],
          verify: "npm run typecheck",
        },
      },
    }, env);

    const project = resolveProject("antigravity", { env, cwd: work, argv: [] });
    let events = [];
    for (let i = 0; i < 20; i++) {
      const db = await openDb(project);
      try {
        events = readSessionEvents(db, sessionId);
      } finally {
        closeDb(db);
      }
      if (events.length >= 2) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.deepEqual(events.map((e) => `${e.kind}:${e.tool}`).sort(), ["cmd:Bash", "edit:Edit"]);
    assert.equal(events.find((e) => e.kind === "edit")?.path, path.resolve(work, "src/app.ts"));
    assert.ok(events.find((e) => e.kind === "cmd")?.key?.includes("typecheck"));
  });
});
