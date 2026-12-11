import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { smokeReleaseImage } from './release-image-smoke.mjs';

test('reply-link image smoke boots the guarded provider using the actual runtime YAML path', async () => {
  const calls = [];
  let settings;
  const commands = {
    async run(_command, args) {
      calls.push(args);
      if (args[0] === 'cp' && args[2] === 'container:/app/fibe.yml') settings = await readFile(args[1], 'utf8');
    },
    async captureText(_command, args) {
      calls.push(args);
      return args[0] === 'create' ? 'container' : '';
    },
  };
  await smokeReleaseImage('image@sha256:fixture', 'linux/arm64', '1.2.3', 'openai_codex', commands);
  assert.ok(calls.some(args => args[0] === 'cp' && args[2] === 'container:/tmp/fibe-image-smoke'));
  assert.match(settings, /agentProvider: "openai_codex"/);
  const probe = calls.find(args => args[0] === 'exec').at(-1);
  assert.match(probe, /runtime\.agentProvider !== "openai_codex"/);
  assert.match(probe, /unauthenticated\.status !== 401/);
  assert.match(probe, /!history\.ok/);
});
