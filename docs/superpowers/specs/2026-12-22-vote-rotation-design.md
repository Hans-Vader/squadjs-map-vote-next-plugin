# Vote rotation – design

Date: 2026-12-22 · Status: approved by the operator, with the after-seed list added on request

Markers: **[decided]** = the server operator said so. **[call]** = chosen by the author, open to correction.

## Intent

Today `MapVoteNext` knows one list for one vote, put together by an admin with `/nextvote set`. The server operator
wants to define in advance which layers are up for vote, round after round, by weekday and time of day. An admin
should not have to do anything for it.

The guiding principle, in the operator's words: people must be able to rely on what was predefined actually taking
place. **[decided]** Where this document leaves something open, choose the behaviour that follows the file most
literally, and never deviate silently.

## Goals

- One file describes everything: weekdays, times, rotations, repeat blocks, exclusions. **[decided]**
- Two kinds of step: a fixed list of layers, or maps plus allowed game modes. **[decided]**
- A list of its own for the vote after a seed round. **[decided]**
- Repeat blocks for maps and layers over a configurable number of rounds. **[decided]**
- Configurable exclusion of factions and units, several at once, by writing `ExcludedFactions.cfg` and restoring it
  afterwards. **[decided]**
- Config, keys, comments, bot messages and docs are in English. **[decided]**

## Non-goals

- **Editing the rotation in Discord.** It is wanted **[decided]**, but it is a project of its own that builds on this
  one and gets its own design **[call]**. This design only makes sure that a program can write the file: plain JSON,
  no comments.
- Blocking repeated factions and units. Squad does it itself (`FactionSkipRounds`, `FactionSetupSkipRounds` in
  `VoteConfig.cfg`); the README points there. **[call]**
- Writing `VoteConfig.cfg`, forcing factions, weighted draws, commands to skip or pause a step.

## Anti-goals

- The vote shows something else than the file says, and nobody is told.
- A half-valid file is half-applied.
- An empty server votes on full-size layers because the rotation overwrote the seed pool.
- The operator's own `LayerVoting.cfg` or `ExcludedFactions.cfg` is lost.

## The file

New plugin option `rotationPath` (optional): path of the JSON file on the machine SquadJS runs on, read with `fs`,
independent of `logReaderMode`. Empty or not set: no rotation, the plugin behaves exactly as today. **[call]**

```json
{
  "timezone": "Europe/Berlin",
  "schedule": [
    { "days": "mon-fri", "from": "10:00", "rotation": "day" },
    { "days": "mon-fri", "from": "16:00", "rotation": "evening" },
    { "days": "sat,sun", "from": "10:00", "rotation": "evening" },
    { "from": "02:00", "rotation": null }
  ],
  "rotations": {
    "day": {
      "steps": [
        { "layers": ["Narva_RAAS_v1", "Gorodok_AAS_v1", "Harju_RAAS_v1"] },
        { "layers": ["Yehorivka_RAAS_v2", "Mutaha_AAS_v1", "Chora_RAAS_v1"] }
      ]
    },
    "evening": {
      "noRepeat": { "map": 4, "layer": 10 },
      "exclude": ["MEI", "CAF+Armored", "+AirAssault"],
      "afterSeed": { "layers": ["Gorodok_RAAS_v1", "Fallujah_AAS_v1", "Mutaha_RAAS_v1"] },
      "steps": [
        { "maps": ["Mestia", "Kokan", "Harju"], "modes": ["AAS", "RAAS", "Invasion"] },
        { "layers": ["Narva_RAAS_v1", "Harju_RAAS_v1|RGF+Armored|+Mechanized"] }
      ]
    }
  }
}
```

| Key | Meaning |
|---|---|
| `timezone` | Required IANA name. Docker servers often run in UTC, so there is no silent default. |
| `schedule[].days` | Days and ranges, comma-separated (`mon-fri`, `sat,sun`, `fri-mon`). Missing = every day. |
| `schedule[].from` | `HH:MM`, 24 h, in `timezone`. |
| `schedule[].rotation` | Name of a rotation, or `null` for the operator's normal `LayerVoting.cfg`. |
| `rotations.<name>.steps` | At least one step; after the last one it starts over with the first. |
| `rotations.<name>.noRepeat` | Optional. `map` and `layer`: number of rounds, 0 or missing = off. |
| `rotations.<name>.exclude` | Optional. `Faction`, `Faction+Unit` or `+Unit`; applies to both teams. |
| `rotations.<name>.afterSeed` | Optional. One step in the same format as in `steps`, on offer after a seed round. |
| step `layers` | 1–6 entries in the syntax `/nextvote` already writes: `Layer` or `Layer\|Team1\|Team2`. |
| step `maps` + `modes` | Map names (`mapName`) and game modes (`gamemode`) as in the layer source; case, spaces and apostrophes do not matter. |

A step has either `layers` or `maps` with `modes`, never both.

**Validation.** The file is accepted or rejected as a whole. Rejected are: invalid JSON, unknown keys (typos), unknown
time zone, two entries for the same day and time, an unknown rotation name, unknown layers, maps, modes, factions or
units, a map without any layer in the step's modes, and negative or fractional `noRepeat` values. All problems go to
the Discord channel in one message, once per file version. **[call]**

**Reload.** Changes to the file take effect within about a minute, no SquadJS restart needed. The channel gets a short
confirmation. If the new version is invalid or the file is unreadable, the last valid version stays in force, also
after a SquadJS restart (it is kept in the state row). Without any valid version there is no rotation, and the channel
is told. **[call]**

## Behaviour

### Which rotation is active

- A schedule entry applies until the next one starts, also across midnight and the weekend. Since the week repeats,
  there is always an entry in force; gaps are made with `"rotation": null`. **[call]**
- **Every time an entry starts, its rotation begins at step 1. [decided]** This holds for each entry, even if the
  previous entry used the same rotation. A SquadJS restart is not a start: within the same time window the rotation
  continues at the same step.
- What counts is the time of the vote, not of the round start **[call]**: when an entry starts in the middle of a
  round, the list on the server is replaced within about a minute. While a vote is running (round end until the next
  round starts) nothing is changed; the switch follows as soon as the new round has started.

### How a step becomes a list

- `layers`: exactly as written. Repeat blocks never touch these steps. **[call]**
- `maps` + `modes`: for each map one of the allowed modes that the map has, then one layer of that mode, both at
  random. The picker's rules on what is offered apply (no training, Fireteam or tutorial layers). If more than six
  maps remain, six are drawn. **[call]**
- `noRepeat.map: N` leaves out maps played in the last N rounds, `noRepeat.layer: N` the same for layers. The round in
  progress counts as the first of the N. Every round counts, seed rounds and admin-set layers too. **[call]**
- If fewer than two maps remain, those not played for the longest time come back until there are two (or all, if the
  step has only one). **[call]**
- A list is drawn once per step and then kept: it survives a SquadJS restart and stays the same while the step waits.
  It is drawn again only if an entry starts, the step itself was edited, or a round without a vote on this step (e.g.
  a layer from AfterSeedLayer) played something that `noRepeat` now blocks. In the last case the repeat block wins,
  because it is in the file and the draw is not; the new list is posted. **[call]**

### After a seed round

- While a round on a `Seed` layer runs, `LayerVoting.cfg` holds the `afterSeed` list of the active rotation instead of
  the waiting step. The players vote on it as on any other list. **[call]**
- It does not count as a step: the rotation goes on afterwards with the step that was waiting, so a day that starts
  with seeding runs seed → `afterSeed` vote → step 1. **[call]**
- It is per rotation, so it can differ by weekday and time. Without `afterSeed` the waiting step is on offer. **[call]**
- Everything else is as for a step: drawing, `noRepeat` for `maps` + `modes`, `exclude`, override by `/nextvote set`.
  The list is kept until a vote on it was won by one of its layers, then it is drawn anew for the next seed round.
- If too few players are on at the end of the seed round (`LowPlayerCountThreshold`), Squad votes from the low players
  file as before, usually on another seed layer.
- It replaces the AfterSeedLayer plugin, which fixes one layer without a vote. If both run and AfterSeedLayer fixes a
  layer, there is no vote and `afterSeed` has no effect. **[call]**

### When a step is done

A step is done when its list was live on the server at a round end the plugin saw **and** the next round runs on one of
its layers. Only then does the rotation move on. When in doubt the step stays: voting on a step twice is better than
skipping one that was predefined. **[call]**

| Situation | Step |
|---|---|
| Vote on the step's list | done |
| Admin or AfterSeedLayer fixed another next layer, no vote | stays |
| Vote with a list from `/nextvote set` | stays |
| Vote from the low players or night file | stays |
| Vote on the `afterSeed` list | stays |
| Game server restart, `AdminChangeLayer` | stays |
| List did not reach the server in time (SFTP/RCON down) | stays |
| SquadJS was offline at round end | stays |

The round end is stored, so a SquadJS restart during the vote does not lose it: on start the plugin checks the running
round against the list as usual.

### When the file is edited during a rotation

- The step number stays. If that step no longer exists, the rotation starts over at step 1. **[call]**
- If the file is edited during a vote, the step behind the one that was voted on comes next, wherever that is now. If the
  one voted on was removed, the step that took its place comes next. **[call]**
- If the entry in force gets another time or rotation, that counts as a start: step 1. **[call]**
- The confirmation in the channel names the step the rotation is at now, e.g. `evening, step 2/5`.

### Round history

The round history for `noRepeat` is kept in the state row. Rounds that SquadJS missed completely are missing there.
The map name of a round comes from the layer source; if that was down, the name is added once it is back, and a list
that was drawn without it is drawn again.

### What is written where

| File | Manual list active | Rotation active | Neither |
|---|---|---|---|
| `LayerVoting.cfg` | manual list | list of the step; in a seed round the `afterSeed` list | operator's version |
| `LayerVotingLowPlayers.cfg`, `LayerVotingNight.cfg` | manual list | operator's version | operator's version |
| `ExcludedFactions.cfg` | rotation's `exclude`, if any | operator's version + `exclude` | operator's version |

- The rotation leaves the low players and night files alone, so the seed pool keeps working. **[call]**
- `ExcludedFactions.cfg` is looked for in the folder of `layerVotingPath`. The operator's lines stay, the plugin adds
  its own as a block between two comment lines (no marker in the first line; edits outside the block are the operator's). An active rotation's `exclude` stays in force during a manual list. **[call]**
- All existing guarantees apply to this file too: backup before the first write, marker line, read-back check,
  roll-back of all files if one fails, one reload for all, retry every 60 s, hand edits become the new backup. Two
  differences: an empty `ExcludedFactions.cfg` is a valid operator version, not a failed write; and if the file is
  missing while a rotation wants to exclude something, the channel is told, and the rest of the rotation runs on.
- The change from one step to the next is one write and one reload, not "restore the default, then write again".

### Commands and messages

- `/nextvote set` overrides exactly one vote. Afterwards the rotation goes on with the step that was waiting.
- `/nextvote reset` drops the manual list. With an active rotation the step's list comes back, not the default list;
  the message says which.
- `/nextvote status` also shows the rotation, the step (`2/4`), its list, the exclusions and the next schedule change.
- When a new list goes live, the channel gets one message, e.g. `Next vote (evening, step 2/4):` or
  `Next vote (evening, after seed):` plus the list.

### When things fail

- **SquadJS or the plugin stops:** the last written list and exclusions stay on the server until it runs again. To
  remove the plugin for good, first clear `rotationPath` and restart once; this restores the operator's files. The
  README says so.
- **Layer source unreachable at start:** a stored list stays in force for its vote. After that, or without one, the
  default list applies until the source answers; the channel is told both times.

## To be tested on a real server

**[decided 2026-12-22]** `exclude` is built without waiting for this test, on the assumption that steps 1 to 3 work.
If one fails on the live server, the consequences below apply.

The wiki does not say whether `AdminReloadServerConfig` re-reads `ExcludedFactions.cfg`; a hosting guide recommends a
restart. On a test server, in the middle of a round in which CAF plays:

1. Add `CAF` to `ExcludedFactions.cfg`, send `AdminReloadServerConfig`. Does the round go on undisturbed, can players
   still join CAF?
2. Does the faction vote at the end of the round leave out CAF?
3. Remove the line, reload. Is CAF on offer again?

- **1 fails, 2 works:** write `ExcludedFactions.cfg` at round end instead; the end screen (`TimeBeforeVote`) leaves
  time for it.
- **2 fails:** the file cannot be used without a restart. Then stop and ask the operator. The only alternative is one
  exclusion per team, written behind each layer.

Everything else does not depend on this.

## Requirements and known limits (README)

- Excluded factions are blocked for `AdminSetNextLayer` as well. A layer from AfterSeedLayer that uses one will not
  run.
- With `NightTime` set, Squad votes from the night file during those hours and the rotation waits. Use the schedule
  instead.
- **`FirstLayer` in `VoteConfig.cfg` must be set**, best to a seed layer. If it is empty, the game server starts on the
  first line of `LayerVoting.cfg`, and with a rotation that is a layer of the current step: an empty server would come
  up on a full-size layer, and the `afterSeed` vote would never come.
- Turn off the AfterSeedLayer plugin when `afterSeed` is used.
- `LayerOptionsNumber` must be 6 so that no list is cut. `UniqueMap=false` is needed if a step has two layers of one
  map. Squad's own `MapSkipRounds`/`LayerSkipRounds` should not get in the way: per the wiki, Squad fills up with
  blocked options when there are too few.

## Approaches considered

1. **The plugin draws, Squad only shows the list. Picked by the operator. [decided]** The plugin keeps the history,
   applies the blocks and writes a finished list of up to six layers. Blocks work for small steps too, can differ per
   rotation and survive restarts, and Discord can show the list in advance. Cost: own code for drawing and history.
2. **Squad draws.** The plugin writes every matching layer and sets the `…SkipRounds` values in `VoteConfig.cfg`. Less
   code, but with three maps and six slots Squad would fill up with blocked maps, the list is unknown in advance, and
   one more file needs backup and restore.

## Left to the builder

- Structure of the state row and of the code. The table under "What is written where" suggests one function that says
  what each file should contain, used by the existing sync, instead of a second write path next to it.
- How schedule changes and file changes are noticed; a check once a minute is enough.
- Wording of messages, order of validation.
- Tests go into the existing `node --test` harness, with a controllable clock and random source. Existing tests keep
  passing; without `rotationPath` nothing changes.
- No new dependencies: `Intl.DateTimeFormat` covers time zones.
