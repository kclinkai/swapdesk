import { createInterface } from 'node:readline/promises';
import { formatLocales, type Locale } from '../shared/locale';
import { translate, type MessageValues } from '../shared/localization';
import { workspaceGoalDescription } from '../shared/goal-presentation';
import type { Account } from '../shared/types';
import { CodexGoalConflict } from './codex-goals';
import { terminalText } from './cli-presentation';
import type { SharedWorkspace } from './shared-workspace';

export async function prepareLauncherWorkspace(workspace: SharedWorkspace, account: Account, language: Locale = 'ko'): Promise<Account> {
  try { return await workspace.prepare(account); }
  catch (error) {
    if (!(error instanceof CodexGoalConflict) || !process.stdin.isTTY || !process.stderr.isTTY) throw error;
    const t = (key: string, values?: MessageValues) => translate(key, language, values);
    const inspection = await workspace.inspect(account);
    if (!inspection.conflicts.some(conflict => conflict.path === `Goal/${error.id}`)) throw error;
    const reader = createInterface({ input: process.stdin, output: process.stderr });
    reader.once('SIGINT', () => reader.close());
    try {
      const selections: { path: string; use: 'original' | 'shared' }[] = [];
      for (const conflict of inspection.conflicts) {
        const describe = (side: 'original' | 'shared') => {
          const goal = conflict.goal?.[side];
          return goal ? `${terminalText(workspaceGoalDescription(goal, t, formatLocales[language]), 768)} · ${terminalText(goal.path, 768)}` : terminalText(conflict[side], 768);
        };
        process.stderr.write(`\nSwapDesk · ${terminalText(conflict.path, 256)}\n  1. ${t('계정 원본')} · ${describe('original')}\n  2. ${t('공통본')} · ${describe('shared')}\n`);
        while (true) {
          const answer = (await reader.question(t('\n이어갈 번호 (Enter: 취소): ').trimStart())).trim();
          if (!answer) throw new Error('선택을 취소했습니다. 두 원본을 보존했습니다.');
          if (answer === '1' || answer === '2') { selections.push({ path: conflict.path, use: answer === '1' ? 'original' : 'shared' }); break; }
        }
      }
      return await workspace.resolve(account, inspection.revision, selections);
    } finally { reader.close(); }
  }
}
