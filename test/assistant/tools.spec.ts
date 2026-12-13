import { Readable } from 'node:stream';
import { z } from 'zod';
import { createMusicToolProvider } from '../../src/assistant/tools/musicTools.js';
import { NativeToolProvider, defineTool, toInputSchema } from '../../src/assistant/tools/nativeTool.js';
import { ToolRegistry } from '../../src/assistant/tools/ToolRegistry.js';
import type { ToolContext } from '../../src/assistant/tools/types.js';
import { createVoiceToolProvider } from '../../src/assistant/tools/voiceTools.js';
import { MusicService } from '../../src/music/MusicService.js';
import type { MusicHost, MusicOutput } from '../../src/music/types.js';
import { silentLogger } from '../helpers.js';

const context = (overrides: Partial<ToolContext> = {}): ToolContext => ({
  guildId: 'g',
  userId: 'u',
  userDisplayName: 'Alice',
  modality: 'voice',
  requestedAt: 0,
  voiceChannelId: 'vc',
  textChannelId: 'vc',
  signals: { silenceRequested: false, stopRequested: false, leaveRequested: false },
  ...overrides,
});

describe('native tools', () => {
  const echo = defineTool({
    name: 'echo',
    description: 'Echo.',
    input: z.object({ text: z.string().describe('What to echo'), times: z.number().int().optional() }),
    run: async ({ text, times }) => text.repeat(times ?? 1),
  });

  it('generates a JSON schema Claude accepts', () => {
    const schema = toInputSchema(echo.input);
    expect(schema).toMatchObject({
      type: 'object',
      properties: { text: { type: 'string', description: 'What to echo' }, times: { type: 'integer' } },
      required: ['text'],
    });
    expect(schema).not.toHaveProperty('$schema');
  });

  it('validates input before running (streamed inputs are not validated by the API)', async () => {
    const provider = new NativeToolProvider('t', [echo]);
    expect(await provider.callTool('echo', { text: 'hi', times: 2 }, context())).toEqual({ content: 'hihi' });
    const bad = await provider.callTool('echo', { text: 42 }, context());
    expect(bad.isError).toBe(true);
    expect(bad.content).toContain('text');
  });

  it('registry rejects duplicate names, sorts definitions, and turns throws into error results', async () => {
    const boom = defineTool({ name: 'boom', description: 'Boom.', input: z.object({}), run: async () => { throw new Error('kaput'); } });
    expect(() => new ToolRegistry([new NativeToolProvider('a', [echo]), new NativeToolProvider('b', [echo])])).toThrow('both');
    const registry = new ToolRegistry([new NativeToolProvider('a', [echo, boom])]);
    expect(registry.definitions().map((d) => d.name)).toEqual(['boom', 'echo']);
    expect(await registry.call('boom', {}, context())).toEqual({ content: 'Tool "boom" failed: kaput', isError: true });
    expect((await registry.call('nope', {}, context())).isError).toBe(true);
  });
});

describe('music and voice tools', () => {
  let state: 'idle' | 'playing' | 'paused' = 'idle';
  let volume = 100;
  const output: MusicOutput = {
    get state() {
      return state;
    },
    get volume() {
      return volume;
    },
    setVolume: (percent) => {
      volume = percent;
    },
    play: () => {
      state = 'playing';
    },
    stop: () => {
      state = 'idle';
    },
    pause: () => (state === 'playing' ? ((state = 'paused'), true) : false),
    resume: () => (state === 'paused' ? ((state = 'playing'), true) : false),
    onIdle: () => () => undefined,
    onError: () => () => undefined,
  };
  const host: MusicHost = { ensureOutput: async () => output, currentOutput: () => output, queueFinished: () => undefined };
  const music = new MusicService(
    host,
    { resolve: async (q) => ({ title: q, url: `https://yt/${q}` }), open: async () => Readable.from(['x']) },
    silentLogger(),
  );
  const tools = createMusicToolProvider(music);

  it('plays for the person in voice and refuses when they are not in a channel', async () => {
    expect(await tools.callTool('play_music', { query: 'jazz' }, context())).toEqual({ content: 'Now playing "jazz" (https://yt/jazz).' });
    const notInVoice = await tools.callTool('play_music', { query: 'jazz' }, context({ voiceChannelId: undefined }));
    expect(notInVoice.isError).toBe(true);
  });

  it('asks for a song by its title first and then its artist, so a guessed band does not lead the search', () => {
    const play = tools.listTools().find((tool) => tool.name === 'play_music');
    const query = (play?.inputSchema.properties?.query ?? {}) as { description?: string };
    expect(query.description).toContain('"song title by artist"');
    expect(query.description).not.toMatch(/artist - song/i);
  });

  it('answers every music tool with "turned off" while music is off, without touching the player', async () => {
    let played = false;
    const idle = new MusicService(
      { ensureOutput: async () => { throw new Error('should not join'); }, currentOutput: () => undefined, queueFinished: () => undefined },
      { resolve: async () => ((played = true), null), open: async () => Readable.from(['x']) },
      silentLogger(),
    );
    const off = createMusicToolProvider(idle, { enabled: false });
    const names = off.listTools().map((definition) => definition.name);
    expect(names).toEqual(tools.listTools().map((definition) => definition.name));
    const inputs: Record<string, unknown> = {
      play_music: { query: 'jelly fish jam' },
      move_track: { song: 1, position: 1 },
      remove_track: { song: 1 },
      set_music_volume: { percent: 50 },
    };
    for (const name of names) {
      const result = await off.callTool(name, inputs[name] ?? {}, context());
      expect(result).toEqual({ content: expect.stringContaining('Music is turned off for now.'), isError: true });
    }
    expect(played).toBe(false);
  });

  it('skips a song once for several people asking at once, and tells the model why the second skipped nothing', async () => {
    let playing = 'idle' as 'idle' | 'playing';
    let idle: () => void = () => undefined;
    const player: MusicOutput = {
      get state() {
        return playing;
      },
      play: () => void (playing = 'playing'),
      stop: () => {
        playing = 'idle';
        idle();
      },
      pause: () => false,
      resume: () => false,
      volume: 100,
      setVolume: () => undefined,
      onIdle: (listener) => ((idle = listener), () => undefined),
      onError: () => () => undefined,
    };
    let now = 1_000_000;
    const songs = new MusicService(
      { ensureOutput: async () => player, currentOutput: () => player, queueFinished: () => undefined },
      { resolve: async (q) => ({ title: q, url: `https://yt/${q}` }), open: async () => Readable.from(['x']) },
      silentLogger(),
      () => now,
    );
    const music = createMusicToolProvider(songs);
    for (const song of ['jazz', 'blues', 'funk', 'soul']) await music.callTool('play_music', { query: song }, context({ requestedAt: now }));
    now += 60_000;
    const asked = now;
    now += 3_000;
    expect(await music.callTool('skip_track', {}, context({ requestedAt: asked }))).toEqual({ content: 'Skipped "jazz".' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(await music.callTool('skip_track', {}, context({ requestedAt: asked + 400, userDisplayName: 'Bob' }))).toEqual({
      content:
        'Nothing more was skipped: "jazz", the song Bob meant, was already skipped (Alice asked for that too), and "blues" only started ' +
        'after they asked. Tell them it\'s done; if they want "blues" skipped too, they can ask again.',
    });
    // "Skip the next two", asked once blues has been heard.
    now += 30_000;
    expect(await music.callTool('skip_track', { songs: 2 }, context({ requestedAt: now }))).toEqual({ content: 'Skipped "blues" and the next 1 ("funk").' });
    // Two people asking to play the same song at once.
    const [first, second] = await Promise.all([
      music.callTool('play_music', { query: 'gospel' }, context({ requestedAt: now - 1_000 })),
      music.callTool('play_music', { query: 'gospel' }, context({ requestedAt: now - 800, userDisplayName: 'Bob' })),
    ]);
    expect(first).toEqual({ content: 'Added "gospel" to the queue at position 1.' });
    expect(second).toEqual({ content: '"gospel" was already added to the queue at position 1 (Alice asked for it at the same time), so it wasn\'t added twice.' });
  });

  it('returns expected failures as tool errors', async () => {
    expect(await tools.callTool('pause_music', {}, context())).toEqual({ content: 'Paused "jazz".' });
    expect(await tools.callTool('pause_music', {}, context())).toEqual({ content: 'The music is already paused.', isError: true });
    expect((await tools.callTool('get_music_queue', {}, context())).content).toBe('Paused: "jazz" (id 1, Alice)\nNothing else queued.\nMusic volume: 100%.');
  });

  describe('changing the queue and the volume', () => {
    let now: number;
    let volume: number;
    let inCall: boolean;
    let played: string[];
    /** Set to make lookups wait: lets one go, found, with its query. */
    let finding: Map<string, () => void> | undefined;
    let music: ReturnType<typeof createMusicToolProvider>;

    beforeEach(async () => {
      now = 1_000_000;
      volume = 100;
      inCall = true;
      played = [];
      finding = undefined;
      let playing = 'idle' as 'idle' | 'playing';
      let idle: () => void = () => undefined;
      const player: MusicOutput = {
        get state() {
          return playing;
        },
        get volume() {
          return volume;
        },
        setVolume: (percent) => void (volume = percent),
        play: (stream) => {
          played.push(String(stream.read()));
          playing = 'playing';
        },
        stop: () => {
          const was = playing;
          playing = 'idle';
          if (was !== 'idle') idle();
        },
        pause: () => false,
        resume: () => false,
        onIdle: (listener) => ((idle = listener), () => undefined),
        onError: () => () => undefined,
      };
      const songs = new MusicService(
        { ensureOutput: async () => player, currentOutput: () => (inCall ? player : undefined), queueFinished: () => undefined },
        {
          resolve: (query) => {
            const found = { title: query, url: `https://yt/${query}` };
            return finding ? new Promise((resolve) => finding!.set(query, () => resolve(found))) : Promise.resolve(found);
          },
          open: async (track) => Readable.from([track.title]),
        },
        silentLogger(),
        () => now,
        // The shuffle always draws the first.
        () => 0,
      );
      music = createMusicToolProvider(songs);
      for (const [song, who] of [['jazz', 'Alice'], ['blues', 'Bob'], ['funk', 'Cara'], ['soul', 'Alice']]) {
        await music.callTool('play_music', { query: song }, context({ requestedAt: now, userDisplayName: who }));
      }
      now += 60_000;
    });

    const call = (name: string, input: unknown = {}, who = 'Alice') => music.callTool(name, input, context({ requestedAt: now, userDisplayName: who }));
    const tick = () => new Promise((resolve) => setImmediate(resolve));
    const queue = async () => (await call('get_music_queue')).content;

    it('lists the queue with each song\'s id and who asked for it', async () => {
      expect(await queue()).toBe(
        'Now playing: "jazz" (id 1, Alice)\nUp next:\n1. "blues" (id 2, Bob)\n2. "funk" (id 3, Cara)\n3. "soul" (id 4, Alice)\nMusic volume: 100%.',
      );
    });

    it('plays songs next, in the order they were asked for', async () => {
      const [rock, pop] = await Promise.all(['rock', 'pop'].map((query) => call('play_music', { query, when: 'next' })));
      expect(rock).toEqual({ content: 'Added "rock" to the queue at position 1: it plays next.' });
      expect(pop).toEqual({ content: 'Added "pop" to the queue at position 2, after the others asked for with it.' });
      expect(await queue()).toContain('Up next:\n1. "rock" (id 5, Alice)\n2. "pop" (id 6, Alice)\n3. "blues" (id 2, Bob)');
      expect(played).toEqual(['jazz']);
    });

    it('plays a song now, in place of the one playing', async () => {
      expect(await call('play_music', { query: 'rock', when: 'now' }, 'Bob')).toEqual({
        content: 'Now playing "rock" (https://yt/rock), in place of "jazz".',
      });
      await tick();
      expect(played).toEqual(['jazz', 'rock']);
      expect(await queue()).toContain('Now playing: "rock" (id 5, Bob)\nUp next:\n1. "blues" (id 2, Bob)');
    });

    it('moves a song that is already waiting up when it is asked for next or now', async () => {
      expect(await call('play_music', { query: 'soul', when: 'next' })).toEqual({
        content: '"soul" was already waiting in the queue, so it was moved up to position 1: it plays next.',
      });
      now += 1_000;
      expect(await call('play_music', { query: 'funk', when: 'now' })).toEqual({
        content: '"funk" was waiting in the queue: it\'s playing now, in place of "jazz".',
      });
      await tick();
      expect(await queue()).toBe('Now playing: "funk" (id 3, Cara)\nUp next:\n1. "soul" (id 4, Alice)\n2. "blues" (id 2, Bob)\nMusic volume: 100%.');
    });

    it('rejects a place in the queue it does not know', async () => {
      const result = await call('play_music', { query: 'rock', when: 'soon' });
      expect(result.isError).toBe(true);
      expect(result.content).toContain('when');
    });

    it('moves a song by its id, and says where it went', async () => {
      expect(await call('move_track', { song: 4, position: 1 })).toEqual({ content: 'Moved "soul" (id 4, Alice) to the front of the queue: it plays next.' });
      expect(await call('move_track', { song: 4, position: 2 })).toEqual({ content: 'Moved "soul" (id 4, Alice) to position 2 of 3.' });
      expect(await call('move_track', { song: 2, position: 50 })).toEqual({ content: 'Moved "blues" (id 2, Bob) to the end of the queue.' });
      expect(await queue()).toContain('Up next:\n1. "soul" (id 4, Alice)\n2. "funk" (id 3, Cara)\n3. "blues" (id 2, Bob)');
      expect(await call('move_track', { song: 1, position: 2 })).toEqual({
        content: '"jazz" is the song playing now, so there is nowhere to move it.',
        isError: true,
      });
      expect(await call('move_track', { song: 9, position: 1 })).toEqual({
        content: "No song with id 9 is in the queue: it may have finished, or been skipped or removed already.",
        isError: true,
      });
      // A title is not an id: it has to look the id up.
      expect((await call('move_track', { song: 'soul', position: 1 })).isError).toBe(true);
    });

    it('removes a song by its id, and skips it if it is the one playing', async () => {
      expect(await call('remove_track', { song: 3 })).toEqual({ content: 'Removed "funk" from the queue.' });
      expect(await call('remove_track', { song: 3 })).toMatchObject({ isError: true, content: expect.stringContaining('No song with id 3 is in the queue') });
      expect(await call('remove_track', { song: 1 })).toEqual({ content: '"jazz" had started playing by then, so it was skipped.' });
      await tick();
      expect(await queue()).toBe('Now playing: "blues" (id 2, Bob)\nUp next:\n1. "soul" (id 4, Alice)\nMusic volume: 100%.');
    });

    it('shuffles the queue and says what comes next now', async () => {
      expect(await call('shuffle_queue')).toEqual({
        content: 'Shuffled the 3 songs in the queue. Now up next: 1. "funk" (id 3, Cara), 2. "soul" (id 4, Alice), 3. "blues" (id 2, Bob).',
      });
      await call('remove_track', { song: 3 });
      await call('remove_track', { song: 4 });
      expect(await call('shuffle_queue')).toEqual({ content: 'Only one song is queued after this one, so there is nothing to shuffle.', isError: true });
    });

    it('clears the queue and leaves the song playing', async () => {
      expect(await call('clear_queue')).toEqual({ content: 'Cleared 3 songs from the queue. "jazz" plays on.' });
      expect(await call('clear_queue')).toEqual({ content: 'Nothing was waiting in the queue. "jazz" plays on.' });
      expect(await queue()).toBe('Now playing: "jazz" (id 1, Alice)\nNothing else queued.\nMusic volume: 100%.');
      expect(played).toEqual(['jazz']);
    });

    it('stops songs that were still being looked up, and tells the model they were not added', async () => {
      await call('stop_music');
      finding = new Map();
      const asked = call('play_music', { query: 'rock' });
      now += 2_000;
      expect(await call('stop_music')).toEqual({ content: "Stopped: the songs that were still being looked up won't be played." });
      finding.get('rock')!();
      expect(await asked).toEqual({ content: '"rock" wasn\'t added: the queue was cleared after it was asked for.', isError: true });
      expect(played).toEqual(['jazz']);
      expect(await call('stop_music')).toEqual({ content: 'There is no song playing.', isError: true });
    });

    it('sets the music volume within its limits, and says what it was', async () => {
      expect(await call('set_music_volume', { percent: 80 })).toEqual({ content: 'The music volume is now 80% (it was 100%).' });
      expect(volume).toBe(80);
      expect(await call('set_music_volume', { percent: 80 })).toEqual({ content: 'The music volume was already 80%.' });
      expect(await call('set_music_volume', { percent: 500 })).toEqual({ content: 'The music volume is now 200%, the highest it goes (it was 80%).' });
      expect(await call('set_music_volume', { percent: 0 })).toEqual({ content: 'The music volume is now 10%, the lowest it goes (it was 200%).' });
      expect(await call('set_music_volume', { percent: 5 })).toEqual({ content: 'The music volume was already 10%, the lowest it goes.' });
      expect(await queue()).toContain('Music volume: 10%.');
      expect((await call('set_music_volume', { percent: 'louder' })).isError).toBe(true);

      inCall = false;
      expect(await call('set_music_volume', { percent: 50 })).toEqual({
        content: "I'm not in a voice channel, so there is no music volume to change.",
        isError: true,
      });
    });
  });

  it('stop_speaking flags the turn silent and stops speech', async () => {
    let stopped = false;
    const voice = createVoiceToolProvider({ get: () => ({ stopSpeaking: () => ((stopped = true), true) }), leave: async () => true });
    const ctx = context();
    expect(await voice.callTool('stop_speaking', {}, ctx)).toEqual({ content: 'Stopped speaking.' });
    expect(ctx.signals).toEqual({ silenceRequested: true, stopRequested: true, leaveRequested: false });
    expect(stopped).toBe(true);
  });

  it('say_nothing flags the turn silent without stopping anything', async () => {
    let stopped = false;
    const voice = createVoiceToolProvider({ get: () => ({ stopSpeaking: () => ((stopped = true), true) }), leave: async () => true });
    const ctx = context();
    expect(await voice.callTool('say_nothing', {}, ctx)).toEqual({ content: 'Staying quiet.' });
    // Whatever was being said carries on: only this turn stays quiet.
    expect(ctx.signals).toEqual({ silenceRequested: true, stopRequested: false, leaveRequested: false });
    expect(stopped).toBe(false);
    expect(voice.listTools().map((tool) => tool.name)).toEqual(['say_nothing', 'stop_speaking', 'leave_call']);
  });

  describe('leave_call', () => {
    let inCall: boolean;
    let left: string[];
    const voice = createVoiceToolProvider({
      get: () => (inCall ? { stopSpeaking: () => false } : undefined),
      leave: async (guildId) => (left.push(guildId), true),
    });
    beforeEach(() => {
      inCall = true;
      left = [];
    });

    it('asked for in a call, leaves it to the call to see it out once the goodbye has been said', async () => {
      const ctx = context();
      expect(await voice.callTool('leave_call', {}, ctx)).toEqual({ content: 'You will leave the call as soon as your reply has been said.' });
      // The reply is still spoken: this turn is not silenced, and nothing has left yet.
      expect(ctx.signals).toEqual({ silenceRequested: false, stopRequested: false, leaveRequested: true });
      expect(left).toEqual([]);
    });

    it('asked for in a typed message, leaves at once', async () => {
      const ctx = context({ modality: 'text' });
      expect(await voice.callTool('leave_call', {}, ctx)).toEqual({ content: 'Left the voice call.' });
      expect(left).toEqual(['g']);
      expect(ctx.signals.leaveRequested).toBe(false);
    });

    it('says so when it is not in a call', async () => {
      inCall = false;
      const ctx = context({ modality: 'text' });
      expect(await voice.callTool('leave_call', {}, ctx)).toEqual({ content: 'You are not in a voice call.', isError: true });
      expect(left).toEqual([]);
    });
  });
});
