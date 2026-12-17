import options from './cli-option-values.json';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const values = new Set(options.claude);
const optionalValues = new Set(options.claudeOptional);
const multipleValues = new Set(options.claudeMultiple);
const commands = new Set(['auth', 'mcp', 'plugin', 'plugins', 'install', 'update', 'upgrade', 'doctor', 'setup-token', 'agents', 'attach', 'logs', 'stop', 'kill', 'rm', 'respawn', 'remote-control', 'rc', 'gateway', 'import', 'project', 'ultrareview', 'auto-mode', 'daemon', 'self-hosted-runner']);
const noninteractive = /^(?:--help|-h|--version|-v|-V|--print|-p|--output-format|--input-format|--json|--json-schema|--sdk-url|--safe-mode|--remote|--teleport|--cloud|--remote-control|--oss|--bg|--background|--desktop|--environment|--init-only|--exec|--permission-prompts|--permission-prompt-tool|--include-hook-events|--include-partial-messages|--forward-subagent-text|--replay-user-messages|--no-session-persistence)(?:=|$)/;
type Argument = { index: number; inline: boolean };
export type CliCommandKind = 'interactive-work' | 'noninteractive-work' | 'administrative';

export function parseClaudeArguments(args: string[]) {
  let settings: Argument | null = null, resume: (Argument & { id: string }) | null = null;
  let forks = 0, resumes = 0, interactive = true, resumable = true, positional = false, administrative = false;
  const command: string[] = [];
  let newSessionId: string | null | undefined, local = true;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') break;
    if (arg === '--session-id' || arg.startsWith('--session-id=')) {
      const value = arg === '--session-id' ? args[++i] ?? '' : arg.slice('--session-id='.length);
      newSessionId = newSessionId === undefined && uuid.test(value) ? value.toLowerCase() : null;
      continue;
    }
    if (/^(?:--no-session-persistence|--remote)(?:=|$)/.test(arg)) local = false;
    if (arg === '--fork-session') { forks++; continue; }
    if (noninteractive.test(arg) || /^-p[^-]/.test(arg)) interactive = false;
    if (/^(?:--help|-h|--version|-v|-V|--init-only)(?:=|$)/.test(arg)) administrative = true;
    if (/^(?:--help|-h|--version|-v|-V|--continue|-c|--teleport|--cloud|--remote-control|--sdk-url|--from-pr|--bg|--background|--desktop|--environment)(?:=|$)/.test(arg)) resumable = false;
    if (arg === '--settings') { settings = { index: ++i, inline: false }; continue; }
    if (arg.startsWith('--settings=')) { settings = { index: i, inline: true }; continue; }
    if (values.has(arg)) { i++; continue; }
    if (optionalValues.has(arg)) { if (args[i + 1] && !args[i + 1].startsWith('-')) i++; continue; }
    if (multipleValues.has(arg.split('=', 1)[0])) { while (i + 1 < args.length && !args[i + 1].startsWith('-')) i++; continue; }
    if (arg === '--resume' || arg === '-r') {
      resumes++;
      const value = args[i + 1] ?? '';
      resume = uuid.test(value) ? { id: value.toLowerCase(), index: i + 1, inline: false } : null;
      if (value && !value.startsWith('-')) i++;
    } else if (/^(?:--resume=|-r=?)/.test(arg)) {
      resumes++;
      const value = arg.replace(/^(?:--resume=|-r=?)/, '');
      resume = uuid.test(value) ? { id: value.toLowerCase(), index: i, inline: true } : null;
    } else if (!arg.startsWith('-')) {
      if (command.length < 2) command.push(arg);
      if (!positional && commands.has(arg)) { interactive = false; resumable = false; administrative = true; }
      positional = true;
    }
  }
  const kind: CliCommandKind = administrative ? 'administrative' : interactive ? 'interactive-work' : 'noninteractive-work';
  const forkSession = forks > 0;
  const fresh = resumes === 0 && forks === 0;
  const namedFork = forks === 1 && resumes === 1 && resume !== null && resume.id !== newSessionId;
  if (!local || !resumable || administrative || !(fresh || namedFork)) newSessionId = null;
  return { settings, forkSession, newSessionId: newSessionId ?? null, resume: resumable ? resume : null, interactive: kind === 'interactive-work', kind, command };
}

export const claudeChangesLogin = (args: string[]) => { const [command, action] = parseClaudeArguments(args).command; return command === 'auth' && (action === 'login' || action === 'logout'); };

export const claudeSettingsArgument = (args: string[]) => parseClaudeArguments(args).settings;
export const claudeResumeArgument = (args: string[]) => parseClaudeArguments(args).resume;
