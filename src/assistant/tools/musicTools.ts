import { z } from 'zod';
import type { MusicService, PlayResult, SkipResult } from '../../music/MusicService.js';
import { MUSIC_TURNED_OFF, MusicError } from '../../music/types.js';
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
        'is playing, otherwise it is added to the queue. Use it whenever they ask you to play or queue something. ' +
        'Finding the song takes a few seconds, so in a call, say your few words before this call, not after it.',
      // Several songs asked for at once are looked up together; the queue keeps the order they were asked in.
      parallel: true,
      // Finding the song takes a few seconds: in a call, something is said first (see VoiceConversationService).
      slow: true,
      input: z.object({
        query: z.string().min(1).describe('A YouTube URL, or search terms such as "artist - song title".'),
      }),
      run: async ({ query }, context) => {
        if (!context.voiceChannelId) return NOT_IN_VOICE;
        try {
          const played = await music.play(context.guildId, context.voiceChannelId, query, { requestedAt: context.requestedAt, by: context.userDisplayName });
          return playedText(played);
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
      description: 'Stop the music and clear the whole queue. Use it when they want the music off, not just paused.',
      input: z.object({}),
      run: guard((_input, context) => {
        const cleared = music.stop(context.guildId);
        return `Stopped the music and cleared ${cleared} track${cleared === 1 ? '' : 's'}.`;
      }),
    }),
    defineTool({
      name: 'get_music_queue',
      description: "List what's playing and what's queued up next.",
      input: z.object({}),
      run: guard((_input, context) => {
        const { state, current, upcoming } = music.status(context.guildId);
        if (!current) return 'Nothing is playing and the queue is empty.';
        const next = upcoming.length > 0 ? `\nUp next:\n${upcoming.map((t, i) => `${i + 1}. ${t.title}`).join('\n')}` : '\nNothing else queued.';
        return `${state === 'paused' ? 'Paused' : 'Now playing'}: ${current.title}${next}`;
      }),
    }),
  ];
  return new NativeToolProvider('music', options.enabled ? tools : tools.map((tool) => ({ ...tool, run: async () => TURNED_OFF })));
}

/** What play_music tells the model. */
function playedText({ track, position, alreadyQueued }: PlayResult): string {
  if (alreadyQueued) {
    const who = track.requestedBy ?? 'someone else';
    return position === 0
      ? `"${track.title}" is already playing: ${who} asked for it at the same time, so it wasn't added twice.`
      : `"${track.title}" was already added to the queue at position ${position} (${who} asked for it at the same time), so it wasn't added twice.`;
  }
  return position === 0 ? `Now playing "${track.title}" (${track.url}).` : `Added "${track.title}" to the queue at position ${position}.`;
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
