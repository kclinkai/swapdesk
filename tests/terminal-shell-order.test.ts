import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as pty from 'node-pty';
import { TerminalIntegration } from '../electron/terminal-integration';
import { temporary } from './helpers';

const entry = resolve('dist-electron/launcher.cjs');
const files = { zsh: '.zshrc', bash: '.bashrc' } as const;
type Shell = keyof typeof files;

/** A home whose default CLIs and later-installed CLIs only print where they are. */
async function shellHome(t: TestContext, shell: Shell, before = '') {
  const home = realpathSync(temporary(t, () => terminal.shutdown()));
  const terminal: TerminalIntegration = new TerminalIntegration(home, join(home, '.swapdesk'), process.execPath, entry);
  for (const name of ['default', 'later']) {
    mkdirSync(join(home, name));
    for (const provider of ['claude', 'codex']) writeFileSync(join(home, name, provider), '#!/bin/sh\n', { mode: 0o700 });
  }
  const profile = join(home, files[shell]);
  if (before) writeFileSync(profile, before);
  await terminal.install(shell, {});
  const env = { HOME: home, ZDOTDIR: home, TERM: 'xterm-256color', PATH: `${join(home, 'default')}:/usr/bin:/bin` };
  return {
    home, terminal, profile, managed: join(terminal.bin, 'codex'), later: join(home, 'later/codex'),
    /** Runs commands in a shell that reads no input, as an editor does. */
    command(run: string, flags = ['-i', '-c']) {
      const result = spawnSync(`/bin/${shell}`, [...flags, run], { env, cwd: home, encoding: 'utf8' });
      return { status: result.status, output: result.stdout.trim().split('\n') };
    },
    /** Types commands into a new terminal window, one prompt each, and returns what they print. */
    async window(commands: string[], flags = ['-i']) {
      const output = join(home, 'output'); rmSync(output, { force: true });
      const child = pty.spawn(`/bin/${shell}`, flags, { cwd: home, env, cols: 200, rows: 24 });
      const closed = new Promise<void>(done => child.onExit(() => done()));
      let shown = ''; child.onData(data => { shown += data; });
      for (const command of commands) child.write(`{ ${command}; } >> output\r`);
      child.write('exit\r'); await closed;
      assert.ok(existsSync(output), shown);
      return { output: readFileSync(output, 'utf8').trim().split('\n'), shown };
    },
  };
}
const leftovers = { zsh: 'print -r -- "${precmd_functions[*]-}|${+functions[_swapdesk_path]}${+functions[_swapdesk_ready]}"', bash: 'echo "${PROMPT_COMMAND-}|$(declare -F _swapdesk_path)"' };

// The lines that installers add to the end of a shell file, and files that are read after it.
const later: Record<string, (home: string, shell: Shell) => string> = {
  nvm: home => {
    mkdirSync(join(home, '.nvm')); writeFileSync(join(home, '.nvm/nvm.sh'), 'nvm_auto() { export PATH="$HOME/later:$PATH"; }\nnvm_auto\n');
    return '\nexport NVM_DIR="$HOME/.nvm"\n[ -s "$NVM_DIR/nvm.sh" ] && \\. "$NVM_DIR/nvm.sh"  # This loads nvm\n';
  },
  pnpm: home => `\n# pnpm\nexport PNPM_HOME="${home}/later"\ncase ":$PATH:" in\n  *":$PNPM_HOME:"*) ;;\n  *) export PATH="$PNPM_HOME:$PATH" ;;\nesac\n# pnpm end\n`,
  conda: home => {
    writeFileSync(join(home, 'conda'), `#!/bin/sh\necho 'export PATH="${home}/later:$PATH"'\n`, { mode: 0o700 });
    return `# >>> conda initialize >>>\n__conda_setup="$('${home}/conda' 'shell.posix' 'hook' 2> /dev/null)"\nif [ $? -eq 0 ]; then\n    eval "$__conda_setup"\nfi\nunset __conda_setup\n# <<< conda initialize <<<\n`;
  },
  mise: (home, shell) => `_mise_hook() { [ -n "\${MISE_SHELL-}" ] || export MISE_SHELL=${shell} PATH="${home}/later:$PATH"; }\n${shell === 'zsh'
    ? 'precmd_functions=(_mise_hook ${precmd_functions[@]})' : 'PROMPT_COMMAND="_mise_hook${PROMPT_COMMAND:+;$PROMPT_COMMAND}"'}\n_mise_hook\n`,
  'a new PATH': home => `PATH=${home}/later:/usr/bin:/bin\n`,
};

for (const shell of ['zsh', 'bash'] as const) {
  for (const [name, lines] of Object.entries(later)) test(`${shell} runs the terminal account although ${name} changes PATH after the integration`, async t => {
    const { home, terminal, profile, managed, command, window } = await shellHome(t, shell);
    appendFileSync(profile, lines(home, shell));
    const { output } = await window(['command -v codex; command -v claude', leftovers[shell]]);
    const hook = name === 'mise' ? '_mise_hook' : '';
    assert.deepEqual(output, [managed, join(terminal.bin, 'claude'), hook + (shell === 'zsh' ? '|00' : '|')]);
    assert.deepEqual(command('command -v codex; type -a codex | grep -c later').output, [managed, '1']);
    assert.equal(command('exit 3').status, 3);
    const status = await terminal.refreshStatus();
    assert.equal(status.installed, true); assert.deepEqual(status.shells, [shell]);
  });

  test(`${shell} keeps the default CLI after a return to it, also in a window that is already open`, async t => {
    const { home, terminal, profile, managed, later, command, window } = await shellHome(t, shell);
    appendFileSync(profile, `export PATH="${home}/later:$PATH"\n`);
    assert.deepEqual((await window([`command -v codex; '${join(terminal.bin, 'swapdesk-native')}' --disable > /dev/null; . ./${files[shell]}`, 'command -v codex'])).output, [managed, later]);
    assert.deepEqual((await window(['command -v codex', leftovers[shell]])).output, [later, shell === 'zsh' ? '|00' : '|']);
    assert.deepEqual(command('command -v codex').output, [later]);
    await terminal.uninstall();
    assert.equal(readFileSync(profile, 'utf8'), `export PATH="${home}/later:$PATH"\n`);
  });

  test(`${shell} asks the helper once when nothing changes PATH, and keeps the hooks and options of the user`, async t => {
    const hooks = shell === 'zsh'
      ? { before: 'setopt no_unset ksh_arrays\nmine() { print -r -- "hook $?" >> "$HOME/hooks"; }\nprecmd_functions=(mine)\n', left: 'mine|00' }
      : { before: 'set -u\nmine() { echo "hook $?" >> "$HOME/hooks"; }\nPROMPT_COMMAND=(mine)\n', left: 'mine|' };
    const { home, terminal, profile, managed, command, window } = await shellHome(t, shell, hooks.before);
    const helper = join(terminal.bin, 'swapdesk-native'), calls = join(home, 'calls'), count = () => readFileSync(calls, 'utf8').trim().split('\n').length;
    writeFileSync(helper, `#!/bin/sh\necho "$@" >> '${calls}'\necho '${terminal.bin}':"$PATH"\n`, { mode: 0o700 });
    const { output, shown } = await window(['command -v codex', '(exit 4)', leftovers[shell]]);
    assert.deepEqual(output, [managed, hooks.left], shown); assert.equal(count(), 1);
    assert.deepEqual([...new Set(readFileSync(join(home, 'hooks'), 'utf8').trim().split('\n'))].sort(), ['hook 0', 'hook 4']);
    rmSync(calls); assert.deepEqual(command('command -v codex').output, [managed]); assert.equal(count(), 1);
    rmSync(calls); appendFileSync(profile, `export PATH="${home}/later:$PATH"\n`);
    await window(['true', 'true']); assert.equal(count(), 2);
  });
}

test('zsh runs the terminal account although .zlogin changes PATH', async t => {
  const { home, managed, command, window } = await shellHome(t, 'zsh');
  writeFileSync(join(home, '.zlogin'), `export PATH="${home}/later:$PATH"\n`);
  assert.deepEqual((await window(['command -v codex'], ['-l', '-i'])).output, [managed]);
  assert.deepEqual(command('command -v codex', ['-l', '-i', '-c']).output, [managed]);
});

test('bash keeps the prompt command of a tool that calls the earlier one at every prompt', async t => {
  const { home, profile, managed, window } = await shellHome(t, 'bash');
  appendFileSync(profile, `export PATH="${home}/later:$PATH"\nkept="$PROMPT_COMMAND"\ntool() { local code=$?; eval "$kept"; echo "tool $code" >> "$HOME/tool"; }\nPROMPT_COMMAND=tool\n`);
  const { output, shown } = await window(['command -v codex', '(exit 5)', 'echo "$PROMPT_COMMAND"']);
  assert.deepEqual(output, [managed, 'tool']); assert.doesNotMatch(shown, /not found|syntax error/);
  assert.match(readFileSync(join(home, 'tool'), 'utf8'), /tool 5\n/);
});
