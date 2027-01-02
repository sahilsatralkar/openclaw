import { createServer } from "node:http";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { openFileBackedSessionManagerForTest } from "openclaw/plugin-sdk/agent-runtime-test-contracts";
import { setRuntimeConfigSnapshot } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { expect, it } from "vitest";
import { setupRunAttemptTestHooks, tempDir, userMessage } from "./run-attempt-test-harness.js";
import {
  createContextEngine,
  createParams,
  createStartedThreadHarness,
  runCodexAppServerAttempt,
} from "./run-attempt.context-engine.test-support.js";

setupRunAttemptTestHooks();
it("closes pre-turn history completion on Stop", { timeout: 120000 }, async () => {
  const opened = Promise.withResolvers<void>(),
    closed = Promise.withResolvers<void>();
  let calls = 0,
    pending,
    timer;
  const provider = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      calls++;
      pending = response;
      response.once("close", () => closed.resolve());
      opened.resolve();
    });
  });
  const trace = (stage, extra = {}) =>
    process.stdout.write(
      "TRACE239267 " + JSON.stringify({ mode: "codex", stage, ...extra }) + "\n",
    );
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  const file = join(tempDir, "session.jsonl");
  const manager = openFileBackedSessionManagerForTest(file, { sessionId: "session-1" });
  await manager.appendMessageAsync(userMessage("Earlier question", 1));
  const controller = new AbortController();
  const harness = createStartedThreadHarness();
  const starts = () => harness.requests.filter((r) => r.method === "turn/start").length;
  const params = createParams(file, join(tempDir, "workspace"));
  const key = "mock-openai/summary-fixture";
  const cfg = {
    ...params.config,
    agents: {
      defaults: {
        ...params.config?.agents?.defaults,
        model: { primary: key },
        models: { [key]: { params: { transport: "sse", openaiWsWarmup: false } } },
      },
    },
    models: {
      providers: {
        "mock-openai": {
          baseUrl: "http://127.0.0.1:" + provider.address().port + "/v1",
          apiKey: "test",
          api: "openai-responses",
          models: [
            {
              id: "summary-fixture",
              name: "summary-fixture",
              api: "openai-responses",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128000,
              maxTokens: 4096,
            },
          ],
        },
      },
    },
  };
  params.config = cfg;
  setRuntimeConfigSnapshot(cfg);
  params.abortSignal = controller.signal;
  params.contextEngine = createContextEngine({
    async assemble({ messages, runtimeContext }) {
      trace("assembling", { hasHost: !!runtimeContext?.llm, starts: starts() });
      try {
        await runtimeContext.llm.complete({ messages: [{ role: "user", content: "Summarize" }] });
      } catch (e) {
        trace("summary-rejected", { stopped: controller.signal.aborted, code: e?.code || e?.name });
        if (!controller.signal.aborted) throw e;
      }
      return { messages, estimatedTokens: 10 };
    },
  });
  try {
    const run = runCodexAppServerAttempt(params);
    const settled = Promise.resolve(run).then(
      (result) => (result?.aborted ? "aborted" : "resolved"),
      (e) => e?.name,
    );
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("proof deadline")), 65000);
    });
    await Promise.race([
      opened.promise,
      settled.then(() => {
        throw new Error("attempt settled before summary");
      }),
      timeout,
    ]);
    trace("summary-request", { calls, starts: starts() });
    const start = performance.now();
    controller.abort(new Error("user stop"));
    await Promise.race([closed.promise, timeout]);
    const latencyMs = Math.round(performance.now() - start);
    const status = await Promise.race([settled, timeout]);
    trace("summary-connection-closed", { latencyMs, calls, starts: starts(), status });
    expect(calls).toBe(1);
    expect(starts()).toBe(0);
    trace("pass");
  } finally {
    clearTimeout(timer);
    pending?.destroy();
    provider.closeAllConnections();
    provider.close();
  }
});
