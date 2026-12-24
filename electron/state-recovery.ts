import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import type * as z from 'zod';
import type { AppState } from '../shared/types';
import type { Locale } from '../shared/locale-info';
import { formatDateTime } from '../shared/date-time';
import { displayPath } from '../shared/display-path';
import { localizeMessage, translate } from '../shared/localization';
import { StateValidationError } from '../shared/operation-error';
import { safeError } from './runtime';
import { damagedCopy, readStateJson, replaceDamaged, StateFileWriter, stateCopyNames } from './state-file';
import { parseStoredState, pendingRedemptionSchema, StoredStateEncoder, type StateReadError } from './state-schema';
import { emptyState } from './store';
import { noteOriginalAccount } from './terminal-routing';

export type RecoveryContext = { home: string; directory: string; language: Locale; /** Registered account folders that are still there. */ folders: () => string[] };
export type StateRecovery = {
  title: string; message: string; detail: string;
  /** Open an earlier state or an empty list, open the state folder, quit. */
  buttons: [string, string, string];
  apply: () => void;
};
type Unsettled = { redemption?: z.infer<typeof pendingRedemptionSchema>; start?: boolean };

const accountStart = /\{\s*"id"\s*:\s*"[0-9a-f-]{36}"\s*,\s*"provider"\s*:/g;
const unfinishedSwitch = /\{\s*"id"\s*:\s*"([0-9a-f-]{36})"\s*,\s*"previewId"[^{}[\]]*"status"\s*:\s*"(?:running|partial|recovery-required)"/g;
/** Every complete object that starts with this text. The end of a damaged file can be missing. */
function* objects(text: string, start: RegExp): Generator<Record<string, unknown>> {
  for (const { index } of text.matchAll(start)) {
    let depth = 0;
    for (const token of text.slice(index).matchAll(/"[^"\\]*(?:\\[^][^"\\]*)*"|[{}]/g)) {
      if (token[0] === '{') depth++;
      else if (token[0] === '}' && !--depth) {
        try { yield JSON.parse(text.slice(index, index + token.index + 1)); }
        catch { /* Damage inside this record. A reset request in it is still counted as unreadable. */ }
        break;
      }
    }
  }
}
/** Requests whose result the damaged file did not know. Only a whole account record shows whose request it was. */
function unsettledRequests(contents: Buffer | null) {
  const text = contents?.toString('utf8') ?? '', accounts = new Map<string, Unsettled>();
  // Quotes inside a stored text are escaped, so a name or path cannot look like one of these keys.
  let unreadable = text.match(/"pendingRedemption"\s*:/g)?.length ?? 0;
  for (const { id, pendingRedemption, schedule } of objects(text, accountStart)) {
    const redemption = pendingRedemptionSchema.safeParse(pendingRedemption).data;
    if (redemption) unreadable--;
    accounts.set(id as string, { redemption, start: ['running', 'uncertain'].includes((schedule as { state?: string } | undefined)?.state ?? '') });
  }
  return { accounts, unreadable, switches: [...text.matchAll(unfinishedSwitch)].map(match => match[1]) };
}

function latestCopy(directory: string) {
  let unreadable = false;
  for (const name of stateCopyNames) {
    const path = join(directory, name);
    try {
      const value = readStateJson(path, Number.MAX_SAFE_INTEGER);
      if (value !== null) return { state: parseStoredState(value), savedAt: lstatSync(path).mtimeMs, unreadable };
    } catch { unreadable = true; } // The choice says so. The file stays as it is.
  }
  return { unreadable };
}

const stopped = '보관한 상태로 열어 자동 개시를 껐습니다. 그 뒤에 보낸 메시지가 있을 수 있습니다. 사용 한도를 확인한 뒤 다시 켜세요.';
const unconfirmed = '보관한 상태로 열어 서버의 남은 수량을 아직 확인하지 못했습니다. 한도를 다시 조회하면 리셋권을 쓸 수 있습니다.';
/** The copy can be older than the last request, so nothing in it may send or redeem on its own. */
function withoutUncheckedRequests(state: AppState, requests: Map<string, Unsettled>): AppState {
  const accounts = state.accounts.map(account => {
    const { redemption, start } = requests.get(account.id) ?? {}, { schedule, usage } = account;
    return {
      ...account,
      ...((start || schedule.enabled || schedule.state !== 'off') && { schedule: { ...schedule, enabled: false, state: 'uncertain' as const, nextRunAt: null, error: stopped } }),
      ...((usage.resetCount !== null || usage.credits.length) && account.provider === 'codex' && { usage: { ...usage, resetCount: null, credits: [], error: unconfirmed } }),
      ...(redemption && { pendingRedemption: { ...redemption, verifyWorkspace: true as const } }),
    };
  });
  // Work that ran when the copy was made ended long before this start.
  return { ...state, accounts, sessions: state.sessions.map(session => ['stopped', 'error'].includes(session.state) ? session : { ...session, state: 'stopped' }) };
}

/** Builds the choice for a damaged or missing state. Only `apply` changes files. */
export function stateRecovery(failure: StateReadError, { home, directory, language: fallback, folders }: RecoveryContext): StateRecovery | undefined {
  if (failure.kind !== 'damaged' && failure.kind !== 'missing') return;
  const { contents } = failure, copy = latestCopy(directory), saved = copy.state, language = saved?.settings.language ?? fallback;
  const requests = unsettledRequests(contents), names = (test: (request: Unsettled) => unknown) => saved?.accounts.filter(account => test(requests.accounts.get(account.id) ?? {})).map(account => account.name).join(', ');
  const file = join(directory, 'state.json');
  const when = copy.savedAt && formatDateTime(language, 'short', copy.savedAt);

  const findings: string[] = [], redeeming = names(request => request.redemption), starting = names(request => request.start);
  if (redeeming) findings.push(`결과를 모르는 리셋권 사용: ${redeeming}. 리셋권 화면에서 같은 요청으로 다시 확인하세요.`);
  if (starting) findings.push(`결과를 모르는 자동 개시: ${starting}. 사용 한도를 확인한 뒤 다시 켜세요.`);
  const unlisted = [...requests.accounts].filter(([id, request]) => request.redemption && !saved?.accounts.some(account => account.id === id)).length;
  if (unlisted) findings.push(`보관한 상태에 없는 계정의 리셋권 사용 요청이 ${unlisted}건 있습니다. 그 계정을 다시 연결하면 서버의 남은 수량부터 확인하세요.`);
  if (requests.unreadable > 0) findings.push(`어느 계정의 것인지 읽지 못한 리셋권 사용 요청이 ${requests.unreadable}건 있습니다. 리셋권을 쓰기 전에 서버의 남은 수량을 확인하세요.`);
  const switches = requests.switches.filter(id => !saved?.switchOperations?.some(operation => operation.id === id)).length;
  if (switches) findings.push(`보관한 상태에 없는 작업 전환 ${switches}건이 끝나지 않았습니다. 옮기던 작업은 이어가기 전에 어느 계정에 최근 대화가 있는지 확인하세요.`);

  const reconnect: string[] = [];
  if (!saved) {
    try {
      const list = folders().map(path => displayPath(path, home)).join(', ');
      reconnect.push(list ? `계정 추가의 ‘계정 폴더’에서 남은 폴더를 다시 연결할 수 있습니다. 남은 폴더는 ${list}입니다.` : '다시 연결할 계정 폴더를 찾지 못했습니다. 계정을 새로 추가하세요.');
    } catch (error) { reconnect.push(`남은 계정 폴더의 등록 기록을 읽지 못했습니다. ${safeError(error)}`); }
  }
  const preserved = contents ? [`손상된 파일은 지우지 않고 ${displayPath(damagedCopy(file, contents), home)}에 남깁니다.`] : [];
  const lines = [
    '계정 폴더와 대화는 그대로 있습니다. 선택하기 전에는 아무것도 바꾸지 않습니다.',
    ...(saved ? [
      `${when}에 보관한 상태로 열 수 있습니다. 계정 ${saved.accounts.length}개, 작업 ${saved.sessions.filter(session => session.kind === 'work').length}개가 들어 있습니다.`,
      ...(copy.unreadable ? ['더 최근에 보관한 상태는 읽지 못했습니다.'] : []),
      '그 뒤에 바꾼 계정과 설정은 되돌아갑니다. 그 뒤에 시작한 작업은 대화만 남고 목록에는 없습니다.',
      '같은 요청을 두 번 보내지 않도록 자동 개시를 모두 끄고, 리셋권은 서버에서 남은 수량을 확인한 뒤에 쓰게 합니다.',
    ] : [
      copy.unreadable ? '보관한 상태도 읽지 못했습니다.' : '보관한 상태가 없습니다.',
      '빈 목록으로 시작하면 설정과 작업 목록이 처음 상태가 됩니다.', ...reconnect,
    ]),
    ...findings, ...preserved,
  ];
  const t = (source: string) => translate(source, language);
  return {
    title: t('SwapDesk를 시작하지 못했습니다.'),
    message: localizeMessage(failure.message, language),
    detail: lines.map(line => localizeMessage(line, language)).join('\n'),
    buttons: [saved ? t('보관한 상태로 열기') : t('빈 목록으로 시작'), t('상태 폴더 열기'), t('SwapDesk 종료')],
    apply() {
      const writer = new StateFileWriter(file), current = writer.read(Number.MAX_SAFE_INTEGER);
      if (contents ? !current?.equals(contents) : current) throw new StateValidationError('선택하는 동안 state.json이 바뀌었습니다. 바뀐 파일은 그대로 두었습니다. 앱을 다시 시작하세요.');
      const state = saved ? withoutUncheckedRequests(saved, requests.accounts) : { ...emptyState(), settings: { ...emptyState().settings, language } };
      state.activities = [{
        id: randomUUID(), at: Date.now(), level: 'error' as const,
        title: saved ? '저장 파일을 읽지 못해 보관한 상태로 열었습니다.' : '저장 파일을 읽지 못해 빈 목록으로 시작했습니다.',
        detail: [
          failure.message,
          ...(saved ? [`${when}에 보관한 상태입니다.`, '같은 요청을 두 번 보내지 않도록 자동 개시를 모두 껐습니다. 사용 한도를 확인한 뒤 필요한 계정만 다시 켜세요.', '리셋권은 서버에서 남은 수량을 확인한 뒤에 쓸 수 있습니다.'] : reconnect),
          ...findings,
          '목록에 없는 작업의 대화도 남아 있습니다. ‘새 작업’ 창의 ‘이전 대화 열기’에서 찾아 이어가세요.',
          ...preserved,
        ].join('\n'),
      }, ...state.activities];
      const { bytes } = new StoredStateEncoder().encode(state);
      // The kept state can select another account. The app notes the original one again once it has started.
      for (const provider of ['claude', 'codex'] as const) noteOriginalAccount(directory, provider, false);
      if (contents) replaceDamaged(file, contents, bytes); else writer.write(bytes, null);
    },
  };
}

/** Next step for a state that is not damaged. Opening an older copy would hide requests that the current file still records. */
export function unopenedStateAdvice(kind: 'newer' | 'unavailable', language: Locale) {
  return translate(kind === 'newer'
    ? '더 새로운 SwapDesk에서 저장한 파일로 보입니다. 최신 버전을 설치한 뒤 여세요. 저장 파일과 계정 폴더는 그대로 있습니다.'
    : '파일이 손상됐는지는 확인하지 못했습니다. 폴더 권한과 디스크 연결을 확인한 뒤 다시 시작하세요. 저장 파일과 계정 폴더는 그대로 있습니다.', language);
}
