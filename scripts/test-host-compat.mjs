// Exercise the installed Pi loader, its actual CacheWarmer, and real provider adapters.
// All provider calls are in-memory; no credentials or network are used.
import assert from "node:assert/strict";
import { existsSync, readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import { fileURLToPath } from "node:url";
import * as ai from "@earendil-works/pi-ai";
import piWarmCache from "../src/index.ts";
import { applyWarmProbePayload, resolveStrategy } from "../src/provider.ts";
import { AdvisorWarmer, currentInstructions, isAdvisorRequest, ADVISOR_PROMPT_SHA256 } from "../src/advisor.ts";
import { SessionWarmer } from "../src/warmer.ts";
import { DEFAULT_CONFIG } from "../src/types.ts";
import { createHash } from "node:crypto";

const root = new URL("../node_modules/@earendil-works/pi-coding-agent/", import.meta.url);
const { version } = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
for (const name of ["pi-ai", "pi-tui"]) {
  const installed = JSON.parse(readFileSync(new URL(`../${name}/package.json`, root), "utf8"));
  assert.equal(installed.version, version, "compatibility tests require matching Pi package versions");
}
const [major, minor] = version.split(".").map(Number);
assert(major > 1 || (major === 1 && minor >= 8), `Pi ${version}: pi-warm-cache requires Pi 1.8.0 or newer`);
const nativeModule = new URL("dist/core/cache-warmer.js", root);
assert(existsSync(nativeModule), `Pi ${version}: native CacheWarmer is missing; update the host test`);
const { createExtensionRuntime, loadExtensionFromFactory, loadExtensions } = await import(new URL("dist/core/extensions/loader.js", root));
const { createEventBus } = await import(new URL("dist/core/event-bus.js", root));
const loaded = await loadExtensions([fileURLToPath(new URL("../src/index.ts", import.meta.url))], process.cwd());
assert.deepEqual(loaded.errors, [], "extension file must compile and load through the real host loader");
assert.equal(loaded.extensions.length, 1);
const runtime = createExtensionRuntime();
runtime.getThinkingLevel = () => "off";
const extension = await loadExtensionFromFactory(pi => piWarmCache(pi, () => {}), process.cwd(), createEventBus(), runtime);
const model = {
  id: "compat-test", name: "Compatibility test", provider: "anthropic", api: "anthropic-messages",
  baseUrl: "https://api.anthropic.com", reasoning: false, input: ["text"], contextWindow: 200000, maxTokens: 4096,
  cost: { input: 10, output: 15, cacheRead: 0.3, cacheWrite: 12.5 }, promptCache: { short: 20 },
};
const notices = [];
let probeCalls = 0;
const usage = { input: 0, output: 1, cacheRead: 100000, cacheWrite: 0, totalTokens: 100001,
  cost: { input: 0, output: 0.000015, cacheRead: 0.03, cacheWrite: 0, total: 0.030015 } };
const ctx = {
  model, cwd: process.cwd(), hasUI: false, isIdle: () => true,
  sessionManager: { getSessionId: () => "compat-session" },
  modelRegistry: { complete: async () => { probeCalls++; throw new Error("unexpected extension probe"); } },
  ui: { notify: text => notices.push(text), setStatus() {}, setWidget() {}, theme: { fg: (_, text) => text } },
};
const captureRuntime = { streamSimple: async (_model, _context, options) => options.onPayload(payload, model) };
ctx.modelRegistry.runtime = captureRuntime;
async function emit(type, event = {}) {
  if (type === "before_provider_request") {
    return captureRuntime.streamSimple(ctx.model, {}, { onPayload: async () => (await emitHandlers(type, event)) ?? event.payload });
  }
  return emitHandlers(type, event);
}
async function emitHandlers(type, event = {}) {
  let result;
  for (const handler of extension.handlers.get(type) ?? []) result = await handler({ type, ...event }, ctx);
  return result;
}
const command = extension.commands.get("warm");
assert(command, "real host loader must register /warm");
assert(extension.handlers.has("cache_warming_decision"), "native warming decisions must be handled");
const decision = { action: "warm", warmCost: 0.03, missCost: 0.345, continuationProbability: 1 };
const payload = { model: model.id, system: [{ type: "text", text: "fixture", cache_control: { type: "ephemeral" } }], messages: [{ role: "user", content: "hello" }], max_tokens: 4096 };
async function status() { await command.handler("status", ctx); return notices.at(-1); }

try {
  await emit("session_start", { reason: "startup" });
  await command.handler("on interval=1h", ctx);
  await emit("turn_start");
  await emit("before_provider_request", { payload });
  await emit("message_end", { message: { role: "assistant", usage } });
  const before = await status();
  assert(before.includes("Warming owner: pi-warm-cache"));
  assert.deepEqual(await emit("cache_warming_decision", decision), { action: "stop" });
  await emit("before_provider_request", { payload: { ...payload, model: "native-probe", max_tokens: 1 } });
  assert.equal(await status(), before, "native callback must not mutate anchors, usage, or timers");
  await emit("turn_start");
  await emit("before_provider_request", { payload: { ...payload, messages: [{ role: "user", content: "next real turn" }] } });
  assert.notEqual(await status(), before, "next real turn must be captured");
  await command.handler("mode=tools", ctx);
  await emit("agent_settled");
  assert((await status()).includes("nextDue=none"), "tools-only mode must not schedule while idle");
  await command.handler("off", ctx);
  assert.deepEqual(await emit("cache_warming_decision", decision), { action: "stop" }, "off must veto native warming too");
  await command.handler("mode=native", ctx);
  assert.equal(await emit("cache_warming_decision", decision), undefined);
  assert((await status()).includes("Pi policy"));
  await command.handler("on", ctx);
  ctx.model = { ...model, provider: "custom", baseUrl: "https://unsupported.invalid" };
  assert.deepEqual(await emit("cache_warming_decision", decision), { action: "stop" }, "explicit extension mode prevents a second scheduler even on unsupported routes");
  ctx.model = model;
  await command.handler("on tools=off spend=0.01", ctx);
  assert.deepEqual(await emit("cache_warming_decision", decision), { action: "stop" }, "policy pauses must retain ownership");

  // The actual advisor test fixture is shared, not a second drifting prompt.
  const advisorSource = readFileSync(new URL("../src/advisor.test.ts", import.meta.url), "utf8");
  const prompt = advisorSource.match(/const systemPrompt = `([\s\S]*?)`;/)[1];
  assert.equal(createHash("sha256").update(prompt).digest("hex"), ADVISOR_PROMPT_SHA256);
  const legacy = { systemPrompt: prompt, tools: [], messages: [] };
  assert(isAdvisorRequest(legacy));
  const advisorRuntime = { completeSimple: async (_model, _context, options) => {
    await options?.onPayload?.(payload, model);
    return { role: "assistant", stopReason: "stop", usage };
  } };
  const originalAdvisor = advisorRuntime.completeSimple;
  const advisor = new AdvisorWarmer({ getThinkingLevel: () => "off", getActiveTools: () => ["advisor"] });
  try {
    const advisorCtx = { ...ctx, modelRegistry: { ...ctx.modelRegistry, runtime: advisorRuntime } };
    advisor.configure({ ...DEFAULT_CONFIG, warmAdvisor: true, intervalMs: 3600000 }, advisorCtx);
    const wrapped = advisorRuntime.completeSimple;
    advisor.configure({ ...DEFAULT_CONFIG, warmAdvisor: true, intervalMs: 3600000 }, advisorCtx);
    assert.equal(advisorRuntime.completeSimple, wrapped, "reload/configure must not double-wrap");
    advisor.toolStart("advisor-call", "advisor");
    await advisorRuntime.completeSimple(model, ai.normalizeContext(legacy));
    assert(!advisor.status().includes("nextDue=none") && advisor.status().includes("nextDue="), "host context must produce an independent advisor timer");
    advisor.invalidate("compaction test");
    assert(advisor.status().includes("compaction test"));
  } finally { advisor.dispose(); }
  assert.equal(advisorRuntime.completeSimple, originalAdvisor, "shutdown must restore advisor runtime");
  {
    const normalized = ai.normalizeContext(legacy);
    assert(isAdvisorRequest(normalized), "transcript advisor must be recognized");
    const tool = { name: "test", description: "test", parameters: { type: "object", properties: {} } };
    const withTool = { messages: [...normalized.messages, { role: "system", content: "", toolsAdded: [tool], timestamp: 1 }] };
    assert(!isAdvisorRequest(withTool), "effective tools prohibit advisor capture");
    const removed = { messages: [...withTool.messages, { role: "system", content: "", toolsRemoved: [{ name: "test" }], timestamp: 2 }] };
    assert(isAdvisorRequest(removed), "tool removals must be replayed");
    assert(!isAdvisorRequest({ messages: [...normalized.messages, { role: "system", content: "changed instructions", timestamp: 3 }] }));
    const sectioned = { messages: [...normalized.messages, { role: "system", content: "", sections: { extra: "extra instructions" }, timestamp: 4 }] };
    assert(!isAdvisorRequest(sectioned), "prompt sections must affect recognition");
    assert.equal(currentInstructions(normalized).prompt, prompt);
  }

  {
    const { CacheWarmer } = await import(nativeModule);
    let nativeCalls = 0;
    const native = new CacheWarmer({ streamSimple: (_model, _context, options) => ({ result: async () => {
      nativeCalls++;
      assert.equal(options.maxTokens, 1);
      await emit("before_provider_request", { payload: { ...payload, max_tokens: 1 } });
      return { provider: model.provider, model: model.id, stopReason: "stop", usage };
    } }) }, {
      getBranch: () => [{ type: "message", message: { role: "assistant", usage } }],
      appendUsage: () => ({ type: "usage", usage }),
    }, () => "idle", async event => (await emit("cache_warming_decision", event))?.action ?? event.action);
    mock.timers.enable({ apis: ["setTimeout", "Date"] });
    try {
      for (const phase of ["streaming", "idle"]) {
        native.start({ model, context: legacy, options: {} }, () => true);
        if (phase === "idle") native.onAgentSettled();
        mock.timers.tick(10000);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(nativeCalls, 0, `${phase}: native provider call must be vetoed before dispatch`);
        assert.equal(native.status.reason, "stopped by extension");
      }
      await command.handler("mode=off", ctx);
      native.start({ model, context: legacy, options: {} }, () => true);
      mock.timers.tick(10000);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(nativeCalls, 0, "mode=off must stop the actual native warmer");
      await command.handler("mode=native", ctx);
      const disabledStatus = await status();
      native.start({ model, context: legacy, options: {} }, () => true);
      mock.timers.tick(10000);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(nativeCalls, 1, "native warming must resume under Pi policy when extension is off");
      assert.equal(await status(), disabledStatus, "native request must not reset extension state");
    } finally { native.cancel(); mock.timers.reset(); }
    console.log(`native CacheWarmer: Pi ${version} active/idle veto and delegation passed`);
  }
  {
    // Exercise the real Sol catalog and Responses adapter with an in-memory
    // HTTP response. No auth tokens, provider calls, or paid cache writes.
    const { builtinModels } = await import("@earendil-works/pi-ai/providers/all");
    const sol = builtinModels().getModel("openai", "gpt-6.1-sol");
    assert(sol, `Pi ${version}: GPT-6.1 Sol catalog entry must exist`);
    assert.equal(sol.cost.cacheRead, sol.cost.input * 0.05);
    assert.equal(sol.cost.cacheWrite, sol.cost.input * 1.25);
    assert.equal(resolveStrategy(sol, { ...DEFAULT_CONFIG, intervalMs: null }).intervalMs, 24 * 60_000);
    const { stream } = await import("@earendil-works/pi-ai/api/openai-responses");
    const captured = {
      model: sol.id, stream: true, input: [{ role: "user", content: "cache fixture" }],
      prompt_cache_key: "sol-test-session", prompt_cache_options: { ttl: "30m" },
      reasoning: { effort: "low" }, max_output_tokens: 4096,
    };
    for (const [cached, written] of [[2000, 0], [0, 2000]]) {
      let calls = 0;
      const message = await stream(sol, ai.normalizeContext({ messages: [] }), {
        apiKey: "fake-test-key", maxRetries: 0,
        onPayload: () => applyWarmProbePayload(structuredClone(captured), 1, sol),
        fetch: async (_url, init) => {
          calls++;
          assert.deepEqual(JSON.parse(init.body), {
            ...captured, prompt_cache_options: { ttl: "30m", prewarm: true },
          });
          const event = { type: "response.completed", response: {
            id: "resp_sol_prewarm", status: "completed", output: [],
            usage: { input_tokens: 2000, output_tokens: 0, total_tokens: 2000,
              input_tokens_details: { cached_tokens: cached, cache_write_tokens: written } },
          } };
          return new Response(`event: response.completed\ndata: ${JSON.stringify(event)}\n\n`, {
            status: 200, headers: { "content-type": "text/event-stream" },
          });
        },
      }).result();
      assert.equal(calls, 1);
      assert.equal(message.stopReason, "stop", message.errorMessage);
      assert.deepEqual(message.content, []);
      assert.equal(message.usage.output, 0);
      assert.equal(message.usage.cacheRead, cached);
      assert.equal(message.usage.cacheWrite, written);
      assert.equal(message.usage.cost.total, cached ? 0.0002 : 0.005);
    }
    console.log(`Sol prewarm: Pi ${version} real adapter, zero output, read/write pricing passed`);
  }
  {
    // Anthropic message threads (Pi 1.5.1+): a probe replays the captured full
    // request and must neither consume nor replace the session's thread, so
    // the next real turn still continues from the real reply. Requests take the
    // production path (ModelRegistry -> ModelRuntime -> adapter) with in-memory
    // credentials and catalog; only `fetch` is injected, and global fetch throws.
    const { ModelRuntime } = await import(new URL("dist/core/model-runtime.js", root));
    const { ModelRegistry } = await import(new URL("dist/core/model-registry.js", root));
    const modelRuntime = await ModelRuntime.create({
      credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
      modelsPath: null, refreshOnCreate: false, allowModelNetwork: false,
    });
    const registry = new ModelRegistry(modelRuntime);
    const claude = modelRuntime.getModel("anthropic", "claude-opus-5-5");
    assert(claude, `Pi ${version}: Claude Opus 5.5 catalog entry must exist`);
    const threadSession = "thread-compat-session";
    const bodies = [];
    const sse = (id, cacheRead) => [
      { type: "message_start", message: { id, type: "message", role: "assistant", model: claude.id, content: [],
        stop_reason: null, stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 1, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
    const fetch = async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return new Response(sse(`msg_${bodies.length}`, 8192), { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    const requestOptions = { apiKey: "fake-test-key", maxRetries: 0, fetch };
    // Real turns use the runtime the agent loop streams through.
    const send = (context, options = {}) =>
      modelRuntime.streamSimple(claude, context, { ...requestOptions, sessionId: threadSession, ...options }).result();
    const globalFetch = globalThis.fetch;
    globalThis.fetch = async () => { throw new Error("thread test must not reach the network"); };
    try {
      const user = text => ({ role: "user", content: text, timestamp: Date.now() });
      let realPayload;
      const first = { systemPrompt: "thread fixture", messages: [user("first real turn")] };
      const reply = await send(first, { onPayload: body => { realPayload = structuredClone(body); } });
      assert.equal(reply.stopReason, "stop", reply.errorMessage);
      assert.deepEqual(bodies[0].thread, { type: "create" }, "real turns on api.anthropic.com must use message threads");

      // Probes use ctx.modelRegistry.complete, as in production.
      const threadCtx = { ...ctx, model: claude, sessionManager: { getSessionId: () => threadSession },
        modelRegistry: { complete: (m, c, options) => registry.complete(m, c, { ...options, ...requestOptions }) } };
      const warmer = new SessionWarmer({ getThinkingLevel: () => "off" });
      try {
        warmer.bindContext(threadCtx);
        warmer.capturePayload(realPayload, threadCtx);
        assert.equal((await warmer.warmNow(threadCtx)).cacheHit, true);
      } finally { warmer.dispose(); }
      assert.equal(bodies.length, 2, "probe must reach the real adapter once");
      assert(!("thread" in bodies[1]), "probe must not create or continue a message thread");
      assert.deepEqual(bodies[1].messages, bodies[0].messages, "probe replays the full captured request");

      await send({ ...first, messages: [...first.messages, reply, user("second real turn")] });
      assert.deepEqual(bodies[2].thread, { type: "continue", previous_message_id: "msg_1" },
        "next real turn must continue the real reply, not the probe's");
    } finally { globalThis.fetch = globalFetch; }
    console.log(`Anthropic threads: Pi ${version} probe left the session thread intact`);
  }
  const logDir = mkdtempSync(join(tmpdir(), "pi-integrated-log-"));
  const previousCwd = ctx.cwd;
  try {
    ctx.cwd = logDir;
    await command.handler("off log", ctx);
    await emit("turn_start");
    await emit("before_provider_request", { payload });
    await emit("after_provider_response", { status: 200, headers: { "x-request-id": "req_integrated", authorization: "secret-header" } });
    await emit("provider_stream_event", { provider: ctx.model.provider, model: ctx.model.id, data: {
      type: "response.completed", response: { id: "resp_integrated", usage: { input_tokens: 2000, input_tokens_details: { cached_tokens: 0 } } },
    } });
    await emit("message_end", { message: { role: "assistant", usage } });
    const file = join(logDir, ".pi", "warm-cache.jsonl");
    const content = readFileSync(file, "utf8");
    const lines = content.trim().split("\n").map(JSON.parse);
    assert(lines.some(e => e.event === "cache_diagnostic_response" && e.responseId === "resp_integrated"));
    assert(lines.some(e => e.event === "cache_diagnostic_http" && e.requestId === "req_integrated"));
    assert(!content.includes("secret-header"));
    await command.handler("log=off", ctx);
    const afterOff = readFileSync(file, "utf8");
    await emit("turn_start");
    await emit("before_provider_request", { payload });
    await emit("message_end", { message: { role: "assistant", usage } });
    assert.equal(readFileSync(file, "utf8"), afterOff, "log=off must stop file writes");
  } finally { ctx.cwd = previousCwd; rmSync(logDir, { recursive: true, force: true }); }
  assert.equal(probeCalls, 0);
  console.log(`host compatibility: Pi ${version} passed`);
} finally { await emit("session_shutdown"); }
