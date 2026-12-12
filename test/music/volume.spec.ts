import { DEFAULT_VOLUME, MAX_VOLUME, MIN_VOLUME, clampVolume, volumeDb } from '../../src/music/volume.js';

describe('music volume', () => {
  it('keeps a volume people ask for to a whole percent within the limits', () => {
    expect(clampVolume(80)).toBe(80);
    expect(clampVolume(66.6)).toBe(67);
    expect(clampVolume(0)).toBe(MIN_VOLUME);
    expect(clampVolume(-20)).toBe(MIN_VOLUME);
    expect(clampVolume(1_000)).toBe(MAX_VOLUME);
    expect([MIN_VOLUME, DEFAULT_VOLUME, MAX_VOLUME]).toEqual([10, 100, 200]);
  });

  it('counts percent as how loud it sounds: half is 10 dB down, double 10 dB up', () => {
    expect(volumeDb(100)).toBe(0);
    expect(volumeDb(50)).toBeCloseTo(-10, 5);
    expect(volumeDb(200)).toBeCloseTo(10, 5);
    expect(volumeDb(25)).toBeCloseTo(-20, 5);
    // "20% quieter" is a change people can hear (halving the signal's size instead would give under 2 dB).
    expect(volumeDb(80)).toBeLessThan(-3);
    expect(volumeDb(80)).toBeGreaterThan(-3.5);
    // Out of range: as loud, or as quiet, as it goes.
    expect(volumeDb(5_000)).toBe(volumeDb(MAX_VOLUME));
    expect(volumeDb(0)).toBe(volumeDb(MIN_VOLUME));
    expect(volumeDb(MIN_VOLUME)).toBeCloseTo(-33.2, 1);
  });
});
