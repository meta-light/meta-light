import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Runs a command with Doppler secrets (project carpcap, config `DOPPLER_CONFIG` or `dev`) when the repo's Doppler
 * config dir exists, else as is, with `.env` as the only source.
 *   bun scripts/with-secrets.ts bun src/main.ts
 */

const cmd = process.argv.slice(2);
if (!cmd.length) throw new Error('usage: with-secrets.ts <command> [args...]');

const dir = process.env.META_LIGHT_DOPPLER_CONFIG_DIR ?? join(homedir(), '.doppler-meta-light');
const doppler = Bun.which('doppler') && existsSync(dir);
const argv = doppler
  ? ['doppler', '--config-dir', dir, 'run', '--project', 'carpcap', '--config', process.env.DOPPLER_CONFIG ?? 'dev', '--', ...cmd]
  : cmd;

const child = Bun.spawn(argv, { stdio: ['inherit', 'inherit', 'inherit'] });
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => child.kill(sig));
process.exit(await child.exited);
