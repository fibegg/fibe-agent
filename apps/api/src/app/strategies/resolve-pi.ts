import { execFile } from 'node:child_process';
import {
  accessSync,
  constants,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const installs = new Map<string, Promise<string>>();
const packageName = '@earendil-works/pi-coding-agent';

function installed(prefix: string, version: string): string | undefined {
  try {
    const modules = join(prefix, 'node_modules');
    const manifest = JSON.parse(
      readFileSync(join(modules, packageName, 'package.json'), 'utf8'),
    );
    if (manifest.name !== packageName || manifest.version !== version) return;
    const bin = join(modules, '.bin', 'pi');
    accessSync(bin, constants.X_OK);
    return bin;
  } catch {
    return;
  }
}

async function install(
  root: string,
  target: string,
  version: string,
): Promise<string> {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const staging = mkdtempSync(join(root, '.install-'));
  try {
    await promisify(execFile)(
      'npm',
      [
        'install',
        '--prefix',
        staging,
        '--no-save',
        '--package-lock=false',
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        '--fetch-retries=1',
        packageName + '@' + version,
      ],
      { cwd: staging, timeout: 120_000 },
    );
    if (!installed(staging, version)) throw new Error('Invalid Pi package');
    renameSync(staging, target);
  } catch {
    // Another API process may have published the same directory first.
    if (!installed(target, version))
      throw new Error('Could not install requested Pi version ' + version);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  const bin = installed(target, version);
  if (!bin) throw new Error('Requested Pi version is unavailable');
  return bin;
}

// Community/Enterprise supply the version. No fallback to a different build
// on an invalid selection or a registry failure. Standalone users can supply pi.
export async function resolvePi(): Promise<string> {
  const version = process.env.PI_VERSION?.trim();
  if (!version) return 'pi';
  if (!/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version))
    throw new Error('PI_VERSION must be an exact stable version');
  const root = join(
    process.env.XDG_CACHE_HOME || join(homedir(), '.cache'),
    'fibe',
    'pi',
    process.platform + '-' + process.arch,
  );
  const target = join(root, version);
  const existing = installed(target, version);
  if (existing) return existing;
  let task = installs.get(target);
  if (!task) {
    task = install(root, target, version).finally(() =>
      installs.delete(target),
    );
    installs.set(target, task);
  }
  return task;
}
