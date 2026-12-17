import { afterEach, beforeEach, expect, test } from 'bun:test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { writeMcpConfig } from '../config/mcp-config-writer';
import { RuntimeConfigController } from '../runtime-config/runtime-config.controller';
import { StrategyRegistryService } from './strategy-registry.service';
import type { AuthConnection } from './strategy.types';
import { PiStrategy } from './pi.strategy';

const env = { ...process.env };
let root: string;
let registry: StrategyRegistryService;
const data = (id: string) => ({
  getConversationDataDir: () => join(root, id),
  getDefaultConversationDataDir: () => join(root, 'shared'),
  getConversationId: () => id,
});
const strategy = (id = 'a') => registry.resolveStrategy(data(id)) as PiStrategy;
const model = 'openrouter/openai/slug:free';
const read = (file: string) => readFileSync(join(root, file), 'utf8');
const noop = () => undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fibe-pi-'));
  process.env = {
    HOME: root,
    PATH: root + ':' + env.PATH,
    SESSION_DIR: root,
    AGENT_PROVIDER: 'pi',
  };
  registry = new StrategyRegistryService(data('default') as never);
  writeFileSync(
    join(root, 'pi'),
    `#!/usr/bin/env bun
const fs=require('node:fs');
const output = data=>console.log(JSON.stringify(data));
const file=process.argv[process.argv.indexOf('--session')+1];
const header=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{type:'session',id:crypto.randomUUID(),cwd:process.cwd()};
const emit=(type,extra={})=>output({type,...extra});
const message=(stopReason,body)=>emit('message_end',{message:{role:'assistant',provider:'openrouter',stopReason,
  errorMessage:'429 Bearer secret-test',content:[{type:'text',text:body}],usage:{input:3,output:2,cacheRead:1,cost:{total:0.03}}}});
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const cmd=JSON.parse(line);
 const reply=data=>output({id:cmd.id,type:'response',success:true,data});
 fs.appendFileSync(process.env.HOME+'/rpc',JSON.stringify({...cmd,pid:process.pid,conversation:process.env.FIBE_CHAT_CONVERSATION_ID})+'\\n');
 switch(cmd.type){
 case 'get_state': return reply({sessionFile:file,sessionId:header.id});
 case 'get_available_thinking_levels': return reply({levels:['off','low','high']});
 case 'prompt': {
   const input=cmd.message;
   if(input==='handled') return reply({disposition:'handled'});
   if(input==='denied') return output({type:'response',success:false,id:cmd.id,error:'401 API key private-secret'});
   if(input==='crash') return process.exit(1);
   if(input!=='fast') reply({disposition:'started'});
   if(input==='malformed') return console.log('broken');
   emit('message_start',{message:{role:'assistant'}});
   emit('message_update',{assistantMessageEvent:{type:'thinking_delta',delta:'reason'}});
   emit('message_update',{assistantMessageEvent:{type:'text_delta',delta:'hel'}});
   if(input==='hang') return;
   if(input==='retry'){
     message('error','hel');
     emit('agent_end',{willRetry:true});
     emit('message_start',{message:{role:'assistant'}});
   }
   if(input==='error') message('error','hel');
   else if(input==='empty') message('stop','');
   else if(input==='partial') message('length','hel');
   else {
     fs.writeFileSync(file,JSON.stringify(header));
     message('stop',input==='retry'?'lo':'hello');
   }
   emit('agent_end',{willRetry:false});
   emit('agent_settled',{aborted:input==='aborted'});
   if(input==='fast') reply({disposition:'started'});
   break;
 }
 case 'abort': emit('agent_settled',{aborted:true});reply({});break;
 default: reply({});
 }
});
`,
    { mode: 0o700 },
  );
});
afterEach(async () => {
  await registry.onModuleDestroy();
  process.env = { ...env };
  rmSync(root, { recursive: true, force: true });
});

test('Pi advertises session actions only and rejects unsupported structured output before spawning', async () => {
  expect(new RuntimeConfigController(registry).getConfig()).toMatchObject({
    agentProviderLabel: 'Pi',
    structuredOutput: false,
    sessionActions: true,
    questionForms: true,
  });
  await expect(
    strategy().executePromptStreaming('test', model, noop, {}, undefined, {
      responseFormat: { type: 'json_schema', schema: { type: 'object' } },
    }),
  ).rejects.toThrow('does not support responseFormat');
  expect(existsSync(join(root, 'rpc'))).toBe(false);
});

test('API key login escapes Pi expressions, scopes credentials, respects cancellation and logout', async () => {
  const pi = strategy();
  const events: string[] = [];
  const conn = {
    sendAuthManualToken: () => events.push('prompt'),
    sendAuthSuccess: () => events.push('ok'),
  } as AuthConnection;
  pi.executeAuth(conn);
  await Promise.resolve();
  pi.submitAuthCode('!echo $HOME');
  expect(events).toEqual(['prompt', 'ok']);
  expect(JSON.parse(read('auth.json'))).toEqual({
    openrouter: { type: 'api_key', key: '$!echo $$HOME' },
  });
  expect(statSync(join(root, 'auth.json')).mode & 0o777).toBe(0o600);
  expect(await strategy().checkAuthStatus()).toBe(true);
  pi.clearCredentials();
  expect(await pi.checkAuthStatus()).toBe(false);
  pi.executeAuth(conn);
  pi.cancelAuth();
  pi.submitAuthCode('ignored');
  expect(existsSync(join(root, 'auth.json'))).toBe(false);
  for (const key of [
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
    'OPENROUTER_API_KEY',
    'GEMINI_API_KEY',
  ]) {
    process.env[key] = 'fixture';
    expect(await pi.checkAuthStatus()).toBe(true);
    delete process.env[key];
  }
});

test('MCP scopes local tools at spawn, preserves literal keys and removes revoked builtins', () => {
  writeFileSync(
    join(root, 'mcp.json'),
    JSON.stringify({
      mcpServers: { github: { command: 'old' }, other: { command: 'keep' } },
    }),
  );
  process.env.MCP_CONFIG_JSON = JSON.stringify({
    mcpServers: {
      remote: {
        serverUrl: 'http://localhost/mcp',
        bearerTokenEnvVar: 'FIBE_TOKEN',
        headers: { Custom: '!test $X' },
      },
      stdio: { command: 'tool', env: { KEY: '!test $KEY' } },
    },
  });
  writeMcpConfig({
    'fibe-local': { command: 'node', env: { CONVERSATION_ID: 'old' } },
  });
  const servers = JSON.parse(read('mcp.json')).mcpServers;
  expect(servers.github).toBeUndefined();
  expect(servers.other.command).toBe('keep');
  expect(servers.stdio.env.KEY).toBe('$!test $$KEY');
  expect(servers.remote.headers).toEqual({
    Authorization: 'Bearer $FIBE_TOKEN',
    Custom: '$!test $$X',
  });
  expect(servers['fibe-local']).toMatchObject({
    timeout: 310,
    exposure: 'direct',
    env: {
      CONVERSATION_ID: '$FIBE_CHAT_CONVERSATION_ID',
      FIBE_CHAT_CONVERSATION_ID: '$FIBE_CHAT_CONVERSATION_ID',
    },
  });
  expect(statSync(join(root, 'mcp.json')).mode & 0o777).toBe(0o600);
});

test('parallel sessions share only the workspace and reuse their own warm process across connections', async () => {
  const a = strategy(),
    b = strategy('b');
  expect(a.getWorkingDir()).toBe(b.getWorkingDir());
  await Promise.all([
    a.executePromptStreaming('a', model, noop),
    b.executePromptStreaming('b', model, noop),
  ]);
  a.interruptAgent();
  await strategy().executePromptStreaming('fast', model, noop, {}, undefined, {
    effort: 'max',
  });
  writeFileSync(join(root, 'auth.json'), '{}');
  await strategy().executePromptStreaming('rotated', model, noop);
  const logs = read('rpc')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const prompts = logs.filter(
    (row) => row.type === 'prompt' && row.conversation === 'a',
  );
  expect(prompts).toHaveLength(3);
  expect(prompts[1].pid).toBe(prompts[0].pid);
  expect(prompts[2].pid).not.toBe(prompts[0].pid);
  expect(logs.find((row) => row.conversation === 'b').pid).not.toBe(
    prompts[0].pid,
  );
  expect(logs.find((row) => row.type === 'set_model')).toMatchObject({
    provider: 'openrouter',
    modelId: 'openai/slug:free',
  });
  expect(logs.find((row) => row.type === 'set_thinking_level').level).toBe(
    'high',
  );
  expect(read('a/.pi-session.jsonl')).not.toBe(read('b/.pi-session.jsonl'));
});

test('reasoning, retries, usage and repeated snapshots survive the full turn', async () => {
  const chunks: string[] = [];
  const steps: string[] = [];
  const usage: unknown[] = [];
  await strategy().executePromptStreaming(
    'retry',
    model,
    (t) => chunks.push(t),
    {
      onReasoningStart: () => steps.push('start'),
      onReasoningChunk: (t) => steps.push(t),
      onReasoningEnd: () => steps.push('end'),
      onProviderUsage: (s) => usage.push(s),
    },
  );
  expect(steps).toEqual(['start', 'reason', 'end']);
  expect(chunks.join('')).toBe('hello');
  expect(usage).toMatchObject([
    {
      provider: 'pi',
      subprovider: 'openrouter',
      session_usage: {
        input_tokens: 6,
        output_tokens: 4,
        cached_input_tokens: 2,
        total_cost_usd: 0.06,
      },
    },
  ]);
});

test('a queued steer does not interrupt or duplicate the Fibe queue, explicit interrupt clears and aborts', async () => {
  const pi = strategy();
  await expect(
    pi.executePromptStreaming('hang', model, () => {
      expect(pi.steerAgent('later', false)).toBe('queued');
      pi.interruptAgent();
    }),
  ).rejects.toThrow('INTERRUPTED');
  expect(read('rpc')).toContain('clear_queue');
  expect(read('rpc')).toContain('"abort"');
  await pi.executePromptStreaming('later', model, noop);
  expect(read('rpc').match(/later/g)).toHaveLength(1);
});

for (const [prompt, reason] of [
  ['error', 'quota'],
  ['denied', 'authentication'],
  ['partial', 'complete response'],
  ['empty', 'complete response'],
  ['aborted', 'INTERRUPTED'],
  ['handled', 'did not start'],
  ['crash', 'exited'],
  ['malformed', 'Invalid Pi event'],
  ['hang', 'timed out'],
]) {
  test('Pi fails safely on ' + prompt, async () => {
    process.env.PI_TURN_TIMEOUT_MS = '500';
    const error = await strategy()
      .executePromptStreaming(prompt, model, noop)
      .catch((e: Error) => e.message);
    expect(error).toContain(reason);
    expect(error).not.toContain('secret');
    if (prompt === 'hang') {
      const commands = read('rpc')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line).type);
      expect(commands.slice(-2)).toEqual(['clear_queue', 'abort']);
    }
  });
}

test('rejects native state from a different working directory before starting Pi', async () => {
  const pi = strategy();
  await pi.executePromptStreaming('message', model, noop);
  writeFileSync(
    join(root, 'a', '.pi-session.jsonl'),
    JSON.stringify({ type: 'session', id: 'foreign', cwd: root }),
  );
  expect(pi.hasNativeSessionSupport()).toBe(false);
  await expect(
    pi.executePromptStreaming('sensitive', model, noop),
  ).rejects.toThrow('different workspace');
  expect(read('rpc')).not.toContain('sensitive');
});

test('missing PATH executable fails explicitly, without waiting for the RPC deadline', async () => {
  rmSync(join(root, 'pi'));
  process.env.PATH = root;
  await expect(
    strategy().executePromptStreaming('message', model, noop),
  ).rejects.toThrow('Could not launch Pi');
});
