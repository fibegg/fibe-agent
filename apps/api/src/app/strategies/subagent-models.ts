import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Options } from '@anthropic-ai/claude-agent-sdk';

// A single provider runs in each Agent. Only accept native role names and
// model identifiers, never arbitrary configuration paths, TOML or CLI flags.
const reserved = new Set([
  'constructor',
  'prototype',
  'enabled',
  'max_threads',
  'max_concurrent_threads_per_session',
  'max_depth',
  'job_max_runtime_seconds',
  'default_subagent_model',
  'default_subagent_reasoning_effort',
  'interrupt_message',
  'nickname_candidates',
]);

export function subagentModels(
  raw = process.env.SUBAGENT_MODELS,
): Map<string, string> {
  const models = new Map<string, string>();
  if (!raw) return models;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return models;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    return models;
  for (const [role, model] of Object.entries(parsed)) {
    if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(role) || reserved.has(role))
      continue;
    if (
      typeof model !== 'string' ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_.:/@+-]{0,199}$/.test(model)
    )
      continue;
    models.set(role, model);
    if (models.size === 32) break;
  }
  return models;
}

// Preserve existing agent definitions (tools, system prompt and permissions).
// A permission callback alone would miss calls already allowed by Claude.
export function claudeRoleHooks(
  models: Map<string, string>,
): Pick<Options, 'hooks'> {
  if (!models.size) return {};
  return {
    hooks: {
      PreToolUse: [
        {
          matcher: '^(Agent|Task)$',
          hooks: [
            async (event) => {
              if (
                event.hook_event_name !== 'PreToolUse' ||
                !['Agent', 'Task'].includes(event.tool_name)
              )
                return {};
              const input = event.tool_input;
              if (
                !input ||
                typeof input !== 'object' ||
                !('subagent_type' in input) ||
                typeof input.subagent_type !== 'string'
              )
                return {};
              const model = models.get(input.subagent_type);
              if (!model) return {};
              return {
                hookSpecificOutput: {
                  hookEventName: 'PreToolUse',
                  updatedInput: { ...input, model },
                },
              };
            },
          ],
        },
      ],
    },
  };
}

export function opencodeRoles(models: Map<string, string>) {
  const roles = [...models].filter(
    ([role, model]) =>
      !['build', 'plan', 'compaction', 'summary', 'title'].includes(role) &&
      /^[^/]+\/.+/.test(model),
  );
  return Object.fromEntries(
    roles.map(([role, model]) => [role, { mode: 'subagent', model }]),
  );
}

// Codex accepts a TOML layer per role. Keep it private and out of the
// workspace and shared CODEX_HOME, including for concurrent sessions.
let directory: string | undefined;
const layers = new Map<string, string>();
export function codexRoleArgs(models = subagentModels()): string[] {
  const args: string[] = [];
  if (!models.size) return args;
  try {
    if (!directory) {
      const root = mkdtempSync(join(tmpdir(), 'fibe-codex-roles-'));
      process.once('exit', () =>
        rmSync(root, { recursive: true, force: true }),
      );
      directory = root;
    }
    for (const [role, model] of models) {
      let file = layers.get(model);
      if (!file) {
        file = join(directory, layers.size + '.toml');
        writeFileSync(file, 'model = ' + JSON.stringify(model) + '\n', {
          mode: 0o600,
          flag: 'wx',
        });
        layers.set(model, file);
      }
      args.push(
        '-c',
        'agents.' + role + '.config_file=' + JSON.stringify(file),
      );
    }
  } catch {
    // An unavailable temporary directory must not prevent a normal turn.
    return [];
  }
  return args;
}
