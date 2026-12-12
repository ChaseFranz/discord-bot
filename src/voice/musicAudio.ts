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
  /** Whether ffmpeg holds itself to a steady pace (see MUSIC_PACE), which it can with its arealtime filter; found out when omitted. */
  paced?: boolean;
}

/**
 * How many times faster than it plays ffmpeg works through a song.
 *
 * Left to itself, ffmpeg works as fast as it can whenever there is room for more of the song
 * between it and the player, and that takes a whole CPU core: for several seconds when a song
 * starts (until over half a minute of it is waiting to be played), and then again for a moment
 * every time the player has used up a piece of what was waiting (a piece is 64 KB, some eight
 * seconds of a song at 64 kbps), for as long as the song plays. Where the bot is allowed less than
 * a core for everything it does (the voice task on AWS gets half of one), all of it was held back
 * for most of every tenth of a second while ffmpeg did that, and what it was sending went out late
 * and in bursts. People heard Nimbus's voice break up as a song started, and the sound speed up
 * and slow down every few seconds after that.
 *
 * So ffmpeg is made to pace itself (its arealtime filter): it lets a frame of the song through,
 * sleeps, and lets the next one through, at a steady one and a half times playing speed. That
 * costs one and a half times what playing the song does, spread evenly, and leaves room for
 * everything else; and being faster than playing, there is soon plenty of the song waiting,
 * whatever holds it up later.
 */
export const MUSIC_PACE = 1.5;

/**
 * How many times faster than it plays ffmpeg takes in the start of a song that is being levelled.
 * Levelling looks 3 seconds ahead (see musicResource), so nothing is heard of a song until that
 * much of it has gone in: at MUSIC_PACE that would be two seconds, at this pace it is one. Taking
 * it in is cheaper than the whole job (nothing comes out yet to be encoded), so for that second it
 * costs about half as much again as MUSIC_PACE does afterwards.
 */
const LEAD_IN_PACE = 3;

/**
 * How far behind its pace ffmpeg may fall, in seconds of the song, and still make up for it.
 * Further behind than this (it was kept waiting: the player had enough for now, or the song was
 * slow to arrive), it carries on at its pace from where it is. That is what keeps it to small
 * steps for the whole song: making up for the wait is the burst described above. (ffmpeg's own
 * `-readrate`, used here before, holds it to a pace only until the first wait: it steadied the
 * start of a song and nothing after it.)
 *
 * It has to stay longer than one frame of the song as ffmpeg decodes it, or every frame would
 * count as a wait and nothing would be paced: Opus and AAC frames, which is what songs come as,
 * are under a twentieth of a second.
 */
const PACE_SLACK_SECONDS = 0.2;

const pacedAt = (pace: number) => `arealtime=speed=${pace}:limit=${PACE_SLACK_SECONDS}`;

/**
 * How much audio ffmpeg gathers before passing it on, in microseconds (an Ogg page). Its own
 * choice is a whole second, which nothing here needs and which kept the start of every song back
 * by that much of the song: two thirds of a second at MUSIC_PACE, a full second for a live stream.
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
 * percent of one CPU core, and ffmpeg is held to a steady pace all the way through (MUSIC_PACE), so
 * preparing a song never takes the CPU the voice needs. The price is at the start: the first of a
 * song is heard a little over a second after ffmpeg starts on it (see LEAD_IN_PACE), where flat
 * out it came sooner the more CPU there was to take.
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
  // What a pace lets through is all the work there is for everything else. A song being levelled
  // is paced on its way into the levelling (the lead-in, which is all that holds it back until the
  // first of the song comes out) and again on its way out, which is slower and so sets the pace
  // from then on. The last 3 seconds, which the levelling lets go of all at once, are paced there too.
  const levelling = options.loudness === undefined ? [] : [`loudnorm=I=${options.loudness}:LRA=15:TP=-2`];
  const filters = !paced ? levelling : levelling.length === 0 ? [pacedAt(MUSIC_PACE)] : [pacedAt(LEAD_IN_PACE), ...levelling, pacedAt(MUSIC_PACE)];
  const ffmpeg = spawn(
    ffmpegCommand(),
    [
      '-analyzeduration', '0',
      '-loglevel', '0',
      '-i', 'pipe:0',
      ...(filters.length > 0 ? ['-af', filters.join(',')] : []),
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

/**
 * Whether that ffmpeg can hold itself to a pace: it has the arealtime filter, with the `speed` and
 * `limit` settings used here (versions 4.4 to 7.1 do, unless one was built without the filter).
 */
function ffmpegPacesItself(): boolean {
  if (paces === undefined) {
    const help = spawnSync(ffmpegCommand(), ['-hide_banner', '-h', 'filter=arealtime'], { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
    const text = `${help.stdout}${help.stderr}`;
    paces = !help.error && /^\s*speed\s+</m.test(text) && /^\s*limit\s+</m.test(text);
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
