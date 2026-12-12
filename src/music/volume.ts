/** The volume music plays at unless someone in the call changes it: the level set by MUSIC_LOUDNESS. */
export const DEFAULT_VOLUME = 100;
/** Quiet enough to talk over, but still there. For silence there is pause and stop. */
export const MIN_VOLUME = 10;
/** About twice as loud as the default. Peaks that would not fit are held down rather than clipped (see AudioMixer). */
export const MAX_VOLUME = 200;

/** A volume people ask for, held to what is allowed: a whole number of percent. */
export function clampVolume(percent: number): number {
  return Math.max(MIN_VOLUME, Math.min(MAX_VOLUME, Math.round(percent)));
}

/**
 * How many decibels a volume is above or below the default. Percent is how loud it sounds, which is
 * what people mean by "half as loud": half is about 10 dB down, not the 6 dB that halving the
 * signal would give (and "20% quieter" would otherwise be a change nobody could hear).
 */
export function volumeDb(percent: number): number {
  return 10 * Math.log2(clampVolume(percent) / DEFAULT_VOLUME);
}
