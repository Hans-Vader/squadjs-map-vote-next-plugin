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
fs.copyFileSync(path.join(ROOT, 'map-vote-next.js'), path.join(TMP, 'plugins/map-vote-next.js'));
const mod = await import(pathToFileURL(path.join(TMP, 'plugins/map-vote-next.js')));
const sftpStub = await import(pathToFileURL(path.join(TMP, 'node_modules/ssh2-sftp-client/index.js')));
const ftpStub = await import(pathToFileURL(path.join(TMP, 'node_modules/basic-ftp/index.js')));
const { default: MapVoteNext, MARKER, buildLayerIndex, validateEntries, renderList, isMarked, sameRound, suggestLayers, suggestSide, collectEntries, noBackupReason, parseSizeKm, sizeBucket, mapsBySize, layersOfMap, newDraft, draftEntry, listView, layerView, excludeView } = mod;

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

test('suggest layers, and per team factions and +Unit', () => {
  assert.deepEqual(suggestLayers('goro', IDX), [{ name: 'Gorodok_RAAS_v1', value: 'Gorodok_RAAS_v1' }]);
  const values = (list) => list.map((s) => s.value);
  assert.deepEqual(values(suggestSide('gorodok_raas_v1', 1, '', IDX)), ['CAF', '+CombinedArms', '+Armored', '+Motorized']);
  assert.deepEqual(values(suggestSide('Gorodok_RAAS_v1', 2, 'rg', IDX)), ['RGF']);
  assert.deepEqual(suggestSide('Nope_v1', 1, '', IDX), []);
  assert.deepEqual(suggestSide(null, 1, '', IDX), []);
});

test('collectEntries builds one entry per row', () => {
  const get = (values) => (name) => values[name] ?? null;
  assert.deepEqual(
    collectEntries(get({ layer1: 'A_v1', layer2: ' B_v1 ', layer2_exclude_team1: 'CAF+Armored', layer2_exclude_team2: '+Mechanized' })),
    { raw: ['A_v1', 'B_v1|CAF+Armored|+Mechanized'], errors: [] }
  );
  const { raw, errors } = collectEntries(
    get({ layer1: 'A_v1|CAF|RGF', layer2: 'B_v1', layer2_exclude_team1: 'CAF', layer3_exclude_team2: 'RGF' })
  );
  assert.deepEqual(raw, []);
  assert.match(errors[0], /only the layer ID here/);
  assert.match(errors[1], /team 1 and team 2 together/);
  assert.match(errors[2], /layer3: exclusion without a layer/);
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

test('suggest units after +', () => {
  const values = (list) => list.map((s) => s.value);
  assert.deepEqual(values(suggestSide('Gorodok_RAAS_v1', 1, 'caf+', IDX)), ['CAF+CombinedArms', 'CAF+Armored', 'CAF+Motorized']);
  assert.deepEqual(values(suggestSide('Gorodok_RAAS_v1', 2, '+air', IDX)), ['+AirAssault']);
  assert.deepEqual(suggestSide('Gorodok_RAAS_v1', 1, 'RGF+', IDX), []); // RGF is not on team 1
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
  assert.equal(find(empty, ':pop').disabled, true);
  const full = listView(newDraft(Array.from({ length: 6 }, (_, i) => `L${i}`)), 'Saving failed');
  assert.match(full.content, /^Saving failed\n/);
  assert.match(full.content, /draft \(6\/6\)/);
  assert.equal(find(full, ':add').disabled, true);
  assert.ok(ids(full).every((id) => id.startsWith(`mvn:`)));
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
    'layerVotingPath'
  ]);
});

// ---- fakes for server, RCON, DB, Discord ----

const T0 = Date.now() - 20 * 60e3;
const ORIGINAL = 'Gorodok_RAAS_v1\r\nAlBasrah_AAS_v1\r\n';

async function makeEnv({ file = ORIGINAL, state, ready = true, fetchFails = false, filePath, rconFails = 0, dbFailNext = 0, findFails = 0, layersJson = LAYERS, extra = {}, mode = 'tail', serverId = 1, sftp = {} } = {}) {
  filePath ??= path.join(fs.mkdtempSync(path.join(TMP, 'srv-')), 'LayerVoting.cfg');
  const store = { sftp: sftpStub.files, ftp: ftpStub.files }[mode]; // remote file systems; tail = local disk
  if (file !== null) (store ? store.set(filePath, Buffer.from(file)) : fs.writeFileSync(filePath, file)); // file: null → no file
  globalThis.fetch = async () => {
    if (fetchFails) throw new Error('offline');
    return { ok: true, json: async () => layersJson };
  };
  const rcon = {
    calls: [],
    failNext: rconFails,
    async execute(c) {
      this.calls.push(c);
      if (this.failNext-- > 0) throw new Error('rcon down');
    }
  };
  const server = Object.assign(new EventEmitter(), {
    options: { id: serverId, logReaderMode: mode, sftp: { host: 'h', username: 'u', password: 'p', ...sftp }, ftp: { host: 'h', user: 'u', password: 'p' } },
    matchStartTime: new Date(T0),
    nextLayerToBeVoted: true,
    rcon,
    updateServerInformation: async () => {}
  });
  const rows = new Map(state ? [[1, JSON.stringify(state)]] : []);
  const db = {
    failNext: dbFailNext,
    findFails,
    failMsg: 'SQLITE_BUSY: database is locked',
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
  const channel = { id: 'chan', guildId: 'guild', sent: [], send: async (m) => { channel.sent.push(typeof m === 'string' ? m : m.content); } };
  const client = Object.assign(new EventEmitter(), {
    created: [],
    isReady: () => ready,
    channels: { fetch: async () => channel },
    application: { commands: { create: async (data, guildId) => { client.created.push({ data, guildId }); } } }
  });
  const plugin = new MapVoteNext(
    server,
    { discordClient: 'discord', database: 'sqlite', channelID: 'chan', adminRoleIDs: ['admin'], layerVotingPath: filePath, ...extra },
    { discord: client, sqlite: db }
  );
  await plugin.prepareToMount();
  await plugin.mount();
  const file_ = () => (store ? store.get(filePath).toString() : fs.readFileSync(filePath, 'utf8'));
  return { plugin, server, client, channel, rcon, db, rows, filePath, file: file_, row: () => JSON.parse(rows.get(1)) };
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

function interaction(sub, values = {}, { roles = ['admin'], channelId = 'chan', focused, throws = false } = {}) {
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
    isChatInputCommand: () => focused === undefined,
    isAutocomplete: () => focused !== undefined,
    // focused: typed text of layer1, or { name, value } for another field
    options: {
      getSubcommand: () => sub,
      getString: (n) => values[n] ?? null,
      getFocused: () => (typeof focused === 'string' ? { name: 'layer1', value: focused } : focused)
    },
    reply: rec('reply'),
    deferReply: rec('defer'),
    editReply: rec('edit'),
    respond: rec('respond')
  };
}
const text = (i) => i.log.map((e) => (typeof e.payload === 'string' ? e.payload : e.payload?.content ?? '')).join('\n');

test('registers /nextvote with 6 layers, two exclude fields each, only layer1 required', async (t) => {
  const env = await makeEnv();
  t.after(() => env.plugin.unmount());
  const [{ data, guildId }] = env.client.created;
  assert.equal(guildId, 'guild');
  assert.equal(data.name, 'nextvote');
  const set = data.options.find((o) => o.name === 'set');
  assert.equal(set.options.length, 18);
  assert.deepEqual(set.options.slice(0, 4).map((o) => o.name), ['layer1', 'layer1_exclude_team1', 'layer1_exclude_team2', 'layer2']);
  assert.equal(set.options.at(-1).name, 'layer6_exclude_team2');
  assert.ok(set.options.every((o) => o.autocomplete && o.description.length <= 100 && o.name.length <= 32));
  assert.deepEqual(set.options.map((o) => o.required), [true, ...Array(17).fill(false)]);
});

test('registers after ready', async (t) => {
  const env = await makeEnv({ ready: false });
  t.after(() => env.plugin.unmount());
  assert.equal(env.client.created.length, 0);
  env.client.emit('ready');
  await new Promise((r) => setImmediate(r));
  assert.equal(env.client.created.length, 1);
});

test('set happy path', async (t) => {
  const env = await makeEnv();
  t.after(() => env.plugin.unmount());
  const i = interaction('set', { layer1: 'gorodok_raas_v1', layer2: 'AlBasrah_AAS_v1', layer2_exclude_team1: 'usa', layer2_exclude_team2: 'mea' });
  await env.plugin.onInteraction(i);
  assert.equal(env.file(), `${MARKER}\r\nGorodok_RAAS_v1\r\nAlBasrah_AAS_v1|USA|MEA\r\n`);
  assert.deepEqual(env.rcon.calls, ['AdminReloadServerConfig']);
  assert.equal(env.row().list.setterId, 'u1');
  assert.equal(env.row().list.applied, true);
  assert.equal(env.row().list.matchStart, T0);
  assert.deepEqual(i.log[0], { type: 'defer', payload: { flags: 64 } });
  assert.ok(env.channel.sent.at(-1).includes('AlBasrah_AAS_v1|USA|MEA'));
});

test('set rejections', async (t) => {
  const env = await makeEnv();
  t.after(() => env.plugin.unmount());
  const run = async (values, opts) => {
    const i = interaction('set', values, opts);
    await env.plugin.onInteraction(i);
    return i;
  };
  const ok = { layer1: 'Gorodok_RAAS_v1', layer2: 'AlBasrah_AAS_v1' };
  assert.equal((await run(ok, { channelId: 'other' })).log.length, 0);
  assert.match(text(await run(ok, { roles: [] })), /not allowed/);
  assert.match(text(await run({ layer1: 'Nope_v1', layer2: 'AlBasrah_AAS_v1' })), /Nope_v1/);
  env.db.failNext = 1;
  env.db.failMsg = 'disk full';
  assert.match(text(await run(ok)), /Saving failed/);
  assert.equal(env.file(), ORIGINAL);
  assert.equal(env.plugin.state.list, null);
  await env.plugin.onRoundEnded();
  assert.match(text(await run(ok)), /Vote in progress/);
  assert.equal(env.file(), ORIGINAL);
});

test('set without backup on a marked file is refused', async (t) => {
  const env = await makeEnv({ file: renderList(['Gorodok_RAAS_v1'], null).toString() });
  t.after(() => env.plugin.unmount());
  const i = interaction('set', { layer1: 'Gorodok_RAAS_v1', layer2: 'AlBasrah_AAS_v1' });
  await env.plugin.onInteraction(i);
  assert.match(text(i), /plugin wrote itself/);
  assert.equal(env.rcon.calls.length, 0);
});

test('set warns when the next layer is fixed', async (t) => {
  const env = await makeEnv();
  t.after(() => env.plugin.unmount());
  env.server.nextLayerToBeVoted = false;
  await env.plugin.onInteraction(interaction('set', { layer1: 'Gorodok_RAAS_v1', layer2: 'AlBasrah_AAS_v1' }));
  assert.match(env.channel.sent.at(-1), /fixed the next layer/);
});

test('status and reset during the lock', async (t) => {
  const env = await makeEnv();
  t.after(() => env.plugin.unmount());
  await env.plugin.onInteraction(interaction('set', { layer1: 'Gorodok_RAAS_v1', layer2: 'AlBasrah_AAS_v1' }));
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

test('autocomplete', async (t) => {
  const env = await makeEnv();
  t.after(() => env.plugin.unmount());
  const i = interaction(null, {}, { focused: 'goro' });
  await env.plugin.onInteraction(i);
  assert.deepEqual(i.log, [{ type: 'respond', payload: [{ name: 'Gorodok_RAAS_v1', value: 'Gorodok_RAAS_v1' }] }]);
  const side = interaction(null, { layer3: 'Gorodok_RAAS_v1' }, { focused: { name: 'layer3_exclude_team2', value: 'rgf+armo' } });
  await env.plugin.onInteraction(side);
  assert.deepEqual(side.log[0].payload.map((c) => c.value), ['RGF+Armored']);
  const foreign = interaction(null, {}, { focused: 'goro', channelId: 'other' });
  await env.plugin.onInteraction(foreign);
  assert.equal(foreign.log.length, 0);
});

test('layer source offline', async (t) => {
  const env = await makeEnv({ fetchFails: true });
  t.after(() => env.plugin.unmount());
  const a = interaction(null, {}, { focused: 'goro' });
  await env.plugin.onInteraction(a);
  assert.deepEqual(a.log, [{ type: 'respond', payload: [] }]);
  const i = interaction('set', { layer1: 'Gorodok_RAAS_v1', layer2: 'AlBasrah_AAS_v1' });
  await env.plugin.onInteraction(i);
  assert.match(text(i), /Layer source/);
});

test('handler errors never escape', async (t) => {
  const env = await makeEnv();
  t.after(() => env.plugin.unmount());
  await env.plugin.onInteraction(interaction('set', { layer1: 'Gorodok_RAAS_v1', layer2: 'AlBasrah_AAS_v1' }, { throws: true }));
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
  const env = await makeEnv({ file: 'Gorodok_RAAS_v1\r\n', state: { backup: backupOf(ORIGINAL), list: listOf({ done: true }) } });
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
    const i = interaction(sub, { layer1: 'Gorodok_RAAS_v1', layer2: 'AlBasrah_AAS_v1' });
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
  const long = 'x'.repeat(200);
  const values = Object.fromEntries(
    Array.from({ length: 6 }, (_, i) => [
      [`layer${i + 1}`, `Nope_${i}_${long}`],
      [`layer${i + 1}_exclude_team1`, long],
      [`layer${i + 1}_exclude_team2`, long]
    ]).flat()
  );
  const i = interaction('set', values);
  await env.plugin.onInteraction(i);
  assert.ok(text(i).length <= 2000, `length ${text(i).length}`);
  assert.match(text(i), /more/);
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
    await env.plugin.onInteraction(interaction('set', { layer1: 'Gorodok_RAAS_v1', layer2: 'AlBasrah_AAS_v1' }));
    assert.equal(env.file(), `${MARKER}\r\nGorodok_RAAS_v1\r\nAlBasrah_AAS_v1\r\n`);
    const missing = await makeEnv({ mode, file: null });
    t.after(() => missing.plugin.unmount());
    assert.equal(missing.rows.size, 0);
    assert.ok(missing.channel.sent.some((m) => m.includes(`on the ${mode.toUpperCase()} server`)));
  });
}

test('sftp: a write that silently came out short is undone and not reloaded', async (t) => {
  const env = await makeEnv({ mode: 'sftp' });
  t.after(() => env.plugin.unmount());
  sftpStub.faults.shortPut = 1;
  await env.plugin.onInteraction(interaction('set', { layer1: 'Gorodok_RAAS_v1' }));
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
