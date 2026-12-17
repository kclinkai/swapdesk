import { formatStatusline } from './statusline-format';
import { statuslineTheme } from './terminal-colors';

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { if (input.length < 2_000_000) input += chunk; });
process.stdin.on('end', () => {
  let data: unknown = {};
  try { data = JSON.parse(input); } catch { /* A missing update must not fabricate quota. */ }
  const label = Buffer.from(process.argv[2] ?? '', 'base64').toString('utf8');
  process.stdout.write(`${formatStatusline(data, label, Date.now(), statuslineTheme())}\n`);
});
