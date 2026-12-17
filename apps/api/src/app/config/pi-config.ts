import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';

export function piAgentDir(): string {
  return resolve(
    process.env.SESSION_DIR ||
      process.env.PI_CODING_AGENT_DIR ||
      join(process.env.HOME || '/home/node', '.pi', 'fibe-agent'),
  );
}

// Pi config values support command execution (!...) and $VAR interpolation.
// Fibe-supplied values are literals, even when they resemble Pi templates.
export function piLiteral(value: string): string {
  return value.replace(/\$/g, () => '$$').replace(/^!/, () => '$!');
}

export function readPiConfig(file: string): Record<string, unknown> {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value))
      return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
  }
  throw new Error('Invalid Pi configuration');
}

export function writePiFile(file: string, value: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + '.' + randomUUID();
  try {
    writeFileSync(temp, value, { mode: 0o600, flag: 'wx' });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}
