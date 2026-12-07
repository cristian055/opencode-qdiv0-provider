// OpenCode V2 server plugin: register the qdiv0 provider and keep its model
// catalog in sync with the live qdiv0 API. Plain ESM on purpose: the plugin has
// no runtime dependency on @opencode/plugin (that package is dev-only).

import {
  QDIV0_BASE_URL,
  QDIV0_PROVIDER_ID,
  fetchCatalog,
  loadCatalog,
  mapCatalog,
} from "./catalog.js";

const PLUGIN_ID = "qdiv0.catalog";
const PROVIDER_NAME = "Qdiv0";
const PROVIDER_PACKAGE = "@opencode/ai/providers/openai-compatible";
const DEFAULT_REFRESH_MS = 60000;
const MIN_REFRESH_MS = 1000;

const isPlaceholder = (value) =>
  typeof value === "string" && /^{(?:env|file):[^}]+}$/.test(value.trim());

function describeError(error) {
  return error instanceof Error ? error.message : String(error);
}

async function readProvider(ctx) {
  if (typeof ctx.provider.get === "function") {
    try {
      const record = await ctx.provider.get({ providerID: QDIV0_PROVIDER_ID });
      if (record && record.data) return record.data;
    } catch {
      // Missing providers throw; fall through to the list.
    }
  }

  const list = await ctx.provider.list();
  const items = Array.isArray(list) ? list : list && Array.isArray(list.data) ? list.data : [];
  return items.find((item) => item && item.id === QDIV0_PROVIDER_ID);
}

async function resolveApiKey(ctx, options) {
  if (typeof options.apiKey === "string" && options.apiKey.length > 0) {
    return options.apiKey;
  }

  const envKey = typeof process !== "undefined" ? process.env && process.env.QDIV0_API_KEY : undefined;
  if (typeof envKey === "string" && envKey.length > 0) return envKey;

  try {
    const provider = await readProvider(ctx);
    const value = provider && provider.settings ? provider.settings.apiKey : undefined;
    if (typeof value === "string" && value.length > 0 && !isPlaceholder(value)) {
      return value;
    }
  } catch {
    // No usable provider settings; setup falls back to the snapshot.
  }

  return undefined;
}

function findRecord(editor) {
  if (typeof editor.get === "function") {
    const record = editor.get(QDIV0_PROVIDER_ID);
    if (record) return record;
  }
  const list = editor.list();
  return (
    list.find((item) => item && item.provider && item.provider.id === QDIV0_PROVIDER_ID) ||
    list.find((item) => item && item.id === QDIV0_PROVIDER_ID)
  );
}

// Synchronous by contract: transforms must never fetch. The model list is
// captured in state.models before the transform is registered, and reload()
// replays this callback after each successful refresh.
function publishCatalog(editor, models, baseURL) {
  const record = findRecord(editor);
  const info = record && (record.provider || record);

  if (!info) {
    editor.add({
      info: {
        id: QDIV0_PROVIDER_ID,
        name: PROVIDER_NAME,
        activation: "enabled",
        package: PROVIDER_PACKAGE,
        settings: { baseURL },
      },
      models,
    });
    return "added";
  }

  try {
    editor.update(QDIV0_PROVIDER_ID, (provider) => {
      if (!provider.package) provider.package = PROVIDER_PACKAGE;
      if (!provider.settings || typeof provider.settings !== "object") provider.settings = {};
      // Never overwrite an existing baseURL or auth setting.
      if (!provider.settings.baseURL) provider.settings.baseURL = baseURL;
    });
  } catch {
    // Provider inventory can still be replaced when metadata is read-only.
  }
  editor.models.set(QDIV0_PROVIDER_ID, models);
  return "updated";
}

function normalizeRefreshMs(value) {
  const ms = Number(value);
  return Number.isFinite(ms) && ms >= MIN_REFRESH_MS ? ms : DEFAULT_REFRESH_MS;
}

/**
 * OpenCode V2 plugin setup.
 * @param {any} ctx
 */
async function setup(ctx) {
  const options = ctx && ctx.options && typeof ctx.options === "object" ? ctx.options : {};
  const baseURL =
    typeof options.baseURL === "string" && options.baseURL.length > 0
      ? options.baseURL
      : QDIV0_BASE_URL;
  const refreshMs = normalizeRefreshMs(options.refreshMs);
  const state = { models: [] };
  let timer;

  try {
    const apiKey = await resolveApiKey(ctx, options);

    if (!apiKey) {
      console.warn(
        "[qdiv0] No API key found (set QDIV0_API_KEY or provider settings.apiKey). Using the baked catalog snapshot.",
      );
    }

    const initial = await loadCatalog({ apiKey, baseURL });
    state.models = initial.models;

    if (initial.source === "snapshot" && initial.error) {
      console.warn("[qdiv0] Live catalog unavailable, using the baked snapshot: " + describeError(initial.error));
    }

    await ctx.provider.transform((editor) => {
      publishCatalog(editor, state.models, baseURL);
    });
    await ctx.provider.reload();
  } catch (error) {
    console.warn(
      "[qdiv0] Provider setup failed; leaving the existing provider untouched: " + describeError(error),
    );
    return () => {};
  }

  let stopped = false;

  const refresh = async () => {
    if (stopped) return;
    try {
      const apiKey = await resolveApiKey(ctx, options);
      if (!apiKey) return;

      const payload = await fetchCatalog({ apiKey, baseURL });
      if (!Array.isArray(payload.data) || payload.data.length === 0) return;

      const models = mapCatalog(payload);
      if (models.length === 0) return;

      state.models = models;
      await ctx.provider.reload();
    } catch (error) {
      // Keep the last known-good inventory instead of flapping to the snapshot.
      console.warn("[qdiv0] Catalog refresh failed; keeping the current models: " + describeError(error));
    }
  };

  timer = setInterval(() => {
    void refresh();
  }, refreshMs);
  if (timer && typeof timer.unref === "function") timer.unref();

  return () => {
    stopped = true;
    if (timer !== undefined) clearInterval(timer);
  };
}

const plugin = { id: PLUGIN_ID, setup };

export default plugin;
