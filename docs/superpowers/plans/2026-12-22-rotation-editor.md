# Rotation Editor in Discord Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `/rotation edit|download|upload`: maintain the whole rotation file from Discord, with a checked *Save* that shows what will change.

**Architecture:** A draft is the parsed rotation config itself (`parseRotation`'s shape). After every change it is rendered to the file's text and parsed again, so the editor has no rules of its own. All screens are functions without I/O in a new module `map-vote-next-screens.mjs`, which also takes over the screens of `/nextvote set`; the plugin class only routes clicks, reads and writes the file, and posts. Difference and rendering live next to the parser.

**Tech Stack:** Node ≥ 20 (local 18.19), ESM, discord.js ≥ 14.17 with plain API JSON, `node:test`.

**Spec:** `docs/superpowers/specs/2026-12-22-rotation-editor-design.md`

## Global Constraints

- No new dependencies. New helper file ends in `.mjs` (SquadJS loads every `.js` in `plugins/` as a plugin); the README lists it for installation.
- All 138 existing tests keep passing with their text unchanged, except the harness line that lists the files to copy. `/nextvote set` behaves as before; without `rotationPath` nothing changes.
- Commands, messages, docs in English.
- Discord: ≤ 5 rows, 1 menu per row, ≤ 25 options, ≤ 5 buttons per row, custom ID ≤ 100, label ≤ 100 (button 80), content ≤ 2000. A modal must be the first answer to a click.
- Draft: one per admin, in memory, 60 minutes after the last click. Upload limit 32 KB.
- Nothing is written before *Save now*. All file and state work runs in `enqueue()`.
- Texts fixed by the spec: `No rotation here: the option rotationPath is empty.` · `This editor expired, run /rotation edit again.` · `The file on the disk has errors and is not in use. Saving replaces it.` · `The file is missing. Saving creates it again.` · `A layer source is unreachable, the file cannot be checked. Try again in a few minutes.` · `The file was changed since you opened it.` · `📝 <name> changed the rotation:`

## Review Focus

1. Names from hand-made files that break menus or messages (`""`, 150 characters, backticks, `__proto__`, `10`) – every screen still opens, nothing is lost on saving. Test in task 3.
2. Files beyond the editor's limits (more than 25 entries, steps, rotations) – they open, the rest is kept, a line says what cannot be picked. Test in task 3.
3. Two people or two devices at once: old messages, double clicks, a second admin saving first – no silent overwrite, no action on the wrong screen. Tests in tasks 2 and 5.
4. Saving while a vote runs, during a seed round, with an admin list – the `Next vote` line matches what the plugin then does. Tests in task 5.
5. The disk says no: read-only, missing folder, empty previous file (Discord refuses empty attachments) – draft stays, channel post still goes out. Test in task 5.

---

### Task 1: Module for the screens, pages for long menus

**Files:**
- Create: `map-vote-next-screens.mjs`
- Modify: `map-vote-next.js`, `README.md` (installation), `test/map-vote-next.test.mjs`

**Interfaces – produces (`map-vote-next-screens.mjs`):**
- Moved unchanged from `map-vote-next.js`, which re-exports those the tests import: `clipLines, sizeBucket, mapsBySize, layersOfMap, unitsFor, newDraft, draftEntry, listView, removeView, confirmRemoveView, layerView, excludeView`, constants `NONE, ALL, WHOLE`, helpers `row, button, select`.
- `newDraft(entries = [], { base, title = 'Next vote – draft', set = 'Set', cancel = 'Cancel' } = {})`: custom IDs are `${draft.base}:<action>`, default base `mvn:<token>`.
- `pickerStep(draft, action, value) → boolean`: the state changes of `onPickerClick`/`pickerScreen` (including `add`, `addex`, `more`); false = unknown action.
- `pickerView(draft, index)`: the screen for `draft.view`.
- `select(..., { chosen, many })`: `chosen` may be a list; `many` = several choices, none allowed. A single choice that is not on this page is shown in the placeholder.
- `pageOf(options, page, size = 25) → { list, more }`: shorter menus start over.

- [ ] **Step 1: Failing tests**

```js
test('layerView: more than 25 maps of a size get pages', …)
  // 30 medium maps M01…M30, 1 small map
  // page 1: 25 options, button ':more' labelled 'More maps'; pickerStep(d,'more') → options M26…M30, small menu unchanged
  // map M30 chosen, back on page 1: placeholder of the medium menu contains 'M30'
  // without long menus: find(view, ':more') === undefined
test('excludeView: more than 23 factions get pages', …)
  // 40 factions: every page starts with '__none', '__all'; button 'More factions'; a choice from page 2 stays in draft.ex and in the placeholder on page 1
```

- [ ] **Step 2: Run** `node --test test/map-vote-next.test.mjs` – Expected: the two new tests FAIL (no `:more` button), 138 pass.
- [ ] **Step 3: Move the code, then add paging.** `button(':more')` goes into the button row. Paged menus get a custom ID of their own per page (`map:medium:1`), or Discord keeps the old selection.
- [ ] **Step 4: Run the suite** – Expected: 140 pass.
- [ ] **Step 5: README**: installation says all three files. **Commit** `refactor: screens in a module of their own, pages for long menus`

### Task 2: `/rotation edit` opens a draft

**Files:** Modify `map-vote-next-rotation.mjs`, `map-vote-next-screens.mjs`, `map-vote-next.js`, tests

**Interfaces – produces:**
- `map-vote-next-rotation.mjs`: `renderRotation(config) → string` (README style, trailing newline), `entryText(entry) → 'mon-fri 10:00 → day'` (`daily`, `pause`), `stepText(step)` (`A, B` or `Mestia, Kokan · AAS, RAAS`), `layerNames(index) → { modes, units: Map<faction, units[]> }` (also used by `parseRotation`), `MAYBE_MISSING` (regex of errors a missing layer source can cause).
- `map-vote-next-screens.mjs`: `newEditor({ config, disk, opened, mustSave, banner, upload })`, `isChanged(d)`, `editorText(d)`, `editorView(d, ctx) → { content, components, files?, attachments: [] }`, `editorClick(d, action, arg, input, ctx) → undefined | { modal } | { close } | { run }`.
  Custom IDs: `mvr:<token>:<rev>:<action>[:<arg>]`; `rev` counts the processed actions, so a click on an outdated screen only shows the current one.
- `ctx = { index, check(text) → { config, errors }, now: { text, label } | null, sourceMissing, preview(d) }`.
- Plugin: `this.editors: Map<userId, draft>`, `checkRotation(text)`, `readRotationFile() → Buffer | null (missing) | Error`, `onRotationCommand`, `openEditor`, `onEditorClick`, `EDITOR_TTL = 60 * 60e3`.

Rendering is the only inverse of parsing: `parse(render(parse(x)))` equals `parse(x)`.

- [ ] **Step 1: Failing tests.** A driver plays the admin: `openEditor(env, { sub, user, file })` returns `{ text, press(action, ...values), type(action, fields) }`; it can only use what is on the screen and enabled, and checks every message against Discord's limits.

```js
test('renderRotation: README style, content survives', …)
  // exact text for a config with every key; days [1..5] → 'mon-fri', [6,0] → 'sat,sun', all → no key; [] schedule → '[]'
  // parse(render(c)).config deepEqual c
test('rotation commands: registered only with rotationPath, answers without it, roles', …)
  // created names: ['nextvote'] / ['nextvote','rotation']; no path → 'No rotation here…'; other role → '⛔'; other channel → no answer; state not loaded → refused
test('editor: opens on the file, marks what runs now', …)
  // content has '16:00 → evening' with '◀ now, step 1/2', 'day (1 step)', time zone; ':save' disabled; no '(unsaved changes)'
test('editor: what it starts from', …)
  // table of the spec, one case each: rejected + version in force → opens, first line, save enabled;
  // missing + version in force → opens, save enabled; missing, never valid → empty draft with the machine's zone;
  // rejected, never valid → errors, no components; source missing + unknown layer → 'cannot be checked', no draft;
  // source missing + '{' → listed as error; no layers → SOURCE_DOWN_TEXT; valid + a source missing → opens with a warning line
test('editor: time zone is asked in an input window, a wrong one is not taken over', …)
test('editor: drafts expire after 60 minutes, are private, survive /rotation edit', …)
  // changed draft + second 'edit' → '<t:' line and the change is still there, the older message answers 'This editor expired…'
  // unchanged draft → starts from the current file; cancel → 'Cancelled.'; foreign user → expired text
test('editor: a click on an outdated screen changes nothing', …)
```

- [ ] **Step 2: Run** – Expected: new tests FAIL (`renderRotation` missing, command not registered).
- [ ] **Step 3: Implement.** Before reading the file run `rotationTick()` in the queue, so a hand edit made a moment ago is in force. "Rejected" while a source is missing counts as "cannot be checked" only if every error matches `MAYBE_MISSING`. The mark `◀ now` belongs to the entry whose `entryText` equals the one in force.
- [ ] **Step 4: Run the suite** – Expected: all pass. **Commit** `feat: /rotation edit opens the rotation file as a draft`

### Task 3: Schedule, rotations, no repeat

**Files:** Modify `map-vote-next-screens.mjs`, tests

- [ ] **Step 1: Failing tests** (driver; the draft's content is read with `editorText`)

```js
test('editor: schedule entries', …)
  // add: Done disabled until rotation, hour are chosen; days mon,tue,wed + 20:35 → { "days": "mon-wed", "from": "20:35", … }
  // open 09:07 → minute menu has 07 and it is chosen, Done changes nothing; Back drops changes; Remove; Pause → null
  // same day and time twice → overview lists the error and ':save' is disabled
test('editor: add, change and delete rotations', …)
  // name via input window: trimmed, empty/used/41 characters refused with a reason; new one opens its screen
  // delete refused while used, names the entries; else asks, 'No' keeps, 'Yes, delete' removes
test('editor: no repeat is asked in an input window', …)   // '4' and '' → { "map": 4 }; 'abc', '51', '-1' → reported, nothing taken over
test('editor: awkward names from the file', …)              // Review Focus 1
test('editor: more than 25 entries, steps and rotations', …) // Review Focus 2: 30 each; line with '/rotation download'; add disabled; changing one keeps all others
```

- [ ] **Step 2: Run, see them fail. Step 3: Implement** – menus carry positions, not names. Limits of `noRepeat` and `timezone` come from `ctx.check`, not from the screen. **Step 4: Suite passes. Commit** `feat: edit schedule and rotations in Discord`

### Task 4: Steps, after seed, exclusions

**Files:** Modify `map-vote-next-screens.mjs`, tests

- [ ] **Step 1: Failing tests**

```js
test('editor: a step with fixed layers uses the screens of /nextvote set', …)
  // Add step → Fixed layers → Add with exclusions … → Done → step 3 in the draft; Back from the list keeps the old step; Set/Cancel are called Done/Back
test('editor: a step with maps and modes', …)
  // several maps from two size menus + modes; Done disabled without a map, without a mode, and for a map without a layer in the modes (reason shown)
  // 30 maps: choices on page 1 stay when page 2 is changed; removing a choice works
test('editor: steps move up and down and can be removed', …)  // first has Up disabled, last Down; removing the only step → error on the overview
test('editor: after seed has no order, Remove clears it', …)
test('editor: exclusions', …)
  // CAF + whole faction → 'CAF'; all factions + Armored → '+Armored'; all factions alone → Add disabled; twice → once; remove; 40 factions → More factions
```

- [ ] **Step 2: Run, see them fail. Step 3: Implement** – the picker draft lives in `d.pick` with base `…:pick`. **Step 4: Suite passes. Commit** `feat: edit steps, after seed and exclusions in Discord`

### Task 5: Save

**Files:** Modify `map-vote-next-rotation.mjs`, `map-vote-next-screens.mjs`, `map-vote-next.js`, tests

**Interfaces – produces:**
- `diffRotation(before | null, after) → string[]`: `- evening, step 2: …`, `+ schedule: sun 20:00 → day`, `- time zone: UTC`, `evening, exclusions`, `evening, no repeat`, `evening, after seed`. Steps by longest common subsequence, so an inserted step is one line; the order of schedule entries has no meaning.
- Plugin: `nextVote(config) → string[]` (trial run of `planRotation()` on `Object.create(this)` with a cloned state, for the version in force and the new one; while a vote is open, both first play `roundStarted()` with a layer of the list being voted on), `saveRotation(draft, name)`, `writeRotationFile(buf, previous)`.
- Screens `save`, `conflict`; runs `savenow`, `anyway`, `mydraft`.

- [ ] **Step 1: Failing tests**

```js
test('diffRotation: one line per setting, entry and step', …)
test('save: shows the difference and the next vote', …)
  // every row of the spec's table: no change / its list changes / a new list is drawn / starts at step 1 / after seed / pauses /
  // the list of Admin, no change. Then: … / Applies after this vote. / Exclusions change …
test('save: the next vote is what was announced', …)
  // for the same cases: Save now, then the channel's 'Next vote' message and LayerVoting.cfg match the line; vote running: after NEW_GAME
test('save now: writes, posts the difference with the previous file, in force at once', …)
test('save now: a file changed meanwhile is not overwritten', …)
  // conflict text + difference, file untouched; Back; Save anyway writes; changed again before Save anyway → asked again;
  // broken meanwhile → its errors; deleted meanwhile → said so; two admins: the second is asked
test('save now: a write that fails leaves file and draft', …)
  // folder missing / short write: error shown, previous content back, 'Download my draft' sends it, retry works
test('save: replaces a broken file, posts the version in force too; an empty previous file is not attached', …)
test('save: a long difference is cut on the screen and attached in full', …)
```

- [ ] **Step 2: Run, see them fail. Step 3: Implement** in the spec's order (check, compare, write and read back, post, `rotationTick()`), all in one `enqueue()`. If writing fails, the previous content is put back (a new file is removed). **Step 4: Suite passes. Commit** `feat: save the rotation from Discord`

### Task 6: Download and upload

**Files:** Modify `map-vote-next.js`, `map-vote-next-screens.mjs`, tests

- [ ] **Step 1: Failing tests**

```js
test('/rotation download: the file as it is, with errors and last valid version if rejected', …)
  // bytes identical (BOM, CRLF); rejected → errors + second file; missing → only the last valid version; never valid and missing → says so
test('/rotation upload: checked, shown, written verbatim', …)
  // Save screen with [Save now] [Open in the editor] [Cancel]; bytes on the disk identical to the upload
  // opened in the editor and saved → rendered text
test('/rotation upload: refused', …)
  // errors listed, no draft; > 32 KB without fetching; download fails; unsaved draft open → points to /rotation edit; source missing + unknown layer → cannot be checked
test('/rotation upload: the file already in use has nothing to save', …)
```

- [ ] **Step 2: Run, see them fail. Step 3: Implement.** `readJsonCapped` becomes `readCapped(res, max) → Buffer`. The 32 KB limit also holds for *Save now* of a draft. **Step 4: Suite passes. Commit** `feat: download and upload the rotation file`

### Task 7: Random walk, README

**Files:** Modify `test/map-vote-next.test.mjs`, `README.md`, spec status

- [ ] **Step 1: Test** `editor: a random walk never breaks a screen` – seeded random clicks and inputs over all enabled components (400 steps; 20,000 once by hand with vanilla and supermod data): every click is answered, every message within Discord's limits, the draft always renders to JSON, and a draft without errors survives parse and render unchanged. It passes at once if the screens are right; prove it can fail by breaking one limit on purpose.
- [ ] **Step 2: README** – section *Editing in Discord* (commands, draft, save, conflict, upload), options table (`channelID`, `adminRoleIDs`), command list. Round trip: the README example rendered by `renderRotation` is the README example.
- [ ] **Step 3: Suite on Node 18, 20, 22, 24. Commit** `docs: rotation editor`
