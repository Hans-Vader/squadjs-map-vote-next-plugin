# Rotation editor in Discord – design

Date: 2026-12-22 · Status: approved by the operator on 2026-12-22

Markers: **[decided]** = the server operator said so. **[call]** = chosen by the author, open to correction.

## Intent

The vote rotation (`2026-12-22-vote-rotation-design.md`) is defined in one JSON file. Today that file can only be
edited on the machine SquadJS runs on. The operator wants to maintain all of it conveniently in Discord, and still be
able to edit the file by hand. **[decided]**

The guiding principle stays: people must be able to rely on what was predefined actually taking place. **[decided]**
For the editor that means: nothing changes before *Save*, *Save shows what will change*, and nobody's work is
overwritten unnoticed.

## Goals

- `/rotation edit`: a private click-through editor for everything the file can hold. No JSON. **[decided]**
- `/rotation download` and `/rotation upload`: the file itself, for big changes and as a backup. **[decided]**
- The JSON file stays the only source; editing it by hand keeps working. **[decided]**
- Before anything is written it is checked with the same rules as the file. **[decided]**
- The channel learns who changed what. **[decided]**
- If the file was changed meanwhile, the editor warns instead of overwriting. **[decided]**

## Non-goals

- Controlling the running rotation: jumping to a step, skipping, pausing for a while. A pause that is planned is a
  schedule entry with *Pause*. **[call]**
- Renaming or copying a rotation: download, edit, upload. **[call]**
- Changing plugin options (`rotationPath`, channel, roles) or Squad's own files.
- A history of versions beyond what is posted in the channel.

## Anti-goals

- A click by mistake changes what is up for vote.
- Someone's hand edit or another admin's work disappears.
- A file saved by the editor is hard to read or edit by hand afterwards.

## Commands

A new command `/rotation`, answered only in `channelID`, for the same roles as `/nextvote` (`adminRoleIDs`). **[call]**
It is registered next to `/nextvote` if `rotationPath` is set. Several SquadJS instances can share one bot, so an
instance without `rotationPath` may still be asked; it answers `No rotation here: the option rotationPath is empty.`

| Command | Effect |
|---|---|
| `/rotation edit` | Opens the editor on a draft of the current file |
| `/rotation download` | Sends the file privately. If the file on disk is rejected, also the errors and the version in force |
| `/rotation upload file:` | Checks the file, then shows the *Save* screen for it |

`/nextvote status` stays the place to see what is running.

## The draft

- One draft per admin, in memory only, like the draft of `/nextvote set`. It expires 60 minutes after the last click
  **[call]** and with a SquadJS restart. It is independent of the draft of `/nextvote set`; both can be open.
- Discord drops private messages when the admin restarts Discord. So `/rotation edit` continues an open draft and says
  so: `Your draft from 14:05. Cancel starts over from the file.` (on a screen without that button: `Cancel on the first
  screen starts …`). The older message then counts as expired. `/rotation upload` refuses while there is a draft with
  unsaved changes or with a screen other than the overview open, and points to `/rotation edit`. **[call]**
- A draft carries two references: the **text on the disk** when it was opened, which decides at *Save* whether someone
  else changed the file and which the difference is shown against, and the **version in force**, which the difference is
  shown against if the file on the disk is not valid. The two differ during a vote and for up to a minute after an edit
  by hand; what the channel is told is always what was changed in the file.
- What it starts from:

| State of the file | The editor |
|---|---|
| valid | opens on it |
| rejected, or missing although a rotation is in force | opens on the last valid version and says in the first line: `The file on the disk has errors and is not in use. Saving replaces it.` or `The file is missing. Saving creates it again.` *Save* is then possible without changes. **[call]** |
| missing, never had a valid version | opens empty, with the time zone of the machine. *Save* creates the file. **[call]** |
| rejected, never had a valid version | does not open; lists the errors and points to `download` and `upload` |
| cannot be checked, because a layer source was not loaded yet and the file has layers, maps or factions nobody knows | does not open: `A layer source is unreachable, the file cannot be checked. Try again in a few minutes.` A file that may be fine is never called broken. **[call]** |
| no layers loaded at all | does not open, same message as `/nextvote set` |

- If the file is valid but a source is missing, the editor opens and the overview says that the layers of that source
  cannot be picked. Loaded sources stay in memory, so nothing gets lost during editing.
- The editor can be used while a vote is running. A saved change then applies after the vote, as with a hand edit.

## Screens

Every screen is the same private message, updated in place. Discord allows five rows per message and 25 options per
menu. Vanilla Squad stays below that (11 maps per size, 17 factions, 8 modes); with the supermod source there are 30
medium maps and 75 factions. Such menus get pages: a button `[More maps]` or `[More factions]` appears only when it is
needed, and choices on other pages stay. That includes the layer screen shared with `/nextvote set`, and the menus of
schedule entries, rotations and steps, so their number is not limited. **[call]** `[ ]` is a button, `▾` a menu.

**Overview**

```
Rotation – draft (unsaved changes)            time zone Europe/Berlin
Schedule
  mon-fri 10:00 → day
  mon-fri 16:00 → evening   ◀ now, step 2/3
  daily 02:00 → pause
Rotations
  day (2 steps), evening (3 steps, after seed, 3 exclusions)
❌ Cannot be saved yet:
  • rotations.weekend.steps: must be a list with at least one step
[Schedule] [Rotations] [Time zone] [Save] [Cancel]
```

The draft is checked after every change. While there are errors they are listed here and *Save* is disabled. *Save* is
also disabled without changes, unless the file on the disk is broken or missing.

**Schedule:** the entries, `▾ Entry to change`, `[Add entry] [Back]`.

**Schedule entry**

```
▾ Days (several)      ▾ Rotation, or Pause (default list)
▾ Hour                ▾ Minute (steps of 5)
[Done] [Remove] [Back]
```

- All seven days = the key `days` is left out. Days are written back as ranges (`mon-fri`, `sat,sun`).
- A minute from the file that is not a multiple of five is offered as well, so opening an entry never changes it.
- *Done* takes the entry into the draft, *Back* drops the changes to it. The same goes for all screens with *Done*.

**Rotations:** the names, `▾ Rotation to change`, `[Add rotation] [Back]`. *Add* asks for the name in an input window
(1–40 characters, not used yet).

**Rotation**

```
evening   (in the schedule: mon-fri 16:00, sat,sun 10:00)
Excluded: MEI, CAF+Armored, +AirAssault
No repeat: map 4 rounds, layer 10 rounds
After seed: Gorodok_RAAS_v1, Fallujah_AAS_v1
1. Mestia, Kokan, Harju · AAS, RAAS, Invasion
2. Narva_RAAS_v1, Harju_RAAS_v1|RGF+Armored|+Mechanized
▾ Step to change
[Add step] [After seed] [Exclusions] [No repeat]
[Delete rotation] [Back]
```

*Delete rotation* asks first. If the schedule still uses the rotation, it is refused and the entries are named.

**Step** (also used for *After seed*)

- A new step first asks: `[Fixed layers] [Maps and modes]`.
- An existing one shows its content and `[Edit] [Up] [Down] [Remove] [Back]`; *After seed* has no *Up* and *Down*.
  Changing the kind means: remove and add.
- **Fixed layers:** the list, layer and exclusion screens of `/nextvote set`, with *Done* instead of *Set*. One to six
  layers.
- **Maps and modes:** one menu with several choices per map size, one for the modes, `[Done] [Back]`.

**Exclusions:** the rules, `▾ Faction` (with *All factions*), `▾ Unit` (with *Whole faction*), `▾ Remove a rule`,
`[Add] [Back]`.

**No repeat** and **Time zone** are input windows with the current values. A wrong value is reported and nothing is
taken over.

## Save

*Save* does not write yet. It shows the difference in plain words, one line per schedule entry, step or setting:

```
Save these changes?
- evening, step 2: Narva_RAAS_v1, Harju_RAAS_v1
+ evening, step 2: Narva_RAAS_v1, Harju_RAAS_v1, Mutaha_AAS_v1
+ schedule: sun 20:00 → day
Next vote: evening, step 2/3 – its list changes.
[Save now] [Back]
```

- The last line says what the next vote will be after saving. It comes from a trial run on a copy of the state, by the
  code that later does it for real, and is never cut off. **[call]**

| Situation | Line |
|---|---|
| the step's list stays | `evening, step 2/3 – no change.` |
| fixed list changed | `evening, step 2/3 – its list changes.` |
| step with maps and modes changed | `evening, step 2/3 – a new list is drawn.` |
| running schedule entry changed | `evening starts at step 1.` |
| a seed round is running | the same for `after seed` |
| a pause begins | `the default list, the rotation pauses.` |
| an admin list is active | `the list of <name>, no change. Then: …` |
| a vote is running | the line, plus `Applies after this vote.` |
| exclusions in force change | a line of its own: `Exclusions change right away, also for an admin's list.` |

- After an upload the same screen appears, with `[Save now] [Open in the editor] [Cancel]`.

*Save now*, in this order:

1. Check the draft once more against the current layers.
2. Read the file. If its text is not the one the draft started from, write nothing:
   `The file was changed since you opened it.` with the differences between the file and the draft (or its errors, if it
   is broken now) and
   `[Save anyway] [Download my draft] [Back]`. *Save anyway* applies to exactly the version just shown; if the file
   changes once more, the question comes again. **[call]**
3. Write the file and read it back. If that fails (no permission, disk full), the error is shown, the draft stays and
   can be downloaded.
4. Post in the channel: `📝 <name> changed the rotation:` with the same difference, and the **previous** file attached,
   so any change can be undone with `/rotation upload`. If that file was not valid, the version that was in force is
   attached as well. **[call]**
5. Put it into force right away instead of within a minute, by the same path as a hand edit. The usual messages
   (`Rotation file loaded`, `Next vote`) follow.

## The written file

The editor writes the file in the style of the README example: two spaces, one line per schedule entry and per step.
The formatting of a hand-made file is not kept, its content and the order of entries are. An uploaded file is written
exactly as uploaded, unless it was opened in the editor. **[call]**

## Upload and download

- Upload accepts one file up to 32 KB **[call]**; the text also has to fit into the plugin's database row.
- An invalid file is refused with the full list of errors; nothing is written and no draft is kept.
- Download sends the file on the disk unchanged, as `rotation.json`. If it is rejected, the errors and the version in
  force come with it; if it is missing, only the version in force.

## Mistakes and failures

- Expired or foreign editor message: `This editor expired, run /rotation edit again.`
- Double clicks: a click while the previous one is being worked on is refused, as in `/nextvote set`.
- SquadJS restarts: the draft is gone, the file is untouched.
- Texts longer than Discord's 2000 characters are cut at a line with `… n more`. A difference that is cut is attached in
  full, on the *Save* screen and in the channel.

## Approaches considered

1. **Click-through editor plus download/upload. Picked by the operator. [decided]** Everything visible in one place, no
   JSON, and big changes stay possible. Cost: by far the most screens.
2. Download/upload only. Quick to build, but editing still means JSON.
3. One command per action with suggestions. Many commands, and one never sees the whole.

## Left to the builder

- Structure of the code. Views and draft changes should be functions without I/O like the ones of `/nextvote set`, so
  they can be tested without Discord. A new file has to end in `.mjs`, and the README then lists it for installation.
- Reusing the screens of `/nextvote set` must not change that command.
- Wording, button colours, order of rows.
- Tests go into the existing `node --test` harness; existing tests keep passing. Without `rotationPath` nothing
  changes.
- No new dependencies; no Discord feature beyond discord.js 14.17, which the README already requires.
