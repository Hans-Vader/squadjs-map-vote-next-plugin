# Vote Rotation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `MapVoteNext` works through a rotation predefined in a JSON file: by weekday and time, step by step, each step a vote.

**Architecture:** A new module without side effects (`map-vote-next-rotation.mjs`) parses the file, finds the schedule entry in force and draws lists. The plugin keeps position, draw and round history in its existing state row. `wanted(f)` says what each server file should contain (manual list, else rotation, else operator's version), and the existing `sync()` becomes the only code that writes them.

**Tech Stack:** Node.js ≥ 20 (ESM), SquadJS, discord.js, sequelize, `node:test`. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-22-vote-rotation-design.md`

## Global Constraints

- Branch `feat/vote-rotation`. Commits as `Hans-Vader <68876415+Hans-Vader@users.noreply.github.com>` (set repo-locally), message ends with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`. Add files by name: the wiki page (`Server Configuration - Official Squad Wiki*`) in the repo root is not committed.
- Keys, messages, comments and docs in English.
- Without `rotationPath` nothing changes; all 79 existing tests keep passing. The only one to edit is `plugin contract` (new option).
- **The helper file must end in `.mjs`.** SquadJS imports every `*.js` in `plugins/` as a plugin and crashes on one without a default export.
- Every state change and file operation runs inside `this.enqueue(...)`.
- Rotation code gets the time only from `Date.now()`, so tests can replace it.
- While a vote runs (`this.locked()`), the rotation writes nothing.
- Test command: `node --test test/map-vote-next.test.mjs`.

## Review Focus

1. A mod layer source is down when SquadJS starts → the file is not rejected for "unknown" layers; the stored list stays. (Task 5)
2. The file was saved on Windows (BOM, CRLF) → accepted. (Task 1)
3. A Squad update removed a layer, so even the stored version is no longer valid → default list, and the channel names the layer. (Task 5)
4. `ROUND_ENDED` or `NEW_GAME` arrives twice → the rotation moves on by one step only. (Task 6)
5. The database cannot be written when the first list is due → `LayerVoting.cfg` stays untouched, because its backup is not safe yet. (Task 4)

## Files

| File | Responsibility |
|---|---|
| `map-vote-next-rotation.mjs` (new) | Parse, schedule, draw. No I/O, no imports from the plugin. |
| `map-vote-next.js` | State, files, rounds, Discord. |
| `test/map-vote-next.test.mjs` | All tests; also copies the `.mjs` next to the plugin in its temp dir. |
| `README.md` | Option, file format, behaviour, requirements. |

---

### Task 1: Parse and validate the rotation file

**Files:** Create `map-vote-next-rotation.mjs`; modify `map-vote-next.js` (`buildLayerIndex`); test in `test/map-vote-next.test.mjs`.

**Interfaces:**
- Consumes: `buildLayerIndex`, `validateEntries(raw, index) → { entries, errors }`.
- Produces: `parseRotation(text, { index, validateEntries }) → { config: Config | null, errors: string[] }`; index entries get `gamemode: string`.

```js
// Config = { timezone, schedule: [{ days: number[] /* 0 = Sunday */, from: 'HH:MM', minutes, rotation: string | null }],
//            rotations: Map<string, { noRepeat: { map, layer }, afterSeed: Step | null, steps: Step[] }> }
// Step   = { layers: string[] } | { maps: string[], modes: string[] }   // canonical spelling from the index
```

- [ ] **Step 1: Test setup.** Copy `map-vote-next-rotation.mjs` to `TMP/plugins/` next to the plugin, import it, and add the fixtures all later tasks use:

```js
const FACTIONS = [
  { factionId: 'CAF', defaultUnit: 'CAF_LO_CombinedArms', types: ['Armored'], availableOnTeams: [1, 2] },
  { factionId: 'RGF', defaultUnit: 'RGF_LO_CombinedArms', types: ['Armored', 'AirAssault'], availableOnTeams: [1, 2] }
];
const ROT = {
  Maps: ['Mestia_AAS', 'Mestia_RAAS', 'Kokan_AAS', 'Kokan_RAAS', 'Harju_AAS', 'Harju_RAAS', 'Harju_Invasion', 'Harju_Seed', 'Narva_RAAS', 'Skorpo_RAAS', 'Kokan_Fireteam']
    .map((n) => ({ rawName: `${n}_v1`, mapName: n.split('_')[0], gamemode: n.split('_')[1], layerVersion: 'v1', mapSize: '4.0x4.0 km', factions: FACTIONS }))
};
const RIDX = buildLayerIndex([ROT.Maps]);
const rotationFile = (over = {}) => ({
  timezone: 'UTC',
  schedule: [{ from: '10:00', rotation: 'day' }, { from: '16:00', rotation: 'evening' }],
  rotations: {
    day: { steps: [{ layers: ['Narva_RAAS_v1'] }] },
    evening: { steps: [{ layers: ['Kokan_AAS_v1', 'Mestia_AAS_v1'] }, { layers: ['Harju_RAAS_v1'] }] }
  },
  ...over
});
const parse = (o) => parseRotation(typeof o === 'string' ? o : JSON.stringify(o), { index: RIDX, validateEntries });
```

- [ ] **Step 2: Write the failing tests**

```js
test('parseRotation: valid file, canonical spelling, day ranges', () => {
  const { config, errors } = parse(rotationFile({
    schedule: [{ days: 'fri-mon', from: '09:05', rotation: 'x' }, { days: 'tue, thu', from: '09:05', rotation: null }],
    rotations: { x: { noRepeat: { map: 4 }, afterSeed: { layers: ['narva_raas_v1'] }, steps: [{ maps: ['mestia'], modes: ['aas'] }, { layers: ['Harju_RAAS_v1|rgf+armored|+AirAssault'] }] } }
  }));
  assert.deepEqual(errors, []);
  assert.deepEqual(config.schedule[0], { days: [5, 6, 0, 1], from: '09:05', minutes: 545, rotation: 'x' });
  assert.deepEqual(config.schedule[1].days, [2, 4]);
  assert.deepEqual(config.rotations.get('x'), {
    noRepeat: { map: 4, layer: 0 },
    afterSeed: { layers: ['Narva_RAAS_v1'] },
    steps: [{ maps: ['Mestia'], modes: ['AAS'] }, { layers: ['Harju_RAAS_v1|RGF+Armored|+AirAssault'] }]
  });
  assert.deepEqual(parse(rotationFile()).config.schedule[0].days, [0, 1, 2, 3, 4, 5, 6]); // no days = every day
});

test('parseRotation: BOM and CRLF are fine, an empty schedule means off', () => {
  assert.deepEqual(parse('\uFEFF' + JSON.stringify(rotationFile(), null, 2).replaceAll('\n', '\r\n')).errors, []);
  assert.deepEqual(parse(rotationFile({ schedule: [] })).errors, []);
});

test('parseRotation reports every problem and returns no config', () => {
  const step = (s) => rotationFile({ rotations: { day: { steps: [s] }, evening: { steps: [{ layers: ['Narva_RAAS_v1'] }] } } });
  const cases = [
    ['{', /not valid JSON/],
    ['[]', /must be an object/],
    [rotationFile({ timezone: 'Foo/Bar' }), /timezone/],
    [rotationFile({ timezone: undefined }), /timezone/],
    [rotationFile({ scheduel: [] }), /unknown key "scheduel"/],
    [rotationFile({ schedule: [{ from: '24:00', rotation: 'day' }] }), /schedule\[0\]\.from/],
    [rotationFile({ schedule: [{ days: 'mon-foo', from: '10:00', rotation: 'day' }] }), /schedule\[0\]\.days/],
    [rotationFile({ schedule: [{ from: '10:00' }] }), /schedule\[0\]\.rotation/], // missing is not null
    [rotationFile({ schedule: [{ from: '10:00', rotation: 'constructor' }] }), /unknown rotation "constructor"/],
    [rotationFile({ schedule: [{ from: '10:00', rotation: 'day' }, { days: 'tue', from: '10:00', rotation: 'evening' }] }), /schedule\[1\].*same day and time/],
    [rotationFile({ rotations: { day: { steps: [] }, evening: { steps: [] } } }), /rotations\.day\.steps/],
    [step({ layers: ['Nope_AAS_v1'] }), /rotations\.day\.steps\[0\].*Nope_AAS_v1: unknown layer/],
    [step({ layers: [] }), /1 to 6/],
    [step({ layers: ['Narva_RAAS_v1'], maps: ['Narva'], modes: ['RAAS'] }), /either "layers" or "maps" with "modes"/],
    [step({ maps: ['Narva'] }), /either "layers" or "maps" with "modes"/],
    [step({ maps: ['Nope'], modes: ['RAAS'] }), /unknown map "Nope"/],
    [step({ maps: ['Narva'], modes: ['RASS'] }), /unknown mode "RASS"/],
    [step({ maps: ['Skorpo'], modes: ['AAS'] }), /Skorpo has no layer in AAS/],
    [rotationFile({ rotations: { day: { noRepeat: { map: -1 }, steps: [{ layers: ['Narva_RAAS_v1'] }] }, evening: { steps: [{ layers: ['Narva_RAAS_v1'] }] } } }), /noRepeat\.map/]
  ];
  for (const [file, want] of cases) {
    const { config, errors } = parse(file);
    assert.equal(config, null, String(want));
    assert.match(errors.join('\n'), want);
  }
  assert.equal(parse(rotationFile({ timezone: 'Foo/Bar', scheduel: [] })).errors.length, 2); // all at once
});
```

- [ ] **Step 3: Run the tests.** Expected: fails, `map-vote-next-rotation.mjs` does not exist.
- [ ] **Step 4: Implement `parseRotation`** and add `gamemode` to the entries of `buildLayerIndex`. Decisions: errors are prefixed with their path (`rotations.day.steps[0].maps: …`); wrong types are errors, never exceptions; maps and modes are matched case-insensitively against `pickable` layers only; duplicate maps or modes in a step are dropped; `noRepeat` values are whole numbers from 0 to 50 (50 = length of the stored history); time zone check via `Intl.DateTimeFormat`.
- [ ] **Step 5: Run the tests.** Expected: all pass, 79 old ones included.
- [ ] **Step 6: Commit** `feat: parse and validate the rotation file`

---

### Task 2: Find the schedule entry in force

**Files:** Modify `map-vote-next-rotation.mjs`; test.

**Interfaces:** Produces `activeEntry(config, now: ms) → { key: string, rotation: string | null, next: { day: 'Tue', from: '16:00', rotation } } | null` (`null` for an empty schedule). `key` is `YYYY-MM-DD HH:MM <rotation>` of the local start; a new key means "the entry starts, step 1".

- [ ] **Step 1: Write the failing test** (2026-12-22 is a Tuesday)

```js
test('activeEntry: latest start wins, across midnight, weekend and time zones', () => {
  const cfg = (schedule, timezone = 'UTC') => parse(rotationFile({ schedule, timezone })).config;
  const at = (c, iso) => activeEntry(c, Date.parse(iso));
  const two = cfg([{ from: '10:00', rotation: 'day' }, { from: '16:00', rotation: 'evening' }]);
  assert.deepEqual(at(two, '2026-12-22T15:59:59Z'), { key: '2026-12-22 10:00 day', rotation: 'day', next: { day: 'Tue', from: '16:00', rotation: 'evening' } });
  assert.equal(at(two, '2026-12-22T16:00:00Z').key, '2026-12-22 16:00 evening');
  assert.equal(at(two, '2026-12-23T09:00:00Z').key, '2026-12-22 16:00 evening'); // over midnight
  const weekdays = cfg([{ days: 'mon-fri', from: '16:00', rotation: 'evening' }]);
  assert.equal(at(weekdays, '2026-12-27T12:00:00Z').key, '2026-12-25 16:00 evening'); // Sunday → Friday
  assert.equal(at(weekdays, '2026-12-28T15:00:00Z').key, '2026-12-25 16:00 evening'); // Monday, before the start
  assert.equal(at(cfg([{ from: '16:00', rotation: 'day' }], 'Europe/Berlin'), '2026-12-22T15:00:00Z').key, '2026-12-22 16:00 day');
  // spring change: 02:30 does not exist on 2027-03-28 in Berlin, the entry starts at 03:00
  assert.equal(at(cfg([{ from: '02:30', rotation: 'day' }], 'Europe/Berlin'), '2027-03-28T01:00:00Z').key, '2027-03-28 02:30 day');
  assert.equal(at(cfg([]), '2026-12-22T12:00:00Z'), null);
});
```

- [ ] **Step 2: Run it.** Expected: FAIL, `activeEntry` is not defined.
- [ ] **Step 3: Implement.** Take local weekday, date and minutes from `Intl.DateTimeFormat(...).formatToParts` (`hourCycle: 'h23'`). For each entry and day, minutes since its last start = `(weekday − day) · 1440 + minutes − from`, plus 10080 if negative; the smallest wins. `next` is the start with the smallest distance ahead, using 10080 instead of 0. Add a comment: `// ponytail: an entry between 02:00 and 03:00 can start twice on the night the clocks go back`.
- [ ] **Step 4: Run the tests.** Expected: pass.
- [ ] **Step 5: Commit** `feat: find the schedule entry in force`

---

### Task 3: Draw the list of a step

**Files:** Modify `map-vote-next-rotation.mjs`; test.

**Interfaces:**
- `drawStep(step, { index, history, noRepeat, random = Math.random }) → string[]`
- `hitsRepeat(draw: string[], last: Round, { index, noRepeat }) → boolean`: does the round just played block an entry of this draw?
- `Round = { layer: string, map: string, at: ms }`; `history: Round[]`, newest first, `history[0]` is the round in progress.

- [ ] **Step 1: Write the failing tests**

```js
const played = (...layers) => layers.map((layer) => ({ layer, map: layer.split('_')[0], at: 0 }));
const draw = (step, layers = [], noRepeat = {}, random = () => 0) =>
  drawStep(step, { index: RIDX, history: played(...layers), noRepeat: { map: 0, layer: 0, ...noRepeat }, random });
const THREE = { maps: ['Mestia', 'Kokan', 'Harju'], modes: ['AAS', 'RAAS'] };
const mapsOf = (list) => list.map((l) => l.split('_')[0]);

test('drawStep: fixed layers stay as written, maps get one layer of an allowed mode', () => {
  assert.deepEqual(draw({ layers: ['Kokan_AAS_v1'] }, ['Kokan_AAS_v1'], { map: 4, layer: 4 }), ['Kokan_AAS_v1']);
  assert.deepEqual(draw(THREE), ['Mestia_AAS_v1', 'Kokan_AAS_v1', 'Harju_AAS_v1']);
  assert.deepEqual(draw(THREE, [], {}, () => 0.99), ['Mestia_RAAS_v1', 'Kokan_RAAS_v1', 'Harju_RAAS_v1']);
  const seven = buildLayerIndex([[...'ABCDEFG'].map((m) => ({ rawName: `${m}_AAS_v1`, mapName: m, gamemode: 'AAS' }))]);
  const list = drawStep({ maps: [...'ABCDEFG'], modes: ['AAS'] }, { index: seven, history: [], noRepeat: { map: 0, layer: 0 } });
  assert.equal(new Set(list).size, 6);
});

test('drawStep: noRepeat blocks maps and layers, the round in progress counts', () => {
  assert.deepEqual(mapsOf(draw(THREE, ['Kokan_AAS_v1'], { map: 1 })), ['Mestia', 'Harju']);
  assert.deepEqual(mapsOf(draw(THREE, ['Narva_RAAS_v1', 'Kokan_AAS_v1'], { map: 1 })), ['Mestia', 'Kokan', 'Harju']); // 2 rounds ago
  assert.ok(draw(THREE, ['Kokan_AAS_v1'], { layer: 5 }).includes('Kokan_RAAS_v1')); // other layer of the map
  assert.deepEqual(mapsOf(draw(THREE, ['Kokan_AAS_v1', 'Kokan_RAAS_v1'], { layer: 5 })), ['Mestia', 'Harju']); // none left
});

test('drawStep: with fewer than two maps left, the longest unplayed come back', () => {
  assert.deepEqual(mapsOf(draw(THREE, ['Harju_AAS_v1', 'Kokan_AAS_v1', 'Mestia_AAS_v1'], { map: 5 })), ['Mestia', 'Kokan']);
  assert.deepEqual(mapsOf(draw(THREE, ['Harju_AAS_v1', 'Kokan_AAS_v1'], { map: 5 })), ['Mestia', 'Kokan']);
  assert.deepEqual(mapsOf(draw({ maps: ['Narva'], modes: ['RAAS'] }, ['Narva_RAAS_v1'], { map: 5, layer: 5 })), ['Narva']);
});

test('hitsRepeat: only what noRepeat covers', () => {
  const hit = (last, noRepeat) => hitsRepeat(['Kokan_AAS_v1', 'Harju_AAS_v1'], played(last)[0], { index: RIDX, noRepeat });
  assert.equal(hit('Kokan_RAAS_v1', { map: 1, layer: 0 }), true);
  assert.equal(hit('Kokan_RAAS_v1', { map: 0, layer: 1 }), false);
  assert.equal(hit('Kokan_AAS_v1', { map: 0, layer: 1 }), true);
  assert.equal(hit('Narva_RAAS_v1', { map: 9, layer: 9 }), false);
});
```

- [ ] **Step 2: Run them.** Expected: FAIL, functions not defined.
- [ ] **Step 3: Implement.** Order of the result = order of `maps` in the file. A map is blocked if it is among the last `noRepeat.map` rounds, or if all its matching layers are among the last `noRepeat.layer` rounds. Blocked maps come back by the position of their latest round in `history`, highest first. Per map: draw the mode first, then the layer in that mode, so a map with four Invasion layers does not turn up as Invasion most of the time. For a map that came back with only blocked layers, all its layers are allowed again.
- [ ] **Step 4: Run the tests.** Expected: pass.
- [ ] **Step 5: Commit** `feat: draw the list of a rotation step`

---

### Task 4: One write path for every file

A refactoring that Tasks 5–9 build on. Behaviour stays the same except for one gap closed: a new backup is stored in the database before its file is overwritten.

**Files:** Modify `map-vote-next.js` (`sync`, `restoreFiles`, `cmdReset`); test.

**Interfaces:** Produces
- `wanted(f) → Buffer | null`: content `f` should have now. Manual list active (`list && !list.done`): `renderList(list.entries, backup)`; else the backup; `null` without backup.
- `async sync({ force = false } = {})`: throws on failure. `restoreFiles()` is gone; `cmdReset` without a list calls `sync({ force: true })`.

- [ ] **Step 1: Write the failing test**

```js
test('a new backup reaches the database before its file is overwritten', async (t) => {
  const env = await makeEnv({ state: { backup: backupOf(ORIGINAL), list: listOf({ applied: true }) } });
  t.after(() => env.plugin.unmount());
  fs.writeFileSync(env.filePath, 'Narva_RAAS_v1\n'); // operator edits by hand
  env.db.failNext = 2;
  env.db.failMsg = 'disk full'; // not a "busy" error, so no inner retries
  assert.equal(await env.plugin.runSync(), false);
  assert.equal(await env.plugin.runSync(), false); // the retry must not take the unsaved backup for a saved one
  assert.equal(env.file(), 'Narva_RAAS_v1\n');
  assert.equal(await env.plugin.runSync(), true);
  assert.equal(backupText(env), 'Narva_RAAS_v1\n');
  assert.equal(env.file(), `${MARKER}\nAlBasrah_AAS_v1\n`);
});
```

- [ ] **Step 2: Run it.** Expected: FAIL, the file is overwritten although the database write failed.
- [ ] **Step 3: Implement `sync`** in this order:
  1. Return if the manual list is in its vote (`list && !list.done && list.roundEndedAt`), or if `this.locked()` and neither `force` nor `list.done`.
  2. Read all files; skip `absent` ones; `takeBackup` from unmarked ones.
  3. If a backup changed, `await this.save()`. If that throws, put the previous backups back into the state before rethrowing, so the next pass sees the change again. Nothing is written.
  4. Write each file whose content differs from `wanted(f)`. On an error, put back every file of this pass as today and rethrow. A file with `wanted(f) === null` is left alone and remembered as `unbacked`.
  5. Reload if something was written, or `force`, or `list.done`, or the manual list is not `applied` yet.
  6. Set `list.applied`, or set `state.list = null` if it was `done`; `saveSafe()`.
  7. If there are `unbacked` files, throw `no backup, <names> stays as it is` as today.
- [ ] **Step 4: Run all tests.** Expected: the new one and all existing ones pass, without changing any existing test.
- [ ] **Step 5: Commit** `refactor: one write path for list and restore`

---

### Task 5: Follow the schedule

**Files:** Modify `map-vote-next.js` (option, constructor, `mount`, `unmount`, `wanted`, `sync`, `recover`); test.

**Interfaces:**
- Consumes: Tasks 1–4.
- Produces: option `rotationPath` (`required: false`, default `''`); `this.rotation: Config | null`; methods `loadRotationFile()`, `planRotation()`, `target()`, `applyRotation()`, `rotationTick()`, `rotationLabel()` (`evening, step 2/4`); state fields:

```js
// state.history: Round[]            newest first, at most 50
// state.rotation: null | {
//   raw,                            text of the last valid file
//   entry, step, stepKey, draw,     activeEntry().key, 0-based waiting step, JSON of its definition, its list
//   live: Target | null,            what the rotation has on the server; null while a manual list or nothing is there
//   posted: string | null }         JSON of the target announced last
// Target = { kind: 'step' | 'seed', entries: string[] }
```

- [ ] **Step 1: Extend the harness.** `makeEnv` gets `rotation` (object or string; written to a file whose path goes into `rotationPath` and `env.rotationPath`) and `matchStart = T0`; the RCON fake answers `ShowCurrentMap` with `this.currentMap` (default `Current level is Narva, layer is Narva_RAAS_v1`) without recording it. Add `rotationPath` to the `plugin contract` test. Helpers:

```js
// Freezes Date.now(); returns a function that moves it.
function clock(t, iso) {
  const real = Date.now;
  let now = Date.parse(iso);
  Date.now = () => now;
  t.after(() => (Date.now = real));
  return (next) => (now = Date.parse(next));
}
const rotEnv = (iso, over = {}) => makeEnv({ rotation: rotationFile(), layersJson: ROT, matchStart: Date.parse(iso) - 20 * 60e3, ...over });
const listFile = (...entries) => renderList(entries, Buffer.from(ORIGINAL)).toString();
const tick = (env) => env.plugin.enqueue(() => env.plugin.rotationTick());
const setRotation = (env, o) => fs.writeFileSync(env.rotationPath, typeof o === 'string' ? o : JSON.stringify(o));
```

- [ ] **Step 2: Write the failing tests**

```js
test('rotation: the list in force goes live at start and at a schedule change', async (t) => {
  const go = clock(t, '2026-12-22T15:50:00Z');
  const filePath = folderWith({ 'LayerVotingLowPlayers.cfg': LOW, 'LayerVotingNight.cfg': NIGHT });
  const env = await rotEnv('2026-12-22T15:50:00Z', { filePath });
  t.after(() => env.plugin.unmount());
  assert.equal(env.file(), listFile('Narva_RAAS_v1'));
  assert.equal(sibling(env, 'LayerVotingLowPlayers.cfg'), LOW); // seed pool untouched
  assert.equal(sibling(env, 'LayerVotingNight.cfg'), NIGHT);
  assert.match(env.channel.sent.at(-1), /Next vote \(day, step 1\/1\):\n1\. `Narva_RAAS_v1`/);
  const n = env.channel.sent.length;
  await tick(env); // nothing changed: no write, no message
  assert.equal(env.channel.sent.length, n);
  assert.equal(env.rcon.calls.length, 1);
  go('2026-12-22T16:00:30Z');
  await tick(env);
  assert.equal(env.file(), listFile('Kokan_AAS_v1', 'Mestia_AAS_v1'));
  assert.match(env.channel.sent.at(-1), /Next vote \(evening, step 1\/2\)/);
});

test('rotation: null and a cleared rotationPath bring the default list back', async (t) => {
  const go = clock(t, '2026-12-22T12:00:00Z');
  const rotation = rotationFile({ schedule: [{ from: '10:00', rotation: 'day' }, { from: '16:00', rotation: null }] });
  const env = await rotEnv('2026-12-22T12:00:00Z', { rotation });
  const { filePath } = env;
  const state = env.row();
  go('2026-12-22T16:01:00Z');
  await tick(env);
  assert.equal(env.file(), ORIGINAL);
  await env.plugin.unmount();
  const off = await makeEnv({ filePath, file: listFile('Narva_RAAS_v1'), state }); // no rotationPath
  t.after(() => off.plugin.unmount());
  assert.equal(off.file(), ORIGINAL);
  assert.equal(off.row().rotation, null);
});

test('rotation: nothing changes while a vote runs', async (t) => {
  const go = clock(t, '2026-12-22T15:55:00Z');
  const env = await rotEnv('2026-12-22T15:55:00Z');
  t.after(() => env.plugin.unmount());
  await env.plugin.onRoundEnded();
  go('2026-12-22T16:01:00Z');
  await tick(env);
  assert.equal(env.file(), listFile('Narva_RAAS_v1'));
});

test('rotation: an invalid file is reported once, the last valid version stays, also after a restart', async (t) => {
  clock(t, '2026-12-22T12:00:00Z');
  const env = await rotEnv('2026-12-22T12:00:00Z');
  setRotation(env, '{ "timezone": ');
  await tick(env);
  await tick(env);
  assert.equal(env.channel.sent.filter((m) => /rejected[\s\S]*last valid version stays in force/.test(m)).length, 1);
  assert.equal(env.file(), listFile('Narva_RAAS_v1'));
  const state = env.row();
  await env.plugin.unmount();
  const again = await rotEnv('2026-12-22T12:00:00Z', { filePath: env.filePath, file: env.file(), state, rotation: '{' });
  t.after(() => again.plugin.unmount());
  assert.equal(again.file(), listFile('Narva_RAAS_v1'));
  setRotation(again, rotationFile({ rotations: { ...rotationFile().rotations, day: { steps: [{ layers: ['Skorpo_RAAS_v1'] }] } } }));
  await tick(again);
  assert.ok(again.channel.sent.some((m) => m.includes('Rotation file loaded: day, step 1/1')));
  assert.equal(again.file(), listFile('Skorpo_RAAS_v1')); // edited step: new list
});

test('rotation: missing file without a valid version keeps the default list', async (t) => {
  clock(t, '2026-12-22T12:00:00Z');
  const env = await makeEnv({ layersJson: ROT, extra: { rotationPath: path.join(TMP, 'nope.json') } });
  t.after(() => env.plugin.unmount());
  assert.equal(env.file(), ORIGINAL);
  assert.ok(env.channel.sent.some((m) => /rejected[\s\S]*default list applies/.test(m)));
});

test('rotation: a layer source that is down does not reject the file', async (t) => {
  clock(t, '2026-12-22T12:00:00Z');
  const first = await rotEnv('2026-12-22T12:00:00Z');
  const state = first.row();
  await first.plugin.unmount();
  const env = await rotEnv('2026-12-22T12:00:00Z', {
    filePath: first.filePath, file: first.file(), state,
    extra: { layerSources: ['https://x/main.json', 'https://x/mod.json'] },
    fetch: async (url) => { // the source with Narva is down
      if (url.includes('mod')) throw new Error('offline');
      return new Response(JSON.stringify(LAYERS));
    }
  });
  t.after(() => env.plugin.unmount());
  assert.equal(env.file(), listFile('Narva_RAAS_v1'));
  assert.ok(!env.channel.sent.some((m) => m.includes('rejected')));
});

test('rotation: a stored version with a layer that no longer exists falls back to the default list', async (t) => {
  clock(t, '2026-12-22T12:00:00Z');
  const first = await rotEnv('2026-12-22T12:00:00Z');
  const state = first.row();
  await first.plugin.unmount();
  const env = await rotEnv('2026-12-22T12:00:00Z', {
    filePath: first.filePath, file: first.file(), state,
    layersJson: { Maps: ROT.Maps.filter((l) => l.rawName !== 'Narva_RAAS_v1') }
  });
  t.after(() => env.plugin.unmount());
  assert.equal(env.file(), ORIGINAL);
  assert.ok(env.channel.sent.some((m) => /Narva_RAAS_v1: unknown layer[\s\S]*default list applies/.test(m)));
});

test('rotation: editing keeps the step, a changed entry starts over', async (t) => {
  clock(t, '2026-12-22T17:00:00Z');
  const env = await rotEnv('2026-12-22T17:00:00Z');
  t.after(() => env.plugin.unmount());
  env.plugin.state.rotation.step = 1;
  const { rotations } = rotationFile();
  setRotation(env, rotationFile({ rotations: { ...rotations, evening: { steps: [...rotations.evening.steps, { layers: ['Skorpo_RAAS_v1'] }] } } }));
  await tick(env);
  assert.equal(env.row().rotation.step, 1);
  assert.ok(env.channel.sent.some((m) => m.includes('Rotation file loaded: evening, step 2/3')));
  setRotation(env, rotationFile({ schedule: [{ from: '15:00', rotation: 'evening' }] }));
  await tick(env);
  assert.equal(env.row().rotation.step, 0);
});

test('rotation: without a backup nothing is written', async (t) => {
  clock(t, '2026-12-22T12:00:00Z');
  const env = await rotEnv('2026-12-22T12:00:00Z', { file: '' });
  t.after(() => env.plugin.unmount());
  assert.equal(env.file(), '');
  assert.deepEqual(env.rcon.calls, []);
});
```

- [ ] **Step 3: Run them.** Expected: FAIL.
- [ ] **Step 4: Implement**
  - `rotationTick()`: return unless `rotationPath`, `this.loaded` and not `this.locked()`. Then `ensureLayers()`, `loadRotationFile()`, `planRotation()`, confirmation message, `applyRotation()`; save if the state changed. Runs once after `recover()` and every 60 s (`setInterval`, cleared in `unmount`).
  - `loadRotationFile()`: re-parse only if the text or `this.layers` changed. If it has errors while a layer source is missing (`sourceIndexes.size < sources.length`), or no layers are loaded at all, skip this tick and keep the stored list; tell the channel once. Otherwise report errors when their text differs from the last report, and fall back to parsing `state.rotation.raw`. An unreadable file counts as an error.
  - `planRotation()` changes only the state: new `entry` key → `step: 0, draw: null`; `step` beyond the end → 0; `stepKey` differs or no draw → `drawStep`. No rotation in force → `draw: null`.
  - `target()` reads only the state (at start it is needed before the file is parsed): `{ kind: 'step', entries: draw }` or `null`.
  - `wanted(f)`: for `LayerVoting.cfg` the order is manual list, `target()`, backup; the two optional files never get the rotation.
  - `sync()`: throw with `noBackupReason(...)` before writing a rotation list if `state.backup` is missing; also reload if `live` differs from `target()`; on success set `live` to `target()`, or to `null` while a manual list is active.
  - `applyRotation()`: return if a manual list is active. If `live` differs from `target()` and no retry is pending, `runSync()`. Once they match, post the list if `posted` differs.
  - `recover()`: with `state.rotation` but no `rotationPath`, clear entry and draw and `runSync()`; on success set `state.rotation = null`.
  - Messages: `🗳️ Next vote (evening, step 2/4):` + numbered list as in `applySet`; `🔁 Rotation file loaded: evening, step 2/4.` or `🔁 Rotation file loaded: no rotation right now, the default list applies.`; `⚠️ Rotation file rejected:` + one `• ` line per error + `The last valid version stays in force.` or `There is no valid version, the default list applies.`
- [ ] **Step 5: Run all tests.** Expected: pass.
- [ ] **Step 6: Commit** `feat: put the rotation's list on the server by schedule`

---

### Task 6: Move on after a vote

**Files:** Modify `map-vote-next.js` (`onRoundEnded`, `onNewGame`, `finishRound`, `recover`); test.

**Interfaces:** Produces `state.rotation.ended: { kind: 'step' | 'seed' | null, at: ms } | null`; `roundStarted(layer: string, at: ms)`; `currentLayerId() → Promise<string | null>` (RCON `ShowCurrentMap`, `null` on error); `onNewGame(data)` reads `data?.layerClassname`, else `currentLayerId()`.

- [ ] **Step 1: Write the failing tests**

```js
const EVE = '2026-12-22T17:00:00Z';
const newGame = (env, layerClassname) => env.plugin.onNewGame({ layerClassname });
const stepOf = (env) => env.row().rotation.step;

test('rotation: a vote on the step moves on, after the last step it starts over', async (t) => {
  clock(t, EVE);
  const env = await rotEnv(EVE);
  t.after(() => env.plugin.unmount());
  const reloads = env.rcon.calls.length;
  await env.plugin.onRoundEnded();
  await env.plugin.onRoundEnded(); // events can arrive twice
  await newGame(env, 'Mestia_AAS_v1');
  await newGame(env, 'Mestia_AAS_v1');
  assert.equal(env.file(), listFile('Harju_RAAS_v1'));
  assert.equal(env.rcon.calls.length, reloads + 1); // one write, one reload
  assert.match(env.channel.sent.at(-1), /Next vote \(evening, step 2\/2\)/);
  await env.plugin.onRoundEnded();
  await newGame(env, 'Harju_RAAS_v1');
  assert.equal(env.file(), listFile('Kokan_AAS_v1', 'Mestia_AAS_v1'));
});

test('rotation: the step stays when nobody voted on it', async (t) => {
  clock(t, EVE);
  const env = await rotEnv(EVE);
  t.after(() => env.plugin.unmount());
  const n = env.channel.sent.length;
  await env.plugin.onRoundEnded();
  await newGame(env, 'Skorpo_RAAS_v1'); // other layer: fixed by an admin or voted from the seed pool
  await newGame(env, 'Kokan_AAS_v1'); // no round end: AdminChangeLayer or server restart
  assert.equal(stepOf(env), 0);
  assert.equal(env.file(), listFile('Kokan_AAS_v1', 'Mestia_AAS_v1'));
  assert.equal(env.channel.sent.length, n); // same list, no new message
});

test('rotation: a manual list takes one vote, then the waiting step comes back', async (t) => {
  clock(t, EVE);
  const env = await rotEnv(EVE);
  t.after(() => env.plugin.unmount());
  await setVia(env, ['Kokan_AAS_v1']); // also part of the step: still not the step's vote
  assert.equal(env.file(), listFile('Kokan_AAS_v1'));
  await tick(env);
  assert.equal(env.file(), listFile('Kokan_AAS_v1'));
  const reloads = env.rcon.calls.length;
  await env.plugin.onRoundEnded();
  await newGame(env, 'Kokan_AAS_v1');
  assert.equal(stepOf(env), 0);
  assert.equal(env.file(), listFile('Kokan_AAS_v1', 'Mestia_AAS_v1'));
  assert.equal(env.rcon.calls.length, reloads + 1);
  assert.match(env.channel.sent.at(-1), /Next vote \(evening, step 1\/2\)/);
});

test('rotation: a list that missed the round end does not count', async (t) => {
  clock(t, EVE);
  const env = await rotEnv(EVE, { rconFails: 1 });
  t.after(() => env.plugin.unmount());
  await env.plugin.onRoundEnded();
  assert.equal(env.plugin.retryTimer, null); // no write into a running vote
  await newGame(env, 'Kokan_AAS_v1');
  assert.equal(stepOf(env), 0);
});

test('rotation: a draw that noRepeat now blocks is drawn again, others stay', async (t) => {
  clock(t, EVE);
  const rotations = { ...rotationFile().rotations, evening: { noRepeat: { map: 2 }, steps: [{ maps: ['Mestia', 'Kokan', 'Harju'], modes: ['AAS'] }] } };
  const env = await rotEnv(EVE, { rotation: rotationFile({ rotations }) }); // Narva is running
  t.after(() => env.plugin.unmount());
  const all = listFile('Mestia_AAS_v1', 'Kokan_AAS_v1', 'Harju_AAS_v1');
  assert.equal(env.file(), all);
  await newGame(env, 'Skorpo_RAAS_v1');
  assert.equal(env.file(), all);
  await newGame(env, 'Harju_RAAS_v1');
  assert.equal(env.file(), listFile('Mestia_AAS_v1', 'Kokan_AAS_v1'));
  assert.match(env.channel.sent.at(-1), /Next vote \(evening, step 1\/1\)/);
});

test('rotation: SquadJS restarts', async (t) => {
  const go = clock(t, EVE);
  const env = await rotEnv(EVE);
  const before = env.row();
  await env.plugin.onRoundEnded();
  const voting = env.row();
  await env.plugin.unmount();
  const restart = async (state, iso, currentMap, matchStart) => {
    go(iso);
    const e = await rotEnv(iso, { filePath: env.filePath, file: listFile('Kokan_AAS_v1', 'Mestia_AAS_v1'), state, currentMap, matchStart: Date.parse(matchStart) });
    t.after(() => e.plugin.unmount());
    return e;
  };
  const kokan = 'Current level is Kokan, layer is Kokan_AAS_v1, factions CAF RGF';
  const during = await restart(voting, '2026-12-22T17:01:00Z', undefined, '2026-12-22T16:40:00Z');
  assert.equal(during.plugin.locked(), true);
  assert.equal(stepOf(during), 0);
  const after = await restart(voting, '2026-12-22T17:10:00Z', kokan, '2026-12-22T17:04:00Z');
  assert.equal(stepOf(after), 1); // round end was seen
  const missed = await restart(before, '2026-12-22T17:10:00Z', kokan, '2026-12-22T17:04:00Z');
  assert.equal(stepOf(missed), 0); // round end was not seen: the step stays
  assert.equal(missed.row().history[0].layer, 'Kokan_AAS_v1');
});

test('rotation: a missed NEW_GAME is caught up', async (t) => {
  const go = clock(t, EVE);
  const env = await rotEnv(EVE);
  t.after(() => env.plugin.unmount());
  await env.plugin.onRoundEnded();
  env.rcon.currentMap = 'Current level is Kokan, layer is Kokan_AAS_v1';
  go('2026-12-22T17:11:00Z'); // the lock is over, SquadJS still reports the old match start
  await tick(env);
  assert.equal(stepOf(env), 0);
  env.server.matchStartTime = new Date('2026-12-22T17:03:00Z');
  await tick(env);
  assert.equal(stepOf(env), 1);
});

test('rotation: a vote across a schedule change counts for the old rotation, the new one starts at step 1', async (t) => {
  const go = clock(t, '2026-12-22T15:58:00Z');
  const env = await rotEnv('2026-12-22T15:58:00Z');
  t.after(() => env.plugin.unmount());
  await env.plugin.onRoundEnded();
  go('2026-12-22T16:01:00Z');
  await newGame(env, 'Narva_RAAS_v1');
  assert.equal(stepOf(env), 0);
  assert.equal(env.file(), listFile('Kokan_AAS_v1', 'Mestia_AAS_v1'));
});
```

  `makeEnv` passes a given `currentMap` on to the RCON fake.

- [ ] **Step 2: Run them.** Expected: FAIL, the step never changes.
- [ ] **Step 3: Implement**
  - `onRoundEnded`: before the manual-list part and its early returns, set `ended ??= { kind: manual list active ? null : live?.kind ?? null, at: Date.now() }`. If `live` differs from `target()`, stop the retry and clear `failing`, as is done today for a manual list that was not applied. Save.
  - `roundStarted(layer, at)`: take and clear `ended`. Put the round on `history`, unless the newest one has the same layer and starts within `ROUND_TOLERANCE`; then do nothing more. If `ended.kind` is set and `layer` is one of `live.entries` (part before `|`, case-insensitive): `step += 1, draw = null, posted = null`. Otherwise, if the waiting step has `maps` and `hitsRepeat(...)`: `draw = null`. `map` of a round is `mapName` from the index, else the part before the first `_`.
  - `onNewGame` order: `roundStarted`, `planRotation`, `finishRound` (manual list, writes the rotation's list right away through `wanted`), then `rotationTick`. After a manual list set `posted = null`.
  - `rotationTick`, when `ended` is set after the lock: go on only if `matchStartTime > ended.at`, with `roundStarted(await currentLayerId(), matchStart)`; else return.
  - `recover`: with `ended` set, either the same check, or `armLock(ended.at)`. Without `ended`, record the running round. Load the file first, `hitsRepeat` needs its `noRepeat`.
- [ ] **Step 4: Run all tests.** Expected: pass.
- [ ] **Step 5: Commit** `feat: move the rotation on after each vote`

---

### Task 7: After-seed list

**Files:** Modify `map-vote-next.js` (`planRotation`, `target`, `roundStarted`, `rotationLabel`); test.

**Interfaces:** Produces `state.rotation.seedKey`, `seedDraw` (as `stepKey`, `draw`); `inSeedRound() → boolean`: `history[0]` has `gamemode === 'Seed'` in the index, or matches `/_seed_/i` for layers the index does not know.

- [ ] **Step 1: Write the failing tests**

```js
const SEEDING = 'Current level is Harju, layer is Harju_Seed_v1, factions CAF RGF';
const withSeed = (afterSeed) => rotationFile({ rotations: { ...rotationFile().rotations, evening: { ...rotationFile().rotations.evening, noRepeat: { map: 1 }, afterSeed } } });

test('after seed: own vote, then the waiting step', async (t) => {
  clock(t, EVE);
  const env = await rotEnv(EVE, { rotation: withSeed({ layers: ['Skorpo_RAAS_v1', 'Narva_RAAS_v1'] }), currentMap: SEEDING });
  t.after(() => env.plugin.unmount());
  assert.equal(env.file(), listFile('Skorpo_RAAS_v1', 'Narva_RAAS_v1'));
  assert.match(env.channel.sent.at(-1), /Next vote \(evening, after seed\)/);
  await env.plugin.onRoundEnded();
  await newGame(env, 'Skorpo_RAAS_v1');
  assert.equal(stepOf(env), 0);
  assert.equal(env.file(), listFile('Kokan_AAS_v1', 'Mestia_AAS_v1'));
  assert.match(env.channel.sent.at(-1), /Next vote \(evening, step 1\/2\)/);
});

test('after seed: another seed round keeps it, maps follow noRepeat, no afterSeed means the step', async (t) => {
  clock(t, EVE);
  const env = await rotEnv(EVE, { rotation: withSeed({ maps: ['Mestia', 'Kokan', 'Harju'], modes: ['AAS'] }), currentMap: SEEDING });
  t.after(() => env.plugin.unmount());
  assert.equal(env.file(), listFile('Mestia_AAS_v1', 'Kokan_AAS_v1')); // seeding on Harju right now
  await env.plugin.onRoundEnded();
  await newGame(env, 'Gorodok_Seed_v1'); // low players pool; not in the index
  assert.equal(env.file(), listFile('Mestia_AAS_v1', 'Kokan_AAS_v1'));
  const plain = await rotEnv(EVE, { currentMap: SEEDING });
  t.after(() => plain.plugin.unmount());
  assert.equal(plain.file(), listFile('Kokan_AAS_v1', 'Mestia_AAS_v1'));
});
```

- [ ] **Step 2: Run them.** Expected: FAIL, the step's list is on the server.
- [ ] **Step 3: Implement.** `target()` is `{ kind: 'seed', entries: seedDraw }` if `inSeedRound()` and there is a `seedDraw`, else the step. `planRotation` draws `afterSeed` like a step, but only during a seed round. In `roundStarted`, `ended.kind === 'seed'` with a hit clears `seedDraw` and leaves `step` alone; `hitsRepeat` applies to `seedDraw` too.
- [ ] **Step 4: Run all tests.** Expected: pass.
- [ ] **Step 5: Commit** `feat: own vote list after a seed round`

---

### Task 8: Commands, messages, README

**Files:** Modify `map-vote-next.js` (`cmdStatus`, `cmdReset`, `finishRound`, `discard`), `README.md`; test.

**Interfaces:** Consumes `rotationLabel()`, `activeEntry(...).next`.

- [ ] **Step 1: Write the failing test**

```js
test('status and reset know the rotation', async (t) => {
  clock(t, EVE);
  const env = await rotEnv(EVE);
  t.after(() => env.plugin.unmount());
  const status = async () => { const i = interaction('status'); await env.plugin.onInteraction(i); return text(i); };
  assert.match(await status(), /\*\*Rotation:\*\* evening, step 1\/2:\n1\. `Kokan_AAS_v1`\n2\. `Mestia_AAS_v1`/);
  assert.match(await status(), /\*\*Next change:\*\* Wed 10:00 → day/);
  await setVia(env, ['Harju_AAS_v1']);
  assert.match(await status(), /Admin list[\s\S]*Harju_AAS_v1[\s\S]*Rotation:\*\* evening, step 1\/2/);
  await env.plugin.onInteraction(interaction('reset'));
  assert.equal(env.file(), listFile('Kokan_AAS_v1', 'Mestia_AAS_v1'));
  assert.ok(env.channel.sent.some((m) => m.includes('reset the admin list. The rotation goes on (evening, step 1/2).')));
  assert.ok(!env.channel.sent.some((m) => /default list (is )?active/i.test(m)));
  setRotation(env, '{');
  await tick(env);
  assert.match(await status(), /Rotation file rejected, the last valid version is in use/);
});
```

- [ ] **Step 2: Run it.** Expected: FAIL.
- [ ] **Step 3: Implement.** With a rotation in force, `The default list is active (again).` becomes `The rotation goes on (<label>).` in `cmdReset`, `finishRound` and `discard`. The status also shows the after-seed list during a seed round, and `**Rotation:** none right now, the default list applies.` for `null`. Without `rotationPath` the status is unchanged.
- [ ] **Step 4: README.** Installation: copy **both** files, and why the second one ends in `.mjs`. Option `rotationPath`. New section "Rotation": example and key table from the spec, when a step is done, after seed, edits while running, one note that `null` pauses it, how to switch it off for good (clear `rotationPath`, restart once). Requirements: `FirstLayer` set to a seed layer; `LayerOptionsNumber=6`; `UniqueMap=false` only for two layers of one map; `NightTime` makes the rotation wait; repeated factions via `FactionSkipRounds` / `FactionSetupSkipRounds`; turn off AfterSeedLayer when using `afterSeed`. No word about `exclude` yet.
- [ ] **Step 5: Run all tests.** Expected: pass.
- [ ] **Step 6: Commit** `feat: rotation in status, reset and README`

---

### Task 9: Exclude factions and units

**Gate:** needs the result of the three-step server test in the spec ("To be tested on a real server"). Start only if steps 1 and 2 both worked. Otherwise stop and go back to the operator; Tasks 1–8 are complete without this one. Until then `exclude` is an unknown key and the file is rejected, so nobody relies on an exclusion that does not happen.

**Files:** Modify `map-vote-next-rotation.mjs`, `map-vote-next.js` (`FILES`, `files`, `absent`, `looksTruncated`, `wanted`, `sync`, `applyRotation`, `cmdStatus`), `README.md`; test.

**Interfaces:** Produces `rotations.<name>.exclude: string[]` in `Config` (default `[]`); `renderExclusions(rules: string[], backup: Buffer) → Buffer` (marker line, operator's content, then one rule per line, in the file's own line ending); state fields `excludedBackup`, `rotation.exclude`, `rotation.liveExclude`.

- [ ] **Step 1: Write the failing tests**

```js
const EXCLUDED = '// header\r\n//CAF\r\nMEI'; // no line break at the end
const withExclude = (exclude) => rotationFile({ rotations: { ...rotationFile().rotations, evening: { ...rotationFile().rotations.evening, exclude } } });

test('exclude: rules are checked against all layers', () => {
  assert.deepEqual(parse(withExclude(['caf', 'RGF+armored', '+airassault'])).config.rotations.get('evening').exclude, ['CAF', 'RGF+Armored', '+AirAssault']);
  assert.match(parse(withExclude(['XYZ'])).errors[0], /rotations\.evening\.exclude: unknown faction "XYZ"/);
  assert.match(parse(withExclude(['CAF+AirAssault'])).errors[0], /unknown unit/);
});

test('exclude: added to the operator\'s rules, stays during a manual list, restored byte for byte', async (t) => {
  const go = clock(t, EVE);
  const filePath = folderWith({ 'ExcludedFactions.cfg': EXCLUDED });
  const env = await rotEnv(EVE, { filePath, rotation: withExclude(['CAF', '+AirAssault']) });
  t.after(() => env.plugin.unmount());
  const live = `${MARKER}\r\n${EXCLUDED}\r\nCAF\r\n+AirAssault\r\n`;
  assert.equal(sibling(env, 'ExcludedFactions.cfg'), live);
  assert.equal(env.rcon.calls.length, 1); // together with the list
  await setVia(env, ['Harju_AAS_v1']);
  assert.equal(sibling(env, 'ExcludedFactions.cfg'), live);
  go('2026-12-23T10:01:00Z'); // "day" excludes nothing; the manual list is still waiting
  await tick(env);
  assert.equal(sibling(env, 'ExcludedFactions.cfg'), EXCLUDED);
  assert.equal(env.row().excludedBackup, null);
});

test('exclude: an empty file is fine, a missing one is reported and not created', async (t) => {
  clock(t, EVE);
  const empty = await rotEnv(EVE, { filePath: folderWith({ 'ExcludedFactions.cfg': '' }), rotation: withExclude(['CAF']) });
  t.after(() => empty.plugin.unmount());
  assert.equal(sibling(empty, 'ExcludedFactions.cfg'), `${MARKER}\nCAF\n`);
  const none = await rotEnv(EVE, { rotation: withExclude(['CAF']) });
  t.after(() => none.plugin.unmount());
  await tick(none);
  assert.equal(none.file(), listFile('Kokan_AAS_v1', 'Mestia_AAS_v1')); // the rest runs on
  assert.equal(none.channel.sent.filter((m) => /ExcludedFactions\.cfg.*not found/.test(m)).length, 1);
  assert.equal(fs.existsSync(path.join(path.dirname(none.filePath), 'ExcludedFactions.cfg')), false);
});

test('exclude: without it ExcludedFactions.cfg is not touched', async (t) => {
  clock(t, EVE);
  const env = await rotEnv(EVE, { filePath: folderWith({ 'ExcludedFactions.cfg': EXCLUDED }) });
  t.after(() => env.plugin.unmount());
  assert.equal(sibling(env, 'ExcludedFactions.cfg'), EXCLUDED);
  assert.equal(env.row().excludedBackup ?? null, null);
});
```

- [ ] **Step 2: Run them.** Expected: FAIL, `unknown key "exclude"`.
- [ ] **Step 3: Implement.** `files()` includes `ExcludedFactions.cfg` only while the rotation in force excludes something or `excludedBackup` exists; the backup is dropped once the operator's version is back. For this file, an empty content is a valid version unless `torn` says a write failed. `planRotation` sets `rotation.exclude`; `sync` sets `liveExclude` and also reloads if the two differ. `applyRotation` syncs on a changed `exclude` even while a manual list is active. If the file is missing, tell the channel once: `⚠️ ExcludedFactions.cfg not found at <fileWhere(f)>, the exclusions do not apply.` Status: `**Excluded:** CAF, +AirAssault`.
- [ ] **Step 4: README.** Key `exclude`; applies to both teams and to `AdminSetNextLayer`; the operator's own entries stay.
- [ ] **Step 5: Run all tests.** Expected: pass.
- [ ] **Step 6: Commit** `feat: exclude factions and units per rotation`
