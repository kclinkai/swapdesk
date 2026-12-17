import { claudeRelaunch } from './claude-relaunch';
import { execCli } from './runtime';
import { join } from 'node:path';

try {
  const [context, ...command] = process.argv.slice(2);
  const launch = claudeRelaunch(context, command, process.env);
  execCli(launch.binary, launch.args.slice(1), launch.env, join(__dirname, 'claude-relaunch.cjs'));
} catch (error) {
  process.stderr.write(`SwapDesk: ${(error as Error).message}\n`); process.exitCode = 1;
}
