/** A song as the DJ knows it: what it is, and how it came to be played. */
export interface DjSong {
  title: string;
  /** Who asked for it. Undefined for the DJ's own picks, and when nobody is on record. */
  askedBy: string | undefined;
  /** One of the DJ's own picks. */
  dj: boolean;
  /** It was cut short (skipped) after this many seconds. Undefined when it played on. */
  skippedAfterSeconds?: number;
}

/** Where the music stands when the DJ has to choose a song. */
export interface DjBrief {
  /** What people asked the music to be like, in a few words of theirs ("90s punk rock"). Undefined when nobody said. */
  direction: string | undefined;
  /** What has played in this call before the song playing now, oldest first (the most recent ones). */
  played: DjSong[];
  playing: DjSong | undefined;
  /** What is queued after it. */
  queued: DjSong[];
}

/** Chooses songs for the DJ. */
export interface SongPicker {
  /**
   * A few songs that would each fit next, as something to search for ("artist - title"), in the
   * order to try them: the DJ plays the first one it can find that hasn't been played. Asked the
   * same thing again, it should not always lead with the same song. Empty when it has nothing to
   * suggest.
   */
  pick(guildId: string, brief: DjBrief): Promise<string[]>;
}
