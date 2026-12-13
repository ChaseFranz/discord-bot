import type { BetaMessage } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import type { MessagesApi } from '../../src/assistant/Assistant.js';
import type { ClaudeRouteConfig } from '../../src/config/config.js';
import { ClaudeSongPicker, PICKS_ASKED_FOR, describeBrief, parsePicks } from '../../src/music/dj/ClaudeSongPicker.js';
import type { DjBrief } from '../../src/music/dj/SongPicker.js';
import type { Logger } from '../../src/logging/logger.js';
import { silentLogger } from '../helpers.js';

type Params = Parameters<MessagesApi['stream']>[0];

const brief: DjBrief = {
  direction: '90s punk rock',
  played: [
    { title: 'Basket Case', askedBy: 'Sam', dj: false },
    { title: 'Ruby Soho', askedBy: undefined, dj: true, skippedAfterSeconds: 11.6 },
    { title: 'Linoleum', askedBy: undefined, dj: false },
  ],
  playing: { title: 'Self Esteem', askedBy: undefined, dj: true },
  queued: [{ title: 'Dammit', askedBy: 'Alex', dj: false }],
};

describe('ClaudeSongPicker', () => {
  let requests: Array<{ body: Params; signal: AbortSignal | undefined }>;
  let reply: { text: string; stopReason: BetaMessage['stop_reason'] };
  let costs: string[];
  let warnings: string[];
  /** What the shuffle draws, in turn. */
  let draws: number[];

  const messages: MessagesApi = {
    stream(body, options) {
      requests.push({ body, signal: options?.signal });
      return {
        on: () => undefined,
        finalMessage: async () =>
          ({
            model: 'claude-haiku-5-5',
            stop_reason: reply.stopReason,
            // Thinking, where it is on, comes first and is no part of the answer.
            content: reply.text ? [{ type: 'thinking', thinking: 'Bad Religion - Infected', signature: 's' }, { type: 'text', text: reply.text }] : [],
            usage: { input_tokens: 700, output_tokens: 40 },
          }) as unknown as BetaMessage,
      };
    },
  };

  const picker = (route: Partial<ClaudeRouteConfig> = {}) => {
    const logger = silentLogger();
    logger.warn = ((message: string) => {
      warnings.push(message);
      return logger;
    }) as Logger['warn'];
    return new ClaudeSongPicker({
      messages,
      usage: {
        recordClaude: (guildId, model, usage) => costs.push(`${guildId} ${model} ${usage.inputTokens}/${usage.outputTokens}`),
        recordTranscription: () => undefined,
        recordSpeech: () => undefined,
      },
      route: { model: 'claude-haiku-5-5', effort: 'low', thinking: false, ...route },
      assistantName: 'Nimbus',
      logger,
      // Draws that leave the order as the model gave it.
      random: () => draws.shift() ?? 0.999,
    });
  };

  beforeEach(() => {
    requests = [];
    reply = { text: 'Rancid - Time Bomb\nNOFX - Linoleum\nPennywise - Bro Hymn', stopReason: 'end_turn' };
    costs = [];
    warnings = [];
    draws = [];
  });

  it("hands the songs back in a random order, so the same question doesn't always lead to the same song", async () => {
    // The last place goes to the first of three, then the second place to the first of the two left.
    draws = [0, 0];
    expect(await picker().pick('g', brief)).toEqual(['NOFX - Linoleum', 'Pennywise - Bro Hymn', 'Rancid - Time Bomb']);
    draws = [0.5, 0.999];
    expect(await picker().pick('g', brief)).toEqual(['Rancid - Time Bomb', 'Pennywise - Bro Hymn', 'NOFX - Linoleum']);

    // Left to chance, every song gets its turn at the front.
    const real = new ClaudeSongPicker({
      messages,
      usage: { recordClaude: () => undefined, recordTranscription: () => undefined, recordSpeech: () => undefined },
      route: { model: 'claude-haiku-5-5', effort: 'low', thinking: false },
      assistantName: 'Nimbus',
      logger: silentLogger(),
    });
    const first = new Set<string>();
    for (let asked = 0; asked < 60; asked++) {
      const picks = await real.pick('g', brief);
      expect(picks.slice().sort()).toEqual(['NOFX - Linoleum', 'Pennywise - Bro Hymn', 'Rancid - Time Bomb']);
      first.add(picks[0]!);
    }
    expect(first.size).toBe(3);
  });

  it('asks Claude for a few songs, telling it where the music stands, and meters the request', async () => {
    expect(await picker().pick('g', brief)).toEqual(['Rancid - Time Bomb', 'NOFX - Linoleum', 'Pennywise - Bro Hymn']);

    expect(requests).toHaveLength(1);
    const { body, signal } = requests[0]!;
    expect(body).toMatchObject({
      model: 'claude-haiku-5-5',
      // The voice route answers without thinking first.
      thinking: { type: 'disabled' },
      output_config: { effort: 'low' },
      messages: [{ role: 'user', content: [{ type: 'text', text: describeBrief(brief) }] }],
    });
    expect(body.max_tokens).toBeGreaterThanOrEqual(200);
    const system = (body.system as Array<{ text: string }>).map((block) => block.text).join('\n');
    expect(system).toContain('You are Nimbus');
    expect(system).toContain(`Reply with ${PICKS_ASKED_FOR} songs, one per line, each as "Artist - Song title"`);
    // It can't take for ever: the music would run out while it waited.
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal!.aborted).toBe(false);
    expect(costs).toEqual(['g claude-haiku-5-5 700/40']);
    expect(warnings).toEqual([]);
  });

  it('lets the model think first where the voice route does, and takes only what it answers', async () => {
    expect(await picker({ model: 'claude-sonnet-5-5', effort: 'medium', thinking: true }).pick('g', brief)).toEqual([
      'Rancid - Time Bomb',
      'NOFX - Linoleum',
      'Pennywise - Bro Hymn',
    ]);
    expect(requests[0]!.body).toMatchObject({ model: 'claude-sonnet-5-5', thinking: { type: 'adaptive' }, output_config: { effort: 'medium' } });
  });

  it('suggests nothing when Claude declines or has nothing to say, and the request is still metered', async () => {
    reply = { text: "I can't help with that.", stopReason: 'refusal' };
    expect(await picker().pick('g', brief)).toEqual([]);
    expect(warnings).toEqual(['Claude declined to pick a song for the DJ.']);

    reply = { text: '', stopReason: 'end_turn' };
    expect(await picker().pick('g', brief)).toEqual([]);
    expect(costs).toHaveLength(2);
  });

  it('fails when the request fails, for the DJ to try again later', async () => {
    const failing = new ClaudeSongPicker({
      messages: { stream: () => ({ on: () => undefined, finalMessage: async () => Promise.reject(new Error('overloaded')) }) },
      usage: { recordClaude: () => costs.push('metered'), recordTranscription: () => undefined, recordSpeech: () => undefined },
      route: { model: 'claude-haiku-5-5', effort: 'low', thinking: false },
      assistantName: 'Nimbus',
      logger: silentLogger(),
    });
    await expect(failing.pick('g', brief)).rejects.toThrow('overloaded');
    expect(costs).toEqual([]);
  });
});

describe('describeBrief', () => {
  it('says what was asked for, what has played and how, and what is on and queued', () => {
    expect(describeBrief(brief)).toBe(
      [
        'Direction: 90s punk rock',
        'Played so far in this call, oldest first:',
        '- "Basket Case" (Sam asked for it)',
        '- "Ruby Soho" (your pick; skipped after 12 seconds)',
        '- "Linoleum" (someone asked for it)',
        'Playing now: "Self Esteem" (your pick)',
        'Queued after it:',
        '- "Dammit" (Alex asked for it)',
      ].join('\n'),
    );
  });

  it('says so when there is nothing to go by yet', () => {
    expect(describeBrief({ direction: undefined, played: [], playing: undefined, queued: [] })).toBe(
      [
        'Direction: none given (go by what people have been asking for)',
        'Played so far in this call: nothing before this.',
        'Playing now: nothing (your song starts the music)',
        'Queued after it: nothing.',
      ].join('\n'),
    );
  });

  it('tells a song that was skipped at once from one that played', () => {
    const skipped = describeBrief({ direction: undefined, played: [{ title: 'Creep', askedBy: 'Sam', dj: false, skippedAfterSeconds: 0 }], playing: undefined, queued: [] });
    expect(skipped).toContain('- "Creep" (Sam asked for it; skipped after 0 seconds)');
  });
});

describe('parsePicks', () => {
  it('takes one song per line', () => {
    expect(parsePicks('Rancid - Time Bomb\nNOFX - Linoleum\nPennywise - Bro Hymn')).toEqual(['Rancid - Time Bomb', 'NOFX - Linoleum', 'Pennywise - Bro Hymn']);
  });

  it('drops numbering, bullets and quotes the model added anyway, and lines that are no song', () => {
    const reply = [
      '1. Rancid - Time Bomb',
      '2) "NOFX - Linoleum"',
      '',
      '- Pennywise - Bro Hymn',
      '* “Bad Religion - Infected”',
      '---',
      '   • Lagwagon - May 16   ',
    ].join('\n');
    expect(parsePicks(reply)).toEqual(['Rancid - Time Bomb', 'NOFX - Linoleum', 'Pennywise - Bro Hymn', 'Bad Religion - Infected', 'Lagwagon - May 16']);
  });

  it('keeps a song whose name starts with a number or has a dash or quotes in it', () => {
    expect(parsePicks('blink-182 - Dammit\n99 Luftballons - Nena\n3 Doors Down - Kryptonite\nThe "Chamber" - Lenny Kravitz')).toEqual([
      'blink-182 - Dammit',
      '99 Luftballons - Nena',
      '3 Doors Down - Kryptonite',
      'The "Chamber" - Lenny Kravitz',
    ]);
  });

  it('takes each song once, no more than a few, and no paragraph for a song', () => {
    expect(parsePicks('A - one\nA - one\nB - two')).toEqual(['A - one', 'B - two']);
    const many = Array.from({ length: 9 }, (_unused, index) => `Band - Song ${index + 1}`);
    expect(parsePicks(many.join('\n'))).toEqual(many.slice(0, PICKS_ASKED_FOR + 2));
    expect(parsePicks(`Sure! Here are some songs that would fit well after what has been playing in the call so far, chosen with the direction in mind and with an eye to variety:\nRancid - Time Bomb`)).toEqual([
      'Rancid - Time Bomb',
    ]);
    expect(parsePicks('')).toEqual([]);
  });
});
