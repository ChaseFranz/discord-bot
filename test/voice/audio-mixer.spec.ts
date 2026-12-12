import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import { createAudioPlayer, createAudioResource, StreamType } from '@discordjs/voice';
import { AudioMixer, feedPlayer, type AudioSink, type OpusCodec } from '../../src/voice/AudioMixer.js';

/**
 * Real Opus, made-up sound: "music" is a 440 Hz tone and "speech" a 1 kHz one, so how loud each is
 * in what the mixer sends can be measured on its own (a Goertzel filter at its frequency).
 */
const { OpusEncoder } = createRequire(import.meta.url)('@discordjs/opus') as { OpusEncoder: new (rate: number, channels: number) => OpusCodec };
const MUSIC_HZ = 440;
const SPEECH_HZ = 1_000;
const DUCK_DB = 12;

/** `frames` 20 ms Opus packets of a tone at `amplitude` (0 to 1 of full scale). */
function tone(hz: number, frames: number, amplitude = 0.3): Buffer[] {
  const encoder = new OpusEncoder(48_000, 2);
  encoder.setBitrate(128_000);
  const packets: Buffer[] = [];
  for (let frame = 0; frame < frames; frame++) {
    const pcm = Buffer.alloc(3_840);
    for (let sample = 0; sample < 960; sample++) {
      const value = Math.round(Math.sin((2 * Math.PI * hz * (frame * 960 + sample)) / 48_000) * amplitude * 32_767);
      pcm.writeInt16LE(value, sample * 4);
      pcm.writeInt16LE(value, sample * 4 + 2);
    }
    packets.push(encoder.encode(pcm));
  }
  return packets;
}

/** How strong `hz` is in a frame of stereo PCM (left channel), in dB. */
function levelOf(pcm: Buffer, hz: number): number {
  const samples = pcm.length / 4;
  const k = (2 * Math.cos((2 * Math.PI * hz) / 48_000));
  let previous = 0;
  let before = 0;
  for (let sample = 0; sample < samples; sample++) {
    const value = pcm.readInt16LE(sample * 4) + k * previous - before;
    before = previous;
    previous = value;
  }
  const power = previous * previous + before * before - k * previous * before;
  return 10 * Math.log10(power + 1e-9);
}

/** Stands in for the voice connection: keeps what is sent, and whether it says it is speaking. */
function connection() {
  const sent: Buffer[] = [];
  const speaking: boolean[] = [];
  let prepared: Buffer | undefined;
  const sink: AudioSink = {
    state: { status: 'ready' },
    prepareAudioPacket: (packet) => void (prepared = packet),
    dispatchAudio: () => {
      if (prepared) sent.push(prepared);
      prepared = undefined;
    },
    setSpeaking: (on) => void speaking.push(on),
  };
  return { sink, sent, speaking };
}

describe('AudioMixer', () => {
  let out: ReturnType<typeof connection>;
  let mixer: AudioMixer;
  const bitrates: number[] = [];
  let bitrate = 96_000;

  beforeEach(() => {
    out = connection();
    bitrates.length = 0;
    bitrate = 96_000;
    mixer = new AudioMixer(out.sink, {
      duckDb: DUCK_DB,
      bitrate: () => bitrate,
      codec: () => {
        const codec = new OpusEncoder(48_000, 2);
        return { decode: (packet) => codec.decode(packet), encode: (pcm) => codec.encode(pcm), setBitrate: (bps) => (bitrates.push(bps), codec.setBitrate(bps)) };
      },
    });
  });

  /** Plays the packets through the mixer as the players would: one each per 20 ms tick. */
  const play = (music: Array<Buffer | undefined>, speech: Array<Buffer | undefined> = []) => {
    const before = out.sent.length;
    for (let tick = 0; tick < Math.max(music.length, speech.length); tick++) {
      if (music[tick]) mixer.music.prepareAudioPacket(music[tick]!);
      if (speech[tick]) mixer.speech.prepareAudioPacket(speech[tick]!);
      // Both players are told to send; the first to do so sends the tick's mix.
      if (music[tick]) mixer.music.dispatchAudio();
      if (speech[tick]) mixer.speech.dispatchAudio();
    }
    return out.sent.slice(before);
  };
  /** Decodes sent packets in order, as a listener's client would. */
  const heard = (packets: Buffer[]) => {
    const decoder = new OpusEncoder(48_000, 2);
    return packets.map((packet) => decoder.decode(packet));
  };

  it('passes one stream on untouched while nothing needs mixing', () => {
    const music = tone(MUSIC_HZ, 20);
    expect(play(music).every((packet, index) => packet.equals(music[index]!))).toBe(true);
    const speech = tone(SPEECH_HZ, 20);
    expect(play([], speech).every((packet, index) => packet.equals(speech[index]!))).toBe(true);
    // Ducked, but with no music to turn down: the voice goes on as it is.
    mixer.setDucked(true);
    expect(play([], speech).every((packet, index) => packet.equals(speech[index]!))).toBe(true);
    expect(bitrates).toEqual([]);
  });

  it('turns the music down under the voice, fading, keeps the voice as loud as it was, and fades back', () => {
    const music = tone(MUSIC_HZ, 200);
    const speech = tone(SPEECH_HZ, 100);
    const fullMusic = levelOf(heard(play(music.slice(0, 20))).at(-1)!, MUSIC_HZ);
    const fullSpeech = levelOf(heard(play([], speech.slice(0, 20))).at(-1)!, SPEECH_HZ);

    // Nimbus hears its name: the music goes down, mixed at the channel's bitrate.
    mixer.setDucked(true);
    const ducking = heard(play(music.slice(20, 40)));
    expect(bitrates).toEqual([96_000]);
    const levels = ducking.map((pcm) => levelOf(pcm, MUSIC_HZ));
    // A fade, not a jump: part-way down after 5 frames, all the way after 15.
    expect(levels[5]!).toBeLessThan(fullMusic - 2);
    expect(levels[5]!).toBeGreaterThan(fullMusic - DUCK_DB + 2);
    expect(Math.abs(levels.at(-1)! - (fullMusic - DUCK_DB))).toBeLessThan(1.5);

    // It answers over the quieter music.
    const together = heard(play(music.slice(40, 100), speech.slice(20, 80))).slice(10);
    for (const pcm of together) {
      expect(Math.abs(levelOf(pcm, MUSIC_HZ) - (fullMusic - DUCK_DB))).toBeLessThan(1.5);
      expect(Math.abs(levelOf(pcm, SPEECH_HZ) - fullSpeech)).toBeLessThan(1.5);
    }

    // Done: the music comes back up over 800 ms, then goes out untouched again.
    mixer.setDucked(false);
    const back = play(music.slice(100, 160));
    const restored = heard(back).map((pcm) => levelOf(pcm, MUSIC_HZ));
    expect(restored[10]!).toBeLessThan(fullMusic - 2);
    expect(Math.abs(restored[45]! - fullMusic)).toBeLessThan(1.5);
    expect(back.slice(41).every((packet, index) => packet.equals(music[141 + index]!))).toBe(true);
  });

  it('turns the music down or up when its volume is changed, over a few frames, and passes it on untouched again at the default', () => {
    const music = tone(MUSIC_HZ, 120);
    const full = levelOf(heard(play(music.slice(0, 20))).at(-1)!, MUSIC_HZ);
    expect(bitrates).toEqual([]);

    mixer.setMusicVolume(-10);
    const quieter = heard(play(music.slice(20, 50))).map((pcm) => levelOf(pcm, MUSIC_HZ));
    // A fade, not a jump: part of the way after 4 frames, all the way after 10.
    expect(quieter[3]!).toBeLessThan(full - 2);
    expect(quieter[3]!).toBeGreaterThan(full - 8);
    for (const level of quieter.slice(10)) expect(Math.abs(level - (full - 10))).toBeLessThan(1);

    mixer.setMusicVolume(6);
    const louder = heard(play(music.slice(50, 80))).map((pcm) => levelOf(pcm, MUSIC_HZ));
    for (const level of louder.slice(15)) expect(Math.abs(level - (full + 6))).toBeLessThan(1);

    mixer.setMusicVolume(0);
    const back = play(music.slice(80, 120));
    expect(back.slice(5).every((packet, index) => packet.equals(music[85 + index]!))).toBe(true);
  });

  it('holds music that is turned up under full scale instead of clipping it', () => {
    /** The loudest sample in a frame. */
    const peakOf = (pcm: Buffer) => {
      let peak = 0;
      for (let at = 0; at + 2 <= pcm.length; at += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(at)));
      return peak;
    };
    // Loud music (peaks at 80% of full scale), asked for about twice as loud: more than three times the signal.
    const loud = tone(MUSIC_HZ, 80, 0.8);
    const full = levelOf(heard(play(loud.slice(0, 20))).at(-1)!, MUSIC_HZ);
    mixer.setMusicVolume(10);
    const limited = heard(play(loud.slice(20, 80))).slice(15);
    for (const pcm of limited) {
      // As loud as fits (a little is the codec's own doing), and no more.
      expect(peakOf(pcm)).toBeLessThan(31_500);
      expect(levelOf(pcm, MUSIC_HZ)).toBeGreaterThan(full);
      expect(levelOf(pcm, MUSIC_HZ)).toBeLessThan(full + 2);
      // Still a clean tone: clipping would put a third of it at three times the pitch (about 10 dB down).
      expect(levelOf(pcm, MUSIC_HZ * 3)).toBeLessThan(levelOf(pcm, MUSIC_HZ) - 30);
    }
  });

  it('turns quiet music up by all that was asked, and lets go of a loud part slowly once it has passed', () => {
    const quiet = tone(MUSIC_HZ, 100, 0.1);
    const fullQuiet = levelOf(heard(play(quiet.slice(0, 20))).at(-1)!, MUSIC_HZ);
    mixer.setMusicVolume(10);
    const up = heard(play(quiet.slice(20, 40))).map((pcm) => levelOf(pcm, MUSIC_HZ));
    expect(Math.abs(up.at(-1)! - (fullQuiet + 10))).toBeLessThan(1);

    // A loud part: held down by about 9 dB. Then quiet again: it comes back over about 600 ms, not at once.
    play(tone(MUSIC_HZ, 20, 0.8));
    const after = heard(play(quiet.slice(40, 100))).map((pcm) => levelOf(pcm, MUSIC_HZ));
    expect(after[5]!).toBeLessThan(fullQuiet + 10 - 4);
    expect(after[15]!).toBeGreaterThan(after[5]! + 2);
    expect(Math.abs(after[50]! - (fullQuiet + 10))).toBeLessThan(1);
  });

  it('keeps ducked music as quiet as it would be at the default volume when turned up, and quieter still when turned down', () => {
    const music = tone(MUSIC_HZ, 140, 0.1);
    const full = levelOf(heard(play(music.slice(0, 20))).at(-1)!, MUSIC_HZ);

    mixer.setMusicVolume(10);
    mixer.setDucked(true);
    const turnedUp = heard(play(music.slice(20, 60))).map((pcm) => levelOf(pcm, MUSIC_HZ));
    expect(Math.abs(turnedUp.at(-1)! - (full - DUCK_DB))).toBeLessThan(1.5);

    mixer.setMusicVolume(-10);
    const turnedDown = heard(play(music.slice(60, 100))).map((pcm) => levelOf(pcm, MUSIC_HZ));
    expect(Math.abs(turnedDown.at(-1)! - (full - 10 - DUCK_DB))).toBeLessThan(1.5);

    // The voice done, it comes back up to the volume it was set to.
    mixer.setDucked(false);
    const back = heard(play(music.slice(100, 140))).map((pcm) => levelOf(pcm, MUSIC_HZ));
    expect(Math.abs(back.at(-1)! - (full - 10))).toBeLessThan(1.5);
  });

  it('mixes at the bitrate the channel has when mixing starts', () => {
    const music = tone(MUSIC_HZ, 40);
    mixer.setDucked(true);
    play(music.slice(0, 20));
    // Back up (800 ms), and passed on as it is again.
    mixer.setDucked(false);
    play(tone(MUSIC_HZ, 50));
    bitrate = 128_000;
    mixer.setDucked(true);
    play(tone(MUSIC_HZ, 5));
    expect(bitrates).toEqual([96_000, 128_000]);
  });

  it('says it has stopped speaking only once both players have', () => {
    play(tone(MUSIC_HZ, 2), tone(SPEECH_HZ, 2));
    mixer.speech.setSpeaking(false);
    expect(out.speaking).toEqual([]);
    mixer.music.setSpeaking(false);
    expect(out.speaking).toEqual([false]);
  });

  it('plays two real AudioPlayers at once, the music turned down', async () => {
    const music = createAudioPlayer();
    const speech = createAudioPlayer();
    const feeds = [feedPlayer(music, mixer.music), feedPlayer(speech, mixer.speech)];
    mixer.setDucked(true);
    music.play(createAudioResource(Readable.from(tone(MUSIC_HZ, 150)), { inputType: StreamType.Opus }));
    speech.play(createAudioResource(Readable.from(tone(SPEECH_HZ, 150)), { inputType: StreamType.Opus }));
    const started = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    music.stop(true);
    speech.stop(true);
    for (const feed of feeds) feed.unsubscribe();
    // A busy machine wakes the test late: count by the time that really went by.
    const ticks = (Date.now() - started) / 20;

    // About 50 packets a second, one per tick however many players there are (not one per player).
    expect(out.sent.length).toBeGreaterThan(ticks * 0.7);
    expect(out.sent.length).toBeLessThan(ticks * 1.2);
    const pcm = heard(out.sent).slice(30, 50);
    for (const frame of pcm) {
      expect(levelOf(frame, SPEECH_HZ) - levelOf(frame, MUSIC_HZ)).toBeGreaterThan(DUCK_DB - 2);
    }
  });
});
