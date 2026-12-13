import { jest } from '@jest/globals';
import type { Logger } from '../../src/logging/logger.js';
import { watchForStalls } from '../../src/runtime/stallWatch.js';
import { silentLogger } from '../helpers.js';

/** A logger that keeps what it is warned of. */
function logger(): { log: Logger; warnings: string[] } {
  const warnings: string[] = [];
  const log = silentLogger();
  log.warn = ((message: string) => {
    warnings.push(message);
    return log;
  }) as Logger['warn'];
  return { log, warnings };
}

describe('watchForStalls', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('says when the process was held up during a call for long enough to be heard, once per check', () => {
    const { log, warnings } = logger();
    const delays = [3, 93, 12];
    const stop = watchForStalls({ logger: log, inCall: () => true, longestDelay: () => delays.shift() ?? 0, checkMs: 10_000 });

    jest.advanceTimersByTime(10_000);
    expect(warnings).toEqual([]);
    jest.advanceTimersByTime(10_000);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/Held up for as long as 93 ms in the last 10 seconds/);
    jest.advanceTimersByTime(10_000);
    expect(warnings).toHaveLength(1);
    stop();
  });

  it('says nothing outside a call, and nothing more once stopped', () => {
    const { log, warnings } = logger();
    let inCall = false;
    const stop = watchForStalls({ logger: log, inCall: () => inCall, longestDelay: () => 200, checkMs: 10_000 });

    jest.advanceTimersByTime(30_000);
    expect(warnings).toEqual([]);
    inCall = true;
    jest.advanceTimersByTime(10_000);
    expect(warnings).toHaveLength(1);
    stop();
    jest.advanceTimersByTime(30_000);
    expect(warnings).toHaveLength(1);
  });

  it("measures with Node's own count of how late its timers ran, when not given another", async () => {
    jest.useRealTimers();
    const { log, warnings } = logger();
    const stop = watchForStalls({ logger: log, inCall: () => true, checkMs: 150 });
    // Let the measuring start, then hold the process up the way a machine with no CPU to spare would.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const until = Date.now() + 120;
    while (Date.now() < until);
    await new Promise((resolve) => setTimeout(resolve, 300));
    stop();
    expect(warnings.length).toBeGreaterThan(0);
    expect(warnings[0]).toMatch(/Held up for as long as \d+ ms/);
  });
});
