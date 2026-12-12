import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import type { AudioResource } from '@discordjs/voice';
import prism from 'prism-media';
import { MUSIC_PACE, musicAudioSupport, musicResource, type MusicAudioOptions } from '../../src/voice/musicAudio.js';

/**
 * Real ffmpeg, real audio: a song-like sound, much louder or quieter than the voice, is made into
 * the resource a call plays, and the Opus packets Discord would be sent are measured: how loud they
 * are (EBU R128 integrated loudness, ffmpeg's ebur128 filter, as ears would judge it) and their
 * bitrate. Skipped where there is no ffmpeg.
 */
const ffmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const PATIENCE_MS = 30_000;
/** A song is twenty seconds long (see song). */
const SONG_SECONDS = 20;
/** Worked through as fast as ffmpeg can, for the tests that are about what comes out and not how fast. */
const flatOut = (options: MusicAudioOptions): MusicAudioOptions => ({ ...options, paced: false });

/** Twenty seconds (or `seconds`) of pink noise under a chord (something with a song's spread of frequencies), as WebM/Opus like YouTube's. */
function song(amplitude: number, seconds = SONG_SECONDS): Buffer {
  const made = spawnSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', `anoisesrc=color=pink:amplitude=${amplitude}:duration=${seconds}:seed=7`,
    '-f', 'lavfi', '-i', `sine=frequency=220:duration=${seconds}`,
    '-f', 'lavfi', '-i', `sine=frequency=277:duration=${seconds}`,
    '-filter_complex', `[1][2]amix=inputs=2,volume=${amplitude * 2}[chord];[0][chord]amix=inputs=2:normalize=0,aformat=channel_layouts=stereo`,
    '-c:a', 'libopus', '-b:a', '160k', '-f', 'webm', '-',
  ], { maxBuffer: 64 * 1024 * 1024 });
  if (made.status !== 0) throw new Error(made.stderr.toString());
  return made.stdout;
}

/** Integrated loudness in LUFS of 48 kHz stereo raw audio in a file. */
function loudnessOf(file: string): number {
  const measured = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-f', 's16le', '-ar', '48000', '-ac', '2', '-i', file, '-af', 'ebur128', '-f', 'null', '-']);
  const match = /I:\s+(-?[\d.]+) LUFS\s*\n\s*Threshold/.exec(measured.stderr.toString());
  if (!match) throw new Error(`No loudness measured:\n${measured.stderr.toString().slice(-500)}`);
  return Number(match[1]);
}

/** Plays the resource through: its Opus packets' bitrate (each is 20 ms), and the audio they decode to. */
async function sent(resource: AudioResource): Promise<{ kbps: number; pcm: Buffer }> {
  const decoder = new prism.opus.Decoder({ rate: 48_000, channels: 2, frameSize: 960 });
  const pcm: Buffer[] = [];
  decoder.on('data', (chunk: Buffer) => pcm.push(chunk));
  let packets = 0;
  let bytes = 0;
  for await (const packet of resource.playStream) {
    packets++;
    bytes += (packet as Buffer).length;
    decoder.write(packet);
  }
  decoder.end();
  await new Promise((resolve) => decoder.once('end', resolve));
  return { kbps: (bytes / packets) * 50 * 8 / 1000, pcm: Buffer.concat(pcm) };
}

(ffmpeg ? describe : describe.skip)('musicResource', () => {
  let work: string;
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'nimbus-music-audio-test-'));
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  const loudness = (pcm: Buffer, name: string) => {
    const file = join(work, name);
    writeFileSync(file, pcm);
    return loudnessOf(file);
  };

  it('brings a loud song down, and a quiet one up, to the loudness asked for', async () => {
    for (const [name, amplitude] of [['loud', 0.9], ['quiet', 0.03]] as const) {
      const before = loudness((await sent(musicResource(Readable.from([song(amplitude)]), flatOut({ bitrate: 128_000 })))).pcm, `${name}.raw`);
      // Like a loud pop master, and something much quieter than the voice.
      if (name === 'loud') expect(before).toBeGreaterThan(-16);
      else expect(before).toBeLessThan(-30);
      const after = loudness((await sent(musicResource(Readable.from([song(amplitude)]), flatOut({ loudness: -22, bitrate: 128_000 })))).pcm, `${name}-levelled.raw`);
      expect(Math.abs(after - -22)).toBeLessThan(1.5);
    }
  }, PATIENCE_MS);

  it("sends a song at the channel's bitrate, whoever encodes it", async () => {
    // ffmpeg encodes when it has libopus; otherwise @discordjs/voice does, at most at 128 kbps.
    for (const opus of [true, false]) {
      const low = await sent(musicResource(Readable.from([song(0.9)]), flatOut({ loudness: -22, bitrate: 64_000, opus })));
      const high = await sent(musicResource(Readable.from([song(0.9)]), flatOut({ loudness: -22, bitrate: 128_000, opus })));
      // Opus varies its bitrate with the sound around the one asked for (on this test sound, about
      // 30% under it; on real songs, close to it): twice the channel's bitrate, about twice the bits.
      expect(high.kbps / low.kbps).toBeGreaterThan(1.6);
      expect(high.kbps / low.kbps).toBeLessThan(2.4);
      expect(low.kbps).toBeGreaterThan(64 * 0.6);
      expect(low.kbps).toBeLessThan(64 * 1.25);
      // Still levelled at either.
      expect(Math.abs(loudness(low.pcm, `low-${opus}.raw`) - -22)).toBeLessThan(1.5);
    }
  }, PATIENCE_MS);

  it('finds out whether this ffmpeg can pace itself', () => {
    // Asked another way: whether the filter that does it is in the list of all its filters.
    const listed = /\sarealtime\s/.test(spawnSync('ffmpeg', ['-hide_banner', '-filters']).stdout.toString());
    expect(musicAudioSupport().paced).toBe(listed);
  });

  // Pacing needs ffmpeg's arealtime filter.
  const whenPaced = ffmpeg && musicAudioSupport().paced ? it : it.skip;

  whenPaced(
    'works through a song at a steady pace rather than as fast as it can, and still levels all of it',
    async () => {
      // The whole song is there to be read at once, as from a file.
      const flat = Date.now();
      await sent(musicResource(Readable.from([song(0.9)]), flatOut({ loudness: -22, bitrate: 64_000 })));
      const flatMs = Date.now() - flat;

      const started = Date.now();
      const paced = await sent(musicResource(Readable.from([song(0.9)]), { loudness: -22, bitrate: 64_000 }));
      const pacedMs = Date.now() - started;

      // It can't have finished before its pace brought it to the end of the song; flat out, it had
      // long finished by then (which is the CPU it took from everything else).
      const allowedMs = (SONG_SECONDS / MUSIC_PACE) * 1000;
      expect(pacedMs).toBeGreaterThan(allowedMs * 0.9);
      expect(flatMs).toBeLessThan(allowedMs * 0.5);
      // Still ahead of playing it, and nothing of the song is lost or changed by the pace.
      expect(pacedMs).toBeLessThan(SONG_SECONDS * 1000 * 0.9);
      expect(paced.pcm.length / (48_000 * 2 * 2)).toBeGreaterThan(SONG_SECONDS - 0.5);
      expect(Math.abs(loudness(paced.pcm, 'paced.raw') - -22)).toBeLessThan(1.5);
    },
    PATIENCE_MS * 2,
  );

  whenPaced(
    'takes in what levelling wants before the first of a song comes out faster than the rest, though not all at once',
    async () => {
      const resource = musicResource(Readable.from([song(0.9)]), { loudness: -22, bitrate: 64_000 });
      const started = Date.now();
      const firstMs = await new Promise<number>((resolve) => resource.playStream.once('data', () => resolve(Date.now() - started)));
      resource.playStream.destroy();
      // Levelling lets nothing out until 3 seconds of the song have gone in. At the lead-in pace
      // (three times playing speed) that is a second; at the song's own pace it would be two, and
      // all at once (the burst of work this is there to prevent) a small part of one.
      expect(firstMs).toBeGreaterThan(800);
      expect(firstMs).toBeLessThan(1_800);
    },
    PATIENCE_MS,
  );

  whenPaced(
    'carries on at its pace after it was kept waiting, rather than making up for the wait at once',
    async () => {
      // A ten-second song that stops arriving for a while. (The player having enough for now keeps
      // ffmpeg waiting the same way, every few seconds of every song.) Unlevelled, so that what
      // comes out follows closely on what goes in.
      const seconds = 10;
      const whole = song(0.9, seconds);
      const arriving = new PassThrough();
      const resource = musicResource(arriving, { bitrate: 64_000 });
      const heardAt: number[] = [];
      resource.playStream.on('data', () => heardAt.push(Date.now()));
      const ended = new Promise((resolve) => resource.playStream.once('end', resolve));
      // The first 3 seconds of the song, which take it 2 seconds, then nothing until 4 seconds have
      // passed: by then it is 3 seconds of the song behind its pace.
      const first = Math.floor((whole.length * 3) / seconds);
      arriving.write(whole.subarray(0, first));
      await new Promise((resolve) => setTimeout(resolve, 4_000));
      const resumed = Date.now();
      arriving.end(whole.subarray(first));
      await ended;

      // In the second after the rest arrived, a second's worth at its pace came through (1.5
      // seconds of the song, 75 packets), and not the 3 seconds it was behind on top of that (225).
      const inTheNextSecond = heardAt.filter((at) => at >= resumed && at < resumed + 1_000).length;
      expect(inTheNextSecond).toBeGreaterThan(25);
      expect(inTheNextSecond).toBeLessThan(150);
      // Nothing of the song was lost to the wait.
      expect(heardAt.length).toBeGreaterThan((seconds - 0.5) * 50);
    },
    PATIENCE_MS,
  );

  it('passes the start of a song on without waiting for a whole second of it', async () => {
    // A song arriving as it plays (a live stream): what has been heard of it after a given time
    // shows how much ffmpeg held back. Unlevelled, so nothing but ffmpeg's own gathering delays it.
    const whole = song(0.9);
    const arriving = new PassThrough();
    const resource = musicResource(arriving, flatOut({ bitrate: 64_000 }));
    let heard = 0;
    resource.playStream.on('data', () => heard++);
    // 1.5 seconds of the song, then nothing more yet.
    arriving.write(whole.subarray(0, Math.floor((whole.length * 1.5) / SONG_SECONDS)));
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    resource.playStream.destroy();
    // With a second gathered at a time, at most the first second (50 packets) would be through.
    expect(heard).toBeGreaterThan(55);
  }, PATIENCE_MS);

  it('lets go of the song when playing stops (a skip), and stops when the song fails part-way', async () => {
    // A song still arriving, as from a music helper.
    const arriving = new PassThrough();
    arriving.write(song(0.9).subarray(0, 64 * 1024));
    const skipped = musicResource(arriving, { loudness: -22, bitrate: 96_000 });
    skipped.playStream.resume();
    await new Promise((resolve) => setTimeout(resolve, 100));
    skipped.playStream.destroy();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(arriving.destroyed).toBe(true);

    const failing = new PassThrough();
    failing.write(song(0.9).subarray(0, 64 * 1024));
    const playing = musicResource(failing, { loudness: -22, bitrate: 96_000 });
    playing.playStream.resume();
    const ended = new Promise<string>((resolve) => {
      playing.playStream.once('error', (error: Error) => resolve(error.message));
      playing.playStream.once('close', () => resolve('closed'));
    });
    failing.destroy(new Error('the music helper stopped sending the song'));
    expect(await ended).toMatch(/the music helper stopped sending the song|closed/);
  }, PATIENCE_MS);
});
