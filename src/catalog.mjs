import { createHash } from 'node:crypto';
import { baseUrl } from './config.mjs';
import { privateFileStat, readPrivateJson, savePrivateJson } from './signatures.mjs';

const LEVEL = { low: 1, medium: 2, high: 3, xhigh: 4, max: 4, ultra: 4 };
const LABEL = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', max: 'Max', ultra: 'Ultra' };

function normalizeModel(row) {
  const name = row?.id ?? row?.name;
  if (typeof name !== 'string') return null;
  // Magpie IDs are literal. Only Gemini discovery's resource name has a prefix.
  const id = row.id ?? name.replace(/^models\//, '');
  if (!id || /[\\\x00-\x1f?#]/.test(id) || id.split('/').some(p => !p || p === '.' || p === '..')) return null;
  const levels = [row.efforts, row.reasoning_levels, row.supported_reasoning_levels].filter(Array.isArray).flat();
  const efforts = [...new Set(levels.map(item => String(item?.effort ?? item).toLowerCase())
    .filter(level => Object.hasOwn(LEVEL, level)))];
  const preferred = row.default_reasoning_level ?? row.default_reasoning_effort ?? row.defaultEffort ??
    levels.find(item => item?.default || item?.is_default)?.effort;
  const candidate = String(preferred?.effort ?? preferred).toLowerCase();
  const defaultEffort = efforts.includes(candidate) ? candidate : efforts.includes('high') ? 'high' : efforts[0] ?? '';
  // Gemini discovery uses name for the resource path and displayName for its label.
  const label = row.magpie_label || row.display_name || (row.id ? row.name : row.displayName);
  const context = Number(row.context ?? row.context_window ?? row.context_length ?? row.max_input_tokens ?? row.inputTokenLimit);
  if (context < 16_000) return null;
  const contextWindow = Number.isSafeInteger(context) ? context : 200_000;
  const output = Number(row.output ?? row.max_output_tokens ?? row.outputTokenLimit);
  const outputLimit = Number.isSafeInteger(output) ? output : 32_768;
  return {
    id,
    displayName: typeof label === 'string' && label ? label : id,
    contextWindow,
    maxOutputTokens: Math.max(1024, Math.min(outputLimit, Math.floor(contextWindow / 2))),
    supportsImages: Boolean(row.images ?? row.modalities?.input?.includes?.('image') ?? row.supportsImages ?? row.supports_images),
    efforts,
    defaultEffort,
  };
}

function normalizeModels(rows) {
  const models = new Map();
  for (const row of rows) {
    const model = normalizeModel(row);
    if (model && !models.has(model.id)) models.set(model.id, model);
  }
  return [...models.values()];
}

export async function fetchMagpieModels(magpieUrl, { fetchImpl = fetch, timeoutMs = 5000 } = {}) {
  const signal = AbortSignal.timeout(timeoutMs);
  for (const path of ['/v1/models', '/v1beta/models']) {
    try {
      const res = await fetchImpl(magpieUrl.replace(/\/+$/, '') + path, { signal, redirect: 'error' });
      if (!res.ok) {
        await res.body?.cancel();
        continue;
      }
      const data = await res.json();
      const rows = data.data ?? data.models;
      if (!Array.isArray(rows)) continue;
      return normalizeModels(rows);
    } catch {
      if (signal.aborted) break;
    }
  }
  throw new Error('Cannot load the Magpie model catalog');
}

const SLOT_IDS = [[334, 399], [738, 1650]].flatMap(([first, last]) =>
  Array.from({ length: last - first + 1 }, (_, i) => `MODEL_PLACEHOLDER_M${first + i}`));
const SLOT_POOL = new Set(SLOT_IDS);
const modelKey = route => JSON.stringify([route.magpieModelId, route.effort]);

class SlotPool {
  #records = new Map();

  constructor(file) {
    this.file = file;
    try {
      const saved = readPrivateJson(file);
      if (saved?.version !== 1 || !Array.isArray(saved.slots)) return;
      for (const record of saved.slots) {
        if (!SLOT_POOL.has(record?.slotId) || typeof record.modelKey !== 'string' ||
            !Number.isSafeInteger(record.lastSeenAt)) continue;
        this.#records.set(record.slotId, record);
      }
    } catch { /* Unsafe or unreadable cache. Keep this run's bindings in memory. */ }
  }

  get size() {
    return this.#records.size;
  }

  owns(id) {
    return this.#records.has(id);
  }

  #freeSlot(key, reserved) {
    const seed = createHash('sha256').update(key).digest().readUInt32BE();
    for (let offset = 0; offset < SLOT_IDS.length; offset++) {
      const id = SLOT_IDS[(seed + offset) % SLOT_IDS.length];
      if (!reserved.has(id) && !this.owns(id)) return id;
    }
  }

  assign(routes, reserved, canAllocate, now) {
    const wanted = new Set(Array.from(routes, modelKey));
    const assigned = new Map();
    // Bind existing owners first, even on cold start before Google discovery.
    // A native collision can leave an older retired slot for the same owner.
    for (const { slotId, modelKey: key, retired } of this.#records.values()) {
      if (!wanted.has(key) || reserved.has(slotId)) continue;
      if (!retired || !assigned.has(key)) assigned.set(key, slotId);
    }
    let changed = false;
    if (canAllocate) {
      const inactive = [...this.#records.values()]
        .filter(row => assigned.get(row.modelKey) !== row.slotId && !reserved.has(row.slotId))
        .sort((a, b) => b.lastSeenAt - a.lastSeenAt);
      for (const key of [...wanted].sort()) {
        if (assigned.has(key)) continue;
        const slotId = this.#freeSlot(key, reserved) ?? inactive.pop()?.slotId;
        if (!slotId) break;
        assigned.set(key, slotId);
        this.#records.set(slotId, { slotId, modelKey: key, lastSeenAt: now, retired: false });
        changed = true;
      }
    }
    for (const row of this.#records.values()) {
      const retired = assigned.get(row.modelKey) !== row.slotId;
      if (retired !== row.retired || (!retired && row.lastSeenAt !== now)) changed = true;
      if (!retired) row.lastSeenAt = now;
      row.retired = retired;
    }
    if (changed && this.file) savePrivateJson(this.file, { version: 1, slots: [...this.#records.values()] });
    return assigned;
  }
}

function catalogRow(model, route, wireId) {
  const { effort, displayName, placeholder } = route;
  const supportedMimeTypes = { 'text/plain': true };
  if (model.supportsImages) {
    for (const type of ['png', 'jpeg', 'webp', 'gif']) supportedMimeTypes[`image/${type}`] = true;
  }
  return {
    model: placeholder,
    displayName,
    modelUrl: `gemini-api://${wireId}`,
    apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
    modelProvider: 'MODEL_PROVIDER_GOOGLE',
    toolFormatterType: 'TOOL_FORMATTER_TYPE_NONE',
    recommended: true,
    quotaInfo: { remainingFraction: 1 },
    supportsImages: model.supportsImages,
    supportsVideo: false,
    supportsPdf: false,
    supportsThinking: Boolean(effort),
    supportsThoughtCirculation: Boolean(effort),
    thinkingLevel: LEVEL[effort] ?? 0,
    maxTokens: model.contextWindow,
    maxOutputTokens: model.maxOutputTokens,
    supportedMimeTypes,
  };
}

function appendToPicker(doc, keys) {
  if (!keys.length) return;
  const sorts = doc.agentModelSorts ??= [];
  if (!Array.isArray(sorts)) return;
  if (!sorts.length) sorts.push({ displayName: 'Recommended' });
  const target = sorts.find(s => /^recommended$/i.test(s?.displayName ?? s?.name)) ?? sorts[0];
  if (!target || typeof target !== 'object') return;
  const groups = target.groups ??= [];
  if (!Array.isArray(groups)) return;
  if (!groups.length) groups.push({ displayName: 'Models' });
  if (!groups[0] || typeof groups[0] !== 'object') return;
  const ids = groups[0].modelIds ??= [];
  if (!Array.isArray(ids)) return;
  const seen = new Set(ids);
  for (const key of keys) if (!seen.has(key)) ids.push(key);
}

function normalizeIdentifier(value) {
  return value.replace(/^gemini-api:\/\//, '').replace(/^models\//, '');
}

function nativeIdentifiers(doc) {
  const ids = new Set();
  function reserve(value) {
    if (typeof value === 'string') ids.add(normalizeIdentifier(value));
  }
  reserve(doc.defaultAgentModelId);
  for (const key of Object.keys(doc.groupedModels ?? {})) reserve(key);
  for (const [key, row] of Object.entries(doc.models ?? {})) {
    reserve(key);
    reserve(row?.model);
    reserve(row?.modelUrl);
  }
  return ids;
}

function groupKey({ catalogKey, effort }) {
  return effort ? catalogKey.slice(0, -effort.length - 1) : catalogKey;
}

function wireName(id, effort) {
  return effort ? `${id}@${effort}` : id;
}

export class ModelCatalog {
  #models;
  #pending;
  #lastUpdatedAt = null;
  #aliases = new Map();
  #routes = new Map();
  #native = null;
  #slots;
  #agentStateFile;
  #allowGatewayFallback;
  #agentStamp;
  #agentEnabled;
  #mode;
  #agentGatewayUrl = null;

  constructor({
    magpieUrl, modelPrefix = 'magpie/', cacheTtlMs = 15_000, fetchImpl = fetch, timeoutMs = 5000,
    agentStateFile, allowGatewayFallback = true, slotsFile,
  } = {}) {
    this.magpieUrl = magpieUrl;
    this.modelPrefix = modelPrefix;
    this.cacheTtlMs = cacheTtlMs;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.#slots = new SlotPool(slotsFile);
    this.#agentStateFile = agentStateFile;
    this.#allowGatewayFallback = allowGatewayFallback;
    this.#syncAgent();
  }

  #setModels(models) {
    this.#models = models;
    this.#lastUpdatedAt = models ? Date.now() : null;
    if (models) this.#index();
    else {
      this.#routes.clear();
      this.#aliases.clear();
    }
  }

  #syncAgent() {
    // The state file is the entire allowlist, including when it is empty. Only
    // absence permits standalone gateway discovery. Never fall back on errors.
    let stamp = 'unreadable';
    let mode = 'invalid';
    let enabled = null;
    let gatewayUrl = null;
    let models = [];
    try {
      const stat = privateFileStat(this.#agentStateFile);
      stamp = stat ? `${stat.mtimeMs}:${stat.size}:${stat.ino}:${stat.ctimeMs}` : 'missing';
      if (stamp === this.#agentStamp) return;
      if (!stat) {
        enabled = false;
        mode = this.#allowGatewayFallback ? 'gateway' : 'disconnected';
      } else {
        const state = readPrivateJson(this.#agentStateFile, stat);
        if (state?.gatewayUrl !== undefined) gatewayUrl = baseUrl('gatewayUrl', state.gatewayUrl);
        enabled = state?.enabled === true;
        if (state?.enabled === false) mode = 'disabled';
        if (enabled && Array.isArray(state.models)) {
          models = normalizeModels(state.models.filter(row => typeof row?.id === 'string'));
          mode = 'agent';
        }
      }
    } catch {
      if (stamp === this.#agentStamp) return;
    }
    this.#agentStamp = stamp;
    this.#agentEnabled = enabled;
    this.#mode = mode;
    this.#agentGatewayUrl = mode === 'agent' ? gatewayUrl : null;
    this.#setModels(mode === 'gateway' ? undefined : models);
  }

  get slotsCount() {
    return this.#slots.size;
  }

  stopPersisting() {
    this.#slots.file = undefined;
  }

  get agentGatewayUrl() {
    this.#syncAgent();
    return this.#agentGatewayUrl;
  }

  getAgentStatus() {
    this.#syncAgent();
    return {
      exists: this.#agentStamp === 'unreadable' ? null : this.#agentStamp !== 'missing',
      enabled: this.#agentEnabled, connected: this.#mode === 'agent',
      mode: this.#mode, modelCount: this.#models?.length ?? 0,
      gatewayUrl: this.#agentGatewayUrl ?? this.magpieUrl,
    };
  }

  async getMagpieModels({ forceRefresh = false } = {}) {
    this.#syncAgent();
    if (this.#mode !== 'gateway') return this.#models;
    if (!forceRefresh && this.#models && Date.now() - this.#lastUpdatedAt < this.cacheTtlMs) return this.#models;
    this.#pending ??= fetchMagpieModels(this.magpieUrl, this).then(models => {
      // Agent connection can race an outstanding standalone discovery request.
      this.#syncAgent();
      if (this.#mode === 'gateway') this.#setModels(models);
      return this.#models;
    }, error => {
      this.#syncAgent();
      if (this.#mode !== 'gateway') return this.#models;
      this.#setModels(undefined);
      throw error;
    }).finally(() => { this.#pending = undefined; });
    return this.#pending;
  }

  async getDirectModels() {
    await this.getMagpieModels();
    const defaults = new Map();
    for (const route of this.#routes.values()) {
      if (!defaults.has(route.magpieModelId)) defaults.set(route.magpieModelId, route);
    }
    return this.#models.flatMap(model => {
      const route = defaults.get(model.id);
      if (!route) return [];
      return this.#lookup(model.id) === route ? model : { ...model, id: route.catalogKey };
    });
  }

  #index() {
    const routes = new Map();
    const used = new Set(this.#native);
    // Reserve raw names first. A gateway can itself expose names resembling a
    // picker key, a placeholder, or a different model's @effort wire name.
    const rawIds = new Set();
    for (const { id, efforts } of this.#models) {
      rawIds.add(id);
      used.add(id);
      for (const effort of efforts) {
        used.add(`${id}@${effort}`);
        used.add(`${id}:${effort}`);
      }
    }
    for (const model of this.#models) {
      const preferred = this.modelPrefix + model.id;
      let base = preferred;
      let suffix = 2;
      while (used.has(normalizeIdentifier(base)) ||
             model.efforts.some(e => used.has(normalizeIdentifier(`${base}-${e}`)))) {
        base = `${preferred}~${suffix++}`;
      }
      used.add(normalizeIdentifier(base));
      const ordered = [model.defaultEffort, ...model.efforts.filter(e => e !== model.defaultEffort)];
      for (const effort of ordered) {
        const catalogKey = base + (effort ? `-${effort}` : '');
        used.add(normalizeIdentifier(catalogKey));
        const displayName = model.displayName + (effort ? ` (${LABEL[effort]})` : '');
        routes.set(catalogKey, { magpieModelId: model.id, effort, catalogKey, placeholder: null, displayName });
      }
    }

    const slots = this.#slots.assign(routes.values(), used, this.#native !== null, this.#lastUpdatedAt);
    const aliases = new Map();
    for (const [key, route] of routes) {
      route.placeholder = slots.get(modelKey(route)) ?? null;
      if (route.placeholder) aliases.set(route.placeholder, route);
      else if (this.#native) {
        routes.delete(key);
        continue;
      }
      const { magpieModelId: id, effort } = route;
      const group = normalizeIdentifier(groupKey(route));
      aliases.set(normalizeIdentifier(key), route);
      if (!aliases.has(group)) aliases.set(group, route);
      if (!aliases.has(id) && !this.#slots.owns(id) && (this.#native || !/^MODEL_PLACEHOLDER_M\d+$/.test(id))) {
        aliases.set(id, route);
      }
      // Treat ':' and '@' as effort separators only for declared variants. A
      // literal ID ending in either spelling keeps its own route and signature.
      if (effort) {
        for (const alias of [`${id}@${effort}`, `${id}:${effort}`]) {
          if (!rawIds.has(alias)) aliases.set(alias, route);
        }
      }
      Object.freeze(route);
    }
    this.#routes = routes;
    this.#aliases = aliases;
  }

  async mergeAvailableModels(officialResponse, { forceRefresh = false } = {}) {
    const doc = structuredClone(officialResponse);
    if (!doc || typeof doc !== 'object' || Array.isArray(doc) || doc.error) return doc;
    if (doc.models != null && (typeof doc.models !== 'object' || Array.isArray(doc.models))) return doc;
    const native = nativeIdentifiers(doc);
    this.#native = native;
    const previous = this.#models;
    try {
      await this.getMagpieModels({ forceRefresh });
    } catch {
      return doc;
    }
    // Concurrent picker requests may share discovery but report different
    // Google slots. Always build this response against its own native IDs.
    if (this.#models === previous || this.#native !== native) {
      this.#native = native;
      this.#index();
    }
    const grouped = doc.groupedModels;
    const models = new Map(this.#models.map(model => [model.id, model]));
    const keys = [];
    for (const route of this.#routes.values()) {
      const model = models.get(route.magpieModelId);
      doc.models ??= {};
      const wire = wireName(model.id, route.effort);
      // If the short wire name is reserved, advertise the unique picker key instead.
      const wireId = this.#lookup(wire) === route ? wire : route.catalogKey;
      doc.models[route.catalogKey] = catalogRow(model, route, wireId);
      keys.push(route.catalogKey);
      if (route.effort && grouped && typeof grouped === 'object' && !Array.isArray(grouped)) {
        const group = grouped[groupKey(route)] ??= {
          displayName: model.displayName,
          defaultThinkingSuffix: route.effort,
          supportedThinkingLevels: [],
        };
        group.supportedThinkingLevels.push({ thinkingSuffix: route.effort, thinkingDisplayName: LABEL[route.effort] });
      }
    }
    appendToPicker(doc, keys);
    return doc;
  }

  resolveModel(identifier) {
    this.#syncAgent();
    return this.#lookup(identifier);
  }

  #lookup(identifier) {
    if (typeof identifier !== 'string') return null;
    const raw = identifier.replace(/^gemini-api:\/\//, '');
    const key = normalizeIdentifier(identifier);
    if (this.#native?.has(key)) return null;
    if (this.#slots.owns(key)) return this.#aliases.get(key) ?? null;
    return this.#aliases.get(raw) ?? this.#aliases.get(key) ?? null;
  }

  ownsIdentifier(identifier) {
    if (typeof identifier !== 'string') return false;
    const key = normalizeIdentifier(identifier);
    if (this.#native?.has(key)) return false;
    return identifier.startsWith('gemini-api://') || key.startsWith('magpie/') ||
      key.startsWith(this.modelPrefix) || this.#slots.owns(key);
  }

  isOwnedModelIdentifier(identifier) {
    return this.ownsIdentifier(identifier);
  }

  async ensureAndResolve(identifier) {
    if (typeof identifier !== 'string' || !identifier || this.#native?.has(normalizeIdentifier(identifier))) return null;
    try {
      await this.getMagpieModels();
    } catch {
      return null;
    }
    return this.#lookup(identifier);
  }

  getStats() {
    this.#syncAgent();
    return {
      cachedModelCount: this.#models?.length ?? 0,
      routeCount: this.#routes.size,
      lastUpdatedAt: this.#lastUpdatedAt,
    };
  }
}

export function createCatalogManager(options) {
  return new ModelCatalog(options);
}
