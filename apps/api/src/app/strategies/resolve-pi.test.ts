import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolvePi } from './resolve-pi';

const env = { ...process.env };
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pi-resolve-'));
  process.env.XDG_CACHE_HOME = root;
  process.env.PATH = root + ':' + env.PATH;
  delete process.env.PI_VERSION;
  writeFileSync(
    join(root, 'npm'),
    `#!/bin/sh
set -eu
[ "$1" = install ] && [ "$2" = --prefix ] && [ "$3" -ef . ] || exit 1
case "$*" in *--ignore-scripts*) ;; *) exit 2 ;; esac
for package do :; done
echo "$package" >> "$XDG_CACHE_HOME/installs"
[ "$package" != '@earendil-works/pi-coding-agent@9.9.9' ] || exit 3
dir=node_modules/@earendil-works/pi-coding-agent
mkdir -p "$dir" node_modules/.bin
printf '{"name":"@earendil-works/pi-coding-agent","version":"%s"}' "\${package##*@}" > "$dir/package.json"
touch node_modules/.bin/pi
chmod +x node_modules/.bin/pi
`,
    { mode: 0o700 },
  );
});
afterEach(() => {
  process.env = { ...env };
  rmSync(root, { recursive: true, force: true });
});

test('standalone uses PATH and an explicit version never falls back to PATH', async () => {
  expect(await resolvePi()).toBe('pi');
  for (const version of ['latest', '^1.0.0', '1.2.3;exit', '../1.2.3']) {
    process.env.PI_VERSION = version;
    await expect(resolvePi()).rejects.toThrow('PI_VERSION');
  }
  process.env.PI_VERSION = '9.9.9';
  await expect(resolvePi()).rejects.toThrow(
    'Could not install requested Pi version',
  );
});

test('parallel conversations share an exact installation and version changes select a separate cache', async () => {
  process.env.PI_VERSION = '2.3.4';
  const [a, b] = await Promise.all([resolvePi(), resolvePi()]);
  expect(a).toBe(b);
  expect(a).toEndWith('/2.3.4/node_modules/.bin/pi');
  process.env.PI_VERSION = '2.3.5';
  expect(await resolvePi()).toEndWith('/2.3.5/node_modules/.bin/pi');
  process.env.PI_VERSION = '2.3.4';
  expect(await resolvePi()).toBe(a);
  expect(
    readFileSync(join(root, 'installs'), 'utf8').trim().split('\n'),
  ).toEqual([
    '@earendil-works/pi-coding-agent@2.3.4',
    '@earendil-works/pi-coding-agent@2.3.5',
  ]);
});
