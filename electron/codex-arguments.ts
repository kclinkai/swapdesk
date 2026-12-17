import options from './cli-option-values.json';
import { parse } from 'smol-toml';
import type { CliCommandKind } from './claude-arguments';

const valueOptions = new Set(options.codex);
const execResumeValues = new Set([...options.codex, ...options.codexExec]);
const execValues = new Set([...execResumeValues, ...options.codexExecOnly]);
export type CodexArgument = { kind: 'option'; name: string; value?: string } | { kind: 'positional'; value: string; literal: boolean };

export function codexArguments(args: string[]): CodexArgument[] {
  const tokens: CodexArgument[] = [];
  let literal = false, command: string | undefined, subcommand: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (!literal && arg === '--') { literal = true; continue; }
    if (literal || !arg.startsWith('-')) {
      if (command === undefined) command = arg;
      else subcommand ??= arg;
      tokens.push({ kind: 'positional', value: arg, literal }); continue;
    }
    const values = command === 'exec' || command === 'e'
      ? (subcommand === 'resume' ? execResumeValues : execValues) : valueOptions;
    if (values.has(arg)) { tokens.push({ kind: 'option', name: arg, value: args[++index] }); continue; }
    if (arg.startsWith('--') && arg.includes('=')) {
      const equals = arg.indexOf('='); tokens.push({ kind: 'option', name: arg.slice(0, equals), value: arg.slice(equals + 1) }); continue;
    }
    const short = arg.slice(0, 2);
    if (values.has(short) && arg.length > 2) {
      tokens.push({ kind: 'option', name: short, value: arg.slice(arg[2] === '=' ? 3 : 2) }); continue;
    }
    tokens.push({ kind: 'option', name: arg });
  }
  return tokens;
}

export function codexCommandKind(args: string[]): CliCommandKind {
  const tokens = codexArguments(args);
  if (tokens.some(token => token.kind === 'option' && /^(--help|--version|-h|-V)$/.test(token.name))) return 'administrative';
  const first = tokens.find(token => token.kind === 'positional' && !token.literal);
  if (first?.kind === 'positional') {
    if (['exec', 'e', 'review'].includes(first.value)) return 'noninteractive-work';
    if (['login', 'logout', 'mcp', 'mcp-server', 'app-server', 'app', 'completion', 'sandbox', 'debug', 'apply', 'a', 'cloud', 'features', 'doctor', 'help'].includes(first.value)) return 'administrative';
  }
  return tokens.some(token => token.kind === 'option' && /^(--print|--output-format|--input-format|--json|--sdk-url|--safe-mode|--remote|--oss)$/.test(token.name)) ? 'noninteractive-work' : 'interactive-work';
}

export function codexChangesLogin(args: string[]) {
  const [command, action] = codexArguments(args).flatMap(token => token.kind === 'positional' && !token.literal ? [token.value] : []);
  return command === 'logout' || command === 'login' && action !== 'status';
}

export function codexConfigValues(args: string[]) {
  return codexArguments(args).flatMap(token => {
    if (token.kind !== 'option' || !['-c', '--config'].includes(token.name)) return [];
    if (!token.value) throw new Error('Codex 설정 옵션에 값이 필요합니다. 기존 상태는 변경하지 않았습니다.');
    return [token.value];
  });
}

export function codexConfigOverrides(args: string[]) {
  return codexConfigValues(args).map(value => {
    const equals = value.indexOf('=');
    if (equals < 1) throw new Error('Codex 설정 옵션의 키와 값을 확인하세요. 기존 상태는 변경하지 않았습니다.');
    let key: string[];
    try {
      let node: unknown = parse(`${value.slice(0, equals).trim()} = 0`);
      key = [];
      while (node && typeof node === 'object' && !Array.isArray(node)) {
        const entries = Object.entries(node);
        if (entries.length !== 1) throw new Error();
        key.push(entries[0][0]); node = entries[0][1];
      }
      if (!key.length || node !== 0) throw new Error();
    } catch { throw new Error('Codex 설정 옵션의 키를 확인하세요. 기존 상태는 변경하지 않았습니다.'); }
    return { key, value: value.slice(equals + 1) };
  });
}
