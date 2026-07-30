import { describe, it, expect } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

describe('cli help', () => {
  it('prints usage and exits zero with no credentials present', async () => {
    // Strip every credential-shaped env var so this genuinely proves `help`
    // needs none of them — a passing test in an authenticated shell would not.
    const env = { ...process.env };
    delete env['APOLLO_COOKIE'];
    delete env['APOLLO_CSRF_TOKEN'];
    delete env['HARVEST_API_KEY'];
    delete env['AZURE_OPENAI_API_KEY'];

    const { stdout } = await execFileAsync('npx', ['tsx', 'src/cli/main.ts', 'help'], {
      cwd: process.cwd(),
      env,
    });

    expect(stdout).toContain('graphld');
    expect(stdout).toContain('lookup');
  }, 30000);
});
