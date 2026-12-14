import fs from 'node:fs';
import { Readable, Writable } from 'node:stream';

import Sequelize from 'sequelize';
import { Events, MessageFlags } from 'discord.js';

import DiscordBasePlugin from './discord-base-plugin.js';

const { DataTypes } = Sequelize;

export const MARKER = '// MapVoteNext: written by SquadJS plugin, restored after the next vote';

const ROUND_TOLERANCE = 5 * 60e3; // matchStartTime = now - PLAYTIME jitters per poll
const STALE_AFTER = 2.5 * 3600e3;
const LOCK_FOR = 10 * 60e3; // vote lock falls off by itself if NEW_GAME is missed
const RETRY_EVERY = 60e3;
const RELOAD = 'AdminReloadServerConfig';
const DB_BUSY = /SQLITE_BUSY|database is locked|lock wait timeout|deadlock/i;
const LOCKED_TEXT =
  '⏳ Vote läuft gerade: `/nextvote set` ist bis zum Start der nächsten Runde gesperrt. `/nextvote reset` geht weiterhin.';
const NOT_LOADED_TEXT =
  '⚠️ Der Zustand konnte nicht aus der Datenbank geladen werden. `/nextvote set` und `reset` sind gesperrt, bis das klappt (neuer Versuch alle 60 s).';
const FIXED_WARNING =
  '⚠️ Ein Admin hat den nächsten Layer fest gesetzt (AdminSetNextLayer). Der Vote findet dann womöglich nicht statt.';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const listText = (entries) => entries.map((e) => `\`${e}\``).join(', ');
const RESTORE_PENDING = '⚠️ Die Standardliste konnte noch nicht zurückgesetzt werden, neuer Versuch alle 60 s.';

// Discord rejects messages over 2000 characters.
function clipLines(lines, max = 2000) {
  let text = '';
  for (const [i, line] of lines.entries()) {
    const more = `\n… und ${lines.length - i} weitere`;
    if (text.length + line.length + 1 + more.length > max) return text + more;
    text += (i ? '\n' : '') + line;
  }
  return text;
}

// sources: one array of layers.json `Maps` entries per source, in priority order.
export function buildLayerIndex(sources) {
  const index = new Map();
  for (const layers of sources) {
    for (const layer of layers) {
      const rawName = layer?.rawName || layer?.Name;
      if (typeof rawName !== 'string' || index.has(rawName.toLowerCase())) continue;
      const teams = { 1: [], 2: [] };
      for (const faction of Array.isArray(layer.factions) ? layer.factions : []) {
        if (typeof faction?.factionId !== 'string' || !Array.isArray(faction.availableOnTeams)) continue;
        for (const team of faction.availableOnTeams) {
          if (teams[team] && !teams[team].includes(faction.factionId)) teams[team].push(faction.factionId);
        }
      }
      index.set(rawName.toLowerCase(), { rawName, teams });
    }
  }
  return index;
}

const findFaction = (layer, team, id) => layer.teams[team].find((f) => f.toLowerCase() === id.toLowerCase());

export function validateEntries(raw, index) {
  const entries = [];
  const errors = [];
  const seen = new Set();
  for (const input of raw) {
    const parts = input.split('|').map((part) => part.trim());
    if (parts.length !== 1 && parts.length !== 3) {
      errors.push(`${input}: Format ist Layer oder Layer|FraktionTeam1|FraktionTeam2`);
      continue;
    }
    const layer = index.get(parts[0].toLowerCase());
    if (!layer) {
      errors.push(`${input}: Layer unbekannt`);
      continue;
    }
    let entry = layer.rawName;
    if (parts.length === 3) {
      const f1 = findFaction(layer, 1, parts[1]);
      const f2 = findFaction(layer, 2, parts[2]);
      if (!f1 || !f2) {
        const [team, id] = !f1 ? [1, parts[1]] : [2, parts[2]];
        errors.push(`${input}: ${id} gibt es auf Team ${team} nicht (Team ${team}: ${layer.teams[team].join(', ')})`);
        continue;
      }
      entry = `${entry}|${f1}|${f2}`;
    }
    if (seen.has(entry.toLowerCase())) {
      errors.push(`${input}: doppelt`);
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

export function isMarked(buf) {
  return buf != null && String(buf).startsWith(MARKER);
}

// Why a read of LayerVoting.cfg (Buffer, null = missing, Error = read failed) cannot become the backup.
export function noBackupReason(read, file) {
  const fix = 'Bitte die normale LayerVoting.cfg des Servers von Hand wieder hochladen.';
  if (read instanceof Error) return `LayerVoting.cfg (${file}) konnte nicht gelesen werden: ${read.message}`;
  if (read == null) return `LayerVoting.cfg gibt es unter ${file} nicht. Pfad in \`layerVotingPath\` prüfen oder die Datei hochladen.`;
  if (isMarked(read)) {
    return (
      'LayerVoting.cfg enthält noch eine Liste, die das Plugin selbst geschrieben hat (erste Zeile beginnt mit ' +
      '`// MapVoteNext`). Die ursprüngliche Liste des Servers ist nicht mehr gesichert, z. B. weil der ' +
      `Datenbank-Eintrag des Plugins verloren ging. ${fix}`
    );
  }
  return `LayerVoting.cfg ist leer oder nur teilweise geschrieben (abgebrochener Schreibvorgang). ${fix}`;
}

export function sameRound(list, matchStartTime, now = Date.now()) {
  const start = matchStartTime?.getTime(); // Invalid Date (no PLAYTIME) counts as unknown
  if (list.matchStart && Number.isFinite(start)) return Math.abs(start - list.matchStart) <= ROUND_TOLERANCE;
  return now - list.setAt <= STALE_AFTER;
}

export function suggest(value, index) {
  const parts = String(value ?? '').split('|').map((part) => part.trim());
  const typed = parts.pop().toLowerCase();
  if (parts.length === 0) {
    const out = [];
    for (const { rawName } of index.values()) {
      if (rawName.toLowerCase().includes(typed)) out.push({ name: rawName, value: rawName });
      if (out.length === 25) break;
    }
    return out;
  }
  const layer = index.get(parts[0].toLowerCase());
  if (!layer || parts.length > 2) return [];
  const prefix = [layer.rawName];
  if (parts.length === 2) {
    const f1 = findFaction(layer, 1, parts[1]);
    if (!f1) return [];
    prefix.push(f1);
  }
  return layer.teams[parts.length]
    .filter((f) => f.toLowerCase().includes(typed))
    .slice(0, 25)
    .map((f) => ({ name: [...prefix, f].join('|'), value: [...prefix, f].join('|') }));
}

export default class MapVoteNext extends DiscordBasePlugin {
  static get description() {
    return 'Admins legen per Discord-Slash-Befehl die Layer für den nächsten Map-Vote fest (LayerVoting.cfg).';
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
        description: 'Sequelize-Connector für den Plugin-Zustand.',
        default: 'sqlite'
      },
      channelID: {
        required: true,
        description: 'Discord-Kanal für /nextvote und Meldungen.',
        default: '',
        example: '667741905228136459'
      },
      adminRoleIDs: {
        required: true,
        description: 'Discord-Rollen, die /nextvote nutzen dürfen.',
        default: [],
        example: ['667741905228136459']
      },
      layerVotingPath: {
        required: true,
        description:
          'Pfad zur LayerVoting.cfg, wie ihn der logReaderMode-Transport sieht (lokal bzw. auf dem SFTP/FTP-Server).',
        default: '',
        example: '/SquadGame/ServerConfig/LayerVoting.cfg'
      },
      layerSources: {
        required: false,
        description: 'URLs zu layers.json-Dateien (SquadLayerList-Format). Bei gleichem rawName gewinnt die erste.',
        default: ['https://raw.githubusercontent.com/fantinodavide/SquadLayerList/main/layers.json']
      },
      layerCount: {
        required: false,
        description: 'Anzahl der Layer-Felder in /nextvote set (1–25).',
        default: 6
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
    this.layers = new Map();
    this.queue = Promise.resolve();
    this.lockedUntil = 0;
    this.retryTimer = null;
    this.failing = false;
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
    try {
      await this.db(() => this.model.sync());
    } catch (err) {
      this.verbose(1, `Database sync failed: ${err.message}`);
    }
    await this.loadLayers().catch((err) => this.verbose(1, `Loading layers failed: ${err.message}`));
    const client = this.options.discordClient;
    const register = () =>
      this.registerCommand().catch((err) => this.verbose(1, `Registering /nextvote failed: ${err.message}`));
    if (client.isReady()) await register();
    else client.once(Events.ClientReady, register);
  }

  async mount() {
    this.server.on('ROUND_ENDED', this.onRoundEnded);
    this.server.on('NEW_GAME', this.onNewGame);
    this.options.discordClient.on(Events.InteractionCreate, this.onInteraction);
    await this.enqueue(() => this.recover()).catch((err) => this.verbose(1, `Recovery failed: ${err.message}`));
  }

  async unmount() {
    this.server.removeListener('ROUND_ENDED', this.onRoundEnded);
    this.server.removeListener('NEW_GAME', this.onNewGame);
    this.options.discordClient.removeListener(Events.InteractionCreate, this.onInteraction);
    this.stopRetry();
    clearTimeout(this.lockTimer);
    this.lockTimer = null;
  }

  // ---- layer source ----

  async loadLayers() {
    this.layersTriedAt = Date.now();
    const sources = [];
    for (const url of [].concat(this.options.layerSources ?? [])) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(15e3) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        const maps = json?.Maps ?? json;
        if (!Array.isArray(maps)) throw new Error('no Maps array');
        sources.push(maps);
      } catch (err) {
        this.verbose(1, `Layer source ${url} failed: ${err.message}`);
      }
    }
    this.layers = buildLayerIndex(sources);
    this.verbose(1, `${this.layers.size} layers loaded.`);
  }

  async ensureLayers() {
    if (this.layers.size === 0 && Date.now() - this.layersTriedAt > 60e3) await this.loadLayers();
  }

  // ---- Discord ----

  async registerCommand() {
    if (!this.channel) throw new Error(`channel ${this.options.channelID} not found`);
    const count = Math.min(Math.max(Number(this.options.layerCount) || 6, 1), 25);
    const layerOptions = Array.from({ length: count }, (_, i) => ({
      type: 3, // STRING
      name: `layer${i + 1}`,
      description: `Layer ${i + 1}: Layer oder Layer|FraktionTeam1|FraktionTeam2`,
      required: true,
      autocomplete: true
    }));
    await this.options.discordClient.application.commands.create(
      {
        name: 'nextvote',
        description: 'Layer für den nächsten Map-Vote',
        options: [
          { type: 1, name: 'set', description: 'Layer für den nächsten Vote setzen', options: layerOptions },
          { type: 1, name: 'status', description: 'Aktuellen Stand anzeigen' },
          { type: 1, name: 'reset', description: 'Admin-Liste verwerfen, Standardliste zurück' }
        ]
      },
      this.channel.guildId
    );
  }

  isAdmin(member) {
    const roles = member?.roles;
    const ids = Array.isArray(roles) ? roles : [...(roles?.cache?.keys() ?? [])];
    return ids.some((id) => this.options.adminRoleIDs.includes(id));
  }

  async onInteraction(interaction) {
    try {
      // Several SquadJS instances may share one bot: the channel decides who answers.
      if (interaction.commandName !== 'nextvote' || interaction.channelId !== this.options.channelID) return;
      if (interaction.isAutocomplete()) {
        this.ensureLayers().catch(() => {}); // never wait: Discord gives 3 s
        const choices = this.isAdmin(interaction.member) ? suggest(interaction.options.getFocused(), this.layers) : [];
        await interaction.respond(choices);
        return;
      }
      if (!interaction.isChatInputCommand()) return;
      if (!this.isAdmin(interaction.member)) {
        await interaction.reply({ content: '⛔ Keine Berechtigung für /nextvote.', flags: MessageFlags.Ephemeral });
        return;
      }
      const sub = interaction.options.getSubcommand();
      if (!this.loaded && sub !== 'status') {
        await interaction.reply({ content: NOT_LOADED_TEXT, flags: MessageFlags.Ephemeral });
        return;
      }
      if (sub === 'set') await this.cmdSet(interaction);
      else if (sub === 'status') await this.cmdStatus(interaction);
      else if (sub === 'reset') await this.cmdReset(interaction);
    } catch (err) {
      this.verbose(1, `/nextvote failed: ${err.message}`);
    }
  }

  async cmdSet(interaction) {
    if (this.locked()) {
      await interaction.reply({ content: LOCKED_TEXT, flags: MessageFlags.Ephemeral });
      return;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    await this.ensureLayers();
    if (this.layers.size === 0) {
      await interaction.editReply('⚠️ Layer-Quelle nicht erreichbar, nichts gesetzt. Bitte in einer Minute erneut versuchen.');
      return;
    }
    const raw = [];
    for (let i = 1; i <= 25; i++) {
      const value = interaction.options.getString(`layer${i}`);
      if (value) raw.push(value);
    }
    const { entries, errors } = validateEntries(raw, this.layers);
    if (errors.length || !entries.length) {
      await interaction.editReply(clipLines(['❌ Nichts gesetzt:', ...(errors.length ? errors.map((e) => `• ${e}`) : ['• keine Layer angegeben'])]));
      return;
    }
    await interaction.editReply(await this.enqueue(() => this.applySet(entries, interaction)));
  }

  // Runs in the queue. Returns the private answer; success also goes to the channel.
  async applySet(entries, interaction) {
    if (this.locked()) return LOCKED_TEXT;
    if (!this.state.list || this.state.list.done) {
      // take the server's current list as backup right before we overwrite it
      const current = await this.readFile().catch((err) => err);
      const taken = Buffer.isBuffer(current) && !isMarked(current) && this.takeBackup(current);
      if (!taken && !this.state.backup) {
        return `❌ Nichts gesetzt, keine Sicherung der LayerVoting.cfg. ${noBackupReason(current, this.options.layerVotingPath)}`;
      }
    }
    if (!this.state.backup) return '❌ Nichts gesetzt, keine Sicherung der LayerVoting.cfg vorhanden.';
    try {
      await this.server.updateServerInformation(); // fresh matchStartTime for the round fingerprint
    } catch {}
    const setterName = interaction.member?.displayName ?? interaction.user.username;
    const previous = this.state.list;
    this.state.list = {
      entries,
      setterId: interaction.user.id,
      setterName,
      setAt: Date.now(),
      matchStart: Number.isFinite(this.server.matchStartTime?.getTime()) ? this.server.matchStartTime.getTime() : null,
      applied: false,
      roundEndedAt: null
    };
    try {
      await this.save(); // DB first, then file
    } catch (err) {
      this.state.list = previous;
      return `❌ Speichern fehlgeschlagen (${err.message}), nichts gesetzt.`;
    }
    const ok = await this.runSync();
    const lines = [
      `🗳️ **Nächster Vote**, gesetzt von ${setterName}:`,
      ...entries.map((e, i) => `${i + 1}. \`${e}\``),
      ok ? '✅ Auf dem Server aktiv.' : '⚠️ Noch nicht auf dem Server, neuer Versuch alle 60 s.'
    ];
    if (this.server.nextLayerToBeVoted === false) lines.push(FIXED_WARNING);
    await this.notify(lines.join('\n'));
    return 'Gesetzt.';
  }

  async cmdStatus(interaction) {
    const { list, backup } = this.state;
    const ts = (ms, style = 'R') => `<t:${Math.floor(ms / 1000)}:${style}>`;
    const lines = [this.locked() ? `**Phase:** Vote läuft (Sperre bis ${ts(this.lockedUntil, 't')})` : '**Phase:** Runde läuft'];
    if (!this.loaded) lines.unshift(NOT_LOADED_TEXT);
    if (!list) {
      lines.push('**Admin-Liste:** keine, der Vote nutzt die Standardliste.');
    } else {
      const phase = list.done
        ? 'wird zurückgesetzt'
        : list.roundEndedAt
        ? list.applied
          ? 'verbraucht'
          : 'verpasst'
        : list.applied
        ? 'aktiv, auf dem Server'
        : 'aktiv, noch nicht auf dem Server';
      lines.push(`**Admin-Liste** (${phase}) von ${list.setterName}, ${ts(list.setAt)}:`);
      lines.push(...list.entries.map((e, i) => `${i + 1}. \`${e}\``));
    }
    lines.push(backup ? `**Sicherung:** vorhanden, Stand ${ts(backup.at)}` : '**Sicherung:** keine Sicherung vorhanden');
    if (this.lastSync) {
      lines.push(`**Letzter Abgleich:** ${this.lastSync.ok ? 'ok' : `fehlgeschlagen (${this.lastSync.error})`}, ${ts(this.lastSync.at)}`);
    }
    if (this.server.nextLayerToBeVoted === false) lines.push(FIXED_WARNING);
    await interaction.reply({ content: clipLines(lines) });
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
        await this.restoreFile(); // no list: still put back a stray plugin file
        await this.saveSafe();
        return null;
      } catch (err) {
        return err.message;
      }
    });
    if (error) {
      await interaction.editReply(`⚠️ Zurücksetzen fehlgeschlagen: ${error}`);
      return;
    }
    await interaction.editReply('Zurückgesetzt.');
    const name = interaction.member?.displayName ?? interaction.user.username;
    await this.notify(`↩️ ${name} hat die Admin-Liste zurückgesetzt. Die Standardliste ist aktiv.`);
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
  }

  async save() {
    const data = JSON.stringify(this.state);
    await this.db(() => this.model.upsert({ server: this.serverKey, data }));
  }

  async saveSafe() {
    try {
      await this.save();
    } catch (err) {
      this.verbose(1, `Saving state failed: ${err.message}`);
    }
  }

  async notify(text) {
    try {
      await this.sendDiscordMessage(clipLines(text.split('\n')));
    } catch (err) {
      this.verbose(1, `Discord message failed: ${err.message}`);
    }
  }

  locked() {
    return Date.now() < this.lockedUntil;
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

  readFile() {
    const file = this.options.layerVotingPath;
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
  async writeFile(buf) {
    const file = this.options.layerVotingPath;
    await this.transport({
      sftp: (c) => c.put(buf, file),
      ftp: (c) => c.uploadFrom(Readable.from([buf]), file),
      fs: () => fs.promises.writeFile(file, buf)
    });
    const written = await this.readFile();
    if (!written || !written.equals(buf)) {
      throw new Error(`LayerVoting.cfg nicht vollständig geschrieben (${written?.length ?? 0} von ${buf.length} Bytes)`);
    }
  }

  async reload() {
    const response = await this.server.rcon.execute(RELOAD);
    this.verbose(2, `${RELOAD}: ${response}`);
  }

  // ---- backup and sync ----

  backupBuf() {
    return this.state.backup ? Buffer.from(this.state.backup.b64, 'base64') : null;
  }

  // Writes truncate first, so a failed write leaves an empty file or a cut-off copy of what we were writing.
  // ponytail: prefix check instead of temp file + rename; SFTP/FTP rename-over semantics differ per host.
  looksTruncated(buf) {
    const text = buf.toString();
    const backup = this.backupBuf();
    return (
      !text.trim() ||
      MARKER.startsWith(text) ||
      Boolean(backup && buf.length < backup.length && buf.equals(backup.subarray(0, buf.length)))
    );
  }

  // Every unmarked file we read is the server's real list and becomes the backup, unless it is a failed write.
  takeBackup(buf) {
    if (this.looksTruncated(buf)) return false;
    if (!this.state.backup || !buf.equals(this.backupBuf())) {
      this.state.backup = { b64: buf.toString('base64'), at: Date.now() };
    }
    return true;
  }

  async sync() {
    const list = this.state.list;
    if (!list) return;
    if (list.done) {
      await this.restoreFile(); // file first, then DB
      this.state.list = null;
      await this.saveSafe();
      return;
    }
    if (list.roundEndedAt) return; // vote running: wait for NEW_GAME
    const current = await this.readFile();
    if (current && !isMarked(current)) this.takeBackup(current);
    const wanted = renderList(list.entries, this.backupBuf());
    const write = !current || !current.equals(wanted);
    if (write) {
      try {
        await this.writeFile(wanted);
      } catch (err) {
        // Put the previous file back so the server never votes on a half-written list; no reload either way.
        const previous = current && !this.looksTruncated(current) ? current : this.backupBuf();
        if (previous) await this.writeFile(previous).catch(() => {});
        throw err;
      }
    }
    if (write || !list.applied) {
      await this.reload();
      list.applied = true;
    }
    await this.saveSafe();
  }

  async restoreFile() {
    const current = await this.readFile();
    if (current && !isMarked(current) && this.takeBackup(current)) return;
    const backup = this.backupBuf();
    if (!backup) throw new Error('keine Sicherung vorhanden, LayerVoting.cfg bleibt, wie sie ist');
    await this.writeFile(backup);
    await this.reload();
  }

  stopRetry() {
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  async runSync() {
    this.stopRetry();
    try {
      await this.sync();
      this.lastSync = { ok: true, at: Date.now() };
      if (this.failing) {
        this.failing = false;
        await this.notify('✅ Abgleich der LayerVoting.cfg wieder erfolgreich.');
      }
      return true;
    } catch (err) {
      this.lastSync = { ok: false, at: Date.now(), error: err.message };
      this.verbose(1, `Sync failed: ${err.message}`);
      this.retryTimer = setTimeout(() => this.enqueue(() => this.runSync()), RETRY_EVERY);
      if (!this.failing) {
        this.failing = true;
        await this.notify(`⚠️ Abgleich der LayerVoting.cfg fehlgeschlagen: ${err.message}. Neuer Versuch alle 60 s.`);
      }
      return false;
    }
  }

  // ---- round change safety net ----

  async discard(reason) {
    const list = this.state.list;
    list.done = true;
    await this.saveSafe();
    const restored = await this.runSync();
    await this.notify(
      `<@${list.setterId}> Deine Liste für den nächsten Vote (${listText(list.entries)}) wurde verworfen: ${reason}. ` +
        `${restored ? 'Die Standardliste ist wieder aktiv.' : RESTORE_PENDING} Bitte bei Bedarf neu setzen.`
    );
  }

  armLock(roundEndedAt) {
    this.lockedUntil = roundEndedAt + LOCK_FOR;
    clearTimeout(this.lockTimer);
    this.lockTimer = setTimeout(() => this.enqueue(() => this.checkRoundOver()), Math.max(this.lockedUntil - Date.now(), 0));
  }

  // NEW_GAME can be missed (stalled log reader, map path the log regex does not match).
  // When the lock falls off, a newer match start means the next round is running: finish ours.
  async checkRoundOver() {
    clearTimeout(this.lockTimer);
    this.lockTimer = null;
    const list = this.state.list;
    const start = this.server.matchStartTime?.getTime();
    if (list?.roundEndedAt && !list.done && start > list.roundEndedAt) await this.finishRound();
  }

  onRoundEnded() {
    return this.enqueue(async () => {
      try {
        this.armLock(Date.now());
        const list = this.state.list;
        if (!list || list.done || list.roundEndedAt) return;
        if (!sameRound(list, this.server.matchStartTime)) return await this.discard('sie stammt aus einer früheren Runde');
        list.roundEndedAt = Date.now();
        if (!list.applied) {
          this.stopRetry(); // missed: the NEW_GAME message replaces the retry
          this.failing = false;
        }
        await this.saveSafe();
      } catch (err) {
        this.verbose(1, `ROUND_ENDED failed: ${err.message}`);
      }
    });
  }

  onNewGame() {
    return this.enqueue(async () => {
      this.lockedUntil = 0;
      clearTimeout(this.lockTimer);
      this.lockTimer = null;
      try {
        await this.finishRound();
      } catch (err) {
        this.verbose(1, `NEW_GAME failed: ${err.message}`);
        if (this.state.list) {
          this.state.list.done = true; // fallback is always: restore the backup
          await this.runSync();
        }
      }
    });
  }

  async finishRound() {
    const list = this.state.list;
    if (!list || list.done) return;
    if (!list.roundEndedAt) {
      return this.discard('eine neue Runde ist ohne Vote gestartet (Gameserver-Neustart oder Mapwechsel durch einen Admin)');
    }
    list.done = true;
    await this.saveSafe();
    const restored = await this.runSync();
    if (list.applied) {
      await this.notify(
        restored
          ? '🗳️ Vote gelaufen, Standardliste wieder aktiv. Die nächste Liste kann gesetzt werden.'
          : `🗳️ Vote gelaufen. ${RESTORE_PENDING}`
      );
    } else {
      await this.notify(
        `<@${list.setterId}> Deine Liste (${listText(list.entries)}) ist nicht beim Server angekommen, ` +
          `der Vote lief mit der Standardliste. Bitte neu setzen.${restored ? '' : ` ${RESTORE_PENDING}`}`
      );
    }
  }

  async recover() {
    try {
      await this.loadState();
    } catch (err) {
      // Never run on an empty state: set/reset would overwrite the stored backup and list.
      this.verbose(1, `Loading state failed: ${err.message}`);
      this.stopRetry();
      this.retryTimer = setTimeout(() => this.enqueue(() => this.recover()), RETRY_EVERY);
      if (!this.loadFailed) {
        this.loadFailed = true;
        await this.notify(`${NOT_LOADED_TEXT} Fehler: ${err.message}`);
      }
      return;
    }
    this.stopRetry();
    this.loaded = true;
    if (this.loadFailed) {
      this.loadFailed = false;
      await this.notify('✅ Zustand aus der Datenbank geladen, `/nextvote` ist wieder frei.');
    }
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
      return this.discard('SquadJS war über ein Rundenende hinweg offline');
    }
    if (await this.runSync()) await this.notify(`♻️ Nach Neustart wiederhergestellt: ${listText(list.entries)}`);
  }

  async initialBackup() {
    const current = await this.readFile();
    if (current && !isMarked(current) && this.takeBackup(current)) {
      await this.saveSafe();
    } else if (!this.state.backup) {
      await this.notify(
        `⚠️ Keine Sicherung der LayerVoting.cfg, \`/nextvote set\` ist gesperrt. ${noBackupReason(current, this.options.layerVotingPath)}`
      );
    }
  }
}
