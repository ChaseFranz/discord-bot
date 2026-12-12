import { Readable } from 'node:stream';
import type { EmbedBuilder } from 'discord.js';
import { CommandDispatcher } from '../../src/discord/CommandDispatcher.js';
import { playCommand, queueCommand, stopCommand, volumeCommand } from '../../src/discord/commands/music.js';
import type { CommandContext, Reply } from '../../src/discord/context.js';
import type { AppServices, BotCommand } from '../../src/discord/types.js';
import { MusicService } from '../../src/music/MusicService.js';
import type { MusicOutput } from '../../src/music/types.js';
import { silentLogger } from '../helpers.js';

/** The music commands that change the queue and the volume, run against a real queue and a made-up player. */
describe('music commands: queue and volume', () => {
  let now: number;
  let volume: number;
  let inVoice: boolean;
  let played: string[];
  let music: MusicService;
  let replies: Reply[];

  beforeEach(async () => {
    now = 1_000_000;
    volume = 100;
    inVoice = true;
    played = [];
    replies = [];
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
    music = new MusicService(
      { ensureOutput: async () => player, currentOutput: () => player, queueFinished: () => undefined },
      { resolve: async (query) => ({ title: query, url: `https://yt/${query}` }), open: async (track) => Readable.from([track.title]) },
      silentLogger(),
      () => now,
      // The shuffle always draws the first.
      () => 0,
    );
    for (const [song, who] of [['jazz', 'Alice'], ['blues', 'Bob'], ['funk', 'Cara'], ['soul', 'Alice']]) {
      await music.play('g', 'vc', song!, { requestedAt: now, by: who });
    }
    now += 60_000;
  });

  const services = () =>
    ({
      logger: silentLogger(),
      config: { music: { enabled: true }, assistant: { name: 'Nimbus' } },
      music,
      voice: {},
      calls: { voiceChannelOf: async () => (inVoice ? { id: 'vc' } : undefined) },
    }) as unknown as AppServices;

  /** Runs a command as Discord would send it, and gives back its reply. */
  const run = async (command: BotCommand, options: Record<string, string | number> = {}, subcommand: string | null = null) => {
    const context: CommandContext = {
      commandName: command.data.name, guildId: 'g', userId: 'u', userTag: 'dana', displayName: 'Dana', requestedAt: now, channelId: 'c', channelName: 'general',
      subcommand,
      string: (name) => (typeof options[name] === 'string' ? (options[name] as string) : null),
      integer: (name) => (typeof options[name] === 'number' ? (options[name] as number) : null),
      editReply: async (reply) => void replies.push(reply),
      followUp: async (reply) => void replies.push(reply),
    };
    // Through the dispatcher, so that what goes wrong is answered as it is in Discord.
    await new CommandDispatcher([command], [], services()).runCommand(command, context);
    const reply = replies.at(-1)!;
    return typeof reply === 'string' ? reply : (reply.content ?? reply);
  };
  const order = () => {
    const { current, upcoming } = music.status('g');
    return [current, ...upcoming].map((track) => track?.title).join(' ');
  };
  const tick = () => new Promise((resolve) => setImmediate(resolve));

  it('/play puts a song last, next, or on now', async () => {
    expect(await run(playCommand, { query: 'rock' })).toBe('Added **rock** to the queue (position 4).');
    now += 5_000;
    expect(await run(playCommand, { query: 'pop', when: 'next' })).toBe('**pop** plays next.');
    expect(order()).toBe('jazz pop blues funk soul rock');
    now += 5_000;
    expect(await run(playCommand, { query: 'disco', when: 'now' })).toBe('Now playing **disco** in place of **jazz**.');
    await tick();
    expect(played).toEqual(['jazz', 'disco']);
    expect(order()).toBe('disco pop blues funk soul rock');
    expect(music.status('g').current).toMatchObject({ requestedBy: 'Dana' });

    // Already waiting: it moves up.
    now += 5_000;
    expect(await run(playCommand, { query: 'soul', when: 'next' })).toBe('**soul** was already in the queue, so I moved it up to position 1.');
    expect(order()).toBe('disco soul pop blues funk rock');

    inVoice = false;
    expect(await run(playCommand, { query: 'rock' })).toBe('You need to be in a voice channel to play music!');
  });

  it('/queue show lists the songs with who asked for them, and the volume once it has been changed', async () => {
    const shown = (await run(queueCommand, {}, 'show')) as { embeds: EmbedBuilder[] };
    const [embed] = shown.embeds;
    expect(embed!.data.description).toBe(
      '🎶 **Now playing:** [jazz](https://yt/jazz)\n\n__Up next:__\n**1.** [blues](https://yt/blues) · Bob\n**2.** [funk](https://yt/funk) · Cara\n**3.** [soul](https://yt/soul) · Alice',
    );
    expect(embed!.data.footer?.text).toBe('Total tracks: 4');

    await run(volumeCommand, { percent: 70 });
    // An old client may still send /queue with no subcommand: it shows the queue.
    const again = (await run(queueCommand)) as { embeds: EmbedBuilder[] };
    expect(again.embeds[0]!.data.footer?.text).toBe('Total tracks: 4 · Volume: 70%');
  });

  it('/queue move and remove go by the place a song has in /queue show', async () => {
    expect(await run(queueCommand, { from: 3, to: 1 }, 'move')).toBe('**soul** plays next.');
    expect(order()).toBe('jazz soul blues funk');
    expect(await run(queueCommand, { from: 1, to: 3 }, 'move')).toBe('Moved **soul** to position 3.');
    expect(order()).toBe('jazz blues funk soul');
    expect(await run(queueCommand, { from: 9, to: 1 }, 'move')).toBe('There is no song at position 9: the queue has 3.');

    expect(await run(queueCommand, { position: 2 }, 'remove')).toBe('Removed **funk** from the queue.');
    expect(order()).toBe('jazz blues soul');
    expect(await run(queueCommand, { position: 3 }, 'remove')).toBe('There is no song at position 3: the queue has 2.');
    expect(played).toEqual(['jazz']);
  });

  it('/queue shuffle and clear leave the song playing', async () => {
    expect(await run(queueCommand, {}, 'shuffle')).toBe('🔀  Shuffled 3 songs. Next up: **funk**.');
    expect(order()).toBe('jazz funk soul blues');
    expect(await run(queueCommand, {}, 'clear')).toBe('Cleared 3 songs from the queue. The song playing carries on.');
    expect(order()).toBe('jazz');
    expect(await run(queueCommand, {}, 'clear')).toBe('Nothing was waiting in the queue.');
    expect(await run(queueCommand, {}, 'shuffle')).toBe('Nothing is queued after this song, so there is nothing to shuffle.');
    expect(await run(queueCommand, { position: 1 }, 'remove')).toBe('Nothing is waiting in the queue.');
    expect(played).toEqual(['jazz']);

    expect(await run(stopCommand)).toBe('Stopped the music and cleared the queue.');
    expect(await run(queueCommand, {}, 'clear')).toBe('There is no song playing.');
  });

  it('/volume shows the volume, or sets it', async () => {
    expect(await run(volumeCommand)).toBe('🔊  The music volume is 100% (100% is normal).');
    expect(await run(volumeCommand, { percent: 70 })).toBe('🔊  Music volume: 70% (was 100%). It goes back to 100% when the call ends.');
    expect(volume).toBe(70);
    expect(await run(volumeCommand, { percent: 70 })).toBe('🔊  The music volume is already 70%.');
    expect(await run(volumeCommand)).toBe('🔊  The music volume is 70% (100% is normal).');
  });

  it('tells Discord what the commands take', () => {
    const queue = queueCommand.data.toJSON();
    expect(queue.options?.map((option) => option.name)).toEqual(['show', 'move', 'remove', 'shuffle', 'clear']);
    const percent = volumeCommand.data.toJSON().options?.[0];
    expect(percent).toMatchObject({ name: 'percent', required: false, min_value: 10, max_value: 200 });
    const when = playCommand.data.toJSON().options?.find((option) => option.name === 'when') as { required?: boolean; choices?: Array<{ value: string }> };
    expect(when.required).toBe(false);
    expect(when.choices?.map((choice) => choice.value)).toEqual(['last', 'next', 'now']);
    // They only work where the call is, and are music.
    for (const command of [queueCommand, volumeCommand]) expect(command).toMatchObject({ voice: 'in-call', feature: 'music' });
  });
});
