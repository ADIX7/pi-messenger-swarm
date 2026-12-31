/**
 * Central per-project mode (the default): all state lives under
 * <agentDir>/messenger/projects/<key>, keyed by the project's absolute path.
 *
 * Verifies that tasks and channels written through the normal store APIs
 * land in the per-project directory (not the project folder, and not in a
 * sibling project's directory).
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Dirs } from '../../lib.js';
import { ensureSessionChannel } from '../../channel.js';
import { resolveMessengerBaseDir } from '../../messenger-dir.js';
import { getTasksJsonlPath } from '../../swarm/task-store/persistence.js';
import * as taskStore from '../../swarm/task-store.js';

const ENV_KEYS = [
  'PI_MESSENGER_DIR',
  'PI_MESSENGER_LOCAL',
  'PI_MESSENGER_GLOBAL',
  'PI_CODING_AGENT_DIR',
] as const;
const savedEnv: Record<string, string | undefined> = {};
const roots = new Set<string>();

function tempDir(label: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `pi-messenger-${label}-`)));
  roots.add(dir);
  return dir;
}

function dirsFor(base: string): Dirs {
  return { base, registry: path.join(base, 'registry') };
}

function expectedKey(cwd: string): string {
  const abs = path.resolve(cwd);
  const name = path.basename(abs) || 'root';
  const hash = createHash('sha256').update(abs).digest('hex').slice(0, 8);
  return `${name}-${hash}`;
}

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  for (const root of roots) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {}
  }
  roots.clear();
});

describe('central per-project mode (default)', () => {
  it('writes tasks under the central per-project directory', () => {
    const agentDir = tempDir('agent');
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const cwd = tempDir('project');

    taskStore.createTask(cwd, 'sess-1', { title: 'Central task' }, '#central');

    const base = resolveMessengerBaseDir(cwd);
    expect(base).toBe(path.join(agentDir, 'messenger', 'projects', expectedKey(cwd)));

    const jsonl = getTasksJsonlPath(cwd, 'sess-1');
    expect(jsonl).toBe(path.join(base, 'tasks', 'sess-1.jsonl'));
    expect(fs.existsSync(jsonl)).toBe(true);

    // Nothing is written into the project folder.
    expect(fs.existsSync(path.join(cwd, '.pi', 'messenger'))).toBe(false);
  });

  it('keeps two projects isolated under one central directory', () => {
    const agentDir = tempDir('agent');
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const projectA = tempDir('project-a');
    const projectB = tempDir('project-b');

    taskStore.createTask(projectA, 'sess-a', { title: 'A task' }, '#central');
    taskStore.createTask(projectB, 'sess-b', { title: 'B task' }, '#central');

    const tasksA = path.join(resolveMessengerBaseDir(projectA), 'tasks');
    const tasksB = path.join(resolveMessengerBaseDir(projectB), 'tasks');

    expect(fs.existsSync(path.join(tasksA, 'sess-a.jsonl'))).toBe(true);
    expect(fs.existsSync(path.join(tasksB, 'sess-b.jsonl'))).toBe(true);
    expect(fs.existsSync(path.join(tasksA, 'sess-b.jsonl'))).toBe(false);
    expect(fs.existsSync(path.join(tasksB, 'sess-a.jsonl'))).toBe(false);
  });

  it('writes channels under the central per-project directory', () => {
    const agentDir = tempDir('agent');
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const cwd = tempDir('project');

    const channel = ensureSessionChannel(dirsFor(resolveMessengerBaseDir(cwd)), 'central-session');

    const channelFile = path.join(resolveMessengerBaseDir(cwd), 'channels', `${channel.id}.jsonl`);
    expect(fs.existsSync(channelFile)).toBe(true);
    expect(fs.existsSync(path.join(cwd, '.pi', 'messenger'))).toBe(false);
  });
});
