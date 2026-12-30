// Who may upload now. A Help upload is read as it arrives, so little memory is used, but the connections and the work are not free either:
// at most UPLOADS_AT_ONCE uploads run at a time. Somebody who comes while the places are taken WAITS for a turn (up to UPLOAD_WAIT_MS, in the order
// they came) and only then gets "try again in a minute". One person never has more than one upload running or waiting.

export type Turn = 'ok' | 'busy' | 'timeout' | 'gone';

export class UploadGate {
  private readonly running = new Set<string>();
  private readonly queue: { who: string; go: () => void }[] = [];
  private readonly mine = new Set<string>();
  constructor(private readonly places: number, private readonly waitMs: number) {}

  get active(): number { return this.running.size; }
  get waiting(): number { return this.queue.length; }

  /** Resolves 'ok' when it is the caller's turn (then call leave). 'busy': this person already has one. 'gone': the caller left while waiting. */
  enter(who: string, signal?: { aborted: boolean; onAbort: (f: () => void) => void }): Promise<Turn> {
    if (this.mine.has(who)) return Promise.resolve('busy');
    this.mine.add(who);
    if (this.running.size < this.places && this.queue.length === 0) {
      this.running.add(who);
      return Promise.resolve('ok');
    }
    return new Promise<Turn>((resolve) => {
      const entry = {
        who,
        go: () => { clearTimeout(timer); this.running.add(who); resolve('ok'); },
      };
      const drop = (t: Turn) => { const i = this.queue.indexOf(entry); if (i < 0) return; this.queue.splice(i, 1); this.mine.delete(who); resolve(t); };
      const timer = setTimeout(() => drop('timeout'), this.waitMs);
      signal?.onAbort(() => { clearTimeout(timer); drop('gone'); });
      this.queue.push(entry);
    });
  }

  leave(who: string): void {
    if (!this.running.delete(who)) return;
    this.mine.delete(who);
    while (this.running.size < this.places) {
      const next = this.queue.shift();
      if (!next) break;
      next.go();
    }
  }
}
