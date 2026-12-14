import { expect, test } from 'bun:test';
import { readFileSync, statSync } from 'node:fs';
import {
  subagentModels,
  claudeRoleHooks,
  codexRoleArgs,
  opencodeRoles,
} from './subagent-models';
import { ClaudeTasks } from './claude-tasks';

test('unconfigured or malformed role maps leave all provider defaults untouched', () => {
  for (const raw of [
    '',
    'null',
    '[1]',
    'false',
    'no json',
    '{"constructor":"bad","__proto__":"bad","a.b":"bad","enabled":"bad","max_depth":"bad","worker":"--config","review":"a\\nb"}',
  ]) {
    const models = subagentModels(raw);
    expect(models.size).toBe(0);
    expect(claudeRoleHooks(models)).toEqual({});
    expect(codexRoleArgs(models)).toEqual([]);
    expect(opencodeRoles(models)).toEqual({});
  }
});

test('Codex roles use private model-only layers and never mutate top-level config', () => {
  const models = subagentModels(
    '{"explorer":"gpt-5.4-mini","worker":"gpt-5.4"}',
  );
  const args = codexRoleArgs(models);
  expect(args).toEqual(codexRoleArgs(models));
  expect(args.filter((x) => x === '-c')).toHaveLength(2);
  for (const [role, model] of models) {
    const key = 'agents.' + role + '.config_file=';
    const file = JSON.parse(
      args.find((x) => x.startsWith(key))?.slice(key.length) ?? 'null',
    );
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, 'utf8')).toBe('model = "' + model + '"\n');
  }
});

test('Claude tasks ignore failures and unrelated results and handle out-of-order completion', () => {
  const tasks = new ClaudeTasks();
  tasks.start('a', 'TaskCreate', { subject: 'First' });
  tasks.start('b', 'TaskCreate', { subject: 'Second' });
  expect(
    tasks.finish('b', false, null, 'Task #2 created successfully'),
  ).toEqual([{ content: 'Second', status: 'pending' }]);
  expect(tasks.finish('a', true, null, 'Task #1 created')).toBeUndefined();
  expect(tasks.finish('a', false, null, 'Task #1 created')).toBeUndefined();
  tasks.start('list', 'TaskList', {});
  expect(
    tasks.finish(
      'list',
      false,
      { tasks: [{ id: '2', subject: 'New title', status: 'in_progress' }] },
      null,
    ),
  ).toEqual([{ content: 'New title', status: 'in_progress' }]);
  tasks.start('u', 'TaskUpdate', { taskId: '2', status: 'deleted' });
  expect(tasks.finish('u', false, {}, null)).toEqual([]);
});
