/**
 * Messenger state directory resolution.
 *
 * This module is intentionally dependency-free (node builtins only) so that
 * the harness CLI — which must not pull in pi-coding-agent — can resolve the
 * same state root as the extension and harness server.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';

/**
 * Get the agent config directory (e.g. ~/.pi/agent), mirroring
 * `getAgentDir()` from @earendil-works/pi-coding-agent without importing it:
 * `PI_CODING_AGENT_DIR` when set, otherwise `~/.pi/agent`.
 */
export function getAgentDir(): string {
  const envDir = process.env.PI_CODING_AGENT_DIR;
  if (envDir) return resolve(envDir);
  return join(homedir(), '.pi', 'agent');
}

/**
 * Derive a stable, human-readable per-project key from an absolute path:
 * `<basename>-<sha256(path)[0..8]>`, e.g. `my-project-3f9a2c1e`.
 * The same path always maps to the same key; different projects do not collide.
 */
export function projectKey(cwd: string): string {
  const abs = resolve(cwd);
  const base = basename(abs);
  const name = !base || base === '/' ? 'root' : base;
  const hash = createHash('sha256').update(abs).digest('hex').slice(0, 8);
  return `${name}-${hash}`;
}

/**
 * Resolve the messenger state root for a project, in the documented order:
 * 1. `PI_MESSENGER_DIR` (custom location)
 * 2. `PI_MESSENGER_LOCAL=1` (project-scoped `<cwd>/.pi/messenger`)
 * 3. `PI_MESSENGER_GLOBAL=1` (legacy global `<agentDir>/messenger`, shared)
 * 4. default: central per-project `<agentDir>/messenger/projects/<key>`
 */
export function resolveMessengerBaseDir(cwd: string): string {
  if (process.env.PI_MESSENGER_DIR) return process.env.PI_MESSENGER_DIR;
  if (process.env.PI_MESSENGER_LOCAL === '1') return join(cwd, '.pi', 'messenger');
  const agentMessenger = join(getAgentDir(), 'messenger');
  if (process.env.PI_MESSENGER_GLOBAL === '1') return agentMessenger;
  return join(agentMessenger, 'projects', projectKey(cwd));
}
