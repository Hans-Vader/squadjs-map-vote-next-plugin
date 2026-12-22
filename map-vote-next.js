import fs from 'node:fs';
import { Readable, Writable } from 'node:stream';

import Sequelize from 'sequelize';
import { Events, MessageFlags } from 'discord.js';

import DiscordBasePlugin from './discord-base-plugin.js';
import { activeEntry, diffRotation, drawStep, entryText, hitsRepeat, HISTORY_MAX, MAYBE_MISSING, parseRotation } from './map-vote-next-rotation.mjs';
import {
  clipLines,
  continueEditor,
  diffBlock,
  editorClick,
  editorFile,
  editorView,
  fitLines,
  isInUse,
  listView,
  MAX_FILE,
  newDraft,
  newEditor,
  oneLine,
  pickerStep,
  pickerView,
  tooLarge,
  unitsFor
} from './map-vote-next-screens.mjs';

const { DataTypes } = Sequelize;

export const MARKER = '// MapVoteNext: written by SquadJS plugin, restored after the next vote';
// around the rotation's rules in ExcludedFactions.cfg; everything outside belongs to the operator
const RULES_BEGIN = '// MapVoteNext: rules of the rotation, removed when it ends';
const RULES_END = '// MapVoteNext: end of the rotation rules';

const ROUND_TOLERANCE = 5 * 60e3; // matchStartTime = now - PLAYTIME jitters per poll
const STALE_AFTER = 2.5 * 3600e3;
const LOCK_FOR = 10 * 60e3; // vote lock falls off by itself if NEW_GAME is missed
const RETRY_EVERY = 60e3;
const LIVE_UNKNOWN = { kind: null, entries: [] }; // file written, but nobody knows whether the server read it
const ROTATION_EVERY = 60e3; // how often the rotation looks at the clock and its file
const RELOAD = 'AdminReloadServerConfig';
const DRAFT_TTL = 10 * 60e3; // a picker draft dies 10 minutes after the last click
const SET_TEXT = 'Set.';
const EXPIRED_TEXT = 'This picker expired, run /nextvote set again.';
const BUSY_TEXT = 'Still working…';
const notAllowed = (command) => `⛔ You are not allowed to use ${command}.`;
const EDITOR_TTL = 60 * 60e3; // a draft of the rotation file dies 60 minutes after the last click
const EDITOR_EXPIRED_TEXT = 'This editor expired, run /rotation edit again.';
const CANNOT_CHECK_TEXT = 'A layer source is unreachable, the file cannot be checked. Try again in a few minutes.';
const MAX_SOURCES = 10;
const MAX_SOURCE_BYTES = 32 * 1024 * 1024; // the default layers.json is ~7 MB
const SOURCE_RETRY = 60e3;
const SOURCE_DOWN_TEXT = '⚠️ Layer source unreachable, nothing set. Please try again in a minute.';
const DB_BUSY = /SQLITE_BUSY|database is locked|lock wait timeout|deadlock/i;
const LOCKED_TEXT =
  '⏳ Vote in progress: `/nextvote set` is locked until the next round starts. `/nextvote reset` still works.';
const NOT_LOADED = '⚠️ Could not load the state from the database.';
const NOT_LOADED_TEXT = `${NOT_LOADED} \`/nextvote set\` and \`reset\` are locked until it works (retrying every 60 s).`;
const FIXED_WARNING =
  '⚠️ An admin has fixed the next layer (AdminSetNextLayer). The vote may not happen.';

// Squad votes from LayerVoting.cfg, or from the low players / night file while few players are on / at night.
// Those sit in the same folder and get the list too, but only if the server has them.
const FILES = [
  { key: 'backup', name: 'LayerVoting.cfg' },
  { key: 'lowBackup', name: 'LayerVotingLowPlayers.cfg', optional: true },
  { key: 'nightBackup', name: 'LayerVotingNight.cfg', optional: true },
  // not a vote list: the operator's exclusions plus those of the rotation, see files()
  { key: 'excludedBackup', name: 'ExcludedFactions.cfg', optional: true, exclusions: true }
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const numbered = (entries) => entries.map((e, i) => `${i + 1}. \`${e}\``);
const sameJson = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const listText = (entries) => entries.map((e) => `\`${e}\``).join(', ');

// Two reads of the rotation file, see readRotationFile(): still the same?
const sameFile = (a, b) => (Buffer.isBuffer(a) && Buffer.isBuffer(b) ? a.equals(b) : a === b || (a instanceof Error && b instanceof Error && a.message === b.message));

// state.rotation before anything ran; raw = text of the last valid file
const newRotationState = () => ({ raw: null, entry: null, name: null, step: 0, steps: 0, stepKey: null, stepNth: 0, noRepeat: null, draw: null, seedKey: null, seedDraw: null, live: null, posted: null, exclude: null, liveExclude: null, ended: null });

// sources: one array of layers.json `Maps` entries per source, in priority order.
export function buildLayerIndex(sources) {
  const index = new Map();
  for (const layers of sources) {
    for (const layer of layers) {
      const rawName = layer?.rawName || layer?.Name;
      if (typeof rawName !== 'string' || index.has(rawName.toLowerCase())) continue;
      const teams = { 1: [], 2: [] };
      const units = {};
      for (const faction of Array.isArray(layer.factions) ? layer.factions : []) {
        if (typeof faction?.factionId !== 'string' || !Array.isArray(faction.availableOnTeams)) continue;
        for (const team of faction.availableOnTeams) {
          if (teams[team] && !teams[team].includes(faction.factionId)) teams[team].push(faction.factionId);
        }
        // `types` lists the alternative unit types; the default unit (mostly CombinedArms) is only in defaultUnit
        const types = (Array.isArray(faction.types) ? faction.types : []).filter((t) => typeof t === 'string');
        types.unshift(...['CombinedArms', 'AmphibiousAssault'].filter((unit) => String(faction.defaultUnit).includes(unit)));
        units[faction.factionId] = [...new Set([...(units[faction.factionId] ?? []), ...types])];
      }
      const mapName = typeof layer.mapName === 'string' && layer.mapName ? layer.mapName : rawName.split('_')[0];
      const gamemode = typeof layer.gamemode === 'string' ? layer.gamemode : '';
      index.set(rawName.toLowerCase(), {
        rawName,
        teams,
        units,
        mapName,
        gamemode,
        label: gamemode ? `${gamemode} ${layer.layerVersion ?? ''}`.trim() : rawName,
        sizeKm: parseSizeKm(layer.mapSize),
        // as squad-layer-voter: no training, Jensen's Range (incl. the JesensRange typo) or tutorial layers; no Fireteam.
        // Automation layers are the developers' tests, OskilRiver_Automation is listed as AAS.
        pickable:
          !/^training$/i.test(gamemode) &&
          !/_automation/i.test(rawName) &&
          !/fire_?team/i.test(`${gamemode} ${rawName}`) &&
          !/^(jensen|tutorial)/i.test(mapName) &&
          !/je?n?sens?range/i.test(`${layer.mapId ?? ''} ${rawName}`)
      });
    }
  }
  return index;
}

// The body of a fetch Response, but gives up once it passes max bytes (also when Content-Length lies).
async function readCapped(res, max) {
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  if (Number(res.headers.get('content-length')) > max) throw new Error(`larger than ${max} bytes`);
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.length;
    if (size > max) throw new Error(`larger than ${max} bytes`); // leaving the loop cancels the stream
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// '4.0x4.0 km' → 4 (larger side); abs() tolerates a sign typo upstream, 0 or unparseable → null.
export function parseSizeKm(raw) {
  const m = /(-?[\d.]+)\s*x\s*(-?[\d.]+)/i.exec(String(raw ?? ''));
  const [w, h] = m ? [Math.abs(Number(m[1])), Math.abs(Number(m[2]))] : [0, 0];
  return w > 0 && h > 0 ? Math.max(w, h) : null;
}

const findFaction = (layer, team, id) => layer.teams[team].find((f) => f.toLowerCase() === id.toLowerCase());
// One team's exclusion: Faction, Faction+Unit, or +Unit (that unit type for every faction of the team).
function resolveSide(layer, team, text) {
  const [f, u, extra] = text.split('+').map((part) => part.trim());
  if (extra !== undefined || (!f && u === undefined)) {
    return { error: `team ${team} must be Faction, Faction+Unit or +Unit` };
  }
  const faction = f ? findFaction(layer, team, f) : '';
  if (faction === undefined) {
    return { error: `${f} is not available on team ${team} (team ${team}: ${layer.teams[team].join(', ')})` };
  }
  if (u === undefined) return { value: faction };
  const units = unitsFor(layer, team, faction);
  const unit = units.find((x) => x.toLowerCase() === u.toLowerCase());
  if (!unit) return { error: `${u} is not a unit of ${faction || `team ${team}`} (${units.join(', ') || 'none known'})` };
  return { value: `${faction}+${unit}` };
}

export function validateEntries(raw, index) {
  const entries = [];
  const errors = [];
  const seen = new Set();
  for (const input of raw) {
    const parts = input.split('|').map((part) => part.trim());
    if (parts.length !== 1 && parts.length !== 3) {
      errors.push(`${input}: format is Layer or Layer|Team1|Team2`);
      continue;
    }
    const layer = index.get(parts[0].toLowerCase());
    if (!layer) {
      errors.push(`${input}: unknown layer`);
      continue;
    }
    let entry = layer.rawName;
    if (parts.length === 3) {
      const sides = [resolveSide(layer, 1, parts[1]), resolveSide(layer, 2, parts[2])];
      const bad = sides.find((side) => side.error);
      if (bad) {
        errors.push(`${input}: ${bad.error}`);
        continue;
      }
      entry = `${entry}|${sides[0].value}|${sides[1].value}`;
    }
    if (seen.has(entry.toLowerCase())) {
      errors.push(`${input}: duplicate`);
      continue;
    }
    seen.add(entry.toLowerCase());
    entries.push(entry);
  }
  return { entries, errors };
}

export function renderList(entries, backup) {
  const eol = backup && backup.includes('\r\n') ? '\r\n' : '\n';
  return Buffer.from([MARKER, ...entries].map((line) => line + eol).join(''));
}

// ExcludedFactions.cfg: the operator's content byte for byte, then our rules as a block.
export function renderExclusions(rules, own) {
  const eol = own.includes('\r\n') ? '\r\n' : '\n';
  const gap = own.length && !own.toString().endsWith('\n') ? eol : '';
  return Buffer.concat([own, Buffer.from(gap + [RULES_BEGIN, ...rules, RULES_END].map((line) => line + eol).join(''))]);
}

// The operator's part of ExcludedFactions.cfg; null = half a block, e.g. a write that was cut off.
export function ownExclusions(buf) {
  for (;;) {
    const begin = buf.indexOf(RULES_BEGIN);
    const end = buf.indexOf(RULES_END);
    if (begin < 0 && end < 0) return buf;
    if (begin < 0 || end < begin) return null;
    const next = buf.indexOf('\n', end);
    buf = Buffer.concat([buf.subarray(0, begin), next < 0 ? Buffer.alloc(0) : buf.subarray(next + 1)]);
  }
}

export function isMarked(buf) {
  return buf != null && String(buf).startsWith(MARKER);
}

// Why a read of LayerVoting.cfg (Buffer, null = missing, Error = read failed) cannot become the backup.
// `file` is the path plus where it was looked for, see fileWhere(); `name` says which of the files.
export function noBackupReason(read, file, name = 'LayerVoting.cfg') {
  const fix = `Please upload the server's normal ${name} again by hand.`;
  if (read instanceof Error) return `Could not read ${name} (${file}): ${read.message}`;
  if (read == null) return `There is no ${name} at ${file}. Check \`layerVotingPath\` or upload the file.`;
  if (isMarked(read)) {
    return (
      `${name} still holds a list the plugin wrote itself (first line starts with \`// MapVoteNext\`). ` +
      `The server's original list is no longer backed up, e.g. because the plugin's database row was lost. ${fix}`
    );
  }
  return `${name} is empty or only partly written (aborted write). ${fix}`;
}

export function sameRound(list, matchStartTime, now = Date.now()) {
  const start = matchStartTime?.getTime(); // Invalid Date (no PLAYTIME) counts as unknown
  if (list.matchStart && Number.isFinite(start)) return Math.abs(start - list.matchStart) <= ROUND_TOLERANCE;
  return now - list.setAt <= STALE_AFTER;
}

export default class MapVoteNext extends DiscordBasePlugin {
  static get description() {
    return 'Admins set the layers for the next map vote via a Discord slash command (LayerVoting.cfg).';
  }

  static get defaultEnabled() {
    return false;
  }

  static get optionsSpecification() {
    return {
      ...DiscordBasePlugin.optionsSpecification,
      database: {
        required: true,
        connector: 'sequelize',
        description: 'Sequelize connector for the plugin state.',
        default: 'sqlite'
      },
      channelID: {
        required: true,
        description: 'Discord channel for /nextvote, /rotation and notifications.',
        default: '',
        example: '667741905228136459'
      },
      adminRoleIDs: {
        required: true,
        description: 'Discord roles allowed to use /nextvote and /rotation.',
        default: [],
        example: ['667741905228136459']
      },
      layerVotingPath: {
        required: true,
        description:
          'Path to LayerVoting.cfg as the logReaderMode transport sees it (local, or on the SFTP/FTP server). ' +
          'LayerVotingLowPlayers.cfg and LayerVotingNight.cfg in the same folder get the list too, if present.',
        default: '',
        example: '/SquadGame/ServerConfig/LayerVoting.cfg'
      },
      layerSources: {
        required: false,
        description:
          `URLs of layers.json files (SquadLayerList format), at most ${MAX_SOURCES} of up to ` +
          `${MAX_SOURCE_BYTES / 1024 / 1024} MB each. On equal rawName the first one wins.`,
        default: ['https://raw.githubusercontent.com/fantinodavide/SquadLayerList/main/layers.json']
      },
      rotationPath: {
        required: false,
        description:
          'Path of the rotation file (JSON) on the machine SquadJS runs on: which layers are up for vote, by weekday, ' +
          'time and round. Empty = no rotation.',
        default: '',
        example: '/home/squadjs/rotation.json'
      }
    };
  }

  constructor(server, options, connectors) {
    super(server, options, connectors);
    // ponytail: one JSON row per server; no history needed
    this.model = this.options.database.define(
      'MapVoteNext_State',
      { server: { type: DataTypes.INTEGER, primaryKey: true }, data: { type: DataTypes.TEXT } },
      { tableName: 'MapVoteNext_State', timestamps: false }
    );
    this.serverKey = this.server.options.id ?? 0;
    if (this.server.options.id == null) this.verbose(1, 'Server block has no "id", storing state under 0.');
    this.state = { backup: null, list: null };
    this.stored = JSON.stringify(this.state); // what the database holds
    this.rotation = null; // parsed rotation file, see parseRotation(); null = none valid
    this.rotationSeen = null; // what loadRotationFile() judged last
    this.rotationError = null;
    this.rotationNews = false; // a new version was accepted, the channel does not know yet
    this.rotationTimer = null;
    this.roundKnown = false; // the running round is in state.history
    this.fixedLayer = null; // next layer if an admin has fixed it, looked up every minute
    this.excludedProblem = null; // with ExcludedFactions.cfg, as told to the channel
    this.recheck = true; // new start or round: see whether the rotation's list is still in the file
    this.layers = new Map();
    this.sources = [...new Set([].concat(this.options.layerSources ?? []))];
    if (this.sources.length > MAX_SOURCES) {
      this.verbose(1, `Only the first ${MAX_SOURCES} layer sources are used, ${this.sources.length - MAX_SOURCES} ignored.`);
      this.sources.length = MAX_SOURCES;
    }
    this.sourceIndexes = new Map(); // url → buildLayerIndex of that source; missing = not loaded yet
    this.layersLoading = null;
    this.drafts = new Map(); // userId → picker draft, in memory only
    this.editors = new Map(); // userId → draft of the rotation file, in memory only
    this.queue = Promise.resolve();
    this.lockedUntil = 0;
    this.retryTimer = null;
    this.failing = null; // the sync, as told to the channel: 'lists', 'exclusions' = only those, null = works
    this.saveFailing = false; // the database, as told to the channel
    this.lastSync = null;
    this.layersTriedAt = 0;
    this.lockTimer = null;
    this.loaded = false; // state read from the DB; until then set/reset must not overwrite it
    this.loadFailed = false;

    this.onRoundEnded = this.onRoundEnded.bind(this);
    this.onNewGame = this.onNewGame.bind(this);
    this.onInteraction = this.onInteraction.bind(this);
  }

  async prepareToMount() {
    await super.prepareToMount();
    await this.loadLayers().catch((err) => this.verbose(1, `Loading layers failed: ${err.message}`));
    const client = this.options.discordClient;
    const register = () =>
      this.registerCommand().catch((err) => this.verbose(1, `Registering the commands failed: ${err.message}`));
    if (client.isReady()) await register();
    else client.once(Events.ClientReady, register);
  }

  async mount() {
    this.server.on('ROUND_ENDED', this.onRoundEnded);
    this.server.on('NEW_GAME', this.onNewGame);
    this.options.discordClient.on(Events.InteractionCreate, this.onInteraction);
    await this.enqueue(() => this.recover()).catch((err) => this.verbose(1, `Recovery failed: ${err.message}`));
    if (this.options.rotationPath) {
      const tick = () => this.enqueue(() => this.rotationTick());
      await tick();
      this.rotationTimer = setInterval(tick, ROTATION_EVERY);
    }
  }

  async unmount() {
    this.server.removeListener('ROUND_ENDED', this.onRoundEnded);
    this.server.removeListener('NEW_GAME', this.onNewGame);
    this.options.discordClient.removeListener(Events.InteractionCreate, this.onInteraction);
    this.stopRetry();
    clearTimeout(this.lockTimer);
    this.lockTimer = null;
    clearInterval(this.rotationTimer);
    this.rotationTimer = null;
  }

  // ---- layer source ----

  // Fetches the sources that are still missing; one run at a time.
  loadLayers() {
    this.layersLoading ??= this.fetchSources().finally(() => (this.layersLoading = null));
    return this.layersLoading;
  }

  async fetchSources() {
    this.layersTriedAt = Date.now();
    for (const url of this.sources) {
      if (this.sourceIndexes.has(url)) continue;
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(15e3) });
        const json = JSON.parse((await readCapped(res, MAX_SOURCE_BYTES)).toString());
        const maps = json?.Maps ?? json;
        if (!Array.isArray(maps)) throw new Error('no Maps array');
        this.sourceIndexes.set(url, buildLayerIndex([maps]));
      } catch (err) {
        this.verbose(1, `Layer source ${url} failed: ${err.message}`);
      }
    }
    // merge in config order, so the first source wins even if it came back later
    const layers = new Map();
    for (const url of this.sources) {
      for (const [key, layer] of this.sourceIndexes.get(url) ?? []) if (!layers.has(key)) layers.set(key, layer);
    }
    this.layers = layers;
    this.verbose(1, `${layers.size} layers loaded from ${this.sourceIndexes.size}/${this.sources.length} sources.`);
  }

  // Retries missing sources every SOURCE_RETRY. Waits only when there are no layers at all; otherwise the
  // retry runs in the background, so a dead mod source does not stall every /nextvote.
  async ensureLayers() {
    const missing = this.sourceIndexes.size < this.sources.length;
    if (missing && !this.layersLoading && Date.now() - this.layersTriedAt > SOURCE_RETRY) {
      this.loadLayers().catch((err) => this.verbose(1, `Loading layers failed: ${err.message}`));
    }
    if (this.layers.size === 0) await this.layersLoading;
  }

  // ---- Discord ----

  async registerCommand() {
    if (!this.channel) throw new Error(`channel ${this.options.channelID} not found`);
    const nextvote = {
      name: 'nextvote',
      description: 'Layers for the next map vote',
      options: [
        { type: 1, name: 'set', description: 'Pick the layers for the next vote' },
        { type: 1, name: 'status', description: 'Show the current state' },
        { type: 1, name: 'reset', description: 'Discard the admin list, restore the default list' }
      ]
    };
    const rotation = {
      name: 'rotation',
      description: 'What is up for vote, by weekday, time and round',
      options: [
        { type: 1, name: 'edit', description: 'Edit the rotation' },
        { type: 1, name: 'download', description: 'Get the rotation file' },
        {
          type: 1,
          name: 'upload',
          description: 'Replace the rotation file, shows the changes first',
          options: [{ type: 11, name: 'file', description: 'The new rotation.json', required: true }]
        }
      ]
    };
    for (const command of this.options.rotationPath ? [nextvote, rotation] : [nextvote]) {
      await this.options.discordClient.application.commands.create(command, this.channel.guildId);
    }
  }

  isAdmin(member) {
    const roles = member?.roles;
    const ids = Array.isArray(roles) ? roles : [...(roles?.cache?.keys() ?? [])];
    return ids.some((id) => this.options.adminRoleIDs.includes(id));
  }

  async onInteraction(interaction) {
    try {
      // Several SquadJS instances may share one bot: the channel decides who answers.
      if (interaction.channelId !== this.options.channelID) return;
      if (typeof interaction.customId === 'string') {
        if (interaction.customId.startsWith('mvn:')) await this.onPickerClick(interaction);
        else if (interaction.customId.startsWith('mvr:')) await this.onEditorClick(interaction);
        return;
      }
      if (!['nextvote', 'rotation'].includes(interaction.commandName) || !interaction.isChatInputCommand()) return;
      if (interaction.commandName === 'rotation') return await this.onRotationCommand(interaction);
      if (!this.isAdmin(interaction.member)) {
        await interaction.reply({ content: notAllowed('/nextvote'), flags: MessageFlags.Ephemeral });
        return;
      }
      const sub = interaction.options.getSubcommand();
      if (!this.loaded && sub !== 'status') {
        await interaction.reply({ content: NOT_LOADED_TEXT, flags: MessageFlags.Ephemeral });
        return;
      }
      if (sub === 'set') await this.openPicker(interaction);
      else if (sub === 'status') await this.cmdStatus(interaction);
      else if (sub === 'reset') await this.cmdReset(interaction);
    } catch (err) {
      this.verbose(1, `Discord command failed: ${err.message}`);
    }
  }

  // ---- layer picker ----

  async openPicker(interaction) {
    if (this.locked()) {
      await interaction.reply({ content: LOCKED_TEXT, flags: MessageFlags.Ephemeral });
      return;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    await this.ensureLayers();
    if (this.layers.size === 0) {
      await interaction.editReply(SOURCE_DOWN_TEXT);
      return;
    }
    const list = this.state.list;
    const draft = newDraft(list && !list.done ? list.entries : []);
    this.drafts.set(interaction.user.id, draft);
    await interaction.editReply(listView(draft));
  }

  // Button and select clicks on a picker message: custom ID `mvn:<token>:<action>[:<arg>]`.
  async onPickerClick(interaction) {
    const ephemeral = (content) => interaction.reply({ content, flags: MessageFlags.Ephemeral });
    if (!this.isAdmin(interaction.member)) return ephemeral(notAllowed('/nextvote'));
    const [, token, action] = interaction.customId.split(':');
    const draft = this.drafts.get(interaction.user.id);
    if (!draft || draft.token !== token || Date.now() - draft.touchedAt > DRAFT_TTL) return ephemeral(EXPIRED_TEXT);
    if (draft.busy) return ephemeral(BUSY_TEXT);
    draft.touchedAt = Date.now();
    if (action === 'set') return this.pickerSet(interaction, draft);
    if (action === 'cancel') {
      this.drafts.delete(interaction.user.id);
      return interaction.update({ content: 'Cancelled.', components: [] });
    }
    if (pickerStep(draft, action, interaction.values?.[0])) await interaction.update(pickerView(draft, this.layers));
  }

  async pickerSet(interaction, draft) {
    draft.busy = true; // before the first await, so a second click sees it
    try {
      await interaction.deferUpdate();
      await this.ensureLayers();
      if (this.layers.size === 0) return await interaction.editReply(listView(draft, SOURCE_DOWN_TEXT));
      const { entries, errors } = validateEntries(draft.entries, this.layers);
      if (errors.length) {
        return await interaction.editReply(listView(draft, ['❌ Nothing set:', ...errors.map((e) => `• ${e}`)].join('\n')));
      }
      const result = await this.enqueue(() => this.applySet(entries, interaction));
      if (result !== SET_TEXT) return await interaction.editReply(listView(draft, result));
      this.drafts.delete(interaction.user.id);
      await interaction.editReply({ content: SET_TEXT, components: [] });
    } finally {
      draft.busy = false;
    }
  }

  // Runs in the queue. Returns the private answer; success also goes to the channel.
  async applySet(entries, interaction) {
    if (this.locked()) return LOCKED_TEXT;
    if (!this.state.list || this.state.list.done) {
      // take the server's current lists as backup right before we overwrite them
      for (const f of this.files()) {
        if (f.exclusions) continue; // sync() takes care of it and it must not block a list
        const current = await this.readFile(f).catch((err) => err);
        if (this.absent(f, current)) continue;
        const taken = Buffer.isBuffer(current) && !isMarked(current) && this.takeBackup(f, current);
        if (!taken && !this.state[f.key]) {
          return `❌ Nothing set, no backup of ${f.name}. ${noBackupReason(current, this.fileWhere(f), f.name)}`;
        }
      }
    }
    if (!this.state.backup) return '❌ Nothing set, no backup of LayerVoting.cfg.';
    // Fresh matchStartTime for the round fingerprint. SquadJS swallows RCON errors here, and the cached value can
    // still be the previous round's, so only an answer that arrived now counts; otherwise the age rule applies.
    let fresh = false;
    const onInfo = () => (fresh = true);
    this.server.once('UPDATED_SERVER_INFORMATION', onInfo);
    try {
      await this.server.updateServerInformation();
    } catch {
    } finally {
      this.server.removeListener('UPDATED_SERVER_INFORMATION', onInfo);
    }
    const start = this.server.matchStartTime?.getTime();
    const setterName = interaction.member?.displayName ?? interaction.user.username;
    const previous = this.state.list;
    this.state.list = {
      entries,
      setterId: interaction.user.id,
      setterName,
      setAt: Date.now(),
      matchStart: fresh && Number.isFinite(start) ? start : null,
      applied: false,
      roundEndedAt: null
    };
    try {
      await this.save(); // DB first, then file
    } catch (err) {
      this.state.list = previous;
      return `❌ Saving failed (${err.message}), nothing set.`;
    }
    const ok = await this.runSync();
    const lines = [
      `🗳️ **Next vote**, set by ${setterName}:`,
      ...numbered(entries),
      ok ? '✅ Active on the server.' : '⚠️ Not on the server yet, retrying every 60 s.'
    ];
    if (await this.nextLayerFixed()) lines.push(FIXED_WARNING);
    await this.notify(lines.join('\n'));
    return SET_TEXT;
  }

  async cmdStatus(interaction) {
    const { list } = this.state;
    const ts = (ms, style = 'R') => `<t:${Math.floor(ms / 1000)}:${style}>`;
    const lines = [this.locked() ? `**Phase:** vote in progress (locked until ${ts(this.lockedUntil, 't')})` : '**Phase:** round in progress'];
    if (!this.loaded) lines.unshift(NOT_LOADED_TEXT);
    if (!list) {
      lines.push(this.target() ? '**Admin list:** none.' : '**Admin list:** none, the vote uses the default list.');
    } else {
      const phase = list.done
        ? 'being restored'
        : list.roundEndedAt
        ? list.applied
          ? 'used'
          : 'missed'
        : list.applied
        ? 'active, on the server'
        : 'active, not on the server yet';
      lines.push(`**Admin list** (${phase}) by ${list.setterName}, ${ts(list.setAt)}:`);
      lines.push(...numbered(list.entries));
    }
    if (this.options.rotationPath) lines.push(...this.rotationStatus());
    if (this.state.excludedBackup && !this.state.rotation?.exclude && !this.excludedProblem) {
      lines.push("⚠️ The rotation's exclusions are still in ExcludedFactions.cfg, they are removed as soon as possible.");
    }
    for (const f of this.files()) {
      const backup = this.state[f.key];
      if (backup || !f.optional) lines.push(`**Backup ${f.name}:** ${backup ? `present, taken ${ts(backup.at)}` : 'none'}`);
    }
    if (this.lastSync) {
      lines.push(`**Last sync:** ${this.lastSync.ok ? 'ok' : `failed (${this.lastSync.error})`}, ${ts(this.lastSync.at)}`);
    }
    if (await this.nextLayerFixed()) lines.push(FIXED_WARNING);
    await interaction.reply({ content: clipLines(lines), allowedMentions: { parse: [] } });
  }

  async cmdReset(interaction) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const error = await this.enqueue(async () => {
      const list = this.state.list;
      if (list) {
        list.done = true;
        await this.saveSafe();
        return (await this.runSync()) ? null : this.lastSync.error;
      }
      try {
        await this.sync({ force: true }); // no list: still put back a stray plugin file
        return null;
      } catch (err) {
        return err.listsDone ? null : err.message;
      }
    });
    if (error) {
      await interaction.editReply(`⚠️ Reset failed: ${error}`);
      return;
    }
    await interaction.editReply('Reset.');
    const name = interaction.member?.displayName ?? interaction.user.username;
    await this.notify(`↩️ ${name} reset the admin list. ${this.fallback().active}`);
  }

  // ---- rotation editor ----

  async onRotationCommand(interaction) {
    const refusal = !this.isAdmin(interaction.member)
      ? notAllowed('/rotation')
      : !this.options.rotationPath
      ? 'No rotation here: the option rotationPath is empty.' // the command comes from another instance with the same bot
      : this.loaded
      ? null
      : `${NOT_LOADED} /rotation is locked until it works (retrying every 60 s).`;
    if (refusal) {
      await interaction.reply({ content: refusal, flags: MessageFlags.Ephemeral });
      return;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const sub = interaction.options.getSubcommand();
    if (sub === 'edit') await this.openEditor(interaction);
    else if (sub === 'download') await this.downloadRotation(interaction);
    else if (sub === 'upload') await this.uploadRotation(interaction);
  }

  async downloadRotation(interaction) {
    await this.ensureLayers();
    const disk = await this.readRotationFile();
    const { config, errors, unsure } = this.checkRotation(disk);
    const last = config ? null : this.state.rotation?.raw;
    const files = [];
    if (disk?.length) files.push({ attachment: disk, name: 'rotation.json' }); // Discord refuses empty files
    if (last && last !== disk?.toString()) files.push({ attachment: Buffer.from(last), name: 'rotation-last-valid.json' });
    let content;
    if (config) content = 'The rotation file. Send a changed version back with `/rotation upload`.';
    else if (disk === null) content = last ? 'The file is missing. This is the last valid version.' : 'There is no file yet. `/rotation edit` creates one.';
    else if (unsure) content = CANNOT_CHECK_TEXT;
    else {
      const list = fitLines(errors.map((e) => `• ${e}`), 'errors.txt');
      files.push(...list.files);
      content = `❌ The file on the disk has errors and is not in use:\n${list.text}\n${last ? 'The last valid version is attached.' : 'There is no valid version.'}`;
    }
    await interaction.editReply({ content, files });
  }

  async uploadRotation(interaction) {
    const user = interaction.user.id;
    const refusal = () => {
      const old = this.openDraft(user);
      if (old?.busy) return BUSY_TEXT;
      return old && !old.upload && isInUse(old) ? 'You have an open draft. Go on with `/rotation edit`, then save or cancel it.' : null;
    };
    if (refusal()) return interaction.editReply(refusal());
    const file = interaction.options.getAttachment('file');
    if (file.size > MAX_FILE) return interaction.editReply(`❌ Nothing changed: ${tooLarge(file.size)}.`);
    let upload;
    try {
      upload = await readCapped(await fetch(file.url, { signal: AbortSignal.timeout(15e3) }), MAX_FILE);
    } catch (err) {
      return interaction.editReply(`❌ Could not get the file from Discord (${err.message}). Please try again.`);
    }
    await this.ensureLayers();
    if (this.layers.size === 0) return interaction.editReply(SOURCE_DOWN_TEXT);
    await this.enqueue(() => this.rotationTick()); // a hand edit made just now comes into force first
    const { config, errors, unsure } = this.checkRotation(upload);
    if (!config) {
      const { text, files } = fitLines(errors.map((e) => `• ${e}`), 'errors.txt');
      return interaction.editReply(unsure ? CANNOT_CHECK_TEXT : { content: `❌ The file has errors, nothing changed:\n${text}`, files });
    }
    const disk = await this.readRotationFile();
    if (refusal()) return interaction.editReply(refusal()); // edited while the file was on its way
    const draft = newEditor({ config, disk, upload, opened: Buffer.isBuffer(disk) ? disk.toString() : null });
    this.editors.set(user, draft);
    await interaction.editReply(editorView(draft, this.editorContext()));
  }

  // The draft an admin can go on with, if there is one.
  openDraft(user) {
    const draft = this.editors.get(user);
    return draft && Date.now() - draft.touchedAt <= EDITOR_TTL ? draft : null;
  }

  // The rotation file as it is on the disk: Buffer, null = missing, Error = cannot be read.
  readRotationFile() {
    return fs.promises.readFile(this.options.rotationPath).catch((err) => (err.code === 'ENOENT' ? null : err));
  }

  // unsure: the file may be fine, but a layer source it needs is missing. disk: see readRotationFile().
  checkRotation(disk) {
    if (disk === null) return { config: null, errors: ['the file is missing'], unsure: false };
    if (disk instanceof Error) return { config: null, errors: [`cannot read the file: ${disk.message}`], unsure: false };
    const size = Buffer.byteLength(disk);
    if (size > MAX_FILE) return { config: null, errors: [tooLarge(size)], unsure: false };
    const { config, errors } = parseRotation(disk.toString(), { index: this.layers, validateEntries });
    const unsure = !config && this.sourceIndexes.size < this.sources.length && errors.every((e) => MAYBE_MISSING.test(e));
    return { config, errors, unsure };
  }

  // What a new draft starts from, see newEditor(); { refused: answer } if there is nothing safe to start from.
  async editorStart() {
    await this.ensureLayers();
    if (this.layers.size === 0) return { refused: SOURCE_DOWN_TEXT };
    await this.enqueue(() => this.rotationTick()); // a hand edit made just now comes into force first
    const disk = await this.readRotationFile();
    const file = this.checkRotation(disk);
    if (file.config) return { config: file.config, disk };
    const last = this.checkRotation(this.state.rotation?.raw ?? null); // the last valid version
    if (file.unsure || last.unsure) return { refused: CANNOT_CHECK_TEXT }; // never call a file broken that may be fine
    if (last.config) {
      const banner = disk === null ? 'The file is missing. Saving creates it again.' : 'The file on the disk has errors and is not in use. Saving replaces it.';
      return { config: last.config, disk, mustSave: true, banner };
    }
    if (disk === null) {
      const config = { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, schedule: [], rotations: new Map() };
      return { config, disk, mustSave: true, banner: 'There is no file yet. Saving creates it.' };
    }
    const { text, files } = fitLines(file.errors.map((e) => `• ${e}`), 'errors.txt');
    const help = 'Get it with `/rotation download`, correct it and send it back with `/rotation upload`.';
    return { refused: { content: `❌ The rotation file has errors, and there is no valid version:\n${text}\n${help}`, files } };
  }

  // What the screens need to know besides the draft.
  editorContext() {
    return {
      index: this.layers,
      check: (text) => this.checkRotation(text),
      now: this.runningEntry(),
      sourceMissing: this.sourceIndexes.size < this.sources.length,
      inForce: this.rotation,
      nextVote: (config) => this.nextVote(config)
    };
  }

  // The schedule entry in force, in the words of the editor.
  runningEntry() {
    const r = this.state.rotation;
    const active = this.rotation && activeEntry(this.rotation, Date.now());
    if (!active || active.key !== r.entry) return null;
    const [date, from] = active.key.split(' ');
    const day = new Date(date).getUTCDay();
    const entry = this.rotation.schedule.find((e) => e.from === from && e.days.includes(day));
    return { text: entryText(entry), step: r.draw ? `step ${r.step + 1}/${r.steps}` : '' };
  }

  async openEditor(interaction) {
    const user = interaction.user.id;
    let draft = this.openDraft(user);
    if (draft?.busy) return interaction.editReply(BUSY_TEXT);
    if (draft && isInUse(draft)) {
      continueEditor(draft);
    } else {
      this.editors.delete(user);
      const { refused, ...start } = await this.editorStart();
      if (refused) return interaction.editReply(refused);
      draft = newEditor(start);
      this.editors.set(user, draft);
    }
    draft.touchedAt = Date.now();
    await interaction.editReply(editorView(draft, this.editorContext()));
  }

  // Buttons, menus and input windows of the editor: custom ID `mvr:<token>:<rev>:<action>[:<arg>]`.
  async onEditorClick(interaction) {
    const user = interaction.user.id;
    const ephemeral = (content) => interaction.reply({ content, flags: MessageFlags.Ephemeral });
    if (!this.isAdmin(interaction.member)) return ephemeral(notAllowed('/rotation'));
    const [, token, rev, action, ...arg] = interaction.customId.split(':');
    const draft = this.openDraft(user);
    if (draft?.token !== token) return ephemeral(EDITOR_EXPIRED_TEXT);
    if (draft.busy) return ephemeral(BUSY_TEXT);
    draft.touchedAt = Date.now();
    const ctx = this.editorContext();
    // a click from an outdated screen does nothing but show the current one
    const result = Number(rev) === draft.rev && editorClick(draft, action, arg.join(':'), interaction.fields ?? interaction.values ?? [], ctx);
    if (result?.modal) return interaction.showModal(result.modal);
    if (result?.close) {
      this.editors.delete(user);
      return interaction.update({ content: result.close, components: [], attachments: [] });
    }
    if (result?.run === 'download') {
      const files = [{ attachment: editorFile(draft), name: 'rotation.json' }];
      return interaction.reply({ content: 'Your draft. It is not saved.', files, flags: MessageFlags.Ephemeral });
    }
    if (result?.run === 'save') return this.saveEditor(interaction, draft);
    await interaction.update(editorView(draft, ctx));
  }

  async saveEditor(interaction, draft) {
    draft.busy = true; // before the first await, so a second click sees it
    try {
      await interaction.deferUpdate();
      const name = interaction.member?.displayName ?? interaction.user.username;
      if (await this.enqueue(() => this.saveRotation(draft, name))) {
        this.editors.delete(interaction.user.id);
        const content = this.voteOpen() ? 'Saved. It applies after this vote.' : 'Saved.';
        return await interaction.editReply({ content, components: [], attachments: [] });
      }
      draft.rev++;
      await interaction.editReply(editorView(draft, this.editorContext()));
    } finally {
      draft.busy = false;
    }
  }

  // Runs in the queue. false = nothing saved, the draft's screen says why.
  async saveRotation(draft, name) {
    const buf = editorFile(draft);
    const { config } = this.checkRotation(buf);
    if (!config) {
      draft.screen = 'save'; // lists the errors
      return false;
    }
    const disk = await this.readRotationFile();
    if (!sameFile(disk, draft.disk)) {
      Object.assign(draft, { screen: 'conflict', seen: disk });
      return false;
    }
    const before = this.checkRotation(disk).config;
    const diff = diffRotation(before ?? this.rotation, config);
    const last = before ? null : this.state.rotation?.raw;
    try {
      await this.writeRotationFile(buf, disk);
    } catch (err) {
      Object.assign(draft, { screen: 'save', notice: `❌ Not saved: ${oneLine(err.message)}` });
      return false;
    }
    const { text, files } = diffBlock(diff);
    if (last) files.unshift({ attachment: Buffer.from(last), name: 'rotation-last-valid.json' });
    if (disk?.length) files.unshift({ attachment: disk, name: 'rotation-before.json' }); // Discord refuses empty files
    await this.notify(diff.length ? `📝 ${name} changed the rotation:\n${text}` : `📝 ${name} saved the rotation file again, without changes to the rotation.`, files);
    await this.rotationTick(); // in force now, not within a minute
    return true;
  }

  // Reads the file back. If anything fails, what was there before comes back as far as possible.
  // ponytail: no temp file + rename, that fails if only the file is mounted into a container; a crash in between leaves
  // a broken file, then the last valid version stays in force
  async writeRotationFile(buf, before) {
    const file = this.options.rotationPath;
    if (before instanceof Error) throw before; // could be written perhaps, but neither checked nor loaded
    try {
      await fs.promises.writeFile(file, buf);
      if (!buf.equals(await fs.promises.readFile(file))) throw new Error('the file was not fully written');
    } catch (err) {
      if (Buffer.isBuffer(before)) await fs.promises.writeFile(file, before).catch(() => {});
      else await fs.promises.rm(file, { force: true }).catch(() => {});
      if (sameFile(await this.readRotationFile(), before)) throw err;
      throw new Error(`${err.message}. The previous content could not be put back, the file on the disk is damaged now.`);
    }
  }

  // The vote at the end of the round runs, or may still run because nobody saw the next round start.
  voteOpen() {
    return this.locked() || Boolean(this.state.rotation?.ended);
  }

  // What the next vote will be if `config` is saved, for the Save screen. A trial run on a copy of the state by the code
  // that does it for real, for the version in force as well, so only what the change does is called a change.
  nextVote(config) {
    const open = this.voteOpen();
    const list = this.adminListActive() ? this.state.list : null;
    const trial = (rotation) => {
      const plugin = Object.assign(Object.create(this), { state: structuredClone(this.state), rotation });
      const r = (plugin.state.rotation ??= newRotationState());
      const drawn = { step: r.draw, seed: r.seedDraw };
      if (!open) plugin.planRotation();
      if (open || list) { // this vote, or the one on the admin's list, comes first
        const voted = r.ended?.kind ? r.live : list ?? r.live; // kind: the vote is on r.live, a list set too late waits
        const winner = r.ended?.fixed ?? voted?.entries[0]?.split('|')[0] ?? 'unknown'; // as if the first one wins
        plugin.roundStarted(winner, Date.now());
        plugin.planRotation();
      }
      const target = plugin.target();
      return { r, target, redrawn: target?.entries !== drawn[target?.kind], label: target && oneLine(plugin.rotationLabel(target.kind)) };
    };
    const [old, now] = [trial(this.rotation), trial(config)];
    const key = now.target?.kind === 'seed' ? 'seedKey' : 'stepKey';
    let line;
    if (!now.target) line = old.target ? 'the default list, the rotation pauses.' : 'the default list, no change.';
    else if (now.r.entry !== (this.state.rotation?.entry ?? null)) {
      const starts = `${oneLine(now.r.name)} starts at step 1.`;
      line = now.target.kind === 'seed' ? `${now.label}. Then ${starts}` : starts;
    } else if (old.target?.kind !== now.target.kind) line = old.target ? `${now.label} instead of ${old.label}.` : `${now.label}.`;
    else if (old.r[key] === now.r[key] && (old.redrawn || !now.redrawn)) line = `${now.label} – no change.`;
    else line = `${now.label} – ${'maps' in JSON.parse(now.r[key]) ? 'a new list is drawn' : 'its list changes'}.`;

    if (list && !list.roundEndedAt) line = `the list of ${oneLine(list.setterName)}, no change. Then: ${line}`;
    const lines = [`Next vote: ${line}${open ? ' Applies after this vote.' : ''}`];
    if (!sameJson(old.r.exclude, now.r.exclude)) {
      lines.push(open ? "The exclusions change then too, also for an admin's list." : "Exclusions change right away, also for an admin's list.");
    }
    return lines;
  }

  // ---- queue, database, messages ----

  // Every state change and file operation runs one after another.
  enqueue(fn) {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => {});
    return run;
  }

  async db(fn) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (err) {
        if (attempt >= 5 || !DB_BUSY.test(err.message)) throw err;
        await sleep(200 + Math.random() * 200);
      }
    }
  }

  async loadState() {
    const row = await this.db(() => this.model.findByPk(this.serverKey));
    if (row?.data) this.state = { backup: null, list: null, ...JSON.parse(row.data) };
    this.stored = JSON.stringify(this.state);
  }

  async save() {
    const data = JSON.stringify(this.state);
    try {
      await this.db(() => this.model.upsert({ server: this.serverKey, data }));
    } catch (err) {
      if (!this.saveFailing) {
        this.saveFailing = true;
        await this.notify(
          `⚠️ The state cannot be saved to the database: ${err.message}. Votes go on, but until it works again ` +
            '`/nextvote set` is refused and a SquadJS restart would continue from an older state.'
        );
      }
      throw err;
    }
    this.stored = data;
    if (this.saveFailing) {
      this.saveFailing = false;
      await this.notify('✅ The state is saved to the database again.');
    }
  }

  async saveSafe() {
    try {
      await this.save();
    } catch (err) {
      this.verbose(1, `Saving state failed: ${err.message}`);
    }
  }

  async notify(text, files = []) {
    try {
      // Only <@user> pings: an admin's display name must not reach @everyone, @here or roles.
      await this.sendDiscordMessage({ content: clipLines(text.split('\n')), allowedMentions: { parse: ['users'] }, ...(files.length && { files }) });
    } catch (err) {
      this.verbose(1, `Discord message failed: ${err.message}`);
      // the bot may lack the permission to attach files
      if (files.length) await this.notify(`${text}\n⚠️ ${files.map((f) => f.name).join(', ')} could not be attached (${err.message}).`);
    }
  }

  locked() {
    return Date.now() < this.lockedUntil;
  }

  // Asks the server itself: SquadJS' nextLayerToBeVoted is also false for "Next map is not defined" (no next layer),
  // and its nextLayer stays null for layers it doesn't know (mods). After the round ended the next layer is the
  // vote's result, not an admin's. RCON errors mean no warning; capped at 2 s because status must answer Discord
  // within 3 s. Returns the layer or null.
  async nextLayerFixed() {
    if (this.locked()) return null;
    let timer;
    const response = await Promise.race([
      this.server.rcon.execute('ShowNextMap'),
      new Promise((resolve) => (timer = setTimeout(resolve, 2000, '')))
    ])
      .catch(() => '')
      .finally(() => clearTimeout(timer));
    const layer = String(response ?? '').match(/^Next level is [^,]*, layer is ([^,]*)/)?.[1].trim();
    return layer && layer !== 'To be voted' ? layer : null;
  }

  // ---- LayerVoting.cfg via the logReaderMode transport ----

  async transport(ops) {
    const mode = this.server.options.logReaderMode;
    if (mode === 'sftp') {
      const { default: SftpClient } = await import('ssh2-sftp-client');
      const client = new SftpClient();
      try {
        await client.connect({ keepaliveInterval: 10e3, ...this.server.options.sftp }); // drop dead links, then retry
        return await ops.sftp(client);
      } finally {
        try {
          await client.end();
        } catch {}
      }
    }
    if (mode === 'ftp') {
      const { Client } = await import('basic-ftp');
      const client = new Client();
      try {
        await client.access(this.server.options.ftp);
        return await ops.ftp(client);
      } finally {
        client.close();
      }
    }
    return ops.fs();
  }

  // The files the plugin writes, all in the folder of layerVotingPath; `key` is the state field of the file's backup.
  // ExcludedFactions.cfg: while a rotation excludes something and until it is restored; with a rotation also once per
  // round, in case our block is still in there although the state does not know.
  files() {
    const main = this.options.layerVotingPath;
    const dir = main.slice(0, main.search(/[^/\\]*$/)); // keeps the trailing / or \
    const { rotation, excludedBackup } = this.state;
    const excluding = excludedBackup || (rotation && (rotation.exclude || this.recheck));
    return FILES.filter((f) => !f.exclusions || excluding).map((f) => ({ ...f, path: f.optional ? dir + f.name : main }));
  }

  // An optional file the server does not have is left alone and never created; a deleted one also loses its backup,
  // so a restore does not bring it back. An empty one is left alone too: the operator does without it. Only if a write
  // of ours broke off, its backup has to come back.
  absent(f, current) {
    if (!f.optional) return false;
    if (current === null) {
      this.state[f.key] = null;
      return true;
    }
    if (this.state.torn?.[f.key] && this.state[f.key]) return false;
    return !f.exclusions && Buffer.isBuffer(current) && !current.toString().trim();
  }

  // Path plus transport, so a "missing" report says where the plugin looked.
  fileWhere(f) {
    const mode = this.server.options.logReaderMode;
    const via = mode === 'sftp' || mode === 'ftp' ? `on the ${mode.toUpperCase()} server (logReaderMode "${mode}")` : 'on the local file system';
    return `${f.path} ${via}`;
  }

  readFile(f) {
    const file = f.path;
    return this.transport({
      sftp: async (c) => ((await c.exists(file)) ? c.get(file) : null),
      ftp: async (c) => {
        const chunks = [];
        const sink = new Writable({
          write(chunk, _enc, done) {
            chunks.push(chunk);
            done();
          }
        });
        try {
          await c.downloadTo(sink, file);
        } catch (err) {
          if (err.code === 550) return null;
          throw err;
        }
        return Buffer.concat(chunks);
      },
      fs: () =>
        fs.promises.readFile(file).catch((err) => {
          if (err.code === 'ENOENT') return null;
          throw err;
        })
    });
  }

  // Reads the file back: SFTP put() resolves although the server rejected the write (ssh2 1.17 drops the error).
  // A failed write may leave a cut-off copy; `torn` remembers that (also across restarts) for looksTruncated().
  async writeFile(f, buf) {
    const file = f.path;
    try {
      await this.transport({
        sftp: (c) => c.put(buf, file),
        ftp: (c) => c.uploadFrom(Readable.from([buf]), file),
        fs: () => fs.promises.writeFile(file, buf)
      });
      const written = await this.readFile(f);
      if (!written || !written.equals(buf)) {
        throw new Error(`${f.name} not fully written (${written?.length ?? 0} of ${buf.length} bytes)`);
      }
    } catch (err) {
      (this.state.torn ??= {})[f.key] = true;
      await this.saveSafe();
      throw err;
    }
    delete this.state.torn?.[f.key];
  }

  // The database should know about a write before it starts: a file cut off by a crash would pass for the operator's
  // otherwise (see looksTruncated). false = not noted; ExcludedFactions.cfg, where even an empty file is valid, waits then.
  async noteWrite(f) {
    const noted = this.state.torn?.[f.key];
    (this.state.torn ??= {})[f.key] = true;
    try {
      await this.save();
      return true;
    } catch (err) {
      if (!noted) delete this.state.torn[f.key];
      this.verbose(1, `Saving state failed: ${err.message}`);
      return false;
    }
  }

  async reload() {
    const response = await this.server.rcon.execute(RELOAD);
    this.verbose(2, `${RELOAD}: ${response}`);
  }

  // ---- backup and sync ----

  backupBuf(f) {
    const backup = this.state[f.key];
    return backup ? Buffer.from(backup.b64, 'base64') : null;
  }

  // Writes truncate first, so a failed write leaves an empty file or a cut-off copy of what we were writing.
  // A cut-off list keeps (part of) the marker; a cut-off restore is a prefix of the backup, but only counts as one
  // after a failed write: otherwise the operator just deleted lines at the end.
  // ponytail: prefix check instead of temp file + rename; SFTP/FTP rename-over semantics differ per host.
  looksTruncated(f, buf) {
    const text = buf.toString();
    const backup = this.backupBuf(f);
    if (f.exclusions) {
      const cutOff = () => renderExclusions([], backup).subarray(0, buf.length).equals(buf); // before our rules began
      return ownExclusions(buf) === null || Boolean(this.state.torn?.[f.key] && backup && cutOff());
    }
    return (
      !text.trim() ||
      MARKER.startsWith(text) ||
      Boolean(this.state.torn?.[f.key] && backup && buf.length < backup.length && buf.equals(backup.subarray(0, buf.length)))
    );
  }

  // Every unmarked file we read is the server's real list and becomes the backup, unless it is a failed write.
  takeBackup(f, buf) {
    if (this.looksTruncated(f, buf)) return false;
    const backup = this.backupBuf(f);
    if (f.exclusions) {
      buf = ownExclusions(buf);
      if (backup && buf.equals(ownExclusions(renderExclusions([], backup)))) return true; // same but for our line break
    }
    if (!backup || !buf.equals(backup)) {
      this.state[f.key] = { b64: buf.toString('base64'), at: Date.now() };
    }
    return true;
  }

  adminListActive() {
    return Boolean(this.state.list && !this.state.list.done);
  }

  // What a file should hold right now: the admin list, else the rotation's list, else the operator's version
  // (null = no backup of it). The rotation stays out of the low players and night file, or there would be no seed pool.
  wanted(f) {
    const backup = this.backupBuf(f);
    if (f.exclusions) {
      const rules = this.state.rotation?.exclude;
      return rules && backup ? renderExclusions(rules, backup) : backup;
    }
    const entries = this.adminListActive() ? this.state.list.entries : f.optional ? null : this.target()?.entries;
    return entries ? renderList(entries, backup) : backup;
  }

  // Brings every file to wanted(f), with one reload for all. Throws if anything fails; runSync() retries.
  // ExcludedFactions.cfg must not hold back the lists: if only that fails, the error says listsDone.
  // force: also during a vote, and reload even if every file is right already.
  async sync({ force = false } = {}) {
    const list = this.state.list;
    const active = this.adminListActive();
    const { rotation } = this.state;
    const target = active ? null : this.target();
    if (active && list.roundEndedAt) return; // vote running: wait for NEW_GAME
    if (this.locked() && !force && !list?.done) return;

    const named = (f, run) =>
      run.catch((err) => {
        throw err.message.includes(f.name) ? err : new Error(`${f.name}: ${err.message}`);
      });
    const exclude = rotation?.exclude ?? null;
    let problem = null; // with ExcludedFactions.cfg, only the operator can solve it
    let held = null; // error with ExcludedFactions.cfg, tried again
    const hold = (err) => (held = Object.assign(err, { listsDone: true }));
    const files = this.files();
    const reads = [];
    for (const f of files) {
      let current;
      try {
        current = await named(f, this.readFile(f));
      } catch (err) {
        if (!f.exclusions) throw err;
        if (exclude || this.state[f.key]) hold(err); // else: we want nothing in there
        continue;
      }
      if (this.absent(f, current)) {
        if (f.exclusions && exclude) problem = `${f.name} not found at ${this.fileWhere(f)}, the exclusions do not apply`;
        continue;
      }
      if (f.exclusions && !exclude && !this.state[f.key] && ownExclusions(current)?.equals(current)) continue; // nothing of ours
      if (current && !isMarked(current)) this.takeBackup(f, current);
      if (f.exclusions && !this.state[f.key]) {
        problem = `${f.name} at ${this.fileWhere(f)} has only half of the plugin's block and there is no backup, please repair it by hand`;
        continue;
      }
      reads.push({ f, current });
    }
    // A backup must be safe before its file is overwritten, also one whose saving failed earlier.
    const stored = JSON.parse(this.stored);
    if (FILES.some(({ key }) => this.state[key] && !sameJson(this.state[key], stored[key]))) await this.save();

    if (target && !this.state.backup) {
      const { f, current } = reads.find((read) => !read.f.optional);
      throw new Error(noBackupReason(current, this.fileWhere(f), f.name));
    }

    const written = [];
    const unbacked = [];
    for (const { f, current } of reads) {
      const wanted = this.wanted(f);
      if (!wanted) {
        unbacked.push(f.name);
        continue;
      }
      if (current?.equals(wanted)) {
        delete this.state.torn?.[f.key];
        continue;
      }
      if (!(await this.noteWrite(f)) && f.exclusions) { // the lists must go out even without a database
        hold(new Error(`the state cannot be saved, so ${f.name} stays as it is`));
        continue;
      }
      const previous = current && !this.looksTruncated(f, current) ? current : this.backupBuf(f);
      if (rotation) rotation.live = rotation.liveExclude = LIVE_UNKNOWN; // until the reload went through
      try {
        await named(f, this.writeFile(f, wanted));
      } catch (err) {
        if (f.exclusions && (await this.isIntact(f, previous))) {
          hold(err);
          continue;
        }
        // Put every file of this pass back so the server never votes on a half-written list; no reload either way.
        for (const w of [...written, { f, previous }]) if (w.previous) await this.writeFile(w.f, w.previous).catch(() => {});
        throw err;
      }
      written.push({ f, previous });
    }

    // A done list reloads even when nothing was written: a reload that failed after the files went back must be retried.
    const listDue = active ? !list.applied : list?.done || !sameJson(rotation?.live, target);
    const excludeDue = !held && !sameJson(rotation?.liveExclude, exclude);
    if (written.length || force || listDue || excludeDue) await this.reload();
    if (rotation) rotation.live = target;
    if (rotation && !held) rotation.liveExclude = exclude;
    if (!exclude && !held) this.state.excludedBackup = null; // the operator's version is back
    if (problem && problem !== this.excludedProblem) await this.notify(`⚠️ ${problem}.`);
    if (files.some((f) => f.exclusions)) this.excludedProblem = problem; // else: not looked at
    if (rotation && list?.done) rotation.posted = null; // say again what comes next
    if (unbacked.length) throw new Error(`no backup, ${unbacked.join(' and ')} stays as it is`);
    if (active) list.applied = true;
    else this.state.list = null;
    this.recheck = false;
    await this.saveSafe();
    if (held) throw held;
  }

  // After a failed write: does the file still hold what it held before, or again?
  async isIntact(f, before) {
    const current = await this.readFile(f).catch(() => null);
    if (!current?.equals(before)) return this.writeFile(f, before).then(() => true, () => false);
    delete this.state.torn?.[f.key];
    return true;
  }

  stopRetry() {
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  // Returns whether the lists are right; the exclusions may still be missing then, see retryTimer.
  async runSync() {
    this.stopRetry();
    try {
      await this.sync();
      this.lastSync = { ok: true, at: Date.now() };
      if (this.failing) {
        this.failing = null;
        await this.notify('✅ Sync with the game server works again.');
      }
      return true;
    } catch (err) {
      this.lastSync = { ok: false, at: Date.now(), error: err.message };
      this.verbose(1, `Sync failed: ${err.message}`);
      this.retryTimer = setTimeout(() => this.enqueue(() => this.runSync()), RETRY_EVERY);
      const failing = err.listsDone ? 'exclusions' : 'lists';
      if (this.failing !== failing) {
        this.failing = failing;
        const what = err.listsDone ? 'The exclusions could not be updated, the list for the vote is not affected' : 'Sync with the game server failed';
        await this.notify(`⚠️ ${what}: ${err.message.replace(/\.$/, '')}. Retrying every 60 s.`);
      }
      return Boolean(err.listsDone);
    }
  }

  // ---- rotation ----

  // What the rotation wants up for vote. Reads only the state, so it also works before the file could be parsed.
  target() {
    const r = this.state.rotation;
    if (r?.seedDraw && this.inSeedRound()) return { kind: 'seed', entries: r.seedDraw };
    return r?.draw ? { kind: 'step', entries: r.draw } : null;
  }

  // The running round is on a seed layer; mod layers the source does not know are told by their name.
  inSeedRound() {
    const layer = this.state.history?.[0]?.layer ?? '';
    return this.layers.get(layer.toLowerCase())?.gamemode === 'Seed' || /_seed_/i.test(layer);
  }

  // 'evening, step 2/4' or 'evening, after seed'; null while no rotation is in force.
  rotationLabel(kind = 'step') {
    const r = this.state.rotation;
    if (!r?.draw) return null;
    return kind === 'seed' ? `${r.name}, after seed` : `${r.name}, step ${r.step + 1}/${r.steps}`;
  }

  // What is up for vote without an admin list, for messages.
  fallback() {
    const target = this.target();
    return target
      ? {
          name: "the rotation's list",
          active: `The rotation goes on (${this.rotationLabel(target.kind)}).`,
          pending: "⚠️ The rotation's list is not on the server yet, retrying every 60 s."
        }
      : {
          name: 'the default list',
          active: 'The default list is active.',
          pending: '⚠️ The default list could not be restored yet, retrying every 60 s.'
        };
  }

  rotationStatus() {
    const r = this.state.rotation;
    const target = this.target();
    const lines = [];
    const missing = r && !this.adminListActive() && !sameJson(r.live, target) ? ' (not on the server yet)' : '';
    if (target) {
      lines.push(`**Rotation:** ${this.rotationLabel()}${missing}:`, ...numbered(r.draw));
      if (target.kind === 'seed') lines.push('**After this seed round:**', ...numbered(target.entries));
    } else {
      lines.push(`**Rotation:** none right now, the default list applies${missing}.`);
    }
    if (r?.exclude) {
      const missing = this.excludedProblem || sameJson(r.liveExclude, r.exclude) ? '' : ' (not on the server yet)';
      lines.push(`**Excluded:** ${r.exclude.join(', ')}${missing}`);
    }
    if (this.excludedProblem) lines.push(`⚠️ ${this.excludedProblem}.`);
    const next = this.rotation && activeEntry(this.rotation, Date.now())?.next;
    if (next) lines.push(`**Next change:** ${next.day} ${next.from} → ${next.rotation ?? 'default list'}`);
    if (this.rotationError) {
      const [problem] = this.rotationError.split(':\n');
      const rest = this.rotation ? 'the last valid version is in use' : this.rotationSeen?.ready ? 'there is no valid version' : 'the rotation waits for the source';
      lines.push(`${problem}, ${rest}.`);
    }
    return lines;
  }

  // Follows the clock and the file. Runs every minute and after each round change, always in the queue.
  async rotationTick() {
    if (!this.options.rotationPath || !this.loaded || this.locked()) return; // vote running: nothing changes
    try {
      // not awaited: a dead source must not hold up the queue, the next tick sees the result
      this.ensureLayers().catch((err) => this.verbose(1, `Loading layers failed: ${err.message}`));
      const ready = await this.loadRotationFile();
      if (await this.catchUpRound()) {
        this.fixedLayer = await this.nextLayerFixed();
        if (ready) this.planRotation();
        if (ready && this.rotationNews) {
          this.rotationNews = false;
          await this.notify(`🔁 Rotation file loaded: ${this.rotationLabel() ?? 'no rotation right now, the default list applies'}.`);
        }
        await this.applyRotation();
      }
    } catch (err) {
      this.verbose(1, `Rotation failed: ${err.message}`);
    }
    if (JSON.stringify(this.state) !== this.stored) await this.saveSafe();
  }

  // Keeps this.rotation up to date with the file; an invalid file leaves the last valid version in force.
  // Returns false if nothing can be said yet because layers are missing; the list on the server stays then.
  async loadRotationFile() {
    const file = this.options.rotationPath;
    const r = (this.state.rotation ??= newRotationState());
    const text = await fs.promises.readFile(file, 'utf8').catch((err) => err);
    const seen = String(text);
    if (this.rotationSeen?.text === seen && this.rotationSeen.layers === this.layers) return this.rotationSeen.ready;

    const { config, errors, unsure } = this.checkRotation(text);
    let ready = true;
    if (config) {
      this.rotationNews ||= text !== r.raw || this.rotationError !== null;
      this.rotation = config;
      this.rotationError = null;
      r.raw = text;
    } else {
      const last = r.raw === null || r.raw === text ? null : this.checkRotation(r.raw);
      this.rotation = last?.config ?? null;
      ready = Boolean(this.rotation) || !(unsure || last?.unsure); // else: a version may be fine once the source is back
      const lines = [
        unsure ? '⚠️ Rotation file cannot be checked, a layer source is unreachable:' : '⚠️ Rotation file rejected:',
        ...errors.map((e) => `• ${e}`),
        this.rotation
          ? 'The last valid version stays in force.'
          : !ready
          ? this.target() && 'The list on the server stays for its vote, then the default list applies until the source is back.'
          : 'There is no valid version, the default list applies.'
      ];
      const report = lines.filter(Boolean).join('\n');
      if (report !== this.rotationError) {
        this.rotationError = report;
        await this.notify(report);
      }
    }
    this.rotationSeen = { text: seen, layers: this.layers, ready };
    return ready;
  }

  // Raw layer ID of the running round, also for mod layers SquadJS does not know. null = no answer.
  async currentLayerId() {
    const response = await this.server.rcon.execute('ShowCurrentMap').catch(() => '');
    return String(response ?? '').match(/^Current level is [^,]*, layer is ([^,]*)/)?.[1].trim() || null;
  }

  // After a SquadJS restart, or when NEW_GAME was missed (perhaps the round end too): finds out which round is running.
  // Returns false while the vote may still be running.
  async catchUpRound() {
    const { ended } = this.state.rotation;
    const start = this.server.matchStartTime?.getTime();
    const last = this.state.history?.[0];
    const known = this.roundKnown && !ended;
    if (known && !(start > last?.at + ROUND_TOLERANCE)) return true;
    if (ended && !(start > ended.at)) {
      if (!this.roundKnown) this.armLock(ended.at); // SquadJS restarted during the vote
      this.roundKnown = true;
      return false;
    }
    const layer = await this.currentLayerId();
    if (!layer) return !ended;
    if (known && layer === last.layer) return true; // the start time alone proves nothing, it comes from the play time
    this.recheck = true;
    this.roundStarted(layer, Number.isFinite(start) ? start : null);
    return true;
  }

  // Records the new round and moves on if the vote was on the rotation's list. When in doubt the step stays:
  // voting on a step twice is better than skipping one. at: match start, null = unknown. Changes only the state.
  roundStarted(layer, at) {
    this.roundKnown = true;
    const r = this.state.rotation;
    const history = (this.state.history ??= []);
    const { ended } = r;
    r.ended = null;
    const last = history[0];
    const same = last?.layer === layer && (at === null || Math.abs(last.at - at) <= ROUND_TOLERANCE);
    if (same && !ended) return; // the round we know already
    if (!same) { // else its events came late, catchUpRound() was faster
      history.unshift({ layer, map: this.layers.get(layer.toLowerCase())?.mapName ?? layer.split('_')[0], at: at ?? Date.now() });
      history.length = Math.min(history.length, HISTORY_MAX);
    }

    const isRunning = (name) => name.toLowerCase() === layer.toLowerCase();
    if (ended?.kind && !isRunning(ended.fixed ?? '') && r.live?.entries.some((entry) => isRunning(entry.split('|')[0]))) {
      if (ended.kind === 'seed') r.seedDraw = null; // not a step: the waiting one comes next
      else Object.assign(r, { step: this.stepAfterVote(), draw: null });
      r.posted = null;
    }
  }

  // The step behind the one that was voted on, also if the file was changed during the vote.
  // stepNth: a rotation can have the same step several times, then the n-th of them stays the n-th.
  // ponytail: wrong if one of them is added or removed before it in the same edit; keep the old steps to compare if that matters
  stepAfterVote() {
    const { name, step, steps, stepKey, stepNth = 0 } = this.state.rotation;
    const now = this.rotation?.rotations.get(name)?.steps;
    if (!now) return step + 1;
    const found = [...now.keys()].filter((i) => JSON.stringify(now[i]) === stepKey);
    if (found.length) return found[Math.min(stepNth, found.length - 1)] + 1;
    return now.length < steps ? step : step + 1; // removed: the next one took its place; else it was changed
  }

  // Works out the step and its list. Changes only the state.
  planRotation() {
    const r = this.state.rotation;
    const entry = this.rotation && activeEntry(this.rotation, Date.now());
    const key = entry?.key ?? null;
    if (r.entry !== key) {
      Object.assign(r, { entry: key, name: entry?.rotation ?? null, step: 0, draw: null, seedDraw: null, posted: null }); // an entry starts
    }
    const rotation = r.name === null ? null : this.rotation.rotations.get(r.name);
    r.exclude = rotation?.exclude.length ? rotation.exclude : null;
    if (!rotation) {
      r.draw = r.seedDraw = null;
      return;
    }
    r.steps = rotation.steps.length;
    if (r.step >= r.steps) r.step = 0; // after the last step, or the file got shorter
    // Rounds the lists were drawn without: new ones, and those played while the source with their map name was down.
    // All of them if noRepeat was changed.
    const newRules = !sameJson(r.noRepeat, rotation.noRepeat);
    r.noRepeat = rotation.noRepeat;
    const history = (this.state.history ??= []);
    const news = [];
    for (const [i, round] of history.entries()) {
      const map = this.layers.get(round.layer.toLowerCase())?.mapName ?? round.map;
      const { noRepeat } = rotation;
      if (newRules || !round.seen || map !== round.map) news.push([round, { map: noRepeat.map - i, layer: noRepeat.layer - i }]);
      Object.assign(round, { map, seen: true });
    }
    const allLoaded = this.sourceIndexes.size === this.sources.length;
    // drawn anew: the repeat block wins, and an update may have removed a layer or ruled it out
    const outdated = (draw) =>
      news.some(([round, noRepeat]) => hitsRepeat(draw, round, { index: this.layers, noRepeat })) ||
      (allLoaded && draw.some((layer) => !this.layers.get(layer.toLowerCase())?.pickable));
    if (rotation.steps[r.step].maps && r.draw && outdated(r.draw)) r.draw = null;
    if (rotation.afterSeed?.maps && r.seedDraw && outdated(r.seedDraw)) r.seedDraw = null;
    // a list is kept until it was voted on or its definition in the file changed
    const renew = (step, key, draw) => {
      const definition = JSON.stringify(step);
      if (r[draw] && r[key] === definition) return;
      r[key] = definition;
      r[draw] = drawStep(step, { index: this.layers, history, noRepeat: rotation.noRepeat });
    };
    renew(rotation.steps[r.step], 'stepKey', 'draw');
    r.stepNth = rotation.steps.slice(0, r.step).filter((step) => JSON.stringify(step) === r.stepKey).length;
    if (!rotation.afterSeed) r.seedDraw = null;
    else if (this.inSeedRound()) renew(rotation.afterSeed, 'seedKey', 'seedDraw');
  }

  // Does the rotation want something on the server that is not there yet (or was not looked at in this round)?
  rotationDue() {
    const r = this.state.rotation;
    if (this.state.list?.done) return true; // still has to be taken off the server
    if (!sameJson(r.liveExclude, r.exclude)) return true; // exclusions also apply to an admin's list
    if (this.adminListActive()) return false; // its vote comes first
    const target = this.target();
    return !sameJson(r.live, target) || Boolean(target && this.recheck);
  }

  // Puts the list on the server and announces it once it is there.
  async applyRotation() {
    const r = this.state.rotation;
    const target = this.target();
    if (this.rotationDue() && !this.retryTimer) await this.runSync();
    if (this.adminListActive()) return;
    if (!sameJson(r.live, target)) return;
    const paused = !target && !this.rotationSeen.ready;
    const posted = paused ? 'paused' : target && JSON.stringify(target);
    if (r.posted === posted) return;
    r.posted = posted;
    if (paused) await this.notify('⚠️ The rotation pauses, the default list applies until the layer source is back.');
    if (target) await this.notify([`🗳️ Next vote (${this.rotationLabel(target.kind)}):`, ...numbered(target.entries)].join('\n'));
  }

  // Remembers whose list the vote is on; roundStarted() decides with it.
  async rotationRoundEnded() {
    const r = this.options.rotationPath ? this.state.rotation : null;
    if (!r) return;
    // a list that is not the current one does not count: the current one was not up for vote.
    // An admin's list has changed r.live if it got to the server; if not, the vote is on the rotation's list.
    r.ended ??= { kind: sameJson(r.live, this.target()) ? r.live?.kind ?? null : null, fixed: this.fixedLayer, at: Date.now() };
    if (this.rotationDue()) {
      this.stopRetry(); // too late for this vote; the next round tries again
      if (this.failing === 'lists') this.failing = null;
    }
    await this.saveSafe();
  }

  async rotationNewGame(data) {
    if (!this.options.rotationPath || !this.state.rotation) return;
    this.recheck = true;
    try {
      const layer = data?.layerClassname ?? (await this.currentLayerId());
      if (!layer) return; // rotationTick() catches up
      const ready = await this.loadRotationFile(); // it may have changed during the vote
      this.roundStarted(layer, Date.now());
      if (ready) this.planRotation();
    } catch (err) {
      this.verbose(1, `Rotation failed: ${err.message}`);
    }
  }

  // rotationPath was cleared: give the operator's files back.
  async dropRotation() {
    Object.assign(this.state.rotation, { draw: null, seedDraw: null, exclude: null });
    if (this.locked()) { // vote running: sync() leaves the files alone
      this.retryTimer = setTimeout(() => this.enqueue(() => this.dropRotation()), RETRY_EVERY);
      return;
    }
    await this.runSync();
    if (this.retryTimer) return; // something is missing and tried again; the next start gets here again
    this.state.rotation = null;
    await this.saveSafe();
  }

  // ---- round change safety net ----

  async discard(reason) {
    const list = this.state.list;
    list.done = true;
    await this.saveSafe();
    const restored = await this.runSync();
    const fallback = this.fallback();
    await this.notify(
      `<@${list.setterId}> Your list for the next vote (${listText(list.entries)}) was discarded: ${reason}. ` +
        `${restored ? (this.target() ? fallback.active : 'The default list is active again.') : fallback.pending} Please set it again if needed.`
    );
  }

  armLock(roundEndedAt) {
    this.lockedUntil = roundEndedAt + LOCK_FOR;
    clearTimeout(this.lockTimer);
    this.lockTimer = setTimeout(() => this.enqueue(() => this.checkRoundOver()), Math.max(this.lockedUntil - Date.now(), 0));
  }

  // NEW_GAME can be missed (stalled log reader, map path the log regex does not match).
  // When the lock falls off, a newer match start means the next round is running: finish ours.
  // Until SquadJS reports that newer start, check again every RETRY_EVERY.
  async checkRoundOver() {
    clearTimeout(this.lockTimer);
    this.lockTimer = null;
    const list = this.state.list;
    if (!list?.roundEndedAt || list.done) return;
    if (this.server.matchStartTime?.getTime() > list.roundEndedAt) return this.finishRound();
    this.lockTimer = setTimeout(() => this.enqueue(() => this.checkRoundOver()), RETRY_EVERY);
  }

  onRoundEnded() {
    return this.enqueue(async () => {
      try {
        this.armLock(Date.now());
        await this.rotationRoundEnded();
        const list = this.state.list;
        if (!list || list.done || list.roundEndedAt) return;
        if (!sameRound(list, this.server.matchStartTime)) return await this.discard('it is from an earlier round');
        list.roundEndedAt = Date.now();
        if (!list.applied) {
          this.stopRetry(); // missed: the NEW_GAME message replaces the retry
          this.failing = null;
        }
        await this.saveSafe();
      } catch (err) {
        this.verbose(1, `ROUND_ENDED failed: ${err.message}`);
      }
    });
  }

  onNewGame(data) {
    return this.enqueue(async () => {
      this.lockedUntil = 0;
      clearTimeout(this.lockTimer);
      this.lockTimer = null;
      await this.rotationNewGame(data); // before finishRound(), so the end of an admin list writes the rotation's list right away
      try {
        await this.finishRound();
      } catch (err) {
        this.verbose(1, `NEW_GAME failed: ${err.message}`);
        if (this.state.list) {
          this.state.list.done = true; // fallback is always: restore the backup
          await this.runSync();
        }
      }
      await this.rotationTick();
    });
  }

  async finishRound() {
    const list = this.state.list;
    if (!list || list.done) return;
    if (!list.roundEndedAt) {
      return this.discard('a new round started without a vote (game server restart or map change by an admin)');
    }
    list.done = true;
    await this.saveSafe();
    const restored = await this.runSync();
    const fallback = this.fallback();
    if (list.applied) {
      const done = this.target() ? `🗳️ Vote done. ${fallback.active}` : '🗳️ Vote done, default list active again.';
      await this.notify(restored ? `${done} The next list can be set.` : `🗳️ Vote done. ${fallback.pending}`);
    } else {
      await this.notify(
        `<@${list.setterId}> Your list (${listText(list.entries)}) did not reach the server, ` +
          `the vote ran with ${fallback.name}. Please set it again.${restored ? '' : ` ${fallback.pending}`}`
      );
    }
  }

  async recover() {
    try {
      await this.db(() => this.model.sync()); // here, not in prepareToMount, so the retry also creates a missing table
      await this.loadState();
    } catch (err) {
      // Never run on an empty state: set/reset would overwrite the stored backup and list.
      this.verbose(1, `Loading state failed: ${err.message}`);
      this.stopRetry();
      this.retryTimer = setTimeout(() => this.enqueue(() => this.recover()), RETRY_EVERY);
      if (!this.loadFailed) {
        this.loadFailed = true;
        await this.notify(`${NOT_LOADED_TEXT} Error: ${err.message}`);
      }
      return;
    }
    this.stopRetry();
    this.loaded = true;
    if (this.loadFailed) {
      this.loadFailed = false;
      await this.notify('✅ State loaded from the database, `/nextvote` is unlocked.');
    }
    if (this.state.rotation && !this.options.rotationPath) await this.dropRotation();
    const list = this.state.list;
    if (!list) return this.initialBackup();
    if (list.done) return void (await this.runSync());
    if (list.roundEndedAt) {
      const start = this.server.matchStartTime?.getTime();
      if (start && start > list.roundEndedAt) return this.finishRound(); // new match already running
      this.armLock(list.roundEndedAt);
      return;
    }
    if (!sameRound(list, this.server.matchStartTime)) {
      return this.discard('SquadJS was offline across a round end');
    }
    if (await this.runSync()) await this.notify(`♻️ Restored after restart: ${listText(list.entries)}`);
  }

  async initialBackup() {
    let taken = false;
    for (const f of this.files()) {
      if (f.exclusions) continue; // sync() takes care of it
      const current = await this.readFile(f).catch((err) => err);
      const had = Boolean(this.state[f.key]);
      if (this.absent(f, current)) {
        taken ||= had; // a deleted optional file dropped its backup
        continue;
      }
      if (Buffer.isBuffer(current) && !isMarked(current) && this.takeBackup(f, current)) {
        taken = true;
      } else if (!this.state[f.key]) {
        await this.notify(
          `⚠️ No backup of ${f.name}, \`/nextvote set\` is locked. ${noBackupReason(current, this.fileWhere(f), f.name)}`
        );
      }
    }
    if (taken) await this.saveSafe();
  }
}
