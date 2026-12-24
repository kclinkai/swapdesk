import { useMemo } from 'react';
import type { Account, RefreshReport, RefreshSkipReason } from '../shared/types';
import { accountLabels } from '../shared/account-label';
import { displayEmail } from '../shared/email-display';
import { useAccountPages } from './AccountPages';
import { Button } from './Button';
import { displayPath } from '../shared/display-path';
import { usageStatus, usageStatusLabel } from '../shared/usage-status';
import { usageTone } from './AccountUsage';
import { displayMessage, formatShortDateTime, t } from './i18n';
import { Icon, ProviderMark } from './icons';
import { Modal } from './Modal';

export function refreshReview({ results }: RefreshReport, requested: Account[]) {
  const issues = results.filter(row => row.status !== 'success');
  if (!issues.length) return;
  const byId = new Map(requested.map(account => [account.id, account]));
  const rows = issues.map(({ accountId: id, status, error, reason }) => {
    const account = byId.get(id);
    return { id, status, error, reason, recorded: false, createdAt: account?.createdAt, directory: account?.directory, provider: account?.provider };
  });
  return { rows, at: Date.now(), read: false, failed: rows.filter(row => row.status === 'error').length, updated: results.length - rows.length };
}

type Review = NonNullable<ReturnType<typeof refreshReview>>;

/** Drops a failure once a later check has cleared it from the account. A failure the account never showed stays. */
export function settleReview(review: Review, accounts: Account[]): Review | undefined {
  const failing = new Map(accounts.map(account => [account.id, !!(account.authError || account.usage.error)]));
  let changed = false;
  const rows = review.rows.flatMap(row => {
    if (row.status !== 'error' || row.recorded === failing.get(row.id) || !failing.has(row.id)) return [row];
    changed = true;
    return row.recorded ? [] : [{ ...row, recorded: true }];
  });
  if (!changed) return review;
  const settled = review.rows.length - rows.length;
  return rows.length ? { ...review, rows, failed: review.failed - settled, updated: review.updated + settled } : undefined;
}

function skippedBecause(reason?: RefreshSkipReason) {
  switch (reason) {
    case 'login': return t("조회 당시 로그인 절차가 진행 중이었습니다.");
    case 'unchecked': return t("조회 당시 로그인 상태를 아직 확인하지 못했습니다.");
    case 'busy': return t("조회 당시 다른 작업이 진행 중이었습니다.");
    case 'unavailable': return t("조회 당시 이 계정을 처리할 수 없었습니다.");
    case 'startup': return t("앱을 여는 동안 이미 조회를 시도한 계정입니다.");
  }
}

/** The state behind a failed check, so it looks here as it does in the lists of accounts. */
function failure({ error }: Review['rows'][number], account?: Account) {
  const status = account ? usageStatus({ auth: account.auth, usage: { ...account.usage, error } }) : 'failed';
  return status === 'signed-out' || status === 'rate-limited' ? status : 'failed';
}

function counts({ rows, updated, failed }: Review) {
  return t("완료 {0}개 · 건너뜀 {1}개 · 오류 {2}개", [updated, rows.length - failed, failed]);
}

export function RefreshBadge({ review, accounts, open }: { review: Review; accounts: Account[]; open: () => void }) {
  const { failed, rows, read } = review;
  const broken = rows.some(row => row.status === 'error' && usageTone[failure(row, accounts.find(({ id }) => id === row.id))] === 'danger');
  const label = read ? t("조회 결과") : !failed ? t("건너뜀 {0}개", [rows.length])
    : broken && failed === rows.length ? t("오류 {0}개", [failed]) : t("확인 필요 {0}개", [rows.length]);
  return <span role="status">
    <Button icon={read ? 'info' : 'alert'} className="refresh-badge" data-severity={read ? undefined : broken ? 'error' : 'warning'} aria-haspopup="dialog"
      title={counts(review)} aria-label={`${label} · ${t("계정 새로고침 결과")} · ${counts(review)}`} onClick={open}>{label}</Button>
  </span>;
}

export function RefreshResults({ review, accounts, home, close, details }: {
  review: Review; accounts: Account[]; home: string; close: () => void; details: (id: string) => void;
}) {
  const { groups, pager, scroll } = useAccountPages([{ key: '', accounts: review.rows }]);
  const labels = useMemo(() => accountLabels(accounts), [accounts]);
  const byId = useMemo(() => new Map(accounts.map(account => [account.id, account])), [accounts]);
  const at = formatShortDateTime(review.at);
  return <Modal title={t("계정 새로고침 결과")} description={`${at} · ${counts(review)}`} close={close}>
    <div className="refresh-results">
      <p className="form-help">{t("이 Mac에서 직접 요청한 전체 새로고침 결과입니다. 계정을 열어 현재 로그인과 사용량을 확인하세요.")}</p>
      {pager}
      <div className="refresh-list" ref={scroll}>
        {groups[0].accounts.map(row => {
          const account = byId.get(row.id);
          const failed = row.status === 'error';
          const state = failed ? failure(row, account) : undefined, tone = state ? usageTone[state] : 'warning';
          const status = state ? displayMessage(usageStatusLabel[state]) : t("건너뜀");
          if (!account || account.createdAt !== row.createdAt || account.provider !== row.provider || account.directory !== row.directory)
            return <p className="form-help" key={row.id}>{status} · {t("계정을 찾을 수 없습니다.")}</p>;
          const label = labels.get(row.id) ?? account.name;
          const note = failed ? row.error && displayMessage(row.error) : skippedBecause(row.reason);
          const noteId = `refresh-note-${row.id}`, qualified = label !== account.name;
          return <button className="refresh-row" key={row.id}
            aria-label={`${status} · ${t("{0} 계정 상세 보기", [label])}`}
            aria-describedby={!qualified || note ? noteId : undefined} onClick={() => { close(); details(row.id); }}>
            <ProviderMark provider={account.provider} decorative/>
            <span className="refresh-entry">
              <span><strong>{account.name}</strong><span className={`tag ${tone}`}>{state && <Icon name="alert"/>}{status}</span></span>
              <small id={qualified ? undefined : noteId}>
                {[account.provider === 'claude' ? 'Claude Code' : 'Codex', displayEmail(account.email), displayPath(account.directory, home)].filter(Boolean).join(' · ')}
                {note && <span id={qualified ? noteId : undefined} className={state && tone}>{note}</span>}
              </small>
            </span>
            <Icon name="arrow-right"/>
          </button>;
        })}
      </div>
    </div>
  </Modal>;
}
