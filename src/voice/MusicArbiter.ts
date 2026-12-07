import type { PlaybackState } from '../music/types.js';

export type PlayerStatus = 'idle' | 'buffering' | 'playing' | 'paused' | 'autopaused';

/** The parts of an audio player the arbiter controls. */
export interface PausablePlayer {
  readonly status: PlayerStatus;
  /** Returns false if there was nothing playing to pause. */
  pause(): boolean;
  /** Returns false if it wasn't paused. */
  unpause(): boolean;
}

/** Turns music down rather than pausing it (an AudioMixer). */
export interface Ducker {
  setDucked(ducked: boolean): void;
}

/**
 * Decides when music makes way for the assistant, and when it comes back.
 *
 * Music makes way while the assistant is talking, and while it's preparing a reply (a "hold",
 * taken when it hears its name), and comes back once both are over. With a `ducker` it goes on
 * playing, turned down; without one it pauses, and doesn't come back if someone paused it on
 * purpose meanwhile (a resume asked for then is honoured once the assistant is done).
 */
export class MusicArbiter {
  private holds = 0;
  private speaking = false;
  /** Music is paused only because the assistant needed quiet, so it should come back afterwards. */
  private pausedForAssistant = false;

  constructor(
    private readonly player: PausablePlayer,
    private readonly ducker?: Ducker,
  ) {}

  get assistantActive(): boolean {
    return this.speaking || this.holds > 0;
  }

  /** Keeps music quiet until the returned function is called (calling it again does nothing). */
  hold(): () => void {
    this.holds++;
    this.quiet();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.holds--;
      this.maybeResume();
    };
  }

  speechStarted(): void {
    this.speaking = true;
    this.quiet();
  }

  speechEnded(): void {
    this.speaking = false;
    this.maybeResume();
  }

  /** Someone asked to pause the music. */
  userPause(): boolean {
    if (this.player.status === 'paused' && this.pausedForAssistant) {
      // Already silent for the assistant: just don't bring it back afterwards.
      this.pausedForAssistant = false;
      return true;
    }
    return this.player.pause();
  }

  /** Someone asked to resume the music. */
  userResume(): boolean {
    if (this.player.status !== 'paused') return false;
    // Turned down rather than paused for the assistant: it can come back now, still turned down.
    if (this.assistantActive && !this.ducker) {
      // Resume once the assistant has finished.
      this.pausedForAssistant = true;
      return true;
    }
    return this.player.unpause();
  }

  /** A track was stopped or a new one started: forget any pause taken for the old one. */
  trackChanged(): void {
    this.pausedForAssistant = false;
  }

  /** The state to show people: music held for the assistant still counts as playing. */
  reportedState(): PlaybackState {
    switch (this.player.status) {
      case 'idle':
        return 'idle';
      case 'buffering':
        return 'buffering';
      case 'playing':
      case 'autopaused':
        return 'playing';
      case 'paused':
        return this.pausedForAssistant ? 'playing' : 'paused';
    }
  }

  private quiet(): void {
    if (this.ducker) {
      this.ducker.setDucked(true);
      return;
    }
    const status = this.player.status;
    if (!this.pausedForAssistant && (status === 'playing' || status === 'buffering') && this.player.pause()) {
      this.pausedForAssistant = true;
    }
  }

  private maybeResume(): void {
    if (this.assistantActive) return;
    if (this.ducker) {
      this.ducker.setDucked(false);
      return;
    }
    if (!this.pausedForAssistant) return;
    this.pausedForAssistant = false;
    if (this.player.status === 'paused') this.player.unpause();
  }
}
