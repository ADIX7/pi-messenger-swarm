/**
 * Per-session model identity publication.
 *
 * Auto-registered sessions publish their identity through the registration
 * file. This module provides the lightweight counterpart for sessions that
 * never join the mesh: a per-PID record the extension writes on session
 * start and model changes, and the harness reads to inherit the caller's
 * model when spawning subagents. Kept deliberately separate from the
 * `registry/` directory so unregistered sessions stay invisible to
 * status/list/whois.
 */
import * as fs from 'node:fs';
import { join } from 'node:path';
import type { Dirs, ModelIdentity } from '../lib/types.js';
import { atomicWriteFileSync, readJsonObjectSync } from '../persistence.js';
import { ensureDirSync } from './shared.js';

export interface SessionIdentityRecord {
  pid: number;
  sessionId?: string;
  cwd: string;
  modelIdentity?: ModelIdentity;
  startedAt?: string;
}

function sessionIdentityPath(dirs: Dirs, pid: number): string {
  return join(dirs.base, 'registry-sessions', `${pid}.json`);
}

function isModelIdentity(value: unknown): value is ModelIdentity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const identity = value as Partial<ModelIdentity>;
  return (
    typeof identity.id === 'string' &&
    !!identity.id &&
    (identity.provider === undefined || typeof identity.provider === 'string')
  );
}

export function writeSessionIdentity(dirs: Dirs, record: SessionIdentityRecord): void {
  ensureDirSync(join(dirs.base, 'registry-sessions'));
  atomicWriteFileSync(sessionIdentityPath(dirs, record.pid), JSON.stringify(record, null, 2));
}

export function readSessionIdentity(dirs: Dirs, pid?: number): SessionIdentityRecord | undefined {
  if (!pid || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return undefined;
  try {
    const value = readJsonObjectSync(sessionIdentityPath(dirs, pid));
    if (!value || value.pid !== pid || typeof value.cwd !== 'string') return undefined;
    return {
      pid,
      ...(typeof value.sessionId === 'string' && value.sessionId
        ? { sessionId: value.sessionId }
        : {}),
      cwd: value.cwd,
      ...(isModelIdentity(value.modelIdentity) ? { modelIdentity: value.modelIdentity } : {}),
      ...(typeof value.startedAt === 'string' ? { startedAt: value.startedAt } : {}),
    };
  } catch {
    // A corrupt record must never break spawn resolution.
    return undefined;
  }
}

export function clearSessionIdentity(dirs: Dirs, pid?: number): void {
  if (!pid) return;
  try {
    fs.rmSync(sessionIdentityPath(dirs, pid), { force: true });
  } catch {
    // Best effort
  }
}
