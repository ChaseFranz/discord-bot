import { Readable } from 'node:stream';
import { createRequire } from 'node:module';
import { AudioReceiveStream, EndBehaviorType, type VoiceReceiver } from '@discordjs/voice';
import type { PcmFormat, SpeechToText, TranscriptionHooks } from '../../src/speech/ports.js';
import { DEFAULT_CAPTURE_OPTIONS, captureUtterance, type CaptureContext } from '../../src/voice/SpeechCapture.js';
import { silentLogger } from '../helpers.js';

const require = createRequire(import.meta.url);
const { OpusEncoder } = require('@discordjs/opus') as { OpusEncoder: new (rate: number, channels: number) => { encode(pcm: Buffer): Buffer } };

/** `count` real 20 ms Opus packets of a tone, as Discord sends them. */
function opusPackets(count: number): Buffer[] {
  const encoder = new OpusEncoder(48_000, 2);
  const frame = Buffer.alloc(960 * 4);
  for (let sample = 0; sample < 960; sample++) {
    const value = Math.round(Math.sin(sample / 10) * 8_000);
    frame.writeInt16LE(value, sample * 4);
    frame.writeInt16LE(value, sample * 4 + 2);
  }
  return Array.from({ length: count }, () => encoder.encode(frame));
}

describe('captureUtterance', () => {
  let subscriptions: Array<{ userId: string; options: unknown }>;
  let heardBySpeechToText: { bytes: number; format: PcmFormat } | undefined;
  let ticks: number;

  /** A receiver whose stream for a person is the given packets, then the end (they went quiet). */
  const receiver = (packets: Buffer[]) =>
    ({
      subscribe: (userId: string, options: unknown) => {
        subscriptions.push({ userId, options });
        return Readable.from(packets, { objectMode: true });
      },
    }) as unknown as VoiceReceiver;

  /** Speech-to-text that reads all the audio, reporting `partials` on the way, then gives `text`. */
  const stt = (text: string, partials: string[] = []): SpeechToText => ({
    transcribe: async (audio: AsyncIterable<Buffer>, format: PcmFormat, _signal?: AbortSignal, hooks?: TranscriptionHooks) => {
      let bytes = 0;
      for await (const chunk of audio) bytes += chunk.length;
      for (const partial of partials) hooks?.onPartial?.(partial);
      heardBySpeechToText = { bytes, format };
      return text;
    },
  });

  const capture = (packets: Buffer[], speechToText: SpeechToText, extra: Partial<CaptureContext> = {}) =>
    captureUtterance({
      receiver: receiver(packets),
      userId: 'u-alice',
      stt: speechToText,
      options: { ...DEFAULT_CAPTURE_OPTIONS, silenceMs: 650 },
      clock: () => ++ticks,
      logger: silentLogger(),
      ...extra,
    });

  beforeEach(() => {
    subscriptions = [];
    heardBySpeechToText = undefined;
    ticks = 0;
  });

  it('transcribes what someone said, reporting that they are talking and what they have said so far', async () => {
    const audioMs: number[] = [];
    const partials: string[] = [];
    let secondsSent = 0;
    const utterance = await capture(opusPackets(50), stt('Nimbus, hello.', ['nimbus', 'nimbus hello']), {
      onAudio: (ms) => audioMs.push(ms),
      onPartial: (text) => partials.push(text),
      onAudioSent: (seconds) => (secondsSent = seconds),
    });

    expect(utterance).toMatchObject({ userId: 'u-alice', text: 'Nimbus, hello.' });
    // Started, last heard from, stopped listening, transcript ready: in that order.
    expect(utterance!.startedAt).toBeLessThan(utterance!.lastAudioAt);
    expect(utterance!.lastAudioAt).toBeLessThan(utterance!.inputEndedAt);
    expect(utterance!.inputEndedAt).toBeLessThan(utterance!.endedAt);
    expect(utterance!.soundMs).toBe(1_000);
    // A second of audio, reported as it arrived in 100 ms steps (48 kHz mono 16-bit to speech-to-text).
    expect(audioMs).toEqual([100, 200, 300, 400, 500, 600, 700, 800, 900, 1000]);
    expect(heardBySpeechToText).toEqual({ bytes: 96_000, format: { encoding: 'pcm_s16le', sampleRate: 48_000, channels: 1 } });
    expect(secondsSent).toBe(1);
    expect(partials).toEqual(['nimbus', 'nimbus hello']);
    // The stream ends after the configured silence.
    expect(subscriptions).toEqual([{ userId: 'u-alice', options: { end: { behavior: EndBehaviorType.AfterSilence, duration: 650 } } }]);
  });

  it('treats a sound shorter than the minimum as noise: nothing is sent to speech-to-text', async () => {
    const audioMs: number[] = [];
    let sent = false;
    const utterance = await capture(opusPackets(15), stt('should not be asked'), {
      onAudio: (ms) => audioMs.push(ms),
      onAudioSent: () => (sent = true),
    });
    expect(utterance).toBeNull();
    expect(heardBySpeechToText).toBeUndefined();
    expect(sent).toBe(false);
    // It was still heard as a sound, which is what lets a short one be ignored by whoever is listening.
    expect(audioMs).toEqual([100, 200, 300]);
  });

  it('times its start from when they started talking, when that was before listening began', async () => {
    expect(await capture(opusPackets(50), stt('hi'), { startedAt: -40 })).toMatchObject({ startedAt: -40 });
    // Otherwise from when it began listening: the first reading of the clock.
    const before = ticks;
    expect(await capture(opusPackets(50), stt('hi'))).toMatchObject({ startedAt: before + 1 });
  });

  it('resolves to nothing when nothing intelligible was said, or when listening is cancelled', async () => {
    expect(await capture(opusPackets(50), stt(''))).toBeNull();
    const cancelled = new AbortController();
    cancelled.abort();
    expect(await capture(opusPackets(50), stt('too late'), { signal: cancelled.signal })).toBeNull();
    expect(subscriptions).toHaveLength(1); // the cancelled one never started listening
  });

  describe('as Discord sends it', () => {
    /** Discord's Opus frame for "no sound": clients send a few after someone stops talking. */
    const SILENCE_FRAME = Buffer.from([0xf8, 0xff, 0xfe]);

    /**
     * A real receive stream that ends `silenceMs` after the last sound, fed `tone` packets of sound
     * and then the silence frames a client sends after them, one every 20 ms. Resolves when the last
     * sound was sent.
     */
    const fed = (tone: number, silenceMs: number) => {
      const stream = new AudioReceiveStream({ end: { behavior: EndBehaviorType.AfterSilence, duration: silenceMs } });
      const packets = [...opusPackets(tone), ...Array.from({ length: 5 }, () => SILENCE_FRAME)];
      let lastSound = 0;
      let index = 0;
      const timer = setInterval(() => {
        if (index >= packets.length || stream.destroyed || stream.readableEnded) return clearInterval(timer);
        const packet = packets[index++]!;
        if (packet !== SILENCE_FRAME) lastSound = Date.now();
        stream.push(packet);
      }, 20);
      stream.once('close', () => clearInterval(timer));
      const receiver = { subscribe: () => stream } as unknown as VoiceReceiver;
      return { receiver, lastSound: () => lastSound };
    };

    it('times the end of their speech by their last sound, not by the silence frames after it', async () => {
      const { receiver, lastSound } = fed(40, 300);
      const audioMs: number[] = [];
      const utterance = await captureUtterance({
        receiver, userId: 'u-alice', stt: stt('Nimbus, hello.'), options: { ...DEFAULT_CAPTURE_OPTIONS, silenceMs: 300 },
        clock: Date.now, logger: silentLogger(), onAudio: (ms) => audioMs.push(ms),
      });
      expect(utterance).toMatchObject({ text: 'Nimbus, hello.', soundMs: 800 });
      // Within a timer tick of the last sound, though silence frames kept arriving for 100 ms more.
      expect(Math.abs(utterance!.lastAudioAt - lastSound())).toBeLessThan(15);
      // Listening stopped once the silence after the last sound had been waited out.
      expect(utterance!.inputEndedAt - utterance!.lastAudioAt).toBeGreaterThanOrEqual(290);
      expect(utterance!.inputEndedAt).toBeLessThanOrEqual(utterance!.endedAt);
      // Only their sound counts as talking: 800 ms of it, not 900 with the silence frames.
      expect(audioMs).toEqual([100, 200, 300, 400, 500, 600, 700, 800]);
    }, 10_000);

    it("doesn't count silence frames toward how long someone has been talking", async () => {
      // 400 ms of a "yeah", then the silence frames: it never reaches the 500 ms that would pause a reply.
      const { receiver } = fed(20, 300);
      const audioMs: number[] = [];
      await captureUtterance({
        receiver, userId: 'u-alice', stt: stt('yeah'), options: { ...DEFAULT_CAPTURE_OPTIONS, silenceMs: 300 },
        clock: Date.now, logger: silentLogger(), onAudio: (ms) => audioMs.push(ms),
      });
      expect(audioMs).toEqual([100, 200, 300, 400]);
    }, 10_000);

    it('treats a cough as noise even with the silence frames after it making it long enough', async () => {
      // 300 ms of sound and 100 ms of silence frames: 400 ms of audio, but short of 400 ms of sound.
      let sent = false;
      const cough = [...opusPackets(15), ...Array.from({ length: 5 }, () => SILENCE_FRAME)];
      const utterance = await capture(cough, stt('should not be asked'), {
        options: { ...DEFAULT_CAPTURE_OPTIONS, minSpeechMs: 400 },
        onAudioSent: () => (sent = true),
      });
      expect(utterance).toBeNull();
      expect(heardBySpeechToText).toBeUndefined();
      expect(sent).toBe(false);

      // With a little more sound it counts, and all of it (silence frames too) is transcribed.
      const word = [...opusPackets(20), ...Array.from({ length: 5 }, () => SILENCE_FRAME)];
      expect(await capture(word, stt('yeah'), { options: { ...DEFAULT_CAPTURE_OPTIONS, minSpeechMs: 400 } })).toMatchObject({ text: 'yeah', soundMs: 400 });
      expect(heardBySpeechToText?.bytes).toBe(48_000);
    });
  });

  describe('while someone is still talking', () => {
    /**
     * A receiver that hands over a packet every few milliseconds, as a person talking does (only
     * faster), and ends `quietMs` after the last one, as Discord's does once they have gone quiet.
     */
    const talking = (packets: Buffer[], everyMs = 5, quietMs = 0) =>
      ({
        subscribe: (userId: string, options: unknown) => {
          subscriptions.push({ userId, options });
          let index = 0;
          const stream = new Readable({ objectMode: true, read: () => undefined });
          const push = stream.push.bind(stream);
          const timer = setInterval(() => {
            if (index < packets.length) push(packets[index++]);
            else if (index++ >= packets.length + quietMs / everyMs) stream.push(null);
          }, everyMs);
          // Ended from outside (the capture stops listening) or by running out: either way, no more packets.
          stream.push = (chunk: unknown) => {
            if (chunk === null) clearInterval(timer);
            return push(chunk);
          };
          stream.once('close', () => clearInterval(timer));
          return stream;
        },
      }) as unknown as VoiceReceiver;
    /** Speech-to-text that counts what reaches it, and gives up when told to stop, as the real one does. */
    const counting = (text: string) => {
      const heard = { bytes: 0, stopped: false };
      const speechToText: SpeechToText = {
        transcribe: async (audio: AsyncIterable<Buffer>, _format: PcmFormat, signal?: AbortSignal) => {
          for await (const chunk of audio) heard.bytes += chunk.length;
          heard.stopped = signal?.aborted === true;
          if (signal?.aborted) throw new Error('The transcription was cancelled.');
          return text;
        },
      };
      return { heard, speechToText };
    };
    const listen = (packets: Buffer[], speechToText: SpeechToText, extra: Partial<CaptureContext> & { quietMs?: number }) =>
      captureUtterance({
        receiver: talking(packets, 5, extra.quietMs),
        userId: 'u-alice',
        stt: speechToText,
        options: DEFAULT_CAPTURE_OPTIONS,
        clock: Date.now,
        logger: silentLogger(),
        ...extra,
      });
    const EIGHT_SECONDS = opusPackets(400);
    const ALL_OF_IT = 8 * 48_000 * 2;

    it('stops sending their audio mid-sentence once they may no longer be listened to', async () => {
      const { heard, speechToText } = counting('never finished');
      let asked = 0;
      let secondsSent = 0;
      const started = Date.now();
      const utterance = await listen(EIGHT_SECONDS, speechToText, {
        // Fine for the first few asks; then they opt out (in another process, say).
        stillAllowed: async () => ++asked <= 6,
        recheckMs: 30,
        onAudioSent: (seconds) => (secondsSent = seconds),
      });

      expect(utterance).toBeNull();
      expect(asked).toBe(7);
      // Some of it had gone to speech-to-text; the rest never did, and the transcription was cancelled.
      expect(heard.bytes).toBeGreaterThan(0);
      expect(heard.bytes).toBeLessThan(ALL_OF_IT / 2);
      expect(heard.stopped).toBe(true);
      expect(secondsSent).toBeCloseTo(heard.bytes / (48_000 * 2), 5);
      // It did not wait for them to finish (which would have taken two seconds here).
      expect(Date.now() - started).toBeLessThan(1_500);
    }, 10_000);

    it('sends nothing at all if that happens before the first of it has gone', async () => {
      const { heard, speechToText } = counting('never started');
      const utterance = await listen(EIGHT_SECONDS, speechToText, { stillAllowed: () => false, recheckMs: 10 });
      expect(utterance).toBeNull();
      expect(heard.bytes).toBe(0);
    }, 10_000);

    it('times the end of their speech by when their last audio arrived, not by when the silence had been waited out', async () => {
      // 1.26 seconds of audio: the last 60 ms are only passed on once the stream has ended.
      const { speechToText } = counting('Nimbus, hello.');
      const utterance = await listen(opusPackets(63), speechToText, { quietMs: 300 });
      expect(utterance).toMatchObject({ text: 'Nimbus, hello.' });
      const quiet = utterance!.endedAt - utterance!.lastAudioAt;
      expect(quiet).toBeGreaterThanOrEqual(250);
      expect(quiet).toBeLessThan(1_000);
    }, 10_000);

    it('keeps listening while the answer is yes, and when it cannot ask', async () => {
      const { heard, speechToText } = counting('Nimbus, hello.');
      let asked = 0;
      const utterance = await listen(opusPackets(60), speechToText, {
        stillAllowed: async () => {
          if (++asked % 2 === 0) throw new Error('the database did not answer');
          return true;
        },
        recheckMs: 20,
      });
      expect(utterance).toMatchObject({ text: 'Nimbus, hello.' });
      expect(asked).toBeGreaterThan(3);
      expect(heard.bytes).toBe(60 * 0.02 * 48_000 * 2);
    }, 10_000);
  });
});
