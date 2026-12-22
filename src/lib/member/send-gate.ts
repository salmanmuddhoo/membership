// The way out for one-time codes: in turn, no faster than the provider
// takes them, and again when it says "not now" (docs/launch-day.md).
//
// When many members ask at once the provider is the narrow point, not this
// application: WhatsApp takes 80 messages a second from one number and
// refuses the rest. Sent as they came, a thousand requests in one second
// got a hundred codes and nine hundred refusals. Held in a queue and let
// out just under the limit, all thousand go, the last some fifteen seconds
// after the first.
//
// One queue per process, which on App Service is the whole application. With
// more than one instance, each is told its share (MEMBER_OTP_PER_SECOND);
// anything the shares get wrong, the retries put right.

/** Something that may well work if tried again shortly. */
export class TryAgainError extends Error {
  constructor(
    message: string,
    // What the provider asked for, when it said.
    readonly afterMs?: number
  ) {
    super(message);
    this.name = 'TryAgainError';
  }
}

/** The queue was too long for this one to be sent in time. */
export class QueueTooLongError extends Error {
  constructor() {
    super('The queue of codes to send is too long.');
    this.name = 'QueueTooLongError';
  }
}

interface Waiting {
  deadline: number;
  go: () => void;
  giveUp: () => void;
}

export class SendGate {
  private readonly queue: Waiting[] = [];
  private readonly gapMs: number;
  private active = 0;
  private nextAt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly options: { perSecond: number; concurrent: number }
  ) {
    this.gapMs = 1000 / options.perSecond;
  }

  /** Resolves when it is this one's turn; `leave` must follow. */
  enter(deadline: number, returning = false): Promise<void> {
    return new Promise((resolve, reject) => {
      const waiting: Waiting = {
        deadline,
        go: resolve,
        giveUp: () => reject(new QueueTooLongError()),
      };
      // One that has already waited its turn does not go to the back.
      if (returning) this.queue.unshift(waiting);
      else this.queue.push(waiting);
      this.pump();
    });
  }

  leave(): void {
    this.active -= 1;
    this.pump();
  }

  private pump(): void {
    if (this.timer) return;
    while (this.queue.length > 0 && this.active < this.options.concurrent) {
      const now = Date.now();
      if (this.queue[0].deadline <= now) {
        this.queue.shift()!.giveUp();
        continue;
      }
      if (this.nextAt > now) {
        this.timer = setTimeout(() => {
          this.timer = null;
          this.pump();
        }, this.nextAt - now);
        return;
      }
      this.nextAt = Math.max(this.nextAt, now - this.gapMs) + this.gapMs;
      this.active += 1;
      this.queue.shift()!.go();
    }
  }
}

// Long enough for some 2,800 codes to go ahead of this one at 70 a second,
// and short enough that the phone is still waiting for the answer (iOS
// gives up on a request after 60 seconds).
export const SEND_BUDGET_MS = 40_000;
const MAX_TRIES = 6;

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Send through the gate, trying again while the provider says it may work
 * and there is time. Anything but a TryAgainError is final at once: a
 * number the provider will not take is not taken the second time either.
 */
export async function sendInTurn(
  gate: SendGate,
  send: () => Promise<void>,
  options: { budgetMs?: number } = {}
): Promise<{ tries: number; tookMs: number }> {
  const began = Date.now();
  const deadline = began + (options.budgetMs ?? SEND_BUDGET_MS);
  for (let tries = 1; ; tries++) {
    await gate.enter(deadline, tries > 1);
    let waitMs: number;
    try {
      await send();
      return { tries, tookMs: Date.now() - began };
    } catch (error) {
      if (!(error instanceof TryAgainError) || tries >= MAX_TRIES) throw error;
      // Spread out, so that those refused together do not return together.
      waitMs =
        error.afterMs ?? 400 * 2 ** (tries - 1) * (0.75 + Math.random() / 2);
      if (Date.now() + waitMs >= deadline) throw error;
    } finally {
      gate.leave();
    }
    await pause(waitMs);
  }
}
