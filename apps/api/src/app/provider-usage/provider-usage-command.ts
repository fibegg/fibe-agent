import { execFile } from 'node:child_process';
import type { ExecFileOptions } from 'node:child_process';

export function readUsageCommand(
  command: string,
  args: string[],
  options: ExecFileOptions,
  timeout: number,
): Promise<unknown> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { ...options, timeout, killSignal: 'SIGKILL', maxBuffer: 256 * 1024 },
      (error, stdout) => {
        // Some authentication commands use a nonzero exit code for a valid logged-out status.
        if (error?.killed || error?.code === 'ENOENT') return resolve(null);
        try {
          const output = stdout.toString();
          resolve(
            JSON.parse(
              output.slice(output.indexOf('{'), output.lastIndexOf('}') + 1),
            ),
          );
        } catch {
          resolve(null);
        }
      },
    );
  });
}
