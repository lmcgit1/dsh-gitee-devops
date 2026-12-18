import assert from "node:assert/strict";
import test from "node:test";

import { createDshModelRuntime, getDshModelCatalog } from "../src/host/dsh-models.ts";
import { testDirectLlmConnection } from "../src/server/llm.ts";

const MODEL_INFO = {
  "deepseek-v4-flash": {
    id: "deepseek-v4-flash",
    name: "DeepSeek V4 Flash",
    context: { contextWindow: 1_000_000 },
    reasoning: {
      efforts: [
        { id: "low", name: "low" },
        { id: "high", name: "high" },
      ],
      defaultEffort: "high",
    },
  },
  "kimi-k3.1-pro": {
    id: "kimi-k3.1-pro",
    name: "Kimi K3.1 Pro",
    context: { contextWindow: 1_000_000 },
    reasoning: {
      efforts: [
        { id: "off", name: "off" },
        { id: "low", name: "low" },
        { id: "high", name: "high" },
      ],
      defaultEffort: "low",
    },
  },
  "plain-model": {
    id: "plain-model",
    name: "Plain Model",
    context: { contextWindow: 128_000 },
  },
};

function makeModel(id) {
  const info = MODEL_INFO[id];
  return { id, name: info?.name || id, inputModalities: ["text", "image"] };
}

function makeCtx({ models = ["deepseek-v4-flash", "kimi-k3.1-pro"], includePlain = false } = {}) {
  const prepared = [];
  const streams = [];
  const warnings = [];
  const allModels = includePlain ? [...models, "plain-model"] : models;
  const providerModels = {
    moark: allModels.filter((id) => id !== "plain-model"),
    plain: allModels.filter((id) => id === "plain-model"),
  };
  const providerInfo = [
    { id: "moark", name: "Moark" },
    ...(includePlain ? [{ id: "plain", name: "Plain" }] : []),
  ];
  const llm = {
    listProviders: () => providerInfo,
    listModels: async (providerId) => (providerModels[providerId] || []).map(makeModel),
    resolveModelInfo: async (_providerId, modelId) => {
      const info = MODEL_INFO[modelId];
      if (!info) throw new Error(`unknown model ${modelId}`);
      return { ...info, provider: _providerId };
    },
    prepareCall: async (config) => {
      prepared.push(config);
      return {
        config,
        async *stream(options) {
          streams.push(options);
          yield { type: "text-delta", index: 0, text: '{"ok":true}' };
          yield { type: "finish", reason: { kind: "stop" } };
        },
      };
    },
  };
  const agentDefaultModel = {
    currentSelection: () => ({
      provider: "moark",
      model: "deepseek-v4-flash",
      reasoningEffort: "high",
    }),
  };
  const ctx = {
    logger: { warn: (...args) => warnings.push(args.map(String).join(" ")) },
    get: (name) => ({ llm, agentDefaultModel }[name]),
  };
  return { ctx, llm, prepared, streams, warnings };
}

test("getDshModelCatalog identifies models that can run without reasoning", async () => {
  const { ctx } = makeCtx({ includePlain: true });
  const catalog = await getDshModelCatalog(ctx);
  assert.equal(catalog.available, true);
  assert.equal(catalog.error, null);
  assert.deepEqual(catalog.default, {
    provider: "moark",
    model: "deepseek-v4-flash",
    name: "DeepSeek V4 Flash",
    reasoningEffort: "high",
  });
  const models = catalog.providers.flatMap((provider) => provider.models);
  assert.equal(models.find((model) => model.id === "deepseek-v4-flash").noReasoning, false);
  assert.equal(models.find((model) => model.id === "kimi-k3.1-pro").noReasoning, true);
  assert.equal(models.find((model) => model.id === "plain-model").noReasoning, true);
  assert.deepEqual(
    models.find((model) => model.id === "kimi-k3.1-pro").reasoningEfforts.map((effort) => effort.id),
    ["off", "low", "high"],
  );
});

test("a selected model without off automatically falls back to an off-capable DSH model", async () => {
  const { ctx, prepared, warnings } = makeCtx();
  const runtime = createDshModelRuntime(ctx);
  const text = await runtime.complete(
    { followDefault: false, provider: "moark", model: "deepseek-v4-flash", reasoningEffort: "" },
    [{ role: "system", content: "返回 JSON" }, { role: "user", content: "汇总" }],
    { maxTokens: 700, timeoutMs: 5_000 },
  );
  assert.equal(text, '{"ok":true}');
  assert.equal(prepared[0].provider, "moark");
  assert.equal(prepared[0].model, "kimi-k3.1-pro");
  assert.equal(prepared[0].reasoningEffort, "off");
  assert.equal(prepared[0].maxTokens, 8192);
  assert.equal(prepared[0].temperature, undefined);
  assert.match(warnings[0], /deepseek-v4-flash.*kimi-k3\.1-pro/);
});

test("explicit off-capable selection ignores any saved effort and always closes reasoning", async () => {
  const { ctx, prepared } = makeCtx();
  const runtime = createDshModelRuntime(ctx);
  await runtime.complete(
    { followDefault: false, provider: "moark", model: "kimi-k3.1-pro", reasoningEffort: "high" },
    [{ role: "user", content: "test" }],
    { maxTokens: 700, timeoutMs: 5_000 },
  );
  assert.equal(prepared[0].reasoningEffort, "off");
  assert.equal(prepared[0].model, "kimi-k3.1-pro");
});

test("a non-reasoning model is called without a reasoning effort", async () => {
  const { ctx, prepared } = makeCtx({ includePlain: true });
  const runtime = createDshModelRuntime(ctx);
  await runtime.complete(
    { followDefault: false, provider: "plain", model: "plain-model", reasoningEffort: "high" },
    [{ role: "user", content: "test" }],
    { maxTokens: 700, timeoutMs: 5_000 },
  );
  assert.equal(prepared[0].provider, "plain");
  assert.equal(prepared[0].model, "plain-model");
  assert.equal(prepared[0].reasoningEffort, undefined);
});

test("no off-capable model produces an actionable error", async () => {
  const { ctx } = makeCtx({ models: ["deepseek-v4-flash"] });
  const runtime = createDshModelRuntime(ctx);
  await assert.rejects(
    () => runtime.complete(
      { followDefault: false, provider: "moark", model: "deepseek-v4-flash", reasoningEffort: "" },
      [{ role: "user", content: "test" }],
      { maxTokens: 700, timeoutMs: 5_000 },
    ),
    /没有支持关闭思考的可用模型/,
  );
});

test("legacy followDefault preference also resolves to a no-reasoning model", async () => {
  const { ctx, prepared } = makeCtx();
  const runtime = createDshModelRuntime(ctx);
  await runtime.complete(
    { followDefault: true, provider: "", model: "", reasoningEffort: "high" },
    [{ role: "user", content: "test" }],
    { maxTokens: 700, timeoutMs: 5_000 },
  );
  assert.equal(prepared[0].model, "kimi-k3.1-pro");
  assert.equal(prepared[0].reasoningEffort, "off");
});

test("finish max-tokens without text reports a clear diagnostic including reasoning length", async () => {
  const { ctx, llm } = makeCtx();
  llm.prepareCall = async (config) => ({
    config,
    async *stream() {
      yield { type: "reasoning-delta", index: 0, text: "思".repeat(2794) };
      yield { type: "finish", reason: { kind: "max-tokens" } };
    },
  });
  const runtime = createDshModelRuntime(ctx);
  await assert.rejects(
    () => runtime.complete(
      { followDefault: false, provider: "moark", model: "kimi-k3.1-pro", reasoningEffort: "" },
      [{ role: "user", content: "test" }],
      { maxTokens: 700, timeoutMs: 5_000 },
    ),
    (error) => /输出达到 token 上限/.test(error.message) && /2794 字/.test(error.message),
  );
});

test("DSH source routes testDirectLlmConnection through the host LLM runtime without fetch", async () => {
  const calls = [];
  const result = await testDirectLlmConnection(
    {
      source: "dsh",
      dshModel: { followDefault: false, provider: "moark", model: "kimi-k3.1-pro", reasoningEffort: "" },
      baseUrl: "",
      apiKey: "",
      model: "",
    },
    async () => { throw new Error("fetch must not be used for DSH source"); },
    {
      complete: async (selection, messages, options) => {
        calls.push({ selection, messages, options });
        return "ok";
      },
    },
  );
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].selection.provider, "moark");
  assert.equal(calls[0].selection.model, "kimi-k3.1-pro");
  assert.equal(calls[0].messages.at(-1).content, 'Reply with "ok".');
});
