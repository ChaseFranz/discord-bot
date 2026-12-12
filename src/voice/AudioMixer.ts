import { createRequire } from 'node:module';
import type { AudioPlayer, PlayerSubscription } from '@discordjs/voice';

/**
 * What an AudioPlayer sends its audio to: the parts of a VoiceConnection it uses. Every 20 ms,
 * @discordjs/voice's AudioPlayer hands each subscribed connection one Opus packet
 * (prepareAudioPacket), has it sent on the next tick (dispatchAudio), and says when it has stopped
 * (setSpeaking(false)); it plays only while the connection's status is "ready". A VoiceConnection
 * is one, and so is each input of an AudioMixer.
 */
export interface AudioSink {
  readonly state: { readonly status: string };
  prepareAudioPacket(packet: Buffer): unknown;
  dispatchAudio(): unknown;
  setSpeaking(speaking: boolean): unknown;
}

/**
 * What a player can be fed into (see feedPlayer): an AudioSink that can also be told its player's
 * subscription has ended, which PlayerSubscription.unsubscribe does.
 */
export interface PlayerSink extends AudioSink {
  onSubscriptionRemoved(subscription: PlayerSubscription): void;
}

/** An Opus decoder and encoder for 48 kHz stereo (@discordjs/opus's OpusEncoder is both). */
export interface OpusCodec {
  decode(packet: Buffer): Buffer;
  encode(pcm: Buffer): Buffer;
  setBitrate(bitrate: number): void;
}

export interface AudioMixerOptions {
  /** How much quieter music gets while ducked, in dB. */
  duckDb: number;
  /** The bitrate to send mixed audio at (the channel's own), read each time mixing starts. */
  bitrate: () => number;
  /** Makes an Opus codec; @discordjs/opus's by default. */
  codec?: () => OpusCodec;
}

/** 20 ms of 48 kHz stereo, 16-bit. */
const SAMPLES = 960;
const FRAME_BYTES = SAMPLES * 2 * 2;
/** What a player sends while it has nothing to play (paused, or waiting on its stream). */
const SILENCE = Buffer.from([0xf8, 0xff, 0xfe]);
/** How far (of the way to fully ducked) music fades each 20 ms frame: down in 300 ms, back up in 800 ms. */
const DOWN_PER_FRAME = 1 / 15;
const UP_PER_FRAME = 1 / 40;
/** How fast a change of volume takes hold, in dB each 20 ms frame: 10 dB in about 130 ms, with no click. */
const VOLUME_DB_PER_FRAME = 1.5;
/** Music turned up is held under this peak (about 1 dB short of full scale) rather than clipped. */
const LIMIT_PEAK = 29_200;
/** How fast the limiter lets go once the loud part has passed, in dB each 20 ms frame. */
const LIMIT_RELEASE_DB_PER_FRAME = 0.3;
/** How many samples the limiter takes to clamp down on a peak (1 ms). */
const LIMIT_ATTACK_SAMPLES = 48;

/**
 * Plays music and the assistant's voice at once, the music turned down while it is ducked.
 *
 * Discord takes one stream of audio from the bot, and an AudioPlayer plays one thing at a time, so
 * the music player and the speech player each send their packets to an input of the mixer (they go
 * on playing as before, with their own pauses and events), and the mixer sends one stream on.
 * While only one of them has something to play, at the default volume, its packets go on unchanged:
 * no decoding, and nothing lost. While both do, or the music is turned down or up, both are decoded,
 * mixed and encoded again, at the channel's bitrate (well under a millisecond per 20 ms frame).
 *
 * Music fades down over 300 ms when ducked and back up over 800 ms. The decoders are kept in step
 * with their streams all along, so mixing can begin on any frame without a click.
 *
 * The music also has a volume, which people in the call can change (setMusicVolume). Turned up, its
 * peaks may no longer fit: a limiter turns it down for as long as they last, so it gets no louder
 * than fits instead of distorting. Ducked music is never louder than ducked music at the default
 * volume, so the voice can always be heard over it.
 */
export class AudioMixer {
  readonly music: PlayerSink;
  readonly speech: PlayerSink;
  private readonly musicInput: MixerInput;
  private readonly speechInput: MixerInput;
  private readonly makeCodec: () => OpusCodec;
  private encoder: OpusCodec | undefined;
  private ducked = false;
  /** How much the music is turned down right now, as a fraction of the way to fully ducked (0 to 1). */
  private depth = 0;
  private mixing = false;
  /** The music's volume in dB above the default: what was asked for, and where it has got to. */
  private volumeTarget = 0;
  private volume = 0;
  /** How far the limiter is holding the music down right now (1: not at all). */
  private limit = 1;

  constructor(
    private readonly output: AudioSink,
    private readonly options: AudioMixerOptions,
  ) {
    this.makeCodec = options.codec ?? opusCodec;
    this.musicInput = new MixerInput(this, output, this.makeCodec);
    this.speechInput = new MixerInput(this, output, this.makeCodec);
    this.music = this.musicInput;
    this.speech = this.speechInput;
  }

  /** Turns the music down (fading) while true, and back up (fading) once false again. */
  setDucked(ducked: boolean): void {
    this.ducked = ducked;
  }

  get isDucked(): boolean {
    return this.ducked;
  }

  /** Sets how loud the music is, in dB above (or below) the default. It takes hold over a few frames. */
  setMusicVolume(db: number): void {
    this.volumeTarget = db;
  }

  /** Sends on what the inputs were given last tick, mixed if need be. Called when a player sends its packet. */
  flush(): void {
    const music = this.musicInput.take();
    const speech = this.speechInput.take();
    if (!music && !speech) return;
    const musicPcm = music && !isSilence(music) ? this.musicInput.decode(music) : undefined;
    const speechPcm = speech && !isSilence(speech) ? this.speechInput.decode(speech) : undefined;

    const from = this.depth;
    const to = this.ducked ? Math.min(1, from + DOWN_PER_FRAME) : Math.max(0, from - UP_PER_FRAME);
    this.depth = to;
    const volumeFrom = this.volume;
    const volumeTo = volumeFrom + Math.max(-VOLUME_DB_PER_FRAME, Math.min(VOLUME_DB_PER_FRAME, this.volumeTarget - volumeFrom));
    this.volume = volumeTo;
    const atDefault = from === 0 && to === 0 && volumeFrom === 0 && volumeTo === 0;
    if (!musicPcm || (!speechPcm && atDefault)) {
      // One stream, unchanged: whichever has sound (or, with neither, silence).
      this.mixing = false;
      this.limit = 1;
      this.send(speechPcm ? speech! : musicPcm ? music! : (speech ?? music!));
      return;
    }

    if (!this.mixing || !this.encoder) {
      this.mixing = true;
      this.encoder ??= this.makeCodec();
      this.encoder.setBitrate(this.options.bitrate());
    }
    const startGain = gainAt(from, this.options.duckDb, volumeFrom);
    const endGain = gainAt(to, this.options.duckDb, volumeTo);
    const [limitFrom, limitTo] = this.limitFor(musicPcm, Math.max(startGain, endGain));
    const mixed = Buffer.alloc(FRAME_BYTES);
    for (let sample = 0; sample < SAMPLES; sample++) {
      // The limiter clamps down within a millisecond, and lets go over the whole frame.
      const reach = limitTo < limitFrom ? Math.min(1, sample / LIMIT_ATTACK_SAMPLES) : sample / SAMPLES;
      const gain = (startGain + ((endGain - startGain) * sample) / SAMPLES) * (limitFrom + (limitTo - limitFrom) * reach);
      for (let channel = 0; channel < 2; channel++) {
        const at = (sample * 2 + channel) * 2;
        const value = sampleAt(musicPcm, at) * gain + (speechPcm ? sampleAt(speechPcm, at) : 0);
        mixed.writeInt16LE(Math.max(-32_768, Math.min(32_767, Math.round(value))), at);
      }
    }
    this.send(this.encoder.encode(mixed));
  }

  /**
   * How far the music has to be held down over this frame so that its peak, at `gain`, still fits:
   * where the limiter starts the frame, and where it ends it. It comes down at once for a peak, and
   * goes back up slowly afterwards, so the level doesn't flutter.
   */
  private limitFor(musicPcm: Buffer, gain: number): [number, number] {
    const from = this.limit;
    let peak = 0;
    if (gain > 1) {
      for (let at = 0; at + 2 <= musicPcm.length; at += 2) peak = Math.max(peak, Math.abs(musicPcm.readInt16LE(at)));
    }
    const needed = peak * gain > LIMIT_PEAK ? LIMIT_PEAK / (peak * gain) : 1;
    const to = Math.min(needed, from * 10 ** (LIMIT_RELEASE_DB_PER_FRAME / 20));
    this.limit = to;
    return [from, to];
  }

  /** An input's player has stopped: once both have, so has the mix. */
  quietened(): void {
    if (!this.musicInput.speaking && !this.speechInput.speaking) this.output.setSpeaking(false);
  }

  private send(packet: Buffer): void {
    this.output.prepareAudioPacket(packet);
    this.output.dispatchAudio();
  }
}

/** One player's way into the mixer. It plays while the real connection is ready, as if it were it. */
class MixerInput implements PlayerSink {
  speaking = false;
  private pending: Buffer | undefined;
  private decoder: OpusCodec | undefined;

  constructor(
    private readonly mixer: AudioMixer,
    private readonly output: AudioSink,
    private readonly makeCodec: () => OpusCodec,
  ) {}

  get state(): { readonly status: string } {
    return this.output.state;
  }

  prepareAudioPacket(packet: Buffer): void {
    this.pending = packet;
    this.speaking = true;
  }

  dispatchAudio(): void {
    this.mixer.flush();
  }

  setSpeaking(speaking: boolean): void {
    this.speaking = speaking;
    if (!speaking) this.mixer.quietened();
  }

  /** Its player was unsubscribed: nothing to let go of here (the player says it has stopped speaking). */
  onSubscriptionRemoved(): void {}

  take(): Buffer | undefined {
    const packet = this.pending;
    this.pending = undefined;
    return packet;
  }

  /** The packet as 20 ms of PCM, or undefined if it can't be decoded (then it counts as silence). */
  decode(packet: Buffer): Buffer | undefined {
    this.decoder ??= this.makeCodec();
    try {
      return this.decoder.decode(packet);
    } catch {
      return undefined;
    }
  }
}

/**
 * Has `player` send its audio to `sink` (a mixer input) rather than to a voice connection. Uses
 * AudioPlayer's own subscribe, which VoiceConnection.subscribe calls: @discordjs/voice says to call
 * it only through a VoiceConnection, but a sink is everything a player uses of one (see AudioSink),
 * and the mixer's tests play real AudioPlayers through it, so a change in that would show there.
 */
export function feedPlayer(player: AudioPlayer, sink: PlayerSink): PlayerSubscription {
  return (player as unknown as { subscribe(sink: PlayerSink): PlayerSubscription }).subscribe(sink);
}

function isSilence(packet: Buffer): boolean {
  return packet.length === SILENCE.length && packet.equals(SILENCE);
}

function sampleAt(pcm: Buffer, at: number): number {
  return at + 2 <= pcm.length ? pcm.readInt16LE(at) : 0;
}

/**
 * The music's gain at `depth` (0 to 1) of the way to fully ducked by `duckDb`, with its volume
 * `volumeDb` above the default. Fully ducked, music that was turned up is as quiet as ducked music
 * at the default volume; music that was turned down is quieter still.
 */
function gainAt(depth: number, duckDb: number, volumeDb: number): number {
  const ducked = Math.min(volumeDb, 0) - duckDb;
  return 10 ** ((volumeDb + (ducked - volumeDb) * depth) / 20);
}

let OpusEncoderClass: (new (rate: number, channels: number) => OpusCodec) | undefined;

function opusCodec(): OpusCodec {
  OpusEncoderClass ??= (createRequire(import.meta.url)('@discordjs/opus') as { OpusEncoder: new (rate: number, channels: number) => OpusCodec }).OpusEncoder;
  return new OpusEncoderClass(48_000, 2);
}
