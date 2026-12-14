# MapVoteNext Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** SquadJS-Plugin `MapVoteNext`, mit dem Admins per Discord-Slash-Befehl die Layer des nächsten Map-Votes setzen; das Plugin schreibt `LayerVoting.cfg`, lädt sie per RCON neu und stellt nach dem Vote die gesicherte Datei wieder her, crash-fest über die Datenbank.

**Architecture:** Eine Datei `map-vote-next.js` (ESM, `export default class MapVoteNext extends DiscordBasePlugin`) mit benannten, reinen Hilfsfunktionen (Prüfung, Dateiinhalt, Fingerabdruck, Autovervollständigung) und einer Klasse, die alle Zustandsänderungen über eine Promise-Warteschlange serialisiert. Der Zustand liegt als **eine JSON-Zeile pro Server** in der Tabelle `MapVoteNext_State`. Ein `node --test`-Test lädt das Plugin samt Stubs aus einem Temp-Verzeichnis, ohne SquadJS-Installation.

**Tech Stack:** Node ≥ 20 (SquadJS), ESM, discord.js v14 (aus SquadJS), sequelize v6 (aus SquadJS), `ssh2-sftp-client` / `basic-ftp` (aus SquadJS, dynamisch importiert), `node:test`.

**Spec:** `docs/superpowers/specs/2026-12-14-map-vote-next-design.md` (Abschnittsnummern unten verweisen darauf)

## Global Constraints

- Keine Zugangsdaten in `optionsSpecification`; Zugangsdaten nie loggen (SquadJS schickt Plugin-Options an die API).
- `mount()`, `prepareToMount()` und jeder Event-/Interaction-Listener dürfen **nie** werfen oder rejecten (ein Fehler beendet SquadJS).
- Listener nur mit `removeListener` entfernen, nie `removeEventListener`.
- Markierungszeile exakt: `// MapVoteNext: written by SquadJS plugin, restored after the next vote`
- Fingerabdruck-Toleranz 5 min, Altersgrenze 2,5 h, Sperre 10 min nach `ROUND_ENDED`, Retry alle 60 s, DB-Retry bis 5× bei `SQLITE_BUSY`/Lock mit 200 ms + Zufall.
- RCON-Befehl nur `AdminReloadServerConfig`.
- Option-Standard `layerSources`: `['https://raw.githubusercontent.com/fantinodavide/SquadLayerList/main/layers.json']`; `layerCount` Standard 6, auf 1–25 begrenzt.
- Discord-Texte auf Deutsch; Fehler ephemeral, Erfolg und Status sichtbar im Kanal.
- Commits als `Hans-Vader <68876415+Hans-Vader@users.noreply.github.com>` (repo-lokal), Nachricht endet mit `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **Transport, RCON oder DB beim Start nicht erreichbar:** `prepareToMount()`/`mount()` resolven trotzdem, Fehler wird einmal gemeldet, Retry läuft, `unmount()` stoppt ihn. → Task 2 `mount never throws`.
2. **Fehler in async Listenern** (abgelaufene Interaction, `reply` wirft): nie ein unhandled rejection. → Task 3 `handler errors never escape`.
3. **Doppelte `ROUND_ENDED`/`NEW_GAME`:** zweites Event ändert nichts, keine zweite Meldung. → Task 2 `full round`.
4. **Discord-Client bei `prepareToMount()` noch nicht bereit:** Befehl wird beim Ready-Event registriert. → Task 3 `registers after ready`.
5. **Layer-Quelle offline:** Start läuft, `set` antwortet klar, Autovervollständigung antwortet sofort mit `[]` statt auf `fetch` zu warten (Discord gibt 3 s). → Task 3 `layer source offline`.

---

### Task 0: Branch, Identität, Repo-Hygiene

**Files:**
- Create: `.gitignore`
- Delete: `map-vote-next-plugin.js`

- [ ] **Step 1:** `git switch -c feature/map-vote-next`; `git config user.name Hans-Vader`; `git config user.email 68876415+Hans-Vader@users.noreply.github.com` (repo-lokal, nur falls `git config user.name` ≠ `Hans-Vader`).
- [ ] **Step 2:** `.gitignore` mit genau: `SquadJS-master/`, `squad-layer-voter-discord-bot-master/`, `squadjs-team-balancer-legacy/`, `*.zip`, `.idea/`.
- [ ] **Step 3:** `git rm map-vote-next-plugin.js`
- [ ] **Step 4:** Prüfen: `git status --short` zeigt nur `.gitignore`, `docs/`, gelöschte `map-vote-next-plugin.js`.
- [ ] **Step 5: Commit**

```bash
git add .gitignore docs/
git commit -m "chore: drop broken WIP plugin, add design and plan"
```

---

### Task 1: Reine Hilfsfunktionen + Test-Harness

**Files:**
- Create: `map-vote-next.js` (Hilfsfunktionen, Klassen-Gerüst mit statischen Gettern)
- Create: `test/map-vote-next.test.mjs`

**Interfaces:**
- Produces (benannte Exporte aus `map-vote-next.js`):
  - `MARKER: string`
  - `buildLayerIndex(sources: object[][]): Map<string, { rawName: string, teams: { 1: string[], 2: string[] } }>` — Schlüssel `rawName.toLowerCase()`; Layer-Objekte aus `layers.json` `Maps[]` mit `rawName` (Rückfall `Name`), `factions[].factionId`, `factions[].availableOnTeams`; erste Quelle gewinnt.
  - `validateEntries(raw: string[], index): { entries: string[], errors: string[] }` — 5.6; ein Fehler pro fehlerhaftem Eintrag, jeder Fehlertext beginnt mit dem Roh-Eintrag; `entries` in Schreibweise der Quelle.
  - `renderList(entries: string[], backup: Buffer|null): Buffer` — `MARKER`, dann Einträge, jede Zeile mit Zeilenende; `\r\n`, wenn `backup` `\r\n` enthält, sonst `\n`.
  - `isMarked(buf: Buffer|string|null): boolean` — Inhalt beginnt mit `MARKER`.
  - `sameRound(list: { matchStart: number|null, setAt: number }, matchStartTime: Date|null|undefined, now = Date.now()): boolean` — beide Startzeiten bekannt: `|Δ| ≤ 5 min`; sonst `now − setAt ≤ 2,5 h`.
  - `suggest(value: string, index): { name: string, value: string }[]` — max. 25; ohne `|`: Layer, deren `rawName` den Text (ohne Groß/klein) enthält; mit `|`: Fraktionen des Layers für Team = Anzahl `|` (1 oder 2), als vollständiger Eintrag in Quell-Schreibweise; > 2 `|` oder unbekannter Layer → `[]`.
  - `export default class MapVoteNext extends DiscordBasePlugin` mit `static description`, `static defaultEnabled` (`false`), `static optionsSpecification` (6.1: `...DiscordBasePlugin.optionsSpecification`, `database` mit `connector: 'sequelize'`, `channelID`, `adminRoleIDs`, `layerVotingPath`, `layerSources`, `layerCount`).
- Imports im Plugin: `import Sequelize from 'sequelize'` (`const { DataTypes } = Sequelize`), `import { Events } from 'discord.js'`, `import DiscordBasePlugin from './discord-base-plugin.js'`, `node:fs`, `node:stream`.

- [ ] **Step 1: Test-Harness schreiben** (oben in `test/map-vote-next.test.mjs`). Es baut ein Temp-Verzeichnis mit Stubs, damit das Plugin ohne SquadJS lädt:

```js
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mvn-'));
const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(TMP, rel)), { recursive: true }); fs.writeFileSync(path.join(TMP, rel), text); };
put('package.json', '{"type":"module"}');
put('node_modules/sequelize/package.json', '{"name":"sequelize","type":"module","main":"index.js"}');
put('node_modules/sequelize/index.js', "export default { DataTypes: { INTEGER: 'INTEGER', TEXT: 'TEXT' } };");
put('node_modules/discord.js/package.json', '{"name":"discord.js","type":"module","main":"index.js"}');
put('node_modules/discord.js/index.js', "export const Events = { ClientReady: 'ready', InteractionCreate: 'interactionCreate' };");
put('plugins/discord-base-plugin.js', `export default class DiscordBasePlugin {
  static get optionsSpecification() { return { discordClient: { required: true, connector: 'discord', default: 'discord' } }; }
  constructor(server, options, connectors) {
    this.server = server; this.options = {};
    for (const [k, o] of Object.entries(this.constructor.optionsSpecification))
      this.options[k] = o.connector ? connectors[options[k]] : (k in options ? options[k] : o.default);
  }
  async prepareToMount() { this.channel = await this.options.discordClient.channels.fetch(this.options.channelID); }
  async sendDiscordMessage(m) { await this.channel.send(m); }
  verbose() {}
}`);
fs.copyFileSync(path.join(ROOT, 'map-vote-next.js'), path.join(TMP, 'plugins/map-vote-next.js'));
const mod = await import(pathToFileURL(path.join(TMP, 'plugins/map-vote-next.js')));
const { default: MapVoteNext, MARKER, buildLayerIndex, validateEntries, renderList, isMarked, sameRound, suggest } = mod;

const LAYERS = { Maps: [
  { rawName: 'Gorodok_RAAS_v1', factions: [{ factionId: 'CAF', availableOnTeams: [1, 2] }, { factionId: 'RGF', availableOnTeams: [2] }] },
  { rawName: 'AlBasrah_AAS_v1', factions: [{ factionId: 'USA', availableOnTeams: [1] }, { factionId: 'MEA', availableOnTeams: [2] }] }
] };
const IDX = buildLayerIndex([LAYERS.Maps]);
```

- [ ] **Step 2: Failing Tests schreiben**

```js
test('validateEntries normalizes case', () => {
  assert.deepEqual(validateEntries(['gorodok_raas_v1', 'AlBasrah_AAS_v1|usa|mea'], IDX),
    { entries: ['Gorodok_RAAS_v1', 'AlBasrah_AAS_v1|USA|MEA'], errors: [] });
});
test('validateEntries reports every bad entry', () => {
  const raw = ['Nope_v1', 'Gorodok_RAAS_v1|CAF', 'Gorodok_RAAS_v1|RGF|CAF', 'AlBasrah_AAS_v1', 'albasrah_aas_v1'];
  const { errors } = validateEntries(raw, IDX);
  assert.equal(errors.length, 4); // unbekannt, Format, RGF nicht Team 1, doppelt
  for (const [i, r] of [[0, raw[0]], [1, raw[1]], [2, raw[2]], [3, raw[4]]]) assert.ok(errors[i].startsWith(r));
});
test('renderList keeps the backup line ending', () => {
  assert.equal(renderList(['A', 'B'], Buffer.from('x\r\n')).toString(), `${MARKER}\r\nA\r\nB\r\n`);
  assert.equal(renderList(['A'], Buffer.from('x\n')).toString(), `${MARKER}\nA\n`);
  assert.equal(renderList(['A'], null).toString(), `${MARKER}\nA\n`);
});
test('isMarked', () => {
  assert.equal(isMarked(renderList(['A'], null)), true);
  assert.equal(isMarked(Buffer.from('A\n')), false);
  assert.equal(isMarked(null), false);
});
test('sameRound uses 5 min tolerance, 2.5 h fallback', () => {
  const T = Date.now() - 20 * 60e3, now = Date.now();
  assert.equal(sameRound({ matchStart: T, setAt: now }, new Date(T + 4 * 60e3)), true);
  assert.equal(sameRound({ matchStart: T, setAt: now }, new Date(T + 6 * 60e3)), false);
  assert.equal(sameRound({ matchStart: null, setAt: now - 2 * 3600e3 }, null), true);
  assert.equal(sameRound({ matchStart: T, setAt: now - 3 * 3600e3 }, undefined), false);
});
test('suggest layers and factions per team', () => {
  assert.deepEqual(suggest('goro', IDX), [{ name: 'Gorodok_RAAS_v1', value: 'Gorodok_RAAS_v1' }]);
  assert.deepEqual(suggest('gorodok_raas_v1|', IDX).map((s) => s.value), ['Gorodok_RAAS_v1|CAF']);
  assert.deepEqual(suggest('Gorodok_RAAS_v1|CAF|', IDX).map((s) => s.value), ['Gorodok_RAAS_v1|CAF|CAF', 'Gorodok_RAAS_v1|CAF|RGF']);
  assert.deepEqual(suggest('x|y|z|', IDX), []);
});
test('buildLayerIndex: first source wins', () => {
  const idx = buildLayerIndex([[{ rawName: 'A_v1', factions: [{ factionId: 'X', availableOnTeams: [1] }] }],
    [{ rawName: 'a_v1', factions: [{ factionId: 'Y', availableOnTeams: [1] }] }]]);
  assert.deepEqual(idx.get('a_v1').teams[1], ['X']);
});
test('plugin contract', () => {
  assert.equal(MapVoteNext.defaultEnabled, false);
  assert.deepEqual(Object.keys(MapVoteNext.optionsSpecification).sort(),
    ['adminRoleIDs', 'channelID', 'database', 'discordClient', 'layerCount', 'layerSources', 'layerVotingPath']);
});
```

- [ ] **Step 3:** Run `node --test test/map-vote-next.test.mjs` → FAIL (`map-vote-next.js` fehlt).
- [ ] **Step 4:** Hilfsfunktionen und Klassen-Gerüst in `map-vote-next.js` implementieren (Signaturen oben). Pflichtoptionen mit leerem Standard (`''`, `[]`), damit `BasePlugin` nicht wirft.
- [ ] **Step 5:** Run `node --test test/map-vote-next.test.mjs` → PASS.
- [ ] **Step 6: Commit** `git add map-vote-next.js test/ && git commit -m "feat: layer validation, file rendering and round fingerprint helpers"`

---

### Task 2: Zustand, Transport, Abgleich, Rundenwechsel, Start-Wiederherstellung

**Files:**
- Modify: `map-vote-next.js` (Klasse)
- Modify: `test/map-vote-next.test.mjs`

**Interfaces:**
- Consumes: Task 1 Exporte.
- Produces (Instanz-API, Tests und Task 3 nutzen sie):
  - `this.model` = `options.database.define('MapVoteNext_State', { server: { type: DataTypes.INTEGER, primaryKey: true }, data: { type: DataTypes.TEXT } }, { timestamps: false })` im Konstruktor; genutzt nur `sync()`, `findByPk(id)` → `{ data } | null`, `upsert({ server, data })`.
  - `this.state = { backup: { b64: string, at: number } | null, list: List | null }`, `List = { entries: string[], setterId: string, setterName: string, setAt: number, matchStart: number|null, applied: boolean, roundEndedAt: number|null, done?: boolean }`. `done` = „Sicherung zurückschreiben, dann Liste löschen“ steht aus. DB-Zeile: `{ server: server.options.id, data: JSON.stringify(state) }`.
  - `enqueue(fn: () => Promise<T>): Promise<T>` — eine Promise-Kette; ein Fehler bricht die Kette nicht.
  - `save(): Promise<void>` (wirft) und `saveSafe(): Promise<void>` (loggt) — Upsert mit DB-Retry (5×, nur wenn Fehlermeldung `/SQLITE_BUSY|database is locked|lock wait timeout|deadlock/i` trifft, Pause 200 ms + `Math.random() * 200`).
  - `readFile(): Promise<Buffer|null>` (fehlende Datei → `null`), `writeFile(buf: Buffer): Promise<void>` — nach `server.options.logReaderMode`: `tail` → `fs.promises`; `sftp` → `(await import('ssh2-sftp-client')).default`, `connect(server.options.sftp)`, `exists`/`get`/`put(buf, path)`, `end()` im `finally`; `ftp` → `(await import('basic-ftp')).Client`, `access(server.options.ftp)`, `downloadTo(writable, path)` (Code 550 → `null`), `uploadFrom(Readable.from([buf]), path)`, `close()` im `finally`.
  - `sync(): Promise<void>` (wirft) — 5.3: keine Liste → nichts; `list.done` → `restoreFile()`, dann `state.list = null`, `saveSafe()`; `list.roundEndedAt` → nichts (Vote läuft); sonst lesen → unmarkiert: Sicherung erneuern → `renderList(entries, backupBuf)` ≠ Datei: schreiben → bei Schreiben oder `!applied`: `rcon.execute('AdminReloadServerConfig')`, `applied = true`, `saveSafe()`.
  - `restoreFile(): Promise<void>` — lesen; unmarkiert → wird Sicherung (5.2), nichts schreiben; markiert/fehlend → Sicherung schreiben + Reload; keine Sicherung → wirft.
  - `runSync(): Promise<boolean>` — `sync()` mit `this.lastSync = { ok, at, error? }`; Fehler → `this.retryTimer = setTimeout(() => this.enqueue(() => this.runSync()), 60e3)`, nur beim ersten (`!this.failing`) Kanalmeldung mit „fehlgeschlagen“, dann `this.failing = true`; Erfolg nach Fehler → Erfolgsmeldung, `failing = false`, Timer weg. Nie werfen. RCON-Antwort auf `verbose` Stufe 2 loggen.
  - `onRoundEnded` bei nicht angewendeter Liste (verpasst): `clearTimeout`, `retryTimer = null`, `failing = false` — die Verpasst-Meldung bei `NEW_GAME` ersetzt die Erfolgsmeldung.
  - `discard(reason: string): Promise<void>` — `list.done = true`, `saveSafe()`, Meldung `<@setterId> … verworfen: <reason> … Standardliste …`, `runSync()`.
  - `locked(): boolean` (`Date.now() < this.lockedUntil`), `this.lockedUntil: number`, `this.retryTimer`.
  - `onRoundEnded(): Promise<void>`, `onNewGame(): Promise<void>` — gebunden im Konstruktor, laufen über `enqueue`, nie rejecten; Verhalten 5.4 (Meldungen enthalten: verbraucht → „Standardliste wieder aktiv“, verpasst → `<@setterId>` + „nicht beim Server angekommen“, ohne Rundenende → `discard(...)`). Fallback bei Fehler in `onNewGame`: `list.done = true` + `runSync()`.
  - `recover(): Promise<void>` — 5.8; ohne Liste: `readFile()`, unmarkiert → Sicherung (`saveSafe`), markiert ohne Sicherung → Warnung im Kanal. Gleiche Runde → `runSync()` + Meldung „Nach Neustart wiederhergestellt“. Verbraucht/verpasst und `matchStartTime > roundEndedAt` → wie `NEW_GAME`, sonst `lockedUntil = roundEndedAt + 10 min`.
  - `prepareToMount()`: `super`, `model.sync()` (Fehler loggen, nicht werfen). `mount()`: `server.on('ROUND_ENDED'|'NEW_GAME')`, dann `await this.enqueue(() => this.recover())` in `try/catch`. `unmount()`: `removeListener` für beide, `clearTimeout(this.retryTimer)`, `this.retryTimer = null`.

- [ ] **Step 1: Fakes ins Harness** — `makeEnv(opts)` baut alles und gibt `{ plugin, server, client, channel, rcon, db, rows, filePath, file(), row() }` zurück; jeder Test ruft `t.after(() => env.plugin.unmount())`:

```js
const T0 = Date.now() - 20 * 60e3;
const ORIGINAL = 'Gorodok_RAAS_v1\r\nAlBasrah_AAS_v1\r\n';
async function makeEnv({ file = ORIGINAL, state, ready = true, fetchFails = false, layerCount = 2, filePath, rconFails = 0, dbFailNext = 0 } = {}) {
  filePath ??= path.join(fs.mkdtempSync(path.join(TMP, 'srv-')), 'LayerVoting.cfg');
  if (file !== null) fs.writeFileSync(filePath, file); // file: null → keine Datei anlegen
  globalThis.fetch = async () => { if (fetchFails) throw new Error('offline'); return { ok: true, json: async () => LAYERS }; };
  const rcon = { calls: [], failNext: rconFails, async execute(c) { this.calls.push(c); if (this.failNext-- > 0) throw new Error('rcon down'); } };
  const server = Object.assign(new EventEmitter(), { options: { id: 1, logReaderMode: 'tail' }, matchStartTime: new Date(T0), nextLayerToBeVoted: true, rcon, updateServerInformation: async () => {} });
  const rows = new Map(state ? [[1, JSON.stringify(state)]] : []);
  const db = { failNext: dbFailNext, failMsg: 'SQLITE_BUSY: database is locked',
    define: () => ({ sync: async () => {}, findByPk: async (id) => (rows.has(id) ? { data: rows.get(id) } : null),
      upsert: async (v) => { if (db.failNext-- > 0) throw new Error(db.failMsg); rows.set(v.server, v.data); } }) };
  const channel = { id: 'chan', guildId: 'guild', sent: [], send: async (m) => { channel.sent.push(typeof m === 'string' ? m : m.content); } };
  const client = Object.assign(new EventEmitter(), { created: [], isReady: () => ready, channels: { fetch: async () => channel },
    application: { commands: { create: async (data, guildId) => { client.created.push({ data, guildId }); } } } });
  const plugin = new MapVoteNext(server, { discordClient: 'discord', database: 'sqlite', channelID: 'chan', adminRoleIDs: ['admin'], layerVotingPath: filePath, layerCount }, { discord: client, sqlite: db });
  await plugin.prepareToMount();
  await plugin.mount();
  return { plugin, server, client, channel, rcon, db, rows, filePath, file: () => fs.readFileSync(filePath, 'utf8'), row: () => JSON.parse(rows.get(1)) };
}
const backupOf = (text) => ({ b64: Buffer.from(text).toString('base64'), at: Date.now() });
const listOf = (over = {}) => ({ entries: ['AlBasrah_AAS_v1'], setterId: 'u1', setterName: 'Admin', setAt: Date.now(), matchStart: T0, applied: false, roundEndedAt: null, ...over });
```

- [ ] **Step 2: Failing Tests schreiben**

```js
test('mount takes the backup from an unmarked file', async (t) => {
  const env = await makeEnv(); t.after(() => env.plugin.unmount());
  assert.equal(Buffer.from(env.row().backup.b64, 'base64').toString(), ORIGINAL);
  assert.equal(env.file(), ORIGINAL);
  assert.deepEqual(env.rcon.calls, []);
});
test('full round: restore after restart, consume, restore at NEW_GAME, duplicates ignored', async (t) => {
  const env = await makeEnv({ state: { backup: backupOf(ORIGINAL), list: listOf() } }); t.after(() => env.plugin.unmount());
  assert.equal(env.file(), `${MARKER}\r\nAlBasrah_AAS_v1\r\n`);
  assert.deepEqual(env.rcon.calls, ['AdminReloadServerConfig']);
  assert.equal(env.row().list.applied, true);
  assert.ok(env.channel.sent.some((m) => m.includes('Nach Neustart wiederhergestellt')));
  await env.plugin.onRoundEnded(); await env.plugin.onRoundEnded();
  assert.equal(typeof env.row().list.roundEndedAt, 'number');
  assert.equal(env.plugin.locked(), true);
  await env.plugin.onNewGame();
  assert.equal(env.file(), ORIGINAL);
  assert.equal(env.row().list, null);
  assert.equal(env.plugin.locked(), false);
  assert.ok(env.channel.sent.at(-1).includes('Standardliste wieder aktiv'));
  const n = env.channel.sent.length; await env.plugin.onNewGame();
  assert.equal(env.channel.sent.length, n);
});
test('restart across a round boundary discards the list', async (t) => {
  const env = await makeEnv({ file: renderList(['AlBasrah_AAS_v1'], Buffer.from(ORIGINAL)).toString(),
    state: { backup: backupOf(ORIGINAL), list: listOf({ matchStart: T0 - 3600e3, applied: true }) } });
  t.after(() => env.plugin.unmount());
  assert.equal(env.file(), ORIGINAL);
  assert.equal(env.row().list, null);
  assert.ok(env.channel.sent.some((m) => m.includes('<@u1>') && m.includes('verworfen')));
});
test('NEW_GAME without ROUND_ENDED discards', async (t) => {
  const env = await makeEnv({ state: { backup: backupOf(ORIGINAL), list: listOf() } }); t.after(() => env.plugin.unmount());
  await env.plugin.onNewGame();
  assert.equal(env.file(), ORIGINAL);
  assert.ok(env.channel.sent.at(-1).includes('<@u1>') && env.channel.sent.at(-1).includes('verworfen'));
});
test('missed list: reload failed until round end', async (t) => {
  const env = await makeEnv({ rconFails: 1, state: { backup: backupOf(ORIGINAL), list: listOf() } }); t.after(() => env.plugin.unmount());
  assert.equal(env.row().list.applied, false);
  assert.equal(env.channel.sent.filter((m) => m.includes('fehlgeschlagen')).length, 1);
  assert.notEqual(env.plugin.retryTimer, null);
  await env.plugin.onRoundEnded();
  assert.equal(env.plugin.retryTimer, null);
  await env.plugin.onNewGame();
  assert.equal(env.file(), ORIGINAL);
  assert.ok(env.channel.sent.at(-1).includes('<@u1>') && env.channel.sent.at(-1).includes('nicht beim Server angekommen'));
});
test('consumed list after restart', async (t) => {
  const newMatch = await makeEnv({ file: renderList(['AlBasrah_AAS_v1'], Buffer.from(ORIGINAL)).toString(),
    state: { backup: backupOf(ORIGINAL), list: listOf({ applied: true, roundEndedAt: T0 - 60e3 }) } });
  t.after(() => newMatch.plugin.unmount());
  assert.equal(newMatch.file(), ORIGINAL);
  assert.equal(newMatch.row().list, null);
  const voting = await makeEnv({ state: { backup: backupOf(ORIGINAL), list: listOf({ applied: true, roundEndedAt: Date.now() - 60e3 }) } });
  t.after(() => voting.plugin.unmount());
  assert.equal(voting.plugin.locked(), true);
  assert.equal(voting.file(), ORIGINAL); // unangetastet
});
test('mount never throws', async (t) => {
  const env = await makeEnv({ filePath: path.join(TMP, 'missing-dir', 'LayerVoting.cfg'), file: null,
    state: { backup: backupOf(ORIGINAL), list: listOf() } });
  assert.notEqual(env.plugin.retryTimer, null);
  await env.plugin.unmount();
  assert.equal(env.plugin.retryTimer, null);
});
test('SQLITE_BUSY is retried', async (t) => {
  const env = await makeEnv({ dbFailNext: 2 }); t.after(() => env.plugin.unmount());
  assert.ok(env.rows.has(1));
});
```

- [ ] **Step 3:** Run `node --test test/map-vote-next.test.mjs` → neue Tests FAIL.
- [ ] **Step 4:** Instanz-API laut Interfaces implementieren.
- [ ] **Step 5:** Run `node --test test/map-vote-next.test.mjs` → alle PASS, Prozess endet ohne Hängen (Timer sauber gestoppt).
- [ ] **Step 6:** `grep -n removeEventListener map-vote-next.js` → keine Ausgabe.
- [ ] **Step 7: Commit** `git add map-vote-next.js test/ && git commit -m "feat: persistent state, file sync, round-change safety net"`

---

### Task 3: Layer-Quelle und Discord-Befehl

**Files:**
- Modify: `map-vote-next.js`
- Modify: `test/map-vote-next.test.mjs`

**Interfaces:**
- Consumes: Task 1 Exporte; Task 2 `enqueue`, `save`, `saveSafe`, `readFile`, `runSync`, `locked`, `state`, `lastSync`, `lockedUntil`.
- Produces:
  - `loadLayers(): Promise<void>` — alle `layerSources` per `fetch(url, { signal: AbortSignal.timeout(15e3) })`, `json.Maps ?? json`, `this.layers = buildLayerIndex(...)`, Fehler je Quelle loggen. `ensureLayers(): Promise<void>` — nur wenn `this.layers.size === 0` und letzter Versuch > 60 s her.
  - `registerCommand(): Promise<void>` — `client.application.commands.create(data, this.channel.guildId)`; `data` = `{ name: 'nextvote', description, options: [{ type: 1, name: 'set', options: layer1…layerN als { type: 3, required: true, autocomplete: true } }, { type: 1, name: 'status' }, { type: 1, name: 'reset' }] }`, N = `layerCount` begrenzt auf 1–25. In `prepareToMount()`: `client.isReady()` → sofort, sonst `client.once(Events.ClientReady, …)`. Fehler loggen.
  - `onInteraction(interaction): Promise<void>` — gebunden, in `mount()` per `client.on(Events.InteractionCreate)`, in `unmount()` per `removeListener` entfernt. Reihenfolge: nicht `nextvote` oder `channelId !== channelID` → still return; Rolle (`member.roles.cache` oder Array) ∉ `adminRoleIDs` → ephemeral „Keine Berechtigung“; Autovervollständigung → `ensureLayers()` **nicht** awaiten, `respond(suggest(getFocused(), this.layers))`; sonst Unterbefehl. Alles in `try/catch`, nie rejecten.
  - `set`: Sperre → ephemeral „Vote läuft …“; `deferReply({ ephemeral: true })`; `await ensureLayers()`; leerer Index → „Layer-Quelle nicht erreichbar“; `validateEntries` Fehler → alle nennen; dann in `enqueue`: Sperre erneut prüfen; ohne aktive Liste Datei lesen (Lesefehler ignorieren), unmarkiert → Sicherung; keine Sicherung → „Keine Sicherung …“; `updateServerInformation()` (Fehler ignorieren); Liste bauen (`matchStart = server.matchStartTime?.getTime() ?? null`, Setzer = `user.id`, `member.displayName ?? user.username`); `save()` scheitert → alte Liste zurück, „Speichern fehlgeschlagen …“; dann `runSync()`; `editReply('Gesetzt.')` + sichtbare Kanalmeldung mit allen Einträgen, Ergebnis des Abgleichs und bei `nextLayerToBeVoted === false` der Warnung „… fest gesetzt …“.
  - `status`: sichtbares `reply` mit Phase, Liste (Setzer, `<t:…:R>`, Zustand aktiv/verbraucht/verpasst), Sicherung (Zeitpunkt oder „keine Sicherung“), `lastSync`, Warnung bei `nextLayerToBeVoted === false`.
  - `reset`: `deferReply({ ephemeral: true })`, in `enqueue`: Liste vorhanden → `done = true`, `saveSafe()`, `runSync()`; sonst `restoreFile()`; `editReply` + Kanalmeldung.

- [ ] **Step 1: Interaction-Fake ins Harness**

```js
function interaction(sub, values = {}, { roles = ['admin'], channelId = 'chan', focused, throws = false } = {}) {
  const log = [];
  const rec = (type) => async (payload) => { if (throws) throw new Error('Unknown interaction'); log.push({ type, payload }); };
  return { log, commandName: 'nextvote', channelId, user: { id: 'u1', username: 'admin' },
    member: { displayName: 'Admin', roles: { cache: new Map(roles.map((r) => [r, {}])) } },
    isChatInputCommand: () => focused === undefined, isAutocomplete: () => focused !== undefined,
    options: { getSubcommand: () => sub, getString: (n) => values[n] ?? null, getFocused: () => focused },
    reply: rec('reply'), deferReply: rec('defer'), editReply: rec('edit'), respond: rec('respond') };
}
const text = (i) => i.log.map((e) => (typeof e.payload === 'string' ? e.payload : e.payload?.content ?? '')).join('\n');
```

- [ ] **Step 2: Failing Tests schreiben**

```js
test('registers /nextvote with layerCount fields', async (t) => {
  const env = await makeEnv(); t.after(() => env.plugin.unmount());
  const [{ data, guildId }] = env.client.created;
  assert.equal(guildId, 'guild'); assert.equal(data.name, 'nextvote');
  const set = data.options.find((o) => o.name === 'set');
  assert.equal(set.options.length, 2);
  assert.ok(set.options.every((o) => o.required && o.autocomplete));
});
test('registers after ready', async (t) => {
  const env = await makeEnv({ ready: false }); t.after(() => env.plugin.unmount());
  assert.equal(env.client.created.length, 0);
  env.client.emit('ready'); await new Promise((r) => setImmediate(r));
  assert.equal(env.client.created.length, 1);
});
test('set happy path', async (t) => {
  const env = await makeEnv(); t.after(() => env.plugin.unmount());
  const i = interaction('set', { layer1: 'gorodok_raas_v1', layer2: 'AlBasrah_AAS_v1|usa|mea' });
  await env.plugin.onInteraction(i);
  assert.equal(env.file(), `${MARKER}\r\nGorodok_RAAS_v1\r\nAlBasrah_AAS_v1|USA|MEA\r\n`);
  assert.deepEqual(env.rcon.calls, ['AdminReloadServerConfig']);
  assert.equal(env.row().list.setterId, 'u1'); assert.equal(env.row().list.applied, true);
  assert.equal(env.row().list.matchStart, T0);
  assert.deepEqual(i.log[0], { type: 'defer', payload: { ephemeral: true } });
  assert.ok(env.channel.sent.at(-1).includes('AlBasrah_AAS_v1|USA|MEA'));
});
test('set rejections', async (t) => {
  const env = await makeEnv(); t.after(() => env.plugin.unmount());
  const run = async (values, opts) => { const i = interaction('set', values, opts); await env.plugin.onInteraction(i); return i; };
  const ok = { layer1: 'Gorodok_RAAS_v1', layer2: 'AlBasrah_AAS_v1' };
  assert.equal((await run(ok, { channelId: 'other' })).log.length, 0);
  assert.match(text(await run(ok, { roles: [] })), /Berechtigung/);
  assert.match(text(await run({ layer1: 'Nope_v1', layer2: 'AlBasrah_AAS_v1' })), /Nope_v1/);
  env.db.failNext = 1; env.db.failMsg = 'disk full';
  assert.match(text(await run(ok)), /Speichern/);
  assert.equal(env.file(), ORIGINAL); assert.equal(env.plugin.state.list, null);
  await env.plugin.onRoundEnded();
  assert.match(text(await run(ok)), /Vote läuft/);
  assert.equal(env.file(), ORIGINAL);
});
test('set without backup on a marked file is refused', async (t) => {
  const env = await makeEnv({ file: renderList(['Gorodok_RAAS_v1'], null).toString() }); t.after(() => env.plugin.unmount());
  const i = interaction('set', { layer1: 'Gorodok_RAAS_v1', layer2: 'AlBasrah_AAS_v1' });
  await env.plugin.onInteraction(i);
  assert.match(text(i), /Sicherung/);
  assert.equal(env.rcon.calls.length, 0);
});
test('set warns when the next layer is fixed', async (t) => {
  const env = await makeEnv(); t.after(() => env.plugin.unmount());
  env.server.nextLayerToBeVoted = false;
  await env.plugin.onInteraction(interaction('set', { layer1: 'Gorodok_RAAS_v1', layer2: 'AlBasrah_AAS_v1' }));
  assert.match(env.channel.sent.at(-1), /fest gesetzt/);
});
test('status and reset during the lock', async (t) => {
  const env = await makeEnv(); t.after(() => env.plugin.unmount());
  await env.plugin.onInteraction(interaction('set', { layer1: 'Gorodok_RAAS_v1', layer2: 'AlBasrah_AAS_v1' }));
  const s = interaction('status'); await env.plugin.onInteraction(s);
  assert.equal(s.log[0].type, 'reply'); assert.ok(!s.log[0].payload.ephemeral);
  assert.match(text(s), /Gorodok_RAAS_v1/); assert.match(text(s), /Sicherung/);
  await env.plugin.onRoundEnded();
  await env.plugin.onInteraction(interaction('reset'));
  assert.equal(env.file(), ORIGINAL); assert.equal(env.row().list, null);
});
test('autocomplete', async (t) => {
  const env = await makeEnv(); t.after(() => env.plugin.unmount());
  const i = interaction(null, {}, { focused: 'goro' }); await env.plugin.onInteraction(i);
  assert.deepEqual(i.log, [{ type: 'respond', payload: [{ name: 'Gorodok_RAAS_v1', value: 'Gorodok_RAAS_v1' }] }]);
  const foreign = interaction(null, {}, { focused: 'goro', channelId: 'other' }); await env.plugin.onInteraction(foreign);
  assert.equal(foreign.log.length, 0);
});
test('layer source offline', async (t) => {
  const env = await makeEnv({ fetchFails: true }); t.after(() => env.plugin.unmount());
  const a = interaction(null, {}, { focused: 'goro' }); await env.plugin.onInteraction(a);
  assert.deepEqual(a.log, [{ type: 'respond', payload: [] }]);
  const i = interaction('set', { layer1: 'Gorodok_RAAS_v1', layer2: 'AlBasrah_AAS_v1' }); await env.plugin.onInteraction(i);
  assert.match(text(i), /Layer-Quelle/);
});
test('handler errors never escape', async (t) => {
  const env = await makeEnv(); t.after(() => env.plugin.unmount());
  await env.plugin.onInteraction(interaction('set', { layer1: 'Gorodok_RAAS_v1', layer2: 'AlBasrah_AAS_v1' }, { throws: true }));
  await env.plugin.onInteraction(interaction('status', {}, { throws: true }));
});
```

- [ ] **Step 3:** Run `node --test test/map-vote-next.test.mjs` → neue Tests FAIL.
- [ ] **Step 4:** Laut Interfaces implementieren; `prepareToMount()` ruft nach `super` und `model.sync()` auch `loadLayers()` und die Registrierung, jeweils ohne zu werfen.
- [ ] **Step 5:** Run `node --test test/map-vote-next.test.mjs` → alle PASS.
- [ ] **Step 6:** `grep -n removeEventListener map-vote-next.js` → leer; jedes `.on(` in `mount()` hat ein `removeListener` in `unmount()`.
- [ ] **Step 7: Commit** `git add map-vote-next.js test/ && git commit -m "feat: /nextvote slash command with layer autocomplete"`

---

### Task 4: README und Abschlussprüfung

**Files:**
- Modify: `README.md`

- [ ] **Step 1:** `README.md` neu (Deutsch), Abschnitte: Zweck (1 Absatz) · Voraussetzungen (`MapRotationMode=LayerVote` in `Server.cfg`; `VoteConfig.cfg` ohne widersprechende Einschränkungen; Bot mit Scope `applications.commands`; `sequelize`-Connector; `logReaderMode` + `sftp`/`ftp`-Zugang im Server-Block, nicht im Plugin) · Installation (`map-vote-next.js` nach `squad-server/plugins/`) · Config-Beispiel (alle Optionen aus 6.1) · Befehle (`/nextvote set|status|reset`, Ausschluss-Syntax `Layer|F1|F2`) · Verhalten (eine Liste = ein Vote, Sicherung/Markierung, Sperre, Neustart/Rundenwechsel aus 5.8/5.9, Hand-Änderung während aktiver Liste aus 5.2) · Mehrere Server (eigener Kanal, gleiches `layerCount`) · Prüfschritte Testserver (die 6 Punkte aus Spec §8) · Test (`node --test test/map-vote-next.test.mjs`).
- [ ] **Step 2:** Run `node --test test/map-vote-next.test.mjs` → alle PASS; `node --check map-vote-next.js` → keine Ausgabe; `grep -rn "password\|username" map-vote-next.js` zeigt nur Weitergabe von `server.options.sftp/ftp`, kein Logging.
- [ ] **Step 3: Commit** `git add README.md && git commit -m "docs: setup, commands and test-server checklist"`
