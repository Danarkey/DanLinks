// Pulls teams from the public VGCPastes spreadsheet and writes the JSON files
// the site reads. No dependencies. Run it with: node sync.mjs
//
// - New "Champions X-Y" tabs are picked up automatically.
// - A tab that looks wrong is skipped, so a bad fetch never replaces good data.
// - Regulations no longer in the sheet keep their last saved file.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const SHEET = 'https://docs.google.com/spreadsheets/d/1axlwmzPA49rYkqXh7zHvAtSP-TKbM0ijGYBPRflLSWw';
const MANIFEST = 'formats.json';
const MIN_KEEP = 0.9;      // refuse a file that shrinks below 90% of its last size
const MIN_COMPLETE = 0.95; // refuse a tab where fewer than 95% of rows are readable

const at = file => new URL(file, import.meta.url);
const readJSON = (file, fallback) => existsSync(at(file)) ? JSON.parse(readFileSync(at(file), 'utf8')) : fallback;

async function get(url) {
    let lastError;
    for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt) await new Promise(r => setTimeout(r, 3000 * attempt));
        try {
            const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
            if (res.ok) return res;
            lastError = new Error(`HTTP ${res.status}`);
        } catch (err) {
            lastError = err;
        }
    }
    throw lastError;
}

function parseCSV(text) {
    const rows = [];
    let row = [], cell = '', quoted = false;
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (quoted) {
            if (c !== '"') cell += c;
            else if (text[i + 1] === '"') { cell += '"'; i++; }
            else quoted = false;
        } else if (c === '"') quoted = true;
        else if (c === ',') { row.push(cell); cell = ''; }
        else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
        else if (c !== '\r') cell += c;
    }
    if (cell || row.length) { row.push(cell); rows.push(row); }
    return rows;
}

const pasteId = cell => (cell || '').match(/pokepast\.es\/([0-9a-f]{8,})/)?.[1];

async function fetchTab(gid) {
    const res = await get(`${SHEET}/export?format=csv&gid=${gid}`);
    if (!(res.headers.get('content-type') || '').includes('text/csv')) throw new Error('Google did not return a CSV');
    const rows = parseCSV(await res.text());
    const top = rows.findIndex(r => r.includes('Pokepaste'));
    if (top < 0) throw new Error('no "Pokepaste" column');
    const header = rows[top].map(h => h.trim());
    const col = name => header.findIndex(h => h.startsWith(name));
    return { rows: rows.slice(top + 1).filter(r => pasteId(r[col('Pokepaste')])), col, header };
}

function toTeams({ rows, col, header }, resultIds) {
    const c = {
        paste: col('Pokepaste'), description: col('Team Description'), author: col('Full Name'),
        evs: col('EVs'), date: col('Date Shared'), event: col('Tournament / Event'), rank: col('Rank'),
        code: Math.max(col('Replica Code'), col('Rental Code')), owner: col('Owner'),
        species: col('Pokemon Text for Copypasta'),
    };
    const missing = Object.keys(c).filter(k => c[k] < 0);
    if (missing.length) throw new Error(`missing columns: ${missing.join(', ')}`);
    const itemCols = [1, 2, 3, 4, 5, 6].map(n => header.indexOf(String(n)) + 2);

    const text = v => {
        const s = (v || '').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
        return /^(-|None|No Item|No Item Info)$/.test(s) ? '' : s;
    };
    const teams = new Map();
    let unreadable = 0;

    for (const r of rows) {
        const id = pasteId(r[c.paste]);
        const slots = [0, 1, 2, 3, 4, 5]
            .map(i => ({ species: text(r[c.species + i]).replace(/’/g, "'"), item: text(r[itemCols[i]]) }))
            .filter(s => s.species);
        if (!slots.length || slots.some(s => s.species.startsWith('#'))) { unreadable++; continue; }
        if (teams.has(id)) continue;

        const code = text(r[c.code]);
        const team = {
            author: text(r[c.author]),
            description: text(r[c.description]),
            pokemon: slots.map(s => s.species),
            items: slots.map(s => s.item),
            hasEVs: text(r[c.evs]) === 'Yes',
            date: text(r[c.date]),
            url: `https://pokepast.es/${id}`,
        };
        const extras = {
            event: text(r[c.event]), rank: text(r[c.rank]), owner: text(r[c.owner]),
            code: /^[A-Z0-9]{6,12}$/.test(code) ? code : '',
        };
        for (const [k, v] of Object.entries(extras)) if (v) team[k] = v;
        if (resultIds.has(id)) team.result = true;
        teams.set(id, team);
    }
    if (!rows.length || 1 - unreadable / rows.length < MIN_COMPLETE) {
        throw new Error(`only ${rows.length - unreadable} of ${rows.length} rows are readable`);
    }
    return [...teams.values()];
}

// Tab names and ids come from the sheet itself, so nothing needs editing when a
// new regulation starts.
async function findTabs() {
    const html = await (await get(`${SHEET}/htmlview`)).text();
    const tabs = {};
    for (const [, name, gid] of html.matchAll(/name: "([^"]+)", pageUrl: "[^"]*?gid(?:=|\\x3d|\\u003d)(\d+)/g)) {
        const m = name.trim().match(/^Champions ([A-Z]-[A-Z])( Featured Teams)?$/);
        if (m) (tabs[m[1]] ??= {})[m[2] ? 'featuredGid' : 'gid'] = gid;
    }
    return tabs;
}

const iconId = name => name.toLowerCase().replace(/[^a-z0-9]/g, '');

// Showdown keeps every item icon in one image. This finds each item's place in it.
async function fetchIconNumbers() {
    const source = await (await get('https://play.pokemonshowdown.com/data/items.js')).text();
    const numbers = {};
    for (const [, name, n] of source.matchAll(/\bname:"([^"]+)"(?:(?!\bname:").)*?\bspritenum:(\d+)/gs)) numbers[iconId(name)] = Number(n);
    if (Object.keys(numbers).length < 200) throw new Error('item list looks incomplete');
    return numbers;
}

const manifest = readJSON(MANIFEST, []);
const errors = [];

let tabs = {};
try {
    tabs = await findTabs();
    if (!Object.keys(tabs).length) throw new Error('no Champions tabs found');
} catch (err) {
    errors.push(`Tab list: ${err.message}. Using the saved tab ids instead.`);
    for (const f of manifest) if (f.gid) tabs[f.label] = { gid: f.gid, featuredGid: f.featuredGid };
}

let iconNumbers;
try {
    iconNumbers = await fetchIconNumbers();
} catch (err) {
    errors.push(`Item icons: ${err.message}. Kept the existing icons.`);
}

for (const [label, { gid, featuredGid }] of Object.entries(tabs)) {
    if (!gid) continue;
    const short = label.replace('-', '');
    const file = `pastes${short}.json`;
    try {
        const resultIds = new Set();
        if (featuredGid) {
            const { rows, col } = await fetchTab(featuredGid);
            for (const r of rows) resultIds.add(pasteId(r[col('Pokepaste')]));
        }
        const teams = toTeams(await fetchTab(gid), resultIds);
        const before = readJSON(file, []).length;
        if (teams.length < before * MIN_KEEP) throw new Error(`team count fell from ${before} to ${teams.length}`);

        const json = `[\n${teams.map(t => JSON.stringify(t)).join(',\n')}\n]\n`;
        const rev = createHash('sha1').update(json).digest('hex').slice(0, 8);
        let entry = manifest.find(f => f.label === label);
        if (!entry) manifest.push(entry = { key: `reg${short.toLowerCase()}`, label, file });
        if (iconNumbers) {
            const items = [...new Set(teams.flatMap(t => t.items))].filter(Boolean).sort();
            const known = items.map(i => [i, iconNumbers[iconId(i)]]).filter(([, n]) => n);
            entry.icons = Object.fromEntries(known);
            if (known.length < items.length) console.log(`${label}: no icon for ${items.filter(i => !entry.icons[i]).join(', ')}`);
        }
        const changed = entry.rev !== rev;
        Object.assign(entry, { gid, featuredGid, count: teams.length, rev });
        if (changed) {
            entry.updated = new Date().toISOString().slice(0, 10);
            writeFileSync(at(file), json);
        }
        console.log(`${label}: ${teams.length} teams (${changed ? `was ${before}` : 'no change'})`);
    } catch (err) {
        errors.push(`${label}: ${err.message}. Kept the existing file.`);
    }
}

// Newest first: M-D, M-C, M-B, M-A, then Scarlet and Violet I, H, F.
manifest.sort((a, b) => b.label.length - a.label.length || b.label.localeCompare(a.label));
writeFileSync(at(MANIFEST), JSON.stringify(manifest, null, 2) + '\n');

if (errors.length) {
    console.error(`\nProblems:\n- ${errors.join('\n- ')}`);
    process.exitCode = 1; // marks the GitHub run as failed so you get an email
}
