import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';

export function agyPetHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.AGY_PET_HOME && env.AGY_PET_HOME.trim() !== '') {
    return resolve(env.AGY_PET_HOME.trim());
  }
  return join(homedir(), '.agy-pet');
}

export function defaultDataDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.PLUGIN_DATA && env.PLUGIN_DATA.trim() !== '') {
    return resolve(env.PLUGIN_DATA.trim());
  }
  return join(agyPetHomeDir(env), 'data');
}

export function codexPetsDir(env: NodeJS.ProcessEnv = process.env): string {
  const codexHome =
    env.CODEX_HOME && env.CODEX_HOME.trim() !== ''
      ? resolve(env.CODEX_HOME.trim())
      : join(homedir(), '.codex');
  return join(codexHome, 'pets');
}

export function dshHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.DSH_HOME && env.DSH_HOME.trim() !== '') {
    return resolve(env.DSH_HOME.trim());
  }
  return join(homedir(), '.dsh');
}

export function dshPetDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(dshHomeDir(env), 'dsh-pet');
}

export function runtimeInfoPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(agyPetHomeDir(env), 'runtime.json');
}

export function sessionStatePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(agyPetHomeDir(env), 'session-state.json');
}

export function replyBridgeInfoPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(agyPetHomeDir(env), 'reply-bridge.json');
}

export function managedPetsDir(dataDir: string): string {
  return join(resolve(dataDir), 'pets');
}

/**
 * Checks whether `candidate` stays strictly within `rootDir` (or equals it when allowRoot is true).
 */
export function isInsideDir(rootDir: string, candidate: string, allowRoot = false): boolean {
  const root = resolve(rootDir);
  const target = resolve(candidate);
  const rel = relative(root, target);
  if (rel === '') return allowRoot;
  return (
    !rel.startsWith('..') &&
    !rel.includes(`${sep}..${sep}`) &&
    !rel.startsWith(`..${sep}`) &&
    rel !== '..' &&
    !/^[a-zA-Z]:/.test(rel)
  );
}

/**
 * Atomically writes a private JSON file (0600 on POSIX).
 */
export function writePrivateJson(filePath: string, data: unknown): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const payload = JSON.stringify(data, null, 2) + '\n';
  writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
  try {
    if (process.platform !== 'win32') {
      chmodSync(tmpPath, 0o600);
    }
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function readJsonIfExists<T>(filePath: string): T | null {
  try {
    const raw = readFileSync(filePath, 'utf8');
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}
