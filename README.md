# MapVoteNext – SquadJS plugin

Admins pick in a Discord channel which layers the **next** map vote offers. The plugin writes `LayerVoting.cfg` on
the game server (and `LayerVotingLowPlayers.cfg` / `LayerVotingNight.cfg` next to it, if present), sends
`AdminReloadServerConfig` via RCON and, after the vote, puts back the files that were active before. State lives in the database. After a crash of SquadJS or the game server, the plugin restores the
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
    The plugin writes the list to every one of these files that exists, so it does not matter which one is active.
- **A normal `LayerVoting.cfg`** on the server. It is backed up on first start and serves as the default list.
- **`LayerVotingLowPlayers.cfg` / `LayerVotingNight.cfg`:** Squad votes from these instead of `LayerVoting.cfg` while
  few players are on or at night. The plugin looks for them in the folder of `layerVotingPath`; each one it finds gets
  the list too and is backed up and restored like `LayerVoting.cfg`. A missing one is skipped and never created; if
  you delete one, its backup is dropped too. An empty one that was never backed up counts as a placeholder and is
  left alone.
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

Copy `map-vote-next.js` to `squad-server/plugins/` and add it to `config.json`:

```json
{
  "plugin": "MapVoteNext",
  "enabled": true,
  "discordClient": "discord",
  "database": "sqlite",
  "channelID": "123456789012345678",
  "adminRoleIDs": ["123456789012345678"],
  "layerVotingPath": "/SquadGame/ServerConfig/LayerVoting.cfg",
  "layerSources": ["https://raw.githubusercontent.com/fantinodavide/SquadLayerList/main/layers.json"]
}
```

| Option | Required | Default | Meaning |
|---|---|---|---|
| `discordClient` | yes | `discord` | Discord connector |
| `database` | yes | `sqlite` | Sequelize connector for the state (table `MapVoteNext_State`) |
| `channelID` | yes | – | Channel for `/nextvote` and all messages |
| `adminRoleIDs` | yes | – | Roles allowed to use `/nextvote` |
| `layerVotingPath` | yes | – | Path to `LayerVoting.cfg` as the transport sees it: local for `tail`, on the SFTP/FTP server otherwise. `LayerVotingLowPlayers.cfg` and `LayerVotingNight.cfg` are looked for in the same folder |
| `layerSources` | no | SquadLayerList `main` | `layers.json` URLs; on duplicate `rawName` the first source wins (e.g. add `…/SquadLayerList/main/mods/supermod/layers.json`) |

Layer sources must use the SquadLayerList format: `Maps[]` with `rawName` and `factions[]` with `factionId` and
`availableOnTeams`. The plugin skips entries without these fields; factions without a team count for no team.
Units come from `types` plus `CombinedArms` when `defaultUnit` is a CombinedArms unit.

Sources are loaded once at startup and kept in memory. A source that failed is retried at most every 60 s on the
next `/nextvote set` (in the background, unless no source loaded at all). At most 10 sources are used; duplicates
are dropped. A source larger than 32 MB is rejected.

## Commands

- `/nextvote set` – opens a picker, visible only to you, for the list of the next vote (up to 6 layers; the vote
  shows at most `LayerOptionsNumber`, 2–6, from `VoteConfig.cfg`). Nothing is written until you press **Set**.
  - **List:** the draft with *Add layer*, *Add with exclusions*, *Remove layer*, *Set* and *Cancel*. If a list is
    active, the draft starts with it, so you can change one layer without picking the others again.
  - **Remove layer:** pick the layer from a menu, then confirm with *Yes, remove* (*No* goes back to the list). This
    only changes the draft; the server gets it with *Set*. To drop the whole list use `/nextvote reset`.
  - **Add, screen 1:** maps in three menus by size – Small (< 3 km), Medium (3–4.5 km), Large (≥ 4.5 km); a
    map's size is its largest layer – then the layer of that map (e.g. `RAAS v1`). Training, Fireteam, Jensen's
    Range and Tutorial layers are not offered. *Add layer* takes the layer as is with *Add*, without screen 2;
    *Add with exclusions* goes on with *Next*.
  - **Add with exclusions, screen 2:** per team a faction menu (*No exclusion*, *All factions*, or a
    faction) and a unit menu. A faction alone excludes it (`CAF`), a faction with a unit excludes only that unit
    (`CAF+Armored`), *All factions* with a unit excludes that unit for every faction of the team (`+Armored`).
    Squad's file only knows exclusions, so this cannot force a faction or unit. Exclude for both teams or neither:
    an exclusion for one team alone is not supported.

  The plugin writes `Layer` or `Layer|Team1|Team2` (e.g. `Gorodok_RAAS_v1|RGF+Armored|+Mechanized`) and checks every
  entry against the layer source again on Set. A draft lives in memory: it expires 10 minutes after the last click
  and does not survive a SquadJS restart. Running `set` again starts a new draft; older picker messages stop working.
- `/nextvote status` – phase, active list, backup, last sync.
- `/nextvote reset` – discards the list and restores the default list. Works during the vote too.

Errors are visible only to the caller. Success messages and status are visible to the whole channel.

## Behaviour

Everything below about `LayerVoting.cfg` applies to each of these files that exists; all files get the same list and one reload.

- **A list applies to exactly one vote.** Afterwards (when the next round starts) the plugin writes the backed-up
  `LayerVoting.cfg` back byte for byte.
- **Backup:** Every `LayerVoting.cfg` the plugin reads that it did not write becomes the new backup, i.e. on first
  start and right before every `set`. Files written by the plugin start with the line
  `// MapVoteNext: written by SquadJS plugin, restored after the next vote`. An empty file or a truncated copy
  (aborted write) never becomes the backup; it gets rewritten. A file that is the start of the backup counts as
  truncated only after a failed write; otherwise you deleted lines at the end and that becomes the backup.
- **Every write is verified:** The plugin reads the file back and compares it. With SFTP an upload can end
  "successfully" even though the server rejected it halfway (quota, full disk). If the file differs, the plugin
  writes back the previous version, sends no reload and retries every 60 s.
- **If the operator edits the file by hand while a list is active,** their version becomes the backup. So after the
  vote their latest version comes back.
- **Without an active list the plugin does not touch the file.**
- **Lock:** Between round end and the start of the next round the vote runs, and `set` is locked. The lock lifts by
  itself at most 10 minutes after round end. If SquadJS missed the round start, the plugin then checks every 60 s
  whether the next round is running and brings the default list back as soon as it is.
- **Database unreadable on start:** The plugin reports this in the channel, locks `set` and `reset` and retries
  every 60 s. That way it never overwrites the stored backup with an empty state.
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
