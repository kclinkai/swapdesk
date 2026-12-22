import { createInterface } from 'node:readline/promises';
import { formatLocales, type Locale } from '../shared/locale';
import { translate, type MessageValues } from '../shared/localization';
import { workspaceGoalDescription } from '../shared/goal-presentation';
import type { Account } from '../shared/types';
import { accountLabel, codexChoiceLabels, terminalText } from './cli-presentation';
import { codexGoalView, CodexGoalConflict, type GoalResolution } from './codex-goals';

export async function chooseCodexGoal(error: CodexGoalConflict, home: string, target: Account, accounts: Account[], language: Locale = 'ko'): Promise<GoalResolution> {
  const output = process.stderr;
  if (!process.stdin.isTTY || !output.isTTY) throw error;
  const t = (key: string, values?: MessageValues) => translate(key, language, values);
  output.write(t('\nSwapDesk · 서로 다르게 변경된 Goal이 있습니다.\n선택한 Goal의 상태·예산·누적 사용량을 {0} 계정에서 이어갑니다.\n', [accountLabel(target, accounts, language)]));
  const labelFor = codexChoiceLabels(home, accounts, language);
  error.choices.forEach((choice, index) => {
    const view = codexGoalView(choice);
    if (view.status !== null) view.objective = terminalText(view.objective, 180);
    const summary = workspaceGoalDescription(view, t, formatLocales[language]);
    output.write(`\n  ${index + 1}. ${labelFor(choice.profile)} · ${summary}\n`);
  });
  const input = createInterface({ input: process.stdin, output });
  input.once('SIGINT', () => input.close());
  try {
    while (true) {
      const answer = (await input.question(t('\n이어갈 번호 (Enter: 취소): '))).trim();
      if (!answer) throw new Error('Goal 선택을 취소했습니다. 기존 상태는 변경하지 않았습니다.');
      const choice = /^\d+$/.test(answer) ? error.choices[Number(answer) - 1] : undefined;
      if (choice) return { profile: choice.profile, expected: error.expected };
      output.write(t('목록의 번호를 입력하세요.\n'));
    }
  } finally { input.close(); }
}
