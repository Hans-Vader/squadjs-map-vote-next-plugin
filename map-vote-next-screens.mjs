// Everything MapVoteNext shows in Discord: the layer picker of /nextvote set and the editor of the rotation file.
// Drafts and screens only, no I/O; messages are plain Discord API JSON.
// Ends in .mjs on purpose: SquadJS imports every *.js in plugins/ as a plugin.
import { randomUUID } from 'node:crypto';

import { entryText, renderRotation } from './map-vote-next-rotation.mjs';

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

// `config` has the shape of parseRotation(), so the file's own rules can check it after every change.
// `disk` is the file as it was read, to notice at Save that someone else changed it; `opened` is the file as text,
// null = there is no valid one, so saving makes sense without a change.
export function newEditor({ config, disk, opened = renderRotation(config), mustSave = false, banner = '' }) {
  return {
    token: randomUUID().slice(0, 8),
    rev: 0, // counts the clicks that were taken; part of the custom IDs, so an outdated screen cannot do anything
    get base() {
      return `mvr:${this.token}:${this.rev}`;
    },
    config: structuredClone(config),
    disk,
    opened,
    mustSave,
    banner, // first line of the overview
    notice: '', // shown once
    screen: 'overview',
    openedAt: Date.now(),
    touchedAt: Date.now(),
    busy: false
  };
}

export const editorText = (d) => renderRotation(d.config);
export const isChanged = (d) => editorText(d) !== d.opened;

// After /rotation edit was run again: the draft goes on in the new message, the older one expires.
export function continueEditor(d) {
  d.token = randomUUID().slice(0, 8);
  d.notice = `Your draft from <t:${Math.floor(d.openedAt / 1000)}:t>. Cancel starts over from the file.`;
}

// ---- rotation editor: screens ----

const count = (n, what) => `${n} ${what}${n === 1 ? '' : 's'}`;
// Text from the file, safe for one line of a message.
export const oneLine = (text, max = 300) => {
  const line = String(text).replace(/[\s`]+/g, ' ').trim() || '(no name)';
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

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

// Each screen: `view` returns { lines, rows, foot }, foot = lines that must not be cut off; `on` holds what its buttons
// and menus do. They change the draft, or return { modal }, { close: last message } or { run: name of a plugin action }.
const SCREENS = {
  overview: {
    view(d, ctx) {
      const { schedule, rotations, timezone } = d.config;
      const { errors } = ctx.check(editorText(d));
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
        foot: errors.length ? ['❌ Cannot be saved yet:', ...errors.map((e) => `• ${oneLine(e)}`)] : [],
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
      cancel: () => ({ close: 'Cancelled.' })
    }
  }
};

// ctx: { check(text) → { config, errors }, now: { text, step } | null, sourceMissing }
export function editorView(d, ctx) {
  const { lines, rows, foot = [] } = SCREENS[d.screen].view(d, ctx);
  const end = foot.length ? `\n${clipLines(foot, 1000)}` : '';
  return {
    content: clipLines([...(d.notice ? d.notice.split('\n') : []), ...lines], 2000 - end.length) + end,
    components: rows,
    attachments: [] // takes files of the screen before off the message
  };
}

// A click or a filled in window. input: values of the menu or fields of the window. An action the current screen
// does not have changes nothing.
export function editorClick(d, action, arg, input, ctx) {
  const act = SCREENS[d.screen].on[action];
  if (!act) return undefined;
  d.notice = '';
  const result = act(d, { arg, input, ctx }) || undefined;
  if (!result) d.rev++;
  return result?.modal || result?.close || result?.run ? result : undefined;
}
