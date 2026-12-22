# Rotation editor in Discord – design

Date: 2026-12-22 · Status: draft, waiting for the operator's approval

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
- Renaming or copying a rotation, and more than 25 schedule entries or steps per rotation: download, edit, upload.
  **[call]**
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
  **[call]** and with a SquadJS restart. A new `/rotation edit` or `upload` replaces the admin's old draft.
- It is independent of the draft of `/nextvote set`; both can be open.
- It remembers the text of the file it started from. That text decides at *Save* whether someone else changed it.
- **No file yet** (`rotationPath` set, nothing there): an empty draft with the time zone of the machine. *Save*
  creates the file. **[call]**
- **File on disk is rejected:** the editor starts from the last valid version and says so in the first line: `The file
  on the disk has errors and is not in use. Saving replaces it.` Without a valid version it does not open: it lists the
  errors and points to `download` and `upload`. **[call]**
- **No layers loaded** (source unreachable): the editor does not open, same message as `/nextvote set`.
- The editor can be used while a vote is running. A saved change then applies after the vote, as with a hand edit.

## Screens

Every screen is the same private message, updated in place. Discord allows five rows per message and 25 options per
menu; vanilla Squad needs at most 11 maps per size, 17 factions and 8 modes. `[ ]` is a button, `▾` a menu.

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
also disabled without changes.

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
- **Maps and modes:** one menu with several choices per map size, one for the modes, `[Done] [Back]`. The names of
  menus that list fewer maps than exist say so; maps in the file that are not listed are kept.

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
Up for vote now: evening, step 2/3 – its list changes.
[Save now] [Back]
```

- The last line says what happens to the vote that comes next: list unchanged, list changes, or the rotation starts at
  step 1 because the running schedule entry changed. While a vote is running: `applies after the vote`. **[call]**
- After an upload the same screen appears, with `[Save now] [Open in the editor] [Cancel]`.

*Save now*, in this order:

1. Check the draft once more against the current layers.
2. Read the file. If its text is not the one the draft started from, write nothing:
   `The file was changed since you opened it.` with the differences between the file and the draft and
   `[Save anyway] [Download my draft] [Back]`. *Save anyway* applies to exactly the version just shown; if the file
   changes once more, the question comes again. **[call]**
3. Write the file and read it back. If that fails (no permission, disk full), the error is shown, the draft stays and
   can be downloaded.
4. Put it into force right away instead of within a minute, by the same path as a hand edit.
5. Post in the channel: `📝 <name> changed the rotation:` with the same difference, and the **previous** version of the
   file attached, so any change can be undone with `/rotation upload`. **[call]** The usual messages (`Rotation file
   loaded`, `Next vote`) follow.

## The written file

The editor writes the file in the style of the README example: two spaces, one line per schedule entry and per step.
The formatting of a hand-made file is not kept, its content and the order of entries are. An uploaded file is written
exactly as uploaded, unless it was opened in the editor. **[call]**

## Upload and download

- Upload accepts one file up to 32 KB **[call]**; the text also has to fit into the plugin's database row.
- An invalid file is refused with the full list of errors; nothing is written and no draft is kept.
- Download sends the file on the disk unchanged, as `rotation.json`.

## Mistakes and failures

- Expired or foreign editor message: `This editor expired, run /rotation edit again.`
- Double clicks: a click while the previous one is being worked on is refused, as in `/nextvote set`.
- Mod layer source down: layers of that mod cannot be checked, so a draft that uses them cannot be saved. The
  overview says that a source is unreachable, not only that the layers are unknown.
- SquadJS restarts: the draft is gone, the file is untouched.
- Texts longer than Discord's 2000 characters are cut at a line with `… n more`; the channel post attaches the full
  difference in that case.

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
- No new dependencies; only Discord features that discord.js 14.14 supports.
