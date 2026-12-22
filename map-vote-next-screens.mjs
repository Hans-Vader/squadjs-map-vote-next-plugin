// Everything MapVoteNext shows in Discord: the layer picker of /nextvote set and the editor of the rotation file.
// Drafts and screens only, no I/O; messages are plain Discord API JSON.
// Ends in .mjs on purpose: SquadJS imports every *.js in plugins/ as a plugin.
import { randomUUID } from 'node:crypto';

import { DAYS, diffRotation, entryText, HISTORY_MAX, layerNames, renderRotation, repeatText, stepText, WEEKDAYS } from './map-vote-next-rotation.mjs';

const NONE = '__none';
const ALL = '__all';
const WHOLE = '__whole';
const BUCKET_LABELS = { small: 'Small', medium: 'Medium', large: 'Large' };
const MAX_LAYERS = 6; // the vote shows at most 6 (VoteConfig.cfg LayerOptionsNumber 2–6)

// Discord rejects messages over 2000 characters.
export function clipLines(lines, max = 2000) {
  let text = '';
  for (const [i, line] of lines.entries()) {
    const more = `\n… and ${lines.length - i} more`;
    if (text.length + line.length + 1 + more.length > max) return text + more;
    text += (i ? '\n' : '') + line;
  }
  return text;
}

// ---- layer index, as the screens need it ----

// Buckets as in squad-layer-voter: small < 3 km ≤ medium < 4.5 km ≤ large; unknown size counts as medium.
export function sizeBucket(km) {
  if (km == null) return 'medium';
  return km < 3 ? 'small' : km < 4.5 ? 'medium' : 'large';
}

// Pickable maps per size bucket; a map's size is its largest layer (skirmish layers reuse the map smaller).
export function mapsBySize(index) {
  const sizes = new Map();
  for (const layer of index.values()) {
    if (!layer.pickable) continue;
    const known = sizes.get(layer.mapName);
    sizes.set(layer.mapName, known == null || (layer.sizeKm ?? -1) > known ? layer.sizeKm : known);
  }
  const out = { small: [], medium: [], large: [] };
  for (const [map, km] of sizes) out[sizeBucket(km)].push(map);
  for (const maps of Object.values(out)) maps.sort((a, b) => a.localeCompare(b));
  return out;
}

export function layersOfMap(index, mapName) {
  return [...index.values()]
    .filter((layer) => layer.pickable && layer.mapName === mapName)
    .map(({ rawName, label }) => ({ rawName, label }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

export const unitsFor = (layer, team, faction) =>
  faction ? layer.units[faction] ?? [] : [...new Set(layer.teams[team].flatMap((f) => layer.units[f] ?? []))];

// ---- layer picker: draft and views (plain Discord API JSON) ----

const emptySides = () => ({ 1: { faction: null, unit: null }, 2: { faction: null, unit: null } });

// The rotation editor shows the same screens under its own custom IDs (`base`) and names.
export function newDraft(entries = [], { token = randomUUID().slice(0, 8), base = `mvn:${token}`, title = 'Next vote – draft', set = 'Set', cancel = 'Cancel' } = {}) {
  return {
    token,
    base,
    texts: { title, set, cancel },
    entries: [...entries],
    view: 'list',
    map: null,
    layer: null,
    page: 0, // of the map or faction menus
    ex: emptySides(),
    quick: false, // added without the exclusion screen
    remove: null, // entry waiting for the remove confirmation
    touchedAt: Date.now(),
    busy: false
  };
}

// null = no exclusion, undefined = incomplete ("all factions" without a unit), else the team part.
function sideText({ faction, unit }) {
  if (faction == null) return null;
  if (faction === '*') return unit ? `+${unit}` : undefined;
  return unit ? `${faction}+${unit}` : faction;
}

export function draftEntry(draft) {
  const sides = [sideText(draft.ex[1]), sideText(draft.ex[2])];
  const open = sides.indexOf(undefined);
  if (open !== -1) return { hint: `Pick a unit for team ${open + 1}.` };
  if ((sides[0] === null) !== (sides[1] === null)) return { hint: 'Exclude for both teams or neither.' };
  const entry = sides[0] === null ? draft.layer : `${draft.layer}|${sides[0]}|${sides[1]}`;
  return draft.entries.includes(entry) ? { hint: 'Already in the list.' } : { entry };
}

const id = (draft, action) => `${draft.base}:${action}`;
const row = (...components) => ({ type: 1, components });
const button = (draft, action, label, { style = 2, disabled = false } = {}) => ({
  type: 2,
  style,
  label,
  custom_id: id(draft, action),
  disabled
});
// A disabled select still needs one option, so `placeholderOption` stands in for an empty list.
// many: several choices, or none. A single choice that is not among the options is named in the placeholder.
function select(draft, action, placeholder, options, { disabled = false, chosen, placeholderOption, many = false } = {}) {
  const list = options.length ? options.slice(0, 25) : [placeholderOption ?? { label: '—', value: NONE }];
  const picked = many ? chosen : chosen == null ? [] : [chosen];
  const elsewhere = !many && picked.length && !list.some((o) => o.value === chosen);
  return {
    type: 3,
    custom_id: id(draft, action),
    placeholder: elsewhere ? `${placeholder}: ${chosen}`.slice(0, 150) : placeholder,
    ...(many && { min_values: 0, max_values: list.length }),
    options: list.map((o) => (picked.includes(o.value) ? { ...o, default: true } : o)),
    disabled: disabled || !options.length
  };
}

// One page of a menu with more than 25 options. `page` counts up without end, shorter menus start over.
// `suffix` gives each page a custom ID of its own, or Discord keeps showing the choice of the page before.
function pageOf(options, page, size = 25) {
  const pages = Math.max(1, Math.ceil(options.length / size));
  const at = page % pages;
  return { list: options.slice(at * size, (at + 1) * size), suffix: at ? `:${at}` : '', more: pages > 1 };
}

export function listView(draft, notice = '') {
  const n = draft.entries.length;
  const lines = [`**${draft.texts.title} (${n}/${MAX_LAYERS})**`];
  lines.push(...(n ? draft.entries.map((e, i) => `${i + 1}. \`${e}\``) : ['No layers yet. Add up to 6.']));
  return {
    content: clipLines(notice ? [...notice.split('\n'), ...lines] : lines),
    components: [
      row(
        button(draft, 'add', 'Add layer', { style: 1, disabled: n >= MAX_LAYERS }),
        button(draft, 'addex', 'Add with exclusions', { disabled: n >= MAX_LAYERS }),
        button(draft, 'rm', 'Remove layer', { disabled: n === 0 }),
        button(draft, 'set', draft.texts.set, { style: 1, disabled: n === 0 }),
        button(draft, 'cancel', draft.texts.cancel, { style: 4 })
      )
    ]
  };
}

// Remove, screen 1: pick the entry. The value is its position; the confirmation keeps the entry itself.
export function removeView(draft) {
  const options = draft.entries.map((e, i) => ({ label: `${i + 1}. ${e}`.slice(0, 100), value: String(i) }));
  return {
    content: '**Remove a layer from the draft**',
    components: [row(select(draft, 'rmpick', 'Layer to remove', options)), row(button(draft, 'back', 'Back'))]
  };
}

// Remove, screen 2: confirm. Only the draft changes; Set writes it.
export function confirmRemoveView(draft) {
  return {
    content: `Remove \`${draft.remove}\` from the draft?`,
    components: [row(button(draft, 'rmyes', 'Yes, remove', { style: 4 }), button(draft, 'rmno', 'No'))]
  };
}

export function layerView(draft, index) {
  const lines = [`**Add layer ${draft.entries.length + 1}/${MAX_LAYERS} – pick map and layer${draft.quick ? ' (no exclusions)' : ''}**`];
  const hint = draft.quick && draft.layer ? draftEntry(draft).hint : undefined;
  if (hint) lines.push(hint);
  const rows = [];
  let more = false;
  for (const [bucket, maps] of Object.entries(mapsBySize(index))) {
    if (!maps.length) continue;
    const page = pageOf(maps.map((m) => ({ label: m, value: m })), draft.page);
    more ||= page.more;
    const chosen = maps.includes(draft.map) ? draft.map : undefined;
    rows.push(row(select(draft, `map:${bucket}${page.suffix}`, `${BUCKET_LABELS[bucket]} (${maps.length})`, page.list, { chosen })));
  }
  // the layer ID as description: Fireteam/Coop layers without layerVersion share a label
  const layers = draft.map ? layersOfMap(index, draft.map).map((l) => ({ label: l.label, value: l.rawName, description: l.rawName })) : [];
  rows.push(
    row(select(draft, 'layer', 'Layer', layers, { chosen: draft.layer, placeholderOption: { label: 'Pick a map first', value: NONE } }))
  );
  const go = draft.quick
    ? button(draft, 'take', 'Add', { style: 1, disabled: !draft.layer || Boolean(hint) })
    : button(draft, 'next', 'Next', { style: 1, disabled: !draft.layer });
  rows.push(row(button(draft, 'back', 'Back'), go, ...(more ? [button(draft, 'more', 'More maps')] : [])));
  return { content: lines.join('\n'), components: rows };
}

export function excludeView(draft, index) {
  const layer = index.get(String(draft.layer).toLowerCase());
  const result = draftEntry(draft);
  const lines = [`**${draft.layer} – exclusions (optional)**`];
  if (result.hint) lines.push(result.hint);
  let more = false;
  const rows = [1, 2].flatMap((team) => {
    const side = draft.ex[team];
    const page = pageOf((layer?.teams[team] ?? []).map((f) => ({ label: f, value: f })), draft.page, 23);
    more ||= page.more;
    const factions = [{ label: 'No exclusion', value: NONE }, { label: 'All factions (pick a unit)', value: ALL }, ...page.list];
    const chosenFaction = side.faction == null ? NONE : side.faction === '*' ? ALL : side.faction;
    let units = [];
    if (layer && side.faction === '*') units = unitsFor(layer, team, '');
    else if (layer && side.faction) units = [WHOLE, ...unitsFor(layer, team, side.faction)];
    const unitOptions = units.map((u) => (u === WHOLE ? { label: 'Whole faction', value: WHOLE } : { label: u, value: u }));
    // Discord shows a chosen option's label instead of the placeholder, so every label names its team
    const forTeam = (options) => options.map((o) => ({ ...o, label: `Team ${team}: ${o.label}` }));
    const chosenUnit = side.unit ?? (side.faction && side.faction !== '*' ? WHOLE : undefined);
    return [
      row(select(draft, `t${team}f${page.suffix}`, `Team ${team}: faction`, forTeam(factions), { chosen: chosenFaction })),
      row(
        select(draft, `t${team}u`, `Team ${team}: unit`, forTeam(unitOptions), {
          chosen: chosenUnit,
          placeholderOption: { label: `Team ${team}: pick a faction first`, value: NONE }
        })
      )
    ];
  });
  const take = button(draft, 'take', 'Take layer', { style: 1, disabled: Boolean(result.hint) });
  rows.push(row(button(draft, 'back', 'Back'), take, ...(more ? [button(draft, 'more', 'More factions')] : [])));
  return { content: lines.join('\n'), components: rows };
}

// What a click on one of the screens above does to the draft; `value` is the choice in a menu. false = unknown action.
export function pickerStep(draft, action, value) {
  const side = /^t([12])([fu])$/.exec(action);
  if (action === 'add' || action === 'addex') {
    Object.assign(draft, { view: 'layer', quick: action === 'add', map: null, layer: null, page: 0, ex: emptySides() });
  } else if (action === 'map') {
    Object.assign(draft, { map: value, layer: null, ex: emptySides() });
  } else if (action === 'layer') {
    if (value !== NONE) Object.assign(draft, { layer: value, ex: emptySides() });
  } else if (action === 'next' && draft.layer) {
    Object.assign(draft, { view: 'exclude', page: 0 });
  } else if (action === 'more') {
    draft.page++;
  } else if (action === 'back') {
    Object.assign(draft, { view: draft.view === 'exclude' ? 'layer' : 'list', page: 0 });
  } else if (side && side[2] === 'f') {
    draft.ex[side[1]] = { faction: value === NONE ? null : value === ALL ? '*' : value, unit: null };
  } else if (side) {
    draft.ex[side[1]].unit = value === WHOLE || value === NONE ? null : value;
  } else if (action === 'rm') {
    draft.view = 'remove';
  } else if (action === 'rmpick' && draft.entries[Number(value)] !== undefined) {
    Object.assign(draft, { view: 'confirm', remove: draft.entries[Number(value)] });
  } else if (action === 'rmyes' || action === 'rmno') {
    if (action === 'rmyes') draft.entries = draft.entries.filter((e) => e !== draft.remove);
    Object.assign(draft, { view: 'list', remove: null });
  } else if (action === 'take') {
    const result = draftEntry(draft);
    if (result.entry) {
      draft.entries.push(result.entry);
      draft.view = 'list';
    }
  } else {
    return false;
  }
  return true;
}

export function pickerView(draft, index) {
  const views = { list: listView, remove: removeView, confirm: confirmRemoveView, layer: (d) => layerView(d, index), exclude: (d) => excludeView(d, index) };
  return views[draft.view](draft);
}

// ---- rotation editor: draft ----

export const MAX_FILE = 32 * 1024; // bytes; the text also has to fit into the plugin's database row

// `config` has the shape of parseRotation(), so the file's own rules can check it after every change.
// `disk` is the file as it was read, to notice at Save that someone else changed it. The draft counts as changed while
// its text is not `opened`; mustSave: saving makes sense without a change, because the file is broken or missing.
// `upload` is an uploaded file: it is saved byte for byte, unless it is opened in the editor.
export function newEditor({ config, disk, opened = renderRotation(config), mustSave = false, banner = '', upload = null }) {
  return {
    token: randomUUID().slice(0, 8),
    rev: 0, // counts the clicks that were taken; part of the custom IDs, so an outdated screen cannot do anything
    get base() {
      return `mvr:${this.token}:${this.rev}`;
    },
    config: structuredClone(config),
    upload,
    disk,
    opened,
    mustSave,
    banner, // first line of the overview
    notice: '', // shown once
    seen: undefined, // the file as it was found changed at Save
    screen: upload ? 'save' : 'overview',
    page: 0, // of the screen's long menu
    entry: null, // schedule entry being edited: { at, days, hour, minute, rotation }, at = its position
    name: null, // rotation being edited
    step: null, // position of the step being edited, 'seed' = after seed
    pick: null, // fixed layers of the step: a draft of the layer picker
    work: null, // maps and modes of the step: { maps, modes }
    shown: {}, // maps in the menus on the screen, per size: a missing layer source may come back before the click
    rule: null, // exclusion being put together: { faction, unit }, faction '*' = all
    openedAt: Date.now(),
    touchedAt: Date.now(),
    busy: false
  };
}

export const editorFile = (d) => d.upload ?? Buffer.from(renderRotation(d.config)); // what Save now writes
export const editorText = (d) => editorFile(d).toString();
export const isChanged = (d) => editorText(d) !== d.opened;
export const isInUse = (d) => isChanged(d) || d.screen !== 'overview'; // something would be lost without it

// After /rotation edit was run again: the draft goes on in the new message, the older one expires.
export function continueEditor(d) {
  d.token = randomUUID().slice(0, 8);
  const first = d.screen === (d.upload ? 'save' : 'overview');
  d.notice = `Your draft from <t:${Math.floor(d.openedAt / 1000)}:t>. Cancel${first ? '' : ' on the first screen'} starts over from the file.`;
}

// ---- rotation editor: screens ----

const count = (n, what) => `${n} ${what}${n === 1 ? '' : 's'}`;
// Text from the file, safe for one line of a message.
export const oneLine = (text, max = 300) => {
  const raw = String(text).replace(/[\s`]+/g, ' ').trim();
  const line = /[^\s\p{Cc}\p{DI}\u2800]/u.test(raw) ? raw : '(no name)'; // Discord refuses labels without anything to see
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

// Lines as part of a message. If they do not fit, all of them are attached as a file.
export function fitLines(raw, name) {
  const lines = raw.map((line) => oneLine(line, Infinity));
  const text = clipLines(lines.map((line) => oneLine(line)), 1000);
  const full = lines.join('\n');
  return { text, files: text === full ? [] : [{ attachment: Buffer.from(full), name }] };
}

export function diffBlock(diff) {
  const { text, files } = fitLines(diff, 'changes.txt');
  return { text: `\`\`\`diff\n${text}\n\`\`\``, files };
}

function checkDraft(d, ctx) {
  const file = editorFile(d);
  if (file.length <= MAX_FILE) return ctx.check(file);
  return { config: null, errors: [tooLarge(file.length)] };
}
export const tooLarge = (bytes) => `the file has ${Math.ceil(bytes / 1024)} KB, at most ${MAX_FILE / 1024} KB are possible`;

// An input window; it must be the first answer to a click. fields: [{ key, label, value, … }]
const ask = (d, action, title, fields) => ({
  modal: {
    title,
    custom_id: id(d, action),
    components: fields.map(({ key, value, ...rest }) => row({ type: 4, style: 1, custom_id: key, ...(value && { value }), ...rest }))
  }
});

// Takes a change over only if the file's rules accept it, otherwise says why. path: start of the errors that count.
function tryChange(d, ctx, path, change) {
  const config = structuredClone(d.config);
  change(config);
  const errors = ctx.check(renderRotation(config)).errors.filter((e) => e.startsWith(path));
  if (errors.length) d.notice = errors.map((e) => `❌ ${oneLine(e)}`).join('\n');
  else d.config = config;
}

const errorLines = (errors) => (errors.length ? ['❌ Cannot be saved yet:', ...errors.map((e) => `• ${oneLine(e)}`)] : []);
const go = (d, screen) => void Object.assign(d, { screen, page: 0 });

// A menu with pages. Values are positions, names from the file can be anything; byName is for lists that do not belong
// to the draft, they can change between display and click.
function listMenu(d, action, placeholder, texts, { first = [], what, chosen, byName = false } = {}) {
  const options = texts.map((text, i) => ({ label: oneLine(text, 100), value: byName ? text : String(i) }));
  const page = pageOf(options, d.page, 25 - first.length);
  const shown = [...first, ...page.list];
  const elsewhere = shown.some((o) => o.value === chosen) ? undefined : options.find((o) => o.value === chosen);
  return {
    menu: row(select(d, action, elsewhere ? `${placeholder}: ${elsewhere.label}` : placeholder, shown, { chosen: elsewhere ? undefined : chosen })),
    more: page.more ? [button(d, 'more', `More ${what}`)] : []
  };
}

const names = (d) => [...d.config.rotations.keys()];
const entriesOf = (d, name) => d.config.schedule.filter((entry) => entry.rotation === name).map((entry) => oneLine(entryText(entry)));
const numberedLines = (texts) => texts.map((text, i) => `${i + 1}. ${oneLine(text)}`);
const rotationOf = (d) => d.config.rotations.get(d.name);
const stepOf = (d) => (d.step === 'seed' ? rotationOf(d).afterSeed : rotationOf(d).steps[d.step]);
const stepName = (d) => `${oneLine(d.name, 60)}, ${d.step === 'seed' ? 'after seed' : `step ${d.step + 1}`}`;
function setStep(d, step) {
  if (d.step === 'seed') rotationOf(d).afterSeed = step;
  else rotationOf(d).steps[d.step] = step;
  go(d, 'rotation');
}
// The choice after a click in a menu with several choices: what the menu did not show stays, also in its place.
const chooseFrom = (shown, before, input) => [
  ...before.filter((x) => !shown.includes(x) || input.includes(x)),
  ...input.filter((x) => !before.includes(x))
];
const factionsOf = (units) => [...units.keys()].sort((a, b) => a.localeCompare(b));
const twoDigits = (n) => String(n).padStart(2, '0');

// Each screen: `view` returns { lines, rows, foot, files }, foot = lines that must not be cut off; `on` holds what its buttons
// and menus do. They change the draft, or return { modal }, { close: last message } or { run: 'save' | 'download' }.
const SCREENS = {
  overview: {
    view(d, ctx) {
      const { schedule, rotations, timezone } = d.config;
      const { errors } = checkDraft(d, ctx);
      const changed = isChanged(d);
      const lines = [];
      if (d.banner) lines.push(d.banner);
      lines.push(`**Rotation – draft${changed ? ' (unsaved changes)' : ''}** · time zone ${oneLine(timezone)}`);
      if (ctx.sourceMissing) lines.push('⚠️ A layer source is unreachable, its layers cannot be picked right now.');
      lines.push('**Schedule**', ...(schedule.length ? [] : ['No entries: the default list always applies.']));
      for (const entry of schedule) {
        const text = entryText(entry);
        const now = text === ctx.now?.text ? `  ◀ now${ctx.now.step && `, ${ctx.now.step}`}` : '';
        lines.push(`• ${oneLine(text)}${now}`);
      }
      lines.push('**Rotations**', ...(rotations.size ? [] : ['None yet.']));
      for (const [name, { steps, afterSeed, exclude }] of rotations) {
        const parts = [count(steps.length, 'step'), afterSeed && 'after seed', exclude.length && count(exclude.length, 'exclusion')];
        lines.push(`• ${oneLine(name)} (${parts.filter(Boolean).join(', ')})`);
      }
      return {
        lines,
        foot: errorLines(errors),
        rows: [
          row(
            button(d, 'schedule', 'Schedule', { style: 1 }),
            button(d, 'rotations', 'Rotations', { style: 1 }),
            button(d, 'zone', 'Time zone'),
            button(d, 'save', 'Save', { style: 3, disabled: errors.length > 0 || !(changed || d.mustSave) }),
            button(d, 'cancel', 'Cancel', { style: 4 })
          )
        ]
      };
    },
    on: {
      zone: (d) => ask(d, 'zoneset', 'Time zone', [{ key: 'zone', label: 'All times are in this zone', value: d.config.timezone, max_length: 60 }]),
      zoneset: (d, { input, ctx }) => tryChange(d, ctx, 'timezone', (config) => (config.timezone = input.getTextInputValue('zone').trim())),
      cancel: () => ({ close: 'Cancelled.' }),
      schedule: (d) => go(d, 'schedule'),
      rotations: (d) => go(d, 'rotations'),
      save: (d) => go(d, 'save')
    }
  },

  schedule: {
    view(d) {
      const texts = d.config.schedule.map(entryText);
      const { menu, more } = listMenu(d, 'entry', 'Entry to change', texts, { what: 'entries' });
      return {
        lines: ['**Schedule** – each entry applies until the next one starts', ...(texts.length ? numberedLines(texts) : ['No entries yet.'])],
        rows: [menu, row(button(d, 'entryadd', 'Add entry', { style: 1 }), ...more, button(d, 'back', 'Back'))]
      };
    },
    on: {
      entry(d, { input: [at] }) {
        const { days, from, rotation } = d.config.schedule[at];
        d.entry = { at: Number(at), days, hour: from.slice(0, 2), minute: from.slice(3), rotation };
        go(d, 'entry');
      },
      entryadd(d) {
        d.entry = { at: d.config.schedule.length, days: WEEKDAYS, hour: null, minute: '00', rotation: undefined };
        go(d, 'entry');
      },
      back: (d) => go(d, 'overview')
    }
  },

  entry: {
    view(d) {
      const { at, days, hour, minute, rotation } = d.entry;
      const ready = days.length && hour !== null && rotation !== undefined;
      const chosen = rotation === undefined ? undefined : rotation === null ? 'pause' : String(names(d).indexOf(rotation));
      const first = [{ label: 'Pause (default list)', value: 'pause' }];
      const { menu, more } = listMenu(d, 'rot', 'Rotation', names(d), { first, what: 'rotations', chosen });
      const time = (n, step) => Array.from({ length: n / step }, (_, i) => twoDigits(i * step));
      const minutes = [...new Set([...time(60, 5), minute])].sort(); // a minute from the file stays possible
      const options = (values, label) => values.map((value) => ({ label: label(value), value: String(value) }));
      return {
        lines: ['**Schedule entry**', ready ? oneLine(entryText({ days, from: `${hour}:${minute}`, rotation })) : 'Pick days, rotation and time.'],
        rows: [
          row(select(d, 'days', 'Days', options(WEEKDAYS, (day) => DAYS[day]), { many: true, chosen: days.map(String) })),
          menu,
          row(select(d, 'hour', 'Hour', options(time(24, 1), (h) => `${h}:…`), { chosen: hour })),
          row(select(d, 'minute', 'Minute', options(minutes, (m) => `…:${m}`), { chosen: minute })),
          row(
            button(d, 'entrydone', 'Done', { style: 1, disabled: !ready }),
            ...(at < d.config.schedule.length ? [button(d, 'entryrm', 'Remove', { style: 4 })] : []),
            ...more,
            button(d, 'back', 'Back')
          )
        ]
      };
    },
    on: {
      days: (d, { input }) => void (d.entry.days = input.map(Number)),
      rot: (d, { input: [value] }) => void (d.entry.rotation = value === 'pause' ? null : names(d)[value]),
      hour: (d, { input: [value] }) => void (d.entry.hour = value),
      minute: (d, { input: [value] }) => void (d.entry.minute = value),
      entrydone(d) {
        const { at, days, hour, minute, rotation } = d.entry;
        d.config.schedule[at] = { days, from: `${hour}:${minute}`, rotation };
        go(d, 'schedule');
      },
      entryrm(d) {
        d.config.schedule.splice(d.entry.at, 1);
        go(d, 'schedule');
      },
      back: (d) => go(d, 'schedule')
    }
  },

  rotations: {
    view(d) {
      const texts = [...d.config.rotations].map(([name, { steps }]) => `${oneLine(name)} (${count(steps.length, 'step')})`);
      const { menu, more } = listMenu(d, 'rotation', 'Rotation to change', names(d), { what: 'rotations' });
      return {
        lines: ['**Rotations**', ...(texts.length ? numberedLines(texts) : ['None yet.'])],
        rows: [menu, row(button(d, 'nameask', 'Add rotation', { style: 1 }), ...more, button(d, 'back', 'Back'))]
      };
    },
    on: {
      rotation(d, { input: [at] }) {
        d.name = names(d)[at];
        go(d, 'rotation');
      },
      nameask: (d) => ask(d, 'nameset', 'New rotation', [{ key: 'name', label: 'Name', max_length: 40 }]),
      nameset(d, { input }) {
        const name = input.getTextInputValue('name').trim();
        if (!name || name.length > 40) d.notice = '❌ The name must have 1 to 40 characters.';
        else if (d.config.rotations.has(name)) d.notice = `❌ "${oneLine(name)}" already exists.`;
        else {
          d.config.rotations.set(name, { exclude: [], noRepeat: { map: 0, layer: 0 }, afterSeed: null, steps: [] });
          d.name = name;
          go(d, 'rotation');
        }
      },
      back: (d) => go(d, 'overview')
    }
  },

  rotation: {
    view(d) {
      const { exclude, noRepeat, afterSeed, steps } = rotationOf(d);
      const used = entriesOf(d, d.name);
      const texts = steps.map(stepText);
      const { menu, more } = listMenu(d, 'step', 'Step to change', texts.map((text, i) => `${i + 1}. ${text}`), { what: 'steps' });
      return {
        lines: [
          `**${oneLine(d.name)}** (${used.length ? oneLine(`in the schedule: ${used.join(', ')}`) : 'not in the schedule yet'})`,
          `Excluded: ${oneLine(exclude.join(', ') || 'nothing', 600)}`,
          `No repeat: ${repeatText(noRepeat) || 'off'}`,
          `After seed: ${afterSeed ? oneLine(stepText(afterSeed)) : 'no step of its own'}`,
          ...(texts.length ? numberedLines(texts) : ['No steps yet, at least one is needed.'])
        ],
        rows: [
          menu,
          row(
            button(d, 'stepadd', 'Add step', { style: 1 }),
            button(d, 'seed', 'After seed'),
            button(d, 'exclusions', 'Exclusions'),
            button(d, 'repeat', 'No repeat'),
            ...more
          ),
          row(button(d, 'drop', 'Delete rotation', { style: 4 }), button(d, 'back', 'Back'))
        ]
      };
    },
    on: {
      repeat(d) {
        const field = (key) => ({ key, label: `Same ${key} not again for … rounds (0–${HISTORY_MAX})`, value: String(rotationOf(d).noRepeat[key]), max_length: 5, required: false });
        return ask(d, 'repeatset', 'No repeat', [field('map'), field('layer')]);
      },
      repeatset(d, { input, ctx }) {
        const rounds = (key) => {
          const text = input.getTextInputValue(key).trim() || '0';
          return /^\d+$/.test(text) ? Number(text) : text; // text that is no number is for the file's rules to refuse
        };
        tryChange(d, ctx, `rotations.${d.name}.noRepeat`, (config) => (config.rotations.get(d.name).noRepeat = { map: rounds('map'), layer: rounds('layer') }));
      },
      step(d, { input: [at] }) {
        d.step = Number(at);
        go(d, 'step');
      },
      stepadd(d) {
        d.step = rotationOf(d).steps.length;
        go(d, 'step');
      },
      seed(d) {
        d.step = 'seed';
        go(d, 'step');
      },
      exclusions(d) {
        d.rule = { faction: null, unit: null };
        go(d, 'exclusions');
      },
      drop(d) {
        const used = entriesOf(d, d.name);
        if (used.length) d.notice = oneLine(`❌ Still in the schedule: ${used.join(', ')}`);
        else go(d, 'drop');
      },
      back: (d) => go(d, 'rotations')
    }
  },

  step: {
    view(d) {
      const step = stepOf(d);
      const back = button(d, 'back', 'Back');
      if (!step) {
        return {
          lines: [`**${stepName(d)}** – what is up for vote?`, 'Fixed layers: exactly these.', 'Maps and modes: each time one random layer per map.'],
          rows: [row(button(d, 'newfixed', 'Fixed layers', { style: 1 }), button(d, 'newmaps', 'Maps and modes', { style: 1 }), back)]
        };
      }
      const order =
        d.step === 'seed'
          ? []
          : [button(d, 'stepup', 'Up', { disabled: d.step === 0 }), button(d, 'stepdown', 'Down', { disabled: d.step === rotationOf(d).steps.length - 1 })];
      return {
        lines: [`**${stepName(d)}**`, oneLine(stepText(step), 1500)],
        rows: [row(button(d, 'stepedit', 'Edit', { style: 1 }), ...order, button(d, 'steprm', 'Remove', { style: 4 }), back)]
      };
    },
    on: {
      newfixed(d) {
        d.pick = newDraft(stepOf(d)?.layers, { title: stepName(d), set: 'Done', cancel: 'Back' });
        go(d, 'layers');
      },
      newmaps(d) {
        d.work = { maps: stepOf(d)?.maps ?? [], modes: stepOf(d)?.modes ?? [] };
        go(d, 'maps');
      },
      stepedit: (d) => SCREENS.step.on[stepOf(d).layers ? 'newfixed' : 'newmaps'](d),
      stepup: (d) => moveStep(d, -1),
      stepdown: (d) => moveStep(d, 1),
      steprm(d) {
        if (d.step === 'seed') rotationOf(d).afterSeed = null;
        else rotationOf(d).steps.splice(d.step, 1);
        go(d, 'rotation');
      },
      back: (d) => go(d, 'rotation')
    }
  },

  // the screens of /nextvote set, on a draft of their own
  layers: {
    view(d, { index }) {
      d.pick.base = `${d.base}:pick`;
      const { content, components } = pickerView(d.pick, index);
      return { lines: content.split('\n'), rows: components };
    },
    on: {
      pick(d, { arg, input }) {
        const [action] = arg.split(':');
        if (action === 'set') setStep(d, { layers: d.pick.entries });
        else if (action === 'cancel') go(d, 'step');
        else pickerStep(d.pick, action, input[0]);
      }
    }
  },

  maps: {
    view(d, { index }) {
      const { maps, modes } = d.work;
      const option = (name) => ({ label: name, value: name });
      const rows = [];
      let more = false;
      for (const [bucket, known] of Object.entries(mapsBySize(index))) {
        if (!known.length) continue;
        const page = pageOf(known, d.page);
        more ||= page.more;
        d.shown[bucket] = page.list;
        rows.push(row(select(d, `maps:${bucket}`, `${BUCKET_LABELS[bucket]} (${known.length})`, page.list.map(option), { many: true, chosen: maps })));
      }
      rows.push(row(select(d, 'modes', 'Modes', pageOf(layerNames(index).modes, 0).list.map(option), { many: true, chosen: modes })));
      const empty = maps.filter((map) => modes.length && ![...index.values()].some((l) => l.pickable && l.mapName === map && modes.includes(l.gamemode)));
      rows.push(
        row(
          button(d, 'mapsdone', 'Done', { style: 1, disabled: !maps.length || !modes.length || empty.length > 0 }),
          ...(more ? [button(d, 'more', 'More maps')] : []),
          button(d, 'back', 'Back')
        )
      );
      return {
        lines: [
          `**${stepName(d)}** – one random layer per map, at most six maps per vote`,
          `Maps: ${oneLine(maps.join(', ') || 'none yet', 1000)}`,
          `Modes: ${oneLine(modes.join(', ') || 'none yet')}`,
          ...(empty.length ? [oneLine(`❌ ${empty.join(', ')} ${empty.length === 1 ? 'has' : 'have'} no layer in ${modes.join(', ')}.`)] : [])
        ],
        rows
      };
    },
    on: {
      maps: (d, { arg, input }) => void (d.work.maps = chooseFrom(d.shown[arg], d.work.maps, input)),
      modes: (d, { input, ctx }) => void (d.work.modes = chooseFrom(pageOf(layerNames(ctx.index).modes, 0).list, d.work.modes, input)),
      mapsdone: (d) => setStep(d, d.work),
      back: (d) => go(d, 'step')
    }
  },

  exclusions: {
    view(d, { index }) {
      const { units } = layerNames(index);
      const { exclude } = rotationOf(d);
      const { faction, unit } = d.rule;
      const rule = sideText(d.rule); // null = no faction yet, undefined = a unit is missing
      const hint = rule === undefined ? 'Pick a unit.' : exclude.includes(rule) ? 'Already excluded.' : '';
      const own = faction === null ? [] : faction === '*' ? [...new Set([...units.values()].flat())] : [WHOLE, ...units.get(faction)];
      const chosen = faction === null ? undefined : faction === '*' ? ALL : faction;
      const { menu, more } = listMenu(d, 'rulef', 'Faction', factionsOf(units), {
        first: [{ label: 'All factions', value: ALL }],
        what: 'factions',
        chosen,
        byName: true
      });
      const rules = listMenu(d, 'rulerm', 'Remove a rule', exclude, { what: 'rules' });
      const unitOptions = own.map((u) => ({ label: u === WHOLE ? 'Whole faction' : u, value: u }));
      return {
        lines: [
          `**${oneLine(d.name, 60)}, exclusions** – not offered to either team while this rotation is in force`,
          ...(exclude.length ? numberedLines(exclude) : ['Nothing excluded.']),
          ...(hint ? [hint] : [])
        ],
        rows: [
          menu,
          row(
            select(d, 'ruleu', 'Unit', unitOptions, {
              chosen: unit ?? (faction && faction !== '*' ? WHOLE : undefined),
              placeholderOption: { label: 'Pick a faction first', value: NONE }
            })
          ),
          rules.menu,
          row(button(d, 'ruleadd', 'Add', { style: 1, disabled: rule == null || Boolean(hint) }), ...(more.length ? more : rules.more), button(d, 'back', 'Back'))
        ]
      };
    },
    on: {
      rulef: (d, { input: [value] }) => void (d.rule = { faction: value === ALL ? '*' : value, unit: null }),
      ruleu: (d, { input: [value] }) => void (d.rule.unit = value === WHOLE ? null : value),
      ruleadd(d) {
        rotationOf(d).exclude.push(sideText(d.rule));
        d.rule = { faction: null, unit: null };
      },
      rulerm: (d, { input: [at] }) => void rotationOf(d).exclude.splice(at, 1),
      back: (d) => go(d, 'rotation')
    }
  },

  drop: {
    view: (d) => ({
      lines: [`Delete the rotation ${oneLine(d.name)}?`],
      rows: [row(button(d, 'dropyes', 'Yes, delete', { style: 4 }), button(d, 'dropno', 'No'))]
    }),
    on: {
      dropyes(d) {
        d.config.rotations.delete(d.name);
        go(d, 'rotations');
      },
      dropno: (d) => go(d, 'rotation')
    }
  },

  save: {
    view(d, ctx) {
      const { config, errors } = checkDraft(d, ctx);
      const leave = d.upload ? [button(d, 'openedit', 'Open in the editor'), button(d, 'cancel', 'Cancel', { style: 4 })] : [button(d, 'back', 'Back')];
      const buttons = (disabled) => [
        row(
          button(d, 'savenow', 'Save now', { style: 3, disabled }),
          ...(d.notice.startsWith('❌') ? [button(d, 'mydraft', 'Download my draft')] : []), // saving failed
          ...leave
        )
      ];
      if (!config) return { lines: [], foot: errorLines(errors), rows: buttons(true) };
      if (!isChanged(d) && !d.mustSave) return { lines: ['This is the file already in use, there is nothing to save.'], rows: buttons(true) };
      const before = ctx.check(d.disk).config;
      const diff = diffRotation(before ?? ctx.inForce, config);
      const { text, files } = diffBlock(diff);
      return {
        lines: [`**Save ${d.upload ? 'the uploaded file' : 'these changes'}?**`, diff.length ? text : before ? 'No changes to the rotation, only the formatting differs.' : 'No differences to the last valid version.'],
        foot: ctx.nextVote(config),
        rows: buttons(false),
        files
      };
    },
    on: {
      savenow: () => ({ run: 'save' }),
      openedit(d, { ctx }) {
        const { config } = ctx.check(d.disk);
        d.opened = config && renderRotation(config);
        d.upload = null;
        go(d, 'overview');
      },
      cancel: () => ({ close: 'Cancelled.' }),
      mydraft: () => ({ run: 'download' }),
      back: (d) => go(d, 'overview')
    }
  },

  // someone else changed the file since the draft was opened: d.seen instead of d.disk
  conflict: {
    view(d, ctx) {
      const { config } = checkDraft(d, ctx);
      const now = ctx.check(d.seen);
      const diff = now.config && config ? diffRotation(now.config, config) : [];
      const { text, files } = diffBlock(diff);
      const found =
        d.seen === null
          ? ['It was deleted. Saving creates it again.']
          : now.config
          ? diff.length
            ? ['Saving anyway would change it like this:', text]
            : ['Its content is the same as in your draft, only the formatting differs.']
          : ['It has errors now:', ...now.errors.map((e) => `• ${oneLine(e)}`)];
      return {
        lines: ['The file was changed since you opened it.', ...found],
        rows: [
          row(button(d, 'anyway', 'Save anyway', { style: 4 }), button(d, 'mydraft', 'Download my draft'), button(d, 'back', 'Back'))
        ],
        files
      };
    },
    on: {
      anyway(d) {
        d.disk = d.seen; // yes to exactly this version
        return { run: 'save' };
      },
      mydraft: () => ({ run: 'download' }),
      back: (d) => go(d, 'save')
    }
  }
};

function moveStep(d, by) {
  const { steps } = rotationOf(d);
  [steps[d.step], steps[d.step + by]] = [steps[d.step + by], steps[d.step]];
  d.step += by;
}

// ctx: { index, check(file) → { config, errors }, now: { text, step } | null, sourceMissing, inForce: config | null,
//        nextVote(config) → lines }
export function editorView(d, ctx) {
  const { lines, rows, foot = [], files = [] } = SCREENS[d.screen].view(d, ctx);
  const end = foot.length ? `\n${clipLines(foot, 1000)}` : '';
  return {
    content: clipLines([...(d.notice ? d.notice.split('\n') : []), ...lines], 2000 - end.length) + end,
    components: rows,
    files,
    attachments: [] // takes files of the screen before off the message
  };
}

// A click or a filled in window. input: values of the menu or fields of the window. An action the current screen
// does not have changes nothing.
export function editorClick(d, action, arg, input, ctx) {
  const act = action === 'more' ? () => void d.page++ : SCREENS[d.screen].on[action];
  if (!act) return undefined;
  d.notice = '';
  const result = act(d, { arg, input, ctx }) || undefined;
  if (!result) d.rev++;
  return result?.modal || result?.close || result?.run ? result : undefined;
}
