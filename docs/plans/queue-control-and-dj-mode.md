# Queue control and DJ mode: one-pager

Status: plan agreed on 2026-12-12. Part 1 (queue and volume control) is built. Part 2 (DJ mode) is not built yet.

## Why

In real calls, people asked Nimbus to do things with the music that it couldn't do.

- **Reordering.** Someone asked for a song "after this one". It went to the end of the queue, behind five songs another person had queued. Asked to move it up, Nimbus said it can't move songs.
- **Play now.** "Play X, then skip this song" is the only way to play something now. People expect "play" to mean now when they say so.
- **Vibes.** Requests like "something heavier" or "punk rock instead" work, but one song at a time. Nobody keeps the music going.
- **Volume.** Someone asked for the music "20% quieter". There is no way to do that.

Today the queue only supports add to the end, skip, pause, resume, stop and list. Songs change with a hard cut and a short gap.

## Goals

1. Anyone in the call can shape the queue and the volume by voice or slash command, and it does what they meant.
2. With DJ mode on, Nimbus runs the music like a DJ would: smooth transitions, a few words between songs, and music that keeps going.
3. DJ mode never gets in the way. People talking always win, and what people ask for always beats what the DJ had in mind.

## Not goals (for now)

- Beat-matching or tempo mixing. We have no tempo data, and it needs audio analysis and time-stretching.
- Sound effects, scratching, or mashups.
- Sources other than YouTube.
- Any change to how typed chat works.

## Decisions

| # | Question | Decision |
| --- | --- | --- |
| 1 | Who may reorder or remove someone else's song? | Anyone in the call. |
| 2 | May the DJ add songs on its own? | Yes, in DJ mode, when the queue is nearly empty. Its picks are a fallback for when people aren't adding their own. Anything a person asks for takes priority at once. |
| 3 | How chatty is the DJ? | About one song in three, judged the way a real DJ would: when there's something worth saying, not on a counter. |
| 4 | Does queue control ship on main first? | Yes. |
| 5 | Is volume control in scope? | Yes, in Part 1, and it works without DJ mode. Music starts at a default volume, and people adjust it on demand during a call. |
| 6 | Does the DJ get its own voice or name? | No. It's still Nimbus, wearing an extra hat: same voice, more upbeat style. |
| 7 | What is the volume range? | 10% to 200% of the default, as proposed in the plan. Music turned up is limited so it doesn't distort. |
| 8 | Is a volume change remembered? | For the call only, as proposed in the plan. The next call starts at the default. |

## Part 1: queue and volume control (goes to main)

### Queue and volume: user stories

| # | As someone in the call, I want to... | So that... |
| --- | --- | --- |
| Q1 | say "play X next" | my song plays after the current one, not at the end |
| Q2 | say "play X now" | it starts right away and the current song is skipped |
| Q3 | say "move that one up" or "move the Queen song to the top" | I can fix the order without clearing the queue |
| Q4 | say "take that one off" or "remove the last one" | a wrong or unwanted song never plays |
| Q5 | say "shuffle the queue" | the order is mixed up |
| Q6 | say "clear the queue but keep this song" | I can start over without silence |
| Q7 | say "turn the music down a bit", "20% quieter" or "volume at half" | the music is quieter or louder for everyone |
| Q8 | do all of the above with slash commands | it works when I'm muted or Nimbus mishears |

### Queue and volume: requirements

- **Voice.** Nimbus picks the song people mean from how they say it: by title, artist, who asked for it, or place ("the last one", "the next one"). If two songs fit, it asks.
- **Anyone can.** Anyone in the call may move or remove any song, whoever asked for it.
- **Timing.** Every queued song gets an id that stays with it, and Nimbus names songs to its tools by id. So a request hits the song the person meant even if the queue moved on while they were speaking. If that song has started playing by then, "remove" skips it and "move" says it is already on.
- **Songs still being looked up.** A lookup takes a few seconds. Stopping the music or clearing the queue also drops songs that are still being looked up, so they don't start playing afterwards. A song asked for after the stop or clear still plays. Moving or removing a song works once it has been found.
- **Several songs at once.** "Play A and B next" plays A, then B, then the rest of the queue. "Play A and B now" starts A at once, with B after it.
- **Already queued.** Asking for a song "next" or "now" that is already waiting moves it up. It isn't queued twice.
- **Volume.**
  - Music starts each call at the default volume, which is the level it plays at today.
  - People can ask for quieter or louder, in steps ("a bit") or as an amount ("20% quieter", "half").
  - Percent means how loud it sounds: 50% sounds about half as loud (10 dB down), 200% about twice as loud. The range is 10% to 200%.
  - Music that is turned up is held just under full scale instead of distorting. While Nimbus talks over it, music is never louder than it would be at the default volume.
  - A change applies at once, mid-song, and lasts for the rest of the call. The next call starts at the default again.
  - It changes the music only. Nimbus's own voice stays as it is.
- **Slash commands:**
  - `/play query when:[Last | Next | Now]`, with Last as the default.
  - `/queue show`, `/queue move from to`, `/queue remove position`, `/queue shuffle`, `/queue clear`. Places are the ones `/queue show` lists. Plain `/queue` becomes `/queue show`, because Discord doesn't allow both.
  - `/volume percent`, where 100 is the default. Without a number it shows the volume.
- **Feedback.** After a change, Nimbus confirms in a few words what happened ("Deftones is up next.").

## Part 2: DJ mode (prototype on `feature/dj-mode`)

DJ mode is Nimbus wearing an extra hat. It's the same Nimbus with the same voice, in a more upbeat style, filling a role the call needs.

### DJ mode: user stories

| # | As someone in the call, I want... | So that... |
| --- | --- | --- |
| D1 | to turn DJ mode on and off ("Nimbus, you're the DJ", `/dj on`) | it's a choice, not the default |
| D2 | songs to blend into each other | there's no dead air or hard cut between them |
| D3 | a short line between some songs ("That was Creed. This one's for Sam.") | it feels like a DJ is running the set |
| D4 | the DJ to keep the music going when the queue runs out | nobody has to keep asking |
| D5 | to steer it ("keep it 2000s rock", "something calmer") | it picks songs that fit |
| D6 | my request to beat whatever the DJ had lined up | the DJ's picks never push mine back |
| D7 | everyone's requests to take turns | one person's ten songs don't block everyone else |
| D8 | the DJ to stay quiet while we're talking | it never talks over the group |
| D9 | to tell it to talk less, or not at all | I can have the mixing without the chatter |

### DJ mode: requirements

- **Transitions (D2).** The next song fades in over the end of the current one, with a default of about 5 seconds.
  - Leading and trailing silence is trimmed.
  - Live streams and skipped songs cut as they do today.
- **Talking (D3, D8, D9).**
  - Lines are one short sentence, spoken over the start of the next song with the music turned down.
  - The DJ decides when a line is worth it, as a real DJ would: a song someone asked for, a change of direction, or picking up when the queue ran dry. That should come to about one song in three.
  - It never starts while someone is talking, and it stops the moment someone does.
  - Being told to stop makes it quieter for the rest of the call.
- **Picking songs (D4, D5, D6).**
  - The DJ's own picks are a fallback. It adds one only when fewer than two songs are left.
  - A person's request always goes ahead of every DJ pick that hasn't started.
  - When someone steers it, picks that no longer fit are dropped and chosen again.
  - It can say what it's doing in a few words ("I'll keep this going.", "Switching it up.").
  - A skipped pick is a signal to change direction.
- **Fair order (D7).** With DJ mode on, requests from different people alternate. "Play X next" still goes next.
- **Off by default.** With DJ mode off, nothing changes from today except Part 1.

### How we'll know it works

- Queue requests that end in "I can't do that": zero.
- Times someone tells the DJ to stop talking, per hour of music. Lower is better.
- Share of the DJ's own picks that get skipped within 20 seconds.
- Gap between songs: under half a second with DJ mode on.

### Cost and speed

- **Cost per DJ line:** one short Claude request plus one short speech request, well under a cent. At 20 songs an hour that is a few cents an hour.
- **Cost per DJ pick:** one more Claude request, and one more song for the music helper to fetch.
- **Speed:** lines are written while the current song is still playing, so they add no wait.

## What has to change

| Area | Today | Needed |
| --- | --- | --- |
| Queue (`MusicService`) | add to end, skip, stop | insert at a place, move, remove, shuffle, clear upcoming; who or what added each song (a person or the DJ) |
| Tools and commands | 6 music tools, 6 commands | position on play, move, remove, shuffle, volume; `/queue` subcommands; `/volume`; `/dj` |
| Audio (`AudioMixer`) | one music input and one speech input; music turned down under speech | a music volume that can change mid-song; two music inputs that overlap, each with its own fade |
| Playback | next song starts after the current one ends | next song starts a few seconds before the end, using its known length |
| DJ brain | none | a small loop that watches the queue and the call, and decides when to talk and what to add |
| Settings | none | DJ mode per call, fade length |

## Phases

1. **Queue and volume control** on main: Q1 to Q8. Small and independent.
2. **Transitions** on the feature branch: D2. Audio work only, no AI.
3. **DJ voice** on the feature branch: D1, D3, D8, D9.
4. **DJ picks and fair order** on the feature branch: D4, D5, D6, D7.
5. Try it in real calls, tune, then merge to main with DJ mode off by default.

## Open questions

None at the moment. The two that were open (volume range and volume memory) were built as the plan proposed: see decisions 7 and 8. Both are easy to change.
