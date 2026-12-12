import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { Logger } from '../logging/logger.js';

/** Held up for this long, audio that goes out every 20 ms is two packets late: more than a listener's player rides out unheard. */
const HEARD_MS = 40;
const CHECK_MS = 10_000;

export interface StallWatchOptions {
  logger: Logger;
  /** Whether the bot is in a call: only then is being held up heard. */
  inCall: () => boolean;
  /** The longest the process was held up since this was last asked, in milliseconds. Node's own measure by default. */
  longestDelay?: () => number;
  checkMs?: number;
}

/**
 * Says in the log when the process was held up during a call for long enough to be heard.
 *
 * A call's audio is sent a packet every 20 ms, by a timer. When the process doesn't get to run (the
 * machine has no CPU left for it, or something blocks), packets go out late and in bursts, and
 * people hear the voice and the music stutter, though nothing in the bot has gone wrong and
 * nothing else would show it. This is how the start of a song came to break up what Nimbus was
 * saying on AWS (see MUSIC_READ_RATE); the line it writes is how to tell whether that, or anything
 * like it, is happening in a real call.
 *
 * Returns how to stop watching.
 */
export function watchForStalls(options: StallWatchOptions): () => void {
  const { logger, inCall } = options;
  const checkMs = options.checkMs ?? CHECK_MS;
  const histogram = options.longestDelay ? undefined : monitorEventLoopDelay({ resolution: 10 });
  histogram?.enable();
  const longestDelay =
    options.longestDelay ??
    (() => {
      // In nanoseconds, since the last reset.
      const longest = histogram!.max / 1e6;
      histogram!.reset();
      return longest;
    });
  const timer = setInterval(() => {
    const longest = longestDelay();
    if (!inCall() || !(longest >= HEARD_MS)) return;
    logger.warn(
      `Held up for as long as ${Math.round(longest)} ms in the last ${Math.round(checkMs / 1000)} seconds of this call. ` +
        'Audio goes out every 20 ms, so that was heard as a stutter: the machine is short of CPU, or something is blocking.',
    );
  }, checkMs);
  timer.unref();
  return () => {
    clearInterval(timer);
    histogram?.disable();
  };
}
