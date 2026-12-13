import type { Logger } from '../logging/logger.js';
import { describeError } from '../logging/logger.js';
import type { Clock } from '../util/time.js';
import { MusicError, type MusicHost, type MusicOutput, type MusicStatus, type Track, type TrackSource } from './types.js';
import { DEFAULT_VOLUME, clampVolume } from './volume.js';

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

/** Where a song asked for goes: at the end of the queue, straight after the one playing, or on now in its place. */
export const PLAY_WHEN = ['last', 'next', 'now'] as const;
export type PlayWhen = (typeof PLAY_WHEN)[number];

export interface PlayResult {
  track: Track;
  /** 0: playing (or about to). */
  position: number;
  /** It was already queued, after they asked, for someone who asked for it at the same time: not queued twice. */
  alreadyQueued: boolean;
  /** It was in the queue already and was moved up (asked for 'next' or 'now'), rather than queued a second time. */
  moved?: boolean;
  /** The song it took over from (asked for 'now'). */
  replaced?: Track;
}

/**
 * Told what happens to the music, as it happens: how a DJ knows when to add a song (see DjService).
 * A listener must not throw; one that does is logged and the others are still told.
 */
export interface MusicObserver {
  /** A song has started playing. */
  started?(guildId: string, track: Track): void;
  /** A song was cut short (skipped, removed as it played, or replaced by one asked for "now") after playing this long. */
  skipped?(guildId: string, track: Track, playedMs: number): void;
  /** There are more or fewer songs than there were: one was added, taken out, or finished. */
  changed?(guildId: string): void;
  /** Someone stopped the music (the queue did not just run out). */
  stopped?(guildId: string): void;
}

export interface RemoveResult {
  track: Track;
  /** It was the one playing (its turn had come since they asked), so it was skipped. */
  wasPlaying: boolean;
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
  /** For tracks put next in line ('next', 'now'): when the request that put them there was made. */
  placedNext: WeakMap<Track, number>;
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

/** How many of the songs still to come the situation note lists. */
const DESCRIBED_SONGS = 12;

/** A song as the assistant is told of it: its title, its id, and who asked for it (or that it is the DJ's, which is its own, pick). */
export function labelled(track: Track): string {
  const details = [track.id === undefined ? undefined : `id ${track.id}`, track.dj ? 'your pick as DJ' : track.requestedBy].filter((detail) => detail !== undefined);
  return `"${track.title}"${details.length > 0 ? ` (${details.join(', ')})` : ''}`;
}

/** Per-guild music queues. Used by both the slash commands and the assistant's music tools. */
export class MusicService {
  private readonly queues = new Map<string, GuildQueue>();
  /** Per guild: settles once every song asked for so far has been queued (or has failed). */
  private readonly adding = new Map<string, Promise<void>>();
  /** Per guild: when the queue was last cleared or stopped. Songs asked for before that and found after it are dropped. */
  private readonly clearedAt = new Map<string, number>();
  /** Per guild: the id given to the song queued last (see Track.id). */
  private readonly lastId = new Map<string, number>();
  private readonly observers = new Set<MusicObserver>();
  /** Guilds where something adds songs by itself (DJ mode): there, running out of songs isn't the end of the music. */
  private readonly keptGoing = new Set<string>();
  /** More to say in the situation note (see describe). */
  private readonly notes: Array<(guildId: string) => string | undefined> = [];

  constructor(
    private readonly host: MusicHost,
    private readonly source: TrackSource,
    private readonly logger: Logger,
    private readonly clock: Clock = Date.now,
    /** For shuffling: a number from 0 up to, not including, 1. */
    private readonly random: () => number = Math.random,
  ) {}

  /**
   * Queues a track (URL or search). Returns the track and its position: 0 means it starts now. A
   * song already queued since the person asked (someone else asked for it at the same time) isn't
   * queued again: that one is returned, with `alreadyQueued`. Songs asked for together are looked
   * up at the same time (each can take seconds), but go into the queue in the order they were asked for.
   *
   * With `when: 'next'` it goes straight after the song playing (several asked for at once keep their
   * order there), and with 'now' it also takes over from the song playing. A song already waiting in
   * the queue is moved up rather than queued twice.
   */
  async play(guildId: string, voiceChannelId: string, query: string, request: MusicRequest & { when?: PlayWhen } = {}): Promise<PlayResult> {
    // Without `unless`, a song that is found is always queued (or the reason it wasn't is thrown).
    return (await this.enqueue(guildId, voiceChannelId, query, request))!;
  }

  /**
   * Queues one of the DJ's own picks, in the call the bot is in (it never joins one for this): at
   * the end of the queue, and so after everything people asked for. `unless` is asked once the
   * song has been found: true means it isn't wanted after all (it has been played already, or the
   * DJ was told something else meanwhile), and then nothing is queued and nothing is returned.
   */
  async addPick(guildId: string, query: string, unless: (found: Track) => boolean = () => false): Promise<PlayResult | undefined> {
    return this.enqueue(guildId, undefined, query, { dj: true, unless });
  }

  /** Whether the bot is in a call in this guild, where music could play. */
  inCall(guildId: string): boolean {
    return this.host.currentOutput(guildId) !== undefined;
  }

  /** Joins `voiceChannelId` for music if the bot isn't in a call. It says so (a MusicError) if it is in another channel. */
  async join(guildId: string, voiceChannelId: string): Promise<void> {
    await this.host.ensureOutput(guildId, voiceChannelId);
  }

  /**
   * Why no song can be fetched right now, in words for people; undefined when one can. Asking for a
   * song says the same (see play): this is for whatever promises songs without asking for one yet.
   */
  async blocker(): Promise<string | undefined> {
    return this.source.blocker?.();
  }

  private async enqueue(
    guildId: string,
    voiceChannelId: string | undefined,
    query: string,
    request: MusicRequest & { when?: PlayWhen; dj?: boolean; unless?: (found: Track) => boolean },
  ): Promise<PlayResult | undefined> {
    const askedAt = request.requestedAt ?? this.clock();
    // Its place in line is taken now, before the lookup: it is queued once every song asked for before it has been.
    const before = this.adding.get(guildId) ?? Promise.resolve();
    let added: () => void = () => undefined;
    let line: Promise<void> | undefined;
    // A pick of the DJ's waits its turn like that too, but it takes no place in the line: what people
    // ask for while it is being found doesn't wait for it.
    if (!request.dj) {
      line = Promise.all([before, new Promise<void>((resolve) => (added = resolve))]).then(() => undefined);
      this.adding.set(guildId, line);
    }
    let queued: { result: PlayResult; queue: GuildQueue; start: boolean };
    try {
      const resolved = await this.source.resolve(query);
      await before;
      if (!resolved) throw new MusicError(`No results found for "${query}".`);
      const track: Track = { ...resolved, requestedBy: request.by, ...(request.dj ? { dj: true } : {}) };
      if (askedAt < (this.clearedAt.get(guildId) ?? -Infinity)) {
        // Found too late: the queue was cleared, or the music stopped, after it was asked for.
        this.discard(track);
        throw new MusicError(`"${track.title}" wasn't added: the queue was cleared after it was asked for.`);
      }
      if (request.unless?.(track)) {
        this.discard(track);
        return undefined;
      }
      queued = await this.add(guildId, voiceChannelId, track, askedAt, request.when ?? 'last');
    } finally {
      added();
      if (line && this.adding.get(guildId) === line) this.adding.delete(guildId);
    }
    const { result, queue, start } = queued;
    this.tell((observer) => observer.changed?.(guildId));
    // Unless the queue is still busy opening a track that was skipped: it carries on with this one.
    if (start && !queue.starting) await this.startCurrent(guildId, queue);
    return result;
  }

  /**
   * Puts a found track in the guild's queue, at the end or next in line (or finds it there
   * already). `start` says it is first in an idle queue, so it has to be started.
   */
  private async add(
    guildId: string,
    voiceChannelId: string | undefined,
    track: Track,
    askedAt: number,
    when: PlayWhen,
  ): Promise<{ result: PlayResult; queue: GuildQueue; start: boolean }> {
    let output: MusicOutput;
    try {
      // Without a channel to join (the DJ's own picks), only the call the bot is already in will do.
      const current = voiceChannelId === undefined ? this.host.currentOutput(guildId) : await this.host.ensureOutput(guildId, voiceChannelId);
      if (!current) throw new MusicError("I'm not in a voice channel.");
      output = current;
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
    const { tracks, addedAt, placedNext } = queue;
    const current = tracks[0];
    // Where 'next' and 'now' put a song: after the song playing, and after any others the same
    // request put there ("play A and B next" plays A, then B).
    let position = 1;
    while (position < tracks.length && placedNext.get(tracks[position]!) === askedAt) position++;
    // The first of a request for 'now' takes over from the song playing; the rest follow it.
    const takesOver =
      when === 'now' && current !== undefined && position === 1 && placedNext.get(current) !== askedAt && queue.skipping !== current;
    // Asked for twice at the same time (two people, or one reply calling twice): queued once. Unless
    // this request wants it sooner than where the other one put it: then it moves up (below). A pick
    // of the DJ's that is still waiting doesn't count as asked for: the person's request takes it over.
    const same = tracks.findIndex(
      (queued, index) =>
        queued.url === track.url &&
        ((addedAt.get(queued) ?? -Infinity) > askedAt || placedNext.get(queued) === askedAt) &&
        !(index >= 1 && queued.dj === true && !track.dj),
    );
    if (same >= 0 && (when === 'last' || same <= (takesOver ? 0 : position))) {
      this.discard(track);
      return { result: { track: tracks[same]!, position: Math.max(0, same - this.leaving(queue)), alreadyQueued: true }, queue, start: false };
    }
    if (when === 'last' || current === undefined) {
      // What a person asks for goes ahead of every pick of the DJ's that hasn't started: its picks
      // are only there for when nobody is asking. A pick of this very song gives way to the request.
      const pick = track.dj ? -1 : tracks.findIndex((queued, index) => index >= 1 && queued.dj === true && queued.url === track.url);
      if (pick >= 0) this.discard(tracks.splice(pick, 1)[0]!);
      const firstPick = track.dj ? -1 : tracks.findIndex((queued, index) => index >= 1 && queued.dj === true);
      const at = firstPick < 0 ? tracks.length : firstPick;
      tracks.splice(at, 0, this.numbered(guildId, track));
      addedAt.set(track, this.clock());
      if (when !== 'last') placedNext.set(track, askedAt);
      if (at === 0) queue.currentSince = this.clock();
      return { result: { track, position: at, alreadyQueued: false }, queue, start: at === 0 };
    }

    // Waiting in the queue already: it moves up, rather than playing twice.
    const waiting = tracks.findIndex((queued, index) => index >= position && queued.url === track.url);
    let placed = track;
    if (waiting >= 0) {
      placed = tracks.splice(waiting, 1)[0]!;
      // A pick of the DJ's that someone now asks for is theirs from here on.
      if (placed.dj && !track.dj) {
        delete placed.dj;
        if (track.requestedBy === undefined) delete placed.requestedBy;
        else placed.requestedBy = track.requestedBy;
      }
      this.discard(track);
    } else {
      this.numbered(guildId, track);
      addedAt.set(track, this.clock());
    }
    tracks.splice(position, 0, placed);
    placedNext.set(placed, askedAt);
    // The song playing gives way; the queue then moves on to this one by itself (see leave).
    if (takesOver) this.leave(guildId, queue, current, track.requestedBy);
    return {
      result: {
        track: placed,
        position: tracks.indexOf(placed) - this.leaving(queue),
        alreadyQueued: false,
        ...(waiting >= 0 ? { moved: true } : {}),
        ...(takesOver ? { replaced: current } : {}),
      },
      queue,
      start: false,
    };
  }

  /** 1 while the song playing is on its way out (see leave): everything after it is then one place nearer. */
  private leaving(queue: GuildQueue): number {
    return queue.skipping !== undefined && queue.tracks[0] === queue.skipping ? 1 : 0;
  }

  /** Gives a track its id in this guild's queue. */
  private numbered(guildId: string, track: Track): Track {
    const id = (this.lastId.get(guildId) ?? 0) + 1;
    this.lastId.set(guildId, id);
    track.id = id;
    return track;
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
    this.leave(guildId, queue, current, request.by);
    this.tell((observer) => observer.changed?.(guildId));
    return { skipped: [current, ...following] };
  }

  /** Has the song playing (or being opened) give way to the next in the queue. */
  private leave(guildId: string, queue: GuildQueue, current: Track, by: string | undefined): void {
    queue.lastSkip = { track: current, by };
    const playedMs = queue.playingSince === undefined ? 0 : this.clock() - queue.playingSince;
    this.tell((observer) => observer.skipped?.(guildId, current, playedMs));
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
  }

  /**
   * Moves a waiting song (by its id, see Track.id) to `position` among the songs still to
   * come: 1 plays next, and anything past the end is last. Returns the song and where it is now.
   */
  move(guildId: string, id: number, position: number): { track: Track; position: number } {
    const queue = this.requireQueue(guildId);
    const from = this.indexOf(queue, id);
    const track = queue.tracks[from]!;
    if (from === 0) throw new MusicError(`"${track.title}" is the song playing now, so there is nowhere to move it.`);
    queue.tracks.splice(from, 1);
    const to = Math.max(1, Math.min(queue.tracks.length, Math.floor(position)));
    queue.tracks.splice(to, 0, track);
    return { track, position: to };
  }

  /** Takes a song (by its id) out of the queue. If its turn has come, it is skipped. */
  remove(guildId: string, id: number, request: MusicRequest = {}): RemoveResult {
    const queue = this.requireQueue(guildId);
    const index = this.indexOf(queue, id);
    const track = queue.tracks[index]!;
    if (index === 0) {
      if (queue.skipping !== track) this.leave(guildId, queue, track, request.by);
      return { track, wasPlaying: true };
    }
    queue.tracks.splice(index, 1);
    this.discard(track);
    this.tell((observer) => observer.changed?.(guildId));
    return { track, wasPlaying: false };
  }

  /** Takes the DJ's own picks that haven't started out of the queue (it was told something else, or to stop). Returns how many. */
  dropPicks(guildId: string): number {
    const queue = this.queues.get(guildId);
    if (!queue) return 0;
    let dropped = 0;
    for (let index = queue.tracks.length - 1; index >= 1; index--) {
      if (!queue.tracks[index]!.dj) continue;
      this.discard(queue.tracks.splice(index, 1)[0]!);
      dropped++;
    }
    if (dropped > 0) this.tell((observer) => observer.changed?.(guildId));
    return dropped;
  }

  /** Puts the songs still to come in a random order. Returns them in their new order. */
  shuffle(guildId: string): Track[] {
    const queue = this.requireQueue(guildId);
    const upcoming = queue.tracks.slice(1);
    if (upcoming.length < 2) throw new MusicError(upcoming.length === 0 ? 'Nothing is queued after this song, so there is nothing to shuffle.' : 'Only one song is queued after this one, so there is nothing to shuffle.');
    for (let i = upcoming.length - 1; i > 0; i--) {
      const j = Math.floor(this.random() * (i + 1));
      [upcoming[i], upcoming[j]] = [upcoming[j]!, upcoming[i]!];
    }
    queue.tracks.splice(1, upcoming.length, ...upcoming);
    return upcoming;
  }

  /**
   * Empties the queue but lets the song playing finish. Songs asked for before this and still
   * being looked up are dropped too, when they are found. Returns how many were taken out.
   */
  clearUpcoming(guildId: string, request: MusicRequest = {}): number {
    const queue = this.queues.get(guildId);
    if ((!queue || queue.tracks.length === 0) && !this.adding.has(guildId)) throw new MusicError('There is no song playing.');
    this.clearedAt.set(guildId, request.requestedAt ?? this.clock());
    const cleared = queue ? queue.tracks.splice(1) : [];
    for (const track of cleared) this.discard(track);
    this.tell((observer) => observer.changed?.(guildId));
    return cleared.length;
  }

  /** How loud music is in the guild's call, in percent of the default. */
  volume(guildId: string): number {
    return this.host.currentOutput(guildId)?.volume ?? DEFAULT_VOLUME;
  }

  /**
   * Sets how loud music is in the call the bot is in, from now on (mid-song included) until the
   * call ends: the next call starts at the default again. Returns what it was and what it is now.
   */
  setVolume(guildId: string, percent: number): { from: number; to: number } {
    const output = this.host.currentOutput(guildId);
    if (!output) throw new MusicError("I'm not in a voice channel, so there is no music volume to change.");
    const from = output.volume;
    const to = clampVolume(percent);
    output.setVolume(to);
    return { from, to };
  }

  /** Where the song with that id is in the queue. */
  private indexOf(queue: GuildQueue, id: number): number {
    const index = queue.tracks.findIndex((track) => track.id === id);
    if (index < 0) throw new MusicError(`No song with id ${id} is in the queue: it may have finished, or been skipped or removed already.`);
    return index;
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

  /**
   * Stops the music and empties the queue. Songs asked for before this and still being looked up
   * are dropped when they are found, instead of starting to play after the music was stopped.
   */
  stop(guildId: string, request: MusicRequest = {}): number {
    const queue = this.queues.get(guildId);
    const playing = queue !== undefined && queue.tracks.length > 0;
    if (!playing && !this.adding.has(guildId)) throw new MusicError('There is no song playing.');
    this.clearedAt.set(guildId, request.requestedAt ?? this.clock());
    // Counted first: a DJ takes its own songs out when it is told (they were stopped all the same).
    const cleared = playing ? queue.tracks.length : 0;
    // Before anything else is done: whatever was keeping the music going (a DJ) stops doing so.
    this.tell((observer) => observer.stopped?.(guildId));
    if (!playing) return 0;
    this.dispose(guildId, queue);
    queue.output.stop();
    this.host.queueFinished(guildId);
    return cleared;
  }

  /** Has `observer` told what happens to the music from now on. Returns how to stop that. */
  observe(observer: MusicObserver): () => void {
    this.observers.add(observer);
    return () => void this.observers.delete(observer);
  }

  /**
   * Says whether something is adding songs by itself in this guild (DJ mode). While it is, the
   * queue running out is not the end of the music, so the bot doesn't leave the call over it. Turned
   * off with nothing playing, the music is over after all.
   */
  keepGoing(guildId: string, on: boolean): void {
    if (on) {
      this.keptGoing.add(guildId);
      return;
    }
    if (!this.keptGoing.delete(guildId)) return;
    const queue = this.queues.get(guildId);
    if ((!queue || queue.tracks.length === 0) && !this.adding.has(guildId)) this.host.queueFinished(guildId);
  }

  /** Adds to what the situation note says about the music (see describe): `note` returns a few words, or nothing. */
  alsoDescribe(note: (guildId: string) => string | undefined): void {
    this.notes.push(note);
  }

  private tell(what: (observer: MusicObserver) => void): void {
    for (const observer of this.observers) {
      try {
        what(observer);
      } catch (error) {
        this.logger.warn(`Something watching the music failed: ${describeError(error)}`);
      }
    }
  }

  /** The queue has run out. Unless something will add to it by itself (see keepGoing), the music is over. */
  private ranOut(guildId: string): void {
    if (!this.keptGoing.has(guildId)) this.host.queueFinished(guildId);
  }

  status(guildId: string): MusicStatus {
    const queue = this.queues.get(guildId);
    if (!queue || queue.tracks.length === 0) return { state: 'idle', current: undefined, upcoming: [] };
    return { state: queue.output.state, current: queue.tracks[0], upcoming: queue.tracks.slice(1) };
  }

  /**
   * What's playing and what is queued, on one line, for the assistant's situation note: each song
   * with its id, so the assistant can say which one to move or remove.
   */
  describe(guildId: string): string {
    const { state, current, upcoming } = this.status(guildId);
    const volume = this.volume(guildId);
    const more = this.notes.map((note) => note(guildId)).filter((note) => note !== undefined && note.length > 0);
    const loudness = [...(volume === DEFAULT_VOLUME ? [] : [`volume ${volume}%`]), ...more].map((part) => `; ${part}`).join('');
    if (!current) return `nothing playing${loudness}`;
    const listed = upcoming.slice(0, DESCRIBED_SONGS).map((track, index) => `${index + 1}. ${labelled(track)}`);
    if (upcoming.length > DESCRIBED_SONGS) listed.push(`and ${upcoming.length - DESCRIBED_SONGS} more`);
    const next = upcoming.length > 0 ? `; up next: ${listed.join(', ')}` : '; nothing queued after it';
    return `${state === 'paused' ? 'paused' : 'playing'} ${labelled(current)}${next}${loudness}`;
  }

  /** Called by the host when the guild's voice connection goes away. */
  detach(guildId: string): void {
    const queue = this.queues.get(guildId);
    if (queue) this.dispose(guildId, queue);
    // The next call starts afresh.
    this.clearedAt.delete(guildId);
    this.lastId.delete(guildId);
    this.keptGoing.delete(guildId);
  }

  private createQueue(guildId: string, output: MusicOutput): GuildQueue {
    const queue: GuildQueue = {
      output,
      tracks: [],
      unsubscribe: [],
      addedAt: new WeakMap(),
      placedNext: new WeakMap(),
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
      this.tell((observer) => observer.changed?.(guildId));
      if (!queue.starting) await this.startCurrent(guildId, queue);
    } else {
      this.dispose(guildId, queue);
      this.ranOut(guildId);
      this.tell((observer) => observer.changed?.(guildId));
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
          this.tell((observer) => observer.started?.(guildId, track));
          return;
        } catch (error) {
          this.logger.warn(`Could not open "${track.title}" (${track.url}): ${describeError(error)}`);
          if (queue.tracks[0] === track) {
            queue.tracks.shift();
            queue.currentSince = this.clock();
            this.discard(track);
          }
          this.tell((observer) => observer.changed?.(guildId));
        }
      }
      if (this.queues.get(guildId) === queue && queue.tracks.length === 0) {
        this.dispose(guildId, queue);
        this.ranOut(guildId);
        this.tell((observer) => observer.changed?.(guildId));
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
