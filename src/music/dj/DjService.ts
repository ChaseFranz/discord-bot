import type { Logger } from '../../logging/logger.js';
import { describeError } from '../../logging/logger.js';
import type { BudgetGate } from '../../usage/UsageService.js';
import type { Schedule } from '../../util/schedule.js';
import type { MusicService } from '../MusicService.js';
import { MusicError, type Track } from '../types.js';
import type { DjBrief, DjSong, SongPicker } from './SongPicker.js';

/** The DJ adds a song of its own when fewer than this many are left, counting the one playing. */
export const DJ_LOW_WATER = 2;
/** How many of the songs played are told to the picker: the most recent. */
const REMEMBERED_SONGS = 30;
/** How many are kept at all, to keep a song from being played twice in a call. */
const KEPT_SONGS = 500;
/** When no song could be added, it tries again after this long, then twice as long each time, up to RETRY_MAX_MS. */
const RETRY_MS = 15_000;
const RETRY_MAX_MS = 5 * 60_000;
/** After this many tries in a row with nothing to show for them (about twenty minutes), it gives up. */
const MAX_FAILURES = 8;
const LONGEST_DIRECTION = 200;

export interface DjStatus {
  on: boolean;
  /** What people asked the music to be like ("90s punk rock"); undefined when nobody said. */
  direction: string | undefined;
}

/** DJ mode as the assistant's tools and the slash commands use it. */
export interface Dj {
  status(guildId: string): DjStatus;
  /**
   * Turns DJ mode on. Already on, a `direction` that differs from the one it has steers it: its
   * picks that haven't started are taken out (`dropped`) and chosen again.
   */
  turnOn(guildId: string, options?: { direction?: string; by?: string }): { was: DjStatus; now: DjStatus; dropped: number };
  /** Turns it off, taking its picks that haven't started out of the queue. False when it wasn't on. */
  turnOff(guildId: string): boolean;
}

/** The parts of the music the DJ works with. */
export type DjMusic = Pick<MusicService, 'status' | 'inCall' | 'addPick' | 'dropPicks' | 'observe' | 'keepGoing' | 'alsoDescribe'>;

export interface DjServiceDeps {
  music: DjMusic;
  picker: SongPicker;
  budget: BudgetGate;
  logger: Logger;
  schedule: Schedule;
}

interface Heard {
  title: string;
  url: string;
  askedBy: string | undefined;
  dj: boolean;
  skippedAfterMs: number | undefined;
}

/** One call's DJ. */
interface Booth {
  on: boolean;
  direction: string | undefined;
  /** Goes up whenever picks being made are no longer wanted: it was steered, or turned off. */
  generation: number;
  /** A song is being picked. Whatever happens to the queue meanwhile, the loop doing that sees it (see fill). */
  filling: boolean;
  failures: number;
  /** Why the last try to add a song came to nothing, for as long as that is how things stand. */
  problem: string | undefined;
  cancelRetry: (() => void) | undefined;
  /** What has played in this call, oldest first, whether or not the DJ was on. */
  played: Heard[];
}

/**
 * DJ mode: Nimbus keeps the music going in a call by adding songs of its own.
 *
 * It is a choice, off until someone turns it on, and its picks are only ever a fallback: one is
 * added when fewer than two songs are left, and whatever a person asks for plays before any pick
 * that hasn't started (the queue sees to that, see MusicService). People can steer it ("something
 * calmer"): the picks waiting are then chosen again. A pick that gets skipped is told to the
 * picker, which takes it as a sign to change course.
 *
 * It listens to the music all call long, DJ or not, so that when it is turned on it knows what
 * people have been playing. Stopping the music turns it off: "stop" means no more music.
 */
export class DjService implements Dj {
  private readonly booths = new Map<string, Booth>();

  constructor(private readonly deps: DjServiceDeps) {
    deps.music.observe({
      started: (guildId, track) => this.heard(guildId, track),
      skipped: (guildId, track, playedMs) => this.skipped(guildId, track, playedMs),
      changed: (guildId) => this.topUp(guildId),
      stopped: (guildId) => {
        if (this.turnOff(guildId)) deps.logger.info(`DJ mode is off in guild ${guildId}: the music was stopped.`);
      },
    });
    deps.music.alsoDescribe((guildId) => this.note(guildId));
  }

  status(guildId: string): DjStatus {
    const booth = this.booths.get(guildId);
    return { on: booth?.on ?? false, direction: booth?.on ? booth.direction : undefined };
  }

  turnOn(guildId: string, options: { direction?: string; by?: string } = {}): { was: DjStatus; now: DjStatus; dropped: number } {
    const { music, logger } = this.deps;
    const booth = this.booth(guildId);
    const was = this.status(guildId);
    const direction = tidy(options.direction);
    const by = options.by ? `, asked by ${options.by}` : '';
    let dropped = 0;
    if (!booth.on) {
      booth.on = true;
      booth.direction = direction;
      booth.generation++;
      music.keepGoing(guildId, true);
      logger.info(`DJ mode is on in guild ${guildId}${direction ? ` (direction: ${direction})` : ''}${by}.`);
    } else if (direction !== undefined && direction !== booth.direction) {
      booth.direction = direction;
      booth.generation++;
      dropped = music.dropPicks(guildId);
      logger.info(`The DJ in guild ${guildId} was steered (direction: ${direction})${by}.`);
    }
    // Asked for again: whatever kept it from adding a song is tried afresh, now.
    this.forgetFailures(booth);
    this.topUp(guildId);
    return { was, now: this.status(guildId), dropped };
  }

  turnOff(guildId: string): boolean {
    const booth = this.booths.get(guildId);
    if (!booth?.on) return false;
    booth.on = false;
    booth.direction = undefined;
    booth.generation++;
    this.forgetFailures(booth);
    this.deps.music.dropPicks(guildId);
    this.deps.music.keepGoing(guildId, false);
    return true;
  }

  /** The call is over: the next one starts with DJ mode off and nothing remembered. */
  sessionEnded(guildId: string): void {
    const booth = this.booths.get(guildId);
    if (!booth) return;
    booth.on = false;
    booth.generation++;
    this.forgetFailures(booth);
    this.booths.delete(guildId);
  }

  // ---------------------------------------------------------------------------

  private booth(guildId: string): Booth {
    let booth = this.booths.get(guildId);
    if (!booth) {
      booth = { on: false, direction: undefined, generation: 0, filling: false, failures: 0, problem: undefined, cancelRetry: undefined, played: [] };
      this.booths.set(guildId, booth);
    }
    return booth;
  }

  /**
   * What the assistant's situation note says about DJ mode: nothing while it is off. While no song
   * can be added it says why, so that Nimbus can tell people who ask where the music went.
   */
  private note(guildId: string): string | undefined {
    const booth = this.booths.get(guildId);
    if (!booth?.on) return undefined;
    const trouble = booth.problem ? `. Right now no song can be added, which is tried again by itself: ${booth.problem}` : '';
    return `DJ mode is on${booth.direction ? ` (direction: ${booth.direction})` : ''}: you add a song yourself whenever fewer than ${DJ_LOW_WATER} are left${trouble}`;
  }

  private heard(guildId: string, track: Track): void {
    const { played } = this.booth(guildId);
    played.push({ title: track.title, url: track.url, askedBy: track.requestedBy, dj: track.dj === true, skippedAfterMs: undefined });
    if (played.length > KEPT_SONGS) played.shift();
  }

  private skipped(guildId: string, track: Track, playedMs: number): void {
    const last = this.booths.get(guildId)?.played.at(-1);
    // Skipped before it had started (while it was still being opened): it was never heard.
    if (!last || last.url !== track.url || last.skippedAfterMs !== undefined) return;
    last.skippedAfterMs = playedMs;
    if (last.dj) this.deps.logger.info(`A DJ pick, "${track.title}", was skipped after ${Math.round(playedMs / 1000)} s.`);
  }

  private forgetFailures(booth: Booth): void {
    booth.failures = 0;
    booth.problem = undefined;
    booth.cancelRetry?.();
    booth.cancelRetry = undefined;
  }

  private songsLeft(guildId: string): number {
    const { current, upcoming } = this.deps.music.status(guildId);
    return (current ? 1 : 0) + upcoming.length;
  }

  /**
   * Adds a song if DJ mode is on and too few are left. While it waits to try again after a failure,
   * it waits; and while a song is being picked, the loop doing that looks at the queue again itself.
   */
  private topUp(guildId: string): void {
    const booth = this.booths.get(guildId);
    if (!booth?.on || booth.cancelRetry || booth.filling) return;
    void this.fill(guildId, booth);
  }

  /** Picks songs, one after another, for as long as fewer than DJ_LOW_WATER are left. */
  private async fill(guildId: string, booth: Booth): Promise<void> {
    const { logger } = this.deps;
    booth.filling = true;
    try {
      // The queue is looked at afresh after every pick: it may have changed while that one was made.
      while (booth.on && this.booths.get(guildId) === booth && this.songsLeft(guildId) < DJ_LOW_WATER) {
        if (!this.deps.music.inCall(guildId)) {
          this.turnOff(guildId);
          logger.info(`DJ mode is off in guild ${guildId}: there is no call to play in.`);
          return;
        }
        if (this.deps.budget.isPaused(guildId)) {
          this.turnOff(guildId);
          logger.info(`DJ mode is off in guild ${guildId}: today's budget is used up.`);
          return;
        }
        const generation = booth.generation;
        let outcome: 'added' | 'stale' | string;
        // Why no song was added, in words fit for people. What goes wrong unexpectedly is for the log only.
        let problem = 'something went wrong while a song was being chosen or found';
        try {
          outcome = await this.pickOne(guildId, booth, generation);
          problem = outcome;
        } catch (error) {
          outcome = describeError(error);
        }
        // Steered or turned off meanwhile: whatever came of that pick, look again at what is wanted now.
        if (outcome === 'stale' || booth.generation !== generation) continue;
        if (outcome === 'added') {
          booth.failures = 0;
          booth.problem = undefined;
          continue;
        }
        this.failed(guildId, booth, outcome, problem);
        return;
      }
    } finally {
      booth.filling = false;
    }
  }

  /** Chooses a song and queues it. Returns 'added', 'stale' (it was steered or turned off meanwhile), or why nothing was added. */
  private async pickOne(guildId: string, booth: Booth, generation: number): Promise<string> {
    const { music, picker, logger } = this.deps;
    const picks = await picker.pick(guildId, this.brief(guildId, booth));
    let why = 'nothing was suggested';
    for (const pick of picks) {
      if (booth.generation !== generation) return 'stale';
      try {
        // Found, it is still only queued if it is wanted: not if it has played, or the DJ was told something else meanwhile.
        const added = await music.addPick(guildId, pick, (found) => booth.generation !== generation || this.known(guildId, booth, found));
        if (added) {
          logger.info(`The DJ added "${added.track.title}" in guild ${guildId}.`);
          return 'added';
        }
        why = `"${pick}" has been played already`;
      } catch (error) {
        if (!(error instanceof MusicError)) throw error;
        why = error.message;
      }
    }
    return booth.generation === generation ? why : 'stale';
  }

  /** `why` is for the log; `problem` is the same in words fit for people (see Booth.problem). */
  private failed(guildId: string, booth: Booth, why: string, problem: string): void {
    const { logger, schedule } = this.deps;
    booth.failures++;
    booth.problem = problem;
    if (booth.failures >= MAX_FAILURES) {
      this.turnOff(guildId);
      logger.warn(`DJ mode is off in guild ${guildId}: no song could be added in ${MAX_FAILURES} tries (${why}).`);
      return;
    }
    const delay = Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** (booth.failures - 1));
    logger.warn(`The DJ couldn't add a song in guild ${guildId} (${why}). Trying again in ${Math.round(delay / 1000)} s.`);
    booth.cancelRetry = schedule(() => {
      booth.cancelRetry = undefined;
      this.topUp(guildId);
    }, delay);
  }

  /** Whether a song has been played in this call, or is in the queue now. */
  private known(guildId: string, booth: Booth, found: Track): boolean {
    if (booth.played.some((song) => song.url === found.url)) return true;
    const { current, upcoming } = this.deps.music.status(guildId);
    return current?.url === found.url || upcoming.some((track) => track.url === found.url);
  }

  private brief(guildId: string, booth: Booth): DjBrief {
    const { current, upcoming } = this.deps.music.status(guildId);
    const played = booth.played.slice();
    // The song playing now is told on its own.
    if (current && played.at(-1)?.url === current.url) played.pop();
    return {
      direction: booth.direction,
      played: played.slice(-REMEMBERED_SONGS).map((song) => ({
        title: song.title,
        askedBy: song.askedBy,
        dj: song.dj,
        ...(song.skippedAfterMs === undefined ? {} : { skippedAfterSeconds: song.skippedAfterMs / 1000 }),
      })),
      playing: current ? songOf(current) : undefined,
      queued: upcoming.map(songOf),
    };
  }
}

function songOf(track: Track): DjSong {
  return { title: track.title, askedBy: track.requestedBy, dj: track.dj === true };
}

/** A direction as it is kept: one line, not too long; nothing at all when it says nothing. */
function tidy(direction: string | undefined): string | undefined {
  const tidied = direction?.replace(/\s+/g, ' ').trim().slice(0, LONGEST_DIRECTION);
  return tidied ? tidied : undefined;
}
