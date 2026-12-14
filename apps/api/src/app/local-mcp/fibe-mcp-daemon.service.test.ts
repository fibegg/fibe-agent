import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildStreamableHttpDaemonArgs,
  extractStdioFibeMcpEntry,
  FibeMcpDaemonService,
} from './fibe-mcp-daemon.service';
import {
  setManagedFibeMcpOverride,
  writeMcpConfig,
} from '../config/mcp-config-writer';

describe('FibeMcpDaemonService', () => {
  const originalEnv = { ...process.env };
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'fibe-mcp-daemon-test-'));
    process.env.HOME = tempDir;
    process.env.DATA_DIR = tempDir;
    setManagedFibeMcpOverride(null);
  });

  afterEach(() => {
    setManagedFibeMcpOverride(null);
    process.env = { ...originalEnv };
    rmSync(tempDir, { recursive: true, force: true });
  });

  test('extractStdioFibeMcpEntry detects built-in fibe mcp serve stdio entries only', () => {
    const valid = extractStdioFibeMcpEntry(
      JSON.stringify({
        mcpServers: {
          fibe: {
            command: 'fibe',
            args: ['mcp', 'serve', '--tools', 'agent', '--yolo'],
            env: { FIBE_API_KEY: 'k', FIBE_DOMAIN: 'https://fibe.test' },
          },
        },
      }),
    );
    expect(valid?.command).toBe('fibe');

    expect(
      extractStdioFibeMcpEntry(
        JSON.stringify({
          mcpServers: {
            fibe: { serverUrl: 'http://127.0.0.1:9999/mcp' },
          },
        }),
      ),
    ).toBeNull();

    expect(
      extractStdioFibeMcpEntry(
        JSON.stringify({
          mcpServers: {
            other: { command: 'fibe', args: ['mcp', 'serve'] },
          },
        }),
      ),
    ).toBeNull();
  });

  test('buildStreamableHttpDaemonArgs strips conflicting flags and appends loopback streamable HTTP flags', () => {
    expect(
      buildStreamableHttpDaemonArgs(
        ['mcp', 'serve', '--tools', 'agent', '--yolo', '--http', ':8080', '--streamable'],
        '127.0.0.1:0',
      ),
    ).toEqual([
      'mcp',
      'serve',
      '--tools',
      'agent',
      '--yolo',
      '--http',
      '127.0.0.1:0',
      '--streamable',
      '--allow-local-access',
    ]);
  });

  test('spawns daemon, captures bound URL, overrides provider configs natively, and cleans up on stop', async () => {
    const fakeBinDir = join(tempDir, 'bin');
    const fakeFibe = join(fakeBinDir, 'fibe');
    const argsLog = join(tempDir, 'args.txt');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(fakeBinDir, { recursive: true });
    writeFileSync(
      fakeFibe,
      `#!/bin/sh
echo "$@" > "${argsLog}"
echo "fibe-mcp listening on http://127.0.0.1:43210/mcp" >&2
sleep 30
`,
    );
    chmodSync(fakeFibe, 0o755);

    process.env.MCP_CONFIG_JSON = JSON.stringify({
      mcpServers: {
        fibe: {
          command: fakeFibe,
          args: ['mcp', 'serve', '--tools', 'agent', '--yolo'],
          env: { FIBE_API_KEY: 'pk_test', FIBE_DOMAIN: 'https://fibe.test' },
        },
      },
    });

    const daemon = new FibeMcpDaemonService();
    try {
      const url = await daemon.ensureStarted({ force: true, startupTimeoutMs: 3000 });
      expect(url).toBe('http://127.0.0.1:43210/mcp');
      expect(readFileSync(argsLog, 'utf8')).toContain('--http 127.0.0.1:0 --streamable --allow-local-access');

      // Claude Code gets native { type: "http", url }
      process.env.AGENT_PROVIDER = 'claude-code';
      writeMcpConfig();
      const claudeSettings = JSON.parse(
        readFileSync(join(tempDir, '.claude', 'settings.json'), 'utf8'),
      );
      expect(claudeSettings.mcpServers.fibe).toEqual({
        type: 'http',
        url: 'http://127.0.0.1:43210/mcp',
      });

      // Gemini gets native { httpUrl }
      process.env.AGENT_PROVIDER = 'gemini';
      writeMcpConfig();
      const geminiSettings = JSON.parse(
        readFileSync(join(tempDir, '.gemini', 'settings.json'), 'utf8'),
      );
      expect(geminiSettings.mcpServers.fibe).toEqual({
        httpUrl: 'http://127.0.0.1:43210/mcp',
      });

      // Cursor gets native { url }
      process.env.AGENT_PROVIDER = 'cursor';
      writeMcpConfig();
      const cursorSettings = JSON.parse(
        readFileSync(join(tempDir, '.cursor', 'mcp.json'), 'utf8'),
      );
      expect(cursorSettings.mcpServers.fibe).toEqual({
        url: 'http://127.0.0.1:43210/mcp',
      });

      // Codex gets native TOML url = ...
      process.env.AGENT_PROVIDER = 'openai-codex';
      writeMcpConfig();
      const codexToml = readFileSync(join(tempDir, '.codex', 'config.toml'), 'utf8');
      expect(codexToml).toContain('url = "http://127.0.0.1:43210/mcp"');

      // OpenCode gets native type: "remote"
      process.env.AGENT_PROVIDER = 'opencode';
      delete process.env.OPENCODE_CONFIG_CONTENT;
      writeMcpConfig();
      const opencodeConfig = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? '{}');
      expect(opencodeConfig.mcp.fibe).toEqual({
        type: 'remote',
        enabled: true,
        url: 'http://127.0.0.1:43210/mcp',
      });
    } finally {
      daemon.stop();
    }

    // After stop, override is cleared and writeMcpConfig reverts to stdio.
    process.env.AGENT_PROVIDER = 'gemini';
    writeMcpConfig();
    const afterStop = JSON.parse(
      readFileSync(join(tempDir, '.gemini', 'settings.json'), 'utf8'),
    );
    expect(afterStop.mcpServers.fibe.command).toBe(fakeFibe);
  });

  test('falls back cleanly to stdio when fibe exits before listening', async () => {
    const fakeFibe = join(tempDir, 'fibe');
    writeFileSync(fakeFibe, '#!/bin/sh\nexit 1\n');
    chmodSync(fakeFibe, 0o755);

    process.env.MCP_CONFIG_JSON = JSON.stringify({
      mcpServers: {
        fibe: {
          command: fakeFibe,
          args: ['mcp', 'serve', '--tools', 'agent', '--yolo'],
        },
      },
    });

    const daemon = new FibeMcpDaemonService();
    const url = await daemon.ensureStarted({ force: true, startupTimeoutMs: 2000 });
    expect(url).toBeNull();
    expect(daemon.url).toBeNull();
  });
});
