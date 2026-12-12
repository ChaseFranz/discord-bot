import type { Logger } from '../logging/logger.js';
import { describeError } from '../logging/logger.js';
import type { Clock } from '../util/time.js';
import { MusicError, type MusicHost, type MusicOutput, type MusicStatus, type Track, type TrackSource } from './types.js';

/**
 * A request acts on what the person knew when they asked, so that several people asking for the
 * same thing at about the same time ("skip this song") get it done once. A song is taken to be one
 * they had heard only if it started at least this long before they began asking: the audio takes a
 * moment to reach them, and someone who has just started talking made up their mind before that.
 */
export const REQUEST_GRACE_MS = 1_500;

/** When and by whom something was asked for. */
export interface MusicRequest {
  /** When the person started asking (began speaking, or sent the command). Unknown: act on things as they are now. */
  requestedAt?: number;
  /** Who asked, so that others asking for the same thing can be told. */
  by?: string;
}

export interface PlayResult {
  track: Track;
  /** 0: playing (or about to). */
  position: number;
  /** It was already queued, after they asked, for someone who asked for it at the same time: not queued twice. */
  alreadyQueued: boolean;
}

export interface SkipResult {
  /** What was skipped: the song playing, and the ones after it that were asked for too. Empty when nothing was. */
  skipped: Track[];
  /**
   * Nothing was skipped, because the song now playing (or about to) isn't one they had heard: it
   * started after they asked. The song they meant had gone already (see `previous`).
   */
  notHeardYet?: Track;
  /** The song skipped last, and who asked for that: when nothing was skipped, most likely the one they meant. */
  previous?: { track: Track; by: string | undefined };
}

interface GuildQueue {
  output: MusicOutput;
  /** tracks[0] is the one playing (or about to). */
  tracks: Track[];
  unsubscribe: Array<() => void>;
  /** When each track was queued. */
  addedAt: WeakMap<Track, number>;
  /** When tracks[0]'s turn came, and when it started playing (undefined while it is still being opened). */
  currentSince: number;
  playingSince: number | undefined;
  /** tracks[0] when it has been stopped to skip it, until the queue moves on. */
  skipping: Track | undefined;
  /** The song skipped last, and who asked. */
  lastSkip: { track: Track; by: string | undefined } | undefined;
  /** A track is being opened (startCurrent is running); it carries on with whatever is first next. */
  starting: boolean;
}

/** Per-guild music queues. Used by both the slash commands and the assistant's music tools. */
export class MusicService {
  private readonly queues = new Map<string, GuildQueue>();
  /** Per guild: settles once every song asked for so far has been queued (or has failed). */
  private readonly adding = new Map<string, Promise<void>>();

  constructor(
    private readonly host: MusicHost,
    private readonly source: TrackSource,
    private readonly logger: Logger,
    private readonly clock: Clock = Date.now,
  ) {}

  /**
   * Queues a track (URL or search). Returns the track and its position: 0 means it starts now. A
   * song already queued since the person asked (someone else asked for it at the same time) isn't
   * queued again: that one is returned, with `alreadyQueued`. Songs asked for together are looked
   * up at the same time (each can take seconds), but go into the queue in the order they were asked for.
   */
  async play(guildId: string, voiceChannelId: string, query: string, request: MusicRequest = {}): Promise<PlayResult> {
    const askedAt = request.requestedAt ?? this.clock();
    // Its place in line is taken now, before the lookup: it is queued once every song asked for before it has been.
    const before = this.adding.get(guildId) ?? Promise.resolve();
    let added!: () => void;
    const line = Promise.all([before, new Promise<void>((resolve) => (added = resolve))]).then(() => undefined);
    this.adding.set(guildId, line);
    let queued: { result: PlayResult; queue: GuildQueue };
    try {
      const resolved = await this.source.resolve(query);
      await before;
      if (!resolved) throw new MusicError(`No results found for "${query}".`);
      queued = await this.add(guildId, voiceChannelId, { ...resolved, requestedBy: request.by }, askedAt);
    } finally {
      added();
      if (this.adding.get(guildId) === line) this.adding.delete(guildId);
    }
    const { result, queue } = queued;
    // Unless the queue is still busy opening a track that was skipped: it carries on with this one.
    if (result.position === 0 && !result.alreadyQueued && !queue.starting) await this.startCurrent(guildId, queue);
    return result;
  }

  /** Puts a found track at the end of the guild's queue (or finds it there already). */
  private async add(guildId: string, voiceChannelId: string, track: Track, askedAt: number): Promise<{ result: PlayResult; queue: GuildQueue }> {
    let output: MusicOutput;
    try {
      output = await this.host.ensureOutput(guildId, voiceChannelId);
    } catch (error) {
      // It never made it into a queue.
      this.discard(track);
      throw error;
    }
    let queue = this.queues.get(guildId);
    if (!queue || queue.output !== output) {
      if (queue) this.dispose(guildId, queue);
      queue = this.createQueue(guildId, output);
    }
    const { tracks, addedAt } = queue;
    const same = tracks.findIndex((queued) => queued.url === track.url && (addedAt.get(queued) ?? -Infinity) > askedAt);
    if (same >= 0) {
      this.discard(track);
      return { result: { track: tracks[same]!, position: same, alreadyQueued: true }, queue };
    }
    tracks.push(track);
    addedAt.set(track, this.clock());
    const position = tracks.length - 1;
    if (position === 0) queue.currentSince = this.clock();
    return { result: { track, position, alreadyQueued: false }, queue };
  }

  /**
   * Skips the song playing, and with `songs` more than 1, that many in all. Only a song the person
   * had heard when they asked is skipped: if it has gone already (someone else asked at the same
   * time), the one after it plays on, and the result says why.
   */
  skip(guildId: string, request: MusicRequest & { songs?: number } = {}): SkipResult {
    const queue = this.requireQueue(guildId);
    const current = queue.tracks[0]!;
    if (queue.skipping === current) return { skipped: [], previous: queue.lastSkip };
    const heardFrom = queue.playingSince ?? queue.currentSince;
    if (request.requestedAt !== undefined && request.requestedAt < heardFrom + REQUEST_GRACE_MS) {
      return { skipped: [], notHeardYet: current, previous: queue.lastSkip };
    }

    const following = queue.tracks.splice(1, Math.max(0, Math.floor(request.songs ?? 1) - 1));
    for (const track of following) this.discard(track);
    queue.lastSkip = { track: current, by: request.by };
    if (queue.playingSince === undefined) {
      // Still being opened: it leaves the queue now, and startCurrent moves on when the opening ends.
      queue.tracks.shift();
      queue.currentSince = this.clock();
      this.discard(current);
    } else {
      // Stopping fires the idle event, which advances the queue.
      queue.skipping = current;
      queue.output.stop();
    }
    return { skipped: [current, ...following] };
  }

  pause(guildId: string): Track {
    const queue = this.requireQueue(guildId);
    if (queue.output.state === 'paused') throw new MusicError('The music is already paused.');
    if (!queue.output.pause()) throw new MusicError('Nothing is playing right now.');
    return queue.tracks[0]!;
  }

  resume(guildId: string): Track {
    const queue = this.requireQueue(guildId);
    if (queue.output.state !== 'paused') throw new MusicError('The music is not paused.');
    if (!queue.output.resume()) throw new MusicError('Could not resume the music, please try again.');
    return queue.tracks[0]!;
  }

  stop(guildId: string): number {
    const queue = this.requireQueue(guildId);
    const cleared = queue.tracks.length;
    this.dispose(guildId, queue);
    queue.output.stop();
    this.host.queueFinished(guildId);
    return cleared;
  }

  status(guildId: string): MusicStatus {
    const queue = this.queues.get(guildId);
    if (!queue || queue.tracks.length === 0) return { state: 'idle', current: undefined, upcoming: [] };
    return { state: queue.output.state, current: queue.tracks[0], upcoming: queue.tracks.slice(1) };
  }

  /** One-line description of what's playing, for the assistant's situation note. */
  describe(guildId: string): string {
    const { state, current, upcoming } = this.status(guildId);
    if (!current) return 'nothing playing';
    const more = upcoming.length > 0 ? ` (${upcoming.length} more queued)` : '';
    return `${state === 'paused' ? 'paused' : 'playing'} "${current.title}"${more}`;
  }

  /** Called by the host when the guild's voice connection goes away. */
  detach(guildId: string): void {
    const queue = this.queues.get(guildId);
    if (queue) this.dispose(guildId, queue);
  }

  private createQueue(guildId: string, output: MusicOutput): GuildQueue {
    const queue: GuildQueue = {
      output,
      tracks: [],
      unsubscribe: [],
      addedAt: new WeakMap(),
      currentSince: this.clock(),
      playingSince: undefined,
      skipping: undefined,
      lastSkip: undefined,
      starting: false,
    };
    queue.unsubscribe.push(
      output.onIdle(() => void this.advance(guildId, queue)),
      output.onError((error) => this.logger.warn(`Music playback error in guild ${guildId}: ${describeError(error)}`)),
    );
    this.queues.set(guildId, queue);
    return queue;
  }

  private async advance(guildId: string, queue: GuildQueue): Promise<void> {
    if (this.queues.get(guildId) !== queue) return;
    const over = queue.tracks.shift();
    if (over) this.discard(over);
    queue.skipping = undefined;
    queue.playingSince = undefined;
    queue.currentSince = this.clock();
    if (queue.tracks.length > 0) {
      if (!queue.starting) await this.startCurrent(guildId, queue);
    } else {
      this.dispose(guildId, queue);
      this.host.queueFinished(guildId);
    }
  }

  private async startCurrent(guildId: string, queue: GuildQueue): Promise<void> {
    queue.starting = true;
    try {
      // Skip over tracks whose stream can't be opened instead of stalling the queue.
      while (queue.tracks.length > 0 && this.queues.get(guildId) === queue) {
        const track = queue.tracks[0]!;
        try {
          const stream = await this.source.open(track);
          if (this.queues.get(guildId) !== queue) {
            stream.destroy();
            return;
          }
          // Skipped while it was being opened: on to whatever is first now.
          if (queue.tracks[0] !== track) {
            stream.destroy();
            continue;
          }
          queue.output.play(stream);
          queue.playingSince = this.clock();
          return;
        } catch (error) {
          this.logger.warn(`Could not open "${track.title}" (${track.url}): ${describeError(error)}`);
          if (queue.tracks[0] === track) {
            queue.tracks.shift();
            queue.currentSince = this.clock();
            this.discard(track);
          }
        }
      }
      if (this.queues.get(guildId) === queue && queue.tracks.length === 0) {
        this.dispose(guildId, queue);
        this.host.queueFinished(guildId);
      }
    } finally {
      queue.starting = false;
    }
  }

  private requireQueue(guildId: string): GuildQueue {
    const queue = this.queues.get(guildId);
    if (!queue || queue.tracks.length === 0) throw new MusicError('There is no song playing.');
    return queue;
  }

  private dispose(guildId: string, queue: GuildQueue): void {
    for (const unsubscribe of queue.unsubscribe) unsubscribe();
    queue.unsubscribe = [];
    for (const track of queue.tracks) this.discard(track);
    queue.tracks = [];
    if (this.queues.get(guildId) === queue) this.queues.delete(guildId);
  }

  /** Tells the source a track has left the queue, so whatever it is still preparing for it can stop. */
  private discard(track: Track): void {
    if (!this.source.discard) return;
    void Promise.resolve()
      .then(() => this.source.discard?.(track))
      .catch((error: unknown) => this.logger.warn(`Could not let go of "${track.title}": ${describeError(error)}`));
  }
}
