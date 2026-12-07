import test from "node:test";
import assert from "node:assert/strict";

import plugin from "../server.js";
import { mapSnapshot } from "../catalog.js";

const fusion = {
  id: "unlimited:fusion",
  object: "model",
  created: 0,
  context_length: 262144,
  capabilities: ["completion", "tools"],
};

const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

function makeCtx(existingProvider) {
  const calls = {
    add: [],
    set: [],
    updates: [],
    reloads: 0,
    transformCb: null,
    updatedProvider: null,
  };
  const records = existingProvider
    ? [{ provider: structuredClone(existingProvider), models: new Map() }]
    : [];

  const editor = {
    list: () => records,
    get: (providerID) => records.find((record) => record.provider.id === providerID),
    add: (input) => {
      calls.add.push(input);
      records.push({
        provider: structuredClone(input.info),
        models: new Map(input.models.map((entry) => [entry.id, entry])),
      });
    },
    update: (providerID, update) => {
      calls.updates.push(providerID);
      const record = records.find((entry) => entry.provider.id === providerID);
      const provider = structuredClone(record.provider);
      update(provider);
      record.provider = provider;
      calls.updatedProvider = provider;
    },
    remove: () => {},
    models: {
      set: (providerID, models) => {
        calls.set.push({ providerID, models });
        const record = records.find((entry) => entry.provider.id === providerID);
        if (record) record.models = new Map(models.map((entry) => [entry.id, entry]));
      },
      update: () => {},
      remove: () => {},
    },
  };

  const ctx = {
    options: {},
    provider: {
      list: async () => ({ location: {}, data: records.map((record) => record.provider) }),
      get: async ({ providerID }) => {
        const record = records.find((entry) => entry.provider.id === providerID);
        if (!record) throw new Error("provider not found");
        return { location: {}, data: record.provider };
      },
      transform: async (callback) => {
        calls.transformCb = callback;
        callback(editor);
      },
      reload: async () => {
        calls.reloads += 1;
      },
    },
  };

  return { ctx, calls, editor };
}

function stubFetch(handler) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  return () => {
    globalThis.fetch = original;
  };
}

function stubTimers() {
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  const handle = { id: 4242, ms: null, fn: null, cleared: undefined };
  globalThis.setInterval = (fn, ms) => {
    handle.fn = fn;
    handle.ms = ms;
    return handle.id;
  };
  globalThis.clearInterval = (value) => {
    handle.cleared = value;
  };
  return {
    handle,
    restore: () => {
      globalThis.setInterval = originalSetInterval;
      globalThis.clearInterval = originalClearInterval;
    },
  };
}

const existingProvider = () => ({
  id: "qdiv0",
  name: "Qdiv0",
  activation: "enabled",
  package: "@opencode/ai/providers/openai-compatible",
  settings: { baseURL: "https://api.qdiv0.com/v1", apiKey: "tk_existing" },
});

test("adds a new provider, reloads, and clears the refresh timer", async (t) => {
  const { ctx, calls, editor } = makeCtx();
  ctx.options = { apiKey: "tk_test", refreshMs: 60000 };
  const restoreFetch = stubFetch(async () => jsonResponse({ data: [fusion] }));
  const timers = stubTimers();
  t.after(() => {
    restoreFetch();
    timers.restore();
  });

  const cleanup = await plugin.setup(ctx);

  assert.equal(plugin.id, "qdiv0.catalog");
  assert.equal(calls.add.length, 1);

  const added = calls.add[0];
  assert.equal(added.info.id, "qdiv0");
  assert.equal(added.info.name, "Qdiv0");
  assert.equal(added.info.activation, "enabled");
  assert.equal(added.info.package, "@opencode/ai/providers/openai-compatible");
  assert.deepEqual(added.info.settings, { baseURL: "https://api.qdiv0.com/v1" });
  assert.equal(added.models.length, 1);
  assert.equal(added.models[0].id, "fusion");
  assert.equal(added.models[0].modelID, "unlimited:fusion");
  assert.equal(added.models[0].limit.context, 262144);
  assert.equal(calls.reloads, 1);
  assert.equal(timers.handle.ms, 60000);

  // A real reload replays the transform: the second pass must update, not duplicate.
  calls.transformCb(editor);
  assert.equal(calls.add.length, 1);
  assert.equal(calls.set.length, 1);

  await cleanup();
  assert.equal(timers.handle.cleared, timers.handle.id);
});

test("replaces an existing inventory without touching literal auth settings", async (t) => {
  const { ctx, calls } = makeCtx(existingProvider());
  let seen;
  const restoreFetch = stubFetch(async (url, init) => {
    seen = { url, init };
    return jsonResponse({ data: [fusion] });
  });
  const timers = stubTimers();
  t.after(() => {
    restoreFetch();
    timers.restore();
  });

  const cleanup = await plugin.setup(ctx);

  assert.equal(calls.add.length, 0);
  assert.equal(calls.set.length, 1);
  assert.equal(calls.set[0].providerID, "qdiv0");
  assert.ok(calls.set[0].models.some((entry) => entry.id === "fusion"));
  assert.equal(calls.updatedProvider.settings.apiKey, "tk_existing");
  assert.equal(calls.updatedProvider.settings.baseURL, "https://api.qdiv0.com/v1");
  assert.equal(calls.reloads, 1);
  assert.equal(seen.url, "https://api.qdiv0.com/v1/models");
  assert.equal(seen.init.headers.Authorization, "Bearer tk_existing");

  await cleanup();
});

test("publishes the baked snapshot when the live fetch fails", async (t) => {
  const { ctx, calls } = makeCtx();
  ctx.options = { apiKey: "tk_test" };
  const restoreFetch = stubFetch(async () => {
    throw new Error("offline");
  });
  const timers = stubTimers();
  t.after(() => {
    restoreFetch();
    timers.restore();
  });

  const cleanup = await plugin.setup(ctx);

  assert.equal(calls.add.length, 1);
  assert.equal(calls.add[0].models.length, mapSnapshot().length);
  const fusionModel = calls.add[0].models.find((entry) => entry.id === "fusion");
  assert.equal(fusionModel.modelID, "unlimited:fusion");
  assert.equal(fusionModel.limit.context, 262144);

  await cleanup();
});

test("ignores placeholder keys and skips the network when no literal key exists", async (t) => {
  const saved = process.env.QDIV0_API_KEY;
  delete process.env.QDIV0_API_KEY;
  t.after(() => {
    if (saved !== undefined) process.env.QDIV0_API_KEY = saved;
  });

  const provider = existingProvider();
  provider.settings.apiKey = "{env:QDIV0_API_KEY}";
  const { ctx, calls } = makeCtx(provider);
  let fetches = 0;
  const restoreFetch = stubFetch(async () => {
    fetches += 1;
    return jsonResponse({ data: [fusion] });
  });
  const timers = stubTimers();
  t.after(() => {
    restoreFetch();
    timers.restore();
  });

  const cleanup = await plugin.setup(ctx);

  assert.equal(fetches, 0);
  assert.equal(calls.add.length, 0);
  assert.equal(calls.set[0].models.length, mapSnapshot().length);

  await cleanup();
});

test("refreshes the captured inventory on the interval", async (t) => {
  const { ctx, calls, editor } = makeCtx(existingProvider());
  let payload = { data: [fusion] };
  const restoreFetch = stubFetch(async () => jsonResponse(payload));
  const timers = stubTimers();
  t.after(() => {
    restoreFetch();
    timers.restore();
  });

  const cleanup = await plugin.setup(ctx);
  assert.equal(calls.reloads, 1);

  payload = {
    data: [
      fusion,
      {
        id: "unlimited:new-model",
        context_length: 500000,
        capabilities: ["completion", "tools"],
      },
    ],
  };

  await timers.handle.fn();
  for (let attempt = 0; attempt < 100 && calls.reloads < 2; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }

  assert.equal(calls.reloads, 2);
  calls.transformCb(editor);
  const latest = calls.set[calls.set.length - 1];
  assert.ok(latest.models.some((entry) => entry.id === "new-model"));

  await cleanup();
  assert.equal(timers.handle.cleared, timers.handle.id);
});
