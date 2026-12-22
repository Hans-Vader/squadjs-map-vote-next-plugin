# MapVoteNext – SquadJS plugin

> [!WARNING]
> **Work in progress.** This plugin is still being developed and tested. Options, commands and the format of the
> rotation file may change, and there may be bugs. Try it on a test server first and keep a copy of your server config.

Decides which layers the map vote offers, in two ways:

- **Next vote:** admins pick the layers for the next vote in a Discord channel.
- **[Rotation](#rotation)** (optional): a file defines in advance what is up for vote, round after round, by weekday
  and time.

The plugin writes `LayerVoting.cfg` on the game server (for an admin's list also `LayerVotingLowPlayers.cfg` /
`LayerVotingNight.cfg` next to it, if present), sends `AdminReloadServerConfig` via RCON and puts back the files that
were active before. State lives in the database. After a crash of SquadJS or the game server, the plugin restores the
right state.

Based on the proof of concept [BudMuecke/POCMapvoteNEXT](https://github.com/BudMuecke/POCMapvoteNEXT).

## Requirements

- **`Server.cfg`:**
  - `MapRotationMode=LayerList_Vote`: the end-of-match vote draws its options from `LayerVoting.cfg`.
  - `UseVoteLayer=true`: without it there is no layer vote.
  - `TimeBeforeVote` (end screen) + `LayerVoteDuration` + `TeamVote_Duration` (both in `VoteConfig.cfg`) well below
    10 minutes: the `set` lock lifts by itself 10 minutes after round end.
- **`VoteConfig.cfg`:** Squad filters the list before it shows the vote. Each of these settings can drop layers the
  admins picked:
  - `LayerOptionsNumber=6`: the vote shows at most this many options (2–6). With a lower value, Squad shows only
    part of a longer list.
  - `GameModeChoices` all `0` (unlimited). A limit drops layers of that game mode once it is reached.
  - Only if you put two layers of one map on the list: `UniqueMap=false`, otherwise Squad may merge them into one
    option with a random game mode.
  - `CanRegenerateLayerList=false`: a regenerated list could replace the chosen options.
  - `LowPlayerCountThreshold` and `NightTime` switch the vote to `LayerVotingLowPlayers.cfg` / `LayerVotingNight.cfg`.
    The plugin writes an admin's list to every one of these files that exists, so it does not matter which one is
    active. The rotation only writes `LayerVoting.cfg`.
- **A normal `LayerVoting.cfg`** on the server. It is backed up on first start and serves as the default list.
- **`LayerVotingLowPlayers.cfg` / `LayerVotingNight.cfg`:** Squad votes from these instead of `LayerVoting.cfg` while
  few players are on or at night. The plugin looks for them in the folder of `layerVotingPath`; each one it finds gets
  the list too and is backed up and restored like `LayerVoting.cfg`. A missing one is skipped and never created; if
  you delete one, its backup is dropped too. An empty one counts as switched off and is left alone.
- **Discord bot** invited with the `applications.commands` scope (in addition to `bot`). Without this scope
  `/nextvote` does not show up.
- **SquadJS** (current `master`, Node ≥ 20, discord.js ≥ 14.17) with a `sequelize` connector (e.g. `sqlite`) and the
  `discord` connector. With older discord.js, error replies would be visible to the whole channel.
- **File access:** The plugin writes the same way SquadJS reads the logs: `logReaderMode` `tail` (local), `sftp` or
  `ftp` in the **server block** of the SquadJS config. Credentials live only there, never in the plugin options:
  SquadJS regularly sends plugin options to the SquadJS API.
  With `sftp`/`ftp`, `layerVotingPath` is the path the SFTP/FTP login sees (same root as `logDir`), not a path inside
  the SquadJS container, even if the folder is also mounted there.

## Installation

Copy **all three** files, `map-vote-next.js`, `map-vote-next-rotation.mjs` and `map-vote-next-screens.mjs`, to
`squad-server/plugins/`, also when you update. Do not rename the `.mjs` files: SquadJS loads every `.js` file in that
folder as a plugin and would crash on them. Then add the plugin to `config.json`:

```json
{
  "plugin": "MapVoteNext",
  "enabled": true,
  "discordClient": "discord",
  "database": "sqlite",
  "channelID": "123456789012345678",
  "adminRoleIDs": ["123456789012345678"],
  "layerVotingPath": "/SquadGame/ServerConfig/LayerVoting.cfg",
  "layerSources": ["https://raw.githubusercontent.com/fantinodavide/SquadLayerList/main/layers.json"],
  "rotationPath": "/home/squadjs/rotation.json"
}
```

`rotationPath` switches the [rotation](#rotation) on; leave it out if you only want `/nextvote`. The file does not have to
exist yet, `/rotation edit` creates it, but its folder must exist and SquadJS must be allowed to write there. Restart
SquadJS after changing the options.

| Option | Required | Default | Meaning |
|---|---|---|---|
| `discordClient` | yes | `discord` | Discord connector |
| `database` | yes | `sqlite` | Sequelize connector for the state (table `MapVoteNext_State`) |
| `channelID` | yes | – | Channel for `/nextvote`, `/rotation` and all messages |
| `adminRoleIDs` | yes | – | Roles allowed to use `/nextvote` and `/rotation` |
| `layerVotingPath` | yes | – | Path to `LayerVoting.cfg` as the transport sees it: local for `tail`, on the SFTP/FTP server otherwise. `LayerVotingLowPlayers.cfg` and `LayerVotingNight.cfg` are looked for in the same folder |
| `layerSources` | no | SquadLayerList `main` | `layers.json` URLs; on duplicate `rawName` the first source wins (e.g. add `…/SquadLayerList/main/mods/supermod/layers.json`) |
| `rotationPath` | no | – | Path of the [rotation](#rotation) file on the machine SquadJS runs on (inside the container, if there is one). Not on the game server, whatever `logReaderMode` says. Empty: no rotation and no `/rotation` commands |

Layer sources must use the SquadLayerList format: `Maps[]` with `rawName` and `factions[]` with `factionId` and
`availableOnTeams`. The plugin skips entries without these fields; factions without a team count for no team.
Units come from `types` plus `CombinedArms` or `AmphibiousAssault` when `defaultUnit` is such a unit.

Sources are loaded once at startup and kept in memory. A source that failed is retried at most every 60 s: on the next
`/nextvote set` or `/rotation` command, and with a [rotation](#rotation) also on its own about every minute. This
happens in the background, unless no source loaded at all. At most 10 sources are used; duplicates are dropped. A
source larger than 32 MB is rejected.

## Commands

- `/nextvote set` – opens a picker, visible only to you, for the list of the next vote (up to 6 layers; the vote
  shows at most `LayerOptionsNumber`, 2–6, from `VoteConfig.cfg`). Nothing is written until you press **Set**.
  - **List:** the draft with *Add layer*, *Add with exclusions*, *Remove layer*, *Set* and *Cancel*. If a list is
    active, the draft starts with it, so you can change one layer without picking the others again.
  - **Remove layer:** pick the layer from a menu, then confirm with *Yes, remove* (*No* goes back to the list). This
    only changes the draft; the server gets it with *Set*. To drop the whole list use `/nextvote reset`.
  - **Add, screen 1:** maps in three menus by size – Small (< 3 km), Medium (3–4.5 km), Large (≥ 4.5 km); a
    map's size is its largest layer – then the layer of that map (e.g. `RAAS v1`). Training, Fireteam, Jensen's
    Range, Tutorial and Automation (developer test) layers are not offered. With more than 25 maps of one size,
    *More maps* shows the next ones. *Add layer* takes the layer as is with *Add*, without screen 2;
    *Add with exclusions* goes on with *Next*.
  - **Add with exclusions, screen 2:** per team a faction menu (*No exclusion*, *All factions*, or a
    faction) and a unit menu. A faction alone excludes it (`CAF`), a faction with a unit excludes only that unit
    (`CAF+Armored`), *All factions* with a unit excludes that unit for every faction of the team (`+Armored`).
    With more than 23 factions, *More factions* shows the next ones.
    Squad's file only knows exclusions, so this cannot force a faction or unit. Exclude for both teams or neither:
    an exclusion for one team alone is not supported.

  The plugin writes `Layer` or `Layer|Team1|Team2` (e.g. `Gorodok_RAAS_v1|RGF+Armored|+Mechanized`) and checks every
  entry against the layer source again on Set. A draft lives in memory: it expires 10 minutes after the last click
  and does not survive a SquadJS restart. Running `set` again starts a new draft; older picker messages stop working.
- `/nextvote status` – phase, active list, backup, last sync; with a rotation also its step, list and next change.
- `/nextvote reset` – discards the list and restores the default list, or the rotation's list if one is running. Works
  during the vote too.
- `/rotation edit`, `download`, `upload` – only with `rotationPath`, see [Editing in Discord](#editing-in-discord).

Errors are visible only to the caller. Success messages and status are visible to the whole channel.

## Rotation

Squad itself offers either a fixed rotation without a vote or a vote without an order:

![Squad's two modes. Fixed rotation: the server plays LayerRotation.cfg in order, players do not vote. Layer vote: up to 6 layers from a pool are up for vote. Neither way lets you decide which layers are up for vote in which round.](docs/images/squad-modes.png)

The rotation combines both, a fixed order with a vote on every step:

![Six limits in Squad and what MapVoteNext offers instead, for order, time, the vote after seeding, repeats, factions and editing.](docs/images/rotation-overview.png)

A JSON file says what is up for vote. A **schedule** picks a **rotation** by weekday and time; a rotation is a list of
**steps**, and each step is one vote. Set `rotationPath` to the file and edit it by hand or
[in Discord](#editing-in-discord):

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
      "exclude": ["MEI", "CAF+Armored", "+AirAssault"],
      "noRepeat": { "map": 4, "layer": 10 },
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
| `timezone` | Required, e.g. `Europe/Berlin`. All times in the file are in this time zone, not in the server's. |
| `schedule[].days` | Days and ranges, comma-separated: `mon-fri`, `sat,sun`, `fri-mon`. Missing: every day. |
| `schedule[].from` | Start, `HH:MM`. The entry applies until the next one starts, also over midnight and the weekend. |
| `schedule[].rotation` | Name of a rotation, or `null` for a pause: the normal `LayerVoting.cfg` applies. |
| `rotations.<name>.steps` | One or more steps. After the last one it starts over. |
| `rotations.<name>.exclude` | Optional. `Faction`, `Faction+Unit` or `+Unit` (that unit for every faction). Not offered to either team while the rotation is in force. |
| `rotations.<name>.noRepeat` | Optional. A map or layer played in the last N rounds (0–50, the running round included) is not offered again. Only for steps with `maps`. |
| `rotations.<name>.afterSeed` | Optional. A step of its own for the vote at the end of a seed round. |
| step: `layers` | 1–6 layers, exactly these are offered. Exclusions as in `/nextvote set`: `Layer\|Team1\|Team2`. |
| step: `maps` + `modes` | One random layer per map in one of the modes, at most six maps. Map names as in the picker (`Al Basrah`); spaces, apostrophes and case do not matter. If `noRepeat` leaves fewer than two maps, those not played for the longest time come back. |

A week can look like this, with as many rotations as you like (an example, not the file above):

![Example week with five rotations: day, evening, an Invasion night on Tuesday, classics on Thursday evening and Saturday midday, weekend from Friday 16:00, and a pause every night from 02:00 to 10:00.](docs/images/rotation-schedule.png)

A rotation can have any number of steps. The file sets what each step offers, the players choose:

![Example rotation with a vote after seeding and twelve steps. The first four votes are shown in detail, each with three layers and the one that was chosen.](docs/images/rotation-steps.png)

When the next schedule entry starts, its rotation takes over at step 1:

![Example Saturday: the rotation classics runs steps 1 to 4, at 14:00 the rotation weekend takes over and begins at step 1.](docs/images/rotation-change.png)

In detail:

- **Each start of a schedule entry begins with step 1.** If an entry starts during a round, the list on the server is
  replaced within a minute; during a vote, right after it.
- **A step is done when players voted on its list** and the next round runs on one of its layers. Otherwise it stays:
  after a layer fixed by an admin, an admin's list, a vote from the low players or night file, a game server restart, or
  if SquadJS was offline at round end, or if the step's list did not reach the server in time. Two cases look like a vote
  on the step if the layer is also on its list: an admin fixed it in the last minute of the round, or it won a vote from
  the low players or night file.
- **After a seed round** the vote is on `afterSeed`; the next one is on the step that was waiting. Without `afterSeed`
  the step is offered right away.
- `/nextvote set` replaces the list for one vote, then the rotation goes on. Its `exclude` also applies to that vote.
- **`exclude`** is written to `ExcludedFactions.cfg` in the folder of `layerVotingPath`, as a block between two
  `// MapVoteNext` lines below your own entries. Yours stay in force, and you can change them at any time: everything
  outside the block is kept, and the plugin takes it over at the next round. When the rotation ends, the block is
  removed. If the server has no such file, it is not created, and the channel is told that the exclusions do not apply.
  If the file cannot be read or written, the lists still go to the server; the channel is told and the plugin retries.
- Squad checks `ExcludedFactions.cfg` for every kind of layer change: `AdminSetNextLayer` and AfterSeedLayer cannot use
  an excluded faction either.
- **Editing the file:** changes apply within about a minute, the channel gets a confirmation. The step number stays,
  unless the time or rotation of the running entry changed. If you add, move or remove steps during a vote, the rotation
  goes on behind the step that was voted on. If you change `noRepeat` and the current list has a layer that is now
  blocked, a new one is drawn. A file with errors is rejected as a whole and all errors
  are listed in the channel; the last valid version stays in force, also after a restart. The file can have up to 32 KB.
- **A layer source is unreachable when SquadJS starts** and the file cannot be checked without it: the list on the
  server stays for its vote, then the default list applies until the source is back. The channel is told.
- At each new round the plugin checks that the rotation's list is still in `LayerVoting.cfg`. If you edited the file
  meanwhile, your version becomes the new backup and the rotation's list is put back.
- Every new list is posted in the channel.
- **Switching it off for good:** clear `rotationPath` and restart SquadJS once *before* you remove the plugin. This
  brings the normal `LayerVoting.cfg` back. If SquadJS is just down, the last list stays on the server.

Requirements, in addition to those above (`VoteConfig.cfg`):

- **Set `FirstLayer`, best to a seed layer.** If it is empty, the game server starts on the first line of
  `LayerVoting.cfg`, which is now a layer of the rotation: an empty server would come up on a full-size layer.
- Leave `LayerOptionsNumber` at 6, so no list is cut.
- Leave `NightTime` empty and use the schedule instead: at night Squad votes from `LayerVotingNight.cfg`, and the
  rotation waits.
- Squad blocks repeated factions and units itself: `FactionSkipRounds`, `FactionSetupSkipRounds`.
- Turn off the AfterSeedLayer plugin if you use `afterSeed`. It fixes the next layer, so there would be no vote.

### Editing in Discord

![The commands /rotation edit, download and upload, and a recreated Save screen that lists the changes and the next vote before anything is written.](docs/images/rotation-editor.png)

Everything the file can hold can be edited in Discord too. The file stays the only source, so both ways can be mixed.
All answers are visible only to you; the channel gets a message when something was saved.

- `/rotation edit` opens a draft of the file: schedule, rotations with their steps, after seed, exclusions, no repeat,
  time zone. Nothing is written until you press **Save now**.
  - The draft is checked after every change with the same rules as the file. As long as there is an error, it is listed
    and *Save* is disabled.
  - **Save** shows first what will change and what the next vote will be. **Save now** writes the file and puts it into
    force right away; if a vote is running, right after it.
  - The channel gets the name, the changes and the previous file as an attachment. To undo a change, send that file back
    with `/rotation upload`. The bot needs the permission *Attach Files* for this.
  - If someone else changed the file meanwhile, by hand or in Discord, you are shown the difference and asked before it
    is overwritten.
  - A draft lives in memory: it expires 60 minutes after the last click and with a SquadJS restart. If Discord loses the
    message, run `/rotation edit` again, it goes on with your draft.
  - If the file has errors or is missing, the editor opens on the last valid version.
  - The editor writes the file in the format shown above. Your own line breaks and spaces are not kept.
- `/rotation download` sends the file; if it was rejected, also the errors and the last valid version.
- `/rotation upload` checks a file and shows the same *Save* screen. It is written exactly as you sent it,
  unless you press *Open in the editor*. A file with errors is refused.

To rename or copy a rotation, download the file, change it and upload it.

## Behaviour

This section is about an admin's list. Everything below about `LayerVoting.cfg` applies to each of these files that
exists; all files get the same list and one reload. Backup, checked writes and retries work the same for the rotation,
and where it says that the default list comes back, a running rotation puts its own list there.

- **An admin's list applies to exactly one vote.** Afterwards (when the next round starts) the plugin writes the backed-up
  `LayerVoting.cfg` back byte for byte.
- **Backup:** Every `LayerVoting.cfg` the plugin reads that it did not write becomes the new backup, i.e. on first
  start and right before every `set`. Files written by the plugin start with the line
  `// MapVoteNext: written by SquadJS plugin, restored after the next vote`. An empty `LayerVoting.cfg` or a truncated
  copy (aborted write) never becomes the backup; it gets rewritten. A file that is the start of the backup counts as
  truncated only after a failed write; otherwise you deleted lines at the end and that becomes the backup.
- **Every write is verified:** The plugin reads the file back and compares it. With SFTP an upload can end
  "successfully" even though the server rejected it halfway (quota, full disk). If the file differs, the plugin
  writes back the previous version, sends no reload and retries every 60 s.
- **If the operator edits the file by hand while a list is active,** their version becomes the backup. So after the
  vote their latest version comes back.
- **Without an active list or rotation the plugin does not touch the file.**
- **Lock:** Between round end and the start of the next round the vote runs, and `set` is locked. The lock lifts by
  itself at most 10 minutes after round end. If SquadJS missed the round start, the plugin then checks every 60 s
  whether the next round is running and brings the default list back as soon as it is.
- **Database unreadable on start:** The plugin reports this in the channel, locks `set` and `reset` and retries
  every 60 s. That way it never overwrites the stored backup with an empty state.
- **Database cannot be written:** Votes and the rotation go on, but `/nextvote set` is refused, changes to
  `ExcludedFactions.cfg` wait, and a SquadJS restart would continue from an older state. The channel is told once, and
  again when saving works.
- **List not applied:** If the file could not be written or reloaded before round end (SFTP/RCON down), the plugin
  retries every 60 s. If it still fails by round end, the list is dropped and the admin who set it is mentioned in
  the channel.
- **Round change without a vote** (game server restart, map change by an admin): The list belongs to a round that no
  longer exists. It is discarded, the default list comes back, and the admin who set it is mentioned.
- **SquadJS restart:** Within the same round the plugin re-applies the list. If a new round has started in the
  meantime, the default list comes back. The plugin recognises the round by the match start time (5 minutes
  tolerance); if that is unknown, a list counts as stale after 2.5 hours.
- **Warning:** If an admin has fixed the next layer, the vote may not happen. `set` and `status` point this out.
  They ask the server with `ShowNextMap`, so mod layers count too; "Next map is not defined" is no warning.

## Multiple servers

Each Squad server gets its own channel and its own `channelID`. If several SquadJS instances share one bot, only the
instance whose channel matches replies. State is kept separately per server `id`, even in a shared database.

## Test

```bash
node --test test/map-vote-next.test.mjs
```

The test needs no SquadJS installation. It loads the plugin with stand-ins for SquadJS, Discord, database and RCON
and checks input, file content, round changes, restart and the Discord command.
