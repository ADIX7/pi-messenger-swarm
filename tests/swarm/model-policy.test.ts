import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spawnMock = vi.hoisted(() => vi.fn());

vi.mock('node:child_process', () => ({ spawn: spawnMock }));

vi.mock('../../swarm/progress.js', () => ({
  createProgress: () => ({ tokens: 0, toolCallCount: 0, recentTools: [], status: 'running' }),
  updateProgress: () => {},
}));

vi.mock('../../swarm/live-progress.js', () => ({
  removeLiveWorker: () => {},
  updateLiveWorker: () => {},
}));

import {
  applyModelPolicy,
  clearModelPolicyCacheForTests,
  parseModelPattern,
  resolveSpawnModel,
} from '../../swarm/model-policy.js';
import { spawnSubagent, clearSpawnStateForTests } from '../../swarm/spawn.js';

class FakeProcess extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  exitCode: number | null = null;
  kill = vi.fn();
}

const roots = new Set<string>();
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

function createTempCwd(): string {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-messenger-model-test-'));
  roots.add(cwd);
  return cwd;
}

function writePolicy(agentDir: string, source: string): void {
  fs.mkdirSync(path.join(agentDir, 'policies'), { recursive: true });
  fs.writeFileSync(path.join(agentDir, 'policies', 'test-policy.mjs'), source);
  fs.writeFileSync(
    path.join(agentDir, 'pi-swarm-policy.json'),
    JSON.stringify({ policy: { module: './policies/test-policy.mjs', export: 'default' } })
  );
}

afterEach(() => {
  for (const root of roots) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {}
  }
  roots.clear();
  clearSpawnStateForTests();
  clearModelPolicyCacheForTests();
  if (originalAgentDir !== undefined) process.env.PI_CODING_AGENT_DIR = originalAgentDir;
  else delete process.env.PI_CODING_AGENT_DIR;
  spawnMock.mockReset();
});

describe('parseModelPattern', () => {
  it('splits provider on the first slash only', () => {
    expect(parseModelPattern('grace/primitive-ai/Qwen4-35B-A3B-NVFP4A16:high')).toEqual({
      provider: 'grace',
      model: 'primitive-ai/Qwen4-35B-A3B-NVFP4A16',
      thinking: 'high',
    });
  });

  it('parses a bare id and ignores non-level colons', () => {
    expect(parseModelPattern('claude-sonnet-4-6')).toEqual({ model: 'claude-sonnet-4-6' });
  });
});

describe('resolveSpawnModel', () => {
  const parent = { provider: 'grace', id: 'parent-model', thinkingLevel: 'high' };

  it('prefers CLI over frontmatter and parent', () => {
    const { resolved, source } = resolveSpawnModel({
      cli: { model: 'cli-model' },
      frontmatter: { model: 'frontmatter-model' },
      parent,
    });
    expect(resolved.model).toBe('cli-model');
    expect(source).toBe('cli');
  });

  it('prefers frontmatter over parent', () => {
    const { resolved, source } = resolveSpawnModel({
      frontmatter: { model: 'frontmatter-model', provider: 'anthropic' },
      parent,
    });
    expect(resolved).toEqual({ provider: 'anthropic', model: 'frontmatter-model' });
    expect(source).toBe('frontmatter');
  });

  it('inherits provider, model, and thinking from the parent', () => {
    const { resolved, source } = resolveSpawnModel({ parent });
    expect(resolved).toEqual({ provider: 'grace', model: 'parent-model', thinking: 'high' });
    expect(source).toBe('parent');
  });

  it('errors when --provider is given without any model', () => {
    expect(() => resolveSpawnModel({ cli: { provider: 'grace' } })).toThrow(/requires --model/);
  });

  it('errors when no model can be determined', () => {
    expect(() => resolveSpawnModel({})).toThrow(/Could not determine a model/);
  });

  it('parses a legacy parent model string with a provider', () => {
    const { resolved } = resolveSpawnModel({ parent: { id: 'grace/legacy-model' } });
    expect(resolved).toEqual({ provider: 'grace', model: 'legacy-model' });
  });
});

describe('applyModelPolicy', () => {
  const request = {
    agent: 'Tester',
    sessionId: 'test-session',
    cwd: '/tmp',
    requested: { provider: 'grace', model: 'requested-model', thinking: 'high' },
    source: 'cli' as const,
  };

  it('passes through when no policy is configured', () => {
    process.env.PI_CODING_AGENT_DIR = createTempCwd();
    expect(applyModelPolicy(request).resolved).toEqual(request.requested);
  });

  it('allows when the policy allows', () => {
    const agentDir = createTempCwd();
    process.env.PI_CODING_AGENT_DIR = agentDir;
    writePolicy(agentDir, `export default () => () => ({ action: 'allow' });`);
    const out = applyModelPolicy(request);
    expect(out.resolved).toEqual(request.requested);
    expect(out.policySource).toBe('./policies/test-policy.mjs');
  });

  it('substitutes when the policy returns use', () => {
    const agentDir = createTempCwd();
    process.env.PI_CODING_AGENT_DIR = agentDir;
    writePolicy(
      agentDir,
      `export default () => () => ({ action: 'use', provider: 'anthropic', model: 'claude-opus-4-8', thinking: 'medium' });`
    );
    expect(applyModelPolicy(request).resolved).toEqual({
      provider: 'anthropic',
      model: 'claude-opus-4-8',
      thinking: 'medium',
    });
  });

  it('throws a visible error when the policy denies', () => {
    const agentDir = createTempCwd();
    process.env.PI_CODING_AGENT_DIR = agentDir;
    writePolicy(
      agentDir,
      `export default () => () => ({ action: 'deny', reason: 'model not on allowlist' });`
    );
    expect(() => applyModelPolicy(request)).toThrow(/denied model .* model not on allowlist/);
  });
});

describe('spawnSubagent model handling', () => {
  beforeEach(() => {
    process.env.PI_CODING_AGENT_DIR = createTempCwd();
  });

  it('passes --provider, --model, and --thinking from --model', () => {
    const cwd = createTempCwd();
    const proc = new FakeProcess();
    spawnMock.mockReturnValue(proc as any);

    const record = spawnSubagent(
      cwd,
      {
        role: 'Tester',
        objective: 'Do it',
        model: 'grace/primitive-ai/Qwen4-35B-A3B-NVFP4A16:high',
      },
      'test-session'
    );

    const args = spawnMock.mock.calls[0][1] as string[];
    expect(args).toContain('--provider');
    expect(args[args.indexOf('--provider') + 1]).toBe('grace');
    expect(args[args.indexOf('--model') + 1]).toBe('primitive-ai/Qwen4-35B-A3B-NVFP4A16');
    expect(args[args.indexOf('--thinking') + 1]).toBe('high');
    expect(record.effectiveModel).toBe('grace/primitive-ai/Qwen4-35B-A3B-NVFP4A16:high');
    expect(record.requestedModel).toBe('grace/primitive-ai/Qwen4-35B-A3B-NVFP4A16:high');
  });

  it('inherits provider, model, and thinking from the parent identity', () => {
    const cwd = createTempCwd();
    const proc = new FakeProcess();
    spawnMock.mockReturnValue(proc as any);

    spawnSubagent(cwd, { role: 'Tester', objective: 'Do it' }, 'test-session', undefined, {
      provider: 'grace',
      id: 'parent-model',
      thinkingLevel: 'high',
    });

    const args = spawnMock.mock.calls[0][1] as string[];
    expect(args[args.indexOf('--provider') + 1]).toBe('grace');
    expect(args[args.indexOf('--model') + 1]).toBe('parent-model');
    expect(args[args.indexOf('--thinking') + 1]).toBe('high');
  });

  it('uses frontmatter model/provider/thinking', () => {
    const cwd = createTempCwd();
    fs.writeFileSync(
      path.join(cwd, 'agent.md'),
      '---\nrole: Tester\nmodel: frontmatter-model\nprovider: anthropic\nthinking: low\n---\nPrompt body'
    );
    const proc = new FakeProcess();
    spawnMock.mockReturnValue(proc as any);

    spawnSubagent(cwd, { agentFile: './agent.md', message: 'Do it' }, 'test-session');

    const args = spawnMock.mock.calls[0][1] as string[];
    expect(args[args.indexOf('--provider') + 1]).toBe('anthropic');
    expect(args[args.indexOf('--model') + 1]).toBe('frontmatter-model');
    expect(args[args.indexOf('--thinking') + 1]).toBe('low');
  });

  it('throws without spawning when no model can be determined', () => {
    const cwd = createTempCwd();
    spawnMock.mockReturnValue(new FakeProcess() as any);
    expect(() =>
      spawnSubagent(cwd, { role: 'Tester', objective: 'Do it' }, 'test-session')
    ).toThrow(/Could not determine a model/);
    expect(spawnMock).not.toHaveBeenCalled();
  });
});
