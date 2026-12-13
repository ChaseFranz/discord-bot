import type { BetaTextBlock } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import type { MessagesApi } from '../../assistant/Assistant.js';
import type { ClaudeRouteConfig } from '../../config/config.js';
import type { Logger } from '../../logging/logger.js';
import type { UsageMeter } from '../../usage/UsageService.js';
import { claudeUsageFrom } from '../../usage/UsageService.js';
import type { DjBrief, DjSong, SongPicker } from './SongPicker.js';

export interface ClaudeSongPickerDeps {
  messages: MessagesApi;
  usage: UsageMeter;
  /** The model that picks, and how hard it thinks about it: the one that talks in calls. */
  route: ClaudeRouteConfig;
  assistantName: string;
  logger: Logger;
  /** Draws the order the songs are tried in (0 up to, not including, 1). Math.random unless given. */
  random?: () => number;
}

/**
 * How many songs are asked for each time. One of them becomes the pick: asked the same thing twice,
 * the model answers with much the same songs in the same order, so always taking its first would
 * open every call with the same song.
 */
export const PICKS_ASKED_FOR = 5;
const REQUEST_TIMEOUT_MS = 30_000;
/** Room for a few short lines, and for thinking first where the route has that on. */
const MAX_TOKENS = 1_000;
const LONGEST_PICK = 150;

/**
 * Chooses the DJ's songs by asking Claude, which knows a great deal of music: one short request
 * per pick, with what has played in the call and what people asked the music to be like. It asks
 * for a few songs that would each do, and hands them back in a random order.
 */
export class ClaudeSongPicker implements SongPicker {
  constructor(private readonly deps: ClaudeSongPickerDeps) {}

  async pick(guildId: string, brief: DjBrief): Promise<string[]> {
    const { messages, usage, route, logger, random = Math.random } = this.deps;
    const response = await messages
      .stream(
        {
          model: route.model,
          max_tokens: MAX_TOKENS,
          thinking: route.thinking ? { type: 'adaptive' } : { type: 'disabled' },
          output_config: { effort: route.effort },
          system: [{ type: 'text', text: this.systemPrompt() }],
          messages: [{ role: 'user', content: [{ type: 'text', text: describeBrief(brief) }] }],
        },
        { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
      )
      .finalMessage();
    usage.recordClaude(guildId, response.model, claudeUsageFrom(response.usage));
    if (response.stop_reason === 'refusal') {
      logger.warn('Claude declined to pick a song for the DJ.');
      return [];
    }
    const text = response.content
      .filter((block): block is BetaTextBlock => block.type === 'text')
      .map((block) => block.text)
      .join('');
    return shuffled(parsePicks(text), random);
  }

  private systemPrompt(): string {
    return `You are ${this.deps.assistantName}, the voice assistant in a Discord server, and right now you are the DJ in a voice call: you keep the music going for the friends in it. Choose what plays next.

Reply with ${PICKS_ASKED_FOR} songs, one per line, each as "Artist - Song title", and nothing else: no numbering, no comments. Each line is used as a YouTube search, so give the song's usual title and its main artist. One of them is played, drawn at random so that the music isn't the same every time: make every one a good choice for what plays next, each by a different artist unless the direction is one artist.

How to choose:
- When people gave a direction, follow it. It is in their words: read it the way they would mean it ("90s punk rock" is punk from the 1990s by many bands, not one band's catalogue).
- Without one, go by what people asked for in this call: more in that spirit, not the same songs again.
- Never a song that has already been played or is queued. Not the artist of the song playing now or of the one before it either, unless the direction is that artist.
- A pick of yours that was skipped wasn't wanted. Move away from it (that artist, that mood) instead of trying something like it again.
- Choose like a good DJ: a sensible step from the song playing now, mostly songs the room will know with the odd less obvious one. What people asked for says more about their taste than your own earlier picks do.
- Real songs that are on YouTube, in their studio version. Only when people asked for live versions, covers or remixes, say which in the line ("Queen - Bohemian Rhapsody live").`;
  }
}

/** The brief as the model reads it. */
export function describeBrief(brief: DjBrief): string {
  const lines = [`Direction: ${brief.direction ?? 'none given (go by what people have been asking for)'}`];
  if (brief.played.length > 0) lines.push('Played so far in this call, oldest first:', ...brief.played.map((song) => `- ${describeSong(song)}`));
  else lines.push('Played so far in this call: nothing before this.');
  lines.push(`Playing now: ${brief.playing ? describeSong(brief.playing) : 'nothing (your song starts the music)'}`);
  if (brief.queued.length > 0) lines.push('Queued after it:', ...brief.queued.map((song) => `- ${describeSong(song)}`));
  else lines.push('Queued after it: nothing.');
  return lines.join('\n');
}

function describeSong(song: DjSong): string {
  const how = song.dj ? 'your pick' : song.askedBy ? `${song.askedBy} asked for it` : 'someone asked for it';
  const skipped = song.skippedAfterSeconds === undefined ? '' : `; skipped after ${Math.round(song.skippedAfterSeconds)} seconds`;
  return `"${song.title}" (${how}${skipped})`;
}

/** The same items in a random order. */
function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const order = items.slice();
  for (let index = order.length - 1; index > 0; index--) {
    const other = Math.floor(random() * (index + 1));
    [order[index], order[other]] = [order[other]!, order[index]!];
  }
  return order;
}

/** The songs in the model's reply: one per line, without any numbering, bullets or quotes it added anyway. */
export function parsePicks(text: string): string[] {
  const picks: string[] = [];
  for (const line of text.split('\n')) {
    const pick = line
      .trim()
      .replace(/^(?:[-*•]|\d+[.)])\s*/, '')
      .replace(/^["“](.*)["”]$/, '$1')
      .trim();
    // A line without letters or digits is not a song, and neither is a paragraph.
    if (!/[\p{L}\p{N}]/u.test(pick) || pick.length > LONGEST_PICK) continue;
    if (!picks.includes(pick)) picks.push(pick);
  }
  return picks.slice(0, PICKS_ASKED_FOR + 2);
}
