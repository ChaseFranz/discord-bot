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
  const output: MusicOutput = {
    get state() {
      return state;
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
  const host: MusicHost = { ensureOutput: async () => output, queueFinished: () => undefined };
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

  it('answers every music tool with "turned off" while music is off, without touching the player', async () => {
    let played = false;
    const idle = new MusicService(
      { ensureOutput: async () => { throw new Error('should not join'); }, queueFinished: () => undefined },
      { resolve: async () => ((played = true), null), open: async () => Readable.from(['x']) },
      silentLogger(),
    );
    const off = createMusicToolProvider(idle, { enabled: false });
    const names = off.listTools().map((definition) => definition.name);
    expect(names).toEqual(tools.listTools().map((definition) => definition.name));
    for (const name of names) {
      const result = await off.callTool(name, name === 'play_music' ? { query: 'jelly fish jam' } : {}, context());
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
      onIdle: (listener) => ((idle = listener), () => undefined),
      onError: () => () => undefined,
    };
    let now = 1_000_000;
    const songs = new MusicService(
      { ensureOutput: async () => player, queueFinished: () => undefined },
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
    expect((await tools.callTool('get_music_queue', {}, context())).content).toContain('Paused: jazz');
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
