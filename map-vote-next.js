import Sequelize from 'sequelize';
import { Events } from 'discord.js';

import DiscordBasePlugin from './discord-base-plugin.js';

const { DataTypes } = Sequelize;

export const MARKER = '// MapVoteNext: written by SquadJS plugin, restored after the next vote';

const ROUND_TOLERANCE = 5 * 60e3; // matchStartTime = now - PLAYTIME jitters per poll
const STALE_AFTER = 2.5 * 3600e3;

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
}
