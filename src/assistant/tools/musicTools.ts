import { z } from 'zod';
import { PLAY_WHEN, labelled, type MusicService, type PlayResult, type PlayWhen, type SkipResult } from '../../music/MusicService.js';
import { MUSIC_TURNED_OFF, MusicError } from '../../music/types.js';
import { DEFAULT_VOLUME, MAX_VOLUME, MIN_VOLUME } from '../../music/volume.js';
import { NativeToolProvider, defineTool, type NativeTool } from './nativeTool.js';
import type { ToolContext, ToolResult } from './types.js';

const NOT_IN_VOICE: ToolResult = {
  content: "The person you're talking to isn't in a voice channel, so there's no music to control for them.",
  isError: true,
};

const TURNED_OFF: ToolResult = {
  content: `${MUSIC_TURNED_OFF} Nothing can be played, queued, paused or skipped. Tell them music is turned off for now.`,
  isError: true,
};

/** Converts expected music failures ("nothing is playing") into error results the model can relay. */
function guard<I>(run: (input: I, context: ToolContext) => Promise<string> | string) {
  return async (input: I, context: ToolContext): Promise<ToolResult> => {
    try {
      return { content: await run(input, context) };
    } catch (error) {
      if (error instanceof MusicError) return { content: error.message, isError: true };
      throw error;
    }
  };
}

/**
 * Music controls for the assistant. With music turned off the tools stay, so Nimbus still knows
 * what was asked, but each one answers that music is off and Nimbus says so.
 */
export function createMusicToolProvider(music: MusicService, options: { enabled: boolean } = { enabled: true }): NativeToolProvider {
  const tools: NativeTool[] = [
    defineTool({
      name: 'play_music',
      description:
        'Play a song from YouTube in the voice channel of the person you are talking to: it starts now if nothing ' +
        'is playing, otherwise it is added to the end of the queue. Use it whenever they ask you to play or queue ' +
        'something. With `when`, it goes somewhere else: "next" is straight after the song playing ("play X next", ' +
        '"after this one"), and "now" starts it at once in place of the song playing ("play X now", "put X on ' +
        'instead"). Several songs asked for next (or now) together play in the order you call this for them, the ' +
        'same as without `when`. A song already waiting in the queue is moved up, not queued twice. ' +
        'Finding the song takes a few seconds, so in a call, say your few words before this call, not after it.',
      // Several songs asked for at once are looked up together; the queue keeps the order they were asked in.
      parallel: true,
      // Finding the song takes a few seconds: in a call, something is said first (see VoiceConversationService).
      slow: true,
      input: z.object({
        // Title first: asked for the artist first, the model sometimes wrote a wrong band ahead of a well-known song.
        query: z
          .string()
          .min(1)
          .describe(
            'A YouTube URL, or what to search YouTube for. For a song, that is its title and then who it is by ' +
              '("song title by artist"); when you aren\'t sure who it is by, the title alone.',
          ),
        when: z.enum(PLAY_WHEN).optional().describe('Where it goes: "last" (the default), "next" or "now".'),
      }),
      run: async ({ query, when }, context) => {
        if (!context.voiceChannelId) return NOT_IN_VOICE;
        try {
          const played = await music.play(context.guildId, context.voiceChannelId, query, {
            requestedAt: context.requestedAt,
            by: context.userDisplayName,
            when,
          });
          return playedText(played, when ?? 'last');
        } catch (error) {
          if (error instanceof MusicError) return { content: error.message, isError: true };
          throw error;
        }
      },
    }),
    defineTool({
      name: 'skip_track',
      description:
        'Skip the song that is playing and go to the next one in the queue; with `songs`, skip that many in all ' +
        '("skip the next two" is 2). Only a song they had heard when they asked is skipped: if several people ask ' +
        'at once, the first request does it and the others are told it is done.',
      input: z.object({
        songs: z.number().int().min(1).max(50).optional().describe('How many songs to skip, starting with the one playing. Default 1.'),
      }),
      run: guard(({ songs }, context) =>
        skippedText(music.skip(context.guildId, { requestedAt: context.requestedAt, by: context.userDisplayName, songs }), context.userDisplayName),
      ),
    }),
    defineTool({
      name: 'pause_music',
      description: 'Pause the music.',
      input: z.object({}),
      run: guard((_input, context) => `Paused "${music.pause(context.guildId).title}".`),
    }),
    defineTool({
      name: 'resume_music',
      description: 'Resume paused music.',
      input: z.object({}),
      run: guard((_input, context) => `Resumed "${music.resume(context.guildId).title}".`),
    }),
    defineTool({
      name: 'stop_music',
      description:
        'Stop the music and clear the whole queue. Use it when they want the music off, not just paused. To empty ' +
        'the queue but keep the song that is playing, use clear_queue.',
      input: z.object({}),
      run: guard((_input, context) => {
        const cleared = music.stop(context.guildId, { requestedAt: context.requestedAt, by: context.userDisplayName });
        if (cleared === 0) return "Stopped: the songs that were still being looked up won't be played.";
        return `Stopped the music and cleared ${cleared} track${cleared === 1 ? '' : 's'}.`;
      }),
    }),
    defineTool({
      name: 'get_music_queue',
      description:
        "List what's playing and everything queued after it, each song with its id (id 12), and the music's " +
        'volume. The situation note already lists the first songs: use this when you need the whole queue.',
      input: z.object({}),
      run: guard((_input, context) => {
        const { state, current, upcoming } = music.status(context.guildId);
        const volume = `Music volume: ${music.volume(context.guildId)}%.`;
        if (!current) return `Nothing is playing and the queue is empty. ${volume}`;
        const next = upcoming.length > 0 ? `\nUp next:\n${upcoming.map((track, index) => `${index + 1}. ${labelled(track)}`).join('\n')}` : '\nNothing else queued.';
        return `${state === 'paused' ? 'Paused' : 'Now playing'}: ${labelled(current)}${next}\n${volume}`;
      }),
    }),
    defineTool({
      name: 'move_track',
      description:
        'Move a song that is waiting in the queue to another place in it ("move that one up", "play the Queen one ' +
        'after this", "put mine last"). Anyone may move any song. Say which song by its id (id 12), which the ' +
        'situation note and get_music_queue give; if you can\'t tell which song they mean, ask.',
      input: z.object({
        song: z.number().int().positive().describe('The id of the song to move, e.g. 12.'),
        position: z.number().int().min(1).describe('Where it goes among the songs still to come: 1 plays next. A number past the end puts it last.'),
      }),
      run: guard(({ song, position }, context) => {
        const moved = music.move(context.guildId, song, position);
        const waiting = music.status(context.guildId).upcoming.length;
        return `Moved ${labelled(moved.track)} to ${moved.position === 1 ? 'the front of the queue: it plays next' : moved.position === waiting ? 'the end of the queue' : `position ${moved.position} of ${waiting}`}.`;
      }),
    }),
    defineTool({
      name: 'remove_track',
      description:
        'Take one song out of the queue so that it doesn\'t play ("take that one off", "never mind the last one"). ' +
        'Anyone may remove any song. Say which by its id (id 12); if you can\'t tell which song they mean, ask. ' +
        'To skip the song that is playing, use skip_track.',
      input: z.object({
        song: z.number().int().positive().describe('The id of the song to remove, e.g. 12.'),
      }),
      run: guard(({ song }, context) => {
        const { track, wasPlaying } = music.remove(context.guildId, song, { requestedAt: context.requestedAt, by: context.userDisplayName });
        return wasPlaying ? `"${track.title}" had started playing by then, so it was skipped.` : `Removed "${track.title}" from the queue.`;
      }),
    }),
    defineTool({
      name: 'shuffle_queue',
      description: 'Put the songs waiting in the queue in a random order. The song playing carries on.',
      input: z.object({}),
      run: guard((_input, context) => {
        const order = music.shuffle(context.guildId);
        return `Shuffled the ${order.length} songs in the queue. Now up next: ${order.slice(0, 5).map((track, index) => `${index + 1}. ${labelled(track)}`).join(', ')}${order.length > 5 ? ', ...' : ''}.`;
      }),
    }),
    defineTool({
      name: 'clear_queue',
      description:
        'Empty the queue, but let the song that is playing finish ("clear the queue", "start the queue over"). ' +
        'To stop the music as well, use stop_music.',
      input: z.object({}),
      run: guard((_input, context) => {
        const cleared = music.clearUpcoming(context.guildId, { requestedAt: context.requestedAt, by: context.userDisplayName });
        const current = music.status(context.guildId).current;
        const kept = current ? ` "${current.title}" plays on.` : '';
        return cleared === 0 ? `Nothing was waiting in the queue.${kept}` : `Cleared ${cleared} song${cleared === 1 ? '' : 's'} from the queue.${kept}`;
      }),
    }),
    defineTool({
      name: 'set_music_volume',
      description:
        `Set how loud the music is for everyone in the call, in percent of the normal volume: ${DEFAULT_VOLUME} is normal, ` +
        `50 sounds about half as loud, ${MAX_VOLUME} (the most) about twice as loud, and ${MIN_VOLUME} is the least. The situation ` +
        `note says what it is now when it isn't ${DEFAULT_VOLUME}. For "a bit quieter" or "a bit louder", change it by about 20 ` +
        'from what it is now; for "much quieter" or "way too loud", to about half of what it is now; for "20% ' +
        'quieter", by a fifth. It lasts until the call ends, and it changes the music only, not how loud you are.',
      input: z.object({
        percent: z.number().min(0).max(1_000).describe(`The new volume, e.g. 80. ${DEFAULT_VOLUME} is the normal volume.`),
      }),
      run: guard(({ percent }, context) => volumeText(music.setVolume(context.guildId, percent), percent)),
    }),
  ];
  return new NativeToolProvider('music', options.enabled ? tools : tools.map((tool) => ({ ...tool, run: async () => TURNED_OFF })));
}

/** What play_music tells the model. */
function playedText({ track, position, alreadyQueued, moved, replaced }: PlayResult, when: PlayWhen): string {
  if (alreadyQueued) {
    const who = track.requestedBy ?? 'someone else';
    return position === 0
      ? `"${track.title}" is already playing: ${who} asked for it at the same time, so it wasn't added twice.`
      : `"${track.title}" was already added to the queue at position ${position} (${who} asked for it at the same time), so it wasn't added twice.`;
  }
  const instead = replaced ? `, in place of "${replaced.title}"` : '';
  if (moved) {
    return position === 0
      ? `"${track.title}" was waiting in the queue: it's playing now${instead}.`
      : `"${track.title}" was already waiting in the queue, so it was moved up to position ${position}${position === 1 ? ': it plays next' : ''}.`;
  }
  if (position === 0) return `Now playing "${track.title}" (${track.url})${instead}.`;
  if (when !== 'last') return `Added "${track.title}" to the queue at position ${position}${position === 1 ? ': it plays next' : ', after the others asked for with it'}.`;
  return `Added "${track.title}" to the queue at position ${position}.`;
}

/** What set_music_volume tells the model. */
function volumeText({ from, to }: { from: number; to: number }, asked: number): string {
  const limit = to === MIN_VOLUME && asked < MIN_VOLUME ? ', the lowest it goes' : to === MAX_VOLUME && asked > MAX_VOLUME ? ', the highest it goes' : '';
  if (to === from) return `The music volume was already ${to}%${limit}.`;
  return `The music volume is now ${to}%${limit} (it was ${from}%).`;
}

/** What skip_track tells the model. */
function skippedText({ skipped, notHeardYet, previous }: SkipResult, who: string): string {
  const [first, ...more] = skipped;
  if (first) {
    return more.length === 0 ? `Skipped "${first.title}".` : `Skipped "${first.title}" and the next ${more.length} (${more.map((track) => `"${track.title}"`).join(', ')}).`;
  }
  const by = previous?.by && previous.by !== who ? ` (${previous.by} asked for that too)` : '';
  if (!notHeardYet) return `Nothing more was skipped: "${previous?.track.title ?? 'that song'}" was already being skipped${by}.`;
  if (previous) {
    return (
      `Nothing more was skipped: "${previous.track.title}", the song ${who} meant, was already skipped${by}, and "${notHeardYet.title}" ` +
      `only started after they asked. Tell them it's done; if they want "${notHeardYet.title}" skipped too, they can ask again.`
    );
  }
  return `Nothing was skipped: "${notHeardYet.title}" only started after ${who} asked. If they want it skipped, they can ask again.`;
}
