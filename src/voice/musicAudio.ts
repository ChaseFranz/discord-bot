import { spawn } from 'node:child_process';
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
}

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
 * percent of one CPU core.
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
  const bitrate = Math.round(Math.min(MAX_BITRATE, Math.max(MIN_BITRATE, options.bitrate)));
  const ffmpeg = spawn(
    ffmpegCommand(),
    [
      '-analyzeduration', '0',
      '-loglevel', '0',
      '-i', 'pipe:0',
      ...(options.loudness === undefined ? [] : ['-af', `loudnorm=I=${options.loudness}:LRA=15:TP=-2`]),
      ...(opus ? ['-acodec', 'libopus', '-b:a', String(bitrate), '-f', 'opus'] : ['-f', 's16le']),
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
