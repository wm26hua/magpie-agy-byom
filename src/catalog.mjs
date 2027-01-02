import { readFileSync } from 'node:fs';
import { normalizeGatewayUrl } from '../plugin/agent.js';

const LEVEL = { low: 1, medium: 2, high: 3, xhigh: 4, max: 4, ultra: 4 };
const LABEL = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', max: 'Max', ultra: 'Ultra' };
const SLOT_IDS = [[334, 399], [738, 1650]].flatMap(([first, last]) =>
  Array.from({ length: last - first + 1 }, (_, i) => `MODEL_PLACEHOLDER_M${first + i}`));
const URI_SCHEME = /^[a-z][a-z\d+.-]*:\/\//i;

function tokenLimit(value, fallback) {
  const limit = typeof value === 'string' ? Number(value) : value;
  return Number.isSafeInteger(limit) && limit > 0 ? limit : fallback;
}

function normalizeModel(row) {
  // Magpie IDs are literal, including any leading 'models/'.
  const id = row?.id;
  if (typeof id !== 'string' || /[\\\x00-\x1f?#]/.test(id) || id.split('/').some(p => !p || p === '.' || p === '..')) return null;
  const levels = [row.efforts, row.reasoning_levels, row.supported_reasoning_levels].filter(Array.isArray).flat();
  const efforts = [...new Set(levels.map(item => String(item?.effort ?? item).toLowerCase())
    .filter(level => Object.hasOwn(LEVEL, level)))];
  const preferred = row.default_reasoning_level ?? row.default_reasoning_effort ?? row.defaultEffort ??
    levels.find(item => item?.default || item?.is_default)?.effort;
  const candidate = String(preferred?.effort ?? preferred).toLowerCase();
  const defaultEffort = efforts.includes(candidate) ? candidate : efforts.includes('high') ? 'high' : efforts[0] ?? '';
  const label = row.label || row.magpie_label || row.display_name || row.name || row.displayName;
  const context = row.context ?? row.context_window ?? row.context_length ?? row.max_input_tokens ?? row.inputTokenLimit;
  const output = row.output ?? row.max_output_tokens ?? row.outputTokenLimit;
  return {
    id,
    displayName: typeof label === 'string' && label ? label : id,
    contextWindow: tokenLimit(context, 200_000),
    maxOutputTokens: tokenLimit(output, 32_768),
    supportsImages: Boolean(row.images ?? row.supports_images ?? row.supportsImages ?? row.modalities?.input?.includes?.('image')),
    supportsPdf: Boolean(row.pdf ?? row.supports_pdf ?? row.supportsPdf ?? row.modalities?.input?.includes?.('pdf')),
    supportsVideo: Boolean(row.video ?? row.supports_video ?? row.supportsVideo ?? row.modalities?.input?.includes?.('video')),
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

function catalogRow(model, route) {
  const { effort, displayName, placeholder } = route;
  const supportedMimeTypes = { 'text/plain': true };
  if (model.supportsImages) {
    for (const type of ['png', 'jpeg', 'webp', 'gif']) supportedMimeTypes[`image/${type}`] = true;
  }
  if (model.supportsPdf) supportedMimeTypes['application/pdf'] = true;
  if (model.supportsVideo) {
    supportedMimeTypes['video/mp4'] = true;
    supportedMimeTypes['video/webm'] = true;
  }
  return {
    model: placeholder,
    displayName,
    apiProvider: 'API_PROVIDER_OPENAI_RESPONSES_VERTEX',
    modelProvider: 'MODEL_PROVIDER_GOOGLE',
    toolFormatterType: 'TOOL_FORMATTER_TYPE_NONE',
    recommended: true,
    quotaInfo: { remainingFraction: 1 },
    supportsImages: model.supportsImages,
    supportsVideo: model.supportsVideo,
    supportsPdf: model.supportsPdf,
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
  return value.replace(/^models\//, '');
}

function nativeIdentifiers(doc) {
  const ids = new Set();
  function reserve(value) {
    if (typeof value !== 'string') return;
    ids.add(normalizeIdentifier(value));
    // Native URLs also reserve their resource IDs against raw Magpie aliases.
    if (URI_SCHEME.test(value)) ids.add(normalizeIdentifier(value.replace(URI_SCHEME, '')));
  }
  reserve(doc.defaultAgentModelId);
  for (const key of Object.keys(doc.groupedModels ?? {})) reserve(key);
  for (const [key, row] of Object.entries(doc.models ?? {})) {
    reserve(key);
    reserve(row?.model);
  }
  return ids;
}

function groupKey({ catalogKey, effort }) {
  return effort ? catalogKey.slice(0, -effort.length - 1) : catalogKey;
}

export class ModelCatalog {
  #models = [];
  #lastUpdatedAt = 0;
  #aliases = new Map();
  #routes = new Map();
  #native = null;
  #agentStatePath;
  #agentExists = true;
  #agentEnabled = null;
  #agentMode = 'disconnected';
  #agentGatewayUrl = null;

  constructor({ agentStatePath, magpieUrl, modelPrefix = 'magpie/' } = {}) {
    this.magpieUrl = magpieUrl;
    this.modelPrefix = modelPrefix;
    this.#agentStatePath = agentStatePath;
    this.#syncAgent();
  }

  #syncAgent() {
    // The agent state is the entire allowlist. Losing access revokes all routes.
    let exists = true;
    let enabled = null;
    let mode = 'invalid';
    let gatewayUrl = null;
    let models = [];
    try {
      const state = JSON.parse(readFileSync(this.#agentStatePath, 'utf8'));
      if (state?.gatewayUrl !== undefined) gatewayUrl = normalizeGatewayUrl(state.gatewayUrl);
      enabled = state?.enabled === true;
      if (state?.enabled === false) mode = 'disabled';
      if (enabled && Array.isArray(state.models)) {
        models = normalizeModels(state.models);
        mode = 'agent';
      }
    } catch (error) {
      if (error?.code === 'ENOENT') {
        exists = false;
        enabled = false;
        mode = 'disconnected';
      }
    }
    this.#agentExists = exists;
    this.#agentEnabled = enabled;
    this.#agentMode = mode;
    this.#agentGatewayUrl = mode === 'agent' ? gatewayUrl : null;
    this.#models = models;
    this.#lastUpdatedAt = Date.now();
    this.#index();
  }

  get agentGatewayUrl() {
    this.#syncAgent();
    return this.#agentGatewayUrl;
  }

  getAgentStatus() {
    this.#syncAgent();
    const gateway = this.#agentGatewayUrl ?? this.magpieUrl;
    return {
      exists: this.#agentExists, enabled: this.#agentEnabled, connected: this.#agentMode === 'agent',
      mode: this.#agentMode, modelCount: this.#models.length,
      gatewayUrl: URL.canParse(gateway) ? new URL(gateway).origin : null,
    };
  }

  #index() {
    const routes = new Map();
    const aliases = new Map();
    const used = new Set(this.#native);
    // Reserve raw names first so a picker key or placeholder never shadows them.
    const rawIds = new Set();
    for (const { id, efforts } of this.#models) {
      rawIds.add(id);
      used.add(id);
      for (const effort of efforts) {
        used.add(`${id}@${effort}`);
        used.add(`${id}:${effort}`);
      }
    }
    let slot = 0;
    for (const model of this.#models) {
      const base = this.modelPrefix + model.id;
      if (used.has(normalizeIdentifier(base))) continue;
      used.add(normalizeIdentifier(base));
      const ordered = [model.defaultEffort, ...model.efforts.filter(e => e !== model.defaultEffort)];
      for (const effort of ordered) {
        // Never claim a placeholder that a native or raw model already reserves.
        while (SLOT_IDS[slot] && used.has(SLOT_IDS[slot])) slot++;
        const placeholder = SLOT_IDS[slot++];
        if (!placeholder) break;
        used.add(placeholder);
        const catalogKey = base + (effort ? `-${effort}` : '');
        const displayName = model.displayName + (effort ? ` (${LABEL[effort]})` : '');
        const route = Object.freeze({ magpieModelId: model.id, effort, catalogKey, placeholder, displayName });
        routes.set(catalogKey, route);
        aliases.set(placeholder, route);
        aliases.set(normalizeIdentifier(catalogKey), route);
        const group = normalizeIdentifier(groupKey(route));
        if (!aliases.has(group)) aliases.set(group, route);
        if (!aliases.has(model.id) && !/^MODEL_PLACEHOLDER_M\d+$/.test(model.id)) aliases.set(model.id, route);
        // Treat ':' and '@' as effort separators only for declared variants.
        if (effort) {
          for (const alias of [`${model.id}@${effort}`, `${model.id}:${effort}`]) {
            if (!rawIds.has(alias)) aliases.set(alias, route);
          }
        }
      }
    }
    this.#routes = routes;
    this.#aliases = aliases;
  }

  async mergeAvailableModels(officialResponse) {
    const doc = structuredClone(officialResponse);
    if (!doc || typeof doc !== 'object' || Array.isArray(doc) || doc.error) return doc;
    if (doc.models != null && (typeof doc.models !== 'object' || Array.isArray(doc.models))) return doc;
    this.#native = nativeIdentifiers(doc);
    this.#syncAgent();
    const grouped = doc.groupedModels;
    const models = new Map(this.#models.map(model => [model.id, model]));
    const keys = [];
    for (const route of this.#routes.values()) {
      const model = models.get(route.magpieModelId);
      doc.models ??= {};
      doc.models[route.catalogKey] = catalogRow(model, route);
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
    if (typeof identifier !== 'string') return null;
    const key = normalizeIdentifier(identifier);
    if (this.#native?.has(key)) return null;
    return this.#aliases.get(identifier) ?? this.#aliases.get(key) ?? null;
  }

  ownsIdentifier(identifier) {
    if (typeof identifier !== 'string') return false;
    const key = normalizeIdentifier(identifier);
    if (this.#native?.has(key)) return false;
    // Model URLs outside the native catalog must never fall through to Google.
    return URI_SCHEME.test(key) || key.startsWith('magpie/') || key.startsWith(this.modelPrefix) || this.#aliases.has(key);
  }

  getStats() {
    this.#syncAgent();
    return {
      cachedModelCount: this.#models.length,
      routeCount: this.#routes.size,
      lastUpdatedAt: this.#lastUpdatedAt,
    };
  }
}
