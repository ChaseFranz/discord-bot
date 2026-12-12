import { EmbedBuilder, InteractionContextType, SlashCommandBuilder } from 'discord.js';
import { PLAY_WHEN, type MusicService, type PlayWhen } from '../../music/MusicService.js';
import { MusicError, type Track } from '../../music/types.js';
import { DEFAULT_VOLUME, MAX_VOLUME, MIN_VOLUME } from '../../music/volume.js';
import type { CommandContext } from '../context.js';
import { requireVoice, type BotCommand } from '../types.js';

const QUEUE_DISPLAY_LIMIT = 20;

export const playCommand: BotCommand = {
  data: new SlashCommandBuilder()
    .setName('play')
    .setDescription('Plays a song from YouTube using a URL or search query')
    .setContexts(InteractionContextType.Guild)
    .addStringOption((option) => option.setName('query').setDescription('The YouTube URL or search query').setRequired(true))
    .addStringOption((option) =>
      option
        .setName('when')
        .setDescription('Where it goes in the queue (default: last)')
        .addChoices(
          { name: 'Last: at the end of the queue', value: 'last' },
          { name: 'Next: right after the song playing', value: 'next' },
          { name: 'Now: in place of the song playing', value: 'now' },
        ),
    ),
  usage: '/play query: https://www.youtube.com/watch?v=example when: Next',
  cooldownSeconds: 2,
  voice: 'starts-call',
  feature: 'music',

  async execute(context, services) {
    const { music } = requireVoice(services);
    const call = await services.calls.voiceChannelOf(context.guildId, context.userId);
    if (!call) {
      await context.editReply('You need to be in a voice channel to play music!');
      return;
    }
    const query = context.string('query') ?? '';
    const asked = context.string('when');
    const when: PlayWhen = PLAY_WHEN.find((choice) => choice === asked) ?? 'last';
    const { track, position, alreadyQueued, moved, replaced } = await music.play(context.guildId, call.id, query, {
      requestedAt: context.requestedAt,
      by: context.displayName,
      when,
    });
    if (alreadyQueued) {
      await context.editReply(`**${track.title}** was already queued by ${track.requestedBy ?? 'someone else'} at the same time, so it wasn't added twice.`);
      return;
    }
    const instead = replaced ? ` in place of **${replaced.title}**` : '';
    if (position === 0) {
      await context.editReply(`Now playing **${track.title}**${instead}.`);
    } else if (moved) {
      await context.editReply(`**${track.title}** was already in the queue, so I moved it up to position ${position}.`);
    } else {
      await context.editReply(position === 1 && when !== 'last' ? `**${track.title}** plays next.` : `Added **${track.title}** to the queue (position ${position}).`);
    }
  },
};

export const skipCommand: BotCommand = {
  data: new SlashCommandBuilder().setName('skip').setDescription('Skips the current song').setContexts(InteractionContextType.Guild),
  usage: '/skip',
  voice: 'in-call',
  feature: 'music',
  async execute(context, services) {
    const { skipped, notHeardYet, previous } = requireVoice(services).music.skip(context.guildId, {
      requestedAt: context.requestedAt,
      by: context.displayName,
    });
    if (skipped[0]) {
      await context.editReply(`Skipped **${skipped[0].title}**.`);
      return;
    }
    const by = previous?.by && previous.by !== context.displayName ? ` by ${previous.by}` : '';
    if (!notHeardYet) {
      await context.editReply(`**${previous?.track.title ?? 'That song'}** is already being skipped${by}.`);
      return;
    }
    await context.editReply(
      previous
        ? `**${previous.track.title}** was already skipped${by}, so **${notHeardYet.title}** keeps playing. Use /skip again to skip it too.`
        : `**${notHeardYet.title}** only started after you asked, so it keeps playing. Use /skip again to skip it.`,
    );
  },
};

export const stopCommand: BotCommand = {
  data: new SlashCommandBuilder()
    .setName('stop')
    .setDescription('Stops the music and clears the queue')
    .setContexts(InteractionContextType.Guild),
  usage: '/stop',
  voice: 'in-call',
  feature: 'music',
  async execute(context, services) {
    requireVoice(services).music.stop(context.guildId, { requestedAt: context.requestedAt, by: context.displayName });
    await context.editReply('Stopped the music and cleared the queue.');
  },
};

export const pauseCommand: BotCommand = {
  data: new SlashCommandBuilder().setName('pause').setDescription('Pauses the current song').setContexts(InteractionContextType.Guild),
  usage: '/pause',
  voice: 'in-call',
  feature: 'music',
  async execute(context, services) {
    requireVoice(services).music.pause(context.guildId);
    await context.editReply('⏸️  Paused the current song.');
  },
};

export const resumeCommand: BotCommand = {
  data: new SlashCommandBuilder()
    .setName('resume')
    .setDescription('Resumes playback if the player is paused')
    .setContexts(InteractionContextType.Guild),
  usage: '/resume',
  voice: 'in-call',
  feature: 'music',
  async execute(context, services) {
    requireVoice(services).music.resume(context.guildId);
    await context.editReply('▶️  Resumed the song.');
  },
};

export const queueCommand: BotCommand = {
  data: new SlashCommandBuilder()
    .setName('queue')
    .setDescription('Shows or changes the music queue')
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((sub) => sub.setName('show').setDescription('Shows what is playing and what is queued'))
    .addSubcommand((sub) =>
      sub
        .setName('move')
        .setDescription('Moves a queued song to another place in the queue')
        .addIntegerOption((option) => option.setName('from').setDescription('Where the song is now (its number in /queue show)').setMinValue(1).setRequired(true))
        .addIntegerOption((option) => option.setName('to').setDescription('Where it should go: 1 plays next').setMinValue(1).setRequired(true)),
    )
    .addSubcommand((sub) =>
      sub
        .setName('remove')
        .setDescription('Takes a queued song out of the queue')
        .addIntegerOption((option) => option.setName('position').setDescription('Where the song is (its number in /queue show)').setMinValue(1).setRequired(true)),
    )
    .addSubcommand((sub) => sub.setName('shuffle').setDescription('Puts the queued songs in a random order'))
    .addSubcommand((sub) => sub.setName('clear').setDescription('Empties the queue; the song playing carries on')),
  usage: '/queue show, /queue move from: 4 to: 1, /queue remove position: 2, /queue shuffle, /queue clear',
  voice: 'in-call',
  feature: 'music',
  async execute(context, services) {
    const { music } = requireVoice(services);
    switch (context.subcommand) {
      case 'move': {
        const from = queuedAt(music, context, 'from');
        const { track, position } = music.move(context.guildId, from.id!, context.integer('to') ?? 1);
        await context.editReply(position === 1 ? `**${track.title}** plays next.` : `Moved **${track.title}** to position ${position}.`);
        return;
      }
      case 'remove': {
        const { track } = music.remove(context.guildId, queuedAt(music, context, 'position').id!, { requestedAt: context.requestedAt, by: context.displayName });
        await context.editReply(`Removed **${track.title}** from the queue.`);
        return;
      }
      case 'shuffle': {
        const order = music.shuffle(context.guildId);
        await context.editReply(`🔀  Shuffled ${order.length} songs. Next up: **${order[0]!.title}**.`);
        return;
      }
      case 'clear': {
        const cleared = music.clearUpcoming(context.guildId, { requestedAt: context.requestedAt, by: context.displayName });
        await context.editReply(cleared === 0 ? 'Nothing was waiting in the queue.' : `Cleared ${cleared} song${cleared === 1 ? '' : 's'} from the queue. The song playing carries on.`);
        return;
      }
      default:
        await showQueue(context, music);
    }
  },
};

export const volumeCommand: BotCommand = {
  data: new SlashCommandBuilder()
    .setName('volume')
    .setDescription('Shows or sets how loud the music is for everyone in the call')
    .setContexts(InteractionContextType.Guild)
    .addIntegerOption((option) =>
      option
        .setName('percent')
        .setDescription(`${DEFAULT_VOLUME} is the normal volume, 50 about half as loud, ${MAX_VOLUME} about twice as loud`)
        .setMinValue(MIN_VOLUME)
        .setMaxValue(MAX_VOLUME),
    ),
  usage: '/volume percent: 70',
  voice: 'in-call',
  feature: 'music',
  async execute(context, services) {
    const { music } = requireVoice(services);
    const percent = context.integer('percent');
    if (percent === null) {
      await context.editReply(`🔊  The music volume is ${music.volume(context.guildId)}% (${DEFAULT_VOLUME}% is normal).`);
      return;
    }
    const { from, to } = music.setVolume(context.guildId, percent);
    await context.editReply(to === from ? `🔊  The music volume is already ${to}%.` : `🔊  Music volume: ${to}% (was ${from}%). It goes back to ${DEFAULT_VOLUME}% when the call ends.`);
  },
};

/** The queued song at the place the person gave (1 is next), as /queue show numbers them. */
function queuedAt(music: MusicService, context: CommandContext, option: string): Track {
  const position = context.integer(option) ?? 0;
  const { upcoming } = music.status(context.guildId);
  const track = upcoming[position - 1];
  if (!track) {
    throw new MusicError(upcoming.length === 0 ? 'Nothing is waiting in the queue.' : `There is no song at position ${position}: the queue has ${upcoming.length}.`);
  }
  return track;
}

async function showQueue(context: CommandContext, music: MusicService): Promise<void> {
  const { state, current, upcoming } = music.status(context.guildId);
  if (!current) {
    await context.editReply('There is no song playing.');
    return;
  }
  const parts = [`🎶 **${state === 'paused' ? 'Paused' : 'Now playing'}:** [${current.title}](${current.url})`];
  if (upcoming.length > 0) {
    const list = upcoming
      .slice(0, QUEUE_DISPLAY_LIMIT)
      .map((track, index) => `**${index + 1}.** [${track.title}](${track.url})${track.requestedBy ? ` · ${track.requestedBy}` : ''}`)
      .join('\n');
    parts.push(`\n__Up next:__\n${list}`);
  }
  const volume = music.volume(context.guildId);
  const footer = [
    upcoming.length > QUEUE_DISPLAY_LIMIT ? `…and ${upcoming.length - QUEUE_DISPLAY_LIMIT} more` : `Total tracks: ${upcoming.length + 1}`,
    ...(volume === DEFAULT_VOLUME ? [] : [`Volume: ${volume}%`]),
  ];
  const embed = new EmbedBuilder()
    .setTitle('Music queue')
    .setDescription(parts.join('\n').slice(0, 4096))
    .setFooter({ text: footer.join(' · ') });
  await context.editReply({ embeds: [embed] });
}
