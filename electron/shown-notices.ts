type Notice = { once(event: 'click' | 'close' | 'failed', listener: () => void): unknown };

/** Keeps shown notifications: Electron removes one from Notification Center when its object is collected. */
export class ShownNotices {
  private notices = new Set<Notice>();
  hold(notice: Notice) {
    this.notices.add(notice);
    for (const event of ['click', 'close', 'failed'] as const) notice.once(event, () => { this.notices.delete(notice); });
  }
}
