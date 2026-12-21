import assert from "node:assert/strict";
import test from "node:test";

import { fetchOpenCodeModels, toOpenCodePiModel } from "../src/opencode-models.ts";

test("toOpenCodePiModel maps chat models with reasoning, images, and recommended api", () => {
  const model = toOpenCodePiModel({
    id: "deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash 1214",
    type: "chat",
    recommended_api: "chat-completions",
    modalities: { input: ["text", "image/png"], output: ["text"] },
    capabilities: { reasoning: { supported: true, effort: ["low", "high", "max"] } },
    limit: { context: 1000000, output: 384000 },
    cost: { text: { input: { price: 0.15, cache: { read: 0.003 } }, output: { price: 0.6 } } },
    api: {
      "chat-completions": { base_url: "https://opencode.ai/inference/go/openai/v1" },
    },
  });
  assert.ok(model && "reasoning" in model);
  assert.equal(model.id, "deepseek-v4.1-flash");
  assert.equal(model.name, "DeepSeek V4.1 Flash 1214");
  assert.equal(model.api, "openai-completions");
  assert.equal(model.baseUrl, "https://opencode.ai/inference/go/openai/v1");
  assert.equal(model.reasoning, true);
  assert.deepEqual(model.input, ["text", "image"]);
  assert.equal(model.contextWindow, 1000000);
  assert.equal(model.maxTokens, 384000);
  assert.deepEqual(model.thinkingLevelMap, {
    off: null,
    minimal: null,
    low: "low",
    medium: null,
    high: "high",
    xhigh: null,
    max: "max",
  });
});

test("toOpenCodePiModel skips non-chat models such as embeddings and images", () => {
  assert.equal(toOpenCodePiModel({ id: "emb", type: "embeddings", api: { embeddings: { base_url: "https://example.com" } } }), null);
  assert.equal(toOpenCodePiModel({ id: "img", type: "images", api: { images: { base_url: "https://example.com" } } }), null);
});

test("fetchOpenCodeModels filters non-chat entries from response data", async () => {
  const mockFetch = (async () =>
    new Response(
      JSON.stringify({
        object: "list",
        data: [
          {
            id: "deepseek-v4.1-flash",
            name: "DeepSeek V4.1 Flash 1214",
            type: "chat",
            recommended_api: "chat-completions",
            api: { "chat-completions": { base_url: "https://opencode.ai/inference/go/openai/v1" } },
          },
          {
            id: "text-embedding",
            type: "embeddings",
            api: { embeddings: { base_url: "https://opencode.ai/inference/go/openai/v1" } },
          },
        ],
      }),
      { status: 200 },
    )) as typeof fetch;

  const list = await fetchOpenCodeModels("opencode-go", undefined, mockFetch);
  assert.equal(list.length, 1);
  assert.equal(list[0]?.name, "DeepSeek V4.1 Flash 1214");
});
