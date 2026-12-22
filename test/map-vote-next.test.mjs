// Runs without a SquadJS install: copies the plugin next to stubs in a temp dir.
// Run: node --test test/map-vote-next.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mvn-'));
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
// Node 18 can spin forever in its own teardown after all tests are done (FinalizationRegistry in FreeEnvironment);
// leaving from the last exit handler skips that. setImmediate: node:test must register its own handler first.
setImmediate(() => process.on('exit', (code) => process.exit(code)));
const put = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(TMP, rel)), { recursive: true });
  fs.writeFileSync(path.join(TMP, rel), text);
};
put('package.json', '{"type":"module"}');
put('node_modules/sequelize/package.json', '{"name":"sequelize","type":"module","main":"index.js"}');
put('node_modules/sequelize/index.js', "export default { DataTypes: { INTEGER: 'INTEGER', TEXT: 'TEXT' } };");
put('node_modules/discord.js/package.json', '{"name":"discord.js","type":"module","main":"index.js"}');
put('node_modules/discord.js/index.js', "export const Events = { ClientReady: 'ready', InteractionCreate: 'interactionCreate' }; export const MessageFlags = { Ephemeral: 64 };");
// In-memory stand-ins for the SFTP/FTP libraries; `files` maps remote path → Buffer.
put('node_modules/ssh2-sftp-client/package.json', '{"name":"ssh2-sftp-client","type":"module","main":"index.js"}');
put('node_modules/ssh2-sftp-client/index.js', `export const files = new Map(); export const calls = []; export const faults = { shortPut: 0 };
export default class SftpClient {
  async connect(cfg) { calls.push(cfg); }
  async exists(p) { return files.has(p) ? '-' : false; }
  async get(p) { return Buffer.from(files.get(p)); }
  // shortPut: like ssh2 1.17 on a rejected write, put() resolves although only part of the data arrived.
  async put(buf, p) { files.set(p, Buffer.from(faults.shortPut-- > 0 ? buf.subarray(0, buf.length >> 1) : buf)); }
  async end() {}
}`);
put('node_modules/basic-ftp/package.json', '{"name":"basic-ftp","type":"module","main":"index.js"}');
put('node_modules/basic-ftp/index.js', `export const files = new Map();
export class Client {
  async access() {}
  async downloadTo(stream, p) {
    if (!files.has(p)) throw Object.assign(new Error('550 No such file'), { code: 550 });
    await new Promise((resolve, reject) => stream.end(files.get(p), (err) => (err ? reject(err) : resolve())));
  }
  async uploadFrom(readable, p) { const chunks = []; for await (const c of readable) chunks.push(Buffer.from(c)); files.set(p, Buffer.concat(chunks)); }
  close() {}
}`);
put(
  'plugins/discord-base-plugin.js',
  `export default class DiscordBasePlugin {
  static get optionsSpecification() { return { discordClient: { required: true, connector: 'discord', default: 'discord' } }; }
  constructor(server, options, connectors) {
    this.server = server; this.options = {};
    for (const [k, o] of Object.entries(this.constructor.optionsSpecification))
      this.options[k] = o.connector ? connectors[options[k]] : (k in options ? options[k] : o.default);
  }
  async prepareToMount() { this.channel = await this.options.discordClient.channels.fetch(this.options.channelID); }
  async sendDiscordMessage(m) { await this.channel.send(m); }
  verbose() {}
}`
);
for (const f of ['map-vote-next.js', 'map-vote-next-rotation.mjs', 'map-vote-next-screens.mjs']) fs.copyFileSync(path.join(ROOT, f), path.join(TMP, 'plugins', f));
const mod = await import(pathToFileURL(path.join(TMP, 'plugins/map-vote-next.js')));
const sftpStub = await import(pathToFileURL(path.join(TMP, 'node_modules/ssh2-sftp-client/index.js')));
const ftpStub = await import(pathToFileURL(path.join(TMP, 'node_modules/basic-ftp/index.js')));
const { parseRotation, activeEntry, drawStep, hitsRepeat, renderRotation, diffRotation } = await import(pathToFileURL(path.join(TMP, 'plugins/map-vote-next-rotation.mjs')));
const { sizeBucket, mapsBySize, layersOfMap, newDraft, draftEntry, listView, layerView, excludeView, removeView, confirmRemoveView, pickerStep, editorText } = await import(pathToFileURL(path.join(TMP, 'plugins/map-vote-next-screens.mjs')));
const { default: MapVoteNext, MARKER, buildLayerIndex, validateEntries, renderList, renderExclusions, ownExclusions, isMarked, sameRound, noBackupReason, parseSizeKm } = mod;

const LAYERS = {
  Maps: [
    {
      rawName: 'Gorodok_RAAS_v1',
      mapName: 'Gorodok',
      gamemode: 'RAAS',
      layerVersion: 'v1',
      mapSize: '4.1x4.1 km',
      factions: [
        { factionId: 'CAF', defaultUnit: 'CAF_LO_CombinedArms', types: ['Armored', 'Motorized'], availableOnTeams: [1, 2] },
        { factionId: 'RGF', defaultUnit: 'RGF_LO_CombinedArms', types: ['Armored', 'AirAssault'], availableOnTeams: [2] }
      ]
    },
    {
      rawName: 'AlBasrah_AAS_v1',
      mapName: 'Al Basrah',
      gamemode: 'AAS',
      layerVersion: 'v1',
      mapSize: '4.0x4.0 km',
      factions: [{ factionId: 'USA', availableOnTeams: [1] }, { factionId: 'MEA', availableOnTeams: [2] }]
    }
  ]
};
const IDX = buildLayerIndex([LAYERS.Maps]);

// ---- pure helpers ----

test('validateEntries normalizes case', () => {
  assert.deepEqual(validateEntries(['gorodok_raas_v1', 'AlBasrah_AAS_v1|usa|mea'], IDX), {
    entries: ['Gorodok_RAAS_v1', 'AlBasrah_AAS_v1|USA|MEA'],
    errors: []
  });
});

test('validateEntries reports every bad entry', () => {
  const raw = ['Nope_v1', 'Gorodok_RAAS_v1|CAF', 'Gorodok_RAAS_v1|RGF|CAF', 'AlBasrah_AAS_v1', 'albasrah_aas_v1'];
  const { errors } = validateEntries(raw, IDX);
  assert.equal(errors.length, 4); // unknown, format, RGF not on team 1, duplicate
  for (const [i, r] of [[0, raw[0]], [1, raw[1]], [2, raw[2]], [3, raw[4]]]) assert.ok(errors[i].startsWith(r), errors[i]);
});

test('noBackupReason names the actual problem', () => {
  assert.match(noBackupReason(null, '/x/LayerVoting.cfg'), /no LayerVoting.cfg at \/x\/LayerVoting.cfg/);
  assert.match(noBackupReason(renderList(['A'], null), 'f'), /plugin wrote itself/);
  assert.match(noBackupReason(Buffer.from(''), 'f'), /empty/);
  assert.match(noBackupReason(new Error('timeout'), 'f'), /Could not read .*: timeout/);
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
  const T = Date.now() - 20 * 60e3;
  const now = Date.now();
  assert.equal(sameRound({ matchStart: T, setAt: now }, new Date(T + 4 * 60e3)), true);
  assert.equal(sameRound({ matchStart: T, setAt: now }, new Date(T + 6 * 60e3)), false);
  assert.equal(sameRound({ matchStart: null, setAt: now - 2 * 3600e3 }, null), true);
  assert.equal(sameRound({ matchStart: T, setAt: now - 3 * 3600e3 }, undefined), false);
});

test('validateEntries accepts unit exclusions per team', () => {
  assert.deepEqual(validateEntries(['gorodok_raas_v1|caf+armored|+airassault', 'Gorodok_RAAS_v1|CAF|RGF+CombinedArms'], IDX), {
    entries: ['Gorodok_RAAS_v1|CAF+Armored|+AirAssault', 'Gorodok_RAAS_v1|CAF|RGF+CombinedArms'],
    errors: []
  });
  const { errors } = validateEntries(
    ['Gorodok_RAAS_v1|CAF+AirAssault|RGF', 'Gorodok_RAAS_v1|+Support|RGF', 'Gorodok_RAAS_v1|CAF+Armored+X|RGF', 'Gorodok_RAAS_v1||RGF'],
    IDX
  );
  assert.match(errors[0], /AirAssault is not a unit of CAF \(CombinedArms, Armored, Motorized\)/);
  assert.match(errors[1], /Support is not a unit of team 1/);
  assert.match(errors[2], /team 1 must be Faction, Faction\+Unit or \+Unit/);
  assert.match(errors[3], /team 1 must be/);
});

test('parseSizeKm and sizeBucket', () => {
  assert.equal(parseSizeKm('4.0x4.0 km'), 4);
  assert.equal(parseSizeKm('-4.1x3 km'), 4.1);
  assert.equal(parseSizeKm('0x0 km'), null);
  assert.equal(parseSizeKm(''), null);
  assert.equal(sizeBucket(2.9), 'small');
  assert.equal(sizeBucket(3), 'medium');
  assert.equal(sizeBucket(4.5), 'large');
  assert.equal(sizeBucket(null), 'medium');
});

test('mapsBySize and layersOfMap', () => {
  const idx = buildLayerIndex([[
    { rawName: 'Sumari_Seed_v1', mapName: 'Sumari Bala', gamemode: 'Seed', layerVersion: 'v1', mapSize: '1.3x1.3 km', factions: [] },
    { rawName: 'Yehorivka_RAAS_v1', mapName: 'Yehorivka', gamemode: 'RAAS', layerVersion: 'v1', mapSize: '6.4x6.4 km', factions: [] },
    { rawName: 'Yehorivka_Skirmish_v1', mapName: 'Yehorivka', gamemode: 'Skirmish', layerVersion: 'v1', mapSize: '2x2 km', factions: [] },
    { rawName: 'JensensRange_v1', mapName: "Jensen's Range", gamemode: 'Training', factions: [] },
    { rawName: 'Modded_AAS_v2', factions: [] }
  ]]);
  assert.deepEqual(mapsBySize(idx), { small: ['Sumari Bala'], medium: ['Modded'], large: ['Yehorivka'] });
  assert.deepEqual(layersOfMap(idx, 'Yehorivka'), [
    { rawName: 'Yehorivka_RAAS_v1', label: 'RAAS v1' },
    { rawName: 'Yehorivka_Skirmish_v1', label: 'Skirmish v1' }
  ]);
  assert.deepEqual(layersOfMap(idx, 'Modded'), [{ rawName: 'Modded_AAS_v2', label: 'Modded_AAS_v2' }]);
});

const ids = (view) => view.components.flatMap((row) => row.components.map((c) => c.custom_id));
const find = (view, suffix) => view.components.flatMap((r) => r.components).find((c) => c.custom_id.endsWith(suffix));

test('draftEntry builds entries and hints', () => {
  const d = { ...newDraft(['Gorodok_RAAS_v1']), layer: 'Yehorivka_RAAS_v1' };
  assert.deepEqual(draftEntry(d), { entry: 'Yehorivka_RAAS_v1' });
  d.ex = { 1: { faction: 'RGF', unit: 'Armored' }, 2: { faction: '*', unit: 'Mechanized' } };
  assert.deepEqual(draftEntry(d), { entry: 'Yehorivka_RAAS_v1|RGF+Armored|+Mechanized' });
  d.ex = { 1: { faction: 'RGF', unit: null }, 2: { faction: null, unit: null } };
  assert.deepEqual(draftEntry(d), { hint: 'Exclude for both teams or neither.' });
  d.ex = { 1: { faction: 'RGF', unit: null }, 2: { faction: '*', unit: null } };
  assert.deepEqual(draftEntry(d), { hint: 'Pick a unit for team 2.' });
  d.layer = 'Gorodok_RAAS_v1';
  d.ex = { 1: { faction: null, unit: null }, 2: { faction: null, unit: null } };
  assert.deepEqual(draftEntry(d), { hint: 'Already in the list.' });
});

test('listView buttons follow the entry count', () => {
  const empty = listView(newDraft());
  assert.match(empty.content, /No layers yet/);
  assert.equal(find(empty, ':set').disabled, true);
  assert.equal(find(empty, ':rm').disabled, true);
  const full = listView(newDraft(Array.from({ length: 6 }, (_, i) => `L${i}`)), 'Saving failed');
  assert.match(full.content, /^Saving failed\n/);
  assert.match(full.content, /draft \(6\/6\)/);
  assert.equal(find(full, ':add').disabled, true);
  assert.equal(find(full, ':addex').disabled, true);
  assert.ok(ids(full).every((id) => id.startsWith(`mvn:`)));
});

test('removeView lists the entries, confirmRemoveView names the entry', () => {
  const d = newDraft(['Gorodok_RAAS_v1', 'AlBasrah_AAS_v1|USA|MEA']);
  const pick = removeView(d);
  assert.deepEqual(find(pick, ':rmpick').options.map((o) => [o.label, o.value]), [
    ['1. Gorodok_RAAS_v1', '0'],
    ['2. AlBasrah_AAS_v1|USA|MEA', '1']
  ]);
  assert.ok(find(pick, ':back'));
  d.remove = 'AlBasrah_AAS_v1|USA|MEA';
  const confirm = confirmRemoveView(d);
  assert.match(confirm.content, /AlBasrah_AAS_v1\|USA\|MEA/);
  assert.equal(find(confirm, ':rmyes').style, 4);
  assert.ok(find(confirm, ':rmno'));
});

test('layerView: size menus, layer menu, limits', () => {
  const d = { ...newDraft(), view: 'layer' };
  const before = layerView(d, IDX);
  assert.ok(before.components.length <= 5);
  assert.equal(find(before, ':layer').disabled, true);
  assert.equal(find(before, ':next').disabled, true);
  d.map = 'Gorodok';
  d.layer = 'Gorodok_RAAS_v1';
  const after = layerView(d, IDX);
  const mapMenu = find(after, ':map:medium');
  assert.equal(mapMenu.placeholder, 'Medium (2)');
  assert.deepEqual(mapMenu.options.filter((o) => o.default).map((o) => o.value), ['Gorodok']);
  assert.deepEqual(find(after, ':layer').options.map((o) => [o.label, o.default]), [['RAAS v1', true]]);
  assert.equal(find(after, ':next').disabled, false);
  assert.equal(find(after, ':take'), undefined);
});

test('layerView quick: Add instead of Next, duplicate blocks it', () => {
  const d = { ...newDraft(['Gorodok_RAAS_v1']), view: 'layer', quick: true };
  const before = layerView(d, IDX);
  assert.match(before.content, /no exclusions/);
  assert.equal(find(before, ':next'), undefined);
  assert.equal(find(before, ':take').label, 'Add');
  assert.equal(find(before, ':take').disabled, true);
  Object.assign(d, { map: 'Gorodok', layer: 'Gorodok_RAAS_v1' });
  const dup = layerView(d, IDX);
  assert.match(dup.content, /Already in the list/);
  assert.equal(find(dup, ':take').disabled, true);
});

test('excludeView: unit menus depend on the faction', () => {
  const d = { ...newDraft(), view: 'exclude', map: 'Gorodok', layer: 'Gorodok_RAAS_v1' };
  let v = excludeView(d, IDX);
  assert.equal(v.components.length, 5);
  assert.deepEqual(find(v, ':t2f').options.map((o) => o.value), ['__none', '__all', 'CAF', 'RGF']);
  assert.equal(find(v, ':t1u').disabled, true);
  assert.equal(find(v, ':take').disabled, false);
  d.ex[1] = { faction: 'CAF', unit: null };
  v = excludeView(d, IDX);
  assert.deepEqual(find(v, ':t1u').options.map((o) => o.value), ['__whole', 'CombinedArms', 'Armored', 'Motorized']);
  assert.equal(find(v, ':take').disabled, true);
  assert.match(v.content, /Exclude for both teams or neither/);
  d.ex[2] = { faction: '*', unit: null };
  assert.deepEqual(find(excludeView(d, IDX), ':t2u').options.map((o) => o.value), ['CombinedArms', 'Armored', 'Motorized', 'AirAssault']);
});

test('excludeView labels every option with its team', () => {
  const d = { ...newDraft(), view: 'exclude', map: 'Gorodok', layer: 'Gorodok_RAAS_v1' };
  d.ex[1] = { faction: 'CAF', unit: null };
  const v = excludeView(d, IDX);
  for (const team of [1, 2]) {
    for (const kind of ['f', 'u']) {
      const menu = find(v, `:t${team}${kind}`);
      assert.ok(menu.options.every((o) => o.label.startsWith(`Team ${team}: `)), `${menu.custom_id}: ${menu.options.map((o) => o.label)}`);
    }
  }
});

// 30 medium maps M01…M30 and a small one, each with one layer and 40 factions F01…F40
const nn = (i) => String(i).padStart(2, '0');
const BIG = {
  Maps: [...Array.from({ length: 30 }, (_, i) => `M${nn(i + 1)}`), 'Tiny'].map((map) => ({
    rawName: `${map}_AAS_v1`,
    mapName: map,
    gamemode: 'AAS',
    layerVersion: 'v1',
    mapSize: map === 'Tiny' ? '1x1 km' : '4x4 km',
    factions: Array.from({ length: 40 }, (_, i) => ({ factionId: `F${nn(i + 1)}`, defaultUnit: 'X_CombinedArms', types: ['Armored'], availableOnTeams: [1, 2] }))
  }))
};

test('layerView: more than 25 maps of a size get pages', () => {
  const idx = buildLayerIndex([BIG.Maps]);
  const d = newDraft();
  pickerStep(d, 'add');
  const names = (view, menu) => find(view, menu).options.map((o) => o.value);
  let v = layerView(d, idx);
  assert.equal(names(v, ':map:medium').length, 25);
  assert.equal(find(v, ':more').label, 'More maps');
  assert.equal(pickerStep(d, 'more'), true);
  v = layerView(d, idx);
  assert.deepEqual(names(v, ':map:medium:1'), ['M26', 'M27', 'M28', 'M29', 'M30']); // own ID, or Discord keeps the old choice
  assert.deepEqual(names(v, ':map:small'), ['Tiny']);
  pickerStep(d, 'map', 'M30');
  v = layerView(d, idx);
  assert.equal(find(v, ':map:medium:1').options.find((o) => o.default).value, 'M30');
  pickerStep(d, 'more');
  v = layerView(d, idx);
  assert.match(find(v, ':map:medium').placeholder, /M30/); // chosen on the other page
  assert.doesNotMatch(find(v, ':map:small').placeholder, /M30/);
  assert.equal(find(v, ':layer').options[0].value, 'M30_AAS_v1');
  assert.equal(find(layerView({ ...newDraft(), view: 'layer' }, IDX), ':more'), undefined); // nothing to page
});

test('excludeView: more than 23 factions get pages', () => {
  const idx = buildLayerIndex([BIG.Maps]);
  const d = newDraft();
  for (const [action, value] of [['addex'], ['map', 'M01'], ['layer', 'M01_AAS_v1'], ['next']]) pickerStep(d, action, value);
  let v = excludeView(d, idx);
  assert.deepEqual(find(v, ':t1f').options.map((o) => o.value).slice(0, 3), ['__none', '__all', 'F01']);
  assert.equal(find(v, ':t1f').options.length, 25);
  assert.equal(find(v, ':more').label, 'More factions');
  pickerStep(d, 'more');
  v = excludeView(d, idx);
  assert.deepEqual(find(v, ':t2f:1').options.map((o) => o.value), ['__none', '__all', ...Array.from({ length: 17 }, (_, i) => `F${i + 24}`)]);
  pickerStep(d, 't2f', 'F40');
  pickerStep(d, 'more');
  v = excludeView(d, idx);
  assert.match(find(v, ':t2f').placeholder, /F40/);
  assert.equal(d.ex[2].faction, 'F40');
  assert.equal(find(excludeView({ ...newDraft(), view: 'exclude', layer: 'Gorodok_RAAS_v1' }, IDX), ':more'), undefined);
});

test('layer options carry the layer ID, so equal labels stay apart', () => {
  const d = { ...newDraft(), view: 'layer', map: 'Gorodok' };
  assert.deepEqual(find(layerView(d, IDX), ':layer').options.map((o) => o.description), ['Gorodok_RAAS_v1']);
});

test("Jensen's Range lobby layers are not pickable", () => {
  const idx = buildLayerIndex([[
    { rawName: 'JensensLobby', mapName: 'Combat Outpost Summit', mapId: 'JesensRange_Geo_CoopLobby', gamemode: 'Lobby', factions: [] }
  ]]);
  assert.deepEqual(mapsBySize(idx), { small: [], medium: [], large: [] });
});

test('Fireteam layers are not pickable', () => {
  const idx = buildLayerIndex([[
    { rawName: 'Anvil_Fireteam_v1', mapName: 'Anvil', gamemode: 'Fireteam', layerVersion: 'v1', factions: [] },
    { rawName: 'Chora_FireTeam_v1', mapName: 'Chora', factions: [] },
    { rawName: 'Anvil_RAAS_v1', mapName: 'Anvil', gamemode: 'RAAS', layerVersion: 'v1', factions: [] }
  ]]);
  assert.deepEqual(layersOfMap(idx, 'Anvil'), [{ rawName: 'Anvil_RAAS_v1', label: 'RAAS v1' }]);
  assert.deepEqual(layersOfMap(idx, 'Chora'), []);
});

test('automation test layers are not pickable, also with a normal game mode', () => {
  const idx = buildLayerIndex([[
    { rawName: 'OskilRiver_Automation', mapName: 'Oskil River', gamemode: 'AAS', layerVersion: null, factions: [] }, // as in the default source
    { rawName: 'Narva_Automation_WP', mapName: 'Narva', gamemode: 'AAS', factions: [] },
    { rawName: 'OskilRiver_AAS_v1', mapName: 'Oskil River', gamemode: 'AAS', layerVersion: 'v1', factions: [] }
  ]]);
  assert.deepEqual(layersOfMap(idx, 'Oskil River'), [{ rawName: 'OskilRiver_AAS_v1', label: 'AAS v1' }]);
  assert.deepEqual(layersOfMap(idx, 'Narva'), []);
});

test('buildLayerIndex: default units the source lists nowhere else are known', () => {
  const faction = (factionId, defaultUnit, types = []) => ({ factionId, defaultUnit, types, availableOnTeams: [1, 2] });
  const idx = buildLayerIndex([[{
    rawName: 'BlackCoast_Invasion_v1',
    mapName: 'Black Coast',
    gamemode: 'Invasion',
    factions: [faction('USMC', 'USMC_LO_AmphibiousAssault'), faction('RGF', 'RGF_LO_CombinedArms', ['Armored']), faction('CAF', 'CAF_S_Seed')]
  }]]);
  assert.deepEqual(idx.get('blackcoast_invasion_v1').units, { USMC: ['AmphibiousAssault'], RGF: ['CombinedArms', 'Armored'], CAF: [] });
  assert.deepEqual(validateEntries(['BlackCoast_Invasion_v1|USMC+AmphibiousAssault|+AmphibiousAssault'], idx).errors, []);
});

test('buildLayerIndex: first source wins', () => {
  const idx = buildLayerIndex([
    [{ rawName: 'A_v1', factions: [{ factionId: 'X', availableOnTeams: [1] }] }],
    [{ rawName: 'a_v1', factions: [{ factionId: 'Y', availableOnTeams: [1] }] }]
  ]);
  assert.deepEqual(idx.get('a_v1').teams[1], ['X']);
});

test('plugin contract', () => {
  assert.equal(MapVoteNext.defaultEnabled, false);
  assert.deepEqual(Object.keys(MapVoteNext.optionsSpecification).sort(), [
    'adminRoleIDs',
    'channelID',
    'database',
    'discordClient',
    'layerSources',
    'layerVotingPath',
    'rotationPath'
  ]);
});

// ---- fakes for server, RCON, DB, Discord ----

const T0 = Date.now() - 20 * 60e3;
const ORIGINAL = 'Gorodok_RAAS_v1\r\nAlBasrah_AAS_v1\r\n';

async function makeEnv({ file = ORIGINAL, state, ready = true, fetchFails = false, filePath, rconFails = 0, dbFailNext = 0, dbFailMsg = 'SQLITE_BUSY: database is locked', findFails = 0, layersJson = LAYERS, fetch: fetchFn, extra = {}, mode = 'tail', serverId = 1, sftp = {}, rotation, matchStart = T0, currentMap = 'Current level is Narva, layer is Narva_RAAS_v1' } = {}) {
  filePath ??= path.join(fs.mkdtempSync(path.join(TMP, 'srv-')), 'LayerVoting.cfg');
  const store = { sftp: sftpStub.files, ftp: ftpStub.files }[mode]; // remote file systems; tail = local disk
  if (file !== null) (store ? store.set(filePath, Buffer.from(file)) : fs.writeFileSync(filePath, file)); // file: null → no file
  const rotationPath = rotation && path.join(fs.mkdtempSync(path.join(TMP, 'rot-')), 'rotation.json');
  if (rotation) fs.writeFileSync(rotationPath, typeof rotation === 'string' ? rotation : JSON.stringify(rotation));
  globalThis.fetch = fetchFn ?? (async () => {
    if (fetchFails) throw new Error('offline');
    return new Response(JSON.stringify(layersJson));
  });
  const rcon = {
    calls: [],
    failNext: rconFails,
    nextMap: 'Next level is , layer is To be voted',
    currentMap,
    async execute(c) {
      if (c === 'ShowNextMap') return this.nextMap; // read-only, kept out of calls
      if (c === 'ShowCurrentMap') return this.currentMap;
      this.calls.push(c);
      if (this.failNext-- > 0) throw new Error('rcon down');
    }
  };
  const server = Object.assign(new EventEmitter(), {
    options: { id: serverId, logReaderMode: mode, sftp: { host: 'h', username: 'u', password: 'p', ...sftp }, ftp: { host: 'h', user: 'u', password: 'p' } },
    matchStartTime: new Date(matchStart),
    rcon,
    infoFails: false,
    // like SquadJS: errors are swallowed, only a good answer emits the event
    async updateServerInformation() {
      if (!this.infoFails) this.emit('UPDATED_SERVER_INFORMATION', {});
    }
  });
  const rows = new Map(state ? [[1, JSON.stringify(state)]] : []);
  const db = {
    failNext: dbFailNext,
    findFails,
    failMsg: dbFailMsg,
    define: (name, attrs, opts) => ((db.defined = { name, attrs, opts }), {
      sync: async () => {},
      findByPk: async (id) => {
        if (db.findFails-- > 0) throw new Error('connection lost');
        return rows.has(id) ? { data: rows.get(id) } : null;
      },
      upsert: async (v) => {
        if (db.failNext-- > 0) throw new Error(db.failMsg);
        rows.set(v.server, v.data);
      }
    })
  };
  const channel = { id: 'chan', guildId: 'guild', sent: [], raw: [], send: async (m) => { channel.raw.push(m); channel.sent.push(typeof m === 'string' ? m : m.content); } };
  const client = Object.assign(new EventEmitter(), {
    created: [],
    isReady: () => ready,
    channels: { fetch: async () => channel },
    application: { commands: { create: async (data, guildId) => { client.created.push({ data, guildId }); } } }
  });
  const plugin = new MapVoteNext(
    server,
    { discordClient: 'discord', database: 'sqlite', channelID: 'chan', adminRoleIDs: ['admin'], layerVotingPath: filePath, ...(rotation && { rotationPath }), ...extra },
    { discord: client, sqlite: db }
  );
  await plugin.prepareToMount();
  await plugin.mount();
  const file_ = () => (store ? store.get(filePath).toString() : fs.readFileSync(filePath, 'utf8'));
  return { plugin, server, client, channel, rcon, db, rows, filePath, rotationPath, file: file_, row: () => JSON.parse(rows.get(1)) };
}
const backupOf = (text) => ({ b64: Buffer.from(text).toString('base64'), at: Date.now() });
const listOf = (over = {}) => ({ entries: ['AlBasrah_AAS_v1'], setterId: 'u1', setterName: 'Admin', setAt: Date.now(), matchStart: T0, applied: false, roundEndedAt: null, ...over });

// ---- state, file sync, round change ----

test('mount takes the backup from an unmarked file', async (t) => {
  const env = await makeEnv();
  t.after(() => env.plugin.unmount());
  assert.equal(Buffer.from(env.row().backup.b64, 'base64').toString(), ORIGINAL);
  assert.equal(env.file(), ORIGINAL);
  assert.deepEqual(env.rcon.calls, []);
});

test('full round: restore after restart, consume, restore at NEW_GAME, duplicates ignored', async (t) => {
  const env = await makeEnv({ state: { backup: backupOf(ORIGINAL), list: listOf() } });
  t.after(() => env.plugin.unmount());
  assert.equal(env.file(), `${MARKER}\r\nAlBasrah_AAS_v1\r\n`);
  assert.deepEqual(env.rcon.calls, ['AdminReloadServerConfig']);
  assert.equal(env.row().list.applied, true);
  assert.ok(env.channel.sent.some((m) => m.includes('Restored after restart')));
  await env.plugin.onRoundEnded();
  await env.plugin.onRoundEnded();
  assert.equal(typeof env.row().list.roundEndedAt, 'number');
  assert.equal(env.plugin.locked(), true);
  await env.plugin.onNewGame();
  assert.equal(env.file(), ORIGINAL);
  assert.equal(env.row().list, null);
  assert.equal(env.plugin.locked(), false);
  assert.ok(env.channel.sent.at(-1).includes('default list active again'));
  const n = env.channel.sent.length;
  await env.plugin.onNewGame();
  assert.equal(env.channel.sent.length, n);
});

test('restart across a round boundary discards the list', async (t) => {
  const env = await makeEnv({
    file: renderList(['AlBasrah_AAS_v1'], Buffer.from(ORIGINAL)).toString(),
    state: { backup: backupOf(ORIGINAL), list: listOf({ matchStart: T0 - 3600e3, applied: true }) }
  });
  t.after(() => env.plugin.unmount());
  assert.equal(env.file(), ORIGINAL);
  assert.equal(env.row().list, null);
  assert.ok(env.channel.sent.some((m) => m.includes('<@u1>') && m.includes('discarded')));
});

test('NEW_GAME without ROUND_ENDED discards', async (t) => {
  const env = await makeEnv({ state: { backup: backupOf(ORIGINAL), list: listOf() } });
  t.after(() => env.plugin.unmount());
  await env.plugin.onNewGame();
  assert.equal(env.file(), ORIGINAL);
  assert.ok(env.channel.sent.at(-1).includes('<@u1>') && env.channel.sent.at(-1).includes('discarded'));
});

test('missed list: reload failed until round end', async (t) => {
  const env = await makeEnv({ rconFails: 1, state: { backup: backupOf(ORIGINAL), list: listOf() } });
  t.after(() => env.plugin.unmount());
  assert.equal(env.row().list.applied, false);
  assert.equal(env.channel.sent.filter((m) => m.includes('failed')).length, 1);
  assert.notEqual(env.plugin.retryTimer, null);
  await env.plugin.onRoundEnded();
  assert.equal(env.plugin.retryTimer, null);
  await env.plugin.onNewGame();
  assert.equal(env.file(), ORIGINAL);
  assert.ok(env.channel.sent.at(-1).includes('<@u1>') && env.channel.sent.at(-1).includes('did not reach the server'));
});

test('consumed list after restart', async (t) => {
  const newMatch = await makeEnv({
    file: renderList(['AlBasrah_AAS_v1'], Buffer.from(ORIGINAL)).toString(),
    state: { backup: backupOf(ORIGINAL), list: listOf({ applied: true, roundEndedAt: T0 - 60e3 }) }
  });
  t.after(() => newMatch.plugin.unmount());
  assert.equal(newMatch.file(), ORIGINAL);
  assert.equal(newMatch.row().list, null);
  const voting = await makeEnv({ state: { backup: backupOf(ORIGINAL), list: listOf({ applied: true, roundEndedAt: Date.now() - 60e3 }) } });
  t.after(() => voting.plugin.unmount());
  assert.equal(voting.plugin.locked(), true);
  assert.equal(voting.file(), ORIGINAL); // unangetastet
});

test('mount never throws', async () => {
  const env = await makeEnv({
    filePath: path.join(TMP, 'missing-dir', 'LayerVoting.cfg'),
    file: null,
    state: { backup: backupOf(ORIGINAL), list: listOf() }
  });
  assert.notEqual(env.plugin.retryTimer, null);
  await env.plugin.unmount();
  assert.equal(env.plugin.retryTimer, null);
});

test('SQLITE_BUSY is retried', async (t) => {
  const env = await makeEnv({ dbFailNext: 2 });
  t.after(() => env.plugin.unmount());
  assert.ok(env.rows.has(1));
});

// ---- Discord ----

function interaction(sub, values = {}, { roles = ['admin'], channelId = 'chan', throws = false } = {}) {
  const log = [];
  const rec = (type) => async (payload) => {
    if (throws) throw new Error('Unknown interaction');
    log.push({ type, payload });
  };
  return {
    log,
    commandName: 'nextvote',
    channelId,
    user: { id: 'u1', username: 'admin' },
    member: { displayName: 'Admin', roles: { cache: new Map(roles.map((r) => [r, {}])) } },
    isChatInputCommand: () => true,
    options: { getSubcommand: () => sub, getString: (n) => values[n] ?? null },
    reply: rec('reply'),
    deferReply: rec('defer'),
    editReply: rec('edit'),
    respond: rec('respond')
  };
}
const text = (i) => i.log.map((e) => (typeof e.payload === 'string' ? e.payload : e.payload?.content ?? '')).join('\n');
// Component click on the picker message; `values` for selects.
function click(customId, values = [], { roles = ['admin'], channelId = 'chan', userId = 'u1' } = {}) {
  const i = interaction(null, {}, { roles, channelId });
  i.user.id = userId;
  return Object.assign(i, {
    customId,
    values,
    isChatInputCommand: () => false,
    update: async (p) => i.log.push({ type: 'update', payload: p }),
    deferUpdate: async () => i.log.push({ type: 'deferUpdate' })
  });
}
const tokenOf = (env, user = 'u1') => env.plugin.drafts.get(user).token;
const last = (i) => i.log.at(-1).payload.content;
// Opens the picker, puts `entries` into the draft, clicks Set; returns the Set click.
async function setVia(env, entries) {
  await env.plugin.onInteraction(interaction('set'));
  env.plugin.drafts.get('u1').entries = entries;
  const c = click(`mvn:${tokenOf(env)}:set`);
  await env.plugin.onInteraction(c);
  return c;
}

test('registers /nextvote set without fields', async (t) => {
  const env = await makeEnv();
  t.after(() => env.plugin.unmount());
  const [{ data, guildId }] = env.client.created;
  assert.equal(guildId, 'guild');
  assert.equal(data.name, 'nextvote');
  assert.deepEqual(data.options.map((o) => o.name), ['set', 'status', 'reset']);
  assert.equal(data.options[0].options, undefined);
});

test('registers after ready', async (t) => {
  const env = await makeEnv({ ready: false });
  t.after(() => env.plugin.unmount());
  assert.equal(env.client.created.length, 0);
  env.client.emit('ready');
  await new Promise((r) => setImmediate(r));
  assert.equal(env.client.created.length, 1);
});

test('picker open, set writes the file', async (t) => {
  const env = await makeEnv();
  t.after(() => env.plugin.unmount());
  const open = interaction('set');
  await env.plugin.onInteraction(open);
  assert.deepEqual(open.log[0], { type: 'defer', payload: { flags: 64 } });
  assert.match(text(open), /No layers yet/);
  const c = await setVia(env, ['Gorodok_RAAS_v1', 'AlBasrah_AAS_v1|USA|MEA']);
  assert.equal(c.log[0].type, 'deferUpdate');
  assert.equal(env.file(), `${MARKER}\r\nGorodok_RAAS_v1\r\nAlBasrah_AAS_v1|USA|MEA\r\n`);
  assert.deepEqual(env.rcon.calls, ['AdminReloadServerConfig']);
  assert.equal(env.row().list.setterId, 'u1');
  assert.equal(env.row().list.applied, true);
  assert.equal(env.row().list.matchStart, T0);
  assert.deepEqual(c.log.at(-1).payload, { content: 'Set.', components: [] });
  assert.equal(env.plugin.drafts.size, 0);
  assert.ok(env.channel.sent.at(-1).includes('AlBasrah_AAS_v1|USA|MEA'));
});

test('picker prefills the active list; remove with confirmation, then cancel', async (t) => {
  const env = await makeEnv();
  t.after(() => env.plugin.unmount());
  await setVia(env, ['Gorodok_RAAS_v1', 'AlBasrah_AAS_v1']);
  await env.plugin.onInteraction(interaction('set'));
  const draft = () => env.plugin.drafts.get('u1');
  assert.deepEqual(draft().entries, ['Gorodok_RAAS_v1', 'AlBasrah_AAS_v1']);
  const go = async (action, values) => {
    const c = click(`mvn:${tokenOf(env)}:${action}`, values);
    await env.plugin.onInteraction(c);
    return c.log[0].payload;
  };
  assert.match((await go('rm')).content, /Remove a layer/);
  assert.match((await go('back')).content, /draft \(2\/6\)/);
  await go('rm');
  assert.match((await go('rmpick', ['0'])).content, /Remove `Gorodok_RAAS_v1`/);
  assert.match((await go('rmno')).content, /draft \(2\/6\)/);
  await go('rm');
  await go('rmpick', ['0']);
  const after = await go('rmyes');
  assert.match(after.content, /draft \(1\/6\)/);
  assert.deepEqual(draft().entries, ['AlBasrah_AAS_v1']);
  assert.equal(draft().remove, null);
  assert.equal(env.rcon.calls.length, 1); // only the first Set reloaded; removing writes nothing
  assert.deepEqual(env.row().list.entries, ['Gorodok_RAAS_v1', 'AlBasrah_AAS_v1']);
  const cancel = click(`mvn:${tokenOf(env)}:cancel`);
  await env.plugin.onInteraction(cancel);
  assert.deepEqual(cancel.log[0].payload, { content: 'Cancelled.', components: [] });
  assert.equal(env.plugin.drafts.size, 0);
});

test('picker refuses stale, foreign and busy clicks', async (t) => {
  const env = await makeEnv();
  t.after(() => env.plugin.unmount());
  await env.plugin.onInteraction(interaction('set'));
  const old = tokenOf(env);
  await env.plugin.onInteraction(interaction('set')); // second open: new token
  const stale = click(`mvn:${old}:rm`);
  await env.plugin.onInteraction(stale);
  assert.match(text(stale), /expired/);
  env.plugin.drafts.get('u1').touchedAt -= 11 * 60e3;
  const late = click(`mvn:${tokenOf(env)}:rm`);
  await env.plugin.onInteraction(late);
  assert.match(text(late), /expired/);
  const foreign = click(`mvn:${tokenOf(env)}:rm`, [], { channelId: 'other' });
  await env.plugin.onInteraction(foreign);
  assert.equal(foreign.log.length, 0);
  const notAdmin = click(`mvn:${tokenOf(env)}:rm`, [], { roles: [] });
  await env.plugin.onInteraction(notAdmin);
  assert.match(text(notAdmin), /not allowed/);
  const other = click(`mvn:${tokenOf(env)}:rm`, [], { userId: 'u2' });
  await env.plugin.onInteraction(other);
  assert.match(text(other), /expired/);
});

test('double click on Set sets once', async (t) => {
  const env = await makeEnv();
  t.after(() => env.plugin.unmount());
  await env.plugin.onInteraction(interaction('set'));
  env.plugin.drafts.get('u1').entries = ['Gorodok_RAAS_v1'];
  const id = `mvn:${tokenOf(env)}:set`;
  const [a, b] = [click(id), click(id)];
  await Promise.all([env.plugin.onInteraction(a), env.plugin.onInteraction(b)]);
  assert.equal(env.channel.sent.filter((m) => m.includes('Next vote')).length, 1);
  assert.match(text(b), /Still working|expired/);
});

test('Set errors keep the draft: invalid entry, lock', async (t) => {
  const env = await makeEnv();
  t.after(() => env.plugin.unmount());
  const bad = await setVia(env, ['Nope_v1']);
  assert.match(last(bad), /Nothing set[\s\S]*Nope_v1/);
  assert.equal(env.plugin.drafts.get('u1').entries.length, 1);
  assert.equal(env.file(), ORIGINAL);
  await env.plugin.onInteraction(interaction('set'));
  env.plugin.drafts.get('u1').entries = ['Gorodok_RAAS_v1'];
  await env.plugin.onRoundEnded();
  const locked = click(`mvn:${tokenOf(env)}:set`);
  await env.plugin.onInteraction(locked);
  assert.match(last(locked), /Vote in progress/);
  assert.equal(env.file(), ORIGINAL);
});

async function picker(env) {
  await env.plugin.onInteraction(interaction('set'));
  return async (action, values = []) => {
    const c = click(`mvn:${tokenOf(env)}:${action}`, values);
    await env.plugin.onInteraction(c);
    return c.log.at(-1).payload;
  };
}

test('picker: add with and without exclusions end to end', async (t) => {
  const env = await makeEnv();
  t.after(() => env.plugin.unmount());
  const go = await picker(env);
  assert.match((await go('addex')).content, /Add layer 1\/6/);
  await go('map:medium', ['Gorodok']);
  await go('layer', ['Gorodok_RAAS_v1']);
  assert.match((await go('next')).content, /Gorodok_RAAS_v1 – exclusions/);
  await go('t1f', ['CAF']);
  await go('t1u', ['Armored']);
  const oneSided = await go('take');
  assert.match(oneSided.content, /Exclude for both teams or neither/);
  await go('t2f', ['__all']);
  await go('t2u', ['AirAssault']);
  const list = await go('take');
  assert.match(list.content, /1\. `Gorodok_RAAS_v1\|CAF\+Armored\|\+AirAssault`/);
  // quick add: no exclusion screen, Add takes the layer as is
  assert.match((await go('add')).content, /no exclusions/);
  await go('map:medium', ['Al Basrah']);
  await go('layer', ['AlBasrah_AAS_v1']);
  assert.match((await go('take')).content, /2\. `AlBasrah_AAS_v1`/);
  const set = click(`mvn:${tokenOf(env)}:set`);
  await env.plugin.onInteraction(set);
  assert.equal(env.file(), `${MARKER}\r\nGorodok_RAAS_v1|CAF+Armored|+AirAssault\r\nAlBasrah_AAS_v1\r\n`);
});

test('picker: back keeps map and layer, map change clears them', async (t) => {
  const env = await makeEnv();
  t.after(() => env.plugin.unmount());
  const go = await picker(env);
  await go('addex');
  await go('map:medium', ['Gorodok']);
  await go('layer', ['Gorodok_RAAS_v1']);
  await go('next');
  await go('t1f', ['CAF']);
  await go('back');
  const d = env.plugin.drafts.get('u1');
  assert.deepEqual([d.view, d.map, d.layer], ['layer', 'Gorodok', 'Gorodok_RAAS_v1']);
  await go('map:medium', ['Al Basrah']);
  assert.deepEqual([d.layer, d.ex[1].faction], [null, null]);
  assert.match((await go('back')).content, /No layers yet/);
});

test('set rejections', async (t) => {
  const env = await makeEnv();
  t.after(() => env.plugin.unmount());
  const open = async (opts) => {
    const i = interaction('set', {}, opts);
    await env.plugin.onInteraction(i);
    return i;
  };
  assert.equal((await open({ channelId: 'other' })).log.length, 0);
  assert.match(text(await open({ roles: [] })), /not allowed/);
  env.db.failNext = 1;
  env.db.failMsg = 'disk full';
  assert.match(last(await setVia(env, ['Gorodok_RAAS_v1'])), /Saving failed/);
  assert.equal(env.file(), ORIGINAL);
  assert.equal(env.plugin.state.list, null);
  await env.plugin.onRoundEnded();
  assert.match(text(await open()), /Vote in progress/);
  assert.equal(env.file(), ORIGINAL);
});

test('set without backup on a marked file is refused', async (t) => {
  const env = await makeEnv({ file: renderList(['Gorodok_RAAS_v1'], null).toString() });
  t.after(() => env.plugin.unmount());
  const c = await setVia(env, ['Gorodok_RAAS_v1', 'AlBasrah_AAS_v1']);
  assert.match(last(c), /plugin wrote itself/);
  assert.equal(env.rcon.calls.length, 0);
});

test('set warns when the next layer is fixed', async (t) => {
  const env = await makeEnv();
  t.after(() => env.plugin.unmount());
  env.rcon.nextMap = 'Next level is Narva, layer is Narva_RAAS_v1';
  await setVia(env, ['Gorodok_RAAS_v1', 'AlBasrah_AAS_v1']);
  assert.match(env.channel.sent.at(-1), /fixed the next layer/);
});

test('no warning when no next layer is defined', async (t) => {
  const env = await makeEnv();
  t.after(() => env.plugin.unmount());
  env.rcon.nextMap = 'Next map is not defined';
  await setVia(env, ['Gorodok_RAAS_v1', 'AlBasrah_AAS_v1']);
  assert.doesNotMatch(env.channel.sent.at(-1), /fixed the next layer/);
});

test('warns for a mod layer SquadJS does not know', async (t) => {
  const env = await makeEnv();
  t.after(() => env.plugin.unmount());
  env.rcon.nextMap = 'Next level is Some Mod Map, layer is SMM_Mod_RAAS_v1, factions USA RGF';
  const s = interaction('status');
  await env.plugin.onInteraction(s);
  assert.match(text(s), /fixed the next layer/);
});

test('status and reset during the lock', async (t) => {
  const env = await makeEnv();
  t.after(() => env.plugin.unmount());
  await setVia(env, ['Gorodok_RAAS_v1', 'AlBasrah_AAS_v1']);
  const s = interaction('status');
  await env.plugin.onInteraction(s);
  assert.equal(s.log[0].type, 'reply');
  assert.ok(!s.log[0].payload.flags);
  assert.match(text(s), /Gorodok_RAAS_v1/);
  assert.match(text(s), /Backup/);
  await env.plugin.onRoundEnded();
  await env.plugin.onInteraction(interaction('reset'));
  assert.equal(env.file(), ORIGINAL);
  assert.equal(env.row().list, null);
});

test('layer source offline', async (t) => {
  const env = await makeEnv({ fetchFails: true });
  t.after(() => env.plugin.unmount());
  const i = interaction('set');
  await env.plugin.onInteraction(i);
  assert.match(text(i), /Layer source/);
});

const layerOf = (rawName, factionId) => ({ rawName, factions: [{ factionId, availableOnTeams: [1] }] });
const json = (v) => new Response(JSON.stringify(v));

test('a failed layer source is retried and keeps its priority', async (t) => {
  const down = new Set(['a']);
  const calls = [];
  const fetch = async (url) => {
    calls.push(url);
    if (down.has(url)) throw new Error('offline');
    return json(url === 'a' ? [layerOf('X_v1', 'A')] : [layerOf('X_v1', 'B'), layerOf('Y_v1', 'B')]);
  };
  const env = await makeEnv({ fetch, extra: { layerSources: ['a', 'b', 'a'] } });
  t.after(() => env.plugin.unmount());
  const team1 = (key) => env.plugin.layers.get(key).teams[1][0];
  assert.deepEqual(calls, ['a', 'b']); // duplicates dropped
  assert.equal(team1('x_v1'), 'B');

  down.clear();
  await env.plugin.ensureLayers(); // within SOURCE_RETRY: no retry
  assert.deepEqual(calls, ['a', 'b']);

  env.plugin.layersTriedAt -= 61e3;
  await env.plugin.ensureLayers(); // layers present → retry runs in the background
  await env.plugin.layersLoading;
  assert.deepEqual(calls, ['a', 'b', 'a']);
  assert.equal(team1('x_v1'), 'A'); // first source wins, even when it came back later
  assert.equal(team1('y_v1'), 'B');

  env.plugin.layersTriedAt -= 61e3;
  await env.plugin.ensureLayers(); // nothing missing → no fetch
  assert.equal(calls.length, 3);
});

test('oversized layer sources are rejected without reading them whole', async (t) => {
  let pulled = 0;
  const fetch = async (url) => {
    if (url === 'len') return new Response('[]', { headers: { 'content-length': String(33 * 1024 * 1024) } });
    if (url === 'stream') {
      return new Response(new ReadableStream({ pull: (c) => (pulled++ < 64 ? c.enqueue(new Uint8Array(1024 * 1024)) : c.close()) }));
    }
    return json([layerOf('X_v1', 'C')]);
  };
  const env = await makeEnv({ fetch, extra: { layerSources: ['len', 'stream', 'ok'] } });
  t.after(() => env.plugin.unmount());
  assert.deepEqual([...env.plugin.sourceIndexes.keys()], ['ok']);
  assert.equal(env.plugin.layers.get('x_v1').teams[1][0], 'C');
  assert.ok(pulled < 40, `pulled ${pulled} MB`);
});

test('at most 10 layer sources are fetched', async (t) => {
  const calls = [];
  const fetch = async (url) => (calls.push(url), json([]));
  const env = await makeEnv({ fetch, extra: { layerSources: Array.from({ length: 12 }, (_, i) => `s${i}`) } });
  t.after(() => env.plugin.unmount());
  assert.deepEqual(calls, Array.from({ length: 10 }, (_, i) => `s${i}`));
});

test('handler errors never escape', async (t) => {
  const env = await makeEnv();
  t.after(() => env.plugin.unmount());
  await env.plugin.onInteraction(interaction('set', {}, { throws: true }));
  await env.plugin.onInteraction(interaction('status', {}, { throws: true }));
});

// ---- review fixes ----

const backupText = (env) => Buffer.from(env.row().backup.b64, 'base64').toString();

test('an empty file never replaces the backup', async (t) => {
  const env = await makeEnv({ file: '', state: { backup: backupOf(ORIGINAL), list: listOf() } });
  t.after(() => env.plugin.unmount());
  assert.equal(backupText(env), ORIGINAL);
  await env.plugin.onRoundEnded();
  await env.plugin.onNewGame();
  assert.equal(env.file(), ORIGINAL);
});

test('a cut-off marker line is not taken as backup', async (t) => {
  const env = await makeEnv({ file: MARKER.slice(0, 20), state: { backup: backupOf(ORIGINAL), list: listOf() } });
  t.after(() => env.plugin.unmount());
  assert.equal(backupText(env), ORIGINAL);
  assert.equal(env.file(), `${MARKER}\r\nAlBasrah_AAS_v1\r\n`);
});

test('a cut-off restore is rewritten, not taken as backup', async (t) => {
  const env = await makeEnv({ file: 'Gorodok_RAAS_v1\r\n', state: { backup: backupOf(ORIGINAL), torn: { backup: true }, list: listOf({ done: true }) } });
  t.after(() => env.plugin.unmount());
  assert.equal(env.file(), ORIGINAL);
  assert.equal(backupText(env), ORIGINAL);
  assert.deepEqual(env.rcon.calls, ['AdminReloadServerConfig']);
});

test('malformed layer data never breaks startup', async (t) => {
  const idx = buildLayerIndex([[null, 'x', { rawName: 5 }, { rawName: 'X_v1', factions: { a: 1 } },
    { rawName: 'Y_v1', factions: [null, { factionId: 'F', availableOnTeams: 1 }] }]]);
  assert.deepEqual(idx.get('x_v1').teams, { 1: [], 2: [] });
  assert.deepEqual(idx.get('y_v1').teams, { 1: [], 2: [] });
  const env = await makeEnv({ layersJson: { Maps: [null, ...LAYERS.Maps] } });
  t.after(() => env.plugin.unmount());
  assert.ok(env.plugin.layers.has('gorodok_raas_v1'));
  const bad = await makeEnv({ extra: { layerSources: null } });
  t.after(() => bad.plugin.unmount());
  assert.equal(bad.plugin.layers.size, 0);
});

test('DB unreadable at start: commands refused, retry recovers', async (t) => {
  const env = await makeEnv({
    findFails: 1,
    file: renderList(['AlBasrah_AAS_v1'], Buffer.from(ORIGINAL)).toString(),
    state: { backup: backupOf(ORIGINAL), list: listOf({ applied: true, roundEndedAt: T0 - 60e3 }) }
  });
  t.after(() => env.plugin.unmount());
  assert.ok(env.channel.sent.some((m) => m.includes('database')));
  assert.notEqual(env.plugin.retryTimer, null);
  for (const sub of ['set', 'reset']) {
    const i = interaction(sub);
    await env.plugin.onInteraction(i);
    assert.match(text(i), /database/);
  }
  assert.equal(env.row().list.applied, true); // DB untouched
  await env.plugin.enqueue(() => env.plugin.recover()); // what the retry timer runs
  assert.equal(env.file(), ORIGINAL);
  assert.equal(env.row().list, null);
});

test('missed NEW_GAME: list is restored once the next match runs', async (t) => {
  const env = await makeEnv({ state: { backup: backupOf(ORIGINAL), list: listOf() } });
  t.after(() => env.plugin.unmount());
  await env.plugin.onRoundEnded();
  assert.notEqual(env.plugin.lockTimer, null);
  env.server.matchStartTime = new Date(Date.now() + 1000); // new map loaded, NEW_GAME log line missed
  await env.plugin.enqueue(() => env.plugin.checkRoundOver()); // what the lock timer runs
  assert.equal(env.file(), ORIGINAL);
  assert.equal(env.row().list, null);
  await env.plugin.unmount();
  assert.equal(env.plugin.lockTimer, null);
});

// ---- review minors ----

test('entries tolerate spaces around |', () => {
  assert.deepEqual(validateEntries(['AlBasrah_AAS_v1 | usa | mea'], IDX).entries, ['AlBasrah_AAS_v1|USA|MEA']);
});

test('an invalid match start time falls back to the age rule', () => {
  assert.equal(sameRound({ matchStart: T0, setAt: Date.now() }, new Date(NaN)), true);
});

test('wrong faction error names only the affected team', () => {
  const [error] = validateEntries(['Gorodok_RAAS_v1|RGF|CAF'], IDX).errors;
  assert.match(error, /team 1: CAF/);
  assert.doesNotMatch(error, /Team 2/);
});

test('error reply stays within 2000 characters', async (t) => {
  const env = await makeEnv();
  t.after(() => env.plugin.unmount());
  const c = await setVia(env, Array.from({ length: 6 }, (_, i) => `Nope_${i}_${'x'.repeat(300)}`));
  assert.ok(last(c).length <= 2000, `length ${last(c).length}`);
  assert.match(last(c), /more/);
});

test('round-change messages report a failed restore instead of success', async (t) => {
  const env = await makeEnv({ state: { backup: backupOf(ORIGINAL), list: listOf() } });
  t.after(() => env.plugin.unmount());
  await env.plugin.onRoundEnded();
  env.rcon.failNext = 1;
  await env.plugin.onNewGame();
  assert.ok(!env.channel.sent.some((m) => m.includes('default list active again')));
  assert.match(env.channel.sent.at(-1), /could not be restored yet/);
});

test('state table name is fixed', async (t) => {
  const env = await makeEnv();
  t.after(() => env.plugin.unmount());
  assert.equal(env.db.defined.opts.tableName, 'MapVoteNext_State');
});

test('missing server id uses key 0', async (t) => {
  const env = await makeEnv({ serverId: null }); // undefined would trigger makeEnv's default
  t.after(() => env.plugin.unmount());
  assert.deepEqual([...env.rows.keys()], [0]);
});

for (const mode of ['sftp', 'ftp']) {
  test(`${mode}: backup at start, set writes, missing file is not an error`, async (t) => {
    const env = await makeEnv({ mode });
    t.after(() => env.plugin.unmount());
    assert.equal(backupText(env), ORIGINAL);
    await setVia(env, ['Gorodok_RAAS_v1', 'AlBasrah_AAS_v1']);
    assert.equal(env.file(), `${MARKER}\r\nGorodok_RAAS_v1\r\nAlBasrah_AAS_v1\r\n`);
    const missing = await makeEnv({ mode, file: null });
    t.after(() => missing.plugin.unmount());
    assert.equal(missing.rows.size, 0);
    assert.ok(missing.channel.sent.some((m) => m.includes(`on the ${mode.toUpperCase()} server`)));
  });
}

// Squad votes from LayerVotingLowPlayers.cfg / LayerVotingNight.cfg instead; they sit next to LayerVoting.cfg.
const LOW = 'Sumari_Seed_v1\nAlBasrah_AAS_v1\n';
const NIGHT = 'Narva_RAAS_v1\r\n';
// Folder with LayerVoting.cfg (written by makeEnv) and the given siblings; returns the LayerVoting.cfg path.
const folderWith = (siblings) => {
  const dir = fs.mkdtempSync(path.join(TMP, 'cfg-'));
  for (const [name, text] of Object.entries(siblings)) fs.writeFileSync(path.join(dir, name), text);
  return path.join(dir, 'LayerVoting.cfg');
};
const sibling = (env, name) => fs.readFileSync(path.join(path.dirname(env.filePath), name), 'utf8');

test('low players and night file next to LayerVoting.cfg: backed up, written, restored, one reload each', async (t) => {
  const filePath = folderWith({ 'LayerVotingLowPlayers.cfg': LOW, 'LayerVotingNight.cfg': NIGHT });
  const env = await makeEnv({ filePath });
  t.after(() => env.plugin.unmount());
  assert.equal(Buffer.from(env.row().lowBackup.b64, 'base64').toString(), LOW);
  await setVia(env, ['Gorodok_RAAS_v1']);
  assert.equal(env.file(), `${MARKER}\r\nGorodok_RAAS_v1\r\n`);
  assert.equal(sibling(env, 'LayerVotingLowPlayers.cfg'), `${MARKER}\nGorodok_RAAS_v1\n`); // own line ending
  assert.equal(sibling(env, 'LayerVotingNight.cfg'), `${MARKER}\r\nGorodok_RAAS_v1\r\n`);
  assert.deepEqual(env.rcon.calls, ['AdminReloadServerConfig']);
  await env.plugin.onRoundEnded();
  await env.plugin.onNewGame();
  assert.equal(env.file(), ORIGINAL);
  assert.equal(sibling(env, 'LayerVotingLowPlayers.cfg'), LOW);
  assert.equal(sibling(env, 'LayerVotingNight.cfg'), NIGHT);
  assert.deepEqual(env.rcon.calls, ['AdminReloadServerConfig', 'AdminReloadServerConfig']);
  const status = interaction('status');
  await env.plugin.onInteraction(status);
  assert.match(text(status), /Backup LayerVotingLowPlayers\.cfg:\*\* present/);
  assert.match(text(status), /Backup LayerVotingNight\.cfg:\*\* present/);
});

test('missing low players / night file is skipped, never created', async (t) => {
  const filePath = folderWith({ 'LayerVotingNight.cfg': NIGHT });
  const env = await makeEnv({ filePath });
  t.after(() => env.plugin.unmount());
  assert.ok(!env.channel.sent.some((m) => m.includes('No backup')));
  await setVia(env, ['Gorodok_RAAS_v1']);
  assert.equal(env.file(), `${MARKER}\r\nGorodok_RAAS_v1\r\n`);
  assert.equal(sibling(env, 'LayerVotingNight.cfg'), `${MARKER}\r\nGorodok_RAAS_v1\r\n`);
  assert.equal(fs.existsSync(path.join(path.dirname(filePath), 'LayerVotingLowPlayers.cfg')), false);
  await env.plugin.onRoundEnded();
  await env.plugin.onNewGame();
  assert.equal(env.file(), ORIGINAL);
  assert.equal(sibling(env, 'LayerVotingNight.cfg'), NIGHT);
  assert.equal(fs.existsSync(path.join(path.dirname(filePath), 'LayerVotingLowPlayers.cfg')), false);
  assert.ok(env.channel.sent.at(-1).includes('default list active again'));
});

test('sibling paths keep the folder of layerVotingPath, also with backslashes', async (t) => {
  const env = await makeEnv();
  t.after(() => env.plugin.unmount());
  env.plugin.options.layerVotingPath = 'C:\\squad\\ServerConfig\\LayerVoting.cfg';
  assert.deepEqual(env.plugin.files().map((f) => f.path), [
    'C:\\squad\\ServerConfig\\LayerVoting.cfg',
    'C:\\squad\\ServerConfig\\LayerVotingLowPlayers.cfg',
    'C:\\squad\\ServerConfig\\LayerVotingNight.cfg'
  ]);
});

test('sftp: a write that silently came out short is undone and not reloaded', async (t) => {
  const env = await makeEnv({ mode: 'sftp' });
  t.after(() => env.plugin.unmount());
  sftpStub.faults.shortPut = 1;
  await setVia(env, ['Gorodok_RAAS_v1']);
  assert.equal(env.file(), ORIGINAL);
  assert.deepEqual(env.rcon.calls, []);
  assert.equal(env.plugin.lastSync.ok, false);
  assert.ok(env.channel.sent.some((m) => m.includes('failed')));
});

test('sftp: a silently short restore is not reloaded and the retry repairs it', async (t) => {
  const env = await makeEnv({ mode: 'sftp', state: { backup: backupOf(ORIGINAL), list: listOf() } });
  t.after(() => env.plugin.unmount());
  await env.plugin.onRoundEnded();
  const reloads = env.rcon.calls.length;
  sftpStub.faults.shortPut = 1;
  await env.plugin.onNewGame();
  assert.equal(env.rcon.calls.length, reloads);
  assert.match(env.channel.sent.at(-1), /could not be restored yet/);
  assert.equal(await env.plugin.runSync(), true);
  assert.equal(env.file(), ORIGINAL);
  assert.equal(env.rcon.calls.length, reloads + 1);
});

test('sftp keepalive is on, config values win', async (t) => {
  const env = await makeEnv({ mode: 'sftp' });
  t.after(() => env.plugin.unmount());
  assert.equal(sftpStub.calls.at(-1).keepaliveInterval, 10000);
  assert.equal(sftpStub.calls.at(-1).host, 'h');
  const own = await makeEnv({ mode: 'sftp', sftp: { keepaliveInterval: 5000 } });
  t.after(() => own.plugin.unmount());
  assert.equal(sftpStub.calls.at(-1).keepaliveInterval, 5000);
});

// ---- code review 2026-12-15 ----

test('lines the operator deleted at the end stay deleted', async (t) => {
  const env = await makeEnv({ state: { backup: backupOf(ORIGINAL) } });
  t.after(() => env.plugin.unmount());
  fs.writeFileSync(env.filePath, 'Gorodok_RAAS_v1\r\n'); // prefix of the backup, no failed write before
  await setVia(env, ['AlBasrah_AAS_v1']);
  await env.plugin.onRoundEnded();
  await env.plugin.onNewGame();
  assert.equal(env.file(), 'Gorodok_RAAS_v1\r\n');
  assert.equal(backupText(env), 'Gorodok_RAAS_v1\r\n');
});

test('a reload that failed after the restore is retried', async (t) => {
  const env = await makeEnv({ state: { backup: backupOf(ORIGINAL), list: listOf() } });
  t.after(() => env.plugin.unmount());
  await env.plugin.onRoundEnded();
  env.rcon.failNext = 1;
  await env.plugin.onNewGame();
  assert.equal(env.file(), ORIGINAL);
  const reloads = env.rcon.calls.length;
  assert.equal(await env.plugin.runSync(), true);
  assert.equal(env.rcon.calls.length, reloads + 1);
  assert.equal(env.row().list, null);
});

test('a deleted night file loses its backup and is not created again', async (t) => {
  const filePath = folderWith({ 'LayerVotingNight.cfg': NIGHT });
  const env = await makeEnv({ filePath });
  t.after(() => env.plugin.unmount());
  fs.rmSync(path.join(path.dirname(filePath), 'LayerVotingNight.cfg'));
  await setVia(env, ['Gorodok_RAAS_v1']);
  await env.plugin.onRoundEnded();
  await env.plugin.onNewGame();
  assert.equal(fs.existsSync(path.join(path.dirname(filePath), 'LayerVotingNight.cfg')), false);
  assert.equal(env.row().nightBackup, null);
});

test('a low players file the operator emptied stays empty', async (t) => {
  clock(t, EVE);
  const env = await rotEnv(EVE, { filePath: folderWith({ 'LayerVotingLowPlayers.cfg': LOW }) }); // backed up at the start
  t.after(() => env.plugin.unmount());
  const file = path.join(path.dirname(env.filePath), 'LayerVotingLowPlayers.cfg');
  fs.writeFileSync(file, '\r\n');
  await newGame(env, 'Narva_RAAS_v1');
  assert.equal(fs.readFileSync(file, 'utf8'), '\r\n');
  await setVia(env, ['Harju_AAS_v1']); // Squad votes from LayerVoting.cfg then
  assert.equal(env.file(), listFile('Harju_AAS_v1'));
  await afterVote(env, 'Harju_AAS_v1');
  assert.equal(fs.readFileSync(file, 'utf8'), '\r\n');
  fs.writeFileSync(file, NIGHT); // used again
  await setVia(env, ['Harju_AAS_v1']);
  await afterVote(env, 'Harju_AAS_v1');
  assert.equal(fs.readFileSync(file, 'utf8'), NIGHT);
});

test('a low players file that is empty because a write broke off is restored', async (t) => {
  clock(t, EVE);
  const env = await rotEnv(EVE, { filePath: folderWith({ 'LayerVotingLowPlayers.cfg': LOW }) });
  t.after(() => env.plugin.unmount());
  const file = path.join(path.dirname(env.filePath), 'LayerVotingLowPlayers.cfg');
  env.plugin.state.torn = { lowBackup: true };
  fs.writeFileSync(file, '');
  await newGame(env, 'Narva_RAAS_v1');
  assert.equal(fs.readFileSync(file, 'utf8'), LOW);
});

test('an empty night file without backup is left alone and does not block set', async (t) => {
  const filePath = folderWith({ 'LayerVotingNight.cfg': '' });
  const env = await makeEnv({ filePath });
  t.after(() => env.plugin.unmount());
  assert.ok(!env.channel.sent.some((m) => m.includes('No backup')));
  const c = await setVia(env, ['Gorodok_RAAS_v1']);
  assert.equal(last(c), 'Set.');
  assert.equal(sibling(env, 'LayerVotingNight.cfg'), '');
});

test('missed NEW_GAME: keeps checking until the next match start shows up', async (t) => {
  const env = await makeEnv({ state: { backup: backupOf(ORIGINAL), list: listOf() } });
  t.after(() => env.plugin.unmount());
  await env.plugin.onRoundEnded();
  await env.plugin.enqueue(() => env.plugin.checkRoundOver()); // match start still old
  assert.notEqual(env.plugin.lockTimer, null);
  env.server.matchStartTime = new Date(Date.now() + 1000);
  await env.plugin.enqueue(() => env.plugin.checkRoundOver());
  assert.equal(env.file(), ORIGINAL);
  assert.equal(env.plugin.lockTimer, null);
});

test('a missing state table is created on the retry', async (t) => {
  const env = await makeEnv({ findFails: 1 });
  t.after(() => env.plugin.unmount());
  let synced = 0;
  env.plugin.model.sync = async () => void synced++;
  await env.plugin.enqueue(() => env.plugin.recover());
  assert.equal(synced, 1);
  assert.equal(env.plugin.loaded, true);
});

test('a failing second file puts the first one back too', async (t) => {
  const filePath = folderWith({ 'LayerVotingNight.cfg': NIGHT });
  const env = await makeEnv({ filePath });
  t.after(() => env.plugin.unmount());
  const write = env.plugin.writeFile.bind(env.plugin);
  let failed = false;
  env.plugin.writeFile = async (f, buf) => {
    if (f.name === 'LayerVotingNight.cfg' && isMarked(buf) && !failed) {
      failed = true;
      throw new Error('quota');
    }
    return write(f, buf);
  };
  await setVia(env, ['Gorodok_RAAS_v1']);
  assert.equal(env.file(), ORIGINAL);
  assert.equal(sibling(env, 'LayerVotingNight.cfg'), NIGHT);
  assert.deepEqual(env.rcon.calls, []);
});

test('no fresh server info: the round falls back to the age rule', async (t) => {
  const env = await makeEnv();
  t.after(() => env.plugin.unmount());
  env.server.infoFails = true;
  env.server.matchStartTime = new Date(T0 - 3600e3); // cached start of the previous round
  await setVia(env, ['Gorodok_RAAS_v1']);
  assert.equal(env.row().list.matchStart, null);
  await env.plugin.onRoundEnded();
  assert.equal(typeof env.row().list.roundEndedAt, 'number'); // not discarded
});

test('names in messages cannot ping @everyone', async (t) => {
  const env = await makeEnv();
  t.after(() => env.plugin.unmount());
  await setVia(env, ['Gorodok_RAAS_v1']);
  assert.deepEqual(env.channel.raw.at(-1).allowedMentions, { parse: ['users'] });
  const s = interaction('status');
  await env.plugin.onInteraction(s);
  assert.deepEqual(s.log[0].payload.allowedMentions, { parse: [] });
});

// ---- rotation: file, schedule, draw ----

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

test('parseRotation: valid file, canonical spelling, day ranges', () => {
  const { config, errors } = parse(rotationFile({
    schedule: [{ days: 'fri-mon', from: '09:05', rotation: 'x' }, { days: 'tue, thu', from: '09:05', rotation: null }],
    rotations: { x: { noRepeat: { map: 4 }, afterSeed: { layers: ['narva_raas_v1'] }, steps: [{ maps: ['mestia'], modes: ['aas'] }, { layers: ['Harju_RAAS_v1|rgf+armored|+AirAssault'] }] } }
  }));
  assert.deepEqual(errors, []);
  assert.deepEqual(config.schedule[0], { days: [5, 6, 0, 1], from: '09:05', minutes: 545, rotation: 'x' });
  assert.deepEqual(config.schedule[1].days, [2, 4]);
  assert.deepEqual(config.rotations.get('x'), {
    exclude: [],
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
    [rotationFile({ schedule: [{ from: ['16:00'], rotation: 'day' }] }), /schedule\[0\]\.from/], // a list is not a time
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

// ---- rotation: one write path ----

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

// ---- rotation: on the server ----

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

// ---- rotation: round by round ----

const EVE = '2026-12-22T17:00:00Z';
const newGame = (env, layerClassname) => env.plugin.onNewGame({ layerClassname });
const stepOf = (env) => env.row().rotation.step;
// The game server's files cannot be read while when() holds. Returns the function that ends it.
function outage(env, when = () => true) {
  const { readFile } = env.plugin;
  env.plugin.readFile = async (f) => {
    if (when()) throw new Error('connection lost');
    return readFile.call(env.plugin, f);
  };
  return () => (env.plugin.readFile = readFile);
}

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

test('rotation: a caught up round also checks that the list is still in the file', async (t) => {
  const go = clock(t, EVE);
  const env = await rotEnv(EVE);
  t.after(() => env.plugin.unmount());
  await env.plugin.onRoundEnded();
  fs.writeFileSync(env.filePath, 'Gorodok_RAAS_v1\r\n'); // by the operator
  env.rcon.currentMap = 'Current level is Skorpo, layer is Skorpo_RAAS_v1'; // not on the list: the step stays
  go('2026-12-22T17:11:00Z');
  env.server.matchStartTime = new Date('2026-12-22T17:03:00Z');
  await tick(env);
  assert.equal(stepOf(env), 0);
  assert.equal(env.file(), listFile('Kokan_AAS_v1', 'Mestia_AAS_v1'));
  assert.equal(backupText(env), 'Gorodok_RAAS_v1\r\n');
});

test('rotation: a round is noticed although round end and round start were missed', async (t) => {
  const go = clock(t, EVE);
  const env = await rotEnv(EVE, { rotation: withEvening({ afterSeed: { layers: ['Skorpo_RAAS_v1'] } }) });
  t.after(() => env.plugin.unmount());
  const rounds = () => env.row().history.map((round) => round.layer);
  assert.deepEqual(rounds(), ['Narva_RAAS_v1']);
  go('2026-12-22T18:00:00Z');
  env.server.matchStartTime = new Date('2026-12-22T17:50:00Z'); // jitter or a clock that stood still, same round
  await tick(env);
  assert.deepEqual(rounds(), ['Narva_RAAS_v1']);
  env.rcon.currentMap = SEEDING;
  await tick(env);
  await tick(env);
  assert.deepEqual(rounds(), ['Harju_Seed_v1', 'Narva_RAAS_v1']);
  assert.equal(stepOf(env), 0); // nobody knows whether there was a vote
  assert.equal(env.file(), listFile('Skorpo_RAAS_v1'));
});

test('rotation: events that arrive late do not count a round twice', async (t) => {
  const go = clock(t, EVE);
  const env = await rotEnv(EVE);
  t.after(() => env.plugin.unmount());
  go('2026-12-22T18:00:00Z');
  env.server.matchStartTime = new Date('2026-12-22T17:59:00Z');
  env.rcon.currentMap = 'Current level is Kokan, layer is Kokan_AAS_v1';
  await tick(env);
  await afterVote(env, 'Kokan_AAS_v1'); // the log reader goes on
  assert.deepEqual(env.row().history.map((round) => round.layer), ['Kokan_AAS_v1', 'Narva_RAAS_v1']);
  assert.equal(stepOf(env), 1);
});

test('rotation: a layer fixed by an admin is no vote, also if it is on the list', async (t) => {
  clock(t, EVE);
  const env = await rotEnv(EVE);
  t.after(() => env.plugin.unmount());
  const free = env.rcon.nextMap;
  env.rcon.nextMap = 'Next level is Kokan, layer is Kokan_AAS_v1, factions CAF RGF';
  await tick(env);
  await env.plugin.onRoundEnded();
  env.rcon.nextMap = free;
  await newGame(env, 'Kokan_AAS_v1');
  assert.equal(stepOf(env), 0);
  await afterVote(env, 'Kokan_AAS_v1'); // the next one is a vote again
  assert.equal(stepOf(env), 1);
});

test('rotation: another layer than the fixed one comes from a vote', async (t) => {
  clock(t, EVE);
  const env = await rotEnv(EVE);
  t.after(() => env.plugin.unmount());
  env.rcon.nextMap = 'Next level is Kokan, layer is Kokan_AAS_v1, factions CAF RGF';
  await tick(env);
  await afterVote(env, 'Mestia_AAS_v1');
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

// ---- rotation: after a seed round ----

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

// ---- rotation: commands ----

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

// ---- rotation: review 2026-12-22 ----

const DISK_FULL = { dbFailNext: Infinity, dbFailMsg: 'disk full' }; // not a "busy" error, so no inner retries
const retrySync = (env) => env.plugin.enqueue(() => env.plugin.runSync());

test('rotation: a step whose list did not reach the server is not skipped, even with an older list live', async (t) => {
  clock(t, EVE);
  const env = await rotEnv(EVE);
  t.after(() => env.plugin.unmount());
  await env.plugin.onRoundEnded();
  env.rcon.failNext = 1; // the reload for step 2 fails, the server keeps voting on step 1
  await newGame(env, 'Kokan_AAS_v1');
  assert.equal(stepOf(env), 1);
  assert.equal(env.row().rotation.live.kind, null); // file and server differ: nobody knows what is up for vote
  await env.plugin.onRoundEnded();
  await newGame(env, 'Mestia_AAS_v1');
  assert.equal(stepOf(env), 1);
  assert.deepEqual(env.row().rotation.live.entries, ['Harju_RAAS_v1']);
});

test('rotation: a failed write leaves the old list live, its vote does not count for the new step', async (t) => {
  clock(t, EVE);
  const env = await rotEnv(EVE, { mode: 'sftp' });
  t.after(() => env.plugin.unmount());
  await env.plugin.onRoundEnded();
  sftpStub.faults.shortPut = 1;
  await newGame(env, 'Kokan_AAS_v1');
  assert.equal(env.file(), listFile('Kokan_AAS_v1', 'Mestia_AAS_v1')); // put back
  await env.plugin.onRoundEnded();
  await newGame(env, 'Mestia_AAS_v1');
  assert.equal(stepOf(env), 1);
  assert.equal(env.file(), listFile('Harju_RAAS_v1'));
});

test('rotation: the first list waits until the backup is in the database', async (t) => {
  clock(t, EVE);
  const env = await rotEnv(EVE, DISK_FULL);
  t.after(() => env.plugin.unmount());
  assert.equal(env.file(), ORIGINAL);
  env.db.failNext = 0;
  assert.equal(await retrySync(env), true);
  assert.equal(env.file(), listFile('Kokan_AAS_v1', 'Mestia_AAS_v1'));
  assert.equal(backupText(env), ORIGINAL);
});

test('rotation: an edit whose backup failed in /nextvote set is not overwritten later', async (t) => {
  clock(t, EVE);
  const env = await rotEnv(EVE);
  t.after(() => env.plugin.unmount());
  const edited = 'Skorpo_RAAS_v1\n';
  fs.writeFileSync(env.filePath, edited);
  Object.assign(env.db, { failNext: Infinity, failMsg: 'disk full' });
  assert.match(last(await setVia(env, ['Harju_AAS_v1'])), /Saving failed/);
  await env.plugin.onRoundEnded();
  await newGame(env, 'Kokan_AAS_v1');
  assert.equal(env.file(), edited);
  env.db.failNext = 0;
  assert.equal(await retrySync(env), true);
  assert.equal(backupText(env), edited);
});

test('the default list comes back after a vote even while the database is down', async (t) => {
  const env = await makeEnv();
  t.after(() => env.plugin.unmount());
  await setVia(env, ['Gorodok_RAAS_v1']);
  Object.assign(env.db, { failNext: Infinity, failMsg: 'disk full' });
  await env.plugin.onRoundEnded();
  await env.plugin.onNewGame();
  assert.equal(env.file(), ORIGINAL);
});

test('rotation: a replaced LayerVoting.cfg is noticed at start and at each new round', async (t) => {
  clock(t, EVE);
  const first = await rotEnv(EVE);
  const state = first.row();
  await first.plugin.unmount();
  const foreign = 'Skorpo_RAAS_v1\n';
  const list = renderList(['Kokan_AAS_v1', 'Mestia_AAS_v1'], Buffer.from(foreign)).toString();
  const env = await rotEnv(EVE, { filePath: first.filePath, file: foreign, state });
  t.after(() => env.plugin.unmount());
  assert.equal(env.file(), list);
  assert.equal(backupText(env), foreign);
  fs.writeFileSync(env.filePath, foreign);
  const reloads = env.rcon.calls.length;
  await newGame(env, 'Skorpo_RAAS_v1'); // the step stays, so its list does not change
  assert.equal(env.file(), list);
  assert.equal(env.rcon.calls.length, reloads + 1);
  await newGame(env, 'Narva_RAAS_v1'); // all in order: no reload
  assert.equal(env.rcon.calls.length, reloads + 1);
});

test('rotation: with the layer source down, falling back to the default list is announced', async (t) => {
  clock(t, '2026-12-22T12:00:00Z');
  const first = await rotEnv('2026-12-22T12:00:00Z');
  const state = first.row();
  await first.plugin.unmount();
  const env = await rotEnv('2026-12-22T12:00:00Z', { filePath: first.filePath, file: first.file(), state, fetchFails: true });
  t.after(() => env.plugin.unmount());
  assert.equal(env.file(), listFile('Narva_RAAS_v1'));
  assert.ok(env.channel.sent.some((m) => /cannot be checked[\s\S]*stays for its vote, then the default list applies/.test(m)));
  await env.plugin.onRoundEnded();
  await newGame(env, 'Narva_RAAS_v1');
  assert.equal(env.file(), ORIGINAL);
  assert.match(env.channel.sent.at(-1), /rotation pauses[\s\S]*default list applies until the layer source is back/);
  const n = env.channel.sent.length;
  await tick(env);
  assert.equal(env.channel.sent.length, n);
});

test('rotation: a round without news is stored too', async (t) => {
  clock(t, EVE);
  const env = await rotEnv(EVE);
  t.after(() => env.plugin.unmount());
  await env.plugin.onRoundEnded();
  await newGame(env, 'Skorpo_RAAS_v1');
  assert.equal(env.row().rotation.ended, null);
  assert.equal(env.row().history[0].layer, 'Skorpo_RAAS_v1');
});

test('parseRotation: map names work without spaces and apostrophes, unknown ones list the known', () => {
  const index = buildLayerIndex([[{ rawName: 'AlBasrah_AAS_v1', mapName: 'Al Basrah', gamemode: 'AAS' }, { rawName: 'FoolsRoad_AAS_v1', mapName: "Fool's Road", gamemode: 'AAS' }]]);
  const steps = (maps) => parseRotation(JSON.stringify({ timezone: 'UTC', schedule: [], rotations: { x: { steps: [{ maps, modes: ['AAS'] }] } } }), { index, validateEntries });
  assert.deepEqual(steps(['AlBasrah', 'foolsroad']).config.rotations.get('x').steps[0].maps, ['Al Basrah', "Fool's Road"]);
  assert.deepEqual(steps(['Nope', 'Nada']).errors, ['rotations.x.steps[0].maps: unknown map "Nope", "Nada" (known: "Al Basrah", "Fool\'s Road")']);
});

test('rotation: a pause whose reload failed is reloaded later', async (t) => {
  clock(t, EVE);
  const env = await rotEnv(EVE);
  t.after(() => env.plugin.unmount());
  setRotation(env, rotationFile({ schedule: [{ from: '00:00', rotation: null }] }));
  env.rcon.failNext = 1;
  await tick(env);
  assert.equal(env.file(), ORIGINAL); // written, but the server still has the old list
  const reloads = env.rcon.calls.length;
  assert.equal(await retrySync(env), true);
  assert.equal(env.rcon.calls.length, reloads + 1);
  assert.equal(env.row().rotation.live, null);
});

// ---- rotation: exclude ----

const EXCLUDED = '// header\r\n//CAF\r\nMEI'; // no line break at the end
const block = (eol, ...rules) =>
  ['// MapVoteNext: rules of the rotation, removed when it ends', ...rules, '// MapVoteNext: end of the rotation rules'].map((line) => line + eol).join('');
const exclLive = (...rules) => `${EXCLUDED}\r\n${block('\r\n', ...rules)}`;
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
  const live = exclLive('CAF', '+AirAssault');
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
  assert.equal(sibling(empty, 'ExcludedFactions.cfg'), block('\n', 'CAF'));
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

const exclEnv = (over = {}, exclude = ['CAF']) => rotEnv(EVE, { filePath: folderWith({ 'ExcludedFactions.cfg': EXCLUDED }), rotation: withExclude(exclude), ...over });

test('exclude: the file stays while the list changes; changed rules and hand edits are taken over', async (t) => {
  clock(t, EVE);
  const env = await exclEnv();
  t.after(() => env.plugin.unmount());
  await env.plugin.onRoundEnded();
  await newGame(env, 'Kokan_AAS_v1');
  assert.equal(sibling(env, 'ExcludedFactions.cfg'), exclLive('CAF'));
  setRotation(env, withExclude(['RGF']));
  await tick(env);
  assert.equal(sibling(env, 'ExcludedFactions.cfg'), exclLive('RGF'));
  assert.equal(stepOf(env), 1);
  fs.writeFileSync(path.join(path.dirname(env.filePath), 'ExcludedFactions.cfg'), '');
  await newGame(env, 'Skorpo_RAAS_v1'); // the operator emptied it, looked at in the next round
  assert.equal(sibling(env, 'ExcludedFactions.cfg'), block('\n', 'RGF'));
  setRotation(env, rotationFile());
  await tick(env);
  assert.equal(sibling(env, 'ExcludedFactions.cfg'), '');
});

test('exclude: a failed reload is retried, also during a manual list', async (t) => {
  clock(t, EVE);
  const env = await exclEnv();
  t.after(() => env.plugin.unmount());
  await setVia(env, ['Harju_AAS_v1']);
  setRotation(env, withExclude(['RGF']));
  env.rcon.failNext = 1;
  await tick(env);
  const reloads = env.rcon.calls.length;
  assert.equal(await retrySync(env), true);
  assert.equal(env.rcon.calls.length, reloads + 1);
  await tick(env);
  assert.equal(env.rcon.calls.length, reloads + 1);
  assert.equal(env.row().list.applied, true);
});

test('exclude: a write cut off by a crash does not count as an empty file of the operator', async (t) => {
  clock(t, EVE);
  const first = await exclEnv();
  await first.plugin.unmount();
  const file = path.join(path.dirname(first.filePath), 'ExcludedFactions.cfg');
  const put = first.plugin.transport;
  let state;
  first.plugin.transport = (ops) => {
    if (state || !fs.existsSync(file) || !/writeFile/.test(ops.fs)) return put.call(first.plugin, ops);
    fs.writeFileSync(file, ''); // the write has begun, then the process dies
    state = first.row();
    throw new Error('killed');
  };
  setRotation(first, withExclude(['RGF']));
  await tick(first);
  await first.plugin.unmount();
  fs.writeFileSync(file, '');
  const env = await rotEnv(EVE, { filePath: first.filePath, file: first.file(), state, rotation: rotationFile() });
  t.after(() => env.plugin.unmount());
  assert.equal(sibling(env, 'ExcludedFactions.cfg'), EXCLUDED);
});

test('exclude: clearing rotationPath gives the file back', async (t) => {
  clock(t, EVE);
  const first = await exclEnv();
  const state = first.row();
  await first.plugin.unmount();
  const env = await makeEnv({ filePath: first.filePath, file: first.file(), state, layersJson: ROT });
  t.after(() => env.plugin.unmount());
  assert.equal(sibling(env, 'ExcludedFactions.cfg'), EXCLUDED);
  assert.equal(env.row().excludedBackup, null);
  assert.equal(env.row().rotation, null);
});

test('exclude: status names the rules and says if the file is missing', async (t) => {
  clock(t, EVE);
  const env = await exclEnv({}, ['CAF', '+AirAssault']);
  t.after(() => env.plugin.unmount());
  const statusOf = async (e) => {
    const i = interaction('status');
    await e.plugin.onInteraction(i);
    return last(i);
  };
  assert.match(await statusOf(env), /\*\*Excluded:\*\* CAF, \+AirAssault$/m);
  const none = await rotEnv(EVE, { rotation: withExclude(['CAF']) });
  t.after(() => none.plugin.unmount());
  assert.match(await statusOf(none), /\*\*Excluded:\*\* CAF\n⚠️ ExcludedFactions\.cfg not found at .*, the exclusions do not apply/);
  await setVia(none, ['Harju_AAS_v1']);
  assert.equal(none.row().list.applied, true);
});

test('renderExclusions and ownExclusions: bytes stay, whatever is outside the block is the operator\'s', () => {
  const own = Buffer.from([0xef, 0xbb, 0xbf, 0x43, 0x41, 0x46, 0x0a, 0x2f, 0x2f, 0xfc]); // BOM, latin-1
  const live = renderExclusions(['MEI'], own);
  assert.deepEqual(live, Buffer.concat([own, Buffer.from('\n' + block('\n', 'MEI'))]));
  assert.deepEqual(ownExclusions(live), Buffer.concat([own, Buffer.from('\n')]));
  assert.equal(ownExclusions(Buffer.concat([live, Buffer.from('USMC\n')])).toString('latin1'), `${own.toString('latin1')}\nUSMC\n`);
  assert.equal(ownExclusions(live.subarray(0, -30)), null); // half a block: cut off
  assert.equal(ownExclusions(Buffer.from('')).length, 0);
});

test('exclude: with the database down the list still changes', async (t) => {
  clock(t, EVE);
  const env = await exclEnv();
  t.after(() => env.plugin.unmount());
  Object.assign(env.db, { failNext: Infinity, failMsg: 'disk full' });
  setRotation(env, withExclude(['RGF']));
  await env.plugin.onRoundEnded();
  await newGame(env, 'Kokan_AAS_v1');
  assert.equal(env.file(), listFile('Harju_RAAS_v1'));
  assert.equal(sibling(env, 'ExcludedFactions.cfg'), exclLive('CAF')); // not safe to write without the database
  const reloads = env.rcon.calls.length;
  await retrySync(env);
  assert.equal(env.plugin.lastSync.ok, false);
  assert.equal(env.rcon.calls.length, reloads);
  env.db.failNext = 0;
  await retrySync(env);
  assert.equal(env.plugin.lastSync.ok, true);
  assert.equal(sibling(env, 'ExcludedFactions.cfg'), exclLive('RGF'));
});

test('exclude: a missing file is reported once, not every round, and used when it appears', async (t) => {
  clock(t, EVE);
  const env = await rotEnv(EVE, { rotation: withExclude(['CAF']) });
  t.after(() => env.plugin.unmount());
  await newGame(env, 'Skorpo_RAAS_v1');
  await newGame(env, 'Narva_RAAS_v1');
  assert.equal(env.channel.sent.filter((m) => /ExcludedFactions\.cfg.*not found/.test(m)).length, 1);
  fs.writeFileSync(path.join(path.dirname(env.filePath), 'ExcludedFactions.cfg'), EXCLUDED);
  await newGame(env, 'Skorpo_RAAS_v1');
  assert.equal(sibling(env, 'ExcludedFactions.cfg'), exclLive('CAF'));
});

// ---- exclude: review 2026-12-22 ----

const PAUSE = () => rotationFile({ schedule: [{ from: '00:00', rotation: null }] });
const exclPath = (env) => path.join(path.dirname(env.filePath), 'ExcludedFactions.cfg');

test('exclude: lines the operator adds to the live file stay, the rotation\'s go', async (t) => {
  clock(t, EVE);
  const env = await exclEnv();
  t.after(() => env.plugin.unmount());
  fs.appendFileSync(exclPath(env), 'USMC\r\n');
  await newGame(env, 'Skorpo_RAAS_v1');
  assert.equal(sibling(env, 'ExcludedFactions.cfg'), `${EXCLUDED}\r\nUSMC\r\n${block('\r\n', 'CAF')}`);
  setRotation(env, PAUSE());
  await tick(env);
  assert.equal(sibling(env, 'ExcludedFactions.cfg'), `${EXCLUDED}\r\nUSMC\r\n`);
});

test('exclude: file gone for a moment, then back with our block: lists work, no endless reloads, block removed', async (t) => {
  clock(t, EVE);
  const env = await exclEnv();
  t.after(() => env.plugin.unmount());
  fs.renameSync(exclPath(env), `${exclPath(env)}.away`);
  await newGame(env, 'Skorpo_RAAS_v1');
  assert.equal(env.row().excludedBackup, null);
  fs.renameSync(`${exclPath(env)}.away`, exclPath(env));
  assert.match(last(await setVia(env, ['Harju_AAS_v1'])), /^Set\.$/);
  assert.equal(env.row().list.applied, true);
  const reloads = env.rcon.calls.length;
  await tick(env);
  assert.equal(await retrySync(env), true);
  assert.equal(env.rcon.calls.length, reloads);
  setRotation(env, PAUSE());
  await tick(env);
  assert.equal(sibling(env, 'ExcludedFactions.cfg'), `${EXCLUDED}\r\n`);
});

test('exclude: a block nobody remembers (state lost) is removed at start', async (t) => {
  clock(t, EVE);
  const env = await rotEnv(EVE, { filePath: folderWith({ 'ExcludedFactions.cfg': exclLive('CAF') }) });
  t.after(() => env.plugin.unmount());
  assert.equal(sibling(env, 'ExcludedFactions.cfg'), `${EXCLUDED}\r\n`);
  assert.equal(env.row().excludedBackup, null);
});

test('exclude: half a block without a backup is reported once and does not block lists', async (t) => {
  clock(t, EVE);
  const half = exclLive('CAF').slice(0, -20);
  const env = await rotEnv(EVE, { filePath: folderWith({ 'ExcludedFactions.cfg': half }), rotation: withExclude(['CAF']) });
  t.after(() => env.plugin.unmount());
  await setVia(env, ['Harju_AAS_v1']);
  assert.equal(env.row().list.applied, true);
  await env.plugin.onRoundEnded();
  await newGame(env, 'Harju_AAS_v1');
  assert.equal(env.row().list, null);
  assert.equal(sibling(env, 'ExcludedFactions.cfg'), half);
  assert.equal(env.channel.sent.filter((m) => /ExcludedFactions\.cfg.*half of the plugin's block/.test(m)).length, 1);
  const reloads = env.rcon.calls.length;
  await tick(env);
  assert.equal(env.rcon.calls.length, reloads);
});

test('exclude: database down, write fails, restart: the operator\'s file survives', async (t) => {
  clock(t, EVE);
  const first = await exclEnv();
  const state = first.row();
  Object.assign(first.db, { failNext: Infinity, failMsg: 'disk full' });
  const put = first.plugin.transport;
  first.plugin.transport = (ops) => {
    if (!/writeFile/.test(ops.fs)) return put.call(first.plugin, ops);
    fs.writeFileSync(exclPath(first), ''); // the disk is full: truncated, nothing written
    throw new Error('ENOSPC');
  };
  setRotation(first, rotationFile()); // no exclusions any more, same list
  await tick(first);
  await first.plugin.unmount();
  const env = await rotEnv(EVE, { filePath: first.filePath, file: first.file(), state });
  t.after(() => env.plugin.unmount());
  assert.equal(sibling(env, 'ExcludedFactions.cfg'), EXCLUDED);
});

test('exclude: a dropped backup that could not be saved does not hold back the next list', async (t) => {
  clock(t, EVE);
  const env = await exclEnv();
  t.after(() => env.plugin.unmount());
  setRotation(env, rotationFile());
  const { save } = env.plugin;
  let saves = 0;
  env.plugin.save = function () { // the note before the write is stored, then the database is gone
    if (saves++) Object.assign(env.db, { failNext: Infinity, failMsg: 'disk full' });
    return save.call(this);
  };
  await tick(env);
  assert.equal(sibling(env, 'ExcludedFactions.cfg'), EXCLUDED);
  await env.plugin.onRoundEnded();
  await newGame(env, 'Kokan_AAS_v1');
  assert.equal(env.file(), listFile('Harju_RAAS_v1'));
});

test('exclude: a write that was finished before a crash leaves no trace', async (t) => {
  clock(t, EVE);
  const first = await exclEnv();
  const state = { ...first.row(), torn: { excludedBackup: true } }; // killed between the write and the last save
  await first.plugin.unmount();
  const env = await rotEnv(EVE, { filePath: first.filePath, file: first.file(), state, rotation: withExclude(['CAF']) });
  t.after(() => env.plugin.unmount());
  fs.writeFileSync(exclPath(env), '// header\r\n'); // the operator removes lines at the end
  await newGame(env, 'Skorpo_RAAS_v1');
  assert.equal(sibling(env, 'ExcludedFactions.cfg'), `// header\r\n${block('\r\n', 'CAF')}`);
});

test('LayerVoting.cfg half restored when SquadJS dies: the backup survives', async (t) => {
  clock(t, EVE);
  const first = await rotEnv(EVE);
  const put = first.plugin.transport;
  let state;
  first.plugin.transport = (ops) => {
    if (!/writeFile/.test(ops.fs)) return put.call(first.plugin, ops);
    state ??= first.row(); // what the database holds at the moment of the crash
    throw new Error('killed');
  };
  setRotation(first, PAUSE());
  await tick(first);
  await first.plugin.unmount();
  const env = await rotEnv(EVE, { filePath: first.filePath, file: ORIGINAL.slice(0, 20), state, rotation: PAUSE() });
  t.after(() => env.plugin.unmount());
  assert.equal(env.file(), ORIGINAL);
  assert.equal(backupText(env), ORIGINAL);
});

// ---- rotation editor ----

// Discord refuses a message that breaks one of these limits.
const visible = (text) => /[^\s\p{Cc}\p{DI}\u2800]/u.test(text); // Discord refuses labels without anything to see
function assertDiscord({ content, components = [], files = [] }) {
  assert.ok(content.length > 0 && content.length <= 2000, `content has ${content.length} characters`);
  assert.ok(components.length <= 5, `${components.length} rows`);
  const seen = new Set();
  for (const { components: parts } of components) {
    assert.ok(parts.length >= 1 && parts.length <= 5, `${parts.length} parts in a row`);
    for (const c of parts) {
      assert.ok(c.custom_id.length <= 100 && !seen.has(c.custom_id), `custom ID ${c.custom_id}`);
      seen.add(c.custom_id);
      if (c.type === 2) {
        assert.ok(visible(c.label) && c.label.length <= 80, `button "${c.label}"`);
        continue;
      }
      assert.equal(parts.length, 1, 'a menu fills its row');
      assert.ok(c.placeholder.length <= 150, c.placeholder);
      assert.ok(c.options.length >= 1 && c.options.length <= 25, `${c.options.length} options`);
      assert.equal(new Set(c.options.map((o) => o.value)).size, c.options.length, 'values are unique');
      for (const o of c.options) assert.ok(visible(o.label) && o.label.length <= 100 && o.value && o.value.length <= 100, JSON.stringify(o));
      assert.ok((c.max_values ?? 1) <= c.options.length && (c.min_values ?? 1) <= (c.max_values ?? 1));
      assert.ok(c.options.filter((o) => o.default).length <= (c.max_values ?? 1), 'chosen');
    }
  }
  for (const f of files) assert.ok(f.attachment.length > 0 && f.name, 'empty attachment');
}

// An admin in front of the editor: can only use what is on the screen and enabled.
function editorOf(env, user = 'u1') {
  const ed = {
    screen: null, // the editor's message
    says: null, // last private answer next to it
    files: [],
    modal: null,
    get text() {
      return ed.screen.content;
    },
    part: (action) => ed.screen.components.flatMap((r) => r.components).find((c) => c.custom_id.split(':').slice(3).join(':') === action),
    async send(i) {
      i.user.id = user;
      i.showModal = async (m) => i.log.push({ type: 'modal', payload: m });
      ed.modal = null;
      await env.plugin.onInteraction(i);
      const answers = i.log.filter((e) => !e.type.startsWith('defer'));
      assert.ok(answers.length, 'a click without an answer: "This interaction failed"');
      for (const { type, payload } of answers) {
        if (type === 'modal') {
          ed.modal = payload;
          assert.ok(payload.title.length <= 45 && payload.custom_id.length <= 100);
          for (const { components: [f] } of payload.components) {
            assert.ok(f.label.length <= 45 && (f.value ?? '').length <= (f.max_length ?? 4000), JSON.stringify(f));
            assert.notEqual(f.value, ''); // Discord refuses an empty prefilled value
          }
          continue;
        }
        const message = typeof payload === 'string' ? { content: payload } : payload;
        assertDiscord(message);
        ed.files = message.files ?? [];
        if (type === 'reply') ed.says = message.content;
        else ed.screen = { components: [], ...message };
      }
      return ed;
    },
    command: (sub, file) => ed.send(Object.assign(interaction(sub), { commandName: 'rotation', options: { getSubcommand: () => sub, getAttachment: () => file } })),
    press(action, ...values) {
      const c = ed.part(action);
      assert.ok(c, `no "${action}" on the screen:\n${ed.text}`);
      assert.ok(!c.disabled, `"${action}" is disabled:\n${ed.text}`);
      if (c.type === 3) for (const v of values) assert.ok(c.options.some((o) => o.value === v), `no option ${v} in ${action}`);
      return ed.send(click(c.custom_id, values));
    },
    // like press(), but by what the options say
    choose(action, ...labels) {
      const { options } = ed.part(action);
      return ed.press(action, ...labels.map((label) => (options.find((o) => o.label === label) ?? assert.fail(`no "${label}" in ${options.map((o) => o.label)}`)).value));
    },
    // fills in the open input window; fields left out keep what is in them
    type(fields) {
      const inputs = new Map(ed.modal.components.map((r) => [r.components[0].custom_id, r.components[0]]));
      for (const key of Object.keys(fields)) assert.ok(inputs.has(key), `no field ${key}`);
      const i = click(ed.modal.custom_id);
      i.fields = { getTextInputValue: (key) => fields[key] ?? inputs.get(key).value ?? '' };
      return ed.send(i);
    }
  };
  return ed;
}
const edit = (env, user) => editorOf(env, user).command('edit');
const draftOf = (env, user = 'u1') => JSON.parse(editorText(env.plugin.editors.get(user)));
const noFile = () => path.join(fs.mkdtempSync(path.join(TMP, 'rot-')), 'rotation.json');

const STYLE = `{
  "timezone": "Europe/Berlin",
  "schedule": [
    { "days": "mon-fri", "from": "10:00", "rotation": "day" },
    { "days": "sat,sun", "from": "10:00", "rotation": "evening" },
    { "from": "02:00", "rotation": null }
  ],
  "rotations": {
    "day": {
      "steps": [
        { "layers": ["Narva_RAAS_v1", "Kokan_AAS_v1"] }
      ]
    },
    "evening": {
      "exclude": ["CAF+Armored", "+AirAssault"],
      "noRepeat": { "map": 4, "layer": 10 },
      "afterSeed": { "layers": ["Harju_RAAS_v1"] },
      "steps": [
        { "maps": ["Mestia", "Kokan"], "modes": ["AAS", "RAAS"] },
        { "layers": ["Harju_RAAS_v1|RGF+Armored|+AirAssault"] }
      ]
    }
  }
}
`;

test('renderRotation: README style, the content survives', () => {
  assert.equal(renderRotation(parse(STYLE).config), STYLE);
  const { config } = parse(rotationFile({ schedule: [{ days: 'fri-mon', from: '10:00', rotation: 'day' }, { days: 'tue,thu', from: '10:00', rotation: 'day' }] }));
  config.rotations.get('day').noRepeat.layer = 5;
  const again = parse(renderRotation(config)).config;
  assert.deepEqual([...again.schedule[0].days].sort(), [0, 1, 5, 6]);
  assert.match(renderRotation(config), /"mon,fri-sun"[^]*"tue,thu"[^]*"noRepeat": \{ "layer": 5 \}/);
  assert.equal(renderRotation(again), renderRotation(config));
  const empty = renderRotation({ timezone: 'UTC', schedule: [], rotations: new Map() });
  assert.deepEqual(parse(empty).errors, []);
});

test('/rotation: registered only with rotationPath, answers without it, roles, channel, database', async (t) => {
  clock(t, EVE);
  const off = await makeEnv();
  const env = await rotEnv(EVE);
  const dead = await rotEnv(EVE, { findFails: 99 });
  for (const e of [off, env, dead]) t.after(() => e.plugin.unmount());
  assert.deepEqual(off.client.created.map((c) => c.data.name), ['nextvote']);
  assert.deepEqual(env.client.created.map((c) => c.data.name), ['nextvote', 'rotation']);
  assert.deepEqual(env.client.created[1].data.options.map((o) => o.name), ['edit', 'download', 'upload']);
  assert.equal((await editorOf(off).command('edit')).says, 'No rotation here: the option rotationPath is empty.');
  assert.match((await editorOf(dead).command('edit')).says, /Could not load the state/);
  const call = (opts) => Object.assign(interaction('edit', {}, opts), { commandName: 'rotation' });
  assert.match((await editorOf(env).send(call({ roles: ['other'] }))).says, /not allowed to use \/rotation/);
  const elsewhere = call({ channelId: 'other' });
  await env.plugin.onInteraction(elsewhere);
  assert.deepEqual(elsewhere.log, []);
});

test('editor: opens on the file and marks what runs now', async (t) => {
  clock(t, EVE);
  const env = await rotEnv(EVE);
  t.after(() => env.plugin.unmount());
  const ed = await edit(env);
  assert.match(ed.text, /time zone UTC/);
  assert.match(ed.text, /daily 10:00 → day\n/);
  assert.match(ed.text, /daily 16:00 → evening +◀ now, step 1\/2/);
  assert.match(ed.text, /day \(1 step\)/);
  assert.match(ed.text, /evening \(2 steps\)/);
  assert.doesNotMatch(ed.text, /unsaved|❌|⚠️/);
  assert.equal(ed.part('save').disabled, true);
  assert.deepEqual(draftOf(env), rotationFile());
});

test('editor: a hand edit made a moment ago is what it opens on', async (t) => {
  clock(t, EVE);
  const env = await rotEnv(EVE);
  t.after(() => env.plugin.unmount());
  setRotation(env, rotationFile({ timezone: 'Europe/Berlin' }));
  const ed = await edit(env);
  assert.match(ed.text, /time zone Europe\/Berlin/);
  assert.match(ed.text, /◀ now/); // taken over before it opens
});

test('editor: what it starts from', async (t) => {
  clock(t, EVE);
  const open = async (over, prepare) => {
    const env = await rotEnv(EVE, over);
    t.after(() => env.plugin.unmount());
    prepare?.(env);
    const ed = await edit(env);
    return { ed, env, drafts: env.plugin.editors.size };
  };
  const mod = rotationFile({ rotations: { day: { steps: [{ layers: ['Mod_AAS_v1'] }] }, evening: { steps: [{ layers: ['Narva_RAAS_v1'] }] } } });
  const oneSourceDown = {
    extra: { layerSources: ['http://a', 'http://mod'] },
    fetch: async (url) => {
      if (url === 'http://mod') throw new Error('offline');
      return new Response(JSON.stringify(ROT));
    }
  };

  const rejected = await open({}, (env) => setRotation(env, '{'));
  assert.match(rejected.ed.text, /^The file on the disk has errors and is not in use\. Saving replaces it\.\n/);
  assert.match(rejected.ed.text, /evening/);
  assert.doesNotMatch(rejected.ed.text, /unsaved/);
  assert.equal(rejected.ed.part('save').disabled, false);

  const missing = await open({}, (env) => fs.rmSync(env.rotationPath));
  assert.match(missing.ed.text, /^The file is missing\. Saving creates it again\.\n/);
  assert.equal(missing.ed.part('save').disabled, false);

  const never = await open({ rotation: undefined, extra: { rotationPath: noFile() } });
  assert.match(never.ed.text, /There is no file yet/);
  assert.ok(never.ed.text.includes(`time zone ${Intl.DateTimeFormat().resolvedOptions().timeZone}`));
  assert.deepEqual(draftOf(never.env).schedule, []);

  const broken = await open({ rotation: rotationFile({ timezone: 'Foo/Bar' }) });
  assert.match(broken.ed.text, /timezone: must be a time zone/);
  assert.match(broken.ed.text, /\/rotation download/);
  assert.deepEqual([broken.ed.screen.components, broken.drafts], [[], 0]);

  const unreadable = await open({ rotation: undefined, extra: { rotationPath: TMP } }); // a folder
  assert.match(unreadable.ed.text, /cannot read the file/);
  assert.equal(unreadable.drafts, 0);

  const unsure = await open({ rotation: mod, ...oneSourceDown });
  assert.equal(unsure.ed.text, 'A layer source is unreachable, the file cannot be checked. Try again in a few minutes.');
  assert.equal(unsure.drafts, 0);

  const surelyBroken = await open({ rotation: '{', ...oneSourceDown });
  assert.match(surelyBroken.ed.text, /not valid JSON/);

  // the last valid version needs the missing source, and the file is gone: opening empty would lose it
  const paused = await open({
    ...oneSourceDown,
    rotation: undefined,
    extra: { ...oneSourceDown.extra, rotationPath: noFile() },
    state: { backup: backupOf(ORIGINAL), list: null, rotation: { raw: JSON.stringify(mod), entry: null, name: null, step: 0, live: null } }
  });
  assert.match(paused.ed.text, /cannot be checked/);
  assert.equal(paused.drafts, 0);

  const partly = await open(oneSourceDown);
  assert.match(partly.ed.text, /⚠️ A layer source is unreachable/);
  assert.equal(partly.drafts, 1);

  const none = await open({ fetchFails: true });
  assert.match(none.ed.text, /Layer source unreachable/);
  assert.equal(none.drafts, 0);
});

test('editor: the time zone comes from an input window, a wrong one is not taken over', async (t) => {
  clock(t, EVE);
  const env = await rotEnv(EVE);
  t.after(() => env.plugin.unmount());
  const ed = await edit(env);
  await ed.press('zone');
  assert.equal(ed.modal.components[0].components[0].value, 'UTC');
  await ed.type({ zone: 'Foo/Bar' });
  assert.match(ed.text, /❌ timezone: must be a time zone/);
  assert.equal(draftOf(env).timezone, 'UTC');
  await ed.press('zone');
  await ed.type({ zone: ' Europe/Berlin ' });
  assert.equal(draftOf(env).timezone, 'Europe/Berlin');
  assert.match(ed.text, /unsaved changes/);
  assert.doesNotMatch(ed.text, /❌/); // the report is gone
  assert.equal(ed.part('save').disabled, false);
  assert.equal(JSON.parse(fs.readFileSync(env.rotationPath, 'utf8')).timezone, 'UTC'); // nothing written
});

test('editor: drafts are private, expire after 60 minutes and survive /rotation edit', async (t) => {
  const go = clock(t, EVE);
  const env = await rotEnv(EVE);
  t.after(() => env.plugin.unmount());
  const ed = await edit(env);
  await ed.press('zone');
  await ed.type({ zone: 'Europe/Berlin' });
  const older = ed.part('schedule').custom_id;

  const other = editorOf(env, 'u2');
  await other.send(click(older));
  assert.equal(other.says, 'This editor expired, run /rotation edit again.');
  await other.command('edit');
  assert.match(other.text, /time zone UTC/); // a draft of their own

  go('2026-12-22T17:59:00Z');
  await ed.command('edit');
  assert.match(ed.text, /^Your draft from <t:\d+:t>\. Cancel starts over from the file\.\n/);
  assert.match(ed.text, /time zone Europe\/Berlin/);
  await ed.send(click(older));
  assert.equal(ed.says, 'This editor expired, run /rotation edit again.');

  go('2026-12-22T18:59:30Z');
  ed.says = null;
  await ed.press('zone');
  assert.equal(ed.modal, null);
  assert.match(ed.says, /expired/);
  await ed.command('edit');
  assert.match(ed.text, /time zone UTC/);

  await ed.press('cancel');
  assert.deepEqual([ed.text, ed.screen.components, env.plugin.editors.has('u1')], ['Cancelled.', [], false]);
  await ed.command('edit'); // no changes: starts from the file as it is now
  setRotation(env, rotationFile({ timezone: 'Europe/Paris' }));
  await ed.command('edit');
  assert.match(ed.text, /time zone Europe\/Paris/);

  const c = click(ed.part('zone').custom_id, [], { roles: ['other'] }); // lost the role meanwhile
  await env.plugin.onInteraction(c);
  assert.match(text(c), /not allowed to use \/rotation/);
});

test('editor: a click on an outdated screen changes nothing', async (t) => {
  clock(t, EVE);
  const env = await rotEnv(EVE);
  t.after(() => env.plugin.unmount());
  const ed = await edit(env);
  const cancel = ed.part('cancel').custom_id;
  await ed.press('zone');
  const typed = { ...ed.modal };
  await ed.type({ zone: 'Europe/Berlin' });
  await ed.send(click(cancel)); // sent before the screen changed
  assert.match(ed.text, /time zone Europe\/Berlin/);
  assert.equal(env.plugin.editors.has('u1'), true);
  ed.modal = typed; // the same window on a second device
  await ed.type({ zone: 'Europe/Paris' });
  assert.equal(draftOf(env).timezone, 'Europe/Berlin');
  await ed.press('cancel');
  assert.equal(ed.text, 'Cancelled.');
});

const chosen = (menu) => menu.options.filter((o) => o.default).map((o) => o.value);
// Opens the editor on a rotation file, at 17:00 on a Tuesday.
async function editorOn(t, rotation = rotationFile(), over = {}) {
  clock(t, EVE);
  const env = await rotEnv(EVE, { rotation, ...over });
  t.after(() => env.plugin.unmount());
  return { env, ed: await edit(env) };
}

test('editor: schedule entries', async (t) => {
  const { env, ed } = await editorOn(t);
  await ed.press('schedule');
  assert.match(ed.text, /1\. daily 10:00 → day\n2\. daily 16:00 → evening/);
  await ed.press('entryadd');
  assert.equal(ed.part('entrydone').disabled, true); // rotation and hour are open
  assert.equal(ed.part('entryrm'), undefined); // nothing to remove yet
  await ed.press('days', '1', '2', '3', '0');
  assert.deepEqual(chosen(ed.part('days')), ['1', '2', '3', '0']); // Monday first
  await ed.press('rot', '1');
  await ed.press('hour', '20');
  await ed.press('minute', '35');
  await ed.press('days');
  assert.equal(ed.part('entrydone').disabled, true); // no day
  await ed.press('days', '1', '2', '3');
  await ed.press('entrydone');
  assert.deepEqual(draftOf(env).schedule[2], { days: 'mon-wed', from: '20:35', rotation: 'evening' });

  await ed.press('entry', '2'); // change it into a pause
  assert.deepEqual([chosen(ed.part('rot')), chosen(ed.part('hour')), chosen(ed.part('minute'))], [['1'], ['20'], ['35']]);
  await ed.press('rot', 'pause');
  await ed.press('back');
  assert.equal(draftOf(env).schedule[2].rotation, 'evening'); // Back drops it
  await ed.press('entry', '2');
  await ed.press('rot', 'pause');
  await ed.press('entrydone');
  assert.equal(draftOf(env).schedule[2].rotation, null);
  await ed.press('entry', '2');
  await ed.press('entryrm');
  assert.deepEqual(draftOf(env), rotationFile());

  await ed.press('entry', '0'); // the same time twice
  await ed.press('hour', '16');
  await ed.press('entrydone');
  await ed.press('back');
  assert.match(ed.text, /❌ Cannot be saved yet:\n• schedule\[1\]: another entry has the same day and time/);
  assert.equal(ed.part('save').disabled, true);
});

test('editor: opening a schedule entry never changes it', async (t) => {
  const file = rotationFile({ schedule: [{ days: 'sat,sun', from: '09:07', rotation: 'day' }, { from: '02:00', rotation: null }] });
  const { env, ed } = await editorOn(t, file);
  await ed.press('schedule');
  for (const i of ['0', '1']) {
    await ed.press('entry', i);
    if (i === '0') assert.deepEqual([ed.part('minute').options.length, chosen(ed.part('minute'))], [13, ['07']]);
    if (i === '1') assert.deepEqual(chosen(ed.part('rot')), ['pause']);
    await ed.press('entrydone');
  }
  assert.deepEqual(draftOf(env), file);
});

test('editor: add and delete rotations', async (t) => {
  const { env, ed } = await editorOn(t);
  await ed.press('rotations');
  assert.match(ed.text, /1\. day \(1 step\)\n2\. evening \(2 steps\)/);
  for (const [name, reason] of [['  ', /1 to 40/], ['x'.repeat(41), /1 to 40/], [' day ', /already/]]) {
    await ed.press('nameask');
    await ed.type({ name });
    assert.match(ed.text, reason);
  }
  assert.equal(env.plugin.editors.get('u1').config.rotations.size, 2);
  await ed.press('nameask');
  await ed.type({ name: ' weekend ' });
  assert.match(ed.text, /weekend/);
  assert.match(ed.text, /not in the schedule/i);
  assert.deepEqual(draftOf(env).rotations.weekend, { steps: [] });
  await ed.press('back');
  await ed.press('back');
  assert.match(ed.text, /rotations\.weekend\.steps: must be a list with at least one step/);
  await ed.press('rotations');
  await ed.press('rotation', '2');
  await ed.press('drop');
  assert.match(ed.text, /Delete .*weekend/);
  await ed.press('dropno');
  assert.ok('weekend' in draftOf(env).rotations);
  await ed.press('drop');
  await ed.press('dropyes');
  assert.deepEqual(draftOf(env), rotationFile());
  await ed.press('rotation', '1'); // evening is in the schedule
  assert.match(ed.text, /daily 16:00/);
  await ed.press('drop');
  assert.match(ed.text, /❌ .*daily 16:00/);
  assert.equal(ed.part('dropyes'), undefined);
  assert.deepEqual(draftOf(env), rotationFile());
});

test('editor: no repeat comes from an input window', async (t) => {
  const { env, ed } = await editorOn(t);
  await ed.press('rotations');
  await ed.press('rotation', '1');
  assert.match(ed.text, /No repeat: off/);
  const set = async (fields) => {
    await ed.press('repeat');
    await ed.type(fields);
    return draftOf(env).rotations.evening.noRepeat;
  };
  assert.deepEqual(await set({ map: '4', layer: '' }), { map: 4 });
  assert.match(ed.text, /No repeat: map 4 rounds/);
  for (const bad of ['abc', '51', '-1', '1.5']) {
    assert.deepEqual(await set({ layer: bad }), { map: 4 }, bad);
    assert.match(ed.text, /❌ rotations\.evening\.noRepeat\.layer: must be a whole number from 0 to 50/);
  }
  assert.deepEqual(await set({ layer: ' 1 ' }), { map: 4, layer: 1 }); // the other field still holds its value
  assert.match(ed.text, /map 4 rounds, layer 1 round$/m);
  assert.equal(await set({ map: '0', layer: '0' }), undefined);
});

test('editor: awkward names from a file made by hand', async (t) => {
  const steps = '{ "steps": [{ "layers": ["Narva_RAAS_v1"] }] }';
  const names = ['', ' ', 'x'.repeat(150), '`a`\n@everyone', '__proto__', '10', 'constructor', '\u200B', '\u3164\u2800'];
  const file = `{ "timezone": "UTC", "schedule": [${names.map((n, i) => `{ "from": "1${i}:00", "rotation": ${JSON.stringify(n)} }`)}],
    "rotations": { ${names.map((n) => `${JSON.stringify(n)}: ${steps}`)} } }`;
  const { env, ed } = await editorOn(t, file);
  assert.doesNotMatch(ed.text, /❌/);
  await ed.press('rotations');
  for (const i of names.keys()) {
    await ed.press('rotation', String(i));
    await ed.press('drop'); // refused, it is in the schedule
    assert.match(ed.text, /❌/);
    await ed.press('repeat');
    await ed.type({ map: '2' });
    await ed.press('back');
  }
  await ed.press('back');
  await ed.press('schedule');
  for (const i of names.keys()) {
    await ed.press('entry', String(i));
    await ed.press('entrydone');
  }
  const { config, errors } = parse(editorText(env.plugin.editors.get('u1')));
  assert.deepEqual(errors, []);
  assert.deepEqual([...config.rotations.keys()].sort(), [...names].sort());
  assert.deepEqual(config.schedule.map((e) => e.rotation), names);
  assert.ok([...config.rotations.values()].every((r) => r.noRepeat.map === 2));
});

test('editor: more than 25 entries, rotations and steps', async (t) => {
  const many = [...Array(30).keys()];
  const steps = many.map((i) => ({ layers: [i % 2 ? 'Narva_RAAS_v1' : 'Harju_RAAS_v1'] }));
  const file = {
    timezone: 'UTC',
    schedule: many.map((i) => ({ from: `${nn(i % 24)}:${i < 24 ? '00' : '30'}`, rotation: `r${i}` })),
    rotations: Object.fromEntries(many.map((i) => [`r${i}`, { steps: i ? steps.slice(0, 1) : steps }]))
  };
  const { env, ed } = await editorOn(t, file);
  await ed.press('schedule');
  assert.equal(ed.part('entry').options.length, 25);
  await ed.press('entry', '24'); // 00:30 → r24, its rotation is on the second page
  assert.match(ed.part('rot').placeholder, /r24/);
  await ed.press('entrydone');
  assert.deepEqual(draftOf(env), file);
  await ed.press('more');
  assert.deepEqual(ed.part('entry').options.map((o) => o.value), ['25', '26', '27', '28', '29']);
  await ed.press('entry', '28');
  await ed.press('hour', '23');
  await ed.press('minute', '55');
  assert.deepEqual(ed.part('rot').options.map((o) => o.value), ['pause', ...many.slice(0, 24).map(String)]);
  await ed.press('more');
  assert.deepEqual(chosen(ed.part('rot')), ['28']);
  await ed.press('rot', '29');
  await ed.press('entrydone');
  Object.assign(file.schedule[28], { from: '23:55', rotation: 'r29' });
  assert.deepEqual(draftOf(env), file); // all 30 are still there
  await ed.press('back');
  await ed.press('rotations');
  await ed.press('more');
  await ed.press('rotation', '29');
  assert.match(ed.text, /r29/);
  await ed.press('back');
  await ed.press('rotation', '0');
  await ed.press('more');
  assert.equal(ed.part('step').options.at(-1).value, '29');
});

// Opens a rotation in the editor.
async function rotationScreen(t, name, rotation, over) {
  const { env, ed } = await editorOn(t, rotation, over);
  await ed.press('rotations');
  await ed.choose('rotation', name);
  return { env, ed, steps: () => draftOf(env).rotations[name].steps };
}

test('editor: a step with fixed layers uses the screens of /nextvote set', async (t) => {
  const { env, ed, steps } = await rotationScreen(t, 'evening');
  await ed.press('stepadd');
  await ed.press('newfixed');
  assert.match(ed.text, /evening, step 3 \(0\/6\)/);
  assert.equal(ed.part('pick:set').label, 'Done');
  assert.equal(ed.part('pick:cancel').label, 'Back');
  await ed.press('pick:addex');
  await ed.press('pick:map:medium', 'Harju');
  await ed.press('pick:layer', 'Harju_AAS_v1');
  await ed.press('pick:next');
  await ed.press('pick:t1f', 'RGF');
  await ed.press('pick:t1u', 'Armored');
  await ed.press('pick:t2f', '__all');
  await ed.press('pick:t2u', 'AirAssault');
  await ed.press('pick:take');
  await ed.press('pick:add');
  await ed.press('pick:map:medium', 'Narva');
  await ed.press('pick:layer', 'Narva_RAAS_v1');
  await ed.press('pick:take');
  assert.equal(steps().length, 2); // nothing before Done
  await ed.press('pick:set');
  assert.deepEqual(steps()[2], { layers: ['Harju_AAS_v1|RGF+Armored|+AirAssault', 'Narva_RAAS_v1'] });
  assert.match(ed.text, /3\. Harju_AAS_v1\|RGF\+Armored\|\+AirAssault, Narva_RAAS_v1/);

  await ed.press('step', '0');
  assert.match(ed.text, /Kokan_AAS_v1, Mestia_AAS_v1/);
  await ed.press('stepedit');
  await ed.press('pick:rm');
  await ed.press('pick:rmpick', '0');
  await ed.press('pick:rmyes');
  await ed.press('pick:cancel');
  assert.deepEqual(steps()[0], rotationFile().rotations.evening.steps[0]); // Back keeps the old step
  assert.ok(ed.part('stepedit'));
  assert.equal(env.plugin.drafts.size, 0); // the draft of /nextvote set is another one
});

test('editor: a step with maps and modes', async (t) => {
  const { ed, steps } = await rotationScreen(t, 'day');
  await ed.press('stepadd');
  await ed.press('newmaps');
  assert.equal(ed.part('mapsdone').disabled, true);
  await ed.press('maps:medium', 'Mestia', 'Skorpo');
  assert.equal(ed.part('mapsdone').disabled, true); // no mode yet
  await ed.choose('modes', 'AAS');
  assert.match(ed.text, /Skorpo has no layer in AAS/);
  assert.equal(ed.part('mapsdone').disabled, true);
  await ed.choose('modes', 'AAS', 'RAAS');
  assert.doesNotMatch(ed.text, /no layer/);
  await ed.press('mapsdone');
  assert.deepEqual(steps()[1], { maps: ['Mestia', 'Skorpo'], modes: ['AAS', 'RAAS'] });
  await ed.press('step', '1');
  await ed.press('stepedit');
  assert.deepEqual([chosen(ed.part('maps:medium')), chosen(ed.part('modes'))], [['Mestia', 'Skorpo'], ['AAS', 'RAAS']]);
  await ed.press('maps:medium');
  await ed.press('back');
  assert.deepEqual(steps()[1].maps, ['Mestia', 'Skorpo']);
  await ed.press('stepedit');
  await ed.press('maps:medium', 'Harju', 'Skorpo');
  await ed.press('mapsdone');
  assert.deepEqual(steps()[1].maps, ['Skorpo', 'Harju']); // what stays keeps its place, new ones follow
});

test('editor: choices on other pages of the map menu stay', async (t) => {
  const file = { timezone: 'UTC', schedule: [{ from: '00:00', rotation: 'big' }], rotations: { big: { steps: [{ maps: ['M30', 'M02', 'Tiny'], modes: ['AAS'] }] } } };
  const { ed, steps } = await rotationScreen(t, 'big', file, { layersJson: BIG });
  await ed.press('step', '0');
  await ed.press('stepedit');
  assert.equal(ed.part('more').label, 'More maps');
  assert.deepEqual(chosen(ed.part('maps:medium')), ['M02']);
  await ed.press('maps:medium', 'M01', 'M02');
  await ed.press('more');
  assert.deepEqual(chosen(ed.part('maps:medium')), ['M30']);
  assert.match(ed.text, /M30, M02, Tiny, M01/);
  await ed.press('maps:medium', 'M29');
  await ed.press('maps:small');
  await ed.press('mapsdone');
  assert.deepEqual(steps()[0].maps, ['M02', 'M01', 'M29']);
});

test('editor: maps chosen on another page stay, also if more were loaded meanwhile', async (t) => {
  const file = { timezone: 'UTC', schedule: [], rotations: { big: { steps: [{ maps: ['M25', 'M30'], modes: ['AAS'] }] } } };
  const { env, ed } = await rotationScreen(t, 'big', file, { layersJson: BIG });
  await ed.press('step', '0');
  await ed.press('stepedit');
  await ed.press('more'); // M26-M30
  env.plugin.layers = buildLayerIndex([[...BIG.Maps, { ...BIG.Maps[0], rawName: 'A00_AAS_v1', mapName: 'A00' }]]); // now M25-M30
  await ed.press('maps:medium', 'M29', 'M30');
  assert.match(ed.text, /^Maps: M25, M30, M29$/m);
});

test('editor: steps move up and down and can be removed', async (t) => {
  const { ed, steps } = await rotationScreen(t, 'evening');
  const [first, second] = steps();
  await ed.press('step', '0');
  assert.deepEqual([ed.part('stepup').disabled, ed.part('stepdown').disabled], [true, false]);
  await ed.press('stepdown');
  assert.deepEqual(steps(), [second, first]);
  assert.match(ed.text, /step 2/); // still the same one on the screen
  assert.deepEqual([ed.part('stepup').disabled, ed.part('stepdown').disabled], [false, true]);
  await ed.press('stepup');
  assert.deepEqual(steps(), [first, second]);
  await ed.press('steprm');
  assert.deepEqual(steps(), [second]);
  await ed.press('step', '0');
  await ed.press('steprm');
  await ed.press('back');
  await ed.press('back');
  assert.match(ed.text, /rotations\.evening\.steps: must be a list with at least one step/);
});

test('editor: after seed is a step without an order', async (t) => {
  const { env, ed } = await rotationScreen(t, 'evening');
  const afterSeed = () => draftOf(env).rotations.evening.afterSeed;
  await ed.press('seed');
  await ed.press('newmaps');
  await ed.press('maps:medium', 'Kokan');
  await ed.choose('modes', 'RAAS');
  await ed.press('mapsdone');
  assert.deepEqual(afterSeed(), { maps: ['Kokan'], modes: ['RAAS'] });
  assert.match(ed.text, /After seed: Kokan · RAAS/);
  await ed.press('seed');
  assert.match(ed.text, /evening, after seed/);
  assert.deepEqual([ed.part('stepup'), ed.part('stepdown')], [undefined, undefined]);
  await ed.press('steprm');
  assert.equal(afterSeed(), undefined);
});

test('editor: exclusions', async (t) => {
  const { env, ed } = await rotationScreen(t, 'evening');
  const rules = () => draftOf(env).rotations.evening.exclude;
  await ed.press('exclusions');
  assert.equal(ed.part('ruleadd').disabled, true);
  await ed.choose('rulef', 'CAF');
  assert.deepEqual(ed.part('ruleu').options.map((o) => o.label), ['Whole faction', 'CombinedArms', 'Armored']);
  await ed.press('ruleadd');
  assert.deepEqual(rules(), ['CAF']);
  await ed.choose('rulef', 'All factions');
  assert.equal(ed.part('ruleadd').disabled, true); // needs a unit
  assert.match(ed.text, /Pick a unit/);
  await ed.choose('ruleu', 'AirAssault');
  await ed.press('ruleadd');
  await ed.choose('rulef', 'RGF');
  await ed.choose('ruleu', 'Armored');
  await ed.press('ruleadd');
  assert.deepEqual(rules(), ['CAF', '+AirAssault', 'RGF+Armored']);
  await ed.choose('rulef', 'CAF');
  assert.match(ed.text, /Already excluded/);
  assert.equal(ed.part('ruleadd').disabled, true);
  await ed.choose('rulerm', '+AirAssault');
  assert.deepEqual(rules(), ['CAF', 'RGF+Armored']);
  await ed.press('back');
  assert.match(ed.text, /Excluded: CAF, RGF\+Armored/);
  await ed.press('back');
  await ed.press('back');
  assert.match(ed.text, /evening \(2 steps, 2 exclusions\)/);
  assert.equal(ed.part('save').disabled, false);
});

test('editor: exclusions with more than 24 factions', async (t) => {
  const file = { timezone: 'UTC', schedule: [], rotations: { big: { steps: [{ layers: ['M01_AAS_v1'] }] } } };
  const { env, ed } = await rotationScreen(t, 'big', file, { layersJson: BIG });
  await ed.press('exclusions');
  assert.equal(ed.part('rulef').options.length, 25);
  await ed.press('more');
  await ed.choose('rulef', 'F40');
  await ed.press('more');
  assert.match(ed.part('rulef').placeholder, /F40/); // chosen on the other page
  await ed.choose('ruleu', 'Armored');
  await ed.press('ruleadd');
  assert.deepEqual(draftOf(env).rotations.big.exclude, ['F40+Armored']);
});

test('editor: a click on a faction means that faction, also if more were loaded meanwhile', async (t) => {
  const { env, ed } = await rotationScreen(t, 'evening');
  await ed.press('exclusions');
  env.plugin.layers = buildLayerIndex([[...ROT.Maps, layerOf('Kokan_AAS_v9', 'AAA')]]); // a missing source is back
  await ed.choose('rulef', 'CAF');
  await ed.press('ruleadd');
  assert.deepEqual(draftOf(env).rotations.evening.exclude, ['CAF']);
});

test('editor: going on with a draft names only buttons that are there', async (t) => {
  const { env, ed } = await editorOn(t);
  redraft(env, rotationFile({ timezone: 'Europe/Berlin' }));
  await ed.command('edit');
  assert.match(ed.text, /^Your draft from <t:\d+:t>\. Cancel starts over from the file\.\n/);
  await ed.press('save');
  await ed.command('edit');
  assert.match(ed.text, /^Your draft from <t:\d+:t>\. Cancel on the first screen starts over from the file\.\n/);
  assert.equal(ed.part('mydraft'), undefined); // nothing failed
  await ed.press('back');
  assert.ok(ed.part('cancel'));
});

test('diffRotation: one line per setting, schedule entry and step', () => {
  const before = JSON.parse(STYLE);
  const diff = (change) => {
    const after = structuredClone(before);
    change(after);
    return diffRotation(parse(before).config, parse(after).config);
  };
  const { evening } = before.rotations;
  assert.deepEqual(diff(() => {}), []);
  assert.deepEqual(diff((f) => (f.timezone = 'UTC')), ['- time zone: Europe/Berlin', '+ time zone: UTC']);
  assert.deepEqual(diff((f) => f.schedule.reverse()), []); // the order means nothing
  assert.deepEqual(diff((f) => f.schedule.splice(0, 1, { days: 'sun', from: '20:00', rotation: 'day' })), [
    '- schedule: mon-fri 10:00 → day',
    '+ schedule: sun 20:00 → day'
  ]);
  assert.deepEqual(diff((f) => (f.rotations.evening.steps[1].layers = ['Harju_RAAS_v1'])), [
    '- evening, step 2: Harju_RAAS_v1|RGF+Armored|+AirAssault',
    '+ evening, step 2: Harju_RAAS_v1'
  ]);
  assert.deepEqual(diff((f) => f.rotations.evening.steps.unshift({ layers: ['Narva_RAAS_v1'] })), ['+ evening, step 1: Narva_RAAS_v1']); // the others only move
  assert.deepEqual(diff((f) => f.rotations.evening.steps.reverse()).length, 2);
  assert.deepEqual(diff((f) => Object.assign(f.rotations.evening, { exclude: undefined, noRepeat: { map: 1 }, afterSeed: { maps: ['Kokan'], modes: ['AAS'] } })), [
    '- evening, exclusions: CAF+Armored, +AirAssault',
    '- evening, no repeat: map 4 rounds, layer 10 rounds',
    '+ evening, no repeat: map 1 round',
    '- evening, after seed: Harju_RAAS_v1',
    '+ evening, after seed: Kokan · AAS'
  ]);
  assert.deepEqual(diff((f) => Object.assign(f, { schedule: f.schedule.slice(1), rotations: { evening, new: { steps: [{ layers: ['Narva_RAAS_v1'] }] } } })), [
    '- schedule: mon-fri 10:00 → day',
    '- day, step 1: Narva_RAAS_v1, Kokan_AAS_v1',
    '+ new, step 1: Narva_RAAS_v1'
  ]);
  assert.deepEqual(diffRotation(null, parse(rotationFile({ schedule: [], rotations: {} })).config), ['+ time zone: UTC']);
});

// Puts a whole new content into the open draft, as many clicks would.
const redraft = (env, file) => (env.plugin.editors.get('u1').config = parse(file).config);
const withEvening = (over) => {
  const file = rotationFile();
  Object.assign(file.rotations.evening, over);
  return file;
};
const STEPS = rotationFile().rotations.evening.steps;
const nextLine = (ed) => /^Next vote: (.*)$/m.exec(ed.text)?.[1];
const afterVote = async (env, layer) => {
  await env.plugin.onRoundEnded();
  await newGame(env, layer);
};

test('save: the line about the next vote says what then happens', async (t) => {
  clock(t, EVE);
  const SEED = { layers: ['Skorpo_RAAS_v1'] };
  const DRAWN = { maps: ['Narva', 'Kokan', 'Harju'], modes: ['RAAS'] }; // Narva is running
  const cases = [
    {
      name: 'another rotation changes',
      to: rotationFile({ rotations: { ...rotationFile().rotations, day: { steps: [{ layers: ['Skorpo_RAAS_v1'] }] } } }),
      says: 'evening, step 1/2 – no change.',
      list: ['Kokan_AAS_v1', 'Mestia_AAS_v1']
    },
    { name: 'fixed list', to: withEvening({ steps: [{ layers: ['Narva_RAAS_v1'] }, STEPS[1]] }), says: 'evening, step 1/2 – its list changes.', list: ['Narva_RAAS_v1'] },
    { name: 'maps', to: withEvening({ steps: [{ maps: ['Skorpo'], modes: ['RAAS'] }] }), says: 'evening, step 1/1 – a new list is drawn.', list: ['Skorpo_RAAS_v1'] },
    {
      name: 'no repeat, the running map is on the list',
      from: withEvening({ steps: [DRAWN] }),
      to: withEvening({ steps: [DRAWN], noRepeat: { map: 1 } }),
      says: 'evening, step 1/1 – a new list is drawn.',
      list: ['Kokan_RAAS_v1', 'Harju_RAAS_v1']
    },
    {
      name: 'no repeat, but nothing on the list is blocked',
      from: withEvening({ steps: [{ maps: ['Skorpo', 'Kokan'], modes: ['RAAS'] }] }),
      to: withEvening({ steps: [{ maps: ['Skorpo', 'Kokan'], modes: ['RAAS'] }], noRepeat: { map: 1 } }),
      says: 'evening, step 1/1 – no change.',
      list: ['Skorpo_RAAS_v1', 'Kokan_RAAS_v1']
    },
    {
      name: 'no repeat after seed',
      from: withEvening({ afterSeed: { maps: ['Harju', 'Kokan', 'Mestia'], modes: ['RAAS'] } }),
      env: { currentMap: SEEDING },
      to: withEvening({ afterSeed: { maps: ['Harju', 'Kokan', 'Mestia'], modes: ['RAAS'] }, noRepeat: { map: 1 } }),
      says: 'evening, after seed – a new list is drawn.',
      list: ['Kokan_RAAS_v1', 'Mestia_RAAS_v1']
    },
    {
      name: 'the running schedule entry',
      before: (env) => afterVote(env, 'Mestia_AAS_v1'), // on step 2 now
      to: rotationFile({ schedule: [{ from: '15:00', rotation: 'evening' }] }),
      says: 'evening starts at step 1.',
      list: ['Kokan_AAS_v1', 'Mestia_AAS_v1']
    },
    {
      name: 'the step was not touched',
      before: (env) => afterVote(env, 'Mestia_AAS_v1'),
      to: withEvening({ steps: [{ layers: ['Narva_RAAS_v1'] }, STEPS[1]] }),
      says: 'evening, step 2/2 – no change.',
      list: ['Harju_RAAS_v1']
    },
    { name: 'pause', to: rotationFile({ schedule: [{ from: '00:00', rotation: null }] }), says: 'the default list, the rotation pauses.', file: ORIGINAL },
    { name: 'still paused', from: PAUSE(), to: withEvening({}), change: (f) => (f.schedule = [{ from: '01:00', rotation: null }]), says: 'the default list, no change.', file: ORIGINAL },
    { name: 'end of a pause', from: PAUSE(), to: rotationFile(), says: 'evening starts at step 1.', list: ['Kokan_AAS_v1', 'Mestia_AAS_v1'] },
    {
      name: 'after seed, its own list',
      from: withEvening({ afterSeed: SEED }),
      env: { currentMap: SEEDING },
      to: withEvening({ afterSeed: { layers: ['Narva_RAAS_v1'] } }),
      says: 'evening, after seed – its list changes.',
      list: ['Narva_RAAS_v1']
    },
    { name: 'after seed is new', env: { currentMap: SEEDING }, to: withEvening({ afterSeed: SEED }), says: 'evening, after seed instead of evening, step 1/2.', list: ['Skorpo_RAAS_v1'] },
    { name: 'after seed is gone', from: withEvening({ afterSeed: SEED }), env: { currentMap: SEEDING }, to: rotationFile(), says: 'evening, step 1/2 instead of evening, after seed.', list: ['Kokan_AAS_v1', 'Mestia_AAS_v1'] },
    {
      name: 'an entry starts during a seed round',
      from: PAUSE(),
      env: { currentMap: SEEDING },
      to: withEvening({ afterSeed: SEED }),
      says: 'evening, after seed. Then evening starts at step 1.',
      list: ['Skorpo_RAAS_v1']
    },
    {
      name: 'list of an admin',
      before: (env) => setVia(env, ['Harju_AAS_v1']),
      to: withEvening({ steps: [{ layers: ['Narva_RAAS_v1'] }] }),
      says: 'the list of Admin, no change. Then: evening, step 1/1 – its list changes.',
      list: ['Harju_AAS_v1'],
      then: async (env) => {
        await afterVote(env, 'Harju_AAS_v1');
        assert.equal(env.file(), listFile('Narva_RAAS_v1'));
      }
    },
    {
      name: 'a vote is running',
      before: (env) => env.plugin.onRoundEnded(),
      to: withEvening({ steps: [STEPS[0], { layers: ['Narva_RAAS_v1'] }] }),
      says: 'evening, step 2/2 – its list changes. Applies after this vote.',
      list: ['Kokan_AAS_v1', 'Mestia_AAS_v1'], // not touched during the vote
      then: async (env) => {
        await newGame(env, 'Kokan_AAS_v1');
        assert.equal(env.file(), listFile('Narva_RAAS_v1'));
      }
    },
    {
      name: 'the vote on the list of an admin is running',
      before: async (env) => {
        await setVia(env, ['Harju_AAS_v1']);
        await env.plugin.onRoundEnded();
      },
      to: withEvening({ steps: [{ layers: ['Narva_RAAS_v1'] }] }),
      says: 'evening, step 1/1 – its list changes. Applies after this vote.',
      list: ['Harju_AAS_v1'],
      then: async (env) => {
        await newGame(env, 'Harju_AAS_v1');
        assert.equal(env.file(), listFile('Narva_RAAS_v1'));
      }
    },
    {
      name: 'the vote is running on the step because the list of an admin did not get there',
      before: async (env) => {
        const heal = outage(env, () => env.plugin.adminListActive());
        await setVia(env, ['Harju_AAS_v1']);
        await env.plugin.onRoundEnded();
        heal();
      },
      to: withEvening({ steps: [STEPS[0], { layers: ['Narva_RAAS_v1'] }] }),
      says: 'evening, step 2/2 – its list changes. Applies after this vote.',
      list: ['Kokan_AAS_v1', 'Mestia_AAS_v1'],
      then: async (env) => {
        await newGame(env, 'Kokan_AAS_v1');
        assert.equal(env.file(), listFile('Narva_RAAS_v1'));
      }
    },
    {
      name: 'an admin has fixed a layer that is also on the list, the round is over',
      before: async (env) => {
        env.rcon.nextMap = 'Next level is Mestia, layer is Mestia_AAS_v1, factions CAF RGF';
        await tick(env);
        await env.plugin.onRoundEnded();
      },
      to: withEvening({ steps: [{ layers: ['Narva_RAAS_v1'] }, STEPS[1]] }),
      says: 'evening, step 1/2 – its list changes. Applies after this vote.',
      list: ['Kokan_AAS_v1', 'Mestia_AAS_v1'],
      then: async (env) => {
        await newGame(env, 'Mestia_AAS_v1');
        assert.equal(env.file(), listFile('Narva_RAAS_v1'));
      }
    },
    {
      name: 'the vote after a seed round is running',
      from: withEvening({ afterSeed: SEED }),
      env: { currentMap: SEEDING },
      before: (env) => env.plugin.onRoundEnded(),
      to: withEvening({ afterSeed: { layers: ['Narva_RAAS_v1'] } }),
      says: 'evening, step 1/2 – no change. Applies after this vote.',
      list: ['Skorpo_RAAS_v1'],
      then: async (env) => {
        await newGame(env, 'Skorpo_RAAS_v1');
        assert.equal(env.file(), listFile('Kokan_AAS_v1', 'Mestia_AAS_v1'));
      }
    },
    ...[
      // it goes on behind the step that was voted on, wherever that is now
      { name: 'a step added at the end', steps: [...STEPS, { layers: ['Skorpo_RAAS_v1'] }], says: 'evening, step 3/3 – its list changes.', next: ['Skorpo_RAAS_v1'] },
      { name: 'a step added at the front', steps: [{ layers: ['Skorpo_RAAS_v1'] }, ...STEPS], says: 'evening, step 1/3 – its list changes.', next: ['Skorpo_RAAS_v1'] }
    ].map(({ name, steps, says, next }) => ({
      name: `${name} during the vote on the last step`,
      before: async (env) => {
        await afterVote(env, 'Mestia_AAS_v1');
        await env.plugin.onRoundEnded();
      },
      to: withEvening({ steps }),
      says: `${says} Applies after this vote.`,
      list: ['Harju_RAAS_v1'],
      then: async (env) => {
        await newGame(env, 'Harju_RAAS_v1');
        assert.equal(env.file(), listFile(...next));
      }
    })),
    {
      name: 'list of an admin in a seed round',
      from: withEvening({ afterSeed: SEED }),
      env: { currentMap: SEEDING },
      before: (env) => setVia(env, ['Harju_AAS_v1']),
      to: withEvening({ afterSeed: { layers: ['Narva_RAAS_v1'] } }),
      says: 'the list of Admin, no change. Then: evening, step 1/2 – no change.',
      list: ['Harju_AAS_v1'],
      then: async (env) => {
        await afterVote(env, 'Harju_AAS_v1');
        assert.equal(env.file(), listFile('Kokan_AAS_v1', 'Mestia_AAS_v1'));
      }
    }
  ];
  for (const c of cases) {
    const env = await rotEnv(EVE, { rotation: c.from ?? rotationFile(), ...c.env });
    t.after(() => env.plugin.unmount());
    await c.before?.(env);
    const ed = await edit(env);
    const to = structuredClone(c.to);
    c.change?.(to);
    redraft(env, to);
    await ed.command('edit'); // shows the changed draft
    const state = JSON.stringify(env.plugin.state);
    await ed.press('save');
    assert.equal(nextLine(ed), c.says, c.name);
    assert.equal(JSON.stringify(env.plugin.state), state, `${c.name}: the trial run leaves no trace`);
    await ed.press('savenow');
    assert.match(ed.text, /^Saved\./, c.name);
    assert.equal(env.file(), c.file ?? listFile(...c.list), c.name);
    await c.then?.(env);
  }
});

test('save: exclusions change right away, also for the list of an admin', async (t) => {
  clock(t, EVE);
  const env = await exclEnv();
  t.after(() => env.plugin.unmount());
  await setVia(env, ['Harju_AAS_v1']);
  const ed = await edit(env);
  redraft(env, withExclude(['RGF']));
  await ed.command('edit');
  await ed.press('save');
  assert.match(ed.text, /^Exclusions change right away, also for an admin's list\.$/m);
  assert.match(ed.text, /- evening, exclusions: CAF\n\+ evening, exclusions: RGF/);
  await ed.press('savenow');
  assert.equal(fs.readFileSync(exclPath(env), 'utf8'), exclLive('RGF'));
  await env.plugin.onRoundEnded();
  await ed.command('edit');
  redraft(env, withExclude(['CAF']));
  await ed.command('edit');
  await ed.press('save');
  assert.doesNotMatch(ed.text, /right away/); // not during a vote
  assert.match(ed.text, /exclusions change/i);
});

test('save now: writes, tells the channel, is in force at once', async (t) => {
  const { env, ed } = await editorOn(t);
  const previous = fs.readFileSync(env.rotationPath);
  await ed.press('rotations');
  await ed.choose('rotation', 'evening');
  await ed.press('step', '0');
  await ed.press('stepedit');
  await ed.press('pick:rm');
  await ed.press('pick:rmpick', '1');
  await ed.press('pick:rmyes');
  await ed.press('pick:set');
  await ed.press('back');
  await ed.press('back');
  await ed.press('save');
  assert.match(ed.text, /```diff\n- evening, step 1: Kokan_AAS_v1, Mestia_AAS_v1\n\+ evening, step 1: Kokan_AAS_v1\n```/);
  assert.deepEqual(fs.readFileSync(env.rotationPath), previous); // Save alone writes nothing
  await ed.press('back');
  await ed.press('save');
  const n = env.channel.raw.length;
  await ed.press('savenow');
  assert.deepEqual([ed.text, ed.screen.components, env.plugin.editors.size], ['Saved.', [], 0]);
  const wanted = withEvening({ steps: [{ layers: ['Kokan_AAS_v1'] }, STEPS[1]] });
  assert.equal(fs.readFileSync(env.rotationPath, 'utf8'), renderRotation(parse(wanted).config));
  const [post, loaded, next] = env.channel.raw.slice(n);
  assert.match(post.content, /^📝 Admin changed the rotation:\n```diff\n- evening, step 1: Kokan_AAS_v1, Mestia_AAS_v1\n\+ /);
  assert.deepEqual(post.files, [{ attachment: previous, name: 'rotation-before.json' }]);
  assert.match(loaded.content, /Rotation file loaded: evening, step 1\/2/);
  assert.match(next.content, /Next vote \(evening, step 1\/2\):\n1\. `Kokan_AAS_v1`$/);
  assert.equal(env.channel.raw.length, n + 3);
  assert.equal(env.file(), listFile('Kokan_AAS_v1'));
  await tick(env);
  assert.equal(env.channel.raw.length, n + 3); // nothing left to say
});

test('save now: a double click saves once', async (t) => {
  const { env, ed } = await editorOn(t);
  redraft(env, rotationFile({ timezone: 'Europe/Berlin' }));
  await ed.command('edit');
  await ed.press('save');
  const button = ed.part('savenow').custom_id;
  const [a, b] = [click(button), click(button)];
  await Promise.all([env.plugin.onInteraction(a), env.plugin.onInteraction(b)]);
  assert.match(text(a), /Saved/);
  assert.match(text(b), /Still working/);
  assert.equal(env.channel.sent.filter((m) => m.startsWith('📝')).length, 1);
});

test('save now: a file changed meanwhile is not overwritten unasked', async (t) => {
  const { env, ed } = await editorOn(t);
  const berlin = rotationFile({ timezone: 'Europe/Berlin' });
  const mine = renderRotation(parse(berlin).config);
  const disk = () => fs.readFileSync(env.rotationPath, 'utf8');
  redraft(env, berlin);
  await ed.command('edit');
  const other = editorOf(env, 'u2');
  await other.command('edit');
  await other.press('zone');
  await other.type({ zone: 'Europe/Paris' });
  await other.press('save');
  await other.press('savenow');
  const paris = disk();
  assert.match(paris, /Paris/);

  await ed.press('save');
  await ed.press('savenow');
  assert.match(ed.text, /^The file was changed since you opened it\./);
  assert.match(ed.text, /- time zone: Europe\/Paris\n\+ time zone: Europe\/Berlin/);
  assert.equal(disk(), paris);
  await ed.press('back');
  await ed.press('savenow');
  assert.match(ed.text, /was changed/); // asked again, Back was no yes
  setRotation(env, rotationFile({ timezone: 'Europe/Rome' }));
  await ed.press('anyway'); // yes to Paris is no yes to Rome
  assert.match(ed.text, /- time zone: Europe\/Rome/);
  assert.match(disk(), /Rome/);
  setRotation(env, berlin); // another formatting, the same content
  await ed.press('anyway');
  assert.match(ed.text, /formatting/);
  assert.doesNotMatch(ed.text, /```/);
  setRotation(env, '{ broken');
  await ed.press('anyway');
  assert.match(ed.text, /errors now/);
  assert.match(ed.text, /not valid JSON/);
  fs.rmSync(env.rotationPath);
  await ed.press('anyway');
  assert.match(ed.text, /deleted/);
  await ed.press('mydraft');
  assert.deepEqual([ed.files[0].name, ed.files[0].attachment.toString()], ['rotation.json', mine]);
  assert.equal(fs.existsSync(env.rotationPath), false);
  await ed.press('anyway');
  assert.equal(ed.text, 'Saved.');
  assert.equal(disk(), mine);
});

test('save: the changes are those to the file, also while it is not in force yet', async (t) => {
  const { env, ed } = await editorOn(t);
  const save = async (editor, user, file) => {
    env.plugin.editors.get(user).config = parse(file).config;
    await editor.command('edit');
    await editor.press('save');
    const shown = editor.text;
    await editor.press('savenow');
    return [shown, env.channel.sent.at(-1)];
  };
  const other = editorOf(env, 'u2');
  await env.plugin.onRoundEnded(); // from now on nothing comes into force
  const mine = withEvening({ steps: [{ layers: ['Skorpo_RAAS_v1'] }] });
  await save(ed, 'u1', mine);
  await other.command('edit');
  for (const text of await save(other, 'u2', { ...mine, timezone: 'Europe/Berlin' })) {
    assert.match(text, /\+ time zone: Europe\/Berlin/);
    assert.doesNotMatch(text, /Skorpo/); // not theirs
  }
  await other.command('edit');
  for (const text of await save(other, 'u2', rotationFile({ timezone: 'Europe/Berlin' }))) assert.match(text, /- evening, step 1: Skorpo_RAAS_v1/);

  await newGame(env, 'Kokan_AAS_v1');
  await ed.command('edit');
  const weekend = { ...rotationFile().rotations, weekend: { steps: [{ layers: ['Skorpo_RAAS_v1'] }] } };
  setRotation(env, rotationFile({ timezone: 'Europe/Berlin', rotations: weekend })); // by hand
  await save(ed, 'u1', rotationFile());
  await ed.press('anyway');
  assert.match(env.channel.sent.find((m) => m.startsWith('📝') && m.includes('weekend')) ?? '', /- weekend/);
});

test('save: a rotation called "pause" is no pause', async (t) => {
  const { env, ed } = await editorOn(t, rotationFile({ schedule: [{ from: '10:00', rotation: 'pause' }], rotations: { pause: { steps: [STEPS[0]] } } }));
  env.plugin.editors.get('u1').config.schedule[0].rotation = null;
  await ed.command('edit');
  await ed.press('save');
  assert.match(ed.text, /- schedule: daily 10:00 → "pause"\n\+ schedule: daily 10:00 → pause\n/);
});

test('save now: says so if the file is damaged afterwards, and leaves one alone that it cannot read', async (t) => {
  const { env, ed } = await editorOn(t);
  const previous = fs.readFileSync(env.rotationPath, 'utf8');
  redraft(env, rotationFile({ timezone: 'Europe/Berlin' }));
  await ed.command('edit');
  await ed.press('save');
  const { writeFile, readFile } = fs.promises;
  t.after(() => Object.assign(fs.promises, { writeFile, readFile }));
  fs.promises.writeFile = async (file, data, ...rest) => {
    if (file !== env.rotationPath) return writeFile(file, data, ...rest);
    await writeFile(file, data.subarray(0, 20));
    throw new Error('ENOSPC: no space left');
  };
  await ed.press('savenow');
  assert.match(ed.text, /^❌ Not saved: ENOSPC: no space left\. .*damaged/);
  fs.promises.writeFile = writeFile;
  fs.writeFileSync(env.rotationPath, previous);

  fs.promises.readFile = async (file, ...rest) => {
    if (file === env.rotationPath) throw new Error('EACCES: permission denied');
    return readFile(file, ...rest);
  };
  await ed.press('savenow');
  await ed.press('anyway'); // it cannot be read any more: a change
  assert.match(ed.text, /^❌ Not saved: EACCES: permission denied$/m);
  assert.equal(fs.readFileSync(env.rotationPath, 'utf8'), previous);
});

test('save now: if writing fails, file and draft stay', async (t) => {
  const { env, ed } = await editorOn(t);
  const previous = fs.readFileSync(env.rotationPath, 'utf8');
  redraft(env, rotationFile({ timezone: 'Europe/Berlin' }));
  await ed.command('edit');
  await ed.press('save');
  const real = fs.promises.writeFile;
  t.after(() => (fs.promises.writeFile = real));
  const faults = ['ENOSPC: no space left', 'none', 'silent', 'none']; // each second write puts the old file back
  fs.promises.writeFile = async (file, data) => {
    const fault = file === env.rotationPath ? faults.shift() ?? 'none' : 'none';
    await real(file, fault === 'none' ? data : data.subarray(0, 20));
    if (fault.startsWith('ENOSPC')) throw new Error(fault);
  };
  const n = env.channel.sent.length;
  for (const reason of [/^❌ Not saved: ENOSPC/, /^❌ Not saved: .*not fully written/]) {
    await ed.press('savenow');
    assert.match(ed.text, reason);
    assert.equal(fs.readFileSync(env.rotationPath, 'utf8'), previous);
  }
  await ed.press('mydraft');
  assert.match(ed.files[0].attachment.toString(), /Berlin/);
  assert.equal(env.channel.sent.length, n);
  await ed.press('savenow');
  assert.equal(ed.text, 'Saved.');
  assert.match(fs.readFileSync(env.rotationPath, 'utf8'), /Berlin/);
});

test('save now: a new file that could not be written is not left behind', async (t) => {
  clock(t, EVE);
  const env = await rotEnv(EVE, { rotation: undefined, extra: { rotationPath: path.join(path.dirname(noFile()), 'no-folder', 'rotation.json') } });
  t.after(() => env.plugin.unmount());
  const ed = await edit(env);
  await ed.press('save');
  assert.equal(nextLine(ed), 'the default list, no change.');
  await ed.press('savenow');
  assert.match(ed.text, /^❌ Not saved: ENOENT/);
  assert.ok(ed.part('savenow'));
});

test('save now: replaces a broken file, the channel gets both versions', async (t) => {
  const { env } = await editorOn(t);
  const inForce = fs.readFileSync(env.rotationPath, 'utf8');
  for (const [broken, names] of [['{ broken', ['rotation-before.json', 'rotation-last-valid.json']], ['', ['rotation-last-valid.json']]]) { // Discord refuses empty files
    setRotation(env, broken);
    const ed = await edit(env);
    await ed.press('save');
    assert.match(ed.text, /No differences to the last valid version/);
    await ed.press('savenow');
    assert.equal(ed.text, 'Saved.');
    const post = env.channel.raw.findLast((m) => m.content.startsWith('📝'));
    assert.deepEqual(post.files.map((f) => f.name), names);
    assert.ok(post.files.every((f) => f.attachment.length));
    assert.deepEqual(parse(post.files.at(-1).attachment.toString()).config, parse(inForce).config);
    assert.equal(env.plugin.rotationError, null);
  }
});

test('save: a long difference is cut in the message and attached in full', async (t) => {
  const long = (map) => withEvening({ steps: Array.from({ length: 30 }, () => ({ layers: ['Kokan_AAS_v1', 'Kokan_RAAS_v1', 'Harju_AAS_v1', 'Harju_RAAS_v1', 'Harju_Invasion_v1', `${map}_RAAS_v1`] })) });
  const { env, ed } = await editorOn(t, long('Narva'));
  redraft(env, long('Skorpo'));
  await ed.command('edit');
  await ed.press('save');
  assert.match(ed.text, /… and \d+ more/);
  assert.equal(nextLine(ed), 'evening, step 1/30 – its list changes.'); // never cut off
  assert.equal(ed.files[0].name, 'changes.txt');
  assert.equal(ed.files[0].attachment.toString().split('\n').length, 60);
  await ed.press('back');
  assert.deepEqual([ed.files, ed.screen.attachments], [[], []]); // the file leaves the message
  await ed.press('save');
  await ed.press('savenow');
  const post = env.channel.raw.find((m) => m.content.startsWith('📝'));
  assert.deepEqual(post.files.map((f) => f.name), ['rotation-before.json', 'changes.txt']);
});

test('save now: a bot that may not attach files still tells the channel', async (t) => {
  const { env, ed } = await editorOn(t);
  const { send } = env.channel;
  env.channel.send = async (m) => {
    if (m.files) throw new Error('Missing Permissions');
    return send(m);
  };
  redraft(env, rotationFile({ timezone: 'Europe/Berlin' }));
  await ed.command('edit');
  await ed.press('save');
  await ed.press('savenow');
  const post = env.channel.sent.find((m) => m.startsWith('📝'));
  assert.match(post, /\+ time zone: Europe\/Berlin/);
  assert.match(post, /could not be attached \(Missing Permissions\)/);
});

test('/rotation download: the file as it is, with errors and the last valid version if it is rejected', async (t) => {
  clock(t, EVE);
  const file = Buffer.from('\uFEFF' + JSON.stringify(rotationFile(), null, 2).replaceAll('\n', '\r\n'));
  const env = await rotEnv(EVE, { rotation: file.toString() });
  t.after(() => env.plugin.unmount());
  const ed = editorOf(env);
  const got = () => ed.files.map((f) => [f.name, f.attachment.toString()]);
  await ed.command('download');
  assert.deepEqual(got(), [['rotation.json', file.toString()]]);
  assert.ok(ed.files[0].attachment.equals(file)); // byte for byte
  assert.doesNotMatch(ed.text, /❌/);
  setRotation(env, rotationFile({ timezone: 'Foo/Bar' }));
  await ed.command('download');
  assert.deepEqual(got().map(([name]) => name), ['rotation.json', 'rotation-last-valid.json']);
  assert.equal(got()[1][1], file.toString());
  assert.match(ed.text, /❌ .*not in use/);
  assert.match(ed.text, /timezone: must be/);
  setRotation(env, ''); // an empty file cannot be attached
  await ed.command('download');
  assert.deepEqual(got().map(([name]) => name), ['rotation-last-valid.json']);
  fs.rmSync(env.rotationPath);
  await ed.command('download');
  assert.deepEqual(got().map(([name]) => name), ['rotation-last-valid.json']);
  assert.match(ed.text, /missing/);
  assert.equal(env.plugin.editors.size, 0);

  const none = await rotEnv(EVE, { rotation: undefined, extra: { rotationPath: noFile() } });
  t.after(() => none.plugin.unmount());
  const other = await editorOf(none).command('download');
  assert.match(other.text, /no file yet/i);
  assert.deepEqual(other.files, []);
});

// An environment whose fetch() also serves uploads: ed.upload(content) runs /rotation upload with it.
async function uploadEnv(t, over = {}) {
  clock(t, EVE);
  const served = new Map();
  const layers = over.fetch ?? (async () => new Response(JSON.stringify(ROT)));
  const env = await rotEnv(EVE, { ...over, fetch: async (url, opts) => (served.has(url) ? new Response(served.get(url)) : url.startsWith('https://cdn/') ? new Response('', { status: 404 }) : layers(url, opts)) });
  t.after(() => env.plugin.unmount());
  const ed = editorOf(env);
  ed.upload = (content, size) => {
    const url = `https://cdn/${served.size}`;
    if (content !== null) served.set(url, content);
    return ed.command('upload', { url, name: 'rotation.json', size: size ?? content?.length ?? 1 });
  };
  return { env, ed, disk: () => fs.readFileSync(env.rotationPath, 'utf8') };
}

test('/rotation upload: checked, shown, written exactly as sent', async (t) => {
  const { env, ed, disk } = await uploadEnv(t);
  const previous = disk();
  const mine = JSON.stringify(withEvening({ steps: [{ layers: ['narva_raas_v1'] }] }), null, 7).replaceAll('\n', '\r\n');
  await ed.upload(mine);
  assert.match(ed.text, /Save the uploaded file\?/);
  assert.match(ed.text, /\+ evening, step 1: Narva_RAAS_v1/);
  assert.equal(nextLine(ed), 'evening, step 1/1 – its list changes.');
  assert.deepEqual(['savenow', 'openedit', 'cancel', 'back'].map((a) => ed.part(a)?.label), ['Save now', 'Open in the editor', 'Cancel', undefined]);
  assert.equal(disk(), previous);
  await ed.press('savenow');
  assert.equal(ed.text, 'Saved.');
  assert.equal(disk(), mine);
  assert.equal(env.file(), listFile('Narva_RAAS_v1'));
  assert.equal(env.channel.raw.find((m) => m.content.startsWith('📝')).files[0].attachment.toString(), previous);

  await ed.upload(previous); // and back again with the file from the channel
  await ed.press('cancel');
  assert.equal(ed.text, 'Cancelled.');
  assert.equal(disk(), mine);
  await ed.upload(previous);
  await ed.command('edit'); // Discord restarted: goes on with it
  assert.match(ed.text, /Your draft from[^]*Save the uploaded file\?/);
  await ed.press('savenow');
  assert.equal(disk(), previous);
});

test('/rotation upload: opened in the editor', async (t) => {
  const { env, ed, disk } = await uploadEnv(t);
  const mine = rotationFile({ timezone: 'Europe/Berlin' });
  await ed.upload(JSON.stringify(mine));
  await ed.press('openedit');
  assert.match(ed.text, /unsaved changes[^]*Europe\/Berlin/);
  await ed.press('zone');
  await ed.type({ zone: 'Europe/Paris' });
  await ed.press('save');
  assert.equal(ed.part('back').label, 'Back');
  await ed.press('savenow');
  assert.equal(disk(), renderRotation(parse(rotationFile({ timezone: 'Europe/Paris' })).config));

  await ed.upload(disk().replaceAll(' ', ''));
  assert.match(ed.text, /only the formatting differs/);
  await ed.press('openedit');
  assert.equal(ed.part('save').disabled, true); // the editor would write what is there already
});

test('/rotation upload: refused files leave no draft', async (t) => {
  const { env, ed, disk } = await uploadEnv(t);
  const previous = disk();
  await ed.upload(JSON.stringify(rotationFile({ timezone: 'Foo/Bar', scheduel: [] })));
  assert.match(ed.text, /❌ .*nothing changed/i);
  assert.match(ed.text, /unknown key "scheduel"[^]*timezone: must be/);
  const steps = Array.from({ length: 60 }, (_, i) => ({ layers: [`Unknown_layer_number_${i}_v1`] }));
  await ed.upload(JSON.stringify(withEvening({ steps })));
  assert.equal(ed.files[0].name, 'errors.txt'); // the full list
  assert.equal(ed.files[0].attachment.toString().split('\n').length, 60);
  await ed.upload('x', 32 * 1024 + 1);
  assert.match(ed.text, /33 KB.*32 KB/);
  await ed.upload('x'.repeat(40 * 1024), 10); // the size given was wrong
  assert.match(ed.text, /Could not get the file/);
  await ed.upload(null);
  assert.match(ed.text, /Could not get the file .*404/);
  assert.equal(env.plugin.editors.size, 0);
  assert.equal(disk(), previous);

  await ed.upload(previous);
  assert.match(ed.text, /already in use/);
  assert.equal(ed.part('savenow').disabled, true);

  await ed.command('edit');
  await ed.press('cancel');
  await ed.command('edit');
  await ed.press('zone');
  await ed.type({ zone: 'Europe/Berlin' });
  await ed.upload(JSON.stringify(rotationFile({ timezone: 'Europe/Rome' })));
  assert.match(ed.text, /open draft.*\/rotation edit/);
  assert.equal(draftOf(env).timezone, 'Europe/Berlin');
});

test('/rotation upload: never throws away what is being edited', async (t) => {
  const { env, ed } = await uploadEnv(t);
  const rome = JSON.stringify(rotationFile({ timezone: 'Europe/Rome' }));
  await ed.command('edit');
  await ed.press('schedule');
  await ed.press('entryadd'); // half an entry, the draft itself is unchanged
  const { token } = env.plugin.editors.get('u1');
  await ed.upload(rome);
  assert.match(ed.text, /open draft.*\/rotation edit/);
  assert.equal(env.plugin.editors.get('u1').token, token);
  await ed.command('edit');
  await ed.press('back');
  await ed.press('back');

  const real = globalThis.fetch;
  t.after(() => (globalThis.fetch = real));
  globalThis.fetch = async (...args) => {
    globalThis.fetch = real;
    redraft(env, rotationFile({ timezone: 'Europe/Berlin' })); // changed while the file is on its way
    return real(...args);
  };
  await ed.upload(rome);
  assert.match(ed.text, /open draft.*\/rotation edit/);
  assert.equal(draftOf(env).timezone, 'Europe/Berlin');
});

test('/rotation upload: a file that needs a missing layer source is not called broken', async (t) => {
  const { env, ed } = await uploadEnv(t, {
    extra: { layerSources: ['http://a', 'http://mod'] },
    fetch: async (url) => {
      if (url === 'http://mod') throw new Error('offline');
      return new Response(JSON.stringify(ROT));
    }
  });
  await ed.upload(JSON.stringify(withEvening({ steps: [{ layers: ['Mod_AAS_v1'] }] })));
  assert.equal(ed.text, 'A layer source is unreachable, the file cannot be checked. Try again in a few minutes.');
  assert.equal(env.plugin.editors.size, 0);
});

test('editor: a draft too large for the database cannot be saved', async (t) => {
  const { env, ed } = await editorOn(t);
  redraft(env, withEvening({ steps: Array.from({ length: 700 }, () => ({ maps: ['Kokan', 'Mestia'], modes: ['AAS'] })) }));
  await ed.command('edit');
  assert.match(ed.text, /❌ Cannot be saved yet:\n• the file has \d+ KB, at most 32 KB are possible/);
  assert.equal(ed.part('save').disabled, true);
});

test('editor: a random walk never breaks a screen', async (t) => {
  let seed = Number(process.env.WALK_SEED ?? 1);
  const random = () => { // mulberry32: the same walk every time
    seed = (seed + 0x6d2b79f5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
  const any = (list) => list[Math.floor(random() * list.length)];
  const { env, ed } = await editorOn(t, withSeed({ maps: ['Kokan', 'Mestia'], modes: ['AAS'] }));
  const screens = new Set();
  for (let i = 0; i < Number(process.env.WALK ?? 600); i++) {
    if (!env.plugin.editors.has('u1')) await ed.command('edit');
    if (ed.modal) {
      const fields = Object.fromEntries(ed.modal.components.map((r) => [r.components[0].custom_id, any(['', '3', '51', 'UTC', 'Europe/Berlin', '`x`', 'a'.repeat(40), `r${i}`])]));
      await ed.type(fields);
      ed.modal = null;
    } else {
      const parts = ed.screen.components.flatMap((r) => r.components).filter((c) => !c.disabled);
      const save = random() < 0.5 && parts.find((c) => c.custom_id.endsWith(':save')); // rarely possible in such a mess
      const c = save || any(parts);
      const values = c.type === 3 ? c.options.map((o) => o.value).filter(() => random() < 0.4).slice(0, c.max_values ?? 1) : [];
      if (c.type === 3 && values.length < (c.min_values ?? 1)) values.push(any(c.options).value);
      await ed.send(click(c.custom_id, values));
    }
    const draft = env.plugin.editors.get('u1');
    if (!draft) continue;
    screens.add(draft.screen);
    const written = editorText(draft);
    const { config } = parse(written);
    if (!config) JSON.parse(written);
    else {
      assert.deepEqual(diffRotation(draft.config, config), []); // the file says what the draft says
      assert.deepEqual(parse(renderRotation(config)).config, config); // not compared as text: a rotation named "51" moves to the front
    }
  }
  assert.ok(screens.size >= 11, [...screens].join()); // all but the conflict
  assert.notEqual(parse(fs.readFileSync(env.rotationPath, 'utf8')).config, null); // whatever was saved is valid
});

// ---- rotation: small things left over ----

const statusText = async (env) => {
  const i = interaction('status');
  await env.plugin.onInteraction(i);
  return last(i);
};

test('rotation: steps changed during the vote: it goes on behind the step that was voted on', async (t) => {
  const [first, second] = STEPS; // Kokan or Mestia, Harju
  const added = { layers: ['Skorpo_RAAS_v1'] };
  const twice = [first, second, first, { layers: ['Narva_RAAS_v1'] }]; // the vote is on the third
  const cases = [
    ['same step twice, added at the front', 3, [added, ...twice], twice[3], twice],
    ['same step twice, the first one is gone', 3, twice.slice(1), twice[3], twice],
    ['same step twice, one more in between', 3, [first, second, added, first, twice[3]], twice[3], twice],
    ['same step twice, nothing changed', 3, twice, twice[3], twice],
    ['added at the end', 2, [first, second, added], added],
    ['added at the front', 2, [added, first, second], added],
    ['added at the front, vote on the first', 1, [added, first, second], second],
    ['added in between', 1, [first, added, second], added],
    ['the one voted on is gone', 1, [second], second],
    ['the one voted on was changed', 1, [added, second], second],
    ['the last one is gone', 2, [first], first],
    ['nothing changed', 2, [first, second], first]
  ];
  for (const missed of [false, true]) {
    for (const [name, voted, steps, next, before = STEPS] of cases) {
      const go = clock(t, EVE);
      const env = await rotEnv(EVE, { rotation: withEvening({ steps: before }) });
      t.after(() => env.plugin.unmount());
      for (const step of before.slice(0, voted - 1)) await afterVote(env, step.layers[0]);
      await env.plugin.onRoundEnded();
      setRotation(env, withEvening({ steps }));
      const layer = before[voted - 1].layers[0];
      if (missed) { // NEW_GAME never arrives, the minute check finds the new round
        go('2026-12-22T17:12:00Z');
        env.server.matchStartTime = new Date('2026-12-22T17:02:00Z');
        env.rcon.currentMap = `Current level is X, layer is ${layer}`;
        await tick(env);
      } else await newGame(env, layer);
      assert.equal(env.file(), listFile(...next.layers), `${name}${missed ? ', NEW_GAME missed' : ''}`);
    }
  }
});

test('rotation: a drawn layer that an update removed is not offered', async (t) => {
  clock(t, EVE);
  const rotation = withEvening({ steps: [{ maps: ['Mestia', 'Kokan', 'Harju'], modes: ['AAS', 'RAAS'] }] });
  const first = await rotEnv(EVE, { rotation });
  const state = first.row();
  const gone = state.rotation.draw[0];
  await first.plugin.unmount();
  const without = { Maps: ROT.Maps.filter((l) => l.rawName !== gone) };
  const again = { rotation, filePath: first.filePath, file: first.file(), state };

  const down = await rotEnv(EVE, {
    ...again,
    extra: { layerSources: ['https://x/main.json', 'https://x/mod.json'] },
    fetch: async (url) => {
      if (url.includes('mod')) throw new Error('offline'); // the layer may be in there
      return json(without);
    }
  });
  t.after(() => down.plugin.unmount());
  assert.equal(down.file(), first.file());

  const updated = await rotEnv(EVE, { ...again, layersJson: without });
  t.after(() => updated.plugin.unmount());
  assert.ok(!updated.file().includes(gone));
  assert.equal(updated.row().rotation.draw.length, 3);
  assert.equal(updated.row().rotation.step, 0);
  assert.match(updated.channel.sent.at(-1), /Next vote \(evening, step 1\/1\)/);
});

test('rotation: noRepeat also knows the rounds played while the layer source was down', async (t) => {
  clock(t, EVE);
  const layersJson = { Maps: [...ROT.Maps, { ...ROT.Maps[0], rawName: 'AlBasrah_AAS_v1', mapName: 'Al Basrah' }] };
  const rotation = withEvening({ noRepeat: { map: 2 }, steps: [{ maps: ['Al Basrah', 'Kokan', 'Mestia', 'Harju'], modes: ['AAS'] }] });
  const first = await rotEnv(EVE, { rotation, layersJson });
  const state = first.row();
  assert.match(first.file(), /AlBasrah/);
  await first.plugin.unmount();
  let down = true;
  const env = await rotEnv(EVE, {
    rotation, filePath: first.filePath, file: first.file(), state,
    fetch: async () => {
      if (down) throw new Error('offline');
      return json(layersJson);
    }
  });
  t.after(() => env.plugin.unmount());
  await newGame(env, 'AlBasrah_AAS_v1'); // set by an admin, nobody voted
  await newGame(env, 'Mestia_AAS_v1');
  down = false;
  await env.plugin.loadLayers();
  await tick(env);
  assert.equal(env.file(), listFile('Kokan_AAS_v1', 'Harju_AAS_v1'));
  const n = env.channel.sent.length;
  await tick(env);
  await tick(env);
  assert.equal(env.channel.sent.length, n); // drawn once
  assert.equal(env.row().history[1].map, 'Al Basrah');
});

test('rotation: with too few maps left a blocked one comes back, but the list does not change every minute', async (t) => {
  clock(t, EVE);
  const env = await rotEnv(EVE, { rotation: withEvening({ noRepeat: { map: 5 }, steps: [{ maps: ['Kokan', 'Mestia'], modes: ['AAS', 'RAAS'] }] }) });
  t.after(() => env.plugin.unmount());
  await newGame(env, 'Kokan_AAS_v1');
  const n = env.channel.sent.length;
  const list = env.file();
  for (let i = 0; i < 20; i++) await tick(env);
  assert.equal(env.file(), list);
  assert.equal(env.channel.sent.length, n);
});

test('rotation: a broken file is called broken, also while a layer source is down', async (t) => {
  clock(t, EVE);
  const broken = await rotEnv(EVE, { rotation: '{ "timezone": ', fetchFails: true });
  t.after(() => broken.plugin.unmount());
  const said = broken.channel.sent.filter((m) => m.includes('Rotation file'));
  assert.equal(said.length, 1);
  assert.match(said[0], /Rotation file rejected:\n• not valid JSON[^]*There is no valid version, the default list applies\./);
  assert.match(await statusText(broken), /Rotation file rejected, there is no valid version\./);

  const first = await rotEnv(EVE);
  const state = first.row();
  await first.plugin.unmount();
  const again = { filePath: first.filePath, file: first.file(), state, fetchFails: true };
  const kept = await rotEnv(EVE, { ...again, rotation: '{ "timezone": ' }); // the last valid version cannot be checked
  t.after(() => kept.plugin.unmount());
  assert.ok(kept.channel.sent.some((m) => /rejected:\n• not valid JSON[^]*The list on the server stays for its vote/.test(m)));
  assert.equal(kept.file(), first.file());

  const fine = await rotEnv(EVE, again);
  t.after(() => fine.plugin.unmount());
  assert.ok(fine.channel.sent.some((m) => /cannot be checked/.test(m)));
  assert.match(await statusText(fine), /Rotation file cannot be checked, a layer source is unreachable/);
  assert.doesNotMatch(await statusText(fine), /rejected|no valid version/);
});

test('a database that cannot save is reported once, and when it works again', async (t) => {
  clock(t, EVE);
  const env = await rotEnv(EVE);
  t.after(() => env.plugin.unmount());
  const said = () => env.channel.sent.filter((m) => m.includes('database'));
  Object.assign(env.db, { failNext: Infinity, failMsg: 'disk full' });
  await newGame(env, 'Skorpo_RAAS_v1');
  await tick(env);
  await newGame(env, 'Narva_RAAS_v1');
  assert.equal(said().length, 1);
  assert.match(said()[0], /^⚠️ .*cannot be saved.*disk full.*`\/nextvote set`.*restart/);
  assert.match(last(await setVia(env, ['Harju_AAS_v1'])), /Saving failed \(disk full\), nothing set/);
  assert.equal(said().length, 1);
  env.db.failNext = 0;
  await tick(env);
  await tick(env);
  assert.equal(said().length, 2);
  assert.match(said()[1], /^✅ .*saved.* again/);
});

test('rotation: rotationPath cleared, database late, round ends meanwhile: the files still come back', async (t) => {
  clock(t, EVE);
  const first = await exclEnv();
  const state = first.row();
  await first.plugin.unmount();
  const env = await makeEnv({ filePath: first.filePath, file: first.file(), state, layersJson: ROT, matchStart: Date.parse(EVE) - 20 * 60e3, findFails: 1 });
  t.after(() => env.plugin.unmount());
  await env.plugin.onRoundEnded();
  await env.plugin.enqueue(() => env.plugin.recover());
  assert.equal(env.file(), first.file()); // its vote is running
  await newGame(env, 'Kokan_AAS_v1');
  env.plugin.retryTimer?._onTimeout(); // a minute later
  await env.plugin.enqueue(() => {});
  assert.equal(env.file(), ORIGINAL);
  assert.equal(sibling(env, 'ExcludedFactions.cfg'), EXCLUDED);
  assert.equal(env.row().rotation, null);
});

test('exclude: a file that cannot be read or written does not hold back the lists', async (t) => {
  for (const op of ['readFile', 'writeFile']) {
    clock(t, EVE);
    const original = fs.promises[op];
    t.after(() => (fs.promises[op] = original));
    fs.promises[op] = async (file, ...rest) => {
      if (path.basename(String(file)) === 'ExcludedFactions.cfg') throw new Error('permission denied');
      return original(file, ...rest);
    };
    const env = await exclEnv();
    t.after(() => env.plugin.unmount());
    const told = () => env.channel.sent.filter((m) => m.startsWith('⚠️'));
    assert.equal(env.file(), listFile('Kokan_AAS_v1', 'Mestia_AAS_v1'), op);
    assert.match(env.channel.sent.at(-1), /Next vote \(evening, step 1\/2\)/);
    assert.deepEqual(told(), ['⚠️ The exclusions could not be updated, the list for the vote is not affected: ExcludedFactions.cfg: permission denied. Retrying every 60 s.']);
    assert.match(await statusText(env), /\*\*Excluded:\*\* CAF \(not on the server yet\)/);
    await setVia(env, ['Harju_AAS_v1']);
    assert.equal(env.file(), listFile('Harju_AAS_v1'));
    assert.match(env.channel.sent.at(-1), /✅ Active on the server\./);
    await afterVote(env, 'Harju_AAS_v1');
    assert.equal(env.file(), listFile('Kokan_AAS_v1', 'Mestia_AAS_v1'));
    assert.match(env.channel.sent.join('\n'), /Vote done\. The rotation goes on \(evening, step 1\/2\)\. The next list can be set\./);
    assert.equal(told().length, 1); // not every round
    fs.promises[op] = original;
    await retrySync(env);
    assert.equal(sibling(env, 'ExcludedFactions.cfg'), exclLive('CAF'));
    assert.match(env.channel.sent.at(-1), /^✅ .*works again\.$/);
  }
});

test('exclude: lists are not loaded together with an exclusions file that was cut off', async (t) => {
  clock(t, EVE);
  const { writeFile } = fs.promises;
  t.after(() => (fs.promises.writeFile = writeFile));
  let full = true;
  fs.promises.writeFile = async (file, buf, ...rest) => {
    if (!full || path.basename(String(file)) !== 'ExcludedFactions.cfg') return writeFile(file, buf, ...rest);
    await writeFile(file, buf.subarray(0, 5));
    throw new Error('disk full');
  };
  const env = await exclEnv();
  t.after(() => env.plugin.unmount());
  assert.equal(env.file(), ORIGINAL);
  assert.equal(env.rcon.calls.length, 0);
  assert.match(env.channel.sent.at(-1), /Sync with the game server failed: ExcludedFactions\.cfg: disk full/);
  full = false;
  await retrySync(env);
  assert.equal(env.file(), listFile('Kokan_AAS_v1', 'Mestia_AAS_v1'));
  assert.equal(sibling(env, 'ExcludedFactions.cfg'), exclLive('CAF'));
});

test('exclude: rotationPath cleared while the exclusions file is locked: tried again until it is back', async (t) => {
  clock(t, EVE);
  const first = await exclEnv();
  const state = first.row();
  await first.plugin.unmount();
  const { writeFile } = fs.promises;
  t.after(() => (fs.promises.writeFile = writeFile));
  fs.promises.writeFile = async (file, ...rest) => {
    if (path.basename(String(file)) === 'ExcludedFactions.cfg') throw new Error('permission denied');
    return writeFile(file, ...rest);
  };
  const env = await makeEnv({ filePath: first.filePath, file: first.file(), state, layersJson: ROT });
  t.after(() => env.plugin.unmount());
  assert.equal(env.file(), ORIGINAL);
  assert.notEqual(env.row().rotation, null); // the next start tries it too
  fs.promises.writeFile = writeFile;
  await retrySync(env);
  assert.equal(sibling(env, 'ExcludedFactions.cfg'), EXCLUDED);
});

test('sync messages and status name the file that is the problem', async (t) => {
  clock(t, EVE);
  const env = await exclEnv();
  t.after(() => env.plugin.unmount());
  const { writeFile } = fs.promises;
  t.after(() => (fs.promises.writeFile = writeFile));
  let locked = exclPath(env);
  fs.promises.writeFile = async (file, ...rest) => {
    if (file === locked) throw new Error('permission denied');
    return writeFile(file, ...rest);
  };
  setRotation(env, PAUSE());
  await tick(env);
  assert.match(env.channel.sent.at(-1), /^⚠️ .*: ExcludedFactions\.cfg: permission denied\. Retrying every 60 s\.$/);
  assert.doesNotMatch(env.channel.sent.at(-1), /LayerVoting/);
  assert.equal(env.file(), ORIGINAL);
  assert.match(await statusText(env), /⚠️ The rotation's exclusions are still in ExcludedFactions\.cfg/);
  assert.match(await statusText(env), /Last sync:\*\* failed \(ExcludedFactions\.cfg: permission denied\)/);

  locked = null;
  await retrySync(env);
  setRotation(env, withExclude(['CAF']));
  await tick(env);
  locked = env.filePath;
  setRotation(env, PAUSE());
  await tick(env);
  assert.match(env.channel.sent.at(-1), /^⚠️ Sync with the game server failed: LayerVoting\.cfg: permission denied\. Retrying every 60 s\.$/);
  assert.match(await statusText(env), /Rotation:\*\* none right now, the default list applies \(not on the server yet\)/);
  assert.match(await statusText(env), /failed \(LayerVoting\.cfg: permission denied\)/);

  locked = null;
  env.rcon.failNext = 1;
  await retrySync(env);
  assert.match(await statusText(env), /failed \(rcon down\)/);
  await retrySync(env);
  assert.match(env.channel.sent.at(-1), /^✅ .*works again\.$/);
  assert.doesNotMatch(env.channel.sent.at(-1), /LayerVoting/);
  assert.doesNotMatch(await statusText(env), /still in ExcludedFactions|not on the server yet/);
});

test('rotation: the list of an admin is taken off after an outage, also if a pause begins', async (t) => {
  clock(t, EVE);
  const env = await rotEnv(EVE);
  t.after(() => env.plugin.unmount());
  await setVia(env, ['Harju_AAS_v1']);
  await env.plugin.onRoundEnded();
  const heal = outage(env);
  await newGame(env, 'Harju_AAS_v1'); // its vote is over, but the file cannot be written
  await env.plugin.onRoundEnded();
  heal();
  assert.equal(env.file(), listFile('Harju_AAS_v1'));
  setRotation(env, PAUSE());
  await newGame(env, 'Narva_RAAS_v1');
  assert.equal(env.file(), ORIGINAL);
  assert.equal(env.row().list, null);
});

test('rotation: a step counts if the list of an admin never replaced it', async (t) => {
  clock(t, EVE);
  const env = await rotEnv(EVE);
  t.after(() => env.plugin.unmount());
  const heal = outage(env, () => env.plugin.adminListActive()); // lost right after /nextvote set was accepted
  await setVia(env, ['Harju_AAS_v1']);
  await env.plugin.onRoundEnded();
  heal();
  await newGame(env, 'Kokan_AAS_v1');
  assert.match(env.channel.sent.join('\n'), /did not reach the server, the vote ran with the rotation's list/);
  assert.equal(stepOf(env), 1);
  assert.equal(env.file(), listFile('Harju_RAAS_v1'));
});

test('rotation: a file too large for the database is rejected, also if it was edited by hand', async (t) => {
  clock(t, EVE);
  const env = await rotEnv(EVE);
  t.after(() => env.plugin.unmount());
  const big = withEvening({ steps: [{ layers: ['Narva_RAAS_v1'] }] });
  setRotation(env, JSON.stringify(big) + ' '.repeat(32 * 1024));
  await tick(env);
  assert.match(env.channel.sent.at(-1), /^⚠️ Rotation file rejected:\n• the file has 33 KB, at most 32 KB are possible\nThe last valid version stays in force\.$/);
  assert.equal(env.file(), listFile('Kokan_AAS_v1', 'Mestia_AAS_v1'));
  assert.equal(env.row().rotation.raw, JSON.stringify(rotationFile()));
});

test('rotation: a drawn layer that may no longer be drawn is drawn anew', async (t) => {
  clock(t, EVE);
  const oskil = (n) => ({ rawName: `OskilRiver_${n}`, mapName: 'Oskil River', gamemode: 'AAS', layerVersion: 'v1', factions: FACTIONS });
  const layersJson = { Maps: [...ROT.Maps, oskil('Automation'), oskil('AAS_v1')] };
  const rotation = withEvening({ steps: [{ maps: ['Oskil River', 'Kokan'], modes: ['AAS'] }] });
  const first = await rotEnv(EVE, { rotation, layersJson });
  await first.plugin.unmount();
  const state = first.row();
  state.rotation.draw = ['OskilRiver_Automation', 'Kokan_AAS_v1']; // drawn before the update of the plugin
  const env = await rotEnv(EVE, { rotation, layersJson, state });
  t.after(() => env.plugin.unmount());
  assert.equal(env.file(), listFile('OskilRiver_AAS_v1', 'Kokan_AAS_v1'));
});

test('rotation: the plugin is updated during a vote, the state has none of the newer fields', async (t) => {
  const go = clock(t, EVE);
  const first = await rotEnv(EVE);
  await first.plugin.onRoundEnded();
  await first.plugin.unmount();
  const state = first.row();
  delete state.rotation.stepNth;
  delete state.rotation.noRepeat;
  delete state.rotation.ended.fixed;
  go('2026-12-22T17:12:00Z');
  const env = await rotEnv(EVE, { filePath: first.filePath, file: first.file(), state, matchStart: Date.parse('2026-12-22T17:03:00Z'), currentMap: 'Current level is Kokan, layer is Kokan_AAS_v1' });
  t.after(() => env.plugin.unmount());
  await tick(env);
  assert.equal(stepOf(env), 1);
  assert.equal(env.file(), listFile('Harju_RAAS_v1'));
});
