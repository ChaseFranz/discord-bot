import { Readable } from 'node:stream';
import { DJ_LOW_WATER, DjService } from '../../src/music/dj/DjService.js';
import type { DjBrief, SongPicker } from '../../src/music/dj/SongPicker.js';
import { MusicService } from '../../src/music/MusicService.js';
import { MusicError, type MusicHost, type MusicOutput, type PlaybackState, type Track, type TrackSource } from '../../src/music/types.js';
import type { Logger } from '../../src/logging/logger.js';
import { fakeClock, fakeSchedule, silentLogger } from '../helpers.js';

/** A player that plays whatever it is given until told the song has finished. */
class FakePlayer implements MusicOutput {
  state: PlaybackState = 'idle';
  readonly played: string[] = [];
  volume = 100;
  private idleListeners: Array<() => void> = [];
  setVolume(percent: number) {
    this.volume = percent;
  }
  play(stream: Readable) {
    this.played.push(String(stream.read()));
    this.state = 'playing';
  }
  stop() {
    const was = this.state;
    this.state = 'idle';
    if (was !== 'idle') this.idleListeners.forEach((listener) => listener());
  }
  pause() {
    return false;
  }
  resume() {
    return false;
  }
  onIdle(listener: () => void) {
    this.idleListeners.push(listener);
    return () => {
      this.idleListeners = this.idleListeners.filter((kept) => kept !== listener);
    };
  }
  onError() {
    return () => undefined;
  }
  /** The song playing comes to its end. */
  finish() {
    this.stop();
  }
}

/** Lets everything that is waiting on a promise or a timer of zero run. */
const settle = async () => {
  for (let round = 0; round < 12; round++) await new Promise((resolve) => setImmediate(resolve));
};

describe('DjService', () => {
  let clock: ReturnType<typeof fakeClock>;
  let schedule: ReturnType<typeof fakeSchedule>;
  let player: FakePlayer;
  let inCall: boolean;
  let left: string[];
  /** Songs that can't be found, and what finding one fails with instead (a helper that isn't running, say). */
  let missing: Set<string>;
  let findingFails: Error | undefined;
  /** Held back until released: a song that takes a while to find. */
  let slow: Map<string, () => void>;
  /** Held back until released: a song that takes a while to start once its turn has come. */
  let opening: Map<string, () => void>;
  let music: MusicService;
  /** What the picker suggests each time it is asked, in turn; then "extra 1", "extra 2", ... */
  let suggestions: string[][];
  let briefs: DjBrief[];
  let paused: boolean;
  let logged: string[];
  let dj: DjService;

  const titles = () => {
    const { current, upcoming } = music.status('g');
    return [current, ...upcoming].filter((track): track is Track => track !== undefined).map((track) => `${track.title}${track.dj ? '*' : ''}`);
  };

  beforeEach(() => {
    clock = fakeClock();
    schedule = fakeSchedule(clock);
    player = new FakePlayer();
    inCall = true;
    left = [];
    missing = new Set();
    findingFails = undefined;
    slow = new Map();
    opening = new Map();
    suggestions = [];
    briefs = [];
    paused = false;
    logged = [];
    const host: MusicHost = {
      ensureOutput: async () => player,
      currentOutput: () => (inCall ? player : undefined),
      queueFinished: (guildId) => void left.push(guildId),
    };
    const source: TrackSource = {
      resolve: async (query) => {
        if (findingFails) throw findingFails;
        if (slow.has(query)) await new Promise<void>((resolve) => slow.set(query, resolve));
        return missing.has(query) ? null : { title: query, url: `https://yt/${query}` };
      },
      open: async (track) => {
        if (opening.has(track.title)) await new Promise<void>((resolve) => opening.set(track.title, resolve));
        return Readable.from([track.title]);
      },
    };
    music = new MusicService(host, source, silentLogger(), clock);
    let extra = 0;
    const picker: SongPicker = {
      pick: async (_guildId, brief) => {
        briefs.push(brief);
        return suggestions.shift() ?? [`extra ${++extra}`];
      },
    };
    const logger = silentLogger();
    const keep = (message: string) => {
      logged.push(message);
      return logger;
    };
    logger.info = keep as Logger['info'];
    logger.warn = keep as Logger['warn'];
    dj = new DjService({ music, picker, budget: { isPaused: () => paused }, logger, schedule });
  });

  it('is off until asked, and then keeps two songs in hand: the one playing and one to follow', async () => {
    expect(dj.status('g')).toEqual({ on: false, direction: undefined });
    await music.play('g', 'vc', 'asked', { by: 'Sam' });
    await settle();
    // Off: one song, and nothing is added to it.
    expect(titles()).toEqual(['asked']);
    expect(briefs).toHaveLength(0);

    suggestions = [['pick a', 'unused'], ['pick b']];
    expect(dj.turnOn('g', { direction: '  90s   punk rock ', by: 'Sam' })).toEqual({
      was: { on: false, direction: undefined },
      now: { on: true, direction: '90s punk rock' },
      dropped: 0,
    });
    await settle();
    expect(titles()).toEqual(['asked', 'pick a*']);
    expect(titles()).toHaveLength(DJ_LOW_WATER);
    expect(briefs).toHaveLength(1);

    // The song ends: its pick plays, and another is found to follow it.
    player.finish();
    await settle();
    expect(titles()).toEqual(['pick a*', 'pick b*']);
    expect(player.played).toEqual(['asked', 'pick a']);
    expect(left).toEqual([]);
  });

  it('starts the music itself when nothing is playing', async () => {
    suggestions = [['first'], ['second']];
    dj.turnOn('g');
    await settle();
    expect(titles()).toEqual(['first*', 'second*']);
    expect(player.played).toEqual(['first']);
    expect(dj.status('g')).toEqual({ on: true, direction: undefined });
  });

  it("tells the picker what was asked for, what has played and by whose choice, and what's queued", async () => {
    await music.play('g', 'vc', 'one', { by: 'Sam' });
    await music.play('g', 'vc', 'two', { by: 'Alex' });
    player.finish();
    await settle();
    suggestions = [['three']];
    dj.turnOn('g', { direction: 'calm' });
    await settle();
    expect(briefs[0]).toEqual({
      direction: 'calm',
      played: [{ title: 'one', askedBy: 'Sam', dj: false }],
      playing: { title: 'two', askedBy: 'Alex', dj: false },
      queued: [],
    });

    // Its own pick, skipped half a minute in, is told as that the next time.
    player.finish();
    await settle();
    clock.advance(31_000);
    suggestions = [['five']];
    music.skip('g');
    await settle();
    const latest = briefs.at(-1)!;
    expect(latest.played).toEqual([
      { title: 'one', askedBy: 'Sam', dj: false },
      { title: 'two', askedBy: 'Alex', dj: false },
      { title: 'three', askedBy: undefined, dj: true, skippedAfterSeconds: 31 },
    ]);
    expect(logged).toContain('A DJ pick, "three", was skipped after 31 s.');
  });

  it("leaves the queue alone while people's own songs are enough, and plays what they ask for before its pick", async () => {
    await music.play('g', 'vc', 'a', { by: 'Sam' });
    dj.turnOn('g');
    await settle();
    expect(titles()).toEqual(['a', 'extra 1*']);

    // Asked for after the pick was queued, and still ahead of it.
    expect((await music.play('g', 'vc', 'b', { by: 'Alex' })).position).toBe(1);
    expect((await music.play('g', 'vc', 'c', { by: 'Sam' })).position).toBe(2);
    await settle();
    expect(titles()).toEqual(['a', 'b', 'c', 'extra 1*']);
    expect(briefs).toHaveLength(1);

    // And it adds nothing while there is enough.
    player.finish();
    await settle();
    expect(titles()).toEqual(['b', 'c', 'extra 1*']);
    expect(briefs).toHaveLength(1);
  });

  it('never plays a song twice in a call: one that has played, or is queued, is passed over for the next suggestion', async () => {
    await music.play('g', 'vc', 'heard', { by: 'Sam' });
    await music.play('g', 'vc', 'playing', { by: 'Sam' });
    player.finish();
    await settle();
    suggestions = [['heard', 'playing', 'fresh']];
    dj.turnOn('g');
    await settle();
    expect(titles()).toEqual(['playing', 'fresh*']);
  });

  it("doesn't pick the song whose turn has just come, before it has even started", async () => {
    await music.play('g', 'vc', 'a');
    await music.play('g', 'vc', 'b');
    dj.turnOn('g');
    await settle();
    expect(briefs).toHaveLength(0);

    // "b" takes a while to start (its audio is still on its way): it is the song now, but hasn't been heard.
    opening.set('b', () => undefined);
    suggestions = [['b', 'c']];
    player.finish();
    await settle();
    expect(titles()).toEqual(['b', 'c*']);
    expect(briefs[0]).toMatchObject({ played: [{ title: 'a' }], playing: { title: 'b' }, queued: [] });

    opening.get('b')!();
    opening.delete('b');
    await settle();
    expect(player.played).toEqual(['a', 'b']);
    expect(titles()).toEqual(['b', 'c*']);
  });

  it('adds one song per pick, however the queue changes while it is choosing', async () => {
    await music.play('g', 'vc', 'a', { by: 'Sam' });
    slow.set('late', () => undefined);
    suggestions = [['late']];
    dj.turnOn('g');
    await settle();
    // While its pick is being found, the song playing is skipped and someone asks for another.
    music.skip('g');
    await settle();
    await music.play('g', 'vc', 'b', { by: 'Alex' });
    await settle();
    expect(titles()).toEqual(['b']);
    expect(briefs).toHaveLength(1);

    slow.get('late')!();
    slow.delete('late');
    await settle();
    // Its pick follows the song that was asked for, and with two in hand it chooses no more.
    expect(titles()).toEqual(['b', 'late*']);
    expect(briefs).toHaveLength(1);
  });

  it('passes over a song that can not be found', async () => {
    missing.add('obscure');
    suggestions = [['obscure', 'known']];
    await music.play('g', 'vc', 'a');
    dj.turnOn('g');
    await settle();
    expect(titles()).toEqual(['a', 'known*']);
  });

  it('when steered, takes out its pick that was waiting and chooses again', async () => {
    await music.play('g', 'vc', 'a', { by: 'Sam' });
    suggestions = [['punk pick']];
    dj.turnOn('g', { direction: 'punk' });
    await settle();
    await music.play('g', 'vc', 'b', { by: 'Alex' });
    expect(titles()).toEqual(['a', 'b', 'punk pick*']);

    suggestions = [['calm pick']];
    expect(dj.turnOn('g', { direction: 'something calmer', by: 'Alex' })).toMatchObject({ was: { direction: 'punk' }, now: { direction: 'something calmer' }, dropped: 1 });
    await settle();
    // Two of people's songs are left, so nothing replaces the pick yet.
    expect(titles()).toEqual(['a', 'b']);
    player.finish();
    await settle();
    expect(titles()).toEqual(['b', 'calm pick*']);
    expect(briefs.at(-1)!.direction).toBe('something calmer');

    // Turned on again with the same words, or none: nothing changes.
    expect(dj.turnOn('g', { direction: 'something calmer' }).dropped).toBe(0);
    expect(dj.turnOn('g').now).toEqual({ on: true, direction: 'something calmer' });
    await settle();
    expect(titles()).toEqual(['b', 'calm pick*']);
  });

  it("doesn't queue a pick that was being found when it was steered: the next one is chosen for what was asked", async () => {
    await music.play('g', 'vc', 'a');
    slow.set('old idea', () => undefined);
    suggestions = [['old idea'], ['new idea']];
    dj.turnOn('g', { direction: 'punk' });
    await settle();
    expect(titles()).toEqual(['a']);

    dj.turnOn('g', { direction: 'jazz' });
    slow.get('old idea')!();
    slow.delete('old idea');
    await settle();
    expect(titles()).toEqual(['a', 'new idea*']);
    expect(briefs.map((brief) => brief.direction)).toEqual(['punk', 'jazz']);
  });

  it('turned off, takes its waiting pick out, adds no more, and lets the music end', async () => {
    await music.play('g', 'vc', 'a', { by: 'Sam' });
    dj.turnOn('g');
    await settle();
    expect(titles()).toEqual(['a', 'extra 1*']);

    expect(dj.turnOff('g')).toBe(true);
    expect(dj.turnOff('g')).toBe(false);
    await settle();
    expect(titles()).toEqual(['a']);
    expect(dj.status('g')).toEqual({ on: false, direction: undefined });
    player.finish();
    await settle();
    expect(titles()).toEqual([]);
    // The queue ran out with nothing keeping it going: the bot is free to leave.
    expect(left).toEqual(['g']);
    expect(briefs).toHaveLength(1);
  });

  it('stays in the call when the queue runs out before its next song is found, and leaves once turned off with nothing playing', async () => {
    await music.play('g', 'vc', 'a');
    slow.set('late', () => undefined);
    suggestions = [['late']];
    dj.turnOn('g');
    await settle();
    player.finish();
    await settle();
    expect(titles()).toEqual([]);
    expect(left).toEqual([]);

    slow.get('late')!();
    slow.delete('late');
    await settle();
    expect(player.played).toEqual(['a', 'late']);

    // A pick that is playing is not taken out; but with DJ mode off and nothing playing, the music is over.
    player.finish();
    await settle();
    dj.turnOff('g');
    await settle();
    player.finish();
    await settle();
    expect(left).toEqual(['g']);
  });

  it('is turned off by stopping the music', async () => {
    await music.play('g', 'vc', 'a');
    dj.turnOn('g');
    await settle();
    music.stop('g');
    await settle();
    expect(dj.status('g').on).toBe(false);
    expect(titles()).toEqual([]);
    expect(briefs).toHaveLength(1);
    expect(logged).toContain('DJ mode is off in guild g: the music was stopped.');
  });

  it('adds again after the queue is cleared, since it is still the DJ', async () => {
    await music.play('g', 'vc', 'a');
    await music.play('g', 'vc', 'b');
    dj.turnOn('g');
    await settle();
    expect(briefs).toHaveLength(0);
    clock.advance(1_000);
    music.clearUpcoming('g');
    await settle();
    expect(titles()).toEqual(['a', 'extra 1*']);
  });

  it('tries again after a while when no song can be added, waiting longer each time, and gives up in the end', async () => {
    await music.play('g', 'vc', 'a');
    findingFails = new MusicError("Music needs a helper right now, and nobody's is running.");
    dj.turnOn('g');
    await settle();
    expect(titles()).toEqual(['a']);
    expect(briefs).toHaveLength(1);
    expect(logged.at(-1)).toBe("The DJ couldn't add a song in guild g (Music needs a helper right now, and nobody's is running.). Trying again in 15 s.");

    // Meanwhile the situation note says why, for when someone asks where the music went.
    expect(music.describe('g')).toBe(
      'playing "a" (id 1); nothing queued after it; DJ mode is on: you add a song yourself whenever fewer than 2 are left. ' +
        "Right now no song can be added, which is tried again by itself: Music needs a helper right now, and nobody's is running.",
    );

    // Nothing more until the wait is over, whatever else happens to the queue.
    await music.play('g', 'vc', 'b').catch(() => undefined);
    music.clearUpcoming('g');
    await settle();
    expect(briefs).toHaveLength(1);
    schedule.advance(14_000);
    await settle();
    expect(briefs).toHaveLength(1);
    schedule.advance(1_000);
    await settle();
    expect(briefs).toHaveLength(2);
    expect(logged.at(-1)).toMatch(/Trying again in 30 s\.$/);

    // Working again: the next try adds one, and the count starts over.
    findingFails = undefined;
    schedule.advance(30_000);
    await settle();
    expect(titles()).toEqual(['a', 'extra 3*']);
    expect(music.describe('g')).toMatch(/whenever fewer than 2 are left$/);

    // Never working: eight tries, then it turns itself off. The first wait is the short one again.
    player.finish();
    await settle();
    findingFails = new Error('yt-dlp is not installed');
    player.finish();
    await settle();
    // What went wrong is logged in full; the note for Nimbus says only that something did.
    expect(logged.at(-1)).toMatch(/yt-dlp is not installed[\s\S]*\)\. Trying again in 15 s\.$/);
    expect(music.describe('g')).toMatch(/Right now no song can be added, which is tried again by itself: something went wrong while a song was being chosen or found$/);
    for (let tries = 0; tries < 12; tries++) {
      schedule.advance(5 * 60_000);
      await settle();
    }
    expect(dj.status('g').on).toBe(false);
    expect(logged.at(-1)).toMatch(/^DJ mode is off in guild g: no song could be added in 8 tries \(.*yt-dlp is not installed/);
    expect(schedule.count()).toBe(0);
  });

  it('tries at once when asked again while it was waiting to retry', async () => {
    await music.play('g', 'vc', 'a');
    findingFails = new MusicError('No helper.');
    dj.turnOn('g');
    await settle();
    expect(schedule.count()).toBe(1);
    findingFails = undefined;
    dj.turnOn('g');
    await settle();
    expect(titles()).toEqual(['a', 'extra 2*']);
    expect(schedule.count()).toBe(0);
  });

  it('says nothing more of what went wrong before, once it is turned on again', async () => {
    await music.play('g', 'vc', 'a');
    findingFails = new MusicError('No helper.');
    dj.turnOn('g');
    await settle();
    expect(music.describe('g')).toContain('Right now no song can be added, which is tried again by itself: No helper.');

    dj.turnOff('g');
    expect(music.describe('g')).toBe('playing "a" (id 1); nothing queued after it');
    findingFails = undefined;
    slow.set('late', () => undefined);
    suggestions = [['late']];
    dj.turnOn('g');
    await settle();
    // Its song is still being found: nothing has gone wrong this time.
    expect(music.describe('g')).toBe('playing "a" (id 1); nothing queued after it; DJ mode is on: you add a song yourself whenever fewer than 2 are left');
    slow.get('late')!();
    slow.delete('late');
    await settle();
    expect(titles()).toEqual(['a', 'late*']);
  });

  it("turns itself off rather than spend when today's budget is used up, or when there is no call to play in", async () => {
    await music.play('g', 'vc', 'a');
    paused = true;
    dj.turnOn('g');
    await settle();
    expect(dj.status('g').on).toBe(false);
    expect(briefs).toHaveLength(0);
    expect(logged.at(-1)).toBe("DJ mode is off in guild g: today's budget is used up.");

    paused = false;
    inCall = false;
    music.stop('g');
    dj.turnOn('g');
    await settle();
    expect(dj.status('g').on).toBe(false);
    expect(briefs).toHaveLength(0);
    expect(logged.at(-1)).toBe('DJ mode is off in guild g: there is no call to play in.');
  });

  it('forgets everything when the call ends', async () => {
    await music.play('g', 'vc', 'a', { by: 'Sam' });
    slow.set('late', () => undefined);
    suggestions = [['late']];
    dj.turnOn('g', { direction: 'punk' });
    await settle();
    dj.sessionEnded('g');
    music.detach('g');
    slow.get('late')!();
    slow.delete('late');
    await settle();
    expect(dj.status('g')).toEqual({ on: false, direction: undefined });
    expect(titles()).toEqual([]);

    // The next call: nothing of the last one is told to the picker.
    await music.play('g', 'vc', 'b', { by: 'Alex' });
    suggestions = [['c']];
    dj.turnOn('g');
    await settle();
    expect(briefs.at(-1)).toEqual({ direction: undefined, played: [], playing: { title: 'b', askedBy: 'Alex', dj: false }, queued: [] });
  });

  it('says in the situation note that it is on, with its direction, and marks its picks', async () => {
    await music.play('g', 'vc', 'a', { by: 'Sam' });
    expect(music.describe('g')).toBe('playing "a" (id 1, Sam); nothing queued after it');
    dj.turnOn('g', { direction: 'punk' });
    await settle();
    expect(music.describe('g')).toBe(
      'playing "a" (id 1, Sam); up next: 1. "extra 1" (id 2, your pick as DJ); DJ mode is on (direction: punk): you add a song yourself whenever fewer than 2 are left',
    );
  });
});
