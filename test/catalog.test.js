import test from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
  QDIV0_BASE_URL,
  deriveModelKey,
  isAllowedTier,
  isChatModel,
  loadCatalog,
  mapCatalog,
  mapSnapshot,
} from "../catalog.js";
import { SNAPSHOT_MODELS } from "../snapshot.js";

const model = (id, extra = {}) => ({
  object: "model",
  created: 0,
  owned_by: "valendra",
  capabilities: ["completion", "tools"],
  ...extra,
  id,
});

const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

test("Fusion maps to the documented OpenCode model", () => {
  const models = mapCatalog({ data: [model("unlimited:fusion", { context_length: 262144 })] });

  assert.equal(models.length, 1);
  const fusion = models[0];
  assert.equal(fusion.id, "fusion");
  assert.equal(fusion.modelID, "unlimited:fusion");
  assert.equal(fusion.providerID, "qdiv0");
  assert.equal(fusion.type, "chat");
  assert.equal(fusion.name, "Fusion (unlimited)");
  assert.equal(fusion.limit.context, 262144);
  assert.equal(fusion.limit.output, DEFAULT_MAX_TOKENS);
  assert.deepEqual(fusion.capabilities.input, ["text", "image"]);
  assert.equal(fusion.capabilities.tools, true);
  assert.deepEqual(fusion.cost, [{ input: 0, output: 0, cache: { read: 0, write: 0 } }]);
  assert.deepEqual(fusion.variants.map((variant) => variant.id), ["low", "medium", "high"]);
  assert.deepEqual(fusion.variants.map((variant) => variant.settings.reasoningEffort), ["low", "medium", "high"]);
});

test("tier and completion filters drop ineligible entries", () => {
  const models = mapCatalog({
    data: [
      model("free:alpha"),
      model("premium:beta"),
      model("unlimited:kept"),
      model("subscription:vendor/kept2"),
      model("unlimited:no-completion", { capabilities: ["tools"] }),
      model("unlimited:no-capabilities", { capabilities: undefined }),
      { object: "model", capabilities: ["completion", "tools"] },
    ],
  });

  assert.deepEqual(
    models.map((entry) => entry.modelID),
    ["unlimited:kept", "subscription:vendor/kept2"],
  );
});

test("model ids strip tier and vendor, and only unlimited names get the suffix", () => {
  const models = mapCatalog({
    data: [
      model("subscription:z.ai/glm-5.3-flash", {
        context_length: 1000000,
        capabilities: ["completion", "tools", "vision"],
      }),
      model("unlimited:qwen/qwen4-35b", { context_length: 1048576 }),
    ],
  });

  const glm = models.find((entry) => entry.modelID === "subscription:z.ai/glm-5.3-flash");
  const qwen = models.find((entry) => entry.modelID === "unlimited:qwen/qwen4-35b");

  assert.equal(glm.id, "glm-5.3-flash");
  assert.equal(glm.name, "GLM 5.3 Flash");
  assert.equal(qwen.id, "qwen4-35b");
  assert.equal(qwen.name, "Qwen 4 35B-A3B (unlimited)");
});

test("context falls back to 131072 and max tokens stay 16384", () => {
  const models = mapCatalog({ data: [model("subscription:acme/new-model")] });
  const entry = models[0];

  assert.equal(entry.limit.context, DEFAULT_CONTEXT_WINDOW);
  assert.equal(entry.limit.output, DEFAULT_MAX_TOKENS);
  assert.deepEqual(entry.cost, []);
  assert.deepEqual(entry.variants, []);
});

test("vision overrides win even when the API omits the capability", () => {
  const models = mapCatalog({
    data: [
      model("unlimited:qwen/qwen-3.8-27b", { context_length: 131072 }),
      model("unlimited:other-model", { context_length: 131072 }),
    ],
  });

  assert.deepEqual(models[0].capabilities.input, ["text", "image"]);
  assert.deepEqual(models[1].capabilities.input, ["text"]);
});

test("colliding keys keep the full upstream id for the later model", () => {
  const models = mapCatalog({
    data: [model("unlimited:qwen/shared"), model("subscription:z.ai/shared")],
  });

  assert.deepEqual(
    models.map((entry) => entry.id),
    ["shared", "subscription:z.ai/shared"],
  );
});

test("mapSnapshot maps the baked catalog without network access", () => {
  const models = mapSnapshot();
  assert.equal(models.length, mapCatalog({ data: SNAPSHOT_MODELS }).length);
  const fusion = models.find((entry) => entry.id === "fusion");
  assert.equal(fusion.modelID, "unlimited:fusion");
  assert.equal(fusion.limit.context, 262144);
});

test("deriveModelKey and helpers expose the mapping rules", () => {
  assert.equal(deriveModelKey("unlimited:fusion"), "fusion");
  assert.equal(deriveModelKey("subscription:z.ai/glm-5.3-flash"), "glm-5.3-flash");
  assert.equal(deriveModelKey("unlimited:qwen/qwen4-35b"), "qwen4-35b");
  assert.equal(isAllowedTier("unlimited:x"), true);
  assert.equal(isAllowedTier("subscription:x"), true);
  assert.equal(isAllowedTier("free:x"), false);
  assert.equal(isChatModel(model("unlimited:x")), true);
  assert.equal(isChatModel({ id: "unlimited:y", capabilities: ["tools"] }), false);
});

test("loadCatalog maps a live response and sends the bearer token", async () => {
  let seen;
  const result = await loadCatalog({
    apiKey: "tk_test",
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return jsonResponse({ data: [model("unlimited:fusion", { context_length: 262144 })] });
    },
  });

  assert.equal(result.source, "live");
  assert.equal(result.models.length, 1);
  assert.equal(result.models[0].id, "fusion");
  assert.equal(seen.url, QDIV0_BASE_URL + "/models");
  assert.equal(seen.init.headers.Authorization, "Bearer tk_test");
});

test("loadCatalog falls back to the snapshot on fetch errors", async () => {
  const result = await loadCatalog({
    apiKey: "tk_test",
    fetchImpl: async () => {
      throw new Error("network down");
    },
  });

  assert.equal(result.source, "snapshot");
  assert.equal(result.error.message, "network down");
  assert.equal(result.models.length, mapSnapshot().length);
  assert.ok(result.models.some((entry) => entry.id === "fusion"));
});

test("loadCatalog falls back to the snapshot on non-200 responses", async () => {
  const result = await loadCatalog({
    apiKey: "tk_test",
    fetchImpl: async () => jsonResponse({ error: "unauthorized" }, 401),
  });

  assert.equal(result.source, "snapshot");
  assert.match(result.error.message, /HTTP 401/);
});

test("loadCatalog does not fetch without an API key", async () => {
  let calls = 0;
  const result = await loadCatalog({
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({ data: [model("unlimited:fusion")] });
    },
  });

  assert.equal(result.source, "snapshot");
  assert.equal(result.reason, "missing-api-key");
  assert.equal(calls, 0);
});

test("mapCatalog rejects malformed payloads", () => {
  assert.throws(() => mapCatalog(null), /data array/);
  assert.throws(() => mapCatalog({ data: "nope" }), /data array/);
});
