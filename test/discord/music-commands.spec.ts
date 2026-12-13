import { Readable } from 'node:stream';
import type { EmbedBuilder } from 'discord.js';
import { CommandDispatcher } from '../../src/discord/CommandDispatcher.js';
import { djCommand, playCommand, queueCommand, stopCommand, volumeCommand } from '../../src/discord/commands/music.js';
import type { CommandContext, Reply } from '../../src/discord/context.js';
import type { AppServices, BotCommand } from '../../src/discord/types.js';
import { DjService, type Dj } from '../../src/music/dj/DjService.js';
import { MusicService } from '../../src/music/MusicService.js';
import type { MusicOutput } from '../../src/music/types.js';
import { fakeClock, fakeSchedule, settle, silentLogger } from '../helpers.js';

/** The music commands that change the queue and the volume, and /dj, run against a real queue and a made-up player. */
describe('music commands: queue, volume and DJ mode', () => {
  let now: number;
  let volume: number;
  let inVoice: boolean;
  /** Whether the bot is in a call, and the channels it joined to be in one. */
  let botInCall: boolean;
  let joined: string[];
  let played: string[];
  /** The song playing comes to its end. */
  let finish: () => void;
  let music: MusicService;
  /** The DJ picks "pick 1", "pick 2", ...; with `choosing` set, only once that is over. */
  let dj: Dj | undefined;
  let choosing: Promise<void> | undefined;
  /** Set when no music can be fetched (nobody is running a music helper): why. */
  let noMusic: string | undefined;
  let replies: Reply[];

  beforeEach(async () => {
    now = 1_000_000;
    volume = 100;
    inVoice = true;
    botInCall = true;
    joined = [];
    played = [];
    choosing = undefined;
    noMusic = undefined;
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
    finish = () => player.stop();
    music = new MusicService(
      {
        ensureOutput: async (_guildId, channelId) => {
          if (!botInCall) joined.push(channelId);
          botInCall = true;
          return player;
        },
        currentOutput: () => (botInCall ? player : undefined),
        queueFinished: () => undefined,
      },
      {
        resolve: async (query) => ({ title: query, url: `https://yt/${query}` }),
        open: async (track) => Readable.from([track.title]),
        blocker: async () => noMusic,
      },
      silentLogger(),
      () => now,
      // The shuffle always draws the first.
      () => 0,
    );
    let picks = 0;
    dj = new DjService({
      music,
      picker: {
        pick: async () => {
          await choosing;
          return [`pick ${++picks}`];
        },
      },
      budget: { isPaused: () => false },
      logger: silentLogger(),
      schedule: fakeSchedule(fakeClock()),
    });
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
      dj,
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

  it('/dj turns DJ mode on and off, takes a vibe, and shows how it stands', async () => {
    const off = 'DJ mode is off. Turn it on with `/dj on`, or say "Nimbus, you\'re the DJ".';
    expect(await run(djCommand, {}, 'show')).toBe(off);
    expect(await run(djCommand, {}, 'on')).toBe("🎧  DJ mode is on. I'll add a song whenever fewer than 2 are left. Anything you ask for plays before my picks.");
    expect(await run(djCommand, {}, 'show')).toBe('🎧  DJ mode is on. Change it with `/dj on vibe:`, or turn it off with `/dj off`.');
    expect(await run(djCommand, { vibe: '90s punk rock' }, 'on')).toBe('🎧  Got it. Vibe: **90s punk rock**.');
    expect(await run(djCommand, { vibe: '90s punk rock' }, 'on')).toBe('🎧  DJ mode is already on. Vibe: **90s punk rock**.');
    expect(await run(djCommand, {}, 'on')).toBe('🎧  DJ mode is already on. Vibe: **90s punk rock**.');
    expect(await run(djCommand, {}, 'show')).toBe('🎧  DJ mode is on, vibe: **90s punk rock**. Change it with `/dj on vibe:`, or turn it off with `/dj off`.');
    // Four songs are queued: it has added nothing to them.
    await settle(12);
    expect(order()).toBe('jazz blues funk soul');

    expect(await run(djCommand, {}, 'off')).toBe("🎧  DJ mode is off. I won't add more songs; what you queued still plays.");
    expect(await run(djCommand, {}, 'off')).toBe('DJ mode is already off.');
    // Without a subcommand it shows, like /queue.
    expect(await run(djCommand)).toBe(off);
    expect(order()).toBe('jazz blues funk soul');
  });

  it('/dj on keeps the music going with picks of its own, which /queue show marks and requests go ahead of', async () => {
    await run(queueCommand, {}, 'clear');
    expect(await run(djCommand, { vibe: 'funk' }, 'on')).toBe(
      "🎧  DJ mode is on. Vibe: **funk**. I'll add a song whenever fewer than 2 are left. Anything you ask for plays before my picks.",
    );
    await settle(12);
    const waiting = (await run(queueCommand, {}, 'show')) as { embeds: EmbedBuilder[] };
    expect(waiting.embeds[0]!.data.description).toBe('🎶 **Now playing:** [jazz](https://yt/jazz)\n\n__Up next:__\n**1.** [pick 1](https://yt/pick 1) · DJ pick');

    now += 5_000;
    expect(await run(playCommand, { query: 'rock' })).toBe('Added **rock** to the queue (position 1).');
    expect(order()).toBe('jazz rock pick 1');

    // Steered: the pick that was waiting goes, and the next is chosen for the new vibe when one is needed.
    expect(await run(djCommand, { vibe: 'calm' }, 'on')).toBe("🎧  Got it. Vibe: **calm**. I'm choosing my next pick again.");
    await settle(12);
    expect(order()).toBe('jazz rock');
    finish();
    await settle(12);
    expect(order()).toBe('rock pick 2');
    finish();
    await settle(12);
    const playing = (await run(queueCommand, {}, 'show')) as { embeds: EmbedBuilder[] };
    expect(playing.embeds[0]!.data.description).toBe(
      '🎶 **Now playing:** [pick 2](https://yt/pick 2) · DJ pick\n\n__Up next:__\n**1.** [pick 3](https://yt/pick 3) · DJ pick',
    );
    expect(played).toEqual(['jazz', 'rock', 'pick 2']);
  });

  it('/dj on joins whoever asked when it is in no call, and needs them to be in one', async () => {
    music.stop('g');
    botInCall = false;
    inVoice = false;
    expect(await run(djCommand, {}, 'on')).toBe('You need to be in a voice channel for me to DJ!');
    expect(dj!.status('g').on).toBe(false);
    expect(joined).toEqual([]);

    inVoice = true;
    expect(await run(djCommand, {}, 'on')).toContain('DJ mode is on.');
    expect(joined).toEqual(['vc']);
    await settle(12);
    // It starts the music itself.
    expect(played).toEqual(['jazz', 'pick 1']);
    expect(order()).toBe('pick 1 pick 2');
  });

  it('/dj on says why when no music can be fetched right now, and stays off; once on, it can still be given a vibe', async () => {
    music.stop('g');
    botInCall = false;
    noMusic = "Music needs a helper right now, and nobody's is running.";
    expect(await run(djCommand, { vibe: 'punk' }, 'on')).toBe(noMusic);
    expect(dj!.status('g').on).toBe(false);
    expect(joined).toEqual([]);

    noMusic = undefined;
    expect(await run(djCommand, { vibe: 'punk' }, 'on')).toContain('DJ mode is on. Vibe: **punk**.');
    noMusic = "Music needs a helper right now, and nobody's is running.";
    expect(await run(djCommand, { vibe: 'calm' }, 'on')).toContain('Got it. Vibe: **calm**.');
    expect(await run(djCommand, {}, 'off')).toContain('DJ mode is off.');
  });

  it('/stop turns DJ mode off too, also when its first song had yet to start', async () => {
    await run(djCommand, {}, 'on');
    expect(await run(stopCommand)).toBe('Stopped the music and cleared the queue. DJ mode is off.');
    expect(dj!.status('g').on).toBe(false);

    // It is still choosing its first song: nothing is playing, and nothing will.
    let chosen: () => void = () => undefined;
    choosing = new Promise((resolve) => (chosen = resolve));
    await run(djCommand, {}, 'on');
    await settle(12);
    expect(await run(stopCommand)).toBe('Nothing was playing. DJ mode is off.');
    chosen();
    await settle(12);
    expect(dj!.status('g').on).toBe(false);
    expect(played).toEqual(['jazz']);

    expect(await run(stopCommand)).toBe('There is no song playing.');
  });

  it('/dj says it failed in a process that has no DJ', async () => {
    dj = undefined;
    expect(await run(djCommand, {}, 'on')).toBe('There was an error executing that command.');
  });

  it('tells Discord what the commands take', () => {
    const queue = queueCommand.data.toJSON();
    expect(queue.options?.map((option) => option.name)).toEqual(['show', 'move', 'remove', 'shuffle', 'clear']);
    const djOptions = djCommand.data.toJSON().options as Array<{ name: string; options?: Array<Record<string, unknown>> }>;
    expect(djOptions.map((option) => option.name)).toEqual(['on', 'off', 'show']);
    expect(djOptions[0]!.options).toEqual([expect.objectContaining({ name: 'vibe', required: false, max_length: 200 })]);
    expect(djCommand).toMatchObject({ voice: 'in-call', feature: 'music' });
    const percent = volumeCommand.data.toJSON().options?.[0];
    expect(percent).toMatchObject({ name: 'percent', required: false, min_value: 10, max_value: 200 });
    const when = playCommand.data.toJSON().options?.find((option) => option.name === 'when') as { required?: boolean; choices?: Array<{ value: string }> };
    expect(when.required).toBe(false);
    expect(when.choices?.map((choice) => choice.value)).toEqual(['last', 'next', 'now']);
    // They only work where the call is, and are music.
    for (const command of [queueCommand, volumeCommand]) expect(command).toMatchObject({ voice: 'in-call', feature: 'music' });
  });
});
