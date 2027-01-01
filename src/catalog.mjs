const LEVEL = { low: 1, medium: 2, high: 3, xhigh: 4, max: 4, ultra: 4 };
const LABEL = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', max: 'Max', ultra: 'Ultra' };

function normalizeModel(row) {
  const name = row?.id ?? row?.name;
  if (typeof name !== 'string') return null;
  const id = name.replace(/^models\//, '');
  if (!id || /[\\\x00-\x1f?#]/.test(id) || id.split('/').some(p => !p || p === '.' || p === '..')) return null;
  const levels = [row.reasoning_levels, row.supported_reasoning_levels].filter(Array.isArray).flat();
  const efforts = [...new Set(levels.map(item => String(item?.effort ?? item).toLowerCase())
    .filter(level => Object.hasOwn(LEVEL, level)))];
  const preferred = row.default_reasoning_level ?? row.default_reasoning_effort ?? row.defaultEffort ??
    levels.find(item => item?.default || item?.is_default)?.effort;
  const candidate = String(preferred?.effort ?? preferred).toLowerCase();
  const defaultEffort = efforts.includes(candidate) ? candidate : efforts.includes('high') ? 'high' : efforts[0] ?? '';
  // Gemini discovery uses name for the resource path and displayName for its label.
  const label = row.magpie_label || row.display_name || (row.id ? row.name : row.displayName);
  const context = Number(row.context_window || row.context_length || row.inputTokenLimit);
  const output = Number(row.max_output_tokens || row.outputTokenLimit);
  return {
    id,
    displayName: typeof label === 'string' && label ? label : id,
    contextWindow: Number.isSafeInteger(context) && context > 0 ? context : 200_000,
    maxOutputTokens: Number.isSafeInteger(output) && output > 0 ? output : 65_536,
    supportsImages: Boolean(row.modalities?.input?.includes?.('image') ?? row.supportsImages ?? row.supports_images),
    efforts,
    defaultEffort,
  };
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
      const models = new Map();
      for (const row of rows) {
        const model = normalizeModel(row);
        if (model && !models.has(model.id)) models.set(model.id, model);
      }
      if (!rows.length || models.size) return [...models.values()];
    } catch {
      if (signal.aborted) break;
    }
  }
  throw new Error('Cannot load the Magpie model catalog');
}

function* availableSlots(used) {
  for (const [first, last] of [[334, 399], [738, 1650]]) {
    for (let i = first; i <= last; i++) {
      const slot = `MODEL_PLACEHOLDER_M${i}`;
      if (!used.has(slot)) yield slot;
    }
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
  return value.replace(/^gemini-api:\/\//, '').replace(/^models\//, '')
    .replace(/:(low|medium|high|xhigh|max|ultra)$/, '@$1');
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
  #slotOwners = new Map();

  constructor({ magpieUrl, modelPrefix = 'magpie/', cacheTtlMs = 15_000, fetchImpl = fetch, timeoutMs = 5000 } = {}) {
    this.magpieUrl = magpieUrl;
    this.modelPrefix = modelPrefix;
    this.cacheTtlMs = cacheTtlMs;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async getMagpieModels({ forceRefresh = false } = {}) {
    if (!forceRefresh && this.#models && Date.now() - this.#lastUpdatedAt < this.cacheTtlMs) return this.#models;
    this.#pending ??= fetchMagpieModels(this.magpieUrl, this).then(models => {
      this.#models = models;
      this.#lastUpdatedAt = Date.now();
      this.#index();
      return models;
    }).finally(() => { this.#pending = undefined; });
    return this.#pending;
  }

  #index() {
    const routes = new Map();
    const used = new Set(this.#native);
    // Reserve raw names first. A gateway can itself expose names resembling a
    // picker key, a placeholder, or a different model's @effort wire name.
    const rawIds = new Set();
    for (const { id, efforts } of this.#models) {
      rawIds.add(normalizeIdentifier(id));
      used.add(normalizeIdentifier(id));
      for (const effort of efforts) used.add(normalizeIdentifier(wireName(id, effort)));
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

    // Keep retired slots reserved for their original model and effort. A client may
    // keep sending an old slot after the picker changes. Native IDs always win.
    const previous = new Map();
    for (const [slot, owner] of this.#slotOwners) {
      if (!used.has(slot)) previous.set(owner, slot);
      used.add(slot);
    }
    const slots = availableSlots(used);
    const aliases = new Map();
    for (const [key, route] of routes) {
      if (this.#native) {
        const owner = JSON.stringify([route.magpieModelId, route.effort]);
        route.placeholder = previous.get(owner) ?? slots.next().value;
        if (!route.placeholder) {
          routes.delete(key);
          continue;
        }
        this.#slotOwners.set(route.placeholder, owner);
        aliases.set(route.placeholder, route);
      }
      const { magpieModelId: id, effort } = route;
      const group = normalizeIdentifier(groupKey(route));
      aliases.set(normalizeIdentifier(key), route);
      if (!aliases.has(group)) aliases.set(group, route);
      const raw = normalizeIdentifier(id);
      if (!aliases.has(raw) && !this.#slotOwners.has(raw) && (this.#native || !/^MODEL_PLACEHOLDER_M\d+$/.test(raw))) {
        aliases.set(raw, route);
      }
      const wire = normalizeIdentifier(wireName(id, effort));
      if (effort && !rawIds.has(wire)) aliases.set(wire, route);
      Object.freeze(route);
    }
    this.#routes = routes;
    this.#aliases = aliases;
  }

  async mergeAvailableModels(officialResponse, { forceRefresh = false } = {}) {
    const doc = structuredClone(officialResponse);
    if (!doc || typeof doc !== 'object' || Array.isArray(doc) || doc.error) return doc;
    if (doc.models != null && (typeof doc.models !== 'object' || Array.isArray(doc.models))) return doc;
    try {
      await this.getMagpieModels({ forceRefresh });
    } catch {
      this.#native = nativeIdentifiers(doc);
      return doc;
    }
    this.#native = nativeIdentifiers(doc);
    this.#index();
    const grouped = doc.groupedModels;
    const models = new Map(this.#models.map(model => [model.id, model]));
    const keys = [];
    for (const route of this.#routes.values()) {
      const model = models.get(route.magpieModelId);
      doc.models ??= {};
      const wire = wireName(model.id, route.effort);
      // If the short wire name is reserved, advertise the unique picker key instead.
      const wireId = this.resolveModel(wire) === route ? wire : route.catalogKey;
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
    if (typeof identifier !== 'string') return null;
    const key = normalizeIdentifier(identifier);
    if (this.#native?.has(key)) return null;
    return this.#aliases.get(key) ?? null;
  }

  ownsIdentifier(identifier) {
    if (typeof identifier !== 'string') return false;
    const key = normalizeIdentifier(identifier);
    return !this.#native?.has(key) && (key.startsWith(this.modelPrefix) || this.#slotOwners.has(key));
  }

  async ensureAndResolve(identifier) {
    if (typeof identifier !== 'string' || !identifier || this.#native?.has(normalizeIdentifier(identifier))) return null;
    if (!this.#models || this.ownsIdentifier(identifier)) {
      try {
        await this.getMagpieModels();
      } catch {
        return null;
      }
    }
    return this.resolveModel(identifier);
  }

  getStats() {
    return {
      cachedModelCount: this.#models?.length ?? 0,
      routeCount: this.#routes.size,
      lastUpdatedAt: this.#lastUpdatedAt,
    };
  }
}
