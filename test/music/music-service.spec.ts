import { Readable } from 'node:stream';
import { MusicService, REQUEST_GRACE_MS } from '../../src/music/MusicService.js';
import { MusicError, type MusicHost, type MusicOutput, type PlaybackState, type Track, type TrackSource } from '../../src/music/types.js';
import { fakeClock, silentLogger } from '../helpers.js';

class FakeOutput implements MusicOutput {
  state: PlaybackState = 'idle';
  readonly played: string[] = [];
  /** Says it has gone idle a moment after being stopped, rather than at once. */
  idleLater = false;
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
    const host: MusicHost = { ensureOutput: async () => output, queueFinished: (guildId) => finished.push(guildId) };
    music = new MusicService(host, source, silentLogger());
  });

  it('plays the first track and queues the rest', async () => {
    expect((await music.play('g', 'vc', 'a')).position).toBe(0);
    expect((await music.play('g', 'vc', 'b')).position).toBe(1);
    expect(output.played).toEqual(['Song a']);
    expect(music.status('g')).toMatchObject({ state: 'playing', current: { title: 'Song a' }, upcoming: [{ title: 'Song b' }] });
    expect(music.describe('g')).toBe('playing "Song a" (1 more queued)');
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
    music = new MusicService({ ensureOutput: async () => output, queueFinished: () => undefined }, tracks, silentLogger(), clock);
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
      music = new MusicService({ ensureOutput: async () => output, queueFinished: () => undefined }, source, silentLogger(), clock);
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
    music = new MusicService({ ensureOutput: async () => output, queueFinished: () => undefined }, tracks, silentLogger());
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
