// Codes go out in turn, no faster than the provider takes them, and again
// when it only says "later". Time is the subject, so time is faked.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  QueueTooLongError,
  SendGate,
  sendInTurn,
  TryAgainError,
} from './send-gate';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const busiestSecond = (times: number[]) =>
  Math.max(
    ...times.map(from => times.filter(t => t >= from && t < from + 1000).length)
  );

describe('the queue of codes', () => {
  it('lets a thousand at once out in order, never above the pace', async () => {
    const gate = new SendGate({ perSecond: 70, concurrent: 100 });
    const sent: { n: number; at: number }[] = [];
    const all = Promise.all(
      Array.from({ length: 1000 }, (_, n) =>
        sendInTurn(gate, async () => {
          sent.push({ n, at: Date.now() });
          await new Promise(r => setTimeout(r, 400));
        })
      )
    );
    await vi.runAllTimersAsync();
    await all;
    expect(sent.map(s => s.n)).toEqual([...Array(1000).keys()]);
    expect(busiestSecond(sent.map(s => s.at))).toBeLessThanOrEqual(71);
    expect(sent.at(-1)!.at - sent[0].at).toBeLessThan(16_000);
  });

  it('keeps to so many at a time', async () => {
    const gate = new SendGate({ perSecond: 1000, concurrent: 4 });
    let now = 0;
    let most = 0;
    const all = Promise.all(
      Array.from({ length: 20 }, () =>
        sendInTurn(gate, async () => {
          most = Math.max(most, ++now);
          await new Promise(r => setTimeout(r, 100));
          now -= 1;
        })
      )
    );
    await vi.runAllTimersAsync();
    await all;
    expect(most).toBe(4);
  });

  it('tries again when told "later", waiting as long as was asked', async () => {
    const gate = new SendGate({ perSecond: 70, concurrent: 10 });
    const at: number[] = [];
    const sent = sendInTurn(gate, async () => {
      at.push(Date.now());
      if (at.length === 1) throw new TryAgainError('busy', 6000);
    });
    await vi.runAllTimersAsync();
    await expect(sent).resolves.toMatchObject({ tries: 2 });
    expect(at[1] - at[0]).toBeGreaterThanOrEqual(6000);
  });

  it('takes "no" for an answer at once', async () => {
    const gate = new SendGate({ perSecond: 70, concurrent: 10 });
    const send = vi.fn(async () => {
      throw new Error('not a WhatsApp number');
    });
    await expect(sendInTurn(gate, send)).rejects.toThrow('not a WhatsApp');
    expect(send).toHaveBeenCalledOnce();
    // And has left the queue free for the next.
    await expect(sendInTurn(gate, async () => {})).resolves.toMatchObject({
      tries: 1,
    });
  });

  it('gives up when its turn would come too late, and only on those', async () => {
    const gate = new SendGate({ perSecond: 10, concurrent: 10 });
    const all = Promise.allSettled(
      Array.from({ length: 30 }, () =>
        sendInTurn(gate, async () => {}, { budgetMs: 1000 })
      )
    );
    await vi.runAllTimersAsync();
    const results = await all;
    const late = results.filter(r => r.status === 'rejected');
    expect(late.length).toBeGreaterThanOrEqual(18);
    expect(results.length - late.length).toBeGreaterThanOrEqual(10);
    expect(late.every(r => r.reason instanceof QueueTooLongError)).toBe(true);
  });
});
