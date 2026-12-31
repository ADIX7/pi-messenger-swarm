import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spawnMock = vi.hoisted(() => vi.fn());

vi.mock('node:child_process', () => ({
  spawn: spawnMock,
}));

vi.mock('../../swarm/progress.js', () => ({
  createProgress: () => ({
    tokens: 0,
    toolCallCount: 0,
    recentTools: [],
    status: 'running',
  }),
  updateProgress: () => {},
}));

vi.mock('../../swarm/live-progress.js', () => ({
  removeLiveWorker: () => {},
  updateLiveWorker: () => {},
}));

import { executeSpawn } from '../../swarm/handlers/spawn.js';
import { clearSpawnStateForTests } from '../../swarm/spawn.js';
import { clearModelPolicyCacheForTests } from '../../swarm/model-policy.js';
import {
  writeSessionIdentity,
  readSessionIdentity,
  clearSessionIdentity,
} from '../../store/session-identity.js';
import type { Dirs, MessengerState } from '../../lib.js';

const roots = new Set<string>();

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.add(dir);
  return dir;
}

function tempDirs(): Dirs {
  const base = tempDir('pi-messenger-session-identity-');
  const dirs: Dirs = { base, registry: path.join(base, 'registry') };
  fs.mkdirSync(dirs.registry, { recursive: true });
  return dirs;
}

function writePolicy(agentDir: string, source: string): void {
  fs.mkdirSync(path.join(agentDir, 'policies'), { recursive: true });
  fs.writeFileSync(path.join(agentDir, 'policies', 'test-policy.mjs'), source);
  fs.writeFileSync(
    path.join(agentDir, 'pi-swarm-policy.json'),
    JSON.stringify({ policy: { module: './policies/test-policy.mjs', export: 'default' } })
  );
}

class FakeProcess extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  pid = 80000 + Math.floor(Math.random() * 9999);
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  kill = vi.fn(() => true);
}

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

const baseState: MessengerState = {
  agentName: '',
  registered: false,
  reservations: [],
  chatHistory: new Map(),
  unreadCounts: new Map(),
  channelPostHistory: [],
  seenSenders: new Map(),
  model: 'test-model',
  gitBranch: undefined,
  spec: undefined,
  scopeToFolder: false,
  isHuman: false,
  session: { toolCalls: 0, tokens: 0, filesModified: [] },
  activity: { lastActivityAt: new Date().toISOString() },
  statusMessage: undefined,
  customStatus: false,
  registryFlushTimer: null,
  sessionStartedAt: new Date().toISOString(),
  contextSessionId: 'test-session',
  currentChannel: 'test',
  sessionChannel: 'test',
  joinedChannels: ['test'],
};

function spawnArgs(call: unknown): string[] {
  // spawn('pi', args, options) — args is the second argument.
  return (call as unknown[])[1] as string[];
}

describe('session identity store', () => {
  it('round-trips a written identity', () => {
    const dirs = tempDirs();
    writeSessionIdentity(dirs, {
      pid: 4242,
      cwd: '/some/cwd',
      modelIdentity: { provider: 'grace', id: 'parent-model', thinkingLevel: 'high' },
      startedAt: '2026-12-31T22:00:00.000Z',
    });
    const record = readSessionIdentity(dirs, 4242);
    expect(record?.pid).toBe(4242);
    expect(record?.cwd).toBe('/some/cwd');
    expect(record?.modelIdentity).toEqual({
      provider: 'grace',
      id: 'parent-model',
      thinkingLevel: 'high',
    });
  });

  it('returns undefined for a missing record', () => {
    const dirs = tempDirs();
    expect(readSessionIdentity(dirs, 4242)).toBeUndefined();
  });

  it('returns undefined for a corrupt record', () => {
    const dirs = tempDirs();
    fs.mkdirSync(path.join(dirs.base, 'registry-sessions'), { recursive: true });
    fs.writeFileSync(path.join(dirs.base, 'registry-sessions', '4242.json'), '{not json');
    expect(readSessionIdentity(dirs, 4242)).toBeUndefined();
  });

  it('drops an invalid model identity but keeps the record readable', () => {
    const dirs = tempDirs();
    writeSessionIdentity(dirs, { pid: 4242, cwd: '/x', modelIdentity: { id: '' } });
    const record = readSessionIdentity(dirs, 4242);
    expect(record?.cwd).toBe('/x');
    expect(record?.modelIdentity).toBeUndefined();
  });

  it('rejects invalid pids', () => {
    const dirs = tempDirs();
    expect(readSessionIdentity(dirs, 0)).toBeUndefined();
    expect(readSessionIdentity(dirs, -1)).toBeUndefined();
    expect(readSessionIdentity(dirs, 1.5)).toBeUndefined();
    expect(readSessionIdentity(dirs, '4242' as unknown as number)).toBeUndefined();
    expect(readSessionIdentity(dirs, undefined)).toBeUndefined();
  });

  it('clears a record', () => {
    const dirs = tempDirs();
    writeSessionIdentity(dirs, { pid: 4242, cwd: '/x', modelIdentity: { id: 'm' } });
    clearSessionIdentity(dirs, 4242);
    expect(readSessionIdentity(dirs, 4242)).toBeUndefined();
    // Clearing again is a no-op, not an error.
    clearSessionIdentity(dirs, 4242);
  });
});

describe('spawn inherits the caller session model identity', () => {
  beforeEach(() => {
    clearSpawnStateForTests();
    clearModelPolicyCacheForTests();
    spawnMock.mockReset();
    process.env.PI_CODING_AGENT_DIR = tempDir('pi-messenger-agent-dir-');
  });

  afterEach(() => {
    clearSpawnStateForTests();
    clearModelPolicyCacheForTests();
    for (const root of roots) {
      try {
        fs.rmSync(root, { recursive: true, force: true });
      } catch {}
    }
    roots.clear();
    spawnMock.mockReset();
    if (originalAgentDir !== undefined) process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    else delete process.env.PI_CODING_AGENT_DIR;
  });

  it('inherits provider, model, and thinking from the caller identity when no model is requested', () => {
    const proc = new FakeProcess();
    spawnMock.mockReturnValue(proc as any);
    const cwd = tempDir('pi-messenger-cwd-');

    executeSpawn(
      null,
      { objective: 'do the thing' },
      {
        ...baseState,
        modelIdentity: { provider: 'grace', id: 'parent-model', thinkingLevel: 'high' },
      },
      cwd,
      'session-1',
      3
    );

    expect(spawnMock).toHaveBeenCalledTimes(1);
    const args = spawnArgs(spawnMock.mock.calls[0]);
    expect(args).toContain('--provider');
    expect(args[args.indexOf('--provider') + 1]).toBe('grace');
    expect(args).toContain('--model');
    expect(args[args.indexOf('--model') + 1]).toBe('parent-model');
    expect(args).toContain('--thinking');
    expect(args[args.indexOf('--thinking') + 1]).toBe('high');
  });

  it('clamps a policy-violating request to the caller identity (herdr failure shape)', () => {
    // Reproduces the real-world failure: an unregistered caller on
    // github-copilot requesting an expert-tier model. Before session
    // identities existed, the policy saw no parent and denied the spawn.
    const agentDir = tempDir('pi-messenger-policy-dir-');
    process.env.PI_CODING_AGENT_DIR = agentDir;
    writePolicy(
      agentDir,
      `export default () => (request) => {
        const r = request.requested;
        const parent = request.parent;
        if (r.provider === 'github-copilot' && r.model.startsWith('claude-opus')) {
          if (!parent || !parent.id) return { action: 'deny', reason: 'no parent model' };
          return { action: 'use', provider: parent.provider, model: parent.id, thinking: parent.thinkingLevel };
        }
        return { action: 'allow' };
      };`
    );

    const proc = new FakeProcess();
    spawnMock.mockReturnValue(proc as any);
    const cwd = tempDir('pi-messenger-cwd-');

    executeSpawn(
      null,
      { objective: 'do the thing', model: 'github-copilot/claude-opus-4.8:high' },
      {
        ...baseState,
        modelIdentity: { provider: 'github-copilot', id: 'gpt-6.2-sol', thinkingLevel: 'medium' },
      },
      cwd,
      'session-2',
      3
    );

    expect(spawnMock).toHaveBeenCalledTimes(1);
    const args = spawnArgs(spawnMock.mock.calls[0]);
    expect(args[args.indexOf('--provider') + 1]).toBe('github-copilot');
    expect(args[args.indexOf('--model') + 1]).toBe('gpt-6.2-sol');
    expect(args[args.indexOf('--thinking') + 1]).toBe('medium');
  });

  it('passes through an allowed request from a caller identity', () => {
    const proc = new FakeProcess();
    spawnMock.mockReturnValue(proc as any);
    const cwd = tempDir('pi-messenger-cwd-');

    executeSpawn(
      null,
      { objective: 'do the thing', model: 'grace/other-model' },
      {
        ...baseState,
        modelIdentity: { provider: 'grace', id: 'parent-model' },
      },
      cwd,
      'session-3',
      3
    );

    expect(spawnMock).toHaveBeenCalledTimes(1);
    const args = spawnArgs(spawnMock.mock.calls[0]);
    expect(args[args.indexOf('--model') + 1]).toBe('other-model');
  });
});
