// Rotation file of MapVoteNext: parse, write, schedule, draw. No I/O.
// Ends in .mjs on purpose: SquadJS imports every *.js in plugins/ as a plugin.

export const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const MAX_LAYERS = 6;
export const HISTORY_MAX = 50; // rounds kept for noRepeat

const isObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const isStringList = (x) => Array.isArray(x) && x.length > 0 && x.every((s) => typeof s === 'string');
const quoteList = (names) => names.map((n) => `"${n}"`).join(', ');

// Errors that may go away once a layer source that is down comes back.
export const MAYBE_MISSING = /unknown (layer|map|mode|faction|unit)\b|has no layer in |is not available on team |is not a unit of /;

// The names a file can use: maps, modes, faction → its units on any layer.
export function layerNames(index) {
  const pickable = [...index.values()].filter((layer) => layer.pickable);
  const units = new Map();
  for (const layer of index.values()) {
    for (const [faction, own] of Object.entries(layer.units)) units.set(faction, [...new Set([...(units.get(faction) ?? []), ...own])]);
  }
  return {
    maps: [...new Set(pickable.map((layer) => layer.mapName))],
    modes: [...new Set(pickable.map((layer) => layer.gamemode).filter(Boolean))],
    units
  };
}

// 'mon-fri, sun' → [1, 2, 3, 4, 5, 0]; undefined = every day; null = invalid.
function parseDays(text) {
  if (text === undefined) return DAYS.map((_, i) => i);
  if (typeof text !== 'string') return null;
  const days = new Set();
  for (const part of text.toLowerCase().split(',')) {
    const [first, last = first, extra] = part.split('-').map((d) => DAYS.indexOf(d.trim()));
    if (first < 0 || last < 0 || extra !== undefined) return null;
    for (let d = first; ; d = (d + 1) % 7) {
      days.add(d);
      if (d === last) break;
    }
  }
  return [...days];
}

function isTimeZone(name) {
  try {
    return typeof name === 'string' && Boolean(new Intl.DateTimeFormat('en-GB', { timeZone: name }));
  } catch {
    return false;
  }
}

// Returns { config, errors }; config is null as soon as there is one error.
// Config = { timezone, schedule: [{ days, from, minutes, rotation }], rotations: Map<name, { exclude, noRepeat, afterSeed, steps }> }
// Step   = { layers } | { maps, modes }, spelled as in the layer index
export function parseRotation(text, { index, validateEntries }) {
  const errors = [];
  const fail = (path, message) => void errors.push(path ? `${path}: ${message}` : message);
  const done = (config) => ({ config: errors.length ? null : config, errors });

  let file;
  try {
    file = JSON.parse(text.replace(/^\uFEFF/, '')); // Windows editors like to add a BOM
  } catch (err) {
    fail('', `not valid JSON (${err.message})`);
    return done();
  }
  if (!isObject(file)) {
    fail('', 'the file must be an object');
    return done();
  }

  const knownKeys = (path, object, keys) => {
    for (const key of Object.keys(object)) if (!keys.includes(key)) fail(path, `unknown key "${key}"`);
  };
  const pickable = [...index.values()].filter((layer) => layer.pickable);
  // Spelling of the index for each name, without duplicates. "AlBasrah" as in the layer IDs also finds "Al Basrah".
  const plain = (name) => name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const canonical = (path, what, names, known) => {
    const hits = names.map((name) => known.find((k) => plain(k) === plain(name)));
    const unknown = names.filter((_, i) => hits[i] === undefined);
    if (unknown.length) fail(path, `unknown ${what} ${quoteList(unknown)} (known: ${quoteList(known) || 'none'})`);
    return [...new Set(hits.filter((hit) => hit !== undefined))];
  };
  const { maps, modes, units } = layerNames(index);
  // Faction, Faction+Unit or +Unit, as Squad's ExcludedFactions.cfg wants it
  const parseRule = (path, rule) => {
    const [f, u, extra] = rule.split('+').map((part) => part.trim());
    if (extra !== undefined || !(f || u)) return fail(path, `"${rule}" must be Faction, Faction+Unit or +Unit`);
    const [faction] = f ? canonical(path, 'faction', [f], [...units.keys()]) : [''];
    if (faction === undefined || u === undefined) return faction;
    const [unit] = canonical(path, 'unit', [u], faction ? units.get(faction) : [...new Set([...units.values()].flat())]);
    return `${faction}+${unit}`;
  };

  const parseStep = (path, step) => {
    if (!isObject(step)) return fail(path, 'must be an object');
    knownKeys(path, step, ['layers', 'maps', 'modes']);
    const byLayers = 'layers' in step;
    if (byLayers ? 'maps' in step || 'modes' in step : !('maps' in step && 'modes' in step)) {
      return fail(path, 'needs either "layers" or "maps" with "modes"');
    }
    if (byLayers) {
      if (!isStringList(step.layers) || step.layers.length > MAX_LAYERS) return fail(`${path}.layers`, `must be a list of 1 to ${MAX_LAYERS} layers`);
      const { entries, errors: bad } = validateEntries(step.layers, index);
      for (const message of bad) fail(`${path}.layers`, message);
      return { layers: entries };
    }
    for (const key of ['maps', 'modes']) if (!isStringList(step[key])) return fail(`${path}.${key}`, 'must be a list of names');
    const out = { maps: canonical(`${path}.maps`, 'map', step.maps, maps), modes: canonical(`${path}.modes`, 'mode', step.modes, modes) };
    if (out.modes.length) {
      for (const map of out.maps) {
        if (!pickable.some((layer) => layer.mapName === map && out.modes.includes(layer.gamemode))) {
          fail(`${path}.maps`, `${map} has no layer in ${out.modes.join(', ')}`);
        }
      }
    }
    return out;
  };

  const parseRules = (path, rotation) => {
    if (!isObject(rotation)) return fail(path, 'must be an object');
    knownKeys(path, rotation, ['exclude', 'noRepeat', 'afterSeed', 'steps']);
    const rules = rotation.exclude ?? [];
    const listed = Array.isArray(rules) && rules.every((rule) => typeof rule === 'string');
    if (!listed) fail(`${path}.exclude`, 'must be a list of factions and units');
    const exclude = listed ? [...new Set(rules.map((rule) => parseRule(`${path}.exclude`, rule)))] : [];
    const noRepeat = { map: 0, layer: 0 };
    if (rotation.noRepeat !== undefined) {
      if (isObject(rotation.noRepeat)) {
        knownKeys(`${path}.noRepeat`, rotation.noRepeat, Object.keys(noRepeat));
        for (const key of Object.keys(noRepeat)) {
          const rounds = rotation.noRepeat[key] ?? 0;
          if (Number.isInteger(rounds) && rounds >= 0 && rounds <= HISTORY_MAX) noRepeat[key] = rounds;
          else fail(`${path}.noRepeat.${key}`, `must be a whole number from 0 to ${HISTORY_MAX}`);
        }
      } else fail(`${path}.noRepeat`, 'must be an object');
    }
    const afterSeed = rotation.afterSeed === undefined ? null : parseStep(`${path}.afterSeed`, rotation.afterSeed);
    if (!Array.isArray(rotation.steps) || !rotation.steps.length) return fail(`${path}.steps`, 'must be a list with at least one step');
    return { exclude, noRepeat, afterSeed, steps: rotation.steps.map((step, i) => parseStep(`${path}.steps[${i}]`, step)) };
  };

  knownKeys('', file, ['timezone', 'schedule', 'rotations']);
  if (!isTimeZone(file.timezone)) fail('timezone', 'must be a time zone name such as "Europe/Berlin"');
  const rotations = new Map();
  if (isObject(file.rotations)) {
    for (const [name, rotation] of Object.entries(file.rotations)) rotations.set(name, parseRules(`rotations.${name}`, rotation));
  } else fail('rotations', 'must be an object');

  const schedule = [];
  const starts = new Set();
  if (!Array.isArray(file.schedule)) fail('schedule', 'must be a list');
  for (const [i, entry] of (Array.isArray(file.schedule) ? file.schedule : []).entries()) {
    const path = `schedule[${i}]`;
    if (!isObject(entry)) {
      fail(path, 'must be an object');
      continue;
    }
    knownKeys(path, entry, ['days', 'from', 'rotation']);
    const days = parseDays(entry.days);
    if (!days) fail(`${path}.days`, 'must be days or ranges such as "mon-fri" or "sat,sun"');
    const time = typeof entry.from === 'string' && /^([01]\d|2[0-3]):([0-5]\d)$/.exec(entry.from);
    if (!time) fail(`${path}.from`, 'must be a time such as "16:00"');
    if (entry.rotation === undefined || (entry.rotation !== null && typeof entry.rotation !== 'string')) {
      fail(`${path}.rotation`, 'must be the name of a rotation or null');
    } else if (entry.rotation !== null && !rotations.has(entry.rotation)) {
      fail(`${path}.rotation`, `unknown rotation "${entry.rotation}" (known: ${quoteList([...rotations.keys()]) || 'none'})`);
    }
    if (!days || !time) continue;
    if (days.some((d) => starts.has(`${d} ${entry.from}`))) fail(path, 'another entry has the same day and time');
    for (const d of days) starts.add(`${d} ${entry.from}`);
    schedule.push({ days, from: entry.from, minutes: Number(time[1]) * 60 + Number(time[2]), rotation: entry.rotation });
  }
  return done({ timezone: file.timezone, schedule, rotations });
}

export const WEEKDAYS = [1, 2, 3, 4, 5, 6, 0]; // Monday first

// [1, 2, 3, 4, 5] → 'mon-fri', [6, 0] → 'sat,sun'
function daysText(days) {
  const runs = [];
  for (const [i, day] of WEEKDAYS.entries()) {
    if (!days.includes(day)) continue;
    if (i > 0 && days.includes(WEEKDAYS[i - 1])) runs.at(-1).push(DAYS[day]);
    else runs.push([DAYS[day]]);
  }
  return runs.map((run) => (run.length > 2 ? `${run[0]}-${run.at(-1)}` : run.join(','))).join(',');
}

// In words, for Discord: 'mon-fri 10:00 → day', 'Narva_RAAS_v1, Harju_RAAS_v1', 'Mestia, Kokan · AAS, RAAS'
// A rotation called pause is quoted, or it would look like a pause.
export const entryText = ({ days, from, rotation }) =>
  `${days.length === 7 ? 'daily' : daysText(days)} ${from} → ${rotation === 'pause' ? '"pause"' : rotation ?? 'pause'}`;
export const stepText = (step) => (step.layers ? step.layers.join(', ') : `${step.maps.join(', ')} · ${step.modes.join(', ')}`);

// 'map 4 rounds, layer 1 round'; empty = no repeat block
export const repeatText = (noRepeat) =>
  Object.entries(noRepeat)
    .filter(([, rounds]) => rounds)
    .map(([what, rounds]) => `${what} ${rounds} round${rounds === 1 ? '' : 's'}`)
    .join(', ');

// JSON on one line, with the spaces a person would put.
function inline(x) {
  if (Array.isArray(x)) return `[${x.map(inline).join(', ')}]`;
  if (isObject(x)) return `{ ${Object.entries(x).map(([key, value]) => `${JSON.stringify(key)}: ${inline(value)}`).join(', ')} }`;
  return JSON.stringify(x);
}

// The file for a config of parseRotation(), in the style of the README: one line per schedule entry and step.
export function renderRotation({ timezone, schedule, rotations }) {
  const block = (open, lines, close, pad) => (lines.length ? `${open}\n${lines.map((line) => `${pad}  ${line}`).join(',\n')}\n${pad}${close}` : open + close);
  const entries = schedule.map(({ days, from, rotation }) => inline({ ...(days.length < 7 && { days: daysText(days) }), from, rotation }));
  const rules = ({ exclude, noRepeat, afterSeed, steps }) => {
    const repeat = Object.entries(noRepeat).filter(([, rounds]) => rounds);
    return [
      ...(exclude.length ? [`"exclude": ${inline(exclude)}`] : []),
      ...(repeat.length ? [`"noRepeat": ${inline(Object.fromEntries(repeat))}`] : []),
      ...(afterSeed ? [`"afterSeed": ${inline(afterSeed)}`] : []),
      `"steps": ${block('[', steps.map(inline), ']', '      ')}`
    ];
  };
  const lines = [
    `"timezone": ${inline(timezone)}`,
    `"schedule": ${block('[', entries, ']', '  ')}`,
    `"rotations": ${block('{', [...rotations].map(([name, rotation]) => `${inline(name)}: ${block('{', rules(rotation), '}', '    ')}`), '}', '  ')}`
  ];
  return `${block('{', lines, '}', '')}\n`;
}

// What differs between two lists of { label, text }, as '- label: text' and '+ label: text'. By longest common
// subsequence, so something put in between is one line although everything behind it gets a new number.
function listDiff(a, b) {
  const common = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      common[i][j] = a[i].text === b[j].text ? common[i + 1][j + 1] + 1 : Math.max(common[i + 1][j], common[i][j + 1]);
    }
  }
  const lines = [];
  for (let i = 0, j = 0; i < a.length || j < b.length; ) {
    if (i < a.length && j < b.length && a[i].text === b[j].text) i++, j++;
    else if (j === b.length || (i < a.length && common[i + 1][j] >= common[i][j + 1])) lines.push(`- ${a[i].label}: ${a[i++].text}`);
    else lines.push(`+ ${b[j].label}: ${b[j++].text}`);
  }
  return lines;
}

// The difference between two configs in plain words, one line per setting, schedule entry and step. before: null = none
export function diffRotation(before, after) {
  const parts = (config) => {
    const one = (label, text) => (text ? [{ label, text }] : []);
    return new Map([
      ['time zone', one('time zone', config?.timezone)],
      ['schedule', (config?.schedule ?? []).map((entry) => ({ label: 'schedule', text: entryText(entry) })).sort((a, b) => (a.text < b.text ? -1 : 1))],
      ...[...(config?.rotations ?? [])].flatMap(([name, { exclude, noRepeat, afterSeed, steps }]) => [
        [`exclude ${name}`, one(`${name}, exclusions`, exclude.join(', '))],
        [`noRepeat ${name}`, one(`${name}, no repeat`, repeatText(noRepeat))],
        [`afterSeed ${name}`, one(`${name}, after seed`, afterSeed && stepText(afterSeed))],
        [`steps ${name}`, steps.map((step, i) => ({ label: `${name}, step ${i + 1}`, text: stepText(step) }))]
      ])
    ]);
  };
  const [a, b] = [parts(before), parts(after)];
  return [...new Set([...a.keys(), ...b.keys()])].flatMap((key) => listDiff(a.get(key) ?? [], b.get(key) ?? []));
}

const WEEK = 7 * 1440;

// Weekday (0 = Sunday), minutes since midnight and date of a moment in a time zone.
function localTime(timeZone, now) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hourCycle: 'h23',
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  }).formatToParts(now);
  const get = (type) => parts.find((part) => part.type === type).value;
  return {
    weekday: DAYS.indexOf(get('weekday').toLowerCase()),
    minutes: Number(get('hour')) * 60 + Number(get('minute')),
    date: [Number(get('year')), Number(get('month')) - 1, Number(get('day'))]
  };
}

// The schedule entry in force: the one that started last, looking back over the whole week.
// `key` names this start; a new key means the entry starts and its rotation begins at step 1.
// ponytail: an entry between 02:00 and 03:00 can start twice on the night the clocks go back
export function activeEntry(config, now) {
  if (!config.schedule.length) return null;
  const local = localTime(config.timezone, now);
  let current = null;
  let next = null;
  for (const entry of config.schedule) {
    for (const day of entry.days) {
      const since = ((local.weekday - day) * 1440 + local.minutes - entry.minutes + WEEK) % WEEK;
      if (!current || since < current.since) current = { since, entry };
      if (!next || WEEK - since < next.ahead) next = { ahead: WEEK - since, entry, day };
    }
  }
  const { from, rotation, minutes } = current.entry;
  const [year, month, day] = local.date;
  const daysBack = (current.since + minutes - local.minutes) / 1440;
  const start = new Date(Date.UTC(year, month, day - daysBack)).toISOString().slice(0, 10);
  const dayName = DAYS[next.day];
  return {
    key: `${start} ${from} ${rotation}`,
    rotation,
    next: { day: dayName[0].toUpperCase() + dayName.slice(1), from: next.entry.from, rotation: next.entry.rotation }
  };
}

const pick = (list, random) => list[Math.floor(random() * list.length)];
const lower = (list) => new Set(list.map((name) => name.toLowerCase()));

// The vote list of a step. `history` holds the rounds { layer, map }, newest (the one in progress) first.
export function drawStep(step, { index, history, noRepeat, random = Math.random }) {
  if (step.layers) return [...step.layers];
  const recentMaps = new Set(history.slice(0, noRepeat.map).map((round) => round.map));
  const recentLayers = lower(history.slice(0, noRepeat.layer).map((round) => round.layer));
  const fresh = (layer) => !recentLayers.has(layer.rawName.toLowerCase());
  const candidates = step.maps.map((map) => {
    const layers = [...index.values()].filter((l) => l.pickable && l.mapName === map && step.modes.includes(l.gamemode));
    const lastPlayed = history.findIndex((round) => round.map === map); // position = rounds ago, -1 = not in the history
    return { map, layers, blocked: recentMaps.has(map) || !layers.some(fresh), age: lastPlayed < 0 ? Infinity : lastPlayed };
  });

  const chosen = candidates.filter((c) => !c.blocked);
  // a vote needs two options: the maps not played for the longest time come back
  const back = candidates.filter((c) => c.blocked).sort((a, b) => b.age - a.age);
  while (chosen.length < 2 && back.length) chosen.push(back.shift());
  while (chosen.length > MAX_LAYERS) chosen.splice(Math.floor(random() * chosen.length), 1);

  return candidates
    .filter((c) => chosen.includes(c))
    .map(({ layers }) => {
      const free = layers.some(fresh) ? layers.filter(fresh) : layers;
      // mode first, so a map with many Invasion layers is not Invasion most of the time
      const mode = pick(step.modes.filter((m) => free.some((l) => l.gamemode === m)), random);
      return pick(free.filter((l) => l.gamemode === mode), random).rawName;
    });
}

// Does the round just played block an entry of this draw?
export function hitsRepeat(draw, last, { index, noRepeat }) {
  return draw.some(
    (layer) =>
      (noRepeat.layer > 0 && layer.toLowerCase() === last.layer.toLowerCase()) ||
      (noRepeat.map > 0 && index.get(layer.toLowerCase())?.mapName === last.map)
  );
}
