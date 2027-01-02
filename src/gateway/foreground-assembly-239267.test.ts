import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { expect, it, vi } from "vitest";
import * as runner from "../agents/embedded-agent-runner/run/attempt.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import {
  appendTranscriptMessage,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { SESSION_TOTAL_TOKENS_VERSION } from "../config/sessions/types.js";
import { createPassthroughEngineMethods } from "../context-engine/context-engine.test-support.js";
import { registerContextEngineForOwner } from "../context-engine/registry.js";
import { createTestPluginApi } from "../plugin-sdk/plugin-test-api.js";
import { getSessionControllerOperation } from "../sessions/session-controller.state.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { createChatFixture } from "./gateway-chat-fixture.test-support.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";

const sessionKey = "agent:main:main";
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const real = true;
const cases = ["stop", "outer", "tool", "reply"];

for (const mode of cases)
  it("foreground summary " + mode, { timeout: 600000 }, async () => {
    const usePlugin = real && mode !== "tool";
    const id = usePlugin ? "lossless-claw" : "summary-probe";
    const trace = (stage, meta = {}) =>
      process.stdout.write("TRACE239267 " + JSON.stringify({ mode, stage, ...meta }) + "\n");
    let config,
      owner,
      deadline,
      started,
      attemptSignal,
      signalAtClose,
      modelCalls = 0,
      summaries = 0,
      active = 0,
      tools = 0,
      postTool = false,
      returned = false;
    let pendingResponse;
    const userMarker = "synthetic-continuation-for-proof";
    let settled = false,
      background = 0;
    const phases = new Set<string>();
    const opened = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const outer = new AsyncWorkScope();
    const runAttempt = runner.runEmbeddedAttempt;
    if (mode === "outer")
      vi.spyOn(runner, "runEmbeddedAttempt").mockImplementation((params) => {
        attemptSignal = params.abortSignal;
        return outer.run(() => runAttempt(params));
      });
    const abortCase = mode === "outer" || mode === "stop";
    const fixture = createChatFixture(id, {
      configure: (cfg) => {
        config = {
          ...cfg,
          agents: {
            defaults: {
              ...cfg.agents.defaults,
              timeoutSeconds: 600,
              utilityModel: "",
              compaction: { memoryFlush: { enabled: false } },
            },
          },
          tools: { profile: "minimal" },
          plugins: { slots: { contextEngine: id, memory: "none" } },
          cron: { enabled: false },
        };
        return config;
      },
      respond: async (body, _, response) => {
        if (active) {
          summaries++;
          trace("summary-request", { n: summaries, afterTool: postTool });
          if (abortCase) {
            pendingResponse = response;
            response.once("close", () => closed.resolve());
            opened.resolve();
            return;
          }

          if (mode === "reply" && summaries <= 3) await delay(126000);
          return (
            "Context summary " +
            summaries +
            ". The earlier steps finished successfully and the next step is ready. The preserved constraints and planned work remain current."
          );
        }
        if (mode === "tool" && tools === 0) {
          tools++;
          writeToolCall(response, "session_status", {});
          return;
        }
        const current = body.includes(userMarker);
        const hasTools = (JSON.parse(body).tools?.length ?? 0) > 0;
        const extra = {
          current,
          hasTools,
          settled,
          maintenance: phases.has("maintain"),
          afterTurn: phases.has("afterTurn"),
          commit: phases.has("commitTurn"),
        };
        if (!current || settled) {
          background++;
          trace("other-request", extra);
          return "Synthetic post-turn summary.";
        }
        modelCalls++;
        trace("answer-request", { n: modelCalls, ...extra });
        return "The continuation completed.";
      },
    });
    let timer;
    const failure = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("proof deadline")), abortCase ? 120000 : 555000);
    });
    const bound = (p) => Promise.race([p, failure]);
    try {
      await fixture.start();
      let engine;
      if (usePlugin) {
        const { default: plugin } = await import("../../.assembly-proof/lossless/dist/index.js");
        let factory;
        const report = (message) => {
          const text = String(message);
          for (const tag of [
            "bootstrap",
            "transcript delta",
            "assembly pressure",
            "foreground compaction",
            "missing",
            "timeout",
            "failed",
            "disabled",
            "error",
            "denied",
            "unavailable",
            "skipped",
            "lock",
            "backoff",
            "no candidate",
            "not found",
            "no canonical reduction",
          ]) {
            if (text.toLowerCase().includes(tag)) {
              trace("plugin-event", { tag });
              break;
            }
          }
        };
        const path = join(config.agents.defaults.workspace, "history-" + mode + ".sqlite");
        plugin.register(
          createTestPluginApi({
            id,
            config,
            logger: { warn: report, error: report, info: report, debug: report },
            pluginConfig: {
              enabled: true,
              databasePath: path,
              independentLogFile: false,
              freshTailCount: 2,
              leafChunkTokens: 4200,
              leafTargetTokens: 320,
              condensedTargetTokens: 400,
              maxAssemblyTokenBudget: 14000,
              bootstrapMaxTokens: 100000,
              contextThreshold: 0.7,
              largeFileThresholdTokens: 50000,
              summaryTimeoutMs: 200000,
              maxSweepIterations: 20,
              sweepDeadlineMs: 520000,
              compactUntilUnderDeadlineMs: 520000,
              summaryMaxCallsPerWindow: 50,
              enableSummaryThinking: false,
            },
            registerContextEngine: (name, f) => {
              if (name === id) factory = f;
            },
          }),
        );
        engine = await factory();
        trace("release", {
          correctVersion: engine.info.version === "1.4.0",
          compaction: engine.info.ownsCompaction,
        });
        expect(engine.info.version).toBe("1.4.0");
        expect(engine.info.ownsCompaction).toBe(true);
      } else {
        engine = {
          ...createPassthroughEngineMethods(),
          info: {
            id,
            name: "Summary probe",
            ownsCompaction: true,
            activeTurnProjection: "tool-results",
            transcriptSemantics: {
              currentTurnFence: "before-current-turn-entry-v1",
              turnAdvancementIdempotency: "atomic-idempotent-v1",
            },
            acceptedHostParams: [
              "runtimeContext",
              "sessionKey",
              "runtimeSettings",
              "prompt",
              "budget",
            ],
          },
          async commitTurn() {
            return { status: "committed" };
          },
          async assemble(input) {
            if (mode === "tool" && !postTool)
              return { messages: input.messages, estimatedTokens: 10 };
            for (let i = 0; i < (mode === "reply" ? 3 : 1); i++)
              await input.runtimeContext.llm.complete({
                messages: [{ role: "user", content: "Summarize." }],
              });
            return { messages: input.messages, estimatedTokens: 1000 };
          },
        };
      }
      if (usePlugin)
        for (const name of ["maintain", "afterTurn", "commitTurn"]) {
          const run = engine[name]?.bind(engine);
          if (!run) continue;
          vi.spyOn(engine, name).mockImplementation(async (...args) => {
            phases.add(name);
            try {
              return await run(...args);
            } finally {
              phases.delete(name);
            }
          });
        }
      const original = engine.assemble.bind(engine);
      vi.spyOn(engine, "assemble").mockImplementation(async (input) => {
        owner = getSessionControllerOperation(sessionKey);
        const snap = owner.watchdog.snapshot();
        if (!started) {
          started = Date.now();
          deadline = snap.executionDeadlineAtMs;
        }
        postTool = input.messages.some((m) => m.role === "toolResult" && !m.isError);
        trace("assemble", {
          host: input.runtimeSettings?.executionHost?.id,
          rows: input.messages.length,
          postTool,
          hasHost: !!input.runtimeContext?.llm,
          deadlineSec: Math.round((deadline - started) / 1000),
        });
        const llm = input.runtimeContext?.llm;
        if (llm) {
          const orig = llm.complete.bind(llm);
          vi.spyOn(llm, "complete").mockImplementation(async (request) => {
            const before = owner.watchdog.snapshot().executionDeadlineAtMs;
            active++;
            try {
              const answer = await orig(request);
              const state = owner.watchdog.snapshot();
              trace("summary-finished", {
                elapsedMs: Date.now() - started,
                nonempty: !!answer.text.trim(),
                normal: !answer.stopReason || answer.stopReason === "stop",
                progress: state.lastProgressReason === "context_engine:assembly_completion",
                active: !owner.abortSignal.aborted,
                deadlineFixed: state.executionDeadlineAtMs === before,
                atDeadline: state.executionDeadlineAtMs
                  ? owner.watchdog.decide(state.executionDeadlineAtMs).reason
                  : "none",
              });
              expect(state.lastProgressReason).toBe("context_engine:assembly_completion");
              expect(state.executionDeadlineAtMs).toBe(before);
              return answer;
            } catch (e) {
              trace("summary-rejected", {
                cancelled: owner.abortSignal.aborted || outer.isClosing,
              });
              throw e;
            } finally {
              active--;
            }
          });
        }
        try {
          const result = await original(input);
          returned = true;
          trace("assembled", {
            elapsedMs: Date.now() - started,
            rows: result.messages.length,
            progress:
              owner.watchdog.snapshot().lastProgressReason === "context_engine:assembly_completion",
          });
          return result;
        } finally {
          if (llm) llm.complete.mockRestore();
        }
      });
      const registration = await registerContextEngineForOwner(
        id,
        () => engine,
        "test:foreground-proof",
      );
      expect(registration.ok).toBe(true);
      await seedHistory(id, usePlugin ? 18 : 2);
      const { runId } = await fixture.client.request("chat.send", {
        sessionKey,
        message: userMarker,
        idempotencyKey: randomUUID(),
      });
      if (abortCase) {
        await bound(
          Promise.race([
            opened.promise,
            fixture.client
              .request("agent.wait", { runId, timeoutMs: 105000 }, { timeoutMs: 110000 })
              .then(() => {
                throw new Error("no pending summary");
              }),
          ]),
        );
        const before = performance.now();
        if (mode === "stop") {
          const stopped = await fixture.client.request("chat.abort", { sessionKey, runId });
          expect(stopped.aborted).toBe(true);
        } else {
          expect(attemptSignal?.aborted).toBe(false);
          outer.beginClose(new Error("outer scope cancelled"));
          signalAtClose = attemptSignal.aborted;
        }
        await bound(closed.promise);
        trace("summary-connection-closed", {
          latencyMs: Math.round(performance.now() - before),
          ...(mode === "outer" ? { callerStillLive: !signalAtClose } : {}),
        });
        if (mode === "outer") expect(signalAtClose).toBe(false);
      }
      const result = await bound(
        fixture.client.request("agent.wait", { runId, timeoutMs: 540000 }, { timeoutMs: 550000 }),
      );
      settled = true;
      trace("settled", { summaries, answers: modelCalls, tools, returned, status: result.status });
      expect(modelCalls).toBe(abortCase ? 0 : 1);
      if (mode === "tool") expect(postTool).toBe(true);
      if (!abortCase) expect(result.status).toBe("ok");
      expect(summaries).toBeGreaterThanOrEqual(mode === "reply" ? 3 : 1);
      if (mode === "reply") {
        expect(Date.now() - started).toBeGreaterThan(360000);
        await delay(2000);
      }
      trace("pass");
    } finally {
      clearTimeout(timer);
      pendingResponse?.destroy();
      await fixture.close();
      vi.restoreAllMocks();
      trace("closed", { summaries, answers: modelCalls, background });
      if (abortCase) expect(background).toBe(0);
    }
  });

async function seedHistory(id, turns) {
  const now = Date.now();
  const scope = {
    agentId: "main",
    sessionId: randomUUID(),
    sessionKey,
    storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
  };
  await upsertSessionEntryCore(scope, {
    sessionId: scope.sessionId,
    updatedAt: now,
    totalTokens: 32000,
    totalTokensFresh: true,
    totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
  });
  for (let n = 0; n < turns; n++) {
    await appendTranscriptMessage(scope, {
      message: { role: "user", content: "Historical question " + n, timestamp: now + n * 2 },
    });
    await appendTranscriptMessage(scope, {
      message: {
        role: "assistant",
        content: [
          {
            type: "text",
            text: Array.from(
              { length: 320 },
              (_, i) => "Recorded step " + n + " item " + i + " done",
            ).join(". "),
          },
        ],
        api: "openai-responses",
        provider: "mock-openai",
        model: id + "-fixture",
        usage: {
          input: 32000,
          output: 10,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 32010,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: now + n * 2 + 1,
      },
    });
  }
}
