/*************************************************
 * CONFIG
 * Regulations are listed in formats.json, which sync.mjs keeps up to date.
 *************************************************/

const SPRITES = 'https://play.pokemonshowdown.com/sprites/';
const MAX_POKEMON = 6;
const ROW_BATCH = 60;
const MIN_DEFAULT_TEAMS = 50; // a brand new regulation becomes the default once it has this many

const TOGGLES = {
    results: { label: 'Results', test: t => t.result || t.rank },
    code: { label: 'Replica code', test: t => t.code },
    evs: { label: 'EVs', test: t => t.hasEVs },
};

/*************************************************
 * STATE
 *************************************************/

let formats = [];
let format = '';            // a format key, or "all"
let mons = [];              // Pokémon and item filters: "primarina", "primarina@lifeorb" or "@lifeorb"
let words = [];             // player or event searches
const on = new Set();       // active toggles

const cache = new Map();    // format key -> promise of teams
const names = new Map();    // Pokémon id -> display name
const itemNames = new Map(); // item id -> display name
let teams = [];             // every team in the current regulation
let shown = [];             // teams matching the current search
let rendered = 0;

// A linked Pokémon might not appear in the loaded teams, so tidy up its id instead.
const nameOf = id => names.get(id) || id.replace(/(^|-)[a-z]/g, c => c.toUpperCase());

// A filter is a Pokémon, a Pokémon with an item, or an item held by anyone.
const monOf = filter => filter.split('@')[0];
const itemOf = filter => filter.split('@')[1] || '';
const itemName = id => itemNames.get(id) || id;
const labelOf = filter => !itemOf(filter) ? nameOf(filter)
    : `${monOf(filter) ? nameOf(monOf(filter)) : 'Any Pokémon'} with ${itemName(itemOf(filter))}`;
const toItemId = item => item.toLowerCase().replace(/[^a-z0-9]/g, '');

const $ = id => document.getElementById(id);

// Builds an element. Sheet text only ever goes in as text, never as HTML.
function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
        if (k in node) node[k] = v;
        else node.setAttribute(k, v);
    }
    node.append(...children.filter(c => c != null));
    return node;
}

/*************************************************
 * POKÉMON NAMES AND SPRITES
 *************************************************/

const SLUG_FIXES = {
    'kommo-o': 'kommoo', 'porygon-z': 'porygonz', 'ho-oh': 'hooh',
    'chien-pao': 'chienpao', 'chi-yu': 'chiyu', 'ting-lu': 'tinglu', 'wo-chien': 'wochien',
    'tatsugiri-curly': 'tatsugiri', 'urshifu-rapid-strike': 'urshifu-rapidstrike',
    'necrozma-dawn-wings': 'necrozma-dawnwings', 'necrozma-dusk-mane': 'necrozma-duskmane',
    'floette-eternal-mega': 'floette-mega', 'meowstic-f-mega': 'meowstic-fmega',
    'tatsugiri-curly-mega': 'tatsugiri-curlymega',
};

function toId(species) {
    const id = species.toLowerCase().trim().replace(/[^a-z0-9-]/g, '');
    return id.replace(/^tauros-paldea-/, 'tauros-paldea').replace(/-m$/, '');
}

// "raichu-mega-y" -> "raichu", so searching Raichu also finds its Megas.
const baseOf = id => id.replace(/-mega(-[xyz])?$/, '');
const slugOf = id => SLUG_FIXES[id] || id.replace(/-mega-([xyz])$/, '-mega$1');

const deadSprites = new Set();

// Newer Megas only exist as animated sprites, and a few don't exist at all, so
// fall back to the animated set, then the base form, then the "?" sprite.
function spriteURLs(id) {
    return [
        `${SPRITES}gen5/${slugOf(id)}.png`,
        ...(id !== baseOf(id) ? [`${SPRITES}ani/${slugOf(id)}.gif`, `${SPRITES}gen5/${slugOf(baseOf(id))}.png`] : []),
        `${SPRITES}gen5/0.png`,
    ];
}

// Item icons share one image, 16 to a row, 24px each. formats.json says which is which.
function itemIcon(item) {
    const n = item && formats.find(f => f.icons?.[item])?.icons[item];
    if (!n) return null;
    return el('span', { className: 'item', style: `--col: ${n % 16}; --row: ${Math.floor(n / 16)}`, 'aria-hidden': 'true' });
}

function sprite(id) {
    const next = () => spriteURLs(id).find(u => !deadSprites.has(u));
    const img = el('img', { alt: '', width: 96, height: 96, loading: 'lazy', decoding: 'async' });
    img.onerror = () => {
        deadSprites.add(img.src);
        const url = next();
        if (url) img.src = url;
    };
    img.src = next() || '';
    return img;
}

/*************************************************
 * LOADING
 *************************************************/

function prepare(raw) {
    const seen = new Set();
    return raw.filter(t => !seen.has(t.url) && seen.add(t.url)).map(t => {
        const species = t.pokemon
            .map(p => (p.species || p).replace(/-f$/, '-F'))
            .filter(s => s !== '-');
        const ids = species.map(toId);
        ids.forEach((id, i) => {
            if (!names.has(id)) names.set(id, species[i]);
            const base = baseOf(id);
            if (!names.has(base)) names.set(base, species[i].replace(/-Mega(-[XYZ])?$/i, ''));
        });
        const held = ids.map((_, i) => toItemId(t.items?.[i] || ''));
        const match = new Set([...ids, ...ids.map(baseOf)]);
        held.forEach((item, i) => { if (item) match.add(`@${item}`).add(`${baseOf(ids[i])}@${item}`); });
        return {
            ...t, species, ids, held, match,
            text: [t.author, t.owner, t.description, t.event, t.rank, t.code].filter(Boolean).join(' ').toLowerCase(),
        };
    });
}

function loadFormat(f) {
    if (!cache.has(f.key)) {
        const job = fetch(`${f.file}?v=${f.rev}`)
            .then(r => { if (!r.ok) throw new Error(r.status); return r.json(); })
            .then(prepare);
        job.catch(() => cache.delete(f.key)); // allow a retry
        cache.set(f.key, job);
    }
    return cache.get(f.key);
}

async function showFormat(key) {
    format = key;
    renderFormats();
    writeURL();
    const wanted = key === 'all' ? formats : formats.filter(f => f.key === key);
    try {
        const lists = await Promise.all(wanted.map(loadFormat));
        if (format !== key) return; // switched again while loading
        teams = lists.flat();
        update();
    } catch {
        if (format !== key) return;
        teams = [];
        shown = [];
        $('teams').replaceChildren();
        $('usage').replaceChildren();
        $('usageTitle').textContent = '';
        $('count').textContent = '';
        $('empty').hidden = false;
        $('empty').replaceChildren(
            el('p', { textContent: "These teams didn't load. Check your connection, then try again." }),
            el('button', { type: 'button', className: 'solid', textContent: 'Try again', onclick: () => showFormat(key) }));
    }
}

/*************************************************
 * SEARCH
 *************************************************/

function matches(t, filters = mons) {
    return filters.every(m => t.match.has(m))
        && words.every(w => t.text.includes(w.toLowerCase()))
        && [...on].every(k => TOGGLES[k].test(t));
}

function tally(list) {
    const counts = new Map();
    for (const t of list) for (const id of t.match) counts.set(id, (counts.get(id) || 0) + 1);
    return counts;
}

function update() {
    shown = teams.filter(t => matches(t));
    rendered = 0;
    $('teams').replaceChildren();
    renderChips();
    renderToggles();
    renderUsage();
    renderCount();
    renderEmpty();
    renderMore();
    writeURL();
    // Only jump if the reader is down the list, so the page never lurches at the top.
    const top = document.querySelector('.bar').offsetTop - document.querySelector('.top').offsetHeight;
    if (window.scrollY > top) window.scrollTo({ top });
}

function toggleMon(id) {
    if (mons.includes(id)) mons = mons.filter(m => m !== id);
    else {
        // One filter per Pokémon, so adding "Primarina with Life Orb" replaces "Primarina".
        const same = mons.findIndex(m => monOf(id) && baseOf(monOf(m)) === baseOf(monOf(id)));
        if (same >= 0) mons = mons.with(same, id);
        else if (mons.length < MAX_POKEMON) mons = [...mons, id];
    }
    update();
}

function clearAll() {
    mons = [];
    words = [];
    on.clear();
    $('query').value = '';
    update();
}

/*************************************************
 * RENDERING
 *************************************************/

const formatName = () => format === 'all' ? '' : `Regulation ${formats.find(f => f.key === format).label} `;

function renderFormats() {
    const items = [...formats, { key: 'all', label: 'All' }];
    $('formats').replaceChildren(...items.map(f => el('button', {
        type: 'button', textContent: f.label, 'aria-current': String(f.key === format),
        title: f.key === 'all' ? 'All regulations' : `Regulation ${f.label}`,
        onclick: () => showFormat(f.key),
    })));
    const current = $('formats').querySelector('[aria-current="true"]');
    $('formats').scrollLeft = current.offsetLeft - $('formats').offsetLeft - 60;
    const updated = formats.find(f => f.key === format)?.updated || (format === 'all' && formats[0].updated);
    $('updated').textContent = updated
        ? `Last updated ${new Date(`${updated}T00:00`).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' })}.`
        : '';
}

// Lists the items this Pokémon holds in teams that match the rest of the search.
function itemPicker(filter) {
    const base = baseOf(monOf(filter));
    if (!base || base !== monOf(filter)) return null; // a Mega always holds its own stone
    const others = mons.filter(m => m !== filter);
    const counts = new Map();
    for (const t of teams) {
        if (!matches(t, others)) continue;
        t.ids.forEach((id, i) => { if (baseOf(id) === base && t.held[i]) counts.set(t.held[i], (counts.get(t.held[i]) || 0) + 1); });
    }
    const current = itemOf(filter);
    if (current && !counts.has(current)) counts.set(current, 0);
    if (!counts.size) return null;
    const select = el('select', {
        'aria-label': `Item held by ${nameOf(base)}`,
        onchange: e => { mons = mons.map(m => m === filter ? base + (e.target.value && `@${e.target.value}`) : m); update(); },
    }, el('option', { value: '', textContent: 'Any item' }),
    ...[...counts].sort((x, y) => y[1] - x[1]).map(([id, n]) => el('option', { value: id, textContent: `${itemName(id)} (${n})` })));
    select.value = current;
    return el('span', { className: current ? 'pick set' : 'pick' },
        current ? itemIcon(itemName(current)) : null,
        el('span', { className: 'name', textContent: current ? itemName(current) : 'Any item' }), select);
}

function renderChips() {
    const remove = () => el('span', { textContent: '✕', 'aria-hidden': 'true' });
    $('chips').replaceChildren(
        ...mons.map(m => el('div', { className: 'chip' },
            monOf(m) ? sprite(monOf(m)) : null,
            monOf(m) ? el('span', { className: 'name', textContent: nameOf(monOf(m)) }) : null,
            monOf(m) ? itemPicker(m) : el('span', { className: 'pick set only' }, itemIcon(itemName(itemOf(m))), itemName(itemOf(m))),
            el('button', { type: 'button', 'aria-label': `Remove ${labelOf(m)}`, onclick: () => toggleMon(m) }, remove()))),
        ...words.map(w => el('button', {
            type: 'button', className: 'chip text', 'aria-label': `Remove ${w}`,
            onclick: () => { words = words.filter(x => x !== w); update(); },
        }, `“${w}”`, remove())));
    const any = mons.length || words.length;
    $('query').placeholder = any ? 'Add another' : 'Search Pokémon, items, players or events';
    $('clear').hidden = !any;
}

function renderToggles() {
    const focused = document.activeElement?.dataset?.toggle;
    $('toggles').replaceChildren(...Object.entries(TOGGLES).map(([key, { label, test }]) => {
        const recorded = teams.some(test);
        return el('label', { className: recorded ? '' : 'off', title: recorded ? '' : 'Not recorded for this regulation' },
            el('input', {
                type: 'checkbox', checked: on.has(key), disabled: !recorded && !on.has(key), 'data-toggle': key,
                onchange: () => { on.has(key) ? on.delete(key) : on.add(key); update(); },
            }), label);
    }));
    if (focused) $('toggles').querySelector(`[data-toggle="${focused}"]`)?.focus();
}

function renderUsage() {
    const taken = new Set(mons.map(m => baseOf(monOf(m))));
    const top = [...tally(shown)]
        .filter(([id]) => !id.includes('@') && id === baseOf(id) && !taken.has(id))
        .sort((a, b) => b[1] - a[1])
        .slice(0, 12);
    document.querySelector('.usage').hidden = !top.length;
    $('usageTitle').textContent = !top.length ? '' : mons.some(monOf) ? 'Most common teammates' : 'Most used Pokémon';
    $('usage').replaceChildren(...top.map(([id, n]) => el('button', {
        type: 'button', title: `${names.get(id)}: ${n} of ${shown.length} teams`,
        'aria-label': `Add ${names.get(id)}, on ${n} of ${shown.length} teams`,
        style: `--share: ${n / shown.length * 100}%`,
        onclick: () => toggleMon(id),
    }, sprite(id), `${Math.round(n / shown.length * 100)}%`)));
}

function renderCount() {
    const n = shown.length;
    $('count').textContent = `${n.toLocaleString()} ${formatName()}team${n === 1 ? '' : 's'}`;
}

function renderEmpty() {
    $('empty').hidden = shown.length > 0;
    if (shown.length) return;
    $('empty').replaceChildren(
        el('p', {
            textContent: mons.some(itemOf) && !teams.some(t => t.items)
                ? `Held items aren't recorded for ${formatName().trim()}. Remove the item to see teams.`
                : `No ${formatName()}teams match everything you've picked. Remove something from the search or start again.`,
        }),
        el('button', { type: 'button', className: 'solid', textContent: 'Clear search', onclick: clearAll }),
        format === 'all' ? null : el('button', { type: 'button', textContent: 'Search all regulations', onclick: () => showFormat('all') }));
}

function flash(button, message) {
    const old = button.dataset.label ||= button.textContent;
    button.textContent = message;
    clearTimeout(button.timer);
    button.timer = setTimeout(() => { button.textContent = old; }, 1400);
}

async function copy(button, text) {
    try {
        await navigator.clipboard.writeText(text);
        flash(button, 'Copied');
    } catch {
        flash(button, 'Failed');
    }
}

function teamRow(t) {
    const row = el('li', { className: 'team' });
    const view = el('button', { type: 'button', className: 'view', textContent: 'View team', 'aria-expanded': 'false' });
    view.onclick = () => togglePanel(row, view, t);

    row.append(el('div', { className: 'team-row' },
        el('div', { className: 'mons' }, ...t.ids.map((id, i) => {
            const item = t.items?.[i];
            const base = baseOf(id);
            const holding = `${base}@${t.held[i]}`;
            const picked = mons.find(m => m === id || m === base || m === holding);
            const label = t.species[i] + (item ? ` with ${item}` : '');
            const icon = itemIcon(item);
            const withItem = `${nameOf(base)} with ${item}`;
            return el('div', { className: picked || mons.includes(`@${t.held[i]}`) ? 'mon on' : 'mon' },
                el('button', {
                    type: 'button', title: label, 'aria-label': `${label}. ${picked ? 'Remove from' : 'Add to'} search`,
                    onclick: () => toggleMon(picked || id),
                }, sprite(id)),
                icon && el('button', {
                    type: 'button', className: 'held', title: `Find ${withItem}`,
                    'aria-label': mons.includes(holding) ? `Remove ${withItem} from search` : `Find ${withItem}`,
                    onclick: () => toggleMon(holding),
                }, icon));
        })),
        el('div', { className: 'info' },
            el('h3', { textContent: t.description || 'Untitled team' }),
            el('p', {},
                t.author ? el('span', { textContent: t.author }) : null,
                t.date ? el('span', { textContent: t.date }) : null,
                t.hasEVs ? null : el('span', { textContent: 'No EVs' }))),
        el('div', { className: 'actions' },
            t.code ? el('button', {
                type: 'button', className: 'code', title: 'Copy replica code',
                'aria-label': `Copy replica code ${t.code}`, onclick: e => copy(e.currentTarget.lastChild, t.code),
            }, t.code, el('small', { textContent: 'Copy' })) : null,
            view)));
    return row;
}

async function togglePanel(row, view, t) {
    const open = row.querySelector('.panel');
    if (open) {
        open.remove();
        view.textContent = 'View team';
        view.setAttribute('aria-expanded', 'false');
        return;
    }
    const panel = el('div', { className: 'panel' }, 'Loading team');
    const link = el('a', { href: t.url, target: '_blank', rel: 'noopener', textContent: 'Open PokéPaste' });
    row.append(panel);
    view.textContent = 'Hide team';
    view.setAttribute('aria-expanded', 'true');
    try {
        t.paste ||= await fetch(`${t.url}/json`).then(r => { if (!r.ok) throw new Error(r.status); return r.json(); }).then(d => d.paste);
        const text = t.paste.replace(/\r/g, '').split('\n').map(l => l.trimEnd()).join('\n').trim();
        panel.replaceChildren(
            el('div', { className: 'sets' }, ...text.split(/\n{2,}/).map(set => el('pre', { textContent: set }))),
            el('div', { className: 'panel-actions' },
                el('button', { type: 'button', className: 'solid', textContent: 'Copy for Showdown', onclick: e => copy(e.currentTarget, text) }),
                link));
    } catch {
        panel.replaceChildren(
            el('p', { textContent: "This team didn't load here. You can still open it on PokéPaste." }),
            el('div', { className: 'panel-actions' }, link));
    }
}

function renderMore() {
    const next = shown.slice(rendered, rendered + ROW_BATCH);
    $('teams').append(...next.map(teamRow));
    rendered += next.length;
}

/*************************************************
 * SUGGESTIONS
 *************************************************/

let options = [];
let active = 0;

function buildOptions(raw) {
    const q = raw.trim().toLowerCase();
    if (!q) return [];
    const flat = s => s.toLowerCase().replace(/[^a-z0-9]/g, '');
    const parts = q.split(/[\s@-]+/).filter(p => !['with', 'holding'].includes(p)).map(flat).filter(Boolean);
    const list = [];
    if (parts.length && mons.length < MAX_POKEMON) {
        const counts = [...tally(shown)].filter(([id]) => !mons.includes(id));
        const starts = name => flat(name).startsWith(parts[0]);
        const find = (test, name) => counts
            .filter(([id]) => test(id))
            .sort((a, b) => starts(name(b[0])) - starts(name(a[0])) || b[1] - a[1] || a[0].length - b[0].length)
            .map(([id, n]) => ({ id, n }));
        const inName = (p, id) => flat(nameOf(id)).includes(p);
        const inItem = (p, id) => flat(itemName(itemOf(id))).includes(p);
        list.push(
            ...find(id => !itemOf(id) && parts.every(p => inName(p, id)), nameOf).slice(0, 7),
            ...find(id => !monOf(id) && parts.every(p => inItem(p, id)), id => itemName(itemOf(id))).slice(0, 4));
        // Pokémon and item together, such as "primarina life orb"
        if (parts.join('').length > 2) {
            list.push(...find(id => monOf(id) && itemOf(id)
                && parts.every(p => inName(p, monOf(id)) || inItem(p, id)), id => nameOf(monOf(id))).slice(0, list.length ? 5 : 10));
        }
    }
    const n = shown.filter(t => t.text.includes(q)).length;
    if (n || !list.length) list.push({ word: raw.trim(), n });
    return list;
}

function renderSuggestions() {
    options = buildOptions($('query').value);
    active = 0;
    const box = $('suggestions');
    box.hidden = !options.length;
    $('query').setAttribute('aria-expanded', String(!box.hidden));
    const megaBases = new Set(shown.flatMap(t => t.ids.filter(id => id !== baseOf(id)).map(baseOf)));
    box.replaceChildren(...options.map((o, i) => {
        const li = el('li', { id: `option-${i}`, role: 'option', onmousedown: e => { e.preventDefault(); choose(i); }, onmousemove: () => active !== i && highlight(i) },
            o.id ? el('span', { className: 'pair' }, monOf(o.id) ? sprite(monOf(o.id)) : null, itemOf(o.id) ? itemIcon(itemName(itemOf(o.id))) : null) : null,
            el('span', { textContent: o.id ? labelOf(o.id) : `Player or event: “${o.word}”` }),
            o.id && megaBases.has(o.id) ? el('small', { textContent: 'including Mega' }) : null,
            el('span', { className: 'n', textContent: `${o.n} team${o.n === 1 ? '' : 's'}` }));
        return li;
    }));
    if (options.length) highlight(0);
    else $('query').removeAttribute('aria-activedescendant');
}

function highlight(i) {
    active = (i + options.length) % options.length;
    [...$('suggestions').children].forEach((li, n) => li.setAttribute('aria-selected', String(n === active)));
    $('query').setAttribute('aria-activedescendant', `option-${active}`);
}

function closeSuggestions() {
    $('suggestions').hidden = true;
    $('query').setAttribute('aria-expanded', 'false');
    $('query').removeAttribute('aria-activedescendant');
}

function choose(i) {
    const o = options[i];
    $('query').value = '';
    closeSuggestions();
    if (o.id) toggleMon(o.id);
    else {
        if (!words.includes(o.word)) words = [...words, o.word];
        update();
    }
}

function initSearch() {
    const input = $('query');
    input.addEventListener('input', renderSuggestions);
    input.addEventListener('focus', renderSuggestions);
    input.addEventListener('blur', closeSuggestions);
    input.addEventListener('keydown', e => {
        const open = !$('suggestions').hidden;
        if (e.key === 'Backspace' && !input.value) {
            if (words.length) words = words.slice(0, -1);
            else if (mons.length) mons = mons.slice(0, -1);
            else return;
            update();
        } else if (!open) {
            return;
        } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            highlight(active + (e.key === 'ArrowDown' ? 1 : -1));
            $('suggestions').children[active].scrollIntoView({ block: 'nearest' });
        } else if (e.key === 'Enter') {
            e.preventDefault();
            choose(active);
        } else if (e.key === 'Escape') {
            closeSuggestions();
        }
    });
    $('search').addEventListener('click', e => { if (e.target === $('search')) input.focus(); });
    $('clear').addEventListener('click', () => { mons = []; words = []; update(); input.focus(); });
}

/*************************************************
 * SHAREABLE LINKS
 *************************************************/

function readURL() {
    const p = new URLSearchParams(location.search);
    const wanted = p.get('format');
    const fallback = formats.find(f => f.count >= MIN_DEFAULT_TEAMS) || formats[0];
    format = wanted === 'all' || formats.some(f => f.key === wanted) ? wanted : fallback.key;
    mons = [...new Set((p.get('pokemon') || '').split(',').map(f => {
        const [mon, item] = f.split('@');
        return toId(mon) + (item ? `@${toItemId(item)}` : '');
    }).filter(Boolean))].slice(0, MAX_POKEMON);
    words = p.getAll('q').filter(Boolean);
    (p.get('only') || '').split(',').filter(k => TOGGLES[k]).forEach(k => on.add(k));
}

function writeURL() {
    const p = new URLSearchParams({ format });
    if (mons.length) p.set('pokemon', mons.join(','));
    words.forEach(w => p.append('q', w));
    if (on.size) p.set('only', [...on].join(','));
    history.replaceState(null, '', `?${p.toString().replace(/%2C/g, ',').replace(/%40/g, '@')}`);
}

/*************************************************
 * START
 *************************************************/

(async () => {
    try {
        formats = await fetch('formats.json', { cache: 'no-cache' }).then(r => r.json());
    } catch {
        $('empty').hidden = false;
        $('empty').textContent = "The team list didn't load. Refresh the page to try again.";
        return;
    }
    for (const f of formats) for (const item of Object.keys(f.icons || {})) itemNames.set(toItemId(item), item);
    readURL();
    renderChips();
    initSearch();
    new IntersectionObserver(entries => {
        if (entries.some(e => e.isIntersecting) && rendered < shown.length) renderMore();
    }, { rootMargin: '800px 0px' }).observe($('sentinel'));
    showFormat(format);
})();
