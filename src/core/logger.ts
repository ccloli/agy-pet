import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { agyPetHomeDir } from './paths.ts';

const MAX_LOG_BYTES = 2 * 1024 * 1024;

export function logFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(agyPetHomeDir(env), 'logs', 'agy-pet.log');
}

export function appendLog(
  scope: string,
  level: 'INFO' | 'WARN' | 'ERROR',
  message: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const file = logFilePath(env);
  const line = `[${new Date().toISOString()}] [${level}] [${scope}] ${message}\n`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    if (existsSync(file) && statSync(file).size > MAX_LOG_BYTES) {
      try {
        renameSync(file, `${file}.1`);
      } catch {
        // ignore rotation race
      }
    }
    appendFileSync(file, line, 'utf8');
  } catch {
    // ignore log write failures
  }
}
