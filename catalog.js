// Pure catalog mapping for the qdiv0 OpenAI-compatible API.
// No host imports and no network at module load, so the mapping is unit-testable.

import { SNAPSHOT_CREDITS, SNAPSHOT_MODELS } from "./snapshot.js";

export const QDIV0_PROVIDER_ID = "qdiv0";
export const QDIV0_BASE_URL = "https://api.qdiv0.com/v1";
export const DEFAULT_CONTEXT_WINDOW = 131072;
export const DEFAULT_MAX_TOKENS = 16384;
export const DEFAULT_TIMEOUT_MS = 10000;

const ALLOWED_TIER_PREFIXES = ["unlimited:", "subscription:"];

// qdiv0 ids that accept image input even though /v1/models omits "vision".
// Copied verbatim from src/catalog.ts (read-only reference).
const VISION_OVERRIDE_IDS = new Set([
  "unlimited:qwen/qwen4-35b",
  "unlimited:qwen/qwen3.6-35b",
  "unlimited:qwen/qwen-3.8-27b",
  "unlimited:fusion",
]);

const EFFORT_VARIANTS = ["low", "medium", "high"];

export function isAllowedTier(id) {
  return ALLOWED_TIER_PREFIXES.some((prefix) => id.startsWith(prefix));
}

export function isChatModel(entry) {
  return Array.isArray(entry.capabilities) && entry.capabilities.includes("completion");
}

export function stripTier(id) {
  return id.replace(/^(?:unlimited|subscription):/, "");
}

// Existing OpenCode references use the slug without the tier and without the
// vendor segment: unlimited:qwen/qwen4-35b -> qwen4-35b. Keeping that shape is
// what lets the plugin replace the inventory without breaking model refs.
export function deriveModelKey(id) {
  const slug = stripTier(id);
  const slash = slug.indexOf("/");
  return slash === -1 ? slug : slug.slice(slash + 1);
}

function isUnlimited(id) {
  return id.startsWith("unlimited:");
}

function hasVision(entry) {
  if (VISION_OVERRIDE_IDS.has(entry.id)) return true;
  return Array.isArray(entry.capabilities) && entry.capabilities.includes("vision");
}

function zeroCost() {
  return { input: 0, output: 0, cache: { read: 0, write: 0 } };
}

function creditCost(credit) {
  return {
    input: Number(credit.input_per_million) || 0,
    output: Number(credit.output_per_million) || 0,
    cache: { read: Number(credit.cached_input_per_million) || 0, write: 0 },
  };
}

function releasedAt(entry) {
  return typeof entry.created === "number" && entry.created > 0 ? entry.created * 1000 : 0;
}

function mapModel(entry, key, credits) {
  const unlimited = isUnlimited(entry.id);
  const credit = credits.get(entry.id);
  const baseName = credit && credit.name ? credit.name : deriveModelKey(entry.id);
  const context =
    typeof entry.context_length === "number" && entry.context_length > 0
      ? entry.context_length
      : DEFAULT_CONTEXT_WINDOW;
  const input = hasVision(entry) ? ["text", "image"] : ["text"];

  return {
    id: key,
    modelID: entry.id,
    providerID: QDIV0_PROVIDER_ID,
    type: "chat",
    name: unlimited ? baseName + " (unlimited)" : baseName,
    capabilities: { tools: true, input, output: ["text"], temperature: true },
    variants: unlimited
      ? EFFORT_VARIANTS.map((id) => ({ id, settings: { reasoningEffort: id } }))
      : [],
    time: { released: releasedAt(entry) },
    cost: unlimited ? [zeroCost()] : credit ? [creditCost(credit)] : [],
    status: "active",
    enabled: true,
    limit: { context, output: DEFAULT_MAX_TOKENS },
  };
}

/**
 * Map a GET /v1/models payload to OpenCode Model.Info entries.
 * @param {{ data?: unknown }} payload
 * @param {{ credits?: ReadonlyMap<string, any> }} [options]
 * @returns {Array<object>}
 */
export function mapCatalog(payload, options = {}) {
  if (!payload || !Array.isArray(payload.data)) {
    throw new Error("qdiv0 catalog payload must be an object with a data array");
  }

  const credits = options.credits instanceof Map ? options.credits : SNAPSHOT_CREDITS;
  const used = new Set();
  const models = [];

  for (const entry of payload.data) {
    if (!entry || typeof entry.id !== "string") continue;
    if (!isAllowedTier(entry.id) || !isChatModel(entry)) continue;

    const baseKey = deriveModelKey(entry.id);
    // A collision keeps the full upstream id, which is unique by definition.
    const key = used.has(baseKey) ? entry.id : baseKey;
    used.add(baseKey);
    used.add(key);
    models.push(mapModel(entry, key, credits));
  }

  return models;
}

export function mapSnapshot(options = {}) {
  return mapCatalog({ data: SNAPSHOT_MODELS }, options);
}

function timeoutSignal(ms) {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(ms);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  if (timer && typeof timer.unref === "function") timer.unref();
  return controller.signal;
}

/**
 * Fetch and validate the raw model catalog.
 * @param {{ apiKey?: string, baseURL?: string, timeoutMs?: number, signal?: AbortSignal, fetchImpl?: typeof fetch }} options
 */
export async function fetchCatalog(options = {}) {
  if (!options.apiKey) throw new Error("qdiv0 API key is required to fetch the catalog");

  const baseURL = (options.baseURL ?? QDIV0_BASE_URL).replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new Error("fetch is not available in this runtime");

  const signal = options.signal ?? timeoutSignal(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const response = await fetchImpl(baseURL + "/models", {
    method: "GET",
    headers: {
      Authorization: "Bearer " + options.apiKey,
      Accept: "application/json",
    },
    signal,
  });

  if (!response || response.ok !== true) {
    const status = response && response.status ? response.status : "unknown";
    throw new Error("qdiv0 /models returned HTTP " + status);
  }

  const payload = await response.json();
  if (!payload || !Array.isArray(payload.data)) {
    throw new Error("qdiv0 /models returned an invalid payload");
  }
  return payload;
}

/**
 * Load the live catalog, falling back to the baked snapshot on any failure.
 * Never throws: setup must keep the host alive.
 * @param {{ apiKey?: string, baseURL?: string, timeoutMs?: number, fetchImpl?: typeof fetch, credits?: ReadonlyMap<string, any> }} options
 * @returns {Promise<{ models: Array<object>, source: "live" | "snapshot", reason?: string, error?: Error }>}
 */
export async function loadCatalog(options = {}) {
  if (!options.apiKey) {
    return { models: mapSnapshot(options), source: "snapshot", reason: "missing-api-key" };
  }

  try {
    const payload = await fetchCatalog(options);
    if (payload.data.length === 0) throw new Error("qdiv0 /models returned an empty list");
    const models = mapCatalog(payload, options);
    if (models.length === 0) throw new Error("qdiv0 /models returned no usable chat models");
    return { models, source: "live" };
  } catch (error) {
    return { models: mapSnapshot(options), source: "snapshot", error };
  }
}
