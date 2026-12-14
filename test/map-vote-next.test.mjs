// Runs without a SquadJS install: copies the plugin next to stubs in a temp dir.
// Run: node --test test/map-vote-next.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mvn-'));
const put = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(TMP, rel)), { recursive: true });
  fs.writeFileSync(path.join(TMP, rel), text);
};
put('package.json', '{"type":"module"}');
put('node_modules/sequelize/package.json', '{"name":"sequelize","type":"module","main":"index.js"}');
put('node_modules/sequelize/index.js', "export default { DataTypes: { INTEGER: 'INTEGER', TEXT: 'TEXT' } };");
put('node_modules/discord.js/package.json', '{"name":"discord.js","type":"module","main":"index.js"}');
put('node_modules/discord.js/index.js', "export const Events = { ClientReady: 'ready', InteractionCreate: 'interactionCreate' };");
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
const { default: MapVoteNext, MARKER, buildLayerIndex, validateEntries, renderList, isMarked, sameRound, suggest } = mod;

const LAYERS = {
  Maps: [
    { rawName: 'Gorodok_RAAS_v1', factions: [{ factionId: 'CAF', availableOnTeams: [1, 2] }, { factionId: 'RGF', availableOnTeams: [2] }] },
    { rawName: 'AlBasrah_AAS_v1', factions: [{ factionId: 'USA', availableOnTeams: [1] }, { factionId: 'MEA', availableOnTeams: [2] }] }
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
  assert.equal(errors.length, 4); // unbekannt, Format, RGF nicht Team 1, doppelt
  for (const [i, r] of [[0, raw[0]], [1, raw[1]], [2, raw[2]], [3, raw[4]]]) assert.ok(errors[i].startsWith(r), errors[i]);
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

test('suggest layers and factions per team', () => {
  assert.deepEqual(suggest('goro', IDX), [{ name: 'Gorodok_RAAS_v1', value: 'Gorodok_RAAS_v1' }]);
  assert.deepEqual(suggest('gorodok_raas_v1|', IDX).map((s) => s.value), ['Gorodok_RAAS_v1|CAF']);
  assert.deepEqual(suggest('Gorodok_RAAS_v1|CAF|', IDX).map((s) => s.value), ['Gorodok_RAAS_v1|CAF|CAF', 'Gorodok_RAAS_v1|CAF|RGF']);
  assert.deepEqual(suggest('x|y|z|', IDX), []);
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
    'layerCount',
    'layerSources',
    'layerVotingPath'
  ]);
});
