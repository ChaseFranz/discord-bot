import { spawn } from 'node:child_process';
import { pipeline, type Readable } from 'node:stream';
import { StreamType } from '@discordjs/voice';
import prism from 'prism-media';

/** Music ready for an AudioResource: the stream, and what @discordjs/voice should take it as. */
export interface LevelledMusic {
  stream: Readable;
  type: StreamType;
}

/**
 * Decodes a track with ffmpeg, evening out its loudness to `lufs` as it plays (DEFAULT_MUSIC_LOUDNESS
 * in config.ts says why -22): EBU R128 loudness normalisation (ffmpeg's loudnorm, single pass),
 * which works on audio still arriving and keeps peaks under -2 dBTP. A song's own rise and fall is
 * kept (up to a loudness range of 15 LU), so a quiet passage stays quiet; it is the song as a whole
 * that is made as loud as the voice.
 *
 * It looks 3 seconds ahead, which costs nothing for an ordinary song (its audio arrives faster than
 * it plays) and delays the start of a live stream by about that much. It uses a few percent of one
 * CPU core.
 *
 * Encoded to Opus by ffmpeg when it can (as @discordjs/voice does with its own ffmpeg), else
 * handed over as raw audio for @discordjs/voice to encode. Closing the returned stream (the track
 * is skipped, say) stops ffmpeg and closes `source` too. ffmpeg is run directly rather than through
 * prism-media's wrapper, which never says it has closed, so its end couldn't be told apart from a stop.
 */
export function levelMusic(source: Readable, lufs: number, opus: boolean = ffmpegEncodesOpus()): LevelledMusic {
  const ffmpeg = spawn(
    ffmpegCommand(),
    [
      '-analyzeduration', '0',
      '-loglevel', '0',
      '-i', 'pipe:0',
      '-af', `loudnorm=I=${lufs}:LRA=15:TP=-2`,
      ...(opus ? ['-acodec', 'libopus', '-f', 'opus'] : ['-f', 's16le']),
      '-ar', '48000',
      '-ac', '2',
      'pipe:1',
    ],
    { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true },
  );
  const output = ffmpeg.stdout;
  pipeline(source, ffmpeg.stdin, (error) => {
    // The song failed part-way (its helper stopped, say): so does what is playing, as it would
    // without levelling. Writes that fail because ffmpeg has already gone are nothing new.
    if (error && !output.destroyed && !output.readableEnded && !source.readableEnded) output.destroy(error);
  });
  ffmpeg.once('error', (error) => output.destroy(error));
  // Done with, whether played to the end or stopped part-way (a skip): ffmpeg and the song go too.
  output.once('close', () => {
    ffmpeg.kill('SIGKILL');
    source.destroy();
  });
  return { stream: output, type: opus ? StreamType.OggOpus : StreamType.Raw };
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
