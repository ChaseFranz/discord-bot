import { Readable } from 'node:stream';
import { MusicService, REQUEST_GRACE_MS } from '../../src/music/MusicService.js';
import { MusicError, type MusicHost, type MusicOutput, type PlaybackState, type Track, type TrackSource } from '../../src/music/types.js';
import { fakeClock, silentLogger } from '../helpers.js';

class FakeOutput implements MusicOutput {
  state: PlaybackState = 'idle';
  readonly played: string[] = [];
  /** Says it has gone idle a moment after being stopped, rather than at once. */
  idleLater = false;
  volume = 100;
  setVolume(percent: number) {
    this.volume = percent;
  }
  private idleListeners: Array<() => void> = [];

  play(stream: Readable) {
    this.played.push(String(stream.read()));
    this.state = 'playing';
  }
  stop() {
    const was = this.state;
    this.state = 'idle';
    if (was === 'idle') return;
    if (this.idleLater) setImmediate(() => this.idleListeners.forEach((l) => l()));
    else this.idleListeners.forEach((l) => l());
  }
  pause() {
    if (this.state !== 'playing') return false;
    this.state = 'paused';
    return true;
  }
  resume() {
    if (this.state !== 'paused') return false;
    this.state = 'playing';
    return true;
  }
  onIdle(listener: () => void) {
    this.idleListeners.push(listener);
    return () => {
      this.idleListeners = this.idleListeners.filter((l) => l !== listener);
    };
  }
  onError() {
    return () => undefined;
  }
  /** Simulates the current track ending naturally. */
  finish() {
    this.stop();
  }
}

const source: TrackSource = {
  resolve: async (query) => (query === 'nothing' ? null : { title: `Song ${query}`, url: `https://yt/${query}` }),
  open: async (track: Track) => {
    if (track.title.includes('broken')) throw new Error('403');
    return Readable.from([track.title]);
  },
};

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('MusicService', () => {
  let output: FakeOutput;
  let finished: string[];
  let music: MusicService;

  beforeEach(() => {
    output = new FakeOutput();
    finished = [];
    const host: MusicHost = { ensureOutput: async () => output, currentOutput: () => output, queueFinished: (guildId) => finished.push(guildId) };
    music = new MusicService(host, source, silentLogger());
  });

  it('plays the first track and queues the rest', async () => {
    expect((await music.play('g', 'vc', 'a')).position).toBe(0);
    expect((await music.play('g', 'vc', 'b')).position).toBe(1);
    expect(output.played).toEqual(['Song a']);
    expect(music.status('g')).toMatchObject({ state: 'playing', current: { title: 'Song a' }, upcoming: [{ title: 'Song b' }] });
    expect(music.describe('g')).toBe('playing "Song a" (id 1); up next: 1. "Song b" (id 2)');
  });

  it('advances when a track ends and reports when the queue is done', async () => {
    await music.play('g', 'vc', 'a');
    await music.play('g', 'vc', 'b');
    output.finish();
    await flush();
    expect(output.played).toEqual(['Song a', 'Song b']);
    output.finish();
    await flush();
    expect(finished).toEqual(['g']);
    expect(music.status('g').current).toBeUndefined();
  });

  it('skips over tracks that fail to open', async () => {
    await music.play('g', 'vc', 'a');
    await music.play('g', 'vc', 'broken');
    await music.play('g', 'vc', 'c');
    music.skip('g');
    await flush();
    expect(output.played).toEqual(['Song a', 'Song c']);
  });

  it('pauses and resumes with clear errors for the wrong state', async () => {
    expect(() => music.pause('g')).toThrow(MusicError);
    await music.play('g', 'vc', 'a');
    music.pause('g');
    expect(() => music.pause('g')).toThrow('already paused');
    music.resume('g');
    expect(() => music.resume('g')).toThrow('not paused');
  });

  it('stop clears everything and lets the host decide whether to leave', async () => {
    await music.play('g', 'vc', 'a');
    await music.play('g', 'vc', 'b');
    expect(music.stop('g')).toBe(2);
    expect(finished).toEqual(['g']);
    expect(music.status('g')).toEqual({ state: 'idle', current: undefined, upcoming: [] });
  });

  it('rejects searches with no result', async () => {
    await expect(music.play('g', 'vc', 'nothing')).rejects.toThrow('No results');
  });

  it('says why no song can be fetched right now, when its source knows of a reason', async () => {
    expect(await music.blocker()).toBeUndefined();
    const host: MusicHost = { ensureOutput: async () => output, currentOutput: () => output, queueFinished: () => undefined };
    const helped = new MusicService(host, { resolve: source.resolve, open: source.open, blocker: async () => 'Nobody is running a music helper.' }, silentLogger());
    expect(await helped.blocker()).toBe('Nobody is running a music helper.');
  });

  describe('with a source that prepares tracks ahead of playing them', () => {
    let discarded: string[];
    let joinFails: boolean;

    beforeEach(() => {
      discarded = [];
      joinFails = false;
      const host: MusicHost = {
        ensureOutput: async () => {
          if (joinFails) throw new MusicError('Join a voice channel first.');
          return output;
        },
        currentOutput: () => output,
        queueFinished: (guildId) => finished.push(guildId),
      };
      const preparing: TrackSource = {
        ...source,
        discard: async (track) => {
          discarded.push(track.title);
          if (track.title.includes('stubborn')) throw new Error('the database is down');
        },
      };
      music = new MusicService(host, preparing, silentLogger());
    });

    it('tells it when a track finishes, is skipped, or cannot be opened', async () => {
      await music.play('g', 'vc', 'a');
      await music.play('g', 'vc', 'b');
      await music.play('g', 'vc', 'broken');
      await music.play('g', 'vc', 'c');
      expect(discarded).toEqual([]);
      output.finish();
      await flush();
      expect(discarded).toEqual(['Song a']);
      music.skip('g');
      await flush();
      // "b" was skipped, and "broken" could not be opened on the way to "c".
      expect(discarded).toEqual(['Song a', 'Song b', 'Song broken']);
      expect(music.status('g').current).toMatchObject({ title: 'Song c' });
    });

    it('tells it about everything still queued when the music is stopped or the call goes away', async () => {
      await music.play('g', 'vc', 'a');
      await music.play('g', 'vc', 'b');
      music.stop('g');
      await flush();
      expect(discarded).toEqual(['Song a', 'Song b']);

      await music.play('g', 'vc', 'c');
      await music.play('g', 'vc', 'd');
      music.detach('g');
      await flush();
      expect(discarded).toEqual(['Song a', 'Song b', 'Song c', 'Song d']);
    });

    it('tells it about a track that never got into a queue, and carries on if telling it fails', async () => {
      joinFails = true;
      await expect(music.play('g', 'vc', 'a')).rejects.toThrow('Join a voice channel first.');
      await flush();
      expect(discarded).toEqual(['Song a']);

      joinFails = false;
      await music.play('g', 'vc', 'stubborn');
      await music.play('g', 'vc', 'b');
      music.skip('g');
      await flush();
      expect(discarded).toEqual(['Song a', 'Song stubborn']);
      expect(music.status('g').current).toMatchObject({ title: 'Song b' });
    });
  });
});

describe('MusicService, when several people ask for the same thing at once', () => {
  const clock = fakeClock(1_000_000);
  let output: FakeOutput;
  let music: MusicService;
  /** Tracks still being opened (a helper takes a moment to start sending one): let one go with its title. */
  let opening: Map<string, () => void>;
  let slow: boolean;

  beforeEach(() => {
    clock.set(1_000_000);
    output = new FakeOutput();
    opening = new Map();
    slow = false;
    const tracks: TrackSource = {
      resolve: source.resolve,
      open: (track) =>
        slow ? new Promise((resolve) => opening.set(track.title, () => resolve(Readable.from([track.title])))) : source.open(track),
    };
    music = new MusicService({ ensureOutput: async () => output, currentOutput: () => output, queueFinished: () => undefined }, tracks, silentLogger(), clock);
  });

  const open = async (title: string) => {
    opening.get(title)!();
    opening.delete(title);
    await flush();
  };
  /** Three songs, the first of them playing for a minute now. */
  const queued = async () => {
    for (const song of ['a', 'b', 'c']) await music.play('g', 'vc', song, { by: 'Cara' });
    clock.advance(60_000);
  };

  it('skips a song once when two people ask a moment apart, and says why the second skipped nothing', async () => {
    await queued();
    const alice = clock();
    clock.advance(500);
    const bob = clock();
    // Getting a request to the music takes a moment (the transcript, then Claude).
    clock.advance(2_500);
    expect(music.skip('g', { requestedAt: alice, by: 'Alice' }).skipped.map((track) => track.title)).toEqual(['Song a']);
    await flush();
    clock.advance(800);

    const second = music.skip('g', { requestedAt: bob, by: 'Bob' });
    expect(second.skipped).toEqual([]);
    expect(second.notHeardYet?.title).toBe('Song b');
    expect(second.previous).toMatchObject({ track: { title: 'Song a' }, by: 'Alice' });
    expect(output.played).toEqual(['Song a', 'Song b']);
    expect(music.status('g').current?.title).toBe('Song b');
  });

  it('skips once when one reply asks twice (once for each of them), however soon the player moves on', async () => {
    for (const idleLater of [false, true]) {
      output = new FakeOutput();
      output.idleLater = idleLater;
      music = new MusicService({ ensureOutput: async () => output, currentOutput: () => output, queueFinished: () => undefined }, source, silentLogger(), clock);
      await queued();
      const asked = clock() - 2_000;
      expect(music.skip('g', { requestedAt: asked, by: 'Alice' }).skipped).toHaveLength(1);
      // The same turn's second call, straight after.
      expect(music.skip('g', { requestedAt: asked + 300, by: 'Bob' }).skipped).toEqual([]);
      await flush();
      expect(output.played).toEqual(['Song a', 'Song b']);
    }
  });

  it('skips the song that took over when asked once it had been heard, and not just as it started', async () => {
    await queued();
    music.skip('g', { requestedAt: clock(), by: 'Alice' });
    await flush();
    const started = clock();
    // Asked as it started: meant for the one before.
    expect(music.skip('g', { requestedAt: started + REQUEST_GRACE_MS - 100, by: 'Bob' }).skipped).toEqual([]);
    clock.advance(10_000);
    expect(music.skip('g', { requestedAt: started + 5_000, by: 'Bob' }).skipped.map((track) => track.title)).toEqual(['Song b']);
  });

  it('skips a song still being opened only when asked after its turn came, and moves on to the next', async () => {
    await queued();
    slow = true;
    const alice = clock();
    music.skip('g', { requestedAt: alice, by: 'Alice' });
    await flush();
    // Song b is still being opened. Bob asked with Alice: it isn't the one he meant.
    expect(music.skip('g', { requestedAt: alice + 400, by: 'Bob' }).notHeardYet?.title).toBe('Song b');
    // Cara asks well after b's turn came: it's taking too long, say.
    clock.advance(5_000);
    expect(music.skip('g', { requestedAt: clock(), by: 'Cara' }).skipped.map((track) => track.title)).toEqual(['Song b']);
    await open('Song b');
    await open('Song c');
    expect(output.played).toEqual(['Song a', 'Song c']);
  });

  it('plays a song queued while one that was skipped is still being opened, once', async () => {
    await music.play('g', 'vc', 'a');
    clock.advance(60_000);
    slow = true;
    await music.play('g', 'vc', 'b');
    music.skip('g', { requestedAt: clock() });
    await flush();
    clock.advance(5_000);
    music.skip('g', { requestedAt: clock() });
    const queuedD = music.play('g', 'vc', 'd');
    await flush();
    await open('Song b');
    await open('Song d');
    await queuedD;
    expect(output.played).toEqual(['Song a', 'Song d']);
    expect(opening.size).toBe(0);
  });

  it('skips several songs when asked to', async () => {
    await queued();
    expect(music.skip('g', { requestedAt: clock(), songs: 2 }).skipped.map((track) => track.title)).toEqual(['Song a', 'Song b']);
    await flush();
    expect(output.played).toEqual(['Song a', 'Song c']);
  });

  it('skips whatever is playing when it is not known when the request was made', async () => {
    await music.play('g', 'vc', 'a');
    expect(music.skip('g').skipped.map((track) => track.title)).toEqual(['Song a']);
  });

  it('queues a song once when two people ask for it at the same time, and again when asked later', async () => {
    const alice = clock() - 2_000;
    const [first, second] = await Promise.all([
      music.play('g', 'vc', 'x', { requestedAt: alice, by: 'Alice' }),
      music.play('g', 'vc', 'x', { requestedAt: alice + 500, by: 'Bob' }),
    ]);
    expect(first).toMatchObject({ position: 0, alreadyQueued: false });
    expect(second).toMatchObject({ position: 0, alreadyQueued: true, track: { title: 'Song x', requestedBy: 'Alice' } });
    expect(music.status('g').upcoming).toEqual([]);

    // Asked for again once it was queued: they want it twice.
    clock.advance(30_000);
    expect(await music.play('g', 'vc', 'x', { requestedAt: clock() - 1_000, by: 'Bob' })).toMatchObject({ position: 1, alreadyQueued: false });
  });
});

describe('MusicService, when several songs are asked for at once', () => {
  let output: FakeOutput;
  let music: MusicService;
  /** Songs still being looked up: let one go, found (or not). */
  let finding: Map<string, (found: boolean) => void>;

  beforeEach(() => {
    output = new FakeOutput();
    finding = new Map();
    const tracks: TrackSource = {
      resolve: (query) =>
        new Promise((resolve) =>
          finding.set(query, (found) => resolve(found ? { title: `Song ${query}`, url: `https://yt/${query}` } : null)),
        ),
      open: source.open,
    };
    music = new MusicService({ ensureOutput: async () => output, currentOutput: () => output, queueFinished: () => undefined }, tracks, silentLogger());
  });

  const find = async (query: string, found = true) => {
    finding.get(query)!(found);
    await flush();
  };

  it('looks them all up at the same time, and queues them in the order they were asked for', async () => {
    const asked = ['a', 'b', 'c'].map((song) => music.play('g', 'vc', song));
    expect([...finding.keys()]).toEqual(['a', 'b', 'c']);

    await find('c');
    await find('b');
    expect(music.status('g').current).toBeUndefined();
    await find('a');

    expect((await Promise.all(asked)).map((result) => result.position)).toEqual([0, 1, 2]);
    expect(music.status('g')).toMatchObject({ current: { title: 'Song a' }, upcoming: [{ title: 'Song b' }, { title: 'Song c' }] });
    expect(output.played).toEqual(['Song a']);
  });

  it('queues the rest when one of them is not found', async () => {
    const asked = Promise.allSettled(['a', 'b', 'c'].map((song) => music.play('g', 'vc', song)));
    await find('c');
    await find('a', false);
    await find('b');

    const [a, b, c] = await asked;
    expect(a).toMatchObject({ status: 'rejected', reason: { message: 'No results found for "a".' } });
    expect(b).toMatchObject({ status: 'fulfilled', value: { position: 0 } });
    expect(c).toMatchObject({ status: 'fulfilled', value: { position: 1 } });
    expect(output.played).toEqual(['Song b']);
  });

  it('starts the first one as soon as it is found, without waiting for the rest', async () => {
    const first = music.play('g', 'vc', 'a');
    const second = music.play('g', 'vc', 'b');
    await find('a');
    expect(await first).toMatchObject({ position: 0 });
    expect(output.played).toEqual(['Song a']);
    await find('b');
    expect(await second).toMatchObject({ position: 1 });
  });

  it('queues a song asked for later behind ones still being looked up', async () => {
    const early = music.play('g', 'vc', 'a');
    const late = music.play('g', 'vc', 'b');
    await find('b');
    await find('a');
    await Promise.all([early, late]);
    const later = music.play('g', 'vc', 'c');
    await find('c');
    expect(await later).toMatchObject({ position: 2 });
  });
});

describe('MusicService, changing the queue', () => {
  const clock = fakeClock(1_000_000);
  let output: FakeOutput;
  let inCall: boolean;
  let finished: string[];
  let discarded: string[];
  /** The voice channels it was asked to join (or make sure it is in). */
  let joined: string[];
  let music: MusicService;
  /** What the shuffle draws, in turn. */
  let randoms: number[];
  /** Set to make lookups wait: let one go, found, with its query. */
  let finding: Map<string, () => void> | undefined;
  /** Set to make opening a track wait: let one go with its title. */
  let opening: Map<string, () => void> | undefined;

  const create = () => {
    const tracks: TrackSource = {
      resolve: (query) => {
        const found = { title: `Song ${query}`, url: `https://yt/${query}` };
        return finding ? new Promise((resolve) => finding!.set(query, () => resolve(found))) : Promise.resolve(found);
      },
      open: (track) => (opening ? new Promise((resolve) => opening!.set(track.title, () => resolve(Readable.from([track.title])))) : source.open(track)),
      discard: async (track) => void discarded.push(track.title),
    };
    const host: MusicHost = {
      ensureOutput: async (_guildId, voiceChannelId) => {
        joined.push(voiceChannelId);
        return output;
      },
      currentOutput: () => (inCall ? output : undefined),
      queueFinished: (guildId) => finished.push(guildId),
    };
    return new MusicService(host, tracks, silentLogger(), clock, () => randoms.shift() ?? 0);
  };

  beforeEach(() => {
    clock.set(1_000_000);
    output = new FakeOutput();
    inCall = true;
    finished = [];
    discarded = [];
    joined = [];
    randoms = [];
    finding = undefined;
    opening = undefined;
    music = create();
  });

  /** The queue, playing song first: "a b c". */
  const order = () => {
    const { current, upcoming } = music.status('g');
    return [current, ...upcoming].map((track) => track?.title.replace('Song ', '')).join(' ');
  };
  /** Songs asked for one after the other, the first of them playing for a minute now. */
  const queued = async (...songs: string[]) => {
    for (const song of songs) await music.play('g', 'vc', song, { by: 'Cara' });
    clock.advance(60_000);
  };
  const find = async (query: string) => {
    finding!.get(query)!();
    await flush();
  };
  const open = async (title: string) => {
    opening!.get(title)!();
    opening!.delete(title);
    await flush();
  };
  /** How a request ended, without an unhandled rejection in the meantime. */
  const settled = (asked: Promise<unknown>) => asked.then((value) => ({ value }), (error: Error) => ({ error: error.message }));

  it('puts a song next, keeps several asked for together in their order, and lets a later one in front', async () => {
    await queued('a', 'b', 'c');
    const asked = clock();
    expect(await music.play('g', 'vc', 'x', { requestedAt: asked, when: 'next' })).toMatchObject({ position: 1, alreadyQueued: false });
    expect(await music.play('g', 'vc', 'y', { requestedAt: asked, when: 'next' })).toMatchObject({ position: 2, alreadyQueued: false });
    expect(order()).toBe('a x y b c');

    clock.advance(5_000);
    expect(await music.play('g', 'vc', 'z', { requestedAt: clock(), when: 'next' })).toMatchObject({ position: 1 });
    expect(order()).toBe('a z x y b c');
    // The song playing was never touched.
    expect(output.played).toEqual(['Song a']);
    expect(discarded).toEqual([]);
  });

  it('plays a song now in place of the one playing, however soon the player moves on', async () => {
    for (const idleLater of [false, true]) {
      output = new FakeOutput();
      output.idleLater = idleLater;
      music = create();
      await queued('a', 'b');
      const result = await music.play('g', 'vc', 'x', { requestedAt: clock(), by: 'Alice', when: 'now' });
      expect(result).toMatchObject({ position: 0, alreadyQueued: false, track: { title: 'Song x' }, replaced: { title: 'Song a' } });
      await flush();
      expect(output.played).toEqual(['Song a', 'Song x']);
      // The rest of the queue is still there, after it.
      expect(order()).toBe('x b');
    }
  });

  it('with several songs asked for now, the first takes over and the rest follow it', async () => {
    for (const idleLater of [false, true]) {
      output = new FakeOutput();
      output.idleLater = idleLater;
      music = create();
      await queued('a', 'b');
      const asked = clock();
      const [x, y] = await Promise.all(['x', 'y'].map((song) => music.play('g', 'vc', song, { requestedAt: asked, when: 'now' })));
      expect(x).toMatchObject({ position: 0, replaced: { title: 'Song a' } });
      expect(y).toMatchObject({ position: 1 });
      expect(y!.replaced).toBeUndefined();
      await flush();
      // "x" was not cut off by "y".
      expect(output.played).toEqual(['Song a', 'Song x']);
      expect(order()).toBe('x y b');
    }
  });

  it('takes over from a song that is still being opened', async () => {
    await queued('a', 'b');
    opening = new Map();
    music.skip('g');
    await flush();
    // "b" is being opened now.
    const result = await music.play('g', 'vc', 'x', { requestedAt: clock(), when: 'now' });
    expect(result).toMatchObject({ position: 0, replaced: { title: 'Song b' } });
    await open('Song b');
    await open('Song x');
    expect(output.played).toEqual(['Song a', 'Song x']);
    expect(opening.size).toBe(0);
  });

  it('leaves a song that is already on its way out alone, and plays the one asked for now after it', async () => {
    output.idleLater = true;
    await queued('a', 'b');
    music.skip('g', { by: 'Alice' });
    // The player has not said it has stopped yet.
    const result = await music.play('g', 'vc', 'x', { requestedAt: clock(), by: 'Bob', when: 'now' });
    expect(result).toMatchObject({ position: 0 });
    expect(result.replaced).toBeUndefined();
    await flush();
    expect(output.played).toEqual(['Song a', 'Song x']);
    expect(order()).toBe('x b');
  });

  it('just plays a song asked for next or now when nothing is playing', async () => {
    const asked = clock();
    const [x, y] = await Promise.all(['x', 'y'].map((song) => music.play('g', 'vc', song, { requestedAt: asked, when: 'now' })));
    expect(x).toMatchObject({ position: 0 });
    expect(x!.replaced).toBeUndefined();
    expect(y).toMatchObject({ position: 1 });
    expect(y!.replaced).toBeUndefined();
    expect(output.played).toEqual(['Song x']);
    expect(order()).toBe('x y');
  });

  it('moves a song that is already waiting up, instead of queueing it twice', async () => {
    await queued('a', 'b', 'c', 'd');
    const next = await music.play('g', 'vc', 'd', { requestedAt: clock(), when: 'next' });
    // The same song, with the id it had.
    expect(next).toMatchObject({ position: 1, moved: true, alreadyQueued: false, track: { title: 'Song d', id: 4, requestedBy: 'Cara' } });
    expect(order()).toBe('a d b c');

    clock.advance(1_000);
    const now = await music.play('g', 'vc', 'c', { requestedAt: clock(), when: 'now' });
    expect(now).toMatchObject({ position: 0, moved: true, track: { id: 3 }, replaced: { title: 'Song a' } });
    await flush();
    expect(order()).toBe('c d b');
    expect(output.played).toEqual(['Song a', 'Song c']);
  });

  it('queues a song once when one reply asks for it next twice', async () => {
    await queued('a', 'b');
    const asked = clock();
    const [first, second] = await Promise.all([1, 2].map(() => music.play('g', 'vc', 'x', { requestedAt: asked, when: 'next' })));
    expect(first).toMatchObject({ position: 1, alreadyQueued: false });
    expect(second).toMatchObject({ position: 1, alreadyQueued: true });
    expect(order()).toBe('a x b');
  });

  it('puts a song next once when one reply asks for it both next and plainly, whichever call comes first', async () => {
    for (const whens of [['next', 'last'], ['last', 'next']] as const) {
      output = new FakeOutput();
      music = create();
      await queued('a', 'b');
      const asked = clock() - 2_000;
      const results = await Promise.all(whens.map((when) => music.play('g', 'vc', 'x', { requestedAt: asked, when })));
      expect(order()).toBe('a x b');
      // One of the two calls placed it, and the other found it there or moved it up.
      expect(results.filter((result) => result.alreadyQueued || result.moved)).toHaveLength(1);
      expect(results.every((result) => result.track.id === 3)).toBe(true);
    }
  });

  it('moves a song up for someone who asks for it next while another asked for it plainly at the same moment', async () => {
    await queued('a', 'b', 'c');
    const alice = clock() - 2_000;
    expect(await music.play('g', 'vc', 'x', { requestedAt: alice, by: 'Alice' })).toMatchObject({ position: 3, alreadyQueued: false });
    const result = await music.play('g', 'vc', 'x', { requestedAt: alice + 500, by: 'Bob', when: 'next' });
    expect(result).toMatchObject({ position: 1, moved: true, alreadyQueued: false, track: { requestedBy: 'Alice' } });
    expect(order()).toBe('a x b c');
    // Asked for next by both: it is there already.
    expect(await music.play('g', 'vc', 'x', { requestedAt: alice + 800, by: 'Cara', when: 'next' })).toMatchObject({ position: 1, alreadyQueued: true });
    expect(order()).toBe('a x b c');
  });

  it('starts a song once when two people ask for it now at the same moment, however soon the player moves on', async () => {
    for (const idleLater of [false, true]) {
      output = new FakeOutput();
      output.idleLater = idleLater;
      music = create();
      await queued('a', 'b');
      const alice = clock() - 2_000;
      const first = await music.play('g', 'vc', 'x', { requestedAt: alice, by: 'Alice', when: 'now' });
      const second = await music.play('g', 'vc', 'x', { requestedAt: alice + 500, by: 'Bob', when: 'now' });
      expect(first).toMatchObject({ position: 0, alreadyQueued: false, replaced: { title: 'Song a' } });
      expect(second).toMatchObject({ position: 0, alreadyQueued: true, track: { requestedBy: 'Alice' } });
      await flush();
      // Not started over for Bob.
      expect(output.played).toEqual(['Song a', 'Song x']);
      expect(order()).toBe('x b');
    }
  });

  it('plays a song now for someone, though another asked for it next at the same moment', async () => {
    await queued('a', 'b');
    const alice = clock() - 2_000;
    await music.play('g', 'vc', 'x', { requestedAt: alice, by: 'Alice', when: 'next' });
    const result = await music.play('g', 'vc', 'x', { requestedAt: alice + 500, by: 'Bob', when: 'now' });
    expect(result).toMatchObject({ position: 0, moved: true, replaced: { title: 'Song a' } });
    await flush();
    expect(output.played).toEqual(['Song a', 'Song x']);
    expect(order()).toBe('x b');
  });

  it('moves a waiting song by its id, and not the song playing', async () => {
    await queued('a', 'b', 'c', 'd');
    expect(music.move('g', 4, 1)).toMatchObject({ position: 1, track: { title: 'Song d' } });
    expect(order()).toBe('a d b c');
    // Past the end is last.
    expect(music.move('g', 4, 99)).toMatchObject({ position: 3 });
    expect(order()).toBe('a b c d');
    expect(music.move('g', 2, 2)).toMatchObject({ position: 2, track: { title: 'Song b' } });
    expect(order()).toBe('a c b d');
    expect(() => music.move('g', 1, 2)).toThrow('"Song a" is the song playing now');
    expect(() => music.move('g', 9, 1)).toThrow('No song with id 9 is in the queue');
    expect(order()).toBe('a c b d');
    expect(output.played).toEqual(['Song a']);
  });

  it('removes a waiting song by its id, and skips it if its turn has come', async () => {
    await queued('a', 'b', 'c');
    expect(music.remove('g', 2)).toMatchObject({ track: { title: 'Song b' }, wasPlaying: false });
    expect(order()).toBe('a c');
    await flush();
    expect(discarded).toEqual(['Song b']);
    expect(() => music.remove('g', 2)).toThrow('No song with id 2 is in the queue');

    expect(music.remove('g', 1, { by: 'Alice' })).toMatchObject({ track: { title: 'Song a' }, wasPlaying: true });
    await flush();
    expect(output.played).toEqual(['Song a', 'Song c']);
    expect(order()).toBe('c');
  });

  it('shuffles the songs still to come and leaves the one playing', async () => {
    await queued('a', 'b', 'c', 'd');
    randoms = [0, 0];
    expect(music.shuffle('g').map((track) => track.title)).toEqual(['Song c', 'Song d', 'Song b']);
    expect(order()).toBe('a c d b');
    randoms = [0.99, 0.99];
    music.shuffle('g');
    // Every draw kept each song where it was.
    expect(order()).toBe('a c d b');
    expect(output.played).toEqual(['Song a']);
  });

  it('says there is nothing to shuffle with fewer than two songs waiting', async () => {
    await queued('a');
    expect(() => music.shuffle('g')).toThrow('Nothing is queued after this song');
    await music.play('g', 'vc', 'b');
    expect(() => music.shuffle('g')).toThrow('Only one song is queued after this one');
  });

  it('clears the songs still to come and lets the one playing finish', async () => {
    await queued('a', 'b', 'c');
    expect(music.clearUpcoming('g')).toBe(2);
    expect(order()).toBe('a');
    expect(output.state).toBe('playing');
    expect(finished).toEqual([]);
    await flush();
    expect(discarded).toEqual(['Song b', 'Song c']);
    expect(music.clearUpcoming('g')).toBe(0);
    music.stop('g');
    expect(() => music.clearUpcoming('g')).toThrow('There is no song playing.');
  });

  it('drops songs still being looked up when the queue is cleared, and keeps ones asked for after that', async () => {
    await queued('a');
    finding = new Map();
    const early = settled(music.play('g', 'vc', 'b', { requestedAt: clock() }));
    clock.advance(2_000);
    expect(music.clearUpcoming('g', { requestedAt: clock() })).toBe(0);
    clock.advance(500);
    const late = settled(music.play('g', 'vc', 'c', { requestedAt: clock() }));
    await find('b');
    await find('c');
    expect(await early).toEqual({ error: '"Song b" wasn\'t added: the queue was cleared after it was asked for.' });
    expect(await late).toMatchObject({ value: { position: 1 } });
    expect(order()).toBe('a c');
    expect(discarded).toEqual(['Song b']);
  });

  it('stops songs that are still being looked up from starting after the music was stopped', async () => {
    finding = new Map();
    const asked = settled(music.play('g', 'vc', 'a', { requestedAt: clock() }));
    clock.advance(1_000);
    // Nothing is playing yet, but something is on its way.
    expect(music.stop('g', { requestedAt: clock() })).toBe(0);
    await find('a');
    expect(await asked).toEqual({ error: '"Song a" wasn\'t added: the queue was cleared after it was asked for.' });
    expect(output.played).toEqual([]);
    expect(music.status('g').current).toBeUndefined();
    expect(() => music.stop('g')).toThrow('There is no song playing.');
  });

  it('plays a song asked for in the same breath as the stop ("stop this and play x")', async () => {
    await queued('a', 'b');
    const asked = clock();
    expect(music.stop('g', { requestedAt: asked })).toBe(2);
    expect(await music.play('g', 'vc', 'x', { requestedAt: asked })).toMatchObject({ position: 0 });
    expect(order()).toBe('x');
  });

  it("sets the call's music volume within its limits, and says what it was", () => {
    expect(music.volume('g')).toBe(100);
    expect(music.setVolume('g', 60)).toEqual({ from: 100, to: 60 });
    expect(output.volume).toBe(60);
    expect(music.setVolume('g', 500)).toEqual({ from: 60, to: 200 });
    expect(music.setVolume('g', 0)).toEqual({ from: 200, to: 10 });
    expect(music.setVolume('g', 66.6)).toEqual({ from: 10, to: 67 });
    expect(music.volume('g')).toBe(67);

    inCall = false;
    expect(music.volume('g')).toBe(100);
    expect(() => music.setVolume('g', 50)).toThrow("I'm not in a voice channel");
    expect(output.volume).toBe(67);
  });

  it("describes the queue with each song's id and who asked, and the volume once it has been changed", async () => {
    expect(music.describe('g')).toBe('nothing playing');
    await music.play('g', 'vc', 'a', { by: 'Sam' });
    expect(music.describe('g')).toBe('playing "Song a" (id 1, Sam); nothing queued after it');
    await music.play('g', 'vc', 'b', { by: 'Alex' });
    await music.play('g', 'vc', 'c');
    music.setVolume('g', 80);
    expect(music.describe('g')).toBe('playing "Song a" (id 1, Sam); up next: 1. "Song b" (id 2, Alex), 2. "Song c" (id 3); volume 80%');
    music.pause('g');
    expect(music.describe('g')).toMatch(/^paused "Song a" \(id 1, Sam\); up next: /);

    // A long queue is cut short.
    for (let song = 4; song <= 16; song++) await music.play('g', 'vc', `s${song}`);
    expect(music.describe('g')).toMatch(/12\. "Song s13" \(id 13\), and 3 more; volume 80%$/);
    music.stop('g');
    expect(music.describe('g')).toBe('nothing playing; volume 80%');
  });

  it('numbers songs through the call, and starts again at 1 in the next call', async () => {
    await queued('a', 'b');
    music.stop('g');
    expect((await music.play('g', 'vc', 'c')).track.id).toBe(3);
    music.detach('g');
    expect((await music.play('g', 'vc', 'd')).track.id).toBe(1);
  });

  describe('with a DJ adding songs of its own', () => {
    /** The queue, the DJ's picks marked: "a b x* y*". */
    const marked = () => {
      const { current, upcoming } = music.status('g');
      return [current, ...upcoming].map((track) => `${track?.title.replace('Song ', '')}${track?.dj ? '*' : ''}`).join(' ');
    };

    it("queues the DJ's picks last and marks them, in the call the bot is in", async () => {
      await queued('a');
      expect(await music.addPick('g', 'x')).toMatchObject({ position: 1, alreadyQueued: false, track: { title: 'Song x', dj: true } });
      await music.addPick('g', 'y');
      expect(marked()).toBe('a x* y*');
      expect(music.status('g').upcoming[0]!.requestedBy).toBeUndefined();
      expect(music.describe('g')).toBe('playing "Song a" (id 1, Cara); up next: 1. "Song x" (id 2, your pick as DJ), 2. "Song y" (id 3, your pick as DJ)');
      // Only the person's request made sure of a channel: a pick never joins one.
      expect(joined).toEqual(['vc']);
    });

    it('starts the music with a pick when nothing is playing, and adds none without a call', async () => {
      expect(await music.addPick('g', 'x')).toMatchObject({ position: 0 });
      expect(output.played).toEqual(['Song x']);
      expect(marked()).toBe('x*');

      inCall = false;
      await expect(music.addPick('g', 'y')).rejects.toThrow("I'm not in a voice channel.");
      expect(joined).toEqual([]);
      await flush();
      expect(discarded).toContain('Song y');
    });

    it("doesn't make what people ask for wait while a pick is being found, though a pick waits for what was asked before it", async () => {
      await queued('a');
      finding = new Map();
      const pick = music.addPick('g', 'x');
      // Asked for while the pick is still being looked up, and found first: it is queued at once.
      const asked = music.play('g', 'vc', 'b', { by: 'Sam' });
      finding.get('b')!();
      expect(await asked).toMatchObject({ position: 1 });
      expect(marked()).toBe('a b');
      finding.get('x')!();
      expect(await pick).toMatchObject({ position: 2 });
      expect(marked()).toBe('a b x*');

      // The other way round: a pick found before a song that was asked for before it waits for that song.
      const earlier = music.play('g', 'vc', 'c', { by: 'Alex' });
      let picked = false;
      const later = music.addPick('g', 'y').then((result) => ((picked = true), result));
      finding.get('y')!();
      await flush();
      expect(picked).toBe(false);
      finding.get('c')!();
      await earlier;
      expect(await later).toMatchObject({ position: 4 });
      expect(marked()).toBe('a b c x* y*');
    });

    it("stops with nothing to stop while only a pick is being found: that isn't music anyone asked for", async () => {
      finding = new Map();
      const pick = music.addPick('g', 'x');
      expect(() => music.stop('g')).toThrow('There is no song playing.');
      // Something that keeps the music going is told off, and with nothing else on its way the music is over.
      music.keepGoing('g', true);
      music.keepGoing('g', false);
      expect(finished).toEqual(['g']);
      finding.get('x')!();
      await pick;
    });

    it("doesn't queue a pick that turns out not to be wanted once it is found", async () => {
      await queued('a');
      const found: string[] = [];
      expect(await music.addPick('g', 'x', (track) => (found.push(track.url), true))).toBeUndefined();
      expect(found).toEqual(['https://yt/x']);
      expect(marked()).toBe('a');
      await flush();
      expect(discarded).toEqual(['Song x']);
    });

    it("puts what a person asks for ahead of every pick that hasn't started", async () => {
      await music.addPick('g', 'x');
      await music.addPick('g', 'y');
      await music.addPick('g', 'z');
      clock.advance(60_000);
      expect(await music.play('g', 'vc', 'a', { by: 'Sam' })).toMatchObject({ position: 1, alreadyQueued: false });
      expect(await music.play('g', 'vc', 'b', { by: 'Alex' })).toMatchObject({ position: 2 });
      // The pick that is playing plays on; the ones waiting wait longer.
      expect(marked()).toBe('x* a b y* z*');
      // Another pick still goes last.
      await music.addPick('g', 'w');
      expect(marked()).toBe('x* a b y* z* w*');
    });

    it("gives a person the DJ's waiting pick when they ask for that song", async () => {
      await queued('a');
      await music.addPick('g', 'x');
      await music.addPick('g', 'y');
      // Asked for like any song, it is theirs: ahead of the picks, and no longer one of them.
      expect(await music.play('g', 'vc', 'y', { by: 'Sam' })).toMatchObject({ position: 1, alreadyQueued: false, track: { requestedBy: 'Sam' } });
      expect(marked()).toBe('a y x*');
      await flush();
      expect(discarded).toEqual(['Song y']);

      // Asked for next, the pick itself moves up and is theirs from then on.
      expect(await music.play('g', 'vc', 'x', { by: 'Alex', when: 'next' })).toMatchObject({ position: 1, moved: true });
      expect(marked()).toBe('a x y');
      expect(music.status('g').upcoming[0]).toMatchObject({ title: 'Song x', requestedBy: 'Alex' });
    });

    it('gives them the pick just the same when the DJ added it while they were asking', async () => {
      await queued('a');
      const asked = clock();
      clock.advance(2_000);
      await music.addPick('g', 'x');
      await music.addPick('g', 'y');
      expect(await music.play('g', 'vc', 'y', { by: 'Sam', requestedAt: asked })).toMatchObject({ position: 1, alreadyQueued: false });
      expect(marked()).toBe('a y x*');
    });

    it("leaves a song alone that started as the DJ's pick while they asked for it", async () => {
      const asked = clock();
      clock.advance(2_000);
      await music.addPick('g', 'x');
      expect(await music.play('g', 'vc', 'x', { by: 'Sam', requestedAt: asked })).toMatchObject({ position: 0, alreadyQueued: true, track: { dj: true } });
      expect(marked()).toBe('x*');
    });

    it("takes the DJ's waiting picks out, and leaves the one playing and what people asked for", async () => {
      await music.addPick('g', 'x');
      await music.play('g', 'vc', 'a', { by: 'Sam' });
      await music.addPick('g', 'y');
      await music.addPick('g', 'z');
      expect(marked()).toBe('x* a y* z*');
      expect(music.dropPicks('g')).toBe(2);
      expect(marked()).toBe('x* a');
      await flush();
      expect(discarded.sort()).toEqual(['Song y', 'Song z']);
      expect(music.dropPicks('g')).toBe(0);
      expect(music.dropPicks('elsewhere')).toBe(0);
    });

    it('tells whoever is watching what happens to the music', async () => {
      const events: string[] = [];
      const stopWatching = music.observe({
        started: (guildId, track) => events.push(`started ${track.title} in ${guildId}`),
        skipped: (_guildId, track, playedMs) => events.push(`skipped ${track.title} after ${playedMs} ms`),
        changed: () => events.push('changed'),
        stopped: () => events.push('stopped'),
      });
      // One that fails doesn't keep the others from being told.
      music.observe({
        changed: () => {
          throw new Error('a broken watcher');
        },
      });

      await music.play('g', 'vc', 'a');
      expect(events).toEqual(['changed', 'started Song a in g']);
      await music.play('g', 'vc', 'b');
      await music.play('g', 'vc', 'c');
      clock.advance(42_000);
      events.length = 0;
      music.skip('g');
      await flush();
      expect(events).toEqual(['skipped Song a after 42000 ms', 'changed', 'changed', 'started Song b in g']);

      events.length = 0;
      music.remove('g', 3);
      expect(events).toEqual(['changed']);
      // The last song ends: the queue has run out.
      output.finish();
      await flush();
      expect(events).toEqual(['changed', 'changed']);

      await music.play('g', 'vc', 'd');
      events.length = 0;
      music.stop('g');
      expect(events).toEqual(['stopped']);

      stopWatching();
      await music.play('g', 'vc', 'e');
      expect(events).toEqual(['stopped']);
    });

    it("doesn't call the music over when it runs out while something keeps it going", async () => {
      music.keepGoing('g', true);
      await queued('a');
      output.finish();
      await flush();
      expect(finished).toEqual([]);
      // Told otherwise with nothing playing, it is over after all. Told twice, it is over once.
      music.keepGoing('g', false);
      expect(finished).toEqual(['g']);
      music.keepGoing('g', false);
      expect(finished).toEqual(['g']);

      // With a song playing, nothing is over yet: the music ends when the queue does.
      music.keepGoing('g', true);
      await queued('b');
      music.keepGoing('g', false);
      expect(finished).toEqual(['g']);
      output.finish();
      await flush();
      expect(finished).toEqual(['g', 'g']);
    });

    it('still ends the music at once when it is stopped, and keeps nothing going into the next call', async () => {
      music.keepGoing('g', true);
      await queued('a');
      music.stop('g');
      expect(finished).toEqual(['g']);

      music.detach('g');
      await queued('b');
      output.finish();
      await flush();
      expect(finished).toEqual(['g', 'g']);
    });

    it('adds what others have to say to the situation note', async () => {
      let note: string | undefined = 'DJ mode is on';
      music.alsoDescribe(() => note);
      music.alsoDescribe(() => undefined);
      expect(music.describe('g')).toBe('nothing playing; DJ mode is on');
      await queued('a');
      music.setVolume('g', 80);
      expect(music.describe('g')).toBe('playing "Song a" (id 1, Cara); nothing queued after it; volume 80%; DJ mode is on');
      note = undefined;
      expect(music.describe('g')).toBe('playing "Song a" (id 1, Cara); nothing queued after it; volume 80%');
    });

    it('says whether it is in a call, and joins one when asked', async () => {
      expect(music.inCall('g')).toBe(true);
      inCall = false;
      expect(music.inCall('g')).toBe(false);
      await music.join('g', 'lounge');
      expect(joined).toEqual(['lounge']);
    });
  });
});
