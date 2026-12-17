import { Button } from './Button';
import { t, displayMessage } from './i18n';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';

export function LoginCode({ id, generation }: { id: string; generation: number }) {
  const [code, setCode] = useState(''), [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null);
  const valid = /^[^\x00-\x20\x7f]{1,4096}$/.test(code.trim());
  const messageId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const editRevision = useRef(0);
  const feedbackOwner = useRef<{ control: Element | null; top: number } | null>(null);
  function beginEdit() {
    feedbackOwner.current = { control: document.activeElement, top: window.scrollY };
    return ++editRevision.current;
  }
  useEffect(() => () => { editRevision.current++; }, [id]);
  function pasteCode(value: string, start = 0, end = code.length) {
    const text = value.trim();
    if (!text) { setNotice({ text: t("클립보드가 비어 있습니다."), error: true }); return; }
    const next = code.slice(0, start) + text + code.slice(end);
    if (!/^[^\x00-\x20\x7f]{1,4096}$/.test(next)) {
      setNotice({ text: t("공백이나 줄바꿈 없이 인증 코드만 입력해 주세요."), error: true }); return;
    }
    setCode(next); setNotice({ text: t("인증 코드를 붙여넣었습니다. 코드 제출을 눌러 주세요.") });
  }
  async function paste() {
    const owner = beginEdit();
    try {
      const text = await window.relay.invoke({ type: 'clipboard.read' }) as string;
      if (owner !== editRevision.current) return;
      pasteCode(text);
    } catch { if (owner === editRevision.current) setNotice({ text: t("붙여넣지 못했습니다. 입력란에서 직접 붙여넣어 주세요."), error: true }); }
  }
  async function copy() {
    const owner = beginEdit();
    try {
      await window.relay.invoke({ type: 'clipboard.copy', text: code });
      if (owner === editRevision.current) setNotice({ text: t("입력한 인증 코드를 복사했습니다.") });
    } catch {
      if (owner === editRevision.current) setNotice({ text: t("인증 코드를 복사하지 못했습니다."), error: true });
    }
  }
  async function submit() {
    beginEdit(); setBusy(true); setNotice(null);
    try { await window.relay.invoke({ type: 'session.loginCode', id, generation, code: code.trim() }); setCode(''); setNotice({ text: t("인증 코드를 전송했습니다. 로그인 결과를 기다리고 있습니다.") }); }
    catch (error) { setNotice({ text: (error as Error).message.replace(/^Error invoking remote method '[^']+': Error: /, ''), error: true }); }
    finally { setBusy(false); }
  }
  const invalid = !!code && !valid;
  useLayoutEffect(() => {
    const form = inputRef.current?.form, owner = feedbackOwner.current;
    if (!form || !owner || (!invalid && !notice) || owner.control !== document.activeElement ||
        !form.contains(owner.control) || window.scrollY !== owner.top) return;
    const rect = form.getBoundingClientRect();
    if (rect.height <= window.innerHeight && (rect.top < 0 || rect.bottom > window.innerHeight)) form.scrollIntoView({ block: 'nearest' });
  }, [invalid, notice]);
  return <form className="login-code" onSubmit={event => {
    event.preventDefault();
    if (!valid || busy) return;
    if (event.currentTarget.contains(document.activeElement)) inputRef.current?.focus();
    void submit();
  }}>
    <label className="field">{t("인증 코드")}<input ref={inputRef} type="password" autoComplete="off" spellCheck={false} maxLength={4096} placeholder={t("브라우저에 코드가 표시된 경우에만 입력")} value={code} readOnly={busy} aria-invalid={invalid} aria-describedby={invalid || notice ? messageId : undefined} onChange={event => { beginEdit(); setCode(event.target.value); setNotice(null); }} onPaste={event => {
      event.preventDefault();
      if (busy) return;
      beginEdit();
      const input = event.currentTarget;
      pasteCode(event.clipboardData.getData('text/plain'), input.selectionStart ?? code.length, input.selectionEnd ?? code.length);
    }}/></label>
    <div className="login-code-actions"><Button type="button" small disabled={busy} onClick={() => void paste()}>{t("붙여넣기")}</Button><Button type="button" small icon="copy" disabled={!code || busy} onClick={() => void copy()}>{t("코드 복사")}</Button><Button small primary type="submit" icon={busy ? 'refresh' : 'arrow-right'} aria-busy={busy || undefined} disabled={!valid || busy}>{busy ? t("전송 중…") : t("코드 제출")}</Button></div>
    {invalid && <p id={messageId} className="inline-error" role="alert">{t("공백이나 줄바꿈 없이 인증 코드만 입력해 주세요.")}</p>}
    {notice && <p id={invalid ? undefined : messageId} className={`login-feedback ${notice.error ? 'inline-error' : ''}`} role={notice.error ? 'alert' : 'status'}>{displayMessage(notice.text)}</p>}
  </form>;
}
