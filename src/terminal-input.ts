// Writes belong to a PTY generation. Evicting a cached xterm must not truncate
// an accepted paste or let the next Enter overtake its closing delimiter.
type Queue = { generation: number; tail: Promise<void> };
const queues = new Map<string, Queue>();
class PartialInputError extends Error {}

export function reconcileTerminalInputs(generations?: Record<string, number>) {
  for (const [id, queue] of queues) if (generations?.[id] !== queue.generation) queues.delete(id);
}

export function pendingTerminalInput(id: string) {
  return queues.get(id)?.tail;
}

export function writeTerminalInput(id: string, generation: number, data: string, deviceReply = false) {
  const previous = queues.get(id);
  const queue: Queue = previous?.generation === generation ? previous : { generation, tail: Promise.resolve() };
  queues.set(id, queue);
  const send = async () => {
    // The first internal line break may be in a later frame. Keep a single
    // trailing Enter and xterm's existing bracketed pastes unchanged.
    const firstBreak = data.search(/[\r\n]/);
    const plainMultiline = firstBreak >= 0 && firstBreak < data.length - (data.endsWith('\r\n') ? 2 : 1)
      && !(data.startsWith('\x1b[200~') && data.endsWith('\x1b[201~'));
    for (let offset = 0; offset < data.length;) {
      let end = Math.min(offset + 50_000, data.length);
      if (end < data.length && /[\uD800-\uDBFF]/.test(data[end - 1])) end--;
      try {
        if (queues.get(id) !== queue && deviceReply) return;
        if (queues.get(id) !== queue) throw new Error('작업 상태가 변경되어 입력을 모두 전달하지 못했습니다. 터미널 기록을 확인하세요.');
        await window.relay.invoke({ type: 'session.input', id, data: data.slice(offset, end), generation, ...(plainMultiline && { plainMultiline }) });
      } catch (error) {
        if (offset) throw new PartialInputError('입력의 앞부분이 이미 전송됐을 수 있습니다. 터미널 기록을 확인한 뒤 누락된 부분만 다시 입력하세요.');
        throw error;
      }
      offset = end;
    }
  };
  // A device query can arrive while a paste is waiting for the PTY. Answer
  // it once if the paste was refused, without inserting it into a partial
  // paste or letting a queued Enter bypass a failed submission.
  const prior = queue.tail;
  const write = prior.then(send, deviceReply ? error => {
    if (error instanceof PartialInputError) throw error;
    return send();
  } : undefined);
  const tail = queue.tail = deviceReply ? write.then(() => prior) : write;
  const done = () => { if (queues.get(id) === queue && queue.tail === tail) queues.delete(id); };
  void tail.then(done, done);
  return write;
}
