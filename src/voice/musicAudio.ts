import { spawn, spawnSync } from 'node:child_process';
import { pipeline, type Readable } from 'node:stream';
import { createAudioResource, StreamType, type AudioResource } from '@discordjs/voice';
import prism from 'prism-media';

export interface MusicAudioOptions {
  /** How loud to make the song, in LUFS (DEFAULT_MUSIC_LOUDNESS in config.ts says why -22); undefined leaves it as it is. */
  loudness?: number;
  /**
   * The bitrate to send it at, in bits per second: the voice channel's own (its "bitrate" setting,
   * 64 kbps unless the server has changed it, up to 384 kbps on boosted servers), so a song is
   * sent at the quality the channel was set up for, and no higher.
   */
  bitrate: number;
  /** Whether ffmpeg can encode Opus itself (it can when built with libopus); found out when omitted. */
  opus?: boolean;
  /** Whether ffmpeg reads the song at a steady pace (see MUSIC_READ_RATE), which it can from version 5; found out when omitted. */
  paced?: boolean;
}

/**
 * How many times faster than it plays ffmpeg reads a song.
 *
 * Left to itself, ffmpeg works through a song as fast as it can until everything between it and
 * the player is full, which is over half a minute of music: a whole CPU core, flat out, for as long
 * as that takes. Where the bot is allowed less than that for everything it does (the voice task on
 * AWS gets half a core), it was held back for most of every tenth of a second while a song
 * started, and what it was sending (Nimbus's voice, if it was talking, and the song) went out in
 * bursts with gaps of up to a tenth of a second between them, for several seconds.
 *
 * At a steady three times playing speed, a song costs about three times what it does once it is
 * playing, which leaves room for everything else. The price is at the start: levelling looks 3
 * seconds ahead (see musicResource), so the first of a song is heard about a second after ffmpeg
 * starts on it, where flat out it came sooner the more CPU there was to take. (Measured with the
 * CPU held to what half an AWS core comes to: flat out, a song starting while Nimbus talked made
 * over a hundred packets late across nine seconds; at this pace, none. At four times it was heard
 * a fifth of a second sooner, with packets late again.)
 */
export const MUSIC_READ_RATE = 3;

/**
 * How much audio ffmpeg gathers before passing it on, in microseconds (an Ogg page). Its own
 * choice is a whole second, which nothing here needs and which kept the start of every song back
 * by that much of the song: a third of a second at MUSIC_READ_RATE, a full second for a live stream.
 */
const PAGE_MICROSECONDS = 100_000;

/** The bitrates libopus accepts for stereo, in bits per second. */
const MIN_BITRATE = 6_000;
const MAX_BITRATE = 510_000;

/**
 * A song ready to play in a call: decoded by ffmpeg, made as loud as `loudness` asks, and encoded
 * to Opus at `bitrate`.
 *
 * Loudness is EBU R128 normalisation (ffmpeg's loudnorm, single pass), which works on audio still
 * arriving and keeps peaks under -2 dBTP. A song's own rise and fall is kept (up to a loudness range
 * of 15 LU), so a quiet passage stays quiet; it is the song as a whole that is made as loud as the
 * voice. It looks 3 seconds ahead, which costs nothing for an ordinary song (its audio arrives
 * faster than it plays) and delays the start of a live stream by about that much. It uses a few
 * percent of one CPU core once the song is playing, and ffmpeg is held to a steady pace before
 * that (MUSIC_READ_RATE), so starting a song never takes the CPU the voice needs.
 *
 * ffmpeg encodes the Opus itself when it can (as @discordjs/voice does with its own ffmpeg);
 * otherwise it hands over raw audio and @discordjs/voice's encoder is set to `bitrate` (which it
 * caps at 128 kbps). Either way the song is encoded here rather than by @discordjs/voice's own
 * ffmpeg, whose bitrate can't be chosen (ffmpeg's default, 96 kbps).
 *
 * Stopping playback (a skip) stops ffmpeg and closes `source` too. ffmpeg is run directly rather
 * than through prism-media's wrapper, which never says it has closed, so a song's end couldn't be
 * told apart from a stop.
 */
export function musicResource(source: Readable, options: MusicAudioOptions): AudioResource {
  const opus = options.opus ?? ffmpegEncodesOpus();
  const paced = options.paced ?? ffmpegPacesItself();
  const bitrate = Math.round(Math.min(MAX_BITRATE, Math.max(MIN_BITRATE, options.bitrate)));
  const ffmpeg = spawn(
    ffmpegCommand(),
    [
      '-analyzeduration', '0',
      '-loglevel', '0',
      ...(paced ? ['-readrate', String(MUSIC_READ_RATE)] : []),
      '-i', 'pipe:0',
      ...(options.loudness === undefined ? [] : ['-af', `loudnorm=I=${options.loudness}:LRA=15:TP=-2`]),
      ...(opus ? ['-acodec', 'libopus', '-b:a', String(bitrate), '-page_duration', String(PAGE_MICROSECONDS), '-f', 'opus'] : ['-f', 's16le']),
      '-ar', '48000',
      '-ac', '2',
      'pipe:1',
    ],
    { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true },
  );
  const output = ffmpeg.stdout;
  pipeline(source, ffmpeg.stdin, (error) => {
    // The song failed part-way (its helper stopped, say): so does what is playing. Writes that fail
    // because ffmpeg has already gone are nothing new.
    if (error && !output.destroyed && !output.readableEnded && !source.readableEnded) output.destroy(error);
  });
  ffmpeg.once('error', (error) => output.destroy(error));
  // Done with, whether played to the end or stopped part-way (a skip): ffmpeg and the song go too.
  output.once('close', () => {
    ffmpeg.kill('SIGKILL');
    source.destroy();
  });
  const resource = createAudioResource(output, { inputType: opus ? StreamType.OggOpus : StreamType.Raw });
  resource.encoder?.setBitrate(bitrate);
  return resource;
}

let info: { command: string; output: string } | undefined;

/** The ffmpeg @discordjs/voice uses (found by prism-media: ffmpeg on PATH, or ffmpeg-static). */
function ffmpegInfo(): { command: string; output: string } {
  if (!info) {
    try {
      info = prism.FFmpeg.getInfo();
    } catch {
      info = { command: 'ffmpeg', output: '' };
    }
  }
  return info;
}

const ffmpegCommand = () => ffmpegInfo().command;

/** Whether that ffmpeg was built with libopus (the same test @discordjs/voice makes). */
const ffmpegEncodesOpus = () => ffmpegInfo().output.includes('--enable-libopus');

let paces: boolean | undefined;

/** Whether that ffmpeg can read its input at a steady pace: its fuller help lists `-readrate` when it can (version 5 on). */
function ffmpegPacesItself(): boolean {
  if (paces === undefined) {
    const help = spawnSync(ffmpegCommand(), ['-hide_banner', '-h', 'long'], { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
    paces = !help.error && `${help.stdout}${help.stderr}`.includes('-readrate ');
  }
  return paces;
}

/**
 * What this machine's ffmpeg can do for songs. Finding out runs ffmpeg and waits for it, so this is
 * asked once when the bot starts rather than as the first song does.
 */
export function musicAudioSupport(): { opus: boolean; paced: boolean } {
  return { opus: ffmpegEncodesOpus(), paced: ffmpegPacesItself() };
}
