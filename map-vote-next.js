import fs from 'node:fs';
import { Readable, Writable } from 'node:stream';

import Sequelize from 'sequelize';
import { Events } from 'discord.js';

import DiscordBasePlugin from './discord-base-plugin.js';

const { DataTypes } = Sequelize;

export const MARKER = '// MapVoteNext: written by SquadJS plugin, restored after the next vote';

const ROUND_TOLERANCE = 5 * 60e3; // matchStartTime = now - PLAYTIME jitters per poll
const STALE_AFTER = 2.5 * 3600e3;
const LOCK_FOR = 10 * 60e3; // vote lock falls off by itself if NEW_GAME is missed
const RETRY_EVERY = 60e3;
const RELOAD = 'AdminReloadServerConfig';
const DB_BUSY = /SQLITE_BUSY|database is locked|lock wait timeout|deadlock/i;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const listText = (entries) => entries.map((e) => `\`${e}\``).join(', ');

// sources: one array of layers.json `Maps` entries per source, in priority order.
export function buildLayerIndex(sources) {
  const index = new Map();
  for (const layers of sources) {
    for (const layer of layers) {
      const rawName = layer?.rawName || layer?.Name;
      if (!rawName || index.has(rawName.toLowerCase())) continue;
      const teams = { 1: [], 2: [] };
      for (const faction of layer.factions || []) {
        for (const team of faction.availableOnTeams || []) {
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
    const parts = input.trim().split('|');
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
        errors.push(`${input}: ${!f1 ? `${parts[1]} gibt es auf Team 1` : `${parts[2]} gibt es auf Team 2`} nicht (Team 1: ${layer.teams[1].join(', ')}; Team 2: ${layer.teams[2].join(', ')})`);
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

export function sameRound(list, matchStartTime, now = Date.now()) {
  if (list.matchStart && matchStartTime) return Math.abs(matchStartTime.getTime() - list.matchStart) <= ROUND_TOLERANCE;
  return now - list.setAt <= STALE_AFTER;
}

export function suggest(value, index) {
  const parts = String(value ?? '').split('|');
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
    // ponytail: one JSON row per server; no history needed (spec 5.5)
    this.model = this.options.database.define(
      'MapVoteNext_State',
      { server: { type: DataTypes.INTEGER, primaryKey: true }, data: { type: DataTypes.TEXT } },
      { timestamps: false }
    );
    this.state = { backup: null, list: null };
    this.layers = new Map();
    this.queue = Promise.resolve();
    this.lockedUntil = 0;
    this.retryTimer = null;
    this.failing = false;
    this.lastSync = null;

    this.onRoundEnded = this.onRoundEnded.bind(this);
    this.onNewGame = this.onNewGame.bind(this);
  }

  async prepareToMount() {
    await super.prepareToMount();
    try {
      await this.db(() => this.model.sync());
    } catch (err) {
      this.verbose(1, `Database sync failed: ${err.message}`);
    }
  }

  async mount() {
    this.server.on('ROUND_ENDED', this.onRoundEnded);
    this.server.on('NEW_GAME', this.onNewGame);
    await this.enqueue(() => this.recover()).catch((err) => this.verbose(1, `Recovery failed: ${err.message}`));
  }

  async unmount() {
    this.server.removeListener('ROUND_ENDED', this.onRoundEnded);
    this.server.removeListener('NEW_GAME', this.onNewGame);
    this.stopRetry();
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
    const row = await this.db(() => this.model.findByPk(this.server.options.id));
    if (row?.data) this.state = { backup: null, list: null, ...JSON.parse(row.data) };
  }

  async save() {
    const data = JSON.stringify(this.state);
    await this.db(() => this.model.upsert({ server: this.server.options.id, data }));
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
      await this.sendDiscordMessage(text);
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
        await client.connect(this.server.options.sftp);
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

  writeFile(buf) {
    const file = this.options.layerVotingPath;
    return this.transport({
      sftp: (c) => c.put(buf, file),
      ftp: (c) => c.uploadFrom(Readable.from([buf]), file),
      fs: () => fs.promises.writeFile(file, buf)
    });
  }

  async reload() {
    const response = await this.server.rcon.execute(RELOAD);
    this.verbose(2, `${RELOAD}: ${response}`);
  }

  // ---- backup and sync (spec 5.2, 5.3) ----

  backupBuf() {
    return this.state.backup ? Buffer.from(this.state.backup.b64, 'base64') : null;
  }

  // Every unmarked file we read is the server's real list and becomes the backup.
  takeBackup(buf) {
    if (!this.state.backup || !buf.equals(this.backupBuf())) {
      this.state.backup = { b64: buf.toString('base64'), at: Date.now() };
    }
  }

  async sync() {
    const list = this.state.list;
    if (!list) return;
    if (list.done) {
      await this.restoreFile(); // file first, then DB (spec 5.9)
      this.state.list = null;
      await this.saveSafe();
      return;
    }
    if (list.roundEndedAt) return; // vote running: wait for NEW_GAME
    const current = await this.readFile();
    if (current && !isMarked(current)) this.takeBackup(current);
    const wanted = renderList(list.entries, this.backupBuf());
    const write = !current || !current.equals(wanted);
    if (write) await this.writeFile(wanted);
    if (write || !list.applied) {
      await this.reload();
      list.applied = true;
    }
    await this.saveSafe();
  }

  async restoreFile() {
    const current = await this.readFile();
    if (current && !isMarked(current)) return this.takeBackup(current);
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

  // ---- round change safety net (spec 5.4, 5.8, 5.9) ----

  async discard(reason) {
    const list = this.state.list;
    list.done = true;
    await this.saveSafe();
    await this.notify(
      `<@${list.setterId}> Deine Liste für den nächsten Vote (${listText(list.entries)}) wurde verworfen: ${reason}. ` +
        'Die Standardliste ist wieder aktiv. Bitte bei Bedarf neu setzen.'
    );
    await this.runSync();
  }

  onRoundEnded() {
    return this.enqueue(async () => {
      try {
        this.lockedUntil = Date.now() + LOCK_FOR;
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
    await this.notify(
      list.applied
        ? '🗳️ Vote gelaufen, Standardliste wieder aktiv. Die nächste Liste kann gesetzt werden.'
        : `<@${list.setterId}> Deine Liste (${listText(list.entries)}) ist nicht beim Server angekommen, ` +
            'der Vote lief mit der Standardliste. Bitte neu setzen.'
    );
    await this.runSync();
  }

  async recover() {
    await this.loadState();
    const list = this.state.list;
    if (!list) return this.initialBackup();
    if (list.done) return void (await this.runSync());
    if (list.roundEndedAt) {
      const start = this.server.matchStartTime?.getTime();
      if (start && start > list.roundEndedAt) return this.finishRound(); // new match already running
      this.lockedUntil = list.roundEndedAt + LOCK_FOR;
      return;
    }
    if (!sameRound(list, this.server.matchStartTime)) {
      return this.discard('SquadJS war über ein Rundenende hinweg offline');
    }
    if (await this.runSync()) await this.notify(`♻️ Nach Neustart wiederhergestellt: ${listText(list.entries)}`);
  }

  async initialBackup() {
    const current = await this.readFile();
    if (current && !isMarked(current)) {
      this.takeBackup(current);
      await this.saveSafe();
    } else if (!this.state.backup) {
      await this.notify(
        '⚠️ LayerVoting.cfg fehlt oder stammt vom Plugin, und es gibt keine Sicherung. ' +
          '`/nextvote set` ist gesperrt, bis eine normale LayerVoting.cfg auf dem Server liegt.'
      );
    }
  }
}
