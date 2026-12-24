import { createInterface } from 'node:readline/promises';
import { formatDateTime } from '../shared/date-time';
import type { Locale } from '../shared/locale';
import { translate, type MessageValues } from '../shared/localization';
import type { Account } from '../shared/types';
import { accountLabel, codexChoiceLabels } from './cli-presentation';
import { CodexHistoryConflict, type HistoryResolution } from './codex-history';

export async function chooseCodexHistory(error: CodexHistoryConflict, home: string, target: Account, accounts: Account[], language: Locale = 'ko'): Promise<HistoryResolution> {
  const output = process.stderr;
  if (!process.stdin.isTTY || !output.isTTY) throw error;
  const t = (key: string, values?: MessageValues) => translate(key, language, values);
  output.write(t('\nSwapDesk · 같은 세션의 대화가 서로 다르게 이어졌습니다.\n{0} 계정에서 이어갈 기록을 선택하세요. 다른 원본은 보존합니다.\n', [accountLabel(target, accounts, language)]));
  const choices = [...error.choices].sort((a, b) => (b.timestamp ? Date.parse(b.timestamp) : 0) - (a.timestamp ? Date.parse(a.timestamp) : 0));
  const latest = choices[0]?.timestamp;
  const labelFor = codexChoiceLabels(home, accounts, language);
  choices.forEach((choice, index) => {
    const label = labelFor(choice.profile);
    const time = choice.timestamp ? formatDateTime(language, 'full', Date.parse(choice.timestamp)) : t('대화 시각 정보 없음');
    output.write(`\n  ${index + 1}. ${label}${latest && choice.timestamp === latest ? t(' · 가장 최근 대화') : ''} · ${time}${choice.replacesDestination ? t(' · 선택하면 기존 대상 기록을 별도 보존') : ''}\n`);
  });
  output.write(t('\n파일 수정 시각이 아닌 마지막 대화·도구 기록 순서입니다.\n선택한 대화를 이후 계정에서도 자동으로 이어갑니다. 양쪽에 서로 다른 기록이 추가된 경우에만 다시 확인합니다.\n'));
  const input = createInterface({ input: process.stdin, output });
  input.once('SIGINT', () => input.close());
  try {
    while (true) {
      const answer = (await input.question(t('\n이어갈 번호 (Enter: 취소): '))).trim();
      if (!answer) throw new Error('대화 선택을 취소했습니다. 기존 기록은 변경하지 않았습니다.');
      const choice = /^\d+$/.test(answer) ? choices[Number(answer) - 1] : undefined;
      if (choice) return { path: choice.path, expected: error.expected, replaceDivergent: choice.replacesDestination };
      output.write(t('선택 가능한 목록의 번호를 입력하세요.\n'));
    }
  } finally { input.close(); }
}
