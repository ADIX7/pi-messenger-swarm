import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import type { ModelIdentity } from '../lib/types.js';

export const POLICY_CONFIG_FILENAME = 'pi-swarm-policy.json';

export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export interface ResolvedModel {
  provider?: string;
  model: string;
  thinking?: string;
}

/** What the harness resolved before policy: the source of the model. */
export type ModelSource = 'cli' | 'frontmatter' | 'parent';

/** A model request presented to a policy. `model` is a pi pattern (may carry `:thinking`). */
export interface ModelPolicyRequest {
  agent: string;
  sessionId: string;
  cwd: string;
  requested: ResolvedModel;
  source: ModelSource;
  parent?: ModelIdentity;
}

export type ModelPolicyDecision =
  | { action: 'allow' }
  | { action: 'use'; provider: string; model: string; thinking?: string }
  | { action: 'deny'; reason: string };

export type ModelPolicy = (request: ModelPolicyRequest) => ModelPolicyDecision;

interface PolicyConfig {
  policy?: {
    module?: string;
    export?: string;
    options?: Record<string, unknown>;
  };
}

/**
 * Split a pi model pattern into provider / model / thinking.
 * Provider is split on the FIRST `/` (model ids may contain slashes, e.g.
 * `grace/primitive-ai/Qwen4-35B-A3B-NVFP4A16`). A trailing `:<level>` suffix
 * is only treated as thinking when it is a known level.
 */
export function parseModelPattern(pattern: string): ResolvedModel {
  const trimmed = pattern.trim();
  if (!trimmed) throw new Error('Model pattern must not be empty.');
  const slash = trimmed.indexOf('/');
  const provider = slash !== -1 ? trimmed.slice(0, slash) : undefined;
  let model = slash !== -1 ? trimmed.slice(slash + 1) : trimmed;
  let thinking: string | undefined;
  const suffix = model.match(/:([A-Za-z]+)$/);
  if (suffix && (THINKING_LEVELS as readonly string[]).includes(suffix[1])) {
    thinking = suffix[1];
    model = model.slice(0, suffix.index);
  }
  if (!model) throw new Error(`Invalid model pattern: ${pattern}`);
  if (provider !== undefined && !provider) throw new Error(`Invalid model pattern: ${pattern}`);
  return { ...(provider ? { provider } : {}), model, ...(thinking ? { thinking } : {}) };
}

export function formatModelPattern(model: ResolvedModel): string {
  const base = model.provider ? `${model.provider}/${model.model}` : model.model;
  return model.thinking ? `${base}:${model.thinking}` : base;
}

/** `provider`/`thinking` from an explicit flag win over the model string's parts. */
export function mergeModelParts(
  base: ResolvedModel,
  overrides: { provider?: string; thinking?: string }
): ResolvedModel {
  return {
    ...base,
    ...(overrides.provider ? { provider: overrides.provider } : {}),
    ...(overrides.thinking ? { thinking: overrides.thinking } : {}),
  };
}

/**
 * Resolve the model for a spawn: CLI flags > agent-file frontmatter > parent
 * identity from the store. `thinking` from a higher-priority source wins over
 * a `:thinking` suffix from a lower one. Throws a visible error when no model
 * can be determined, or when a provider is given without any model.
 */
export function resolveSpawnModel(options: {
  cli?: { model?: string; provider?: string; thinking?: string };
  frontmatter?: { model?: string; provider?: string; thinking?: string };
  parent?: ModelIdentity;
}): { resolved: ResolvedModel; source: ModelSource } {
  const cliModel = options.cli?.model?.trim();
  const frontmatterModel = options.frontmatter?.model?.trim();
  const parentModel = options.parent?.id;

  let resolved: ResolvedModel;
  let source: ModelSource;
  if (cliModel) {
    resolved = parseModelPattern(cliModel);
    source = 'cli';
  } else if (frontmatterModel) {
    resolved = parseModelPattern(frontmatterModel);
    source = 'frontmatter';
  } else if (parentModel) {
    // Legacy registrations may store the model as a bare id or a
    // `provider/id` string; parse it so a provider is recovered when present.
    resolved = parseModelPattern(parentModel);
    if (options.parent?.provider && !resolved.provider) resolved.provider = options.parent.provider;
    if (options.parent.thinkingLevel && !resolved.thinking)
      resolved.thinking = options.parent.thinkingLevel;
    source = 'parent';
  } else {
    if (options.cli?.provider?.trim())
      throw new Error(
        `--provider "${options.cli.provider}" requires --model, but no model was specified ` +
          `and none could be inherited from the parent agent.`
      );
    throw new Error(
      `Could not determine a model for the subagent: no --model was given, ` +
        `the agent file specifies no model, and the parent agent has no model ` +
        `recorded in the store. Pass --model <provider>/<model>:<thinking> to spawn explicitly.`
    );
  }

  // A provider/thinking flag from a higher-priority source wins; a provider
  // from a lower source only fills in when the higher source has none.
  const higher = source === 'cli' ? options.cli : options.frontmatter;
  const lower = source === 'cli' ? options.frontmatter : undefined;
  if (higher?.provider?.trim())
    resolved = mergeModelParts(resolved, { provider: higher.provider.trim() });
  else if (lower?.provider?.trim() && !resolved.provider)
    resolved = mergeModelParts(resolved, { provider: lower.provider.trim() });
  if (higher?.thinking?.trim())
    resolved = mergeModelParts(resolved, { thinking: higher.thinking.trim() });
  return { resolved, source };
}

interface CachedPolicy {
  mtimeMs: number;
  configPath: string;
  moduleSpecifier: string;
  exportName: string;
  options: Record<string, unknown>;
  policy: ModelPolicy;
}

let cached: CachedPolicy | undefined;

function policyConfigPath(): string {
  return join(getAgentDir(), POLICY_CONFIG_FILENAME);
}

function readPolicyConfig(): PolicyConfig | undefined {
  const path = policyConfigPath();
  let text: string;
  try {
    text = fs.readFileSync(path, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error(`Failed to read ${path}: ${error instanceof Error ? error.message : error}`);
  }
  try {
    return JSON.parse(text) as PolicyConfig;
  } catch (error) {
    throw new Error(`Invalid JSON in ${path}: ${error instanceof Error ? error.message : error}`);
  }
}

function resolveModulePath(specifier: string): string | undefined {
  if (specifier.startsWith('/') || specifier.startsWith('.')) {
    const candidate = specifier.startsWith('/') ? specifier : resolve(getAgentDir(), specifier);
    return fs.existsSync(candidate) ? candidate : undefined;
  }
  // Bare specifiers: resolve from the agent dir (where pi extensions live)
  // via node_modules, falling back to a plain require from cwd.
  const fromAgentDir = join(getAgentDir(), 'node_modules', specifier);
  if (fs.existsSync(fromAgentDir)) return fromAgentDir;
  const pkgJson = join(fromAgentDir, 'package.json');
  if (fs.existsSync(pkgJson)) return fromAgentDir;
  return undefined;
}

function loadPolicyModule(specifier: string, exportName: string): unknown {
  const require = createRequire(import.meta.url);
  const path = resolveModulePath(specifier);
  try {
    const mod = path ? require(path) : require(specifier);
    return exportName ? (mod as Record<string, unknown>)[exportName] : mod;
  } catch (error) {
    throw new Error(
      `Failed to load model policy "${specifier}" (export "${exportName}") from ${policyConfigPath()}: ` +
        `${error instanceof Error ? error.message : error}`
    );
  }
}

function coercePolicy(
  value: unknown,
  specifier: string,
  options: Record<string, unknown>
): ModelPolicy {
  if (typeof value === 'function') {
    const produced = (value as (...args: unknown[]) => unknown)(options);
    if (typeof produced === 'function') return produced as ModelPolicy;
    if (produced && typeof (produced as { decide?: unknown }).decide === 'function')
      return (produced as { decide: ModelPolicy }).decide;
    // A factory that returns a decision is treated as a constant policy.
    if (produced && typeof produced === 'object' && 'action' in produced)
      return (() => produced) as ModelPolicy;
    throw new Error(
      `Model policy "${specifier}" did not return a policy function or { decide } object.`
    );
  }
  if (value && typeof (value as { decide?: unknown }).decide === 'function')
    return (value as { decide: ModelPolicy }).decide;
  throw new Error(
    `Model policy "${specifier}" is not a function or { decide } object. ` +
      `It must export a factory or a decide(request) function.`
  );
}

function loadPolicy(): { policy: ModelPolicy; source: string } | undefined {
  const config = readPolicyConfig();
  if (!config?.policy) return undefined;
  const specifier = config.policy.module?.trim();
  if (!specifier)
    throw new Error(
      `${policyConfigPath()} declares a policy but has no "module". ` +
        `Set policy.module to the module that exports the policy factory.`
    );
  const exportName = config.policy.export?.trim() || 'default';
  const options = config.policy.options ?? {};
  const configPath = policyConfigPath();
  const mtimeMs = fs.statSync(configPath).mtimeMs;
  if (
    cached &&
    cached.mtimeMs === mtimeMs &&
    cached.configPath === configPath &&
    cached.moduleSpecifier === specifier &&
    cached.exportName === exportName
  ) {
    return { policy: cached.policy, source: specifier };
  }
  const exported = loadPolicyModule(specifier, exportName);
  const policy = coercePolicy(exported, specifier, options);
  cached = { mtimeMs, configPath, moduleSpecifier: specifier, exportName, options, policy };
  return { policy, source: specifier };
}

/** Apply the configured policy, if any. No config → pass through unchanged. */
export function applyModelPolicy(request: ModelPolicyRequest): {
  resolved: ResolvedModel;
  policySource?: string;
} {
  const loaded = loadPolicy();
  if (!loaded) return { resolved: request.requested };
  const decision = loaded.policy(request);
  if (
    !decision ||
    typeof decision !== 'object' ||
    typeof (decision as { action?: unknown }).action !== 'string'
  )
    throw new Error(
      `Model policy "${loaded.source}" returned an invalid decision: ${JSON.stringify(decision)}.`
    );
  if (decision.action === 'allow')
    return { resolved: request.requested, policySource: loaded.source };
  if (decision.action === 'use') {
    if (!decision.provider?.trim() || !decision.model?.trim())
      throw new Error(
        `Model policy "${loaded.source}" returned a "use" decision without provider and model.`
      );
    return {
      resolved: {
        provider: decision.provider.trim(),
        model: decision.model.trim(),
        ...(decision.thinking?.trim() ? { thinking: decision.thinking.trim() } : {}),
      },
      policySource: loaded.source,
    };
  }
  if (decision.action === 'deny') {
    const reason = decision.reason?.trim() || 'denied by policy';
    throw new Error(
      `Model policy "${loaded.source}" denied model ${formatModelPattern(request.requested)}: ${reason}`
    );
  }
  throw new Error(
    `Model policy "${loaded.source}" returned unknown decision action "${(decision as { action: string }).action}".`
  );
}

/** Test-only: drop the cached policy module. */
export function clearModelPolicyCacheForTests(): void {
  cached = undefined;
}
