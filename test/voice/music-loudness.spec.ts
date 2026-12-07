import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { StreamType } from '@discordjs/voice';
import { levelMusic } from '../../src/voice/musicLoudness.js';

/**
 * Real ffmpeg, real audio: a song-like sound is made much louder or quieter than the voice, played
 * through levelMusic, and what comes out is measured the way people's ears would judge it (EBU R128
 * integrated loudness, ffmpeg's ebur128 filter). Skipped where there is no ffmpeg.
 */
const ffmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const PATIENCE_MS = 30_000;

/** Twenty seconds of pink noise under a chord (something with a song's spread of frequencies), as WebM/Opus like YouTube's. */
function song(amplitude: number): Buffer {
  const made = spawnSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', `anoisesrc=color=pink:amplitude=${amplitude}:duration=20:seed=7`,
    '-f', 'lavfi', '-i', 'sine=frequency=220:duration=20',
    '-f', 'lavfi', '-i', 'sine=frequency=277:duration=20',
    '-filter_complex', `[1][2]amix=inputs=2,volume=${amplitude * 2}[chord];[0][chord]amix=inputs=2:normalize=0,aformat=channel_layouts=stereo`,
    '-c:a', 'libopus', '-b:a', '128k', '-f', 'webm', '-',
  ], { maxBuffer: 64 * 1024 * 1024 });
  if (made.status !== 0) throw new Error(made.stderr.toString());
  return made.stdout;
}

/** Integrated loudness in LUFS of audio in a file, read as `format` (ffmpeg's guess when omitted). */
function loudnessOf(file: string, format: string[] = []): number {
  const measured = spawnSync('ffmpeg', ['-hide_banner', '-nostats', ...format, '-i', file, '-af', 'ebur128', '-f', 'null', '-']);
  const match = /I:\s+(-?[\d.]+) LUFS\s*\n\s*Threshold/.exec(measured.stderr.toString());
  if (!match) throw new Error(`No loudness measured:\n${measured.stderr.toString().slice(-500)}`);
  return Number(match[1]);
}

const collect = async (stream: Readable) => {
  const parts: Buffer[] = [];
  for await (const part of stream) parts.push(part as Buffer);
  return Buffer.concat(parts);
};

(ffmpeg ? describe : describe.skip)('levelMusic', () => {
  let work: string;
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'nimbus-loudness-test-'));
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  const measure = (bytes: Buffer, name: string, format: string[] = []) => {
    const file = join(work, name);
    writeFileSync(file, bytes);
    return loudnessOf(file, format);
  };

  it('brings a loud song down, and a quiet one up, to the loudness asked for', async () => {
    const loud = song(0.9);
    const quiet = song(0.03);
    // Like a loud pop master and something much quieter than the voice.
    expect(measure(loud, 'loud.webm')).toBeGreaterThan(-16);
    expect(measure(quiet, 'quiet.webm')).toBeLessThan(-30);

    for (const [name, input] of [['loud', loud], ['quiet', quiet]] as const) {
      const levelled = levelMusic(Readable.from([input]), -22, true);
      expect(levelled.type).toBe(StreamType.OggOpus);
      const lufs = measure(await collect(levelled.stream), `${name}-levelled.opus`);
      expect(Math.abs(lufs - -22)).toBeLessThan(1.5);
    }
  }, PATIENCE_MS);

  it('hands over raw audio for @discordjs/voice to encode when ffmpeg has no Opus encoder', async () => {
    const levelled = levelMusic(Readable.from([song(0.9)]), -18, false);
    expect(levelled.type).toBe(StreamType.Raw);
    const lufs = measure(await collect(levelled.stream), 'levelled.raw', ['-f', 's16le', '-ar', '48000', '-ac', '2']);
    expect(Math.abs(lufs - -18)).toBeLessThan(1.5);
  }, PATIENCE_MS);

  it('lets go of the song when playing stops (a skip), and stops when the song fails part-way', async () => {
    // A song still arriving, as from a music helper.
    const arriving = new PassThrough();
    arriving.write(song(0.9).subarray(0, 64 * 1024));
    const skipped = levelMusic(arriving, -22, true);
    skipped.stream.resume();
    skipped.stream.destroy();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(arriving.destroyed).toBe(true);

    const failing = new PassThrough();
    failing.write(song(0.9).subarray(0, 64 * 1024));
    const levelled = levelMusic(failing, -22, true);
    levelled.stream.resume();
    const ended = new Promise<string>((resolve) => {
      levelled.stream.once('error', (error: Error) => resolve(error.message));
      levelled.stream.once('close', () => resolve('closed'));
    });
    failing.destroy(new Error('the music helper stopped sending the song'));
    expect(await ended).toMatch(/the music helper stopped sending the song|closed/);
  }, PATIENCE_MS);
});
