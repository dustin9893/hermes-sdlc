// ─────────────────────────────────────────────────────
// Athena — Model Router
// Named after the Greek goddess of wisdom and strategy.
//
// Three modes:
//   default  → Use IDE/agent default model (no intervention)
//   manual   → User configures model per role
//   auto     → Smart pick: best model per role from provider
//
// Registry is loaded from config/model-registry.json
// → Update that file when new models release (no rebuild needed)
//
// IMPORTANT: Model selection is a RECOMMENDATION.
// Each agent (Claude Code, Codex, Antigravity) controls its
// own model. Hermes passes the recommendation; the agent
// may or may not honor it depending on its capabilities.
// ─────────────────────────────────────────────────────

import { readFileSync, existsSync } from 'fs';
import { join } from 'path';

// ─── Types ───────────────────────────────────────────

export type ModelMode = 'default' | 'manual' | 'auto';
export type AgentRole = 'po' | 'tech-lead' | 'developer' | 'qa' | 'release-manager';
export type ModelTier = 'reasoning' | 'balanced' | 'fast';
export type Provider = 'anthropic' | 'openai' | 'google' | 'unknown';

export interface ModelSelection {
  modelId: string | null;
  provider: Provider;
  reason: string;
  tier: ModelTier;
  mode: ModelMode;
  /** Whether the target agent can actually switch to this model */
  agentCanSwitch: boolean;
  /** How to apply this model in the target agent */
  switchHint?: string;
}

export interface ManualModelConfig {
  [role: string]: string | undefined;
}

export interface AthenaConfig {
  mode: ModelMode;
  manualModels?: ManualModelConfig;
  preferredProvider?: Provider;
  /** Which agent will execute (affects capability checks) */
  targetAgent?: string;
}

// ─── Registry Types ──────────────────────────────────

interface ModelRegistry {
  tiers: Record<ModelTier, Record<string, string[]>>;
  roleTiers: Record<string, ModelTier>;
  agentCapabilities: Record<string, {
    canSwitchModel: boolean;
    switchMethod: string;
    knownModels: string[];
  }>;
}

// ─── Hardcoded Fallback (if JSON missing) ────────────
// Intentionally minimal — real data lives in config/model-registry.json

const FALLBACK_ROLE_TIERS: Record<AgentRole, ModelTier> = {
  'po': 'reasoning',
  'tech-lead': 'reasoning',
  'developer': 'balanced',
  'qa': 'balanced',
  'release-manager': 'fast',
};

const FALLBACK_REGISTRY: ModelRegistry = {
  tiers: {
    reasoning: { anthropic: ['claude-sonnet-4-20250514'], openai: ['o3'], google: ['gemini-2.5-pro'] },
    balanced: { anthropic: ['claude-sonnet-4-20250514'], openai: ['gpt-4.1'], google: ['gemini-2.5-flash-preview-05-20'] },
    fast: { anthropic: ['claude-haiku-3-5-20241022'], openai: ['gpt-4.1-mini'], google: ['gemini-2.0-flash'] },
  },
  roleTiers: FALLBACK_ROLE_TIERS,
  agentCapabilities: {},
};

// ─── Registry Loading ────────────────────────────────

let cachedRegistry: ModelRegistry | null = null;
let registryLoadPath: string | null = null;

/**
 * Load model registry from config file.
 * Caches result — call clearRegistryCache() to reload.
 */
export function loadRegistry(contentRoot: string): ModelRegistry {
  if (cachedRegistry && registryLoadPath === contentRoot) return cachedRegistry;

  const filePath = join(contentRoot, 'config', 'model-registry.json');
  if (!existsSync(filePath)) {
    console.warn('[Athena] model-registry.json not found, using fallback');
    cachedRegistry = FALLBACK_REGISTRY;
    registryLoadPath = contentRoot;
    return cachedRegistry;
  }

  try {
    const raw = readFileSync(filePath, 'utf-8');
    const json = JSON.parse(raw);
    cachedRegistry = {
      tiers: json.tiers ?? FALLBACK_REGISTRY.tiers,
      roleTiers: json.roleTiers ?? FALLBACK_REGISTRY.roleTiers,
      agentCapabilities: json.agentCapabilities ?? {},
    };
    registryLoadPath = contentRoot;
    return cachedRegistry;
  } catch (err) {
    console.error('[Athena] Failed to parse model-registry.json:', err);
    cachedRegistry = FALLBACK_REGISTRY;
    registryLoadPath = contentRoot;
    return cachedRegistry;
  }
}

export function clearRegistryCache(): void {
  cachedRegistry = null;
  registryLoadPath = null;
}

// ─── Main Router ─────────────────────────────────────

export function selectModel(role: AgentRole, config: AthenaConfig, contentRoot: string): ModelSelection {
  const registry = loadRegistry(contentRoot);
  const tier = (registry.roleTiers[role] as ModelTier) ?? FALLBACK_ROLE_TIERS[role] ?? 'balanced';
  const agentInfo = config.targetAgent ? registry.agentCapabilities[config.targetAgent] : undefined;
  const canSwitch = agentInfo?.canSwitchModel ?? true;

  switch (config.mode) {
    case 'default':
      return {
        modelId: null,
        provider: 'unknown',
        reason: 'Default mode: using IDE/agent default model. No model switch needed.',
        tier,
        mode: 'default',
        agentCanSwitch: true,
      };

    case 'manual': {
      const modelId = config.manualModels?.[role];
      if (!modelId) {
        return {
          modelId: null,
          provider: 'unknown',
          reason: `Manual mode: no model set for "${role}", using agent default`,
          tier,
          mode: 'manual',
          agentCanSwitch: true,
        };
      }
      return {
        modelId,
        provider: detectProvider(modelId),
        reason: `Manual mode: user selected "${modelId}" for "${role}"`,
        tier,
        mode: 'manual',
        agentCanSwitch: canSwitch,
        switchHint: agentInfo?.switchMethod,
      };
    }

    case 'auto': {
      const provider = config.preferredProvider ?? 'anthropic';
      const tierModels = registry.tiers[tier];
      const models = tierModels?.[provider] ?? tierModels?.anthropic ?? [];

      if (models.length === 0) {
        return {
          modelId: null,
          provider,
          reason: `Auto mode: no ${tier} models found for ${provider}. Update config/model-registry.json.`,
          tier,
          mode: 'auto',
          agentCanSwitch: false,
        };
      }

      // If agent can't switch, still recommend but flag it
      const modelId = models[0];
      return {
        modelId,
        provider,
        reason: canSwitch
          ? `Auto mode: "${modelId}" (${tier} tier) for "${role}"`
          : `Auto mode: recommends "${modelId}" but ${config.targetAgent} cannot switch models`,
        tier,
        mode: 'auto',
        agentCanSwitch: canSwitch,
        switchHint: agentInfo?.switchMethod,
      };
    }
  }
}

// ─── Utilities ───────────────────────────────────────

export function getModelTable(config: AthenaConfig, contentRoot: string): Record<AgentRole, ModelSelection> {
  const roles: AgentRole[] = ['po', 'tech-lead', 'developer', 'qa', 'release-manager'];
  const table: Record<string, ModelSelection> = {};
  for (const role of roles) {
    table[role] = selectModel(role, config, contentRoot);
  }
  return table as Record<AgentRole, ModelSelection>;
}

export function listModelsForProvider(provider: Provider, contentRoot: string): { tier: ModelTier; models: string[] }[] {
  const registry = loadRegistry(contentRoot);
  return (['reasoning', 'balanced', 'fast'] as ModelTier[]).map(tier => ({
    tier,
    models: registry.tiers[tier]?.[provider] ?? [],
  }));
}

export function getAgentCapabilities(contentRoot: string): Record<string, unknown> {
  const registry = loadRegistry(contentRoot);
  return registry.agentCapabilities;
}

function detectProvider(modelId: string): Provider {
  const lower = modelId.toLowerCase();
  if (lower.includes('claude') || lower.includes('anthropic')) return 'anthropic';
  if (lower.includes('gpt') || lower.includes('o3') || lower.includes('o4')) return 'openai';
  if (lower.includes('gemini') || lower.includes('google')) return 'google';
  return 'unknown';
}

export function validateManualConfig(manualModels: ManualModelConfig, contentRoot: string): {
  valid: boolean;
  warnings: string[];
} {
  const registry = loadRegistry(contentRoot);
  const warnings: string[] = [];
  const allKnown = new Set(
    Object.values(registry.tiers)
      .flatMap(tierModels => Object.values(tierModels).flat())
      .filter((v): v is string => typeof v === 'string' && !v.startsWith('_'))
  );

  for (const [role, modelId] of Object.entries(manualModels)) {
    if (modelId && !allKnown.has(modelId)) {
      warnings.push(`"${modelId}" for "${role}" is not in model-registry.json. It may still work.`);
    }
  }

  return { valid: true, warnings };
}
