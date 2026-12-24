'use strict';
const express   = require('express');
const path      = require('path');
const fs        = require('fs');
const crypto    = require('crypto');
const initSqlJs = require('sql.js');

const { PORT: CONFIG_PORT, DISCORD_BOT_SECRET, DM_KEY } = require('./specificUser');
// TEST HOOK: CAMPAIGN_TEST_PORT runs a second copy of the server beside the live one
// (used together with CAMPAIGN_DB_FILE so tests never touch the campaign database).
// Unset in normal use; start.ps1 reads the port from specificUser.js as before.
const PORT = Number(process.env.CAMPAIGN_TEST_PORT) || CONFIG_PORT;
const BOT_SECRET = DISCORD_BOT_SECRET || '';
const DM_KEY_VALUE = DM_KEY || '';

// DB lives next to the map tool content so existing game state is preserved.
// CAMPAIGN_DB_FILE (test hook): point a throwaway server at a COPY of the database.
const DB_FILE  = process.env.CAMPAIGN_DB_FILE || path.join(__dirname, 'map_tool', 'map_data.db');

// Portraits are split by what they depict:
//   npcs/images/   — characters and NPCs (one portrait per sheet)
//   npcs/monsters/ — monster art, which is reused: a template's default picture
//                    and every monster spawned from it share one file.
// Keeping them apart means a monster picture is findable by name rather than
// buried among hundreds of npcimg_* files.
const IMAGES_DIR   = path.join(__dirname, 'npcs', 'images');
const MONSTERS_DIR = path.join(__dirname, 'npcs', 'monsters');
if (!fs.existsSync(IMAGES_DIR))   fs.mkdirSync(IMAGES_DIR,   { recursive: true });
if (!fs.existsSync(MONSTERS_DIR)) fs.mkdirSync(MONSTERS_DIR, { recursive: true });

// Note attachments (images / PDFs) are stored in npcs/attachments/
const ATTACH_DIR = path.join(__dirname, 'npcs', 'attachments');
if (!fs.existsSync(ATTACH_DIR)) fs.mkdirSync(ATTACH_DIR, { recursive: true });

// Location map images go into map_tool/locations/
const LOCATIONS_IMG_DIR = path.join(__dirname, 'map_tool', 'locations');
if (!fs.existsSync(LOCATIONS_IMG_DIR)) fs.mkdirSync(LOCATIONS_IMG_DIR, { recursive: true });

const app    = express();

let db;
let _SQL = null;   // the initialised sql.js module, kept so reloadAndReplay() can rebuild `db`

//  DATABASE
async function openDb() {
  const SQL = await initSqlJs({
    locateFile: f => path.join(__dirname, 'node_modules', 'sql.js', 'dist', f)
  });
  _SQL = SQL;
  db = fs.existsSync(DB_FILE)
    ? new SQL.Database(fs.readFileSync(DB_FILE))
    : new SQL.Database();
  rememberMtime();   // baseline for external-edit detection

  dbWrite(`CREATE TABLE IF NOT EXISTS town_state (
    town       TEXT PRIMARY KEY,
    player_vis TEXT NOT NULL DEFAULT '{"houses":{},"npcs":{}}',
    npc_edits  TEXT NOT NULL DEFAULT '{}',
    npc_schema TEXT NOT NULL DEFAULT '{}',
    house_pos  TEXT NOT NULL DEFAULT '{}',
    loc_pos    TEXT NOT NULL DEFAULT '{}'
  )`);
  dbWrite(`CREATE TABLE IF NOT EXISTS town_content (
    town              TEXT PRIMARY KEY,
    name              TEXT    NOT NULL DEFAULT '',
    map_image         TEXT    NOT NULL DEFAULT '',
    total_homes       INTEGER NOT NULL DEFAULT 0,
    total_residents   INTEGER NOT NULL DEFAULT 0,
    households        TEXT    NOT NULL DEFAULT '[]',
    town_locations    TEXT    NOT NULL DEFAULT '[]',
    house_map_default TEXT    NOT NULL DEFAULT '{}'
  )`);
  dbWrite(`CREATE TABLE IF NOT EXISTS region_content (
    region               TEXT PRIMARY KEY,
    name                 TEXT NOT NULL DEFAULT '',
    map_image            TEXT NOT NULL DEFAULT '',
    locations            TEXT NOT NULL DEFAULT '[]',
    location_map_default TEXT NOT NULL DEFAULT '{}'
  )`);
  dbWrite(`CREATE TABLE IF NOT EXISTS npc_sheets (
    npc_id        TEXT PRIMARY KEY,
    name          TEXT NOT NULL DEFAULT '',
    type          TEXT NOT NULL DEFAULT 'character',
    image         TEXT DEFAULT NULL,
    char_data     TEXT NOT NULL DEFAULT '{}',
    monster_data  TEXT NOT NULL DEFAULT '{}',
    notes         TEXT NOT NULL DEFAULT '[]',
    player_notes  TEXT NOT NULL DEFAULT '[]'
  )`);
  try { dbWrite("ALTER TABLE npc_sheets ADD COLUMN location TEXT NOT NULL DEFAULT ''"); } catch(_) {}
  try { dbWrite("ALTER TABLE npc_sheets ADD COLUMN premises TEXT NOT NULL DEFAULT ''"); } catch(_) {}
  try { dbWrite("ALTER TABLE npc_sheets ADD COLUMN in_party INTEGER NOT NULL DEFAULT 0"); } catch(_) {}
  // Whether this sheet shows its Monster Sheet tab. NULL = never decided, which the loader
  // resolves by inspecting monster_data (see monsterDataIsFilled) so sheets that already have
  // a real stat block keep showing it. -1 is the "not decided yet" sentinel; 0/1 are explicit.
  try { dbWrite("ALTER TABLE npc_sheets ADD COLUMN has_monster_section INTEGER NOT NULL DEFAULT -1"); } catch(_) {}
  // Mirror of the above for the CHARACTER sheet tab. A monster does not get one until
  // someone presses "Make it an NPC" — a spawned wolf should not arrive with a blank
  // character sheet. -1 = never decided, which the client resolves by looking for real
  // content in char_data, so existing sheets keep whatever tab they were using.
  try { dbWrite("ALTER TABLE npc_sheets ADD COLUMN has_char_section INTEGER NOT NULL DEFAULT -1"); } catch(_) {}
  // Protects a sheet from the throwaway-monster cleaner. Player characters, NPCs and
  // any monster the DM built by hand are undeletable; a copy spawned from a token
  // ("Bandit 4", "Wolf 17") is not, and disappears once its last token is removed.
  // Existing rows default to 1 so nothing already in the campaign can be swept — new
  // spawns explicitly write 0. The sheet has a toggle to promote a one-off.
  try { dbWrite("ALTER TABLE npc_sheets ADD COLUMN undeletable INTEGER NOT NULL DEFAULT 1"); } catch(_) {}

  // Reusable monster stat blocks. Spawning a monster copies a template's `data` into a
  // sheet's monster_data — templates are never live-linked, so editing a template does not
  // retroactively change monsters already created from it.
  //   source: 'srd' for the seeded open-license blocks, 'custom' for ones saved from a sheet.
  // Dice-roll history. Kept in the DB (not just the in-memory ring buffer) so the log
  // survives a server restart; pruned to ROLL_RETENTION_DAYS on startup and on each write.
  dbWrite(`CREATE TABLE IF NOT EXISTS roll_log (
    id      TEXT PRIMARY KEY,
    ts      INTEGER NOT NULL DEFAULT 0,
    who     TEXT NOT NULL DEFAULT '',
    action  TEXT NOT NULL DEFAULT '',
    mode    TEXT NOT NULL DEFAULT 'normal',
    total   TEXT NOT NULL DEFAULT '',
    detail  TEXT NOT NULL DEFAULT '',
    extra   TEXT,
    hidden  INTEGER NOT NULL DEFAULT 0
  )`);
  dbWrite('CREATE INDEX IF NOT EXISTS idx_roll_log_ts ON roll_log (ts)');
  // Map pings ride in the roll log as "<town>|<mapIndex>|<q>|<r>" so the panel can
  // offer a button that pans straight to the pinged hex.
  try { dbWrite("ALTER TABLE roll_log ADD COLUMN ping TEXT"); } catch(_) {}
  // Structured extras for server-made entries (Wild Magic chains, Bardic Inspiration),
  // as JSON. The panel reads it to draw follow-up buttons; plain rolls leave it null.
  try { dbWrite("ALTER TABLE roll_log ADD COLUMN meta TEXT"); } catch(_) {}
  dbWrite(`CREATE TABLE IF NOT EXISTS monster_templates (
    template_id TEXT PRIMARY KEY,
    name        TEXT NOT NULL DEFAULT '',
    source      TEXT NOT NULL DEFAULT 'custom',
    cr          TEXT NOT NULL DEFAULT '',
    type        TEXT NOT NULL DEFAULT '',
    size        TEXT NOT NULL DEFAULT '',
    data        TEXT NOT NULL DEFAULT '{}',
    created     INTEGER NOT NULL DEFAULT 0
  )`);
  try { dbWrite("ALTER TABLE town_content ADD COLUMN extra_maps TEXT NOT NULL DEFAULT '[]'"); } catch(_) {}
  try { dbWrite("ALTER TABLE town_state ADD COLUMN lore_notes TEXT NOT NULL DEFAULT '[]'"); } catch(_) {}
  // Which map the DM last had open (0 = the town's own map, 1+ = an extra map).
  // Stored per town so anyone opening the link lands on the map in play, rather
  // than always on the town map and having to switch.
  try { dbWrite("ALTER TABLE town_state ADD COLUMN active_map INTEGER NOT NULL DEFAULT 0"); } catch(_) {}

  dbWrite(`CREATE TABLE IF NOT EXISTS backgrounds (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    name           TEXT    NOT NULL UNIQUE,
    skills         TEXT    NOT NULL DEFAULT '[]',
    skill_choice   TEXT    DEFAULT NULL,
    tools          TEXT    NOT NULL DEFAULT '[]',
    tool_choice    TEXT    DEFAULT NULL,
    language_count INTEGER NOT NULL DEFAULT 0,
    feature        TEXT    NOT NULL DEFAULT '',
    feature_desc   TEXT    NOT NULL DEFAULT ''
  )`);
  seedBackgrounds();

  dbWrite(`CREATE TABLE IF NOT EXISTS equipment (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    category   TEXT    NOT NULL DEFAULT '',
    sort_order INTEGER NOT NULL DEFAULT 0,
    data       TEXT    NOT NULL DEFAULT '{}'
  )`);
  seedEquipment();

  // Races: a reference catalog (name + source + a JSON blob describing the mechanical
  // changes a race applies to a character sheet — ability increases, size, speed,
  // darkvision, granted skills, languages, and racial traits). Searched from the NPC
  // tool's Race field, mirroring the backgrounds/equipment reference tables.
  dbWrite(`CREATE TABLE IF NOT EXISTS races (
    id     INTEGER PRIMARY KEY AUTOINCREMENT,
    name   TEXT NOT NULL UNIQUE,
    source TEXT NOT NULL DEFAULT '',
    data   TEXT NOT NULL DEFAULT '{}'
  )`);
  seedRaces();

  // Feats: same reference-catalog shape as races. The JSON blob describes the feat's
  // mechanical changes and, for half-feats / Skilled / Linguist etc., the choices the
  // player makes (ability, skill, language) — applied via the same Choices machinery.
  dbWrite(`CREATE TABLE IF NOT EXISTS feats (
    id     INTEGER PRIMARY KEY AUTOINCREMENT,
    name   TEXT NOT NULL UNIQUE,
    source TEXT NOT NULL DEFAULT '',
    data   TEXT NOT NULL DEFAULT '{}'
  )`);
  seedFeats();

  // Spells: reference catalog for the sheet's spell search. `level` 0 = cantrip.
  // `desc` is intentionally empty in the built-in seed — spell rules text is not
  // hand-authored (too easy to get dice/saves/ranges subtly wrong). Import verbatim
  // text later via POST /api/spells/import; everything else is searchable meanwhile.
  dbWrite(`CREATE TABLE IF NOT EXISTS spells (
    id     INTEGER PRIMARY KEY AUTOINCREMENT,
    name   TEXT    NOT NULL UNIQUE,
    level  INTEGER NOT NULL DEFAULT 0,
    school TEXT    NOT NULL DEFAULT '',
    source TEXT    NOT NULL DEFAULT '',
    data   TEXT    NOT NULL DEFAULT '{}'
  )`);
  seedSpells();

  // Classes: basic reference shape (name, hit die, saves, proficiencies, spellcasting)
  // in the JSON blob — not full per-level tables. Seeded with the 12 PHB classes so the
  // Creation tool has something to edit; custom classes save here too.
  dbWrite(`CREATE TABLE IF NOT EXISTS classes (
    id     INTEGER PRIMARY KEY AUTOINCREMENT,
    name   TEXT NOT NULL UNIQUE,
    source TEXT NOT NULL DEFAULT '',
    data   TEXT NOT NULL DEFAULT '{}'
  )`);
  seedClasses();

  // Subclasses: one row per subclass — the rules text of every feature, its level, a
  // one-line summary, always-prepared spells, and which sheet counter a feature uses.
  // Deliberately NOT seeded from this file: the text comes from the DM's own books and
  // is imported into this (private) database with POST /api/subclasses/import, from
  // the rules-pdf-scanner folder that lives outside the web project. The public repo
  // therefore never carries it. A sheet with no row for its subclass just shows the name.
  dbWrite(`CREATE TABLE IF NOT EXISTS subclasses (
    id     INTEGER PRIMARY KEY AUTOINCREMENT,
    cls    TEXT NOT NULL,
    name   TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT '',
    data   TEXT NOT NULL DEFAULT '{}',
    UNIQUE (cls, name)
  )`);

  // Players  per-player identity for the (upcoming) player view. Each has a
  // secret link token, an optional Discord delivery target, and an assigned
  // character (npc_id) they control alongside the DM.
  dbWrite(`CREATE TABLE IF NOT EXISTS players (
    pid            TEXT PRIMARY KEY,
    name           TEXT    NOT NULL DEFAULT '',
    token          TEXT    NOT NULL DEFAULT '',
    discord_channel TEXT   NOT NULL DEFAULT '',
    discord_target TEXT    NOT NULL DEFAULT '',
    character_id   TEXT    NOT NULL DEFAULT '',
    last_seen      INTEGER NOT NULL DEFAULT 0,
    created        INTEGER NOT NULL DEFAULT 0
  )`);
  try { dbWrite("ALTER TABLE players ADD COLUMN discord_channel TEXT NOT NULL DEFAULT ''"); } catch(_) {}
  // One PC per player (2026-12-24): pc_id names which of the player's sheets is their
  // player character; the rest of character_id are companions that belong to it. The
  // ALTER only succeeds the first time, and that is the one moment the existing rows
  // are given a PC: the first CHARACTER sheet each player holds (a mule never is one).
  try {
    dbWrite("ALTER TABLE players ADD COLUMN pc_id TEXT NOT NULL DEFAULT ''");
    const typeOf = sheetTypeLookup();
    dbGetAll('SELECT pid, character_id FROM players').forEach(p => {
      const pc = firstCharacterId(charIdList(p.character_id), typeOf);
      if (pc) dbWrite('UPDATE players SET pc_id = ? WHERE pid = ?', [pc, p.pid]);
    });
  } catch(_) {}

  // Small key→value store for singleton runtime state that should survive a restart
  // (currently the live combat/initiative tracker). One row per key, JSON value.
  dbWrite(`CREATE TABLE IF NOT EXISTS kv_state (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL DEFAULT ''
  )`);

  // After kv_state exists — the seeder uses it for its run-once marker.
  seedMonsterTemplates();
  fixSeededRaces();

  flush();
}

// Built-in race rows that were seeded before the built-in itself was corrected: the
// seeder never overwrites a row, so the correction is applied here, once per race (the
// names done are kept in kv_state — a DM who later takes the skill off keeps it off).
const RACE_SEED_FIXES = [
  { name: 'Shifter (Beasthide)',   skill: 'Athletics',  trait: { name: 'Natural Athlete', desc: 'Proficiency in the Athletics skill.' } },
  { name: 'Shifter (Swiftstride)', skill: 'Acrobatics', trait: { name: 'Graceful',        desc: 'Proficiency in the Acrobatics skill.' } },
];
function fixSeededRaces() {
  const done = kvGet('race_seed_fixes', []);
  const todo = RACE_SEED_FIXES.filter(f => !done.includes(f.name));
  if (!todo.length) return;
  todo.forEach(fix => {
    const row = dbGetOne('SELECT data FROM races WHERE name = ?', [fix.name]);
    let data = null;
    try { data = row ? JSON.parse(row.data) : null; } catch (_) {}
    if (data) {
      const skills = Array.isArray(data.skills) ? data.skills : [];
      const traits = Array.isArray(data.traits) ? data.traits : [];
      if (!skills.includes(fix.skill)) data.skills = skills.concat(fix.skill);
      if (!traits.some(t => t && t.name === fix.trait.name)) data.traits = traits.concat(fix.trait);
      dbWrite('UPDATE races SET data = ? WHERE name = ?', [JSON.stringify(data), fix.name]);
    }
    done.push(fix.name);
  });
  kvSet('race_seed_fixes', done);
}

// ── generic kv_state helpers ──
function kvGet(key, fallback) {
  try { const r = dbGetOne('SELECT value FROM kv_state WHERE key = ?', [key]); return r ? JSON.parse(r.value) : fallback; }
  catch (_) { return fallback; }
}
function kvSet(key, obj) {
  dbWrite('INSERT OR REPLACE INTO kv_state (key, value) VALUES (?, ?)', [key, JSON.stringify(obj)]);
  flush();
}

// Load the bundled SRD stat blocks into monster_templates. Only inserts templates whose
// template_id is missing, so it is safe on every boot and never overwrites a DM's edits to a
// seeded block (or deletes one they removed on purpose — a deleted SRD template stays deleted
// only until the next restart; see the srd_seeded marker below).
// The seed marker is versioned: bumping SRD_SEED_VERSION re-runs the seed once on the next
// boot, which is how the list grew from a 12-monster starter set to the full SRD 5.1.
const SRD_SEED_VERSION = 2;

function seedMonsterTemplates() {
  // Seed once per version. Without this marker every restart would resurrect SRD
  // templates the DM deleted on purpose.
  if (kvGet('srd_seed_version', 0) >= SRD_SEED_VERSION) return;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(path.join(__dirname, 'srd-monsters.json'), 'utf8'));
  } catch (_) { return; }   // missing/broken seed file is not fatal — the DB just starts empty
  // The file is a bare array; older builds wrapped it in { monsters: [...] }.
  const list = Array.isArray(parsed) ? parsed : ((parsed && parsed.monsters) || []);
  let added = 0, replaced = 0;

  // SRD blocks are authoritative: they're published data, while the `book` entries were
  // OCR'd from scanned PDFs and carry known errors (bad ability scores, mangled names).
  // So a scanned template with the same name is REPLACED by its SRD version. The scanned
  // row is deleted rather than left alongside, which would show as a duplicate in every
  // picker. Custom (DM-authored) templates are never touched.
  const bookByName = new Map();
  dbGetAll("SELECT template_id, name FROM monster_templates WHERE source = 'book'")
    .forEach(r => bookByName.set(String(r.name || '').trim().toLowerCase(), r.template_id));

  list.forEach(m => {
    if (!m || !m.name) return;
    const id = 'srd_' + slug(m.name);
    const key = String(m.name).trim().toLowerCase();
    const dupe = bookByName.get(key);
    if (dupe) {
      dbWrite('DELETE FROM monster_templates WHERE template_id = ?', [dupe]);
      replaced++;
    }
    if (dbGetOne('SELECT template_id FROM monster_templates WHERE template_id = ?', [id])) return;
    // `data` is exactly what gets copied into a sheet's monster_data, so it keeps the
    // sheet's own field names (including name/size/type/cr, which the sheet also stores).
    dbWrite(
      'INSERT INTO monster_templates (template_id, name, source, cr, type, size, data, created) VALUES (?,?,?,?,?,?,?,?)',
      [id, m.name, 'srd', String(m.cr ?? ''), m.type || '', m.size || '', JSON.stringify(m), Date.now()]
    );
    added++;
  });

  kvSet('srd_seed_version', SRD_SEED_VERSION);
  kvSet('srd_seeded', true);   // kept so an older build downgrading doesn't re-seed
  if (added || replaced) {
    flush();
    console.log(`  seeded ${added} SRD monster templates` +
                (replaced ? `, replacing ${replaced} scanned duplicates` : ''));
  }
}

function seedBackgrounds() {
  const backgrounds = [
    //  PHB 
    { name: 'Acolyte',                     skills: ['Insight','Religion'],            skill_choice: null,                                                           tools: [],                                           tool_choice: null,                                          language_count: 2, feature: 'Shelter of the Faithful',  feature_desc: 'You and your companions receive free healing and care at a temple of your deity and can live at a modest lifestyle there for free. Those who share your religion will support you, and you can perform the rites of your faith.' },
    { name: 'Charlatan',                   skills: ['Deception','Sleight of Hand'],   skill_choice: null,                                                           tools: ['Disguise kit','Forgery kit'],               tool_choice: null,                                          language_count: 0, feature: 'False Identity',           feature_desc: 'You have a second identity with documentation, established acquaintances, and disguises. You can forge documents including official papers and personal letters, as long as you have seen examples of the relevant handwriting or document type.' },
    { name: 'Criminal',                    skills: ['Deception','Stealth'],           skill_choice: null,                                                           tools: ["Thieves' tools"],                            tool_choice: 'One type of gaming set',                      language_count: 0, feature: 'Criminal Contact',         feature_desc: 'You have a reliable contact who acts as your liaison to a network of criminals. You know how to get messages to and from your contact over great distances through corrupt caravan masters, seedy sailors, and local messengers.' },
    { name: 'Entertainer',                 skills: ['Acrobatics','Performance'],      skill_choice: null,                                                           tools: ['Disguise kit'],                             tool_choice: 'One type of musical instrument',              language_count: 0, feature: 'By Popular Demand',        feature_desc: 'You can always find a place to perform in an inn, tavern, circus, or noble\'s court. You receive free lodging and food of modest or comfortable standard as long as you perform each night. Your performances make you a local figure among those who have seen you.' },
    { name: 'Folk Hero',                   skills: ['Animal Handling','Survival'],    skill_choice: null,                                                           tools: ['Vehicles (land)'],                          tool_choice: "One type of artisan's tools",                 language_count: 0, feature: 'Rustic Hospitality',       feature_desc: 'Since you come from common folk, you fit in among them with ease. You can find a place to hide, rest, or recuperate among commoners, unless you have shown yourself to be a danger to them. They will shield you from the law or others searching for you, though they will not risk their lives for you.' },
    { name: 'Guild Artisan',               skills: ['Insight','Persuasion'],          skill_choice: null,                                                           tools: [],                                           tool_choice: "One type of artisan's tools",                 language_count: 1, feature: 'Guild Membership',         feature_desc: 'As an established guild member, fellow members provide lodging, food, and funeral expenses if needed. If accused of a crime, your guild will support you if a good case can be made for your innocence. You pay dues of 5 gp per month.' },
    { name: 'Hermit',                      skills: ['Medicine','Religion'],           skill_choice: null,                                                           tools: ['Herbalism kit'],                            tool_choice: null,                                          language_count: 1, feature: 'Discovery',                feature_desc: 'Your seclusion gave you access to a unique and powerful discovery  a great truth about the cosmos, the gods, powerful forces of the world, or beings of the planes. It might be damaging information or a significant secret about a powerful organization.' },
    { name: 'Noble',                       skills: ['History','Persuasion'],          skill_choice: null,                                                           tools: [],                                           tool_choice: 'One type of gaming set',                      language_count: 1, feature: 'Position of Privilege',    feature_desc: 'Thanks to your noble birth, people think the best of you. You are welcome in high society and people assume you have the right to be wherever you are. Common folk accommodate you, other nobles treat you as a peer, and you can secure an audience with a local noble if needed.' },
    { name: 'Outlander',                   skills: ['Athletics','Survival'],          skill_choice: null,                                                           tools: [],                                           tool_choice: 'One type of musical instrument',              language_count: 1, feature: 'Wanderer',                 feature_desc: 'You have an excellent memory for maps and geography and can always recall the general layout of terrain and settlements around you. You can find food and fresh water for yourself and up to five others each day, provided the land offers berries, small game, water, and so forth.' },
    { name: 'Sage',                        skills: ['Arcana','History'],              skill_choice: null,                                                           tools: [],                                           tool_choice: null,                                          language_count: 2, feature: 'Researcher',               feature_desc: 'When you try to learn or recall a piece of lore you don\'t know, you often know where and from whom you can obtain it  a library, scriptorium, university, or a learned person. Your DM might rule that the knowledge is inaccessible or that unearthing it requires an adventure.' },
    { name: 'Sailor',                      skills: ['Athletics','Perception'],        skill_choice: null,                                                           tools: ["Navigator's tools",'Vehicles (water)'],     tool_choice: null,                                          language_count: 0, feature: "Ship's Passage",           feature_desc: 'When you need to, you can secure free passage on a sailing ship for yourself and your companions. You might sail on the ship you served on, or another with which you have good relations. In return, you and your companions are expected to assist the crew during the voyage.' },
    { name: 'Soldier',                     skills: ['Athletics','Intimidation'],      skill_choice: null,                                                           tools: ['Vehicles (land)'],                          tool_choice: 'One type of gaming set',                      language_count: 0, feature: 'Military Rank',             feature_desc: 'You have a military rank recognized by soldiers loyal to your former organization. You can invoke your rank to exert influence over other soldiers, requisition simple equipment or horses for temporary use, and gain access to friendly military encampments where your rank is recognized.' },
    { name: 'Urchin',                      skills: ['Sleight of Hand','Stealth'],     skill_choice: null,                                                           tools: ['Disguise kit',"Thieves' tools"],             tool_choice: null,                                          language_count: 0, feature: 'City Secrets',             feature_desc: 'You know the secret patterns and flow of cities and can find passages that others would miss. When not in combat, you and companions you lead can travel between any two locations in a city twice as fast as normal. You know where to find black markets, street gangs, and other criminal elements.' },
    // PHB variants
    { name: 'Gladiator',                   skills: ['Acrobatics','Performance'],      skill_choice: null,                                                           tools: ["Unusual weapon (artisan's tool)"],           tool_choice: 'One type of musical instrument',              language_count: 0, feature: 'By Popular Demand',        feature_desc: 'You can always find a place to perform  arenas, fighting pits, and gladiatorial matches. You receive free lodging and food as long as you fight when asked. (Gladiator variant of Entertainer.)' },
    { name: 'Guild Merchant',              skills: ['Insight','Persuasion'],          skill_choice: null,                                                           tools: ["Navigator's tools"],                         tool_choice: null,                                          language_count: 1, feature: 'Guild Membership',         feature_desc: 'As an established merchant guild member, fellow members provide lodging and food if needed. Guilds wield political power and will support you if accused of a crime. You pay dues of 5 gp per month. (Guild Merchant variant of Guild Artisan.)' },
    { name: 'Knight',                      skills: ['History','Persuasion'],          skill_choice: null,                                                           tools: [],                                           tool_choice: 'One type of gaming set',                      language_count: 1, feature: 'Retainers',                feature_desc: 'You have three retainers loyal to your family who act as attendants or messengers. They are commoners who perform mundane tasks but will not fight for you, enter dangerous areas, or remain if frequently endangered or abused. (Knight variant of Noble.)' },
    { name: 'Pirate',                      skills: ['Athletics','Perception'],        skill_choice: null,                                                           tools: ["Navigator's tools",'Vehicles (water)'],     tool_choice: null,                                          language_count: 0, feature: 'Bad Reputation',           feature_desc: 'If you spend time in a city or town, you can get away with minor criminal offenses such as refusing to pay for food at a tavern or breaking down doors, since most people will not report your activity to the authorities. (Pirate variant of Sailor.)' },
    { name: 'Spy',                         skills: ['Deception','Stealth'],           skill_choice: null,                                                           tools: ["Thieves' tools"],                            tool_choice: 'One type of gaming set',                      language_count: 0, feature: 'Criminal Contact',         feature_desc: 'You have a reliable contact who acts as your liaison to a network of criminals. (Spy variant of Criminal.)' },
    //  SCAG 
    { name: 'City Watch',                  skills: ['Athletics','Insight'],           skill_choice: null,                                                           tools: [],                                           tool_choice: null,                                          language_count: 2, feature: "Watcher's Eye",            feature_desc: 'Your law enforcement background helps you easily locate city watch outposts and criminal dens in any community. You are able to identify official gathering places and know which establishments cater to criminals, though your reception will differ depending on the community.' },
    { name: 'Clan Crafter',                skills: ['History','Insight'],             skill_choice: null,                                                           tools: [],                                           tool_choice: "One type of artisan's tools",                 language_count: 1, feature: 'Respect of the Stout Folk', feature_desc: 'Dwarves hold clan crafters in high regard. You receive complimentary lodging and meals in settlements populated by shield dwarves or gold dwarves, and local residents may compete to provide the finest accommodations for you and your companions. (Language must be Dwarvish if not already known.)' },
    { name: 'Cloistered Scholar',          skills: ['History'],                       skill_choice: 'Choose one more skill from Arcana, Nature, or Religion',       tools: [],                                           tool_choice: null,                                          language_count: 2, feature: 'Library Access',           feature_desc: 'You have unrestricted access to most of your cloister\'s archives. Other libraries throughout the Realms typically extend professional courtesy to you, often granting preferential treatment when seeking their resources. You know your institution\'s staff and organizational structure.' },
    { name: 'Courtier',                    skills: ['Insight','Persuasion'],          skill_choice: null,                                                           tools: [],                                           tool_choice: null,                                          language_count: 2, feature: 'Court Functionary',        feature_desc: 'Your knowledge of how bureaucracies function lets you gain access to the records and inner workings of any noble court or government you encounter. You can identify influential figures and understand current political dynamics, facilitating access to information and favors.' },
    { name: 'Faction Agent',               skills: ['Insight'],                       skill_choice: 'Choose one more skill based on your faction (typically Intelligence, Wisdom, or Charisma based)', tools: [],                  tool_choice: null,                                          language_count: 2, feature: 'Safe Haven',               feature_desc: 'You have a secret network of supporters and operatives who can provide assistance on your adventures. You know secret signs and passwords to identify faction contacts who offer you access to safe houses, free room and board, or assistance finding information. Operatives will not risk their lives for you.' },
    { name: 'Far Traveler',                skills: ['Insight','Perception'],          skill_choice: null,                                                           tools: [],                                           tool_choice: 'One musical instrument or gaming set (likely from your homeland)', language_count: 1, feature: 'All Eyes on You',          feature_desc: 'Your foreign accent, mannerisms, and appearance mark you as an outsider. This curiosity can provide access to nobles, scholars, and merchants interested in your distant homeland, helping you and your companions gain entrance to places otherwise restricted to you.' },
    { name: 'Inheritor',                   skills: ['Survival'],                      skill_choice: 'Choose one more skill from Arcana, History, or Religion',      tools: [],                                           tool_choice: 'One gaming set or musical instrument',        language_count: 1, feature: 'Inheritance',              feature_desc: 'You have a specific item or piece of information passed down to you from a relative or mentor. Work with your DM to establish the inheritance\'s significance and backstory. The DM may use it as a narrative hook for quests or conflicts with those seeking to claim or conceal it.' },
    { name: 'Investigator (SCAG)',         skills: ['Insight','Investigation'],       skill_choice: null,                                                           tools: [],                                           tool_choice: null,                                          language_count: 2, feature: "Watcher's Eye",            feature_desc: 'Your investigator background helps you easily locate city watch outposts and criminal dens in any community. You know which establishments cater to criminals and where law enforcement gathers. (Variant of City Watch  Investigation replaces Athletics.)' },
    { name: 'Knight of the Order',         skills: ['Persuasion'],                    skill_choice: 'Choose one more skill from Arcana, History, Nature, or Religion (depending on your order)', tools: [],                       tool_choice: 'One gaming set or musical instrument',        language_count: 1, feature: 'Knightly Regard',          feature_desc: 'Members of your order and allied sympathizers provide you with shelter, meals, and healing when appropriate. This extends to religious communities (if your order serves a deity), civic supporters, or philosophical allies. Risk of aid may extend to local citizens rallying to a knight in need.' },
    { name: 'Mercenary Veteran',           skills: ['Athletics','Persuasion'],        skill_choice: null,                                                           tools: ['Vehicles (land)'],                          tool_choice: 'One type of gaming set',                      language_count: 0, feature: 'Mercenary Life',           feature_desc: 'You can identify mercenary companies by their emblems and know the names and reputations of their commanders. You can find taverns where mercenaries gather in any region where you speak the local language. Between adventures, you can secure mercenary work to maintain a comfortable lifestyle.' },
    { name: 'Urban Bounty Hunter',         skills: [],                                skill_choice: 'Choose two from Deception, Insight, Persuasion, and Stealth',  tools: [],                                           tool_choice: 'Choose two from gaming set, musical instrument, or thieves\' tools', language_count: 0, feature: 'Ear to the Ground',        feature_desc: 'You are in frequent contact with people in the segment of society that your chosen quarries move through. You have a reliable local contact in any city who shares information about the people and places in that area.' },
    { name: 'Uthgardt Tribe Member',       skills: ['Athletics','Survival'],          skill_choice: null,                                                           tools: [],                                           tool_choice: 'One type of musical instrument or artisan\'s tools', language_count: 1, feature: 'Uthgardt Heritage',        feature_desc: 'You can find twice as much food and water when you forage in any wilderness area. You may call upon the hospitality of your people and those allied with your tribe, including druids, nomadic elves, the Harpers, and First Circle priesthoods.' },
    { name: 'Waterdhavian Noble',          skills: ['History','Persuasion'],          skill_choice: null,                                                           tools: [],                                           tool_choice: 'One gaming set or musical instrument',        language_count: 1, feature: 'Kept in Style',            feature_desc: 'While in Waterdeep or other major cities, your noble house covers your expenses. Your name and signet are sufficient to cover most costs; inns, taverns, and festhalls are glad to record your debt and bill your family estate, granting you a comfortable lifestyle at no cost.' },
    //  Tomb of Annihilation 
    { name: 'Anthropologist',              skills: ['Insight','Religion'],            skill_choice: null,                                                           tools: [],                                           tool_choice: null,                                          language_count: 2, feature: 'Adept Linguist',          feature_desc: 'You can communicate with humanoids who don\'t share a common language with you. After observing them interacting with each other for at least one day, you learn a handful of important words, expressions, and gestures  enough to communicate on a rudimentary level despite the language barrier.' },
    { name: 'Archaeologist',               skills: ['History','Survival'],            skill_choice: null,                                                           tools: [],                                           tool_choice: "Cartographer's tools or navigator's tools",   language_count: 1, feature: 'Historical Knowledge',     feature_desc: 'When you enter a ruin or dungeon, you can determine the original purpose of the builders and identify the monsters likely to be found there. You can also assess the monetary value of art objects more than a century old.' },
    //  Ghosts of Saltmarsh 
    { name: 'Fisher',                      skills: ['History','Survival'],            skill_choice: null,                                                           tools: ['Fishing tackle'],                           tool_choice: null,                                          language_count: 1, feature: 'Harvest the Water',        feature_desc: 'You gain advantage on ability checks using fishing tackle. With access to a body of water that sustains marine life, you can maintain a moderate lifestyle and catch enough food to feed yourself and up to ten other people each day.' },
    { name: 'Marine',                      skills: ['Athletics','Survival'],          skill_choice: null,                                                           tools: ['Vehicles (land)','Vehicles (water)'],        tool_choice: null,                                          language_count: 0, feature: 'Steady',                   feature_desc: 'You can march for extended periods  up to 16 hours each day  before being subject to the effects of a forced march. You can also identify viable coastal landing routes whenever options exist, a useful skill when scouting unfamiliar shores.' },
    { name: 'Shipwright',                  skills: ['History','Perception'],          skill_choice: null,                                                           tools: ["Carpenter's tools",'Vehicles (water)'],     tool_choice: null,                                          language_count: 0, feature: "I'll Patch It!",           feature_desc: 'With carpenter\'s tools and raw wood available, you can repair a water vehicle\'s hull, restoring hit points equal to 5  your proficiency modifier. The same vessel cannot benefit from this repair again until it has been pulled ashore and undergone full repairs.' },
    { name: 'Smuggler',                    skills: ['Athletics','Deception'],         skill_choice: null,                                                           tools: ['Vehicles (water)'],                         tool_choice: null,                                          language_count: 0, feature: 'Down Low',                 feature_desc: 'You have connections within a smuggling network. When in a town or city, you and your companions can stay free of charge at safe houses that provide a poor lifestyle. Your presence at these locations can remain concealed while you stay there.' },
    //  Baldur's Gate: Descent into Avernus 
    { name: 'Faceless',                    skills: ['Deception','Intimidation'],      skill_choice: null,                                                           tools: ['Disguise kit'],                             tool_choice: null,                                          language_count: 1, feature: 'Faceless Persona',         feature_desc: 'You have a public persona  a mask identity  separate from your true self. You can change between your two personalities as often as you wish, using one to hide the other. Those who know you in one identity won\'t connect it to the other unless you expose the link yourself.' },
    //  Mythic Odysseys of Theros 
    { name: 'Athlete',                     skills: ['Acrobatics','Athletics'],        skill_choice: null,                                                           tools: ['Vehicles (land)'],                          tool_choice: null,                                          language_count: 1, feature: 'Echoes of Victory',        feature_desc: 'You have gained a reputation in your region of origin. Within 100 miles of your hometown, there is a 50% chance of finding an admirer willing to provide information and shelter. Between adventures, you can maintain a comfortable lifestyle by competing in athletic events.' },
    //  The Wild Beyond the Witchlight 
    { name: 'Feylost',                     skills: ['Deception','Survival'],          skill_choice: null,                                                           tools: [],                                           tool_choice: 'One type of musical instrument',              language_count: 1, feature: 'Feywild Connection',       feature_desc: 'Your mannerisms and knowledge of fey customs are recognized by natives of the Feywild, who see you as one of their own. Friendly fey creatures encountered there will grant you favor and assistance. (Language must be Elvish, Gnomish, Goblin, or Sylvan.) You also receive the Fey Mark feature  a distinctive physical transformation from your time in the Feywild.' },
    { name: 'Witchlight Hand',             skills: ['Performance','Sleight of Hand'], skill_choice: null,                                                           tools: [],                                           tool_choice: 'Disguise kit or one type of musical instrument', language_count: 1, feature: 'Carnival Companion',       feature_desc: 'Over the years you have earned the friendship of another carnival fixture. Roll a d8 to determine your companion  ranging from fellow performers to magical creatures like blink dogs, sprites, or wisps of light. This companion remains with you while in the carnival but won\'t leave it voluntarily.' },
    //  Van Richten's Guide to Ravenloft 
    { name: 'Haunted One',                 skills: [],                                skill_choice: 'Choose two from Arcana, Investigation, Religion, or Survival', tools: [],                                           tool_choice: null,                                          language_count: 2, feature: 'Heart of Darkness',        feature_desc: 'Those who look into your eyes can see that you have faced unimaginable horror and that you are no stranger to darkness. Commoners will provide you with aid and even take up arms alongside you against enemies, provided you haven\'t proven yourself a danger to them. (One language must be exotic: Abyssal, Celestial, Deep Speech, Draconic, Infernal, Primordial, Sylvan, or Undercommon.)' },
    { name: 'Investigator (VRGR)',         skills: [],                                skill_choice: 'Choose two from Insight, Investigation, or Perception',        tools: ['Disguise kit',"Thieves' tools"],             tool_choice: null,                                          language_count: 0, feature: 'Official Inquiry',         feature_desc: 'You can quickly gain access to crime scenes, eyewitnesses, and official records pertaining to your investigation. Those not involved in your investigation avoid impeding you. You have a reputation with local law enforcement who view you as either a helpful ally or a troublesome obstacle.' },
    //  Eberron: Rising from the Last War 
    { name: 'House Agent',                 skills: ['Investigation','Persuasion'],    skill_choice: null,                                                           tools: [],                                           tool_choice: 'Two proficiencies from your dragonmarked house\'s tool table (e.g. alchemist\'s supplies, tinker\'s tools, forgery kit, thieves\' tools, vehicles)', language_count: 0, feature: 'House Connections',        feature_desc: 'While in a city with a house enclave, you have access to resources and lodging for you and your friends. Your house typically supplies necessary equipment and transportation for assigned missions. Contacts throughout your house can provide assistance depending on your current standing with them.' },
    //  Bigby Presents: Glory of the Giants 
    { name: 'Giant Foundling',             skills: ['Intimidation','Survival'],       skill_choice: null,                                                           tools: [],                                           tool_choice: null,                                          language_count: 1, feature: 'Strike of the Giants',     feature_desc: 'You gain the Strike of the Giants feat, reflecting your giant-influenced upbringing and granting you a powerful combat strike tied to your giant heritage. You also learn the Giant language; the free language choice above is one additional language of your choice.' },
    { name: 'Rune Carver',                 skills: ['History','Perception'],          skill_choice: null,                                                           tools: [],                                           tool_choice: "One set of artisan's tools",                  language_count: 0, feature: 'Rune Shaper',              feature_desc: 'You gain the Rune Shaper feat, granting access to supernatural runecraft abilities originating with giants. You also learn the Giant language  add it to the Proficiencies & Languages section manually.' },
    //  The Book of Many Things 
    { name: 'Rewarded',                    skills: ['Insight','Persuasion'],          skill_choice: null,                                                           tools: [],                                           tool_choice: 'One gaming set',                              language_count: 1, feature: "Fortune's Favor",          feature_desc: 'You gain one feat of your choice from the following: Lucky, Magic Initiate, or Skilled. The chosen feat reflects how your life transformed  whether through magical means, gambling success, or acquired knowledge  after receiving your reward.' },
    { name: 'Ruined',                      skills: ['Stealth','Survival'],            skill_choice: null,                                                           tools: [],                                           tool_choice: 'One gaming set',                              language_count: 1, feature: 'Still Standing',           feature_desc: 'You gain one feat of your choice from the following: Alert, Skilled, or Tough. Alert represents staying vigilant for opportunities, Skilled reflects doubled efforts to reclaim your former status, and Tough demonstrates stoic perseverance through hardship and significant misfortune.' },
    //  Acquisitions Incorporated 
    { name: "Celebrity Adventurer's Scion", skills: ['Perception','Performance'],    skill_choice: null,                                                           tools: ['Disguise kit'],                             tool_choice: null,                                          language_count: 2, feature: 'Name Dropping',            feature_desc: 'You can leverage connections with influential figures throughout the realm to obtain modest support from significant NPCs at the DM\'s discretion. Common people show respect to you, and tales of your famous parent\'s exploits can earn you complimentary meals or lodging.' },
    { name: 'Failed Merchant',             skills: ['Investigation','Persuasion'],    skill_choice: null,                                                           tools: [],                                           tool_choice: "One type of artisan's tools",                 language_count: 1, feature: 'Supply Chain',             feature_desc: 'From your time as a merchant, you retain connections with wholesalers, suppliers, and other merchants and entrepreneurs. You can call upon these connections when looking for items or information, and you know where to find deals and who to talk to in commercial circles.' },
    { name: 'Gambler',                     skills: ['Deception','Insight'],           skill_choice: null,                                                           tools: [],                                           tool_choice: 'One type of gaming set',                      language_count: 1, feature: 'Never Tell Me the Odds',   feature_desc: 'During downtime involving games of chance or tactical planning, you can get a solid sense of which choice is likely the best one and which opportunities seem too good to be true, at the DM\'s determination. Your instincts for probability are keen.' },
    { name: 'Plaintiff',                   skills: ['Medicine','Persuasion'],         skill_choice: null,                                                           tools: [],                                           tool_choice: "One type of artisan's tools",                 language_count: 1, feature: 'Legalese',                 feature_desc: 'You have knowledge of your local legal system and can employ sophisticated legal terminology to intimidate or deceive common folk who lack legal expertise, potentially obtaining favors or special treatment by making your position sound more legally sound than it may actually be.' },
    { name: 'Rival Intern',                skills: ['History','Investigation'],       skill_choice: null,                                                           tools: [],                                           tool_choice: "One type of artisan's tools",                 language_count: 1, feature: 'Inside Informant',         feature_desc: 'You maintain connections to your previous employer or other groups you dealt with during your prior employment. You can reach out to these contacts to obtain information, subject to the DM\'s approval regarding what intelligence becomes available to you.' },
    //  Plane Shift: Amonkhet 
    { name: 'Initiate',                    skills: ['Athletics','Intimidation'],      skill_choice: null,                                                           tools: ['Vehicles (land)'],                          tool_choice: 'One type of gaming set',                      language_count: 0, feature: 'Trial of the Five Gods',   feature_desc: 'You have constant access to training, along with shelter and meals provided by servitor mummies under vizier supervision, in preparation for the five trials. These benefits are conditional  you must obey Naktamun\'s societal norms, train, obey the gods\' orders, and follow vizier instructions.' },
    { name: 'Vizier',                      skills: ['History','Religion'],            skill_choice: null,                                                           tools: [],                                           tool_choice: "One type of artisan's tools and one musical instrument", language_count: 0, feature: 'Voice of Authority',       feature_desc: 'As a representative of your deity, your authority commands respect. Initiates are expected to obey your commands and defer to your judgment. However, abusing this power may result in divine punishment from your god.' },
    { name: 'Dissenter',                   skills: [],                                skill_choice: 'Use Initiate skills (Athletics, Intimidation) or Vizier skills (History, Religion) depending on which background you were before becoming a dissenter', tools: [], tool_choice: 'Use Initiate tools or Vizier tools depending on your base background', language_count: 0, feature: 'Shelter of Dissenters',    feature_desc: 'You can find a place to hide, rest, or recuperate among other dissenters. They will help shield you from those who hunt you, possibly even risking their lives for you. You lose the feature of your base background (Initiate or Vizier) and replace it with this one.' },
  ];
  const insertBackground =
    `INSERT OR IGNORE INTO backgrounds (name,skills,skill_choice,tools,tool_choice,language_count,feature,feature_desc)
     VALUES (?,?,?,?,?,?,?,?)`;
  backgrounds.forEach(b => {
    dbWrite(insertBackground, [
      b.name,
      JSON.stringify(b.skills),
      b.skill_choice,
      JSON.stringify(b.tools),
      b.tool_choice,
      b.language_count,
      b.feature,
      b.feature_desc,
    ]);
  });

  // Prune orphaned loc_pos keys (visibility entries for location IDs that no longer exist).
  // These arise when a custom location is re-added to the DB under a different ID than its
  // original localStorage ID (e.g., Tumblerock Pass was ID 31 in localStorage, ID 30 in DB).
  try {
    const validIdsByRegion = {};
    dbGetAll('SELECT region, locations FROM region_content').forEach(r => {
      const rawLocs = safeJson(r.locations, []);
      validIdsByRegion[r.region] = new Set((Array.isArray(rawLocs) ? rawLocs : []).map(l => String(l.id)));
    });
    const specialKeys = new Set(['__party__', '__hexgrid__']);
    dbGetAll("SELECT town, loc_pos FROM town_state WHERE town LIKE '%_atlas'").forEach(r => {
      const validIds = validIdsByRegion[r.town.replace(/_atlas$/, '')];
      if (!validIds) return;
      const locPos = safeJson(r.loc_pos, {});
      let changed = false;
      Object.keys(locPos).forEach(k => {
        if (!specialKeys.has(k) && !validIds.has(k)) { delete locPos[k]; changed = true; }
      });
      if (changed) dbWrite('UPDATE town_state SET loc_pos = ? WHERE town = ?', [JSON.stringify(locPos), r.town]);
    });
  } catch(e) { console.error('locPos migration error:', e); }

  flush();
}

//  DEFAULT EQUIPMENT (seed for the equipment table; consumed by the NPC tool) 
const DEFAULT_EQUIPMENT = {
  weapons:[
    {name:'Club',cost:'1 sp',damage:'1d4',damageType:'bludgeoning',weight:2,type:'simple',properties:'light',edition:'5e'},
    {name:'Dagger',cost:'2 gp',damage:'1d4',damageType:'piercing',weight:1,type:'simple',properties:'finesse, light, thrown (20/60)',edition:'5e'},
    {name:'Greatclub',cost:'2 sp',damage:'1d8',damageType:'bludgeoning',weight:10,type:'simple',properties:'two-handed',edition:'5e'},
    {name:'Handaxe',cost:'5 gp',damage:'1d6',damageType:'slashing',weight:2,type:'simple',properties:'light, thrown (20/60)',edition:'5e'},
    {name:'Javelin',cost:'5 sp',damage:'1d6',damageType:'piercing',weight:2,type:'simple',properties:'thrown (30/120)',edition:'5e'},
    {name:'Light Hammer',cost:'2 gp',damage:'1d4',damageType:'bludgeoning',weight:2,type:'simple',properties:'light, thrown (20/60)',edition:'5e'},
    {name:'Mace',cost:'5 gp',damage:'1d6',damageType:'bludgeoning',weight:4,type:'simple',properties:'',edition:'5e'},
    {name:'Quarterstaff',cost:'2 sp',damage:'1d6',damageType:'bludgeoning',weight:4,type:'simple',properties:'versatile (1d8)',edition:'5e'},
    {name:'Sickle',cost:'1 gp',damage:'1d4',damageType:'slashing',weight:2,type:'simple',properties:'light',edition:'5e'},
    {name:'Spear',cost:'1 gp',damage:'1d6',damageType:'piercing',weight:3,type:'simple',properties:'thrown (20/60), versatile (1d8)',edition:'5e'},
    {name:'Light Crossbow',cost:'25 gp',damage:'1d8',damageType:'piercing',weight:5,type:'simple',properties:'ammunition (80/320), loading, two-handed',edition:'5e'},
    {name:'Dart',cost:'5 cp',damage:'1d4',damageType:'piercing',weight:0.25,type:'simple',properties:'finesse, thrown (20/60)',edition:'5e'},
    {name:'Shortbow',cost:'25 gp',damage:'1d6',damageType:'piercing',weight:2,type:'simple',properties:'ammunition (80/320), two-handed',edition:'5e'},
    {name:'Sling',cost:'1 sp',damage:'1d4',damageType:'bludgeoning',weight:0,type:'simple',properties:'ammunition (30/120)',edition:'5e'},
    {name:'Battleaxe',cost:'10 gp',damage:'1d8',damageType:'slashing',weight:4,type:'martial',properties:'versatile (1d10)',edition:'5e'},
    {name:'Flail',cost:'10 gp',damage:'1d8',damageType:'bludgeoning',weight:2,type:'martial',properties:'',edition:'5e'},
    {name:'Glaive',cost:'20 gp',damage:'1d10',damageType:'slashing',weight:6,type:'martial',properties:'heavy, reach, two-handed',edition:'5e'},
    {name:'Greataxe',cost:'30 gp',damage:'1d12',damageType:'slashing',weight:7,type:'martial',properties:'heavy, two-handed',edition:'5e'},
    {name:'Greatsword',cost:'50 gp',damage:'2d6',damageType:'slashing',weight:6,type:'martial',properties:'heavy, two-handed',edition:'5e'},
    {name:'Halberd',cost:'20 gp',damage:'1d10',damageType:'slashing',weight:6,type:'martial',properties:'heavy, reach, two-handed',edition:'5e'},
    {name:'Lance',cost:'10 gp',damage:'1d12',damageType:'piercing',weight:6,type:'martial',properties:'reach, special',edition:'5e'},
    {name:'Longsword',cost:'15 gp',damage:'1d8',damageType:'slashing',weight:3,type:'martial',properties:'versatile (1d10)',edition:'5e'},
    {name:'Maul',cost:'10 gp',damage:'2d6',damageType:'bludgeoning',weight:10,type:'martial',properties:'heavy, two-handed',edition:'5e'},
    {name:'Morningstar',cost:'15 gp',damage:'1d8',damageType:'piercing',weight:4,type:'martial',properties:'',edition:'5e'},
    {name:'Pike',cost:'5 gp',damage:'1d10',damageType:'piercing',weight:18,type:'martial',properties:'heavy, reach, two-handed',edition:'5e'},
    {name:'Rapier',cost:'25 gp',damage:'1d8',damageType:'piercing',weight:2,type:'martial',properties:'finesse',edition:'5e'},
    {name:'Scimitar',cost:'25 gp',damage:'1d6',damageType:'slashing',weight:3,type:'martial',properties:'finesse, light',edition:'5e'},
    {name:'Shortsword',cost:'10 gp',damage:'1d6',damageType:'piercing',weight:2,type:'martial',properties:'finesse, light',edition:'5e'},
    {name:'Trident',cost:'5 gp',damage:'1d6',damageType:'piercing',weight:4,type:'martial',properties:'thrown (20/60), versatile (1d8)',edition:'5e'},
    {name:'War Pick',cost:'5 gp',damage:'1d8',damageType:'piercing',weight:2,type:'martial',properties:'',edition:'5e'},
    {name:'Warhammer',cost:'15 gp',damage:'1d8',damageType:'bludgeoning',weight:2,type:'martial',properties:'versatile (1d10)',edition:'5e'},
    {name:'Whip',cost:'2 gp',damage:'1d4',damageType:'slashing',weight:3,type:'martial',properties:'finesse, reach',edition:'5e'},
    {name:'Blowgun',cost:'10 gp',damage:'1',damageType:'piercing',weight:1,type:'martial',properties:'ammunition (25/100), loading',edition:'5e'},
    {name:'Hand Crossbow',cost:'75 gp',damage:'1d6',damageType:'piercing',weight:3,type:'martial',properties:'ammunition (30/120), light, loading',edition:'5e'},
    {name:'Heavy Crossbow',cost:'50 gp',damage:'1d10',damageType:'piercing',weight:18,type:'martial',properties:'ammunition (100/400), heavy, loading, two-handed',edition:'5e'},
    {name:'Longbow',cost:'50 gp',damage:'1d8',damageType:'piercing',weight:2,type:'martial',properties:'ammunition (150/600), heavy, two-handed',edition:'5e'},
    {name:'Net',cost:'1 gp',damage:'',damageType:'',weight:3,type:'martial',properties:'special, thrown (5/15)',edition:'5e'},
    {name:'Bastard Sword',cost:'35 gp',damage:'1d10',damageType:'slashing',weight:6,type:'exotic',properties:'versatile (two-handed)',edition:'3.5e'},
    {name:'Dwarven Waraxe',cost:'30 gp',damage:'1d10',damageType:'slashing',weight:8,type:'exotic',properties:'versatile (two-handed)',edition:'3.5e'},
    {name:'Spiked Chain',cost:'25 gp',damage:'2d4',damageType:'piercing',weight:10,type:'exotic',properties:'disarm, reach, trip',edition:'3.5e'},
    {name:'Two-Bladed Sword',cost:'100 gp',damage:'1d8',damageType:'slashing',weight:10,type:'exotic',properties:'double weapon (1d8/1d8)',edition:'3.5e'},
    {name:'Orc Double Axe',cost:'60 gp',damage:'1d8',damageType:'slashing',weight:15,type:'exotic',properties:'double weapon',edition:'3.5e'},
    {name:'Gnome Hooked Hammer',cost:'20 gp',damage:'1d6',damageType:'bludgeoning',weight:6,type:'exotic',properties:'double weapon (1d4 piercing), trip',edition:'3.5e'},
    {name:'Dire Flail',cost:'90 gp',damage:'1d8',damageType:'bludgeoning',weight:10,type:'exotic',properties:'double weapon, disarm',edition:'3.5e'},
    {name:'Sai',cost:'1 gp',damage:'1d4',damageType:'piercing',weight:1,type:'exotic',properties:'disarm',edition:'3.5e'},
    {name:'Kama',cost:'2 gp',damage:'1d6',damageType:'slashing',weight:2,type:'exotic',properties:'trip',edition:'3.5e'},
    {name:'Nunchaku',cost:'2 gp',damage:'1d6',damageType:'bludgeoning',weight:2,type:'exotic',properties:'disarm',edition:'3.5e'},
    {name:'Siangham',cost:'3 gp',damage:'1d6',damageType:'piercing',weight:1,type:'exotic',properties:'',edition:'3.5e'},
    {name:'Bolas',cost:'5 gp',damage:'1d4',damageType:'bludgeoning',weight:2,type:'exotic',properties:'thrown (10/20), trip',edition:'3.5e'},
    {name:'Shuriken',cost:'1 gp',damage:'1d2',damageType:'piercing',weight:0.5,type:'exotic',properties:'thrown (10/30) x5',edition:'3.5e'},
    {name:'Repeating Light Crossbow',cost:'250 gp',damage:'1d8',damageType:'piercing',weight:6,type:'exotic',properties:'ammunition (80/320)',edition:'3.5e'},
    {name:'Repeating Heavy Crossbow',cost:'400 gp',damage:'1d10',damageType:'piercing',weight:12,type:'exotic',properties:'ammunition (120/480)',edition:'3.5e'},
    {name:'Elven Thinblade',cost:'100 gp',damage:'1d8',damageType:'slashing',weight:2,type:'exotic',properties:'finesse',edition:'3.5e'},
    {name:'Elven Courtblade',cost:'150 gp',damage:'1d10',damageType:'slashing',weight:4,type:'exotic',properties:'two-handed, finesse',edition:'3.5e'},
    {name:'Gnome Quickrazor',cost:'100 gp',damage:'1d4',damageType:'piercing',weight:1,type:'exotic',properties:'finesse, light',edition:'3.5e'},
    {name:'Halfling Skiprock',cost:'1 gp',damage:'1d4',damageType:'bludgeoning',weight:0,type:'exotic',properties:'thrown (10/20)',edition:'3.5e'},
    {name:'Dwarven Urgosh',cost:'50 gp',damage:'1d8',damageType:'slashing',weight:12,type:'exotic',properties:'double weapon (1d6 piercing)',edition:'3.5e'},
  ],
  armor:[
    {name:'Padded',cost:'5 gp',ac:11,weight:8,type:'light',strength:0,notes:'Stealth disadvantage',edition:'5e'},
    {name:'Leather',cost:'10 gp',ac:11,weight:10,type:'light',strength:0,notes:'',edition:'5e'},
    {name:'Studded Leather',cost:'45 gp',ac:12,weight:13,type:'light',strength:0,notes:'',edition:'5e'},
    {name:'Hide',cost:'10 gp',ac:12,weight:12,type:'medium',strength:0,notes:'Max Dex +2',edition:'5e'},
    {name:'Chain Shirt',cost:'50 gp',ac:13,weight:20,type:'medium',strength:0,notes:'Max Dex +2',edition:'5e'},
    {name:'Scale Mail',cost:'50 gp',ac:14,weight:45,type:'medium',strength:0,notes:'Max Dex +2; stealth disadvantage',edition:'5e'},
    {name:'Breastplate',cost:'400 gp',ac:14,weight:20,type:'medium',strength:0,notes:'Max Dex +2',edition:'5e'},
    {name:'Half Plate',cost:'750 gp',ac:15,weight:40,type:'medium',strength:0,notes:'Max Dex +2; stealth disadvantage',edition:'5e'},
    {name:'Ring Mail',cost:'30 gp',ac:14,weight:40,type:'heavy',strength:0,notes:'Stealth disadvantage',edition:'5e'},
    {name:'Chain Mail',cost:'75 gp',ac:16,weight:55,type:'heavy',strength:13,notes:'Stealth disadvantage',edition:'5e'},
    {name:'Splint',cost:'200 gp',ac:17,weight:60,type:'heavy',strength:15,notes:'Stealth disadvantage',edition:'5e'},
    {name:'Plate',cost:'1500 gp',ac:18,weight:65,type:'heavy',strength:15,notes:'Stealth disadvantage',edition:'5e'},
    {name:'Shield',cost:'10 gp',ac:2,weight:6,type:'shield',strength:0,notes:'+2 AC bonus',edition:'5e'},
    {name:'Banded Mail',cost:'250 gp',ac:16,weight:35,type:'heavy',strength:0,notes:'Stealth disadvantage [3.5e]',edition:'3.5e'},
    {name:'Mithral Shirt',cost:'1100 gp',ac:13,weight:10,type:'light',strength:0,notes:'Max Dex +6 [3.5e]',edition:'3.5e'},
    {name:'Adamantine Full Plate',cost:'16500 gp',ac:18,weight:50,type:'heavy',strength:0,notes:'Negates critical hits [3.5e]',edition:'3.5e'},
  ],
  utility:[
    {name:'Abacus',cost:'2 gp',weight:2,notes:'',edition:'5e'},
    {name:'Acid (vial)',cost:'25 gp',weight:1,notes:'2d6 acid damage on hit',edition:'5e'},
    {name:"Alchemist's Fire",cost:'50 gp',weight:1,notes:'1d4 fire damage + 1d4/turn until extinguished',edition:'5e'},
    {name:'Antitoxin',cost:'50 gp',weight:0,notes:'Advantage vs. poison for 1 hour',edition:'5e'},
    {name:'Arcane Focus (Crystal)',cost:'10 gp',weight:1,notes:'Channels arcane spells',edition:'5e'},
    {name:'Arcane Focus (Orb)',cost:'20 gp',weight:3,notes:'Channels arcane spells',edition:'5e'},
    {name:'Arcane Focus (Rod)',cost:'10 gp',weight:2,notes:'Channels arcane spells',edition:'5e'},
    {name:'Arcane Focus (Staff)',cost:'5 gp',weight:4,notes:'Channels arcane spells',edition:'5e'},
    {name:'Arcane Focus (Wand)',cost:'10 gp',weight:1,notes:'Channels arcane spells',edition:'5e'},
    // HOMEBREW, not a mistake: there is no plain "Arrows" or "Crossbow Bolts" item. Arrows and
    // bolts are named by their head (see HOMEBREW_RULES.md), and the ordinary one is the steel tip.
    {name:'Steel Arrows (20)',cost:'1 gp',weight:1,notes:'Ammunition for bows — 20 steel-tipped arrows, the ordinary arrow (homebrew: arrows are named by their head)',edition:'5e'},
    {name:'Backpack',cost:'2 gp',weight:5,notes:'Holds 1 cubic foot / 30 lbs',edition:'5e'},
    {name:'Ball Bearings (1,000)',cost:'1 gp',weight:2,notes:'DC 10 Dex save or fall prone in 10x10 area',edition:'5e'},
    {name:'Barrel',cost:'2 gp',weight:70,notes:'Holds 40 gallons liquid or 4 cubic feet solid',edition:'5e'},
    {name:'Basket',cost:'4 sp',weight:2,notes:'Holds 2 cubic feet / 40 lbs',edition:'5e'},
    {name:'Bedroll',cost:'1 gp',weight:7,notes:'',edition:'5e'},
    {name:'Bell',cost:'1 gp',weight:0,notes:'',edition:'5e'},
    {name:'Blanket',cost:'5 sp',weight:3,notes:'',edition:'5e'},
    {name:'Block and Tackle',cost:'1 gp',weight:5,notes:'Hoists four times normal lifting capacity',edition:'5e'},
    {name:'Blowgun Needles (50)',cost:'1 gp',weight:1,notes:'Ammunition for blowgun',edition:'5e'},
    {name:'Book',cost:'25 gp',weight:5,notes:'Contains written or illustrated content',edition:'5e'},
    {name:'Bottle, Glass',cost:'2 gp',weight:2,notes:'Holds 1.5 pints',edition:'5e'},
    {name:'Bucket',cost:'5 cp',weight:2,notes:'Holds 3 gallons liquid or 0.5 cubic foot solid',edition:'5e'},
    {name:'Caltrops (20)',cost:'1 gp',weight:2,notes:'DC 15 Dex save or stop + 1 piercing damage in 5x5 area',edition:'5e'},
    {name:'Candle',cost:'1 cp',weight:0,notes:'Bright 5 ft, dim 10 ft for 1 hour',edition:'5e'},
    {name:'Case, Crossbow Bolt',cost:'1 gp',weight:1,notes:'Holds 20 bolts',edition:'5e'},
    {name:'Case, Map or Scroll',cost:'1 gp',weight:1,notes:'Holds 10 sheets paper or 5 sheets parchment',edition:'5e'},
    {name:'Chain (10 ft)',cost:'5 gp',weight:10,notes:'10 HP, burst DC 20 Strength',edition:'5e'},
    {name:'Chalk',cost:'1 cp',weight:0,notes:'',edition:'5e'},
    {name:'Chest',cost:'5 gp',weight:25,notes:'Holds 12 cubic feet / 300 lbs',edition:'5e'},
    {name:"Climber's Kit",cost:'25 gp',weight:12,notes:'Pitons, boot tips, gloves, harness; anchor within 25 ft',edition:'5e'},
    {name:'Clothes, Common',cost:'5 sp',weight:3,notes:'',edition:'5e'},
    {name:'Clothes, Costume',cost:'5 gp',weight:4,notes:'',edition:'5e'},
    {name:'Clothes, Fine',cost:'15 gp',weight:6,notes:'',edition:'5e'},
    {name:"Clothes, Traveler's",cost:'2 gp',weight:4,notes:'',edition:'5e'},
    {name:'Component Pouch',cost:'25 gp',weight:2,notes:'Holds spell material components',edition:'5e'},
    {name:'Steel Crossbow Bolts (20)',cost:'1 gp',weight:1.5,notes:'Ammunition for crossbows — 20 steel-tipped bolts, the ordinary bolt (homebrew: bolts are named by their head)',edition:'5e'},
    {name:'Crowbar',cost:'2 gp',weight:5,notes:'Advantage on Strength checks for prying',edition:'5e'},
    {name:'Disguise Kit',cost:'25 gp',weight:3,notes:'',edition:'5e'},
    {name:'Druidic Focus (Mistletoe)',cost:'1 gp',weight:0,notes:'Channels druid spells',edition:'5e'},
    {name:'Druidic Focus (Totem)',cost:'1 gp',weight:0,notes:'Channels druid spells',edition:'5e'},
    {name:'Druidic Focus (Staff)',cost:'5 gp',weight:4,notes:'Channels druid spells',edition:'5e'},
    {name:'Druidic Focus (Wand)',cost:'10 gp',weight:1,notes:'Channels druid spells',edition:'5e'},
    {name:'Fishing Tackle',cost:'1 gp',weight:4,notes:'Rod, line, bobbers, hooks, sinkers, lures, netting',edition:'5e'},
    {name:'Flask or Tankard',cost:'2 cp',weight:1,notes:'Holds 1 pint',edition:'5e'},
    {name:'Forgery Kit',cost:'15 gp',weight:5,notes:'',edition:'5e'},
    {name:'Grappling Hook',cost:'2 gp',weight:4,notes:'',edition:'5e'},
    {name:'Hammer',cost:'1 gp',weight:3,notes:'',edition:'5e'},
    {name:'Hammer, Sledge',cost:'2 gp',weight:10,notes:'',edition:'5e'},
    {name:"Healer's Kit",cost:'5 gp',weight:3,notes:'10 uses; stabilize creature at 0 HP',edition:'5e'},
    {name:'Herbalism Kit',cost:'5 gp',weight:3,notes:'',edition:'5e'},
    {name:'Holy Symbol (Amulet)',cost:'5 gp',weight:1,notes:'',edition:'5e'},
    {name:'Holy Symbol (Emblem)',cost:'5 gp',weight:0,notes:'',edition:'5e'},
    {name:'Holy Symbol (Reliquary)',cost:'5 gp',weight:2,notes:'',edition:'5e'},
    {name:'Holy Water',cost:'25 gp',weight:1,notes:'2d6 radiant damage to fiend/undead',edition:'5e'},
    {name:'Hourglass',cost:'25 gp',weight:1,notes:'Measures time passage',edition:'5e'},
    {name:'Hunting Trap',cost:'5 gp',weight:25,notes:'DC 13 Dex save or 1d4 piercing + restrained',edition:'5e'},
    {name:'Ink (1 oz)',cost:'10 gp',weight:0,notes:'',edition:'5e'},
    {name:'Ink Pen',cost:'2 cp',weight:0,notes:'',edition:'5e'},
    {name:'Jug or Pitcher',cost:'2 cp',weight:4,notes:'Holds 1 gallon',edition:'5e'},
    {name:'Ladder (10 ft)',cost:'1 sp',weight:25,notes:'',edition:'5e'},
    {name:'Lamp',cost:'5 sp',weight:1,notes:'Bright 15 ft, dim 30 ft; 6 hours per flask',edition:'5e'},
    {name:'Lantern, Bullseye',cost:'10 gp',weight:2,notes:'Bright 60-ft cone, dim 60 ft; 6 hours',edition:'5e'},
    {name:'Lantern, Hooded',cost:'5 gp',weight:2,notes:'Bright 30 ft, dim 30 ft; lowers to 5-ft radius',edition:'5e'},
    {name:'Lock',cost:'10 gp',weight:1,notes:'Pick DC 15 Dexterity',edition:'5e'},
    {name:'Magnifying Glass',cost:'100 gp',weight:0,notes:'Advantage appraising small items; fire-starting',edition:'5e'},
    {name:'Manacles',cost:'2 gp',weight:6,notes:'Escape DC 20 Dex, break DC 20 Str; 15 HP',edition:'5e'},
    {name:'Mess Kit',cost:'2 sp',weight:1,notes:'Cup, cutlery, cooking pan, plate',edition:'5e'},
    {name:'Mirror, Steel',cost:'5 gp',weight:0.5,notes:'',edition:'5e'},
    {name:'Oil (flask)',cost:'1 sp',weight:1,notes:'Burns 2 rounds, deals 5 fire damage in 5x5 area',edition:'5e'},
    {name:'Paper',cost:'2 sp',weight:0,notes:'',edition:'5e'},
    {name:'Parchment',cost:'1 sp',weight:0,notes:'',edition:'5e'},
    {name:'Perfume',cost:'5 gp',weight:0,notes:'',edition:'5e'},
    {name:"Pick, Miner's",cost:'2 gp',weight:10,notes:'',edition:'5e'},
    {name:'Piton',cost:'5 cp',weight:0.25,notes:'',edition:'5e'},
    {name:"Poisoner's Kit",cost:'50 gp',weight:2,notes:'',edition:'5e'},
    {name:'Poison, Basic',cost:'100 gp',weight:0,notes:'Coats one weapon; DC 10 save or 1d4 poison damage',edition:'5e'},
    {name:'Pole (10 ft)',cost:'5 cp',weight:7,notes:'',edition:'5e'},
    {name:'Pot, Iron',cost:'2 gp',weight:10,notes:'Holds 1 gallon',edition:'5e'},
    {name:'Potion of Healing',cost:'50 gp',weight:0.5,notes:'Restores 2d4+2 HP',edition:'5e'},
    {name:'Pouch',cost:'5 sp',weight:1,notes:'Holds 20 sling bullets or 50 blowgun needles',edition:'5e'},
    {name:'Quiver',cost:'1 gp',weight:1,notes:'Holds 20 arrows',edition:'5e'},
    {name:'Ram, Portable',cost:'4 gp',weight:35,notes:'+4 bonus breaking down doors',edition:'5e'},
    {name:'Rations (1 day)',cost:'5 sp',weight:2,notes:'Dry foods for travel',edition:'5e'},
    {name:'Robes',cost:'1 gp',weight:4,notes:'',edition:'5e'},
    {name:'Rope, Hempen (50 ft)',cost:'1 gp',weight:10,notes:'2 HP, burst DC 17 Strength',edition:'5e'},
    {name:'Rope, Silk (50 ft)',cost:'10 gp',weight:5,notes:'2 HP, burst DC 17 Strength',edition:'5e'},
    {name:'Sack',cost:'1 cp',weight:0.5,notes:'Holds 1 cubic foot / 30 lbs',edition:'5e'},
    {name:"Scale, Merchant's",cost:'5 gp',weight:3,notes:'Balance, pans, weights up to 2 lbs',edition:'5e'},
    {name:'Sealing Wax',cost:'5 sp',weight:0,notes:'',edition:'5e'},
    {name:'Shovel',cost:'2 gp',weight:5,notes:'',edition:'5e'},
    {name:'Signal Whistle',cost:'5 cp',weight:0,notes:'',edition:'5e'},
    {name:'Signet Ring',cost:'5 gp',weight:0,notes:'',edition:'5e'},
    {name:'Sling Bullets (20)',cost:'4 cp',weight:1.5,notes:'Ammunition for slings',edition:'5e'},
    {name:'Soap',cost:'2 cp',weight:0,notes:'',edition:'5e'},
    {name:'Spellbook',cost:'50 gp',weight:3,notes:'Leather tome with 100 blank vellum pages',edition:'5e'},
    {name:'Spikes, Iron (10)',cost:'1 gp',weight:5,notes:'',edition:'5e'},
    {name:'Spyglass',cost:'1000 gp',weight:1,notes:'Magnifies objects to twice size',edition:'5e'},
    {name:'Tent, Two-Person',cost:'2 gp',weight:20,notes:'Portable canvas shelter',edition:'5e'},
    {name:'Tinderbox',cost:'5 sp',weight:1,notes:'Lights torch as action, other fires in 1 minute',edition:'5e'},
    {name:'Torch',cost:'1 cp',weight:1,notes:'Bright 20 ft, dim 20 ft for 1 hour; 1 fire damage as weapon',edition:'5e'},
    {name:'Vial',cost:'1 gp',weight:0,notes:'Holds 4 ounces',edition:'5e'},
    {name:'Waterskin',cost:'2 sp',weight:5,notes:'Holds 4 pints (full weight)',edition:'5e'},
    {name:'Whetstone',cost:'1 cp',weight:1,notes:'',edition:'5e'},
    {name:"Alchemist's Frost",cost:'20 gp',weight:1,notes:'1d6 cold damage, creates slippery surface [3.5e]',edition:'3.5e'},
    {name:'Smokestick',cost:'20 gp',weight:0.5,notes:'Instant smoke cloud, 10-ft radius [3.5e]',edition:'3.5e'},
    {name:'Sunrod',cost:'2 gp',weight:1,notes:'Bright light 30 ft, dim 60 ft for 6 hours [3.5e]',edition:'3.5e'},
    {name:'Tanglefoot Bag',cost:'50 gp',weight:4,notes:'Entangles target on hit, DC 15 Str to break free [3.5e]',edition:'3.5e'},
    {name:'Thunderstone',cost:'30 gp',weight:1,notes:'DC 15 Fort save or deafened 1 hour in 10-ft burst [3.5e]',edition:'3.5e'},
    {name:'Tindertwig',cost:'1 gp',weight:0,notes:'Strike to ignite as free action [3.5e]',edition:'3.5e'},
    {name:'Everburning Torch',cost:'110 gp',weight:1,notes:'Permanent light effect [3.5e]',edition:'3.5e'},
    {name:'Marbles (bag)',cost:'1 sp',weight:2,notes:'Scatter on floor; creatures must pass balance check [3.5e]',edition:'3.5e'},
    {name:'Universal Solvent',cost:'50 gp',weight:0,notes:'Dissolves sovereign glue or similar adhesive [3.5e]',edition:'3.5e'},
    // House-rule ammunition (one piece per attack roll) and the drinks the intoxication rules use.
    {name:'Arrow (wooden tip)',cost:'1 cp',weight:0.05,notes:'Ammunition for bows, one piece — wooden tip: 1 bludgeoning damage, no more',text:'A straight shaft whittled to a point and hardened in a fire, fletched with three feathers. Made with a knife or woodcarver\'s tools: DC 8, ten in an hour, from wood and feathers gathered for free. Rule: a hit does 1 bludgeoning damage and no more, whatever the weapon. A failed check wastes the materials.',edition:'5e'},
    {name:'Arrow (steel tip)',cost:'5 cp',weight:0.05,notes:'Ammunition for bows, one piece — steel tip: the ordinary one',text:'The ordinary arrow: a forged steel head on a fletched shaft. Made with smith\'s tools at a forge (the heads) and woodcarver\'s tools (the shafts): DC 12, ten in 2 hours, materials 2 cp each. Rule: the weapon\'s normal damage. A failed check wastes the materials.',edition:'5e'},
    {name:'Arrow (toothtip)',cost:'3 cp',weight:0.05,notes:'Ammunition for bows, one piece — toothtip (bone): disadvantage against medium or heavy armor',text:'A head carved from tooth or bone and bound on with sinew. Made with a knife or woodcarver\'s tools: DC 10, ten in an hour, from the teeth or bones of a Medium or larger creature. Rule: it breaks easily — the attack has disadvantage against a target in medium or heavy armor. A failed check wastes the materials.',edition:'5e'},
    {name:'Arrow (broad hunting)',cost:'1 sp',weight:0.05,notes:'Ammunition for bows, one piece — broad hunting head: +1 damage to a target without armor',text:'A wide, razor-edged steel head made for hunting. Made with smith\'s tools at a forge: DC 14, ten in 3 hours, materials 5 cp each. Rule: +1 damage to a target that wears no armor. A failed check wastes the materials.',edition:'5e'},
    {name:'Arrow (spined)',cost:'5 sp',weight:0.05,notes:'Ammunition for bows, one piece — spined: 1 bleeding damage each turn until treated or ripped out',text:'A steel head lined with back-facing spines that stay in the wound. Made with smith\'s tools at a forge: DC 16, five in 3 hours, materials 2 sp 5 cp each. Rule: the target takes 1 bleeding damage at the start of each of its turns, until the wound is treated (DC 10 Medicine check) or it rips the arrow out as a bonus action, taking 1d4 slashing damage. A failed check wastes the materials.',edition:'5e'},
    {name:'Firehead Arrow (wooden tip)',cost:'1 sp 1 cp',weight:0.05,notes:'Ammunition for bows, one piece — wooden tip: 1 bludgeoning damage, no more · firehead: +1d4 fire damage',text:'A straight shaft whittled to a point and hardened in a fire, fletched with three feathers. Made with a knife or woodcarver\'s tools: DC 8, ten in an hour, from wood and feathers gathered for free. Rule: a hit does 1 bludgeoning damage and no more, whatever the weapon. Firehead: the head is wrapped in cloth soaked with pitch and oil, and lit at a flame just before the shot. Wrapping needs no tools: DC 10, ten in half an hour, materials 5 cp each. Rule: +1d4 fire damage. A failed check wastes the materials.',edition:'5e'},
    {name:'Firehead Arrow (steel tip)',cost:'1 sp 5 cp',weight:0.05,notes:'Ammunition for bows, one piece — steel tip: the ordinary one · firehead: +1d4 fire damage',text:'The ordinary arrow: a forged steel head on a fletched shaft. Made with smith\'s tools at a forge (the heads) and woodcarver\'s tools (the shafts): DC 12, ten in 2 hours, materials 2 cp each. Rule: the weapon\'s normal damage. Firehead: the head is wrapped in cloth soaked with pitch and oil, and lit at a flame just before the shot. Wrapping needs no tools: DC 10, ten in half an hour, materials 5 cp each. Rule: +1d4 fire damage. A failed check wastes the materials.',edition:'5e'},
    {name:'Firehead Arrow (toothtip)',cost:'1 sp 3 cp',weight:0.05,notes:'Ammunition for bows, one piece — toothtip (bone): disadvantage against medium or heavy armor · firehead: +1d4 fire damage',text:'A head carved from tooth or bone and bound on with sinew. Made with a knife or woodcarver\'s tools: DC 10, ten in an hour, from the teeth or bones of a Medium or larger creature. Rule: it breaks easily — the attack has disadvantage against a target in medium or heavy armor. Firehead: the head is wrapped in cloth soaked with pitch and oil, and lit at a flame just before the shot. Wrapping needs no tools: DC 10, ten in half an hour, materials 5 cp each. Rule: +1d4 fire damage. A failed check wastes the materials.',edition:'5e'},
    {name:'Firehead Arrow (broad hunting)',cost:'2 sp',weight:0.05,notes:'Ammunition for bows, one piece — broad hunting head: +1 damage to a target without armor · firehead: +1d4 fire damage',text:'A wide, razor-edged steel head made for hunting. Made with smith\'s tools at a forge: DC 14, ten in 3 hours, materials 5 cp each. Rule: +1 damage to a target that wears no armor. Firehead: the head is wrapped in cloth soaked with pitch and oil, and lit at a flame just before the shot. Wrapping needs no tools: DC 10, ten in half an hour, materials 5 cp each. Rule: +1d4 fire damage. A failed check wastes the materials.',edition:'5e'},
    {name:'Firehead Arrow (spined)',cost:'6 sp',weight:0.05,notes:'Ammunition for bows, one piece — spined: 1 bleeding damage each turn until treated or ripped out · firehead: +1d4 fire damage',text:'A steel head lined with back-facing spines that stay in the wound. Made with smith\'s tools at a forge: DC 16, five in 3 hours, materials 2 sp 5 cp each. Rule: the target takes 1 bleeding damage at the start of each of its turns, until the wound is treated (DC 10 Medicine check) or it rips the arrow out as a bonus action, taking 1d4 slashing damage. Firehead: the head is wrapped in cloth soaked with pitch and oil, and lit at a flame just before the shot. Wrapping needs no tools: DC 10, ten in half an hour, materials 5 cp each. Rule: +1d4 fire damage. A failed check wastes the materials.',edition:'5e'},
    {name:'Crossbow Bolt (wooden tip)',cost:'1 cp',weight:0.075,notes:'Ammunition for crossbows, one piece — wooden tip: 1 bludgeoning damage, no more',text:'A straight shaft whittled to a point and hardened in a fire, fletched with three feathers. Made with a knife or woodcarver\'s tools: DC 8, ten in an hour, from wood and feathers gathered for free. Rule: a hit does 1 bludgeoning damage and no more, whatever the weapon. A failed check wastes the materials.',edition:'5e'},
    {name:'Crossbow Bolt (steel tip)',cost:'5 cp',weight:0.075,notes:'Ammunition for crossbows, one piece — steel tip: the ordinary one',text:'The ordinary bolt: a forged steel head on a fletched shaft. Made with smith\'s tools at a forge (the heads) and woodcarver\'s tools (the shafts): DC 12, ten in 2 hours, materials 2 cp each. Rule: the weapon\'s normal damage. A failed check wastes the materials.',edition:'5e'},
    {name:'Crossbow Bolt (toothtip)',cost:'3 cp',weight:0.075,notes:'Ammunition for crossbows, one piece — toothtip (bone): disadvantage against medium or heavy armor',text:'A head carved from tooth or bone and bound on with sinew. Made with a knife or woodcarver\'s tools: DC 10, ten in an hour, from the teeth or bones of a Medium or larger creature. Rule: it breaks easily — the attack has disadvantage against a target in medium or heavy armor. A failed check wastes the materials.',edition:'5e'},
    {name:'Crossbow Bolt (broad hunting)',cost:'1 sp',weight:0.075,notes:'Ammunition for crossbows, one piece — broad hunting head: +1 damage to a target without armor',text:'A wide, razor-edged steel head made for hunting. Made with smith\'s tools at a forge: DC 14, ten in 3 hours, materials 5 cp each. Rule: +1 damage to a target that wears no armor. A failed check wastes the materials.',edition:'5e'},
    {name:'Crossbow Bolt (spined)',cost:'5 sp',weight:0.075,notes:'Ammunition for crossbows, one piece — spined: 1 bleeding damage each turn until treated or ripped out',text:'A steel head lined with back-facing spines that stay in the wound. Made with smith\'s tools at a forge: DC 16, five in 3 hours, materials 2 sp 5 cp each. Rule: the target takes 1 bleeding damage at the start of each of its turns, until the wound is treated (DC 10 Medicine check) or it rips the bolt out as a bonus action, taking 1d4 slashing damage. A failed check wastes the materials.',edition:'5e'},
    {name:'Firehead Crossbow Bolt (wooden tip)',cost:'1 sp 1 cp',weight:0.075,notes:'Ammunition for crossbows, one piece — wooden tip: 1 bludgeoning damage, no more · firehead: +1d4 fire damage',text:'A straight shaft whittled to a point and hardened in a fire, fletched with three feathers. Made with a knife or woodcarver\'s tools: DC 8, ten in an hour, from wood and feathers gathered for free. Rule: a hit does 1 bludgeoning damage and no more, whatever the weapon. Firehead: the head is wrapped in cloth soaked with pitch and oil, and lit at a flame just before the shot. Wrapping needs no tools: DC 10, ten in half an hour, materials 5 cp each. Rule: +1d4 fire damage. A failed check wastes the materials.',edition:'5e'},
    {name:'Firehead Crossbow Bolt (steel tip)',cost:'1 sp 5 cp',weight:0.075,notes:'Ammunition for crossbows, one piece — steel tip: the ordinary one · firehead: +1d4 fire damage',text:'The ordinary bolt: a forged steel head on a fletched shaft. Made with smith\'s tools at a forge (the heads) and woodcarver\'s tools (the shafts): DC 12, ten in 2 hours, materials 2 cp each. Rule: the weapon\'s normal damage. Firehead: the head is wrapped in cloth soaked with pitch and oil, and lit at a flame just before the shot. Wrapping needs no tools: DC 10, ten in half an hour, materials 5 cp each. Rule: +1d4 fire damage. A failed check wastes the materials.',edition:'5e'},
    {name:'Firehead Crossbow Bolt (toothtip)',cost:'1 sp 3 cp',weight:0.075,notes:'Ammunition for crossbows, one piece — toothtip (bone): disadvantage against medium or heavy armor · firehead: +1d4 fire damage',text:'A head carved from tooth or bone and bound on with sinew. Made with a knife or woodcarver\'s tools: DC 10, ten in an hour, from the teeth or bones of a Medium or larger creature. Rule: it breaks easily — the attack has disadvantage against a target in medium or heavy armor. Firehead: the head is wrapped in cloth soaked with pitch and oil, and lit at a flame just before the shot. Wrapping needs no tools: DC 10, ten in half an hour, materials 5 cp each. Rule: +1d4 fire damage. A failed check wastes the materials.',edition:'5e'},
    {name:'Firehead Crossbow Bolt (broad hunting)',cost:'2 sp',weight:0.075,notes:'Ammunition for crossbows, one piece — broad hunting head: +1 damage to a target without armor · firehead: +1d4 fire damage',text:'A wide, razor-edged steel head made for hunting. Made with smith\'s tools at a forge: DC 14, ten in 3 hours, materials 5 cp each. Rule: +1 damage to a target that wears no armor. Firehead: the head is wrapped in cloth soaked with pitch and oil, and lit at a flame just before the shot. Wrapping needs no tools: DC 10, ten in half an hour, materials 5 cp each. Rule: +1d4 fire damage. A failed check wastes the materials.',edition:'5e'},
    {name:'Firehead Crossbow Bolt (spined)',cost:'6 sp',weight:0.075,notes:'Ammunition for crossbows, one piece — spined: 1 bleeding damage each turn until treated or ripped out · firehead: +1d4 fire damage',text:'A steel head lined with back-facing spines that stay in the wound. Made with smith\'s tools at a forge: DC 16, five in 3 hours, materials 2 sp 5 cp each. Rule: the target takes 1 bleeding damage at the start of each of its turns, until the wound is treated (DC 10 Medicine check) or it rips the bolt out as a bonus action, taking 1d4 slashing damage. Firehead: the head is wrapped in cloth soaked with pitch and oil, and lit at a flame just before the shot. Wrapping needs no tools: DC 10, ten in half an hour, materials 5 cp each. Rule: +1d4 fire damage. A failed check wastes the materials.',edition:'5e'},
    {name:'Ale (mug)',cost:'4 cp',weight:1,type:'drink',notes:'Drink, Weak (1 level of intoxication) — one drink',edition:'5e'},
    {name:'Ale (gallon)',cost:'2 sp',weight:8,type:'drink',notes:'Drink, Weak (1 level of intoxication) — 8 mugs; the button drinks one mug',edition:'5e'},
    {name:'Wine, common (pitcher)',cost:'2 sp',weight:4,type:'drink',notes:'Drink, Moderate (2 levels of intoxication) — about 4 cups; the button drinks one cup',edition:'5e'},
    {name:'Wine, fine (bottle)',cost:'10 gp',weight:2,type:'drink',notes:'Drink, Moderate (2 levels of intoxication) — about 4 cups; the button drinks one cup',edition:'5e'},
  ]
};

// One equipment row; the list keeps its order through sort_order.
const EQUIPMENT_INSERT = 'INSERT INTO equipment (category, sort_order, data) VALUES (?,?,?)';
function seedEquipment() {
  const existing = dbGetOne('SELECT COUNT(*) AS n FROM equipment', []);
  if (existing && existing.n > 0) return;
  ['weapons','armor','utility'].forEach(cat => {
    (DEFAULT_EQUIPMENT[cat] || []).forEach((item, i) => dbWrite(EQUIPMENT_INSERT, [cat, i, JSON.stringify(item)]));
  });
}

// D&D 5e races (2014 ruleset). Each entry is self-contained (subraces are separate
// selectable entries with their full ability set) so applying one needs no merging.
//   ability        { str,dex,con,int,wis,cha } fixed ability-score increases
//   abilityChoice  human/half-elf style "choose +N to X abilities" note (text)
//   size, speed, darkvision (ft; 0 = none)
//   skills         granted skill proficiencies (ticked on the sheet)
//   languages      known languages;  languageChoice = extra languages to pick
//   traits         [{ name, desc }] racial features appended to Features & Traits
const RACES = [
  //  PHB
  { name:'Dwarf (Hill)', source:'PHB', ability:{con:2,wis:1}, size:'Medium', speed:25, darkvision:60, skills:[], languages:['Common','Dwarvish'], languageChoice:0, traits:[
    { name:'Dwarven Resilience', desc:'Advantage on saving throws against poison, and resistance to poison damage.' },
    { name:'Dwarven Combat Training', desc:'Proficiency with battleaxe, handaxe, light hammer, and warhammer.' },
    { name:'Tool Proficiency', desc:"Proficiency with one artisan's tool: smith's, brewer's, or mason's tools." },
    { name:'Stonecunning', desc:'Double proficiency bonus on History checks related to the origin of stonework.' },
    { name:'Dwarven Toughness', desc:'Your hit point maximum increases by 1, and by 1 every time you gain a level.' },
    { name:'Speed', desc:'Your speed is not reduced by wearing heavy armor.' },
  ]},
  { name:'Dwarf (Mountain)', source:'PHB', ability:{str:2,con:2}, size:'Medium', speed:25, darkvision:60, skills:[], languages:['Common','Dwarvish'], languageChoice:0, traits:[
    { name:'Dwarven Resilience', desc:'Advantage on saving throws against poison, and resistance to poison damage.' },
    { name:'Dwarven Combat Training', desc:'Proficiency with battleaxe, handaxe, light hammer, and warhammer.' },
    { name:'Dwarven Armor Training', desc:'Proficiency with light and medium armor.' },
    { name:'Stonecunning', desc:'Double proficiency bonus on History checks related to the origin of stonework.' },
    { name:'Speed', desc:'Your speed is not reduced by wearing heavy armor.' },
  ]},
  { name:'Elf (High)', source:'PHB', ability:{dex:2,int:1}, size:'Medium', speed:30, darkvision:60, skills:['Perception'], languages:['Common','Elvish'], languageChoice:1, traits:[
    { name:'Fey Ancestry', desc:'Advantage on saving throws against being charmed; magic can\'t put you to sleep.' },
    { name:'Trance', desc:'You meditate 4 hours instead of sleeping 8, and gain the benefit of a long rest.' },
    { name:'Keen Senses', desc:'Proficiency in the Perception skill.' },
    { name:'Cantrip', desc:'You know one cantrip of your choice from the wizard spell list (Intelligence is the ability).' },
  ]},
  { name:'Elf (Wood)', source:'PHB', ability:{dex:2,wis:1}, size:'Medium', speed:35, darkvision:60, skills:['Perception'], languages:['Common','Elvish'], languageChoice:0, traits:[
    { name:'Fey Ancestry', desc:'Advantage on saving throws against being charmed; magic can\'t put you to sleep.' },
    { name:'Trance', desc:'You meditate 4 hours instead of sleeping 8, and gain the benefit of a long rest.' },
    { name:'Keen Senses', desc:'Proficiency in the Perception skill.' },
    { name:'Mask of the Wild', desc:'You can attempt to hide even when only lightly obscured by natural phenomena.' },
  ]},
  { name:'Elf (Drow)', source:'PHB', ability:{dex:2,cha:1}, size:'Medium', speed:30, darkvision:120, skills:['Perception'], languages:['Common','Elvish'], languageChoice:0, traits:[
    { name:'Fey Ancestry', desc:'Advantage on saving throws against being charmed; magic can\'t put you to sleep.' },
    { name:'Superior Darkvision', desc:'Your darkvision has a range of 120 feet.' },
    { name:'Sunlight Sensitivity', desc:'Disadvantage on attack rolls and Perception (sight) in direct sunlight.' },
    { name:'Drow Magic', desc:'You know dancing lights; at 3rd level faerie fire, at 5th level darkness (Charisma).' },
    { name:'Drow Weapon Training', desc:'Proficiency with rapiers, shortswords, and hand crossbows.' },
    { name:'Keen Senses', desc:'Proficiency in the Perception skill.' },
  ]},
  { name:'Halfling (Lightfoot)', source:'PHB', ability:{dex:2,cha:1}, size:'Small', speed:25, darkvision:0, skills:[], languages:['Common','Halfling'], languageChoice:0, traits:[
    { name:'Lucky', desc:'When you roll a 1 on a d20 attack, ability check, or save, you may reroll and must use the new roll.' },
    { name:'Brave', desc:'Advantage on saving throws against being frightened.' },
    { name:'Halfling Nimbleness', desc:'You can move through the space of any creature larger than you.' },
    { name:'Naturally Stealthy', desc:'You can attempt to hide even when obscured only by a creature at least one size larger.' },
  ]},
  { name:'Halfling (Stout)', source:'PHB', ability:{dex:2,con:1}, size:'Small', speed:25, darkvision:0, skills:[], languages:['Common','Halfling'], languageChoice:0, traits:[
    { name:'Lucky', desc:'When you roll a 1 on a d20 attack, ability check, or save, you may reroll and must use the new roll.' },
    { name:'Brave', desc:'Advantage on saving throws against being frightened.' },
    { name:'Halfling Nimbleness', desc:'You can move through the space of any creature larger than you.' },
    { name:'Stout Resilience', desc:'Advantage on saves against poison, and resistance to poison damage.' },
  ]},
  { name:'Human', source:'PHB', ability:{str:1,dex:1,con:1,int:1,wis:1,cha:1}, size:'Medium', speed:30, darkvision:0, skills:[], languages:['Common'], languageChoice:1, traits:[] },
  { name:'Human (Variant)', source:'PHB', ability:{}, choiceAbility:{ pick:2, from:'all', amount:1 }, choiceSkill:{ pick:1, from:'all' }, size:'Medium', speed:30, darkvision:0, skills:[], languages:['Common'], languageChoice:1, traits:[
    { name:'Feat', desc:'You gain one feat of your choice (add it manually).' },
  ]},
  { name:'Dragonborn', source:'PHB', ability:{str:2,cha:1}, size:'Medium', speed:30, darkvision:0, skills:[], languages:['Common','Draconic'], languageChoice:0, traits:[
    { name:'Draconic Ancestry', desc:'Choose a dragon type; it sets your breath weapon and damage resistance.' },
    { name:'Breath Weapon', desc:'Action: exhale destructive energy (Dex or Con save, 2d6, scales with level).' },
    { name:'Damage Resistance', desc:'Resistance to the damage type of your draconic ancestry.' },
  ]},
  { name:'Gnome (Forest)', source:'PHB', ability:{int:2,dex:1}, size:'Small', speed:25, darkvision:60, skills:[], languages:['Common','Gnomish'], languageChoice:0, traits:[
    { name:'Gnome Cunning', desc:'Advantage on Int, Wis, and Cha saving throws against magic.' },
    { name:'Natural Illusionist', desc:'You know the minor illusion cantrip (Intelligence is the ability).' },
    { name:'Speak with Small Beasts', desc:'You can communicate simple ideas with Small or smaller beasts.' },
  ]},
  { name:'Gnome (Rock)', source:'PHB', ability:{int:2,con:1}, size:'Small', speed:25, darkvision:60, skills:[], languages:['Common','Gnomish'], languageChoice:0, traits:[
    { name:'Gnome Cunning', desc:'Advantage on Int, Wis, and Cha saving throws against magic.' },
    { name:"Artificer's Lore", desc:'Double proficiency bonus on History checks about magic items, alchemy, or tech devices.' },
    { name:'Tinker', desc:"Proficiency with tinker's tools; you can build tiny clockwork devices." },
  ]},
  { name:'Half-Elf', source:'PHB', ability:{cha:2}, choiceAbility:{ pick:2, from:'all', amount:1 }, choiceSkill:{ pick:2, from:'all' }, size:'Medium', speed:30, darkvision:60, skills:[], languages:['Common','Elvish'], languageChoice:1, traits:[
    { name:'Fey Ancestry', desc:'Advantage on saving throws against being charmed; magic can\'t put you to sleep.' },
    { name:'Skill Versatility', desc:'Proficiency in two skills of your choice (assign via Choices).' },
  ]},
  { name:'Half-Orc', source:'PHB', ability:{str:2,con:1}, size:'Medium', speed:30, darkvision:60, skills:['Intimidation'], languages:['Common','Orc'], languageChoice:0, traits:[
    { name:'Relentless Endurance', desc:'When reduced to 0 HP but not killed, you drop to 1 HP instead (once per long rest).' },
    { name:'Savage Attacks', desc:'On a melee critical hit, roll one of the weapon\'s damage dice one extra time.' },
    { name:'Menacing', desc:'Proficiency in the Intimidation skill.' },
  ]},
  { name:'Tiefling', source:'PHB', ability:{int:1,cha:2}, size:'Medium', speed:30, darkvision:60, skills:[], languages:['Common','Infernal'], languageChoice:0, traits:[
    { name:'Hellish Resistance', desc:'Resistance to fire damage.' },
    { name:'Infernal Legacy', desc:'You know thaumaturgy; at 3rd level hellish rebuke, at 5th level darkness (Charisma).' },
  ]},
  //  Volo's / Mordenkainen's (popular)
  { name:'Aasimar (Protector)', source:"Volo's", ability:{wis:1,cha:2}, size:'Medium', speed:30, darkvision:60, skills:[], languages:['Common','Celestial'], languageChoice:0, traits:[
    { name:'Celestial Resistance', desc:'Resistance to necrotic and radiant damage.' },
    { name:'Healing Hands', desc:'Touch to heal HP equal to your level (once per long rest).' },
    { name:'Light Bearer', desc:'You know the light cantrip (Charisma is the ability).' },
    { name:'Radiant Soul', desc:'From 3rd level: transform to sprout wings (fly 30 ft) and deal extra radiant damage.' },
  ]},
  { name:'Aasimar (Scourge)', source:"Volo's", ability:{con:1,cha:2}, size:'Medium', speed:30, darkvision:60, skills:[], languages:['Common','Celestial'], languageChoice:0, traits:[
    { name:'Celestial Resistance', desc:'Resistance to necrotic and radiant damage.' },
    { name:'Healing Hands', desc:'Touch to heal HP equal to your level (once per long rest).' },
    { name:'Light Bearer', desc:'You know the light cantrip (Charisma is the ability).' },
    { name:'Radiant Consumption', desc:'From 3rd level: emit searing light dealing radiant damage to nearby creatures and yourself.' },
  ]},
  { name:'Aasimar (Fallen)', source:"Volo's", ability:{str:1,cha:2}, size:'Medium', speed:30, darkvision:60, skills:[], languages:['Common','Celestial'], languageChoice:0, traits:[
    { name:'Celestial Resistance', desc:'Resistance to necrotic and radiant damage.' },
    { name:'Healing Hands', desc:'Touch to heal HP equal to your level (once per long rest).' },
    { name:'Light Bearer', desc:'You know the light cantrip (Charisma is the ability).' },
    { name:'Necrotic Shroud', desc:'From 3rd level: unleash spectral wings, frightening nearby foes and dealing extra necrotic damage.' },
  ]},
  { name:'Goliath', source:"Volo's", ability:{str:2,con:1}, size:'Medium', speed:30, darkvision:0, skills:['Athletics'], languages:['Common','Giant'], languageChoice:0, traits:[
    { name:'Stone’s Endurance', desc:'Reaction to reduce damage by 1d12 + your Con modifier (once per short rest).' },
    { name:'Powerful Build', desc:'Count as one size larger for carrying capacity and lifting/pushing/dragging.' },
    { name:'Mountain Born', desc:'Resistance to cold; acclimated to high altitude and cold climates.' },
    { name:'Natural Athlete', desc:'Proficiency in the Athletics skill.' },
  ]},
  { name:'Firbolg', source:"Volo's", ability:{wis:2,str:1}, size:'Medium', speed:30, darkvision:0, skills:[], languages:['Common','Elvish','Giant'], languageChoice:0, traits:[
    { name:'Firbolg Magic', desc:'You can cast detect magic and disguise self once each per short rest (Wisdom).' },
    { name:'Hidden Step', desc:'Bonus action to turn invisible until your next turn (once per short rest).' },
    { name:'Powerful Build', desc:'Count as one size larger for carrying capacity and lifting/pushing/dragging.' },
    { name:'Speech of Beast and Leaf', desc:'You can communicate simple ideas to beasts and plants; advantage on Charisma checks to influence them.' },
  ]},
  { name:'Kenku', source:"Volo's", ability:{dex:2,wis:1}, choiceSkill:{ pick:2, from:['Acrobatics','Deception','Stealth','Sleight of Hand'] }, size:'Medium', speed:30, darkvision:0, skills:[], languages:['Common','Auran'], languageChoice:0, traits:[
    { name:'Expert Forgery', desc:'Advantage on checks to duplicate an object or piece of handwriting you have seen.' },
    { name:'Kenku Training', desc:'Proficiency in two of: Acrobatics, Deception, Stealth, Sleight of Hand (assign via Choices).' },
    { name:'Mimicry', desc:'You can mimic sounds you have heard, including voices (Deception vs Insight to detect).' },
  ]},
  { name:'Lizardfolk', source:"Volo's", ability:{con:2,wis:1}, size:'Medium', speed:30, darkvision:0, skills:[], languages:['Common','Draconic'], languageChoice:0, traits:[
    { name:'Bite', desc:'Natural bite attack dealing 1d6 + Str piercing damage.' },
    { name:'Cunning Artisan', desc:'During a short rest, craft a shield, club, javelin, or darts from creature remains.' },
    { name:'Hold Breath', desc:'You can hold your breath for up to 15 minutes.' },
    { name:'Natural Armor', desc:'When unarmored, your AC is 13 + your Dexterity modifier.' },
    { name:'Hungry Jaws', desc:'Bonus action bite; on a hit gain temporary HP equal to your Con modifier (once per short rest).' },
  ]},
  { name:'Tabaxi', source:"Volo's", ability:{dex:2,cha:1}, size:'Medium', speed:30, darkvision:60, skills:['Perception','Stealth'], languages:['Common'], languageChoice:1, traits:[
    { name:'Feline Agility', desc:'Double your speed until the end of the turn when you move; recharge by staying still one turn.' },
    { name:'Cat’s Claws', desc:'Climbing speed 20 ft; unarmed strikes deal 1d4 slashing.' },
    { name:'Cat’s Talent', desc:'Proficiency in Perception and Stealth.' },
  ]},
  { name:'Bugbear', source:"Volo's", ability:{str:2,dex:1}, size:'Medium', speed:30, darkvision:60, skills:['Stealth'], languages:['Common','Goblin'], languageChoice:0, traits:[
    { name:'Long-Limbed', desc:'Your reach is 5 feet greater on melee attacks on your turn.' },
    { name:'Powerful Build', desc:'Count as one size larger for carrying capacity and lifting/pushing/dragging.' },
    { name:'Sneaky', desc:'Proficiency in the Stealth skill.' },
    { name:'Surprise Attack', desc:'Extra 2d6 damage on a hit against a creature that hasn\'t taken a turn yet in combat.' },
  ]},
  { name:'Goblin', source:"Volo's", ability:{dex:2,con:1}, size:'Small', speed:30, darkvision:60, skills:[], languages:['Common','Goblin'], languageChoice:0, traits:[
    { name:'Fury of the Small', desc:'Once per short rest, add damage equal to your level against a larger creature.' },
    { name:'Nimble Escape', desc:'You can Disengage or Hide as a bonus action on each of your turns.' },
  ]},
  { name:'Hobgoblin', source:"Volo's", ability:{con:2,int:1}, size:'Medium', speed:30, darkvision:60, skills:[], languages:['Common','Goblin'], languageChoice:0, traits:[
    { name:'Martial Training', desc:'Proficiency with two martial weapons and light armor.' },
    { name:'Saving Face', desc:'When you miss, add a bonus to the roll for each ally within 30 ft (up to +5, once per short rest).' },
  ]},
  { name:'Kobold', source:"Volo's", ability:{dex:2,str:-2}, size:'Small', speed:30, darkvision:60, skills:[], languages:['Common','Draconic'], languageChoice:0, traits:[
    { name:'Grovel, Cower, and Beg', desc:'Action to give allies advantage on attacks vs enemies within 10 ft (once per short rest).' },
    { name:'Pack Tactics', desc:'Advantage on attacks against a creature if an ally is within 5 ft of it.' },
    { name:'Sunlight Sensitivity', desc:'Disadvantage on attack rolls and Perception (sight) in direct sunlight.' },
  ]},
  { name:'Orc', source:"Volo's", ability:{str:2,con:1,int:-2}, size:'Medium', speed:30, darkvision:60, skills:['Intimidation'], languages:['Common','Orc'], languageChoice:0, traits:[
    { name:'Aggressive', desc:'Bonus action to move up to your speed toward a hostile creature you can see.' },
    { name:'Powerful Build', desc:'Count as one size larger for carrying capacity and lifting/pushing/dragging.' },
    { name:'Menacing', desc:'Proficiency in the Intimidation skill.' },
  ]},
  { name:'Yuan-ti Pureblood', source:"Volo's", ability:{cha:2,int:1}, size:'Medium', speed:30, darkvision:60, skills:[], languages:['Common','Abyssal','Draconic'], languageChoice:0, traits:[
    { name:'Innate Spellcasting', desc:'You know poison spray; cast animal friendship (snakes) at will and suggestion 1/day (Charisma).' },
    { name:'Magic Resistance', desc:'Advantage on saving throws against spells and other magical effects.' },
    { name:'Poison Immunity', desc:'Immune to poison damage and the poisoned condition.' },
  ]},
  { name:'Triton', source:"Volo's", ability:{str:1,con:1,cha:1}, size:'Medium', speed:30, darkvision:0, skills:[], languages:['Common','Primordial'], languageChoice:0, traits:[
    { name:'Amphibious', desc:'You can breathe air and water.' },
    { name:'Control Air and Water', desc:'Cast fog cloud; at 3rd level gust of wind, at 5th level water walk (Charisma).' },
    { name:'Emissary of the Sea', desc:'You can communicate simple ideas with beasts that can breathe water.' },
    { name:'Guardians of the Depths', desc:'Resistance to cold damage; ignore drawbacks of deep, cold water.' },
    { name:'Swim Speed', desc:'You have a swimming speed of 30 feet.' },
  ]},
  { name:'Githyanki', source:"MToF", ability:{str:2,int:1}, choiceSkill:{ pick:1, from:'all' }, languageChoice:1, size:'Medium', speed:30, darkvision:0, skills:[], languages:['Common','Gith'], traits:[
    { name:'Decadent Mastery', desc:'Proficiency with one skill or one language of your choice (assign via Choices).' },
    { name:'Martial Prodigy', desc:'Proficiency with light and medium armor and shortswords, longswords, and greatswords.' },
    { name:'Githyanki Psionics', desc:'You know mage hand; at 3rd level jump, at 5th level misty step (Intelligence).' },
  ]},
  { name:'Githzerai', source:"MToF", ability:{wis:2,int:1}, size:'Medium', speed:30, darkvision:0, skills:[], languages:['Common','Gith'], languageChoice:0, traits:[
    { name:'Mental Discipline', desc:'Advantage on saving throws against being charmed and frightened.' },
    { name:'Githzerai Psionics', desc:'You know mage hand; at 3rd level shield, at 5th level detect thoughts (Wisdom).' },
  ]},
  //  Eberron: Rising from the Last War
  { name:'Changeling', source:'ERLW', ability:{cha:2}, choiceAbility:{ pick:1, from:['dex','int'], amount:1 }, choiceSkill:{ pick:2, from:['Deception','Insight','Intimidation','Persuasion'] }, size:'Medium', speed:30, darkvision:0, skills:[], languages:['Common'], languageChoice:2, traits:[
    { name:'Shapechanger', desc:'Action to change your appearance and voice to another humanoid of your size.' },
    { name:'Changeling Instincts', desc:'Proficiency in two of: Deception, Insight, Intimidation, Persuasion (assign via Choices).' },
  ]},
  { name:'Warforged', source:'ERLW', ability:{con:2}, choiceAbility:{ pick:1, from:['str','dex','int','wis','cha'], amount:1 }, choiceSkill:{ pick:1, from:'all' }, size:'Medium', speed:30, darkvision:0, skills:[], languages:['Common'], languageChoice:1, traits:[
    { name:'Constructed Resilience', desc:'Advantage vs poison, resistance to poison; immune to disease, no need to eat/drink/breathe/sleep.' },
    { name:'Sentry’s Rest', desc:'You spend 6 hours in an inactive-but-conscious state to gain a long rest.' },
    { name:'Integrated Protection', desc:'+1 AC; you can integrate armor into your body over an hour.' },
    { name:'Specialized Design', desc:'Proficiency in one skill and one tool of your choice.' },
  ]},
  { name:'Kalashtar', source:'ERLW', ability:{wis:2,cha:1}, size:'Medium', speed:30, darkvision:0, skills:[], languages:['Common','Quori'], languageChoice:1, traits:[
    { name:'Dual Mind', desc:'Advantage on all Wisdom saving throws.' },
    { name:'Mental Discipline', desc:'Resistance to psychic damage.' },
    { name:'Mind Link', desc:'Speak telepathically to any creature you can see within a number of feet equal to 10 × level.' },
    { name:'Severed from Dreams', desc:'Immune to magic that lets others read your dreams; unaffected by dream-based effects.' },
  ]},
  { name:'Shifter (Beasthide)', source:'ERLW', ability:{con:2,str:1}, size:'Medium', speed:30, darkvision:60, skills:['Athletics'], languages:['Common'], languageChoice:0, traits:[
    { name:'Shifting', desc:'Bonus action to shift for 1 minute, gaining temp HP = level + Con mod (twice per short rest).' },
    { name:'Beasthide Shift', desc:'While shifted, gain +1 AC and extra temporary hit points.' },
    { name:'Natural Athlete', desc:'Proficiency in the Athletics skill.' },
  ]},
  { name:'Shifter (Swiftstride)', source:'ERLW', ability:{dex:2,cha:1}, size:'Medium', speed:30, darkvision:60, skills:['Acrobatics'], languages:['Common'], languageChoice:0, traits:[
    { name:'Shifting', desc:'Bonus action to shift for 1 minute, gaining temp HP = level + Con mod (twice per short rest).' },
    { name:'Swiftstride Shift', desc:'While shifted, +10 ft speed and you can move 10 ft without provoking opportunity attacks.' },
    { name:'Graceful', desc:'Proficiency in the Acrobatics skill.' },
  ]},
  //  Mythic Odysseys of Theros
  { name:'Leonin', source:'MOoT', ability:{con:2,str:1}, choiceSkill:{ pick:1, from:['Athletics','Intimidation','Perception','Survival'] }, size:'Medium', speed:35, darkvision:60, skills:[], languages:['Common','Leonin'], languageChoice:0, traits:[
    { name:'Claws', desc:'Climbing not required; unarmed strikes deal 1d4 + Str slashing damage.' },
    { name:'Hunter’s Instincts', desc:'Proficiency in one of: Athletics, Intimidation, Perception, Survival (assign via Choices).' },
    { name:'Daunting Roar', desc:'Bonus action to roar; nearby creatures must save or be frightened (once per short rest).' },
  ]},
  { name:'Satyr', source:'MOoT', ability:{cha:2,dex:1}, size:'Medium', speed:35, darkvision:0, skills:['Performance','Persuasion'], languages:['Common','Sylvan'], languageChoice:0, traits:[
    { name:'Ram', desc:'Unarmed strike headbutt dealing 1d4 + Str bludgeoning damage.' },
    { name:'Magic Resistance', desc:'Advantage on saving throws against spells and other magical effects.' },
    { name:'Mirthful Leaps', desc:'Add 1d8 feet to the distance of your long and high jumps.' },
    { name:'Reveler', desc:'Proficiency in Performance and Persuasion, plus one musical instrument.' },
  ]},
  //  The Wildemount / Explorer's Guide to Wildemount
  { name:'Simic Hybrid', source:'GGtR', ability:{con:2}, choiceAbility:{ pick:1, from:['str','dex','int'], amount:1 }, size:'Medium', speed:30, darkvision:60, skills:[], languages:['Common','Elvish'], languageChoice:0, traits:[
    { name:'Animal Enhancement', desc:'Gain an animal adaptation (e.g., swim speed & breathe water, or climbing) at 1st level, another at 5th.' },
  ]},
  { name:'Vedalken', source:'GGtR', ability:{int:2,wis:1}, size:'Medium', speed:30, darkvision:0, skills:[], languages:['Common','Vedalken'], languageChoice:1, traits:[
    { name:'Vedalken Dispassion', desc:'Advantage on Int, Wis, and Cha saving throws.' },
    { name:'Tireless Precision', desc:'Proficiency with one tool; add 1d4 to a proficient ability check (once per rest).' },
    { name:'Partially Amphibious', desc:'You can breathe underwater for up to 1 hour (then 4-hour cooldown).' },
  ]},
  //  Locathah Rising / one-offs commonly used
  { name:'Loxodon', source:'GGtR', ability:{con:2,wis:1}, size:'Medium', speed:30, darkvision:0, skills:[], languages:['Common','Loxodon'], languageChoice:0, traits:[
    { name:'Loxodon Serenity', desc:'Advantage on saving throws against being charmed or frightened.' },
    { name:'Natural Armor', desc:'When unarmored, your AC is 12 + Con modifier (shield allowed).' },
    { name:'Trunk', desc:'Grasp, lift, and manipulate objects; can be used as a snorkel or to spray water.' },
    { name:'Powerful Build', desc:'Count as one size larger for carrying capacity and lifting/pushing/dragging.' },
    { name:'Keen Smell', desc:'Advantage on Perception, Investigation, and Survival checks that rely on smell.' },
  ]},
  { name:'Minotaur', source:'GGtR', ability:{str:2,con:1}, choiceSkill:{ pick:1, from:['Intimidation','Persuasion'] }, size:'Medium', speed:30, darkvision:0, skills:[], languages:['Common','Minotaur'], languageChoice:0, traits:[
    { name:'Horns', desc:'Melee unarmed horn attack dealing 1d6 + Str piercing damage.' },
    { name:'Goring Rush', desc:'After Dashing, make a bonus-action horn attack.' },
    { name:'Hammering Horns', desc:'When you hit with a melee attack, bonus action to shove the target with your horns.' },
    { name:'Imposing Presence', desc:'Proficiency in Intimidation or Persuasion (assign via Choices).' },
  ]},
  //  Feywild races (WBtW / MPMM)
  { name:'Fairy', source:'WBtW', ability:{dex:2,cha:1}, size:'Small', speed:30, darkvision:0, skills:[], languages:['Common','Sylvan'], languageChoice:0, traits:[
    { name:'Flight', desc:'You have a flying speed of 30 feet (not while wearing medium/heavy armor).' },
    { name:'Fairy Magic', desc:'You know druidcraft; at 3rd level faerie fire, at 5th level enlarge/reduce (choose the casting ability).' },
    { name:'Fey Passage', desc:'Advantage on saves against being charmed; magic can\'t put you to sleep (fey ancestry variant).' },
  ]},
  { name:'Harengon', source:'WBtW', ability:{dex:2}, choiceAbility:{ pick:1, from:'all', amount:1 }, size:'Medium', speed:30, darkvision:0, skills:['Perception'], languages:['Common'], languageChoice:1, traits:[
    { name:'Hare-Trigger', desc:'You can add your proficiency bonus to your initiative rolls.' },
    { name:'Leporine Senses', desc:'Proficiency in the Perception skill.' },
    { name:'Lucky Footwork', desc:'When you fail a Dexterity save, reaction to roll a d4 and add it (unless prone).' },
    { name:'Rabbit Hop', desc:'Bonus action to jump a distance equal to 5 × proficiency bonus without provoking (uses per rest = prof).' },
  ]},
  { name:'Owlin', source:'SCC', ability:{dex:2}, choiceAbility:{ pick:2, from:'all', amount:1 }, size:'Medium', speed:30, darkvision:120, skills:['Stealth'], languages:['Common'], languageChoice:2, traits:[
    { name:'Flight', desc:'You have a flying speed of 30 feet (not while wearing medium/heavy armor).' },
    { name:'Silent Feathers', desc:'Proficiency in the Stealth skill.' },
    { name:'Superior Darkvision', desc:'Your darkvision has a range of 120 feet.' },
  ]},
  //  Genasi (EEPC / MPMM)
  { name:'Genasi (Air)', source:'EEPC', ability:{con:2,dex:1}, size:'Medium', speed:30, darkvision:0, skills:[], languages:['Common','Primordial'], languageChoice:0, traits:[
    { name:'Unending Breath', desc:'You can hold your breath indefinitely while not incapacitated.' },
    { name:'Mingle with the Wind', desc:'You can cast levitate once per long rest (Constitution).' },
  ]},
  { name:'Genasi (Earth)', source:'EEPC', ability:{con:2,str:1}, size:'Medium', speed:30, darkvision:0, skills:[], languages:['Common','Primordial'], languageChoice:0, traits:[
    { name:'Earth Walk', desc:'You can move across difficult terrain made of earth or stone without extra movement.' },
    { name:'Merge with Stone', desc:'You can cast pass without trace once per long rest (Constitution).' },
  ]},
  { name:'Genasi (Fire)', source:'EEPC', ability:{con:2,int:1}, size:'Medium', speed:30, darkvision:60, skills:[], languages:['Common','Primordial'], languageChoice:0, traits:[
    { name:'Fire Resistance', desc:'Resistance to fire damage.' },
    { name:'Reach to the Blaze', desc:'You know produce flame; at 3rd level you can cast burning hands once per long rest (Constitution).' },
  ]},
  { name:'Genasi (Water)', source:'EEPC', ability:{con:2,wis:1}, size:'Medium', speed:30, darkvision:0, skills:[], languages:['Common','Primordial'], languageChoice:0, traits:[
    { name:'Acid Resistance', desc:'Resistance to acid damage.' },
    { name:'Amphibious', desc:'You can breathe air and water; swimming speed of 30 feet.' },
    { name:'Call to the Wave', desc:'You know shape water; at 3rd level you can cast create or destroy water once per long rest (Constitution).' },
  ]},
  { name:'Aarakocra', source:'EEPC', ability:{dex:2,wis:1}, size:'Medium', speed:25, darkvision:0, skills:[], languages:['Common','Aarakocra','Auran'], languageChoice:0, traits:[
    { name:'Flight', desc:'You have a flying speed of 50 feet (not while wearing medium/heavy armor).' },
    { name:'Talons', desc:'Unarmed strike deals 1d4 + Str slashing damage.' },
  ]},
  //  Tortle Package
  { name:'Tortle', source:'TTP', ability:{str:2,wis:1}, size:'Medium', speed:30, darkvision:0, skills:[], languages:['Common','Aquan'], languageChoice:0, traits:[
    { name:'Natural Armor', desc:'Your shell gives you a base AC of 17 (no Dex bonus; can\'t wear armor).' },
    { name:'Shell Defense', desc:'Action to withdraw into your shell: +4 AC, advantage on Str/Con saves, but prone and speed 0.' },
    { name:'Claws', desc:'Unarmed strike deals 1d4 + Str slashing damage.' },
    { name:'Hold Breath', desc:'You can hold your breath for up to 1 hour.' },
    { name:'Survival Instinct', desc:'Proficiency in the Survival skill.' },
  ]},
];

// Seed a reference catalog table from a built-in array. Each array entry's listed
// `cols` become real columns; everything else is stored as a JSON `data` blob. Skips
// when the table already has rows unless force:true (reset passes force so custom rows
// are kept and INSERT OR IGNORE only re-adds missing built-ins). Shared by all catalogs.
function seedCatalog(table, cols, arr, force) {
  const existing = dbGetOne(`SELECT COUNT(*) AS n FROM ${table}`, []);
  if (!force && existing && existing.n > 0) return;
  const allCols = [...cols, 'data'];
  const insert = `INSERT OR IGNORE INTO ${table} (${allCols.join(',')}) VALUES (${allCols.map(() => '?').join(',')})`;
  arr.forEach(entry => {
    const data = { ...entry };
    const vals = cols.map(c => { const v = entry[c]; delete data[c]; return c === 'source' ? (v || '') : v; });
    dbWrite(insert, [...vals, JSON.stringify(data)]);
  });
}

function seedRaces(force)   { seedCatalog('races',   ['name', 'source'], RACES, force); }

// D&D 5e feats. Same field vocabulary as races so the sheet's Choices machinery is
// reused verbatim:  ability (fixed increase), choiceAbility {pick,from,amount},
// skills (fixed), choiceSkill {pick,from}, languageChoice, prereq (display), desc.
const FEATS = [
  //  PHB
  { name:'Alert', source:'PHB', desc:'+5 bonus to initiative; you can\'t be surprised while conscious; other creatures don\'t gain advantage on attack rolls against you from being hidden.' },
  { name:'Actor', source:'PHB', ability:{cha:1}, desc:'Advantage on Deception and Performance checks when trying to pass as someone else; you can mimic the speech or sounds of others you\'ve heard.' },
  { name:'Athlete', source:'PHB', choiceAbility:{ pick:1, from:['str','dex'], amount:1 }, desc:'Standing from prone costs only 5 ft; climbing costs no extra movement; you make running long/high jumps after moving only 5 ft.' },
  { name:'Charger', source:'PHB', desc:'After you Dash, use a bonus action to make one melee attack or shove; if you moved 10+ ft straight, +5 damage or push 10 ft.' },
  { name:'Crossbow Expert', source:'PHB', desc:'Ignore the loading property of crossbows; no disadvantage on ranged attacks in melee; after a one-handed attack, bonus-action hand-crossbow attack.' },
  { name:'Defensive Duelist', source:'PHB', prereq:'Dex 13+', desc:'When wielding a finesse weapon, use your reaction to add your proficiency bonus to AC against one melee attack.' },
  { name:'Dual Wielder', source:'PHB', desc:'+1 AC while wielding two melee weapons; you can two-weapon fight with non-light weapons; you can draw or stow two one-handed weapons at once.' },
  { name:'Dungeon Delver', source:'PHB', desc:'Advantage on checks to detect secret doors and on saves vs traps; resistance to trap damage; search for traps at normal travel pace.' },
  { name:'Durable', source:'PHB', ability:{con:1}, desc:'When you spend Hit Dice to regain HP, the minimum you regain per die is twice your Constitution modifier (min 2).' },
  { name:'Elemental Adept', source:'PHB', prereq:'Spellcasting', desc:'Choose an element; your spells ignore resistance to that damage type, and you treat any 1 rolled on damage dice of that type as a 2.' },
  { name:'Grappler', source:'PHB', prereq:'Str 13+', desc:'Advantage on attacks against a creature you are grappling; you can use an action to try to pin a grappled creature (restrained).' },
  { name:'Great Weapon Master', source:'PHB', desc:'On a crit or kill with a melee weapon, bonus-action melee attack; before a heavy-weapon attack you may take -5 to hit for +10 damage.' },
  { name:'Healer', source:'PHB', desc:'Using a healer\'s kit to stabilize also restores 1 HP; as an action, spend a use of a healer\'s kit to restore 1d6 + 4 + creature\'s Hit Dice.' },
  { name:'Heavily Armored', source:'PHB', prereq:'Proficiency with medium armor', ability:{str:1}, desc:'You gain proficiency with heavy armor.' },
  { name:'Heavy Armor Master', source:'PHB', prereq:'Proficiency with heavy armor', ability:{str:1}, desc:'While wearing heavy armor, reduce nonmagical bludgeoning/piercing/slashing damage you take by 3.' },
  { name:'Inspiring Leader', source:'PHB', prereq:'Cha 13+', desc:'Spend 10 minutes to inspire up to 6 allies (incl. you); each gains temporary HP equal to your level + your Charisma modifier.' },
  { name:'Keen Mind', source:'PHB', ability:{int:1}, desc:'You always know which way is north and the hours until sunrise/sunset; you can recall anything you\'ve seen or heard within the past month.' },
  { name:'Lightly Armored', source:'PHB', choiceAbility:{ pick:1, from:['str','dex'], amount:1 }, desc:'You gain proficiency with light armor.' },
  { name:'Linguist', source:'PHB', ability:{int:1}, languageChoice:3, desc:'You learn three languages of your choice; you can create written ciphers others can\'t decipher without your key.' },
  { name:'Lucky', source:'PHB', desc:'You have 3 luck points (regained on a long rest). Spend one to roll an extra d20 for an attack, check, or save, or to make an attacker reroll.' },
  { name:'Mage Slayer', source:'PHB', desc:'Reaction attack when an adjacent creature casts; advantage on saves vs their spells; they have disadvantage on concentration saves from your damage.' },
  { name:'Magic Initiate', source:'PHB', desc:'Choose a class: learn two of its cantrips and one 1st-level spell (cast once per long rest without a slot).' },
  { name:'Martial Adept', source:'PHB', desc:'You learn two maneuvers from the Battle Master list and gain one superiority die (d6, regained on a short/long rest).' },
  { name:'Medium Armor Master', source:'PHB', prereq:'Proficiency with medium armor', desc:'No disadvantage on Stealth from medium armor; you can add up to +3 Dex (instead of +2) to AC in medium armor.' },
  { name:'Mobile', source:'PHB', desc:'Speed +10 ft; Dashing ignores difficult terrain; after a melee attack against a creature, you don\'t provoke opportunity attacks from it this turn.' },
  { name:'Moderately Armored', source:'PHB', prereq:'Proficiency with light armor', choiceAbility:{ pick:1, from:['str','dex'], amount:1 }, desc:'You gain proficiency with medium armor and shields.' },
  { name:'Mounted Combatant', source:'PHB', desc:'Advantage on melee attacks vs unmounted creatures smaller than your mount; redirect attacks aimed at your mount to yourself; mount takes no damage on successful Dex saves.' },
  { name:'Observant', source:'PHB', choiceAbility:{ pick:1, from:['int','wis'], amount:1 }, desc:'You can read lips; +5 bonus to passive Perception and passive Investigation.' },
  { name:'Polearm Master', source:'PHB', desc:'After an attack with a glaive/halberd/quarterstaff/spear, bonus-action butt-end attack (1d4); creatures entering your reach provoke an opportunity attack.' },
  { name:'Resilient', source:'PHB', choiceAbility:{ pick:1, from:'all', amount:1 }, desc:'You gain proficiency in saving throws using the chosen ability (tick the save box yourself).' },
  { name:'Ritual Caster', source:'PHB', prereq:'Int or Wis 13+', desc:'You gain a ritual book with two 1st-level ritual spells from a chosen class and can cast ritual spells from it.' },
  { name:'Savage Attacker', source:'PHB', desc:'Once per turn when you roll damage for a melee weapon attack, you can reroll the weapon\'s damage dice and use either total.' },
  { name:'Sentinel', source:'PHB', desc:'Opportunity attacks reduce the target\'s speed to 0; creatures provoke even if they Disengage; when a creature within 5 ft attacks another, you can react to attack it.' },
  { name:'Sharpshooter', source:'PHB', desc:'No disadvantage at long range; your ranged attacks ignore half and three-quarters cover; take -5 to hit for +10 damage.' },
  { name:'Shield Master', source:'PHB', desc:'Bonus-action shove with your shield after an Attack; add shield\'s AC to Dex saves vs effects targeting only you; reaction to take no damage on a successful save.' },
  { name:'Skilled', source:'PHB', choiceSkill:{ pick:3, from:'all' }, desc:'You gain proficiency in any combination of three skills or tools of your choice (skills selectable here; tools add manually).' },
  { name:'Skulker', source:'PHB', prereq:'Dex 13+', desc:'You can hide when only lightly obscured; missing with a ranged attack doesn\'t reveal your position; dim light gives no disadvantage on Perception (sight).' },
  { name:'Spell Sniper', source:'PHB', prereq:'Spellcasting', desc:'Double the range of your attack-roll spells; they ignore half and three-quarters cover; you learn one attack cantrip.' },
  { name:'Tavern Brawler', source:'PHB', choiceAbility:{ pick:1, from:['str','con'], amount:1 }, desc:'Proficiency with improvised weapons; unarmed strike deals 1d4; after hitting with an unarmed strike or improvised weapon, bonus-action grapple attempt.' },
  { name:'Tough', source:'PHB', desc:'Your hit point maximum increases by an amount equal to twice your level (and by 2 each level thereafter).' },
  { name:'War Caster', source:'PHB', prereq:'Spellcasting', desc:'Advantage on concentration saves; you can perform somatic components with weapons/shield in hand; you can cast a spell as an opportunity attack.' },
  { name:'Weapon Master', source:'PHB', choiceAbility:{ pick:1, from:['str','dex'], amount:1 }, desc:'You gain proficiency with four weapons of your choice (simple or martial).' },
  //  Xanathar's / Tasha's (general, non-race-gated)
  { name:'Fey Touched', source:"TCoE", choiceAbility:{ pick:1, from:['int','wis','cha'], amount:1 }, desc:'You learn misty step and one 1st-level divination or enchantment spell; cast each once per long rest without a slot (or with slots).' },
  { name:'Shadow Touched', source:"TCoE", choiceAbility:{ pick:1, from:['int','wis','cha'], amount:1 }, desc:'You learn invisibility and one 1st-level illusion or necromancy spell; cast each once per long rest without a slot (or with slots).' },
  { name:'Telekinetic', source:"TCoE", choiceAbility:{ pick:1, from:['int','wis','cha'], amount:1 }, desc:'You learn mage hand (invisible, +30 ft range); as a bonus action, telekinetically shove a creature 5 ft (Str save).' },
  { name:'Telepathic', source:"TCoE", choiceAbility:{ pick:1, from:['int','wis','cha'], amount:1 }, desc:'You can speak telepathically to any creature within 60 ft; you can cast detect thoughts once per long rest.' },
  { name:'Skill Expert', source:"TCoE", choiceAbility:{ pick:1, from:'all', amount:1 }, choiceSkill:{ pick:1, from:'all' }, desc:'Gain proficiency in one skill; and choose one skill you\'re proficient in to gain expertise (double proficiency — mark it yourself).' },
  { name:'Chef', source:"TCoE", choiceAbility:{ pick:1, from:['con','wis'], amount:1 }, desc:'Proficiency with cook\'s utensils; special food on a short rest restores extra HP; you can bake treats that grant temporary HP.' },
  { name:'Crusher', source:"TCoE", choiceAbility:{ pick:1, from:['str','con'], amount:1 }, desc:'Once per turn when you deal bludgeoning damage, move the target 5 ft; a critical bludgeoning hit gives attackers advantage against it until your next turn.' },
  { name:'Piercer', source:"TCoE", choiceAbility:{ pick:1, from:['str','dex'], amount:1 }, desc:'Once per turn reroll one piercing damage die; on a critical hit with a piercing weapon, roll one additional damage die.' },
  { name:'Slasher', source:"TCoE", choiceAbility:{ pick:1, from:['str','dex'], amount:1 }, desc:'Once per turn when you deal slashing damage, reduce the target\'s speed by 10 ft; a slashing critical imposes disadvantage on its attacks.' },
  { name:'Poisoner', source:"TCoE", desc:'Ignore resistance to poison damage; as a bonus action apply potent poison (DC 14, 2d8 poison, poisoned) to a weapon; proficiency with poisoner\'s kit and can craft potent poison.' },
  { name:'Eldritch Adept', source:"TCoE", prereq:'Spellcasting or Pact Magic', desc:'You learn one Eldritch Invocation of your choice (from those with no other prerequisite).' },
  { name:'Metamagic Adept', source:"TCoE", prereq:'Spellcasting or Pact Magic', desc:'You learn two Metamagic options from the sorcerer list and gain 2 sorcery points to use only for them.' },
  { name:'Gunner', source:"TCoE", ability:{dex:1}, desc:'Proficiency with firearms; you ignore the loading property of firearms; being within 5 ft of a hostile creature doesn\'t impose disadvantage on ranged attacks.' },
  { name:'Fighting Initiate', source:"TCoE", prereq:'Proficiency with a martial weapon', desc:'You learn one Fighting Style option of your choice from the fighter list.' },
];

function seedFeats(force) { seedCatalog('feats', ['name', 'source'], FEATS, force); }

// D&D 5e SRD spells, one per line as:
//   name | level (0 = cantrip) | school | casting time | range | components | duration | classes
// Rules text is deliberately NOT included here — see the spells table comment. Import
// verbatim descriptions later with POST /api/spells/import.
const SPELL_ROWS = `
Acid Splash|0|Conjuration|1 action|60 ft|V,S|Instantaneous|Sorcerer,Wizard
Blade Ward|0|Abjuration|1 action|Self|V,S|1 round|Bard,Sorcerer,Warlock,Wizard
Chill Touch|0|Necromancy|1 action|120 ft|V,S|1 round|Sorcerer,Warlock,Wizard
Dancing Lights|0|Evocation|1 action|120 ft|V,S,M|Concentration, up to 1 minute|Bard,Sorcerer,Wizard
Druidcraft|0|Transmutation|1 action|30 ft|V,S|Instantaneous|Druid
Eldritch Blast|0|Evocation|1 action|120 ft|V,S|Instantaneous|Warlock
Fire Bolt|0|Evocation|1 action|120 ft|V,S|Instantaneous|Sorcerer,Wizard
Friends|0|Enchantment|1 action|Self|S,M|Concentration, up to 1 minute|Bard,Sorcerer,Warlock,Wizard
Guidance|0|Divination|1 action|Touch|V,S|Concentration, up to 1 minute|Cleric,Druid
Light|0|Evocation|1 action|Touch|V,M|1 hour|Bard,Cleric,Sorcerer,Wizard
Mage Hand|0|Conjuration|1 action|30 ft|V,S|1 minute|Bard,Sorcerer,Warlock,Wizard
Mending|0|Transmutation|1 minute|Touch|V,S,M|Instantaneous|Bard,Cleric,Druid,Sorcerer,Wizard
Message|0|Transmutation|1 action|120 ft|V,S,M|1 round|Bard,Sorcerer,Wizard
Minor Illusion|0|Illusion|1 action|30 ft|S,M|1 minute|Bard,Sorcerer,Warlock,Wizard
Poison Spray|0|Conjuration|1 action|10 ft|V,S|Instantaneous|Druid,Sorcerer,Warlock,Wizard
Prestidigitation|0|Transmutation|1 action|10 ft|V,S|Up to 1 hour|Bard,Sorcerer,Warlock,Wizard
Produce Flame|0|Conjuration|1 action|Self|V,S|10 minutes|Druid
Ray of Frost|0|Evocation|1 action|60 ft|V,S|Instantaneous|Sorcerer,Wizard
Resistance|0|Abjuration|1 action|Touch|V,S,M|Concentration, up to 1 minute|Cleric,Druid
Sacred Flame|0|Evocation|1 action|60 ft|V,S|Instantaneous|Cleric
Shillelagh|0|Transmutation|1 bonus action|Touch|V,S,M|1 minute|Druid
Shocking Grasp|0|Evocation|1 action|Touch|V,S|Instantaneous|Sorcerer,Wizard
Spare the Dying|0|Necromancy|1 action|Touch|V,S|Instantaneous|Cleric
Thaumaturgy|0|Transmutation|1 action|30 ft|V|Up to 1 minute|Cleric
Thorn Whip|0|Transmutation|1 action|30 ft|V,S,M|Instantaneous|Druid
True Strike|0|Divination|1 action|30 ft|S|Concentration, up to 1 round|Bard,Sorcerer,Warlock,Wizard
Vicious Mockery|0|Enchantment|1 action|60 ft|V|Instantaneous|Bard
Booming Blade|0|Evocation|1 action|Self (5-ft radius)|S,M|1 round|Sorcerer,Warlock,Wizard
Control Flames|0|Transmutation|1 action|60 ft|S|Instantaneous|Druid,Sorcerer,Wizard
Create Bonfire|0|Conjuration|1 action|60 ft|V,S|Concentration, up to 1 minute|Druid,Sorcerer,Warlock,Wizard
Frostbite|0|Evocation|1 action|60 ft|V,S|Instantaneous|Druid,Sorcerer,Warlock,Wizard
Green-Flame Blade|0|Evocation|1 action|Self (5-ft radius)|S,M|Instantaneous|Sorcerer,Warlock,Wizard
Gust|0|Transmutation|1 action|30 ft|V,S|Instantaneous|Druid,Sorcerer,Wizard
Infestation|0|Conjuration|1 action|30 ft|V,S,M|Instantaneous|Druid,Sorcerer,Warlock,Wizard
Lightning Lure|0|Evocation|1 action|Self (15-ft radius)|V|Instantaneous|Sorcerer,Warlock,Wizard
Magic Stone|0|Transmutation|1 bonus action|Touch|V,S|1 minute|Druid,Warlock
Mind Sliver|0|Enchantment|1 action|60 ft|V|1 round|Sorcerer,Warlock,Wizard
Mold Earth|0|Transmutation|1 action|30 ft|S|Instantaneous|Druid,Sorcerer,Wizard
Primal Savagery|0|Transmutation|1 action|Self|S|Instantaneous|Druid
Sword Burst|0|Conjuration|1 action|Self (5-ft radius)|V|Instantaneous|Sorcerer,Warlock,Wizard
Thunderclap|0|Evocation|1 action|Self (5-ft radius)|S|Instantaneous|Druid,Sorcerer,Warlock,Wizard
Toll the Dead|0|Necromancy|1 action|60 ft|V,S|Instantaneous|Cleric,Warlock,Wizard
Word of Radiance|0|Evocation|1 action|5 ft|V,M|Instantaneous|Cleric
Alarm|1|Abjuration|1 minute|30 ft|V,S,M|8 hours|Ranger,Wizard
Animal Friendship|1|Enchantment|1 action|30 ft|V,S,M|24 hours|Bard,Druid,Ranger
Armor of Agathys|1|Abjuration|1 action|Self|V,S,M|1 hour|Warlock
Arms of Hadar|1|Conjuration|1 action|Self (10-ft radius)|V,S|Instantaneous|Warlock
Bane|1|Enchantment|1 action|30 ft|V,S,M|Concentration, up to 1 minute|Bard,Cleric
Bless|1|Enchantment|1 action|30 ft|V,S,M|Concentration, up to 1 minute|Cleric,Paladin
Burning Hands|1|Evocation|1 action|Self (15-ft cone)|V,S|Instantaneous|Sorcerer,Wizard
Charm Person|1|Enchantment|1 action|30 ft|V,S|1 hour|Bard,Druid,Sorcerer,Warlock,Wizard
Chromatic Orb|1|Evocation|1 action|90 ft|V,S,M|Instantaneous|Sorcerer,Wizard
Color Spray|1|Illusion|1 action|Self (15-ft cone)|V,S,M|1 round|Sorcerer,Wizard
Command|1|Enchantment|1 action|60 ft|V|1 round|Cleric,Paladin
Compelled Duel|1|Enchantment|1 bonus action|30 ft|V|Concentration, up to 1 minute|Paladin
Comprehend Languages|1|Divination|1 action|Self|V,S,M|1 hour|Bard,Sorcerer,Warlock,Wizard
Create or Destroy Water|1|Transmutation|1 action|30 ft|V,S,M|Instantaneous|Cleric,Druid
Cure Wounds|1|Evocation|1 action|Touch|V,S|Instantaneous|Bard,Cleric,Druid,Paladin,Ranger
Detect Evil and Good|1|Divination|1 action|Self|V,S|Concentration, up to 10 minutes|Cleric,Paladin
Detect Magic|1|Divination|1 action|Self|V,S|Concentration, up to 10 minutes|Bard,Cleric,Druid,Paladin,Ranger,Sorcerer,Wizard
Detect Poison and Disease|1|Divination|1 action|Self|V,S,M|Concentration, up to 10 minutes|Cleric,Druid,Paladin,Ranger
Disguise Self|1|Illusion|1 action|Self|V,S|1 hour|Bard,Sorcerer,Wizard
Dissonant Whispers|1|Enchantment|1 action|60 ft|V|Instantaneous|Bard
Divine Favor|1|Evocation|1 bonus action|Self|V,S|Concentration, up to 1 minute|Paladin
Ensnaring Strike|1|Conjuration|1 bonus action|Self|V|Concentration, up to 1 minute|Ranger
Entangle|1|Conjuration|1 action|90 ft|V,S|Concentration, up to 1 minute|Druid
Expeditious Retreat|1|Transmutation|1 bonus action|Self|V,S|Concentration, up to 10 minutes|Sorcerer,Warlock,Wizard
Faerie Fire|1|Evocation|1 action|60 ft|V|Concentration, up to 1 minute|Bard,Druid
False Life|1|Necromancy|1 action|Self|V,S,M|1 hour|Sorcerer,Wizard
Feather Fall|1|Transmutation|1 reaction|60 ft|V,M|1 minute|Bard,Sorcerer,Wizard
Find Familiar|1|Conjuration|1 hour|10 ft|V,S,M|Instantaneous|Wizard
Fog Cloud|1|Conjuration|1 action|120 ft|V,S|Concentration, up to 1 hour|Druid,Ranger,Sorcerer,Wizard
Goodberry|1|Transmutation|1 action|Touch|V,S,M|Instantaneous|Druid,Ranger
Grease|1|Conjuration|1 action|60 ft|V,S,M|1 minute|Wizard
Guiding Bolt|1|Evocation|1 action|120 ft|V,S|1 round|Cleric
Hail of Thorns|1|Conjuration|1 bonus action|Self|V|Concentration, up to 1 minute|Ranger
Healing Word|1|Evocation|1 bonus action|60 ft|V|Instantaneous|Bard,Cleric,Druid
Hellish Rebuke|1|Evocation|1 reaction|60 ft|V,S|Instantaneous|Warlock
Heroism|1|Enchantment|1 action|Touch|V,S|Concentration, up to 1 minute|Bard,Paladin
Hex|1|Enchantment|1 bonus action|90 ft|V,S,M|Concentration, up to 1 hour|Warlock
Hunter's Mark|1|Divination|1 bonus action|90 ft|V|Concentration, up to 1 hour|Ranger
Identify|1|Divination|1 minute|Touch|V,S,M|Instantaneous|Bard,Wizard
Illusory Script|1|Illusion|1 minute|Touch|S,M|10 days|Bard,Warlock,Wizard
Inflict Wounds|1|Necromancy|1 action|Touch|V,S|Instantaneous|Cleric
Jump|1|Transmutation|1 action|Touch|V,S,M|1 minute|Druid,Ranger,Sorcerer,Wizard
Longstrider|1|Transmutation|1 action|Touch|V,S,M|1 hour|Bard,Druid,Ranger,Wizard
Mage Armor|1|Abjuration|1 action|Touch|V,S,M|8 hours|Sorcerer,Wizard
Magic Missile|1|Evocation|1 action|120 ft|V,S|Instantaneous|Sorcerer,Wizard
Protection from Evil and Good|1|Abjuration|1 action|Touch|V,S,M|Concentration, up to 10 minutes|Cleric,Paladin,Warlock,Wizard
Purify Food and Drink|1|Transmutation|1 action|10 ft|V,S|Instantaneous|Cleric,Druid,Paladin
Ray of Sickness|1|Necromancy|1 action|60 ft|V,S|Instantaneous|Sorcerer,Wizard
Sanctuary|1|Abjuration|1 bonus action|30 ft|V,S,M|1 minute|Cleric
Searing Smite|1|Evocation|1 bonus action|Self|V|Concentration, up to 1 minute|Paladin
Shield|1|Abjuration|1 reaction|Self|V,S|1 round|Sorcerer,Wizard
Shield of Faith|1|Abjuration|1 bonus action|60 ft|V,S,M|Concentration, up to 10 minutes|Cleric,Paladin
Silent Image|1|Illusion|1 action|60 ft|V,S,M|Concentration, up to 10 minutes|Bard,Sorcerer,Wizard
Sleep|1|Enchantment|1 action|90 ft|V,S,M|1 minute|Bard,Sorcerer,Wizard
Speak with Animals|1|Divination|1 action|Self|V,S|10 minutes|Bard,Druid,Ranger
Tasha's Hideous Laughter|1|Enchantment|1 action|30 ft|V,S,M|Concentration, up to 1 minute|Bard,Wizard
Tenser's Floating Disk|1|Conjuration|1 action|30 ft|V,S,M|1 hour|Wizard
Thunderous Smite|1|Evocation|1 bonus action|Self|V|Concentration, up to 1 minute|Paladin
Thunderwave|1|Evocation|1 action|Self (15-ft cube)|V,S|Instantaneous|Bard,Druid,Sorcerer,Wizard
Unseen Servant|1|Conjuration|1 action|60 ft|V,S,M|1 hour|Bard,Warlock,Wizard
Witch Bolt|1|Evocation|1 action|30 ft|V,S,M|Concentration, up to 1 minute|Sorcerer,Warlock,Wizard
Wrathful Smite|1|Evocation|1 bonus action|Self|V|Concentration, up to 1 minute|Paladin
Aid|2|Abjuration|1 action|30 ft|V,S,M|8 hours|Cleric,Paladin
Alter Self|2|Transmutation|1 action|Self|V,S|Concentration, up to 1 hour|Sorcerer,Wizard
Animal Messenger|2|Enchantment|1 action|30 ft|V,S,M|24 hours|Bard,Druid,Ranger
Arcane Lock|2|Abjuration|1 action|Touch|V,S,M|Until dispelled|Wizard
Augury|2|Divination|1 minute|Self|V,S,M|Instantaneous|Cleric
Barkskin|2|Transmutation|1 action|Touch|V,S,M|Concentration, up to 1 hour|Druid,Ranger
Beast Sense|2|Divination|1 action|Touch|S|Concentration, up to 1 hour|Druid,Ranger
Blindness/Deafness|2|Necromancy|1 action|30 ft|V|1 minute|Bard,Cleric,Sorcerer,Wizard
Blur|2|Illusion|1 action|Self|V|Concentration, up to 1 minute|Sorcerer,Wizard
Branding Smite|2|Evocation|1 bonus action|Self|V|Concentration, up to 1 minute|Paladin
Calm Emotions|2|Enchantment|1 action|60 ft|V,S|Concentration, up to 1 minute|Bard,Cleric
Cloud of Daggers|2|Conjuration|1 action|60 ft|V,S,M|Concentration, up to 1 minute|Bard,Sorcerer,Warlock,Wizard
Continual Flame|2|Evocation|1 action|Touch|V,S,M|Until dispelled|Cleric,Wizard
Cordon of Arrows|2|Transmutation|1 action|5 ft|V,S,M|8 hours|Ranger
Crown of Madness|2|Enchantment|1 action|120 ft|V,S|Concentration, up to 1 minute|Bard,Sorcerer,Warlock,Wizard
Darkness|2|Evocation|1 action|60 ft|V,M|Concentration, up to 10 minutes|Sorcerer,Warlock,Wizard
Darkvision|2|Transmutation|1 action|Touch|V,S,M|8 hours|Druid,Ranger,Sorcerer,Wizard
Detect Thoughts|2|Divination|1 action|Self|V,S,M|Concentration, up to 1 minute|Bard,Sorcerer,Wizard
Enhance Ability|2|Transmutation|1 action|Touch|V,S,M|Concentration, up to 1 hour|Bard,Cleric,Druid,Sorcerer
Enlarge/Reduce|2|Transmutation|1 action|30 ft|V,S,M|Concentration, up to 1 minute|Sorcerer,Wizard
Enthrall|2|Enchantment|1 action|60 ft|V,S|1 minute|Bard,Warlock
Find Steed|2|Conjuration|10 minutes|30 ft|V,S|Instantaneous|Paladin
Find Traps|2|Divination|1 action|120 ft|V,S|Instantaneous|Cleric,Druid,Ranger
Flame Blade|2|Evocation|1 bonus action|Self|V,S,M|Concentration, up to 10 minutes|Druid
Flaming Sphere|2|Conjuration|1 action|60 ft|V,S,M|Concentration, up to 1 minute|Druid,Wizard
Gentle Repose|2|Necromancy|1 action|Touch|V,S,M|10 days|Cleric,Wizard
Gust of Wind|2|Evocation|1 action|Self (60-ft line)|V,S,M|Concentration, up to 1 minute|Druid,Sorcerer,Wizard
Heat Metal|2|Transmutation|1 action|60 ft|V,S,M|Concentration, up to 1 minute|Bard,Druid
Hold Person|2|Enchantment|1 action|60 ft|V,S,M|Concentration, up to 1 minute|Bard,Cleric,Druid,Sorcerer,Warlock,Wizard
Invisibility|2|Illusion|1 action|Touch|V,S,M|Concentration, up to 1 hour|Bard,Sorcerer,Warlock,Wizard
Knock|2|Transmutation|1 action|60 ft|V|Instantaneous|Bard,Sorcerer,Wizard
Lesser Restoration|2|Abjuration|1 action|Touch|V,S|Instantaneous|Bard,Cleric,Druid,Paladin,Ranger
Levitate|2|Transmutation|1 action|60 ft|V,S,M|Concentration, up to 10 minutes|Sorcerer,Wizard
Locate Animals or Plants|2|Divination|1 action|Self|V,S,M|Instantaneous|Bard,Druid,Ranger
Locate Object|2|Divination|1 action|Self|V,S,M|Concentration, up to 10 minutes|Bard,Cleric,Druid,Paladin,Ranger,Wizard
Magic Mouth|2|Illusion|1 minute|30 ft|V,S,M|Until dispelled|Bard,Wizard
Magic Weapon|2|Transmutation|1 bonus action|Touch|V,S|Concentration, up to 1 hour|Paladin,Wizard
Mirror Image|2|Illusion|1 action|Self|V,S|1 minute|Sorcerer,Warlock,Wizard
Misty Step|2|Conjuration|1 bonus action|Self|V|Instantaneous|Sorcerer,Warlock,Wizard
Moonbeam|2|Evocation|1 action|120 ft|V,S,M|Concentration, up to 1 minute|Druid
Pass without Trace|2|Abjuration|1 action|Self|V,S,M|Concentration, up to 1 hour|Druid,Ranger
Phantasmal Force|2|Illusion|1 action|60 ft|V,S,M|Concentration, up to 1 minute|Bard,Sorcerer,Wizard
Prayer of Healing|2|Evocation|10 minutes|30 ft|V|Instantaneous|Cleric
Protection from Poison|2|Abjuration|1 action|Touch|V,S|1 hour|Cleric,Druid,Paladin,Ranger
Ray of Enfeeblement|2|Necromancy|1 action|60 ft|V,S|Concentration, up to 1 minute|Warlock,Wizard
Rope Trick|2|Transmutation|1 action|Touch|V,S,M|1 hour|Wizard
Scorching Ray|2|Evocation|1 action|120 ft|V,S|Instantaneous|Sorcerer,Wizard
See Invisibility|2|Divination|1 action|Self|V,S,M|1 hour|Bard,Sorcerer,Wizard
Shatter|2|Evocation|1 action|60 ft|V,S,M|Instantaneous|Bard,Sorcerer,Warlock,Wizard
Silence|2|Illusion|1 action|120 ft|V,S|Concentration, up to 10 minutes|Bard,Cleric,Ranger
Spider Climb|2|Transmutation|1 action|Touch|V,S,M|Concentration, up to 1 hour|Sorcerer,Warlock,Wizard
Spike Growth|2|Transmutation|1 action|150 ft|V,S,M|Concentration, up to 10 minutes|Druid,Ranger
Spiritual Weapon|2|Evocation|1 bonus action|60 ft|V,S|1 minute|Cleric
Suggestion|2|Enchantment|1 action|30 ft|V,M|Concentration, up to 8 hours|Bard,Sorcerer,Warlock,Wizard
Warding Bond|2|Abjuration|1 action|Touch|V,S,M|1 hour|Cleric
Web|2|Conjuration|1 action|60 ft|V,S,M|Concentration, up to 1 hour|Sorcerer,Wizard
Zone of Truth|2|Enchantment|1 action|60 ft|V,S|10 minutes|Bard,Cleric,Paladin
Animate Dead|3|Necromancy|1 minute|10 ft|V,S,M|Instantaneous|Cleric,Wizard
Aura of Vitality|3|Evocation|1 action|Self (30-ft radius)|V|Concentration, up to 1 minute|Paladin
Beacon of Hope|3|Abjuration|1 action|30 ft|V,S|Concentration, up to 1 minute|Cleric
Bestow Curse|3|Necromancy|1 action|Touch|V,S|Concentration, up to 1 minute|Bard,Cleric,Wizard
Blinding Smite|3|Evocation|1 bonus action|Self|V|Concentration, up to 1 minute|Paladin
Blink|3|Transmutation|1 action|Self|V,S|1 minute|Sorcerer,Wizard
Call Lightning|3|Conjuration|1 action|120 ft|V,S|Concentration, up to 10 minutes|Druid
Clairvoyance|3|Divination|10 minutes|1 mile|V,S,M|Concentration, up to 10 minutes|Bard,Cleric,Sorcerer,Wizard
Conjure Animals|3|Conjuration|1 action|60 ft|V,S|Concentration, up to 1 hour|Druid,Ranger
Conjure Barrage|3|Conjuration|1 action|Self (60-ft cone)|V,S,M|Instantaneous|Ranger
Counterspell|3|Abjuration|1 reaction|60 ft|S|Instantaneous|Sorcerer,Warlock,Wizard
Create Food and Water|3|Conjuration|1 action|30 ft|V,S|Instantaneous|Cleric,Paladin
Crusader's Mantle|3|Evocation|1 action|Self (30-ft radius)|V|Concentration, up to 1 minute|Paladin
Daylight|3|Evocation|1 action|60 ft|V,S|1 hour|Cleric,Druid,Paladin,Ranger,Sorcerer
Dispel Magic|3|Abjuration|1 action|120 ft|V,S|Instantaneous|Bard,Cleric,Druid,Paladin,Sorcerer,Warlock,Wizard
Elemental Weapon|3|Transmutation|1 action|Touch|V,S|Concentration, up to 1 hour|Paladin
Fear|3|Illusion|1 action|Self (30-ft cone)|V,S,M|Concentration, up to 1 minute|Bard,Sorcerer,Warlock,Wizard
Feign Death|3|Necromancy|1 action|Touch|V,S,M|1 hour|Bard,Cleric,Druid,Wizard
Fireball|3|Evocation|1 action|150 ft|V,S,M|Instantaneous|Sorcerer,Wizard
Fly|3|Transmutation|1 action|Touch|V,S,M|Concentration, up to 10 minutes|Sorcerer,Warlock,Wizard
Gaseous Form|3|Transmutation|1 action|Touch|V,S,M|Concentration, up to 1 hour|Sorcerer,Warlock,Wizard
Glyph of Warding|3|Abjuration|1 hour|Touch|V,S,M|Until dispelled or triggered|Bard,Cleric,Wizard
Haste|3|Transmutation|1 action|30 ft|V,S,M|Concentration, up to 1 minute|Sorcerer,Wizard
Hunger of Hadar|3|Conjuration|1 action|150 ft|V,S,M|Concentration, up to 1 minute|Warlock
Hypnotic Pattern|3|Illusion|1 action|120 ft|S,M|Concentration, up to 1 minute|Bard,Sorcerer,Warlock,Wizard
Lightning Arrow|3|Transmutation|1 bonus action|Self|V,S|Concentration, up to 1 minute|Ranger
Lightning Bolt|3|Evocation|1 action|Self (100-ft line)|V,S,M|Instantaneous|Sorcerer,Wizard
Magic Circle|3|Abjuration|1 minute|10 ft|V,S,M|1 hour|Cleric,Paladin,Warlock,Wizard
Major Image|3|Illusion|1 action|120 ft|V,S,M|Concentration, up to 10 minutes|Bard,Sorcerer,Warlock,Wizard
Mass Healing Word|3|Evocation|1 bonus action|60 ft|V|Instantaneous|Cleric
Meld into Stone|3|Transmutation|1 action|Touch|V,S|8 hours|Cleric,Druid
Nondetection|3|Abjuration|1 action|Touch|V,S,M|8 hours|Bard,Ranger,Wizard
Phantom Steed|3|Illusion|1 minute|30 ft|V,S|1 hour|Wizard
Plant Growth|3|Transmutation|1 action|150 ft|V,S|Instantaneous|Bard,Druid,Ranger
Protection from Energy|3|Abjuration|1 action|Touch|V,S|Concentration, up to 1 hour|Cleric,Druid,Ranger,Sorcerer,Wizard
Remove Curse|3|Abjuration|1 action|Touch|V,S|Instantaneous|Cleric,Paladin,Warlock,Wizard
Revivify|3|Necromancy|1 action|Touch|V,S,M|Instantaneous|Cleric,Paladin
Sending|3|Evocation|1 action|Unlimited|V,S,M|1 round|Bard,Cleric,Wizard
Sleet Storm|3|Conjuration|1 action|150 ft|V,S,M|Concentration, up to 1 minute|Druid,Sorcerer,Wizard
Slow|3|Transmutation|1 action|120 ft|V,S,M|Concentration, up to 1 minute|Sorcerer,Wizard
Speak with Dead|3|Necromancy|1 action|10 ft|V,S,M|10 minutes|Bard,Cleric
Speak with Plants|3|Transmutation|1 action|Self (30-ft radius)|V,S|10 minutes|Bard,Druid,Ranger
Spirit Guardians|3|Conjuration|1 action|Self (15-ft radius)|V,S,M|Concentration, up to 10 minutes|Cleric
Stinking Cloud|3|Conjuration|1 action|90 ft|V,S,M|Concentration, up to 1 minute|Bard,Sorcerer,Wizard
Tongues|3|Divination|1 action|Touch|V,M|1 hour|Bard,Cleric,Sorcerer,Warlock,Wizard
Vampiric Touch|3|Necromancy|1 action|Self|V,S|Concentration, up to 1 minute|Warlock,Wizard
Water Breathing|3|Transmutation|1 action|30 ft|V,S,M|24 hours|Druid,Ranger,Sorcerer,Wizard
Water Walk|3|Transmutation|1 action|30 ft|V,S,M|1 hour|Cleric,Druid,Ranger,Sorcerer
Wind Wall|3|Evocation|1 action|120 ft|V,S,M|Concentration, up to 1 minute|Druid,Ranger
Arcane Eye|4|Divination|1 action|30 ft|V,S,M|Concentration, up to 1 hour|Wizard
Banishment|4|Abjuration|1 action|60 ft|V,S,M|Concentration, up to 1 minute|Cleric,Paladin,Sorcerer,Warlock,Wizard
Blight|4|Necromancy|1 action|30 ft|V,S|Instantaneous|Druid,Sorcerer,Warlock,Wizard
Compulsion|4|Enchantment|1 action|30 ft|V,S|Concentration, up to 1 minute|Bard
Confusion|4|Enchantment|1 action|90 ft|V,S,M|Concentration, up to 1 minute|Bard,Druid,Sorcerer,Wizard
Conjure Minor Elementals|4|Conjuration|1 minute|90 ft|V,S|Concentration, up to 1 hour|Druid,Wizard
Conjure Woodland Beings|4|Conjuration|1 action|60 ft|V,S,M|Concentration, up to 1 hour|Druid,Ranger
Control Water|4|Transmutation|1 action|300 ft|V,S,M|Concentration, up to 10 minutes|Cleric,Druid,Wizard
Death Ward|4|Abjuration|1 action|Touch|V,S|8 hours|Cleric,Paladin
Dimension Door|4|Conjuration|1 action|500 ft|V|Instantaneous|Bard,Sorcerer,Warlock,Wizard
Divination|4|Divination|1 action|Self|V,S,M|Instantaneous|Cleric
Dominate Beast|4|Enchantment|1 action|60 ft|V,S|Concentration, up to 1 minute|Druid,Sorcerer
Fabricate|4|Transmutation|10 minutes|120 ft|V,S|Instantaneous|Wizard
Faithful Hound|4|Conjuration|1 action|30 ft|V,S,M|8 hours|Wizard
Fire Shield|4|Evocation|1 action|Self|V,S,M|10 minutes|Wizard
Freedom of Movement|4|Abjuration|1 action|Touch|V,S,M|1 hour|Bard,Cleric,Druid,Ranger
Giant Insect|4|Transmutation|1 action|30 ft|V,S|Concentration, up to 10 minutes|Druid
Grasping Vine|4|Conjuration|1 bonus action|30 ft|V,S|Concentration, up to 1 minute|Druid,Ranger
Greater Invisibility|4|Illusion|1 action|Touch|V,S|Concentration, up to 1 minute|Bard,Sorcerer,Wizard
Guardian of Faith|4|Conjuration|1 action|30 ft|V|8 hours|Cleric
Hallucinatory Terrain|4|Illusion|10 minutes|300 ft|V,S,M|24 hours|Bard,Druid,Warlock,Wizard
Ice Storm|4|Evocation|1 action|300 ft|V,S,M|Instantaneous|Druid,Sorcerer,Wizard
Locate Creature|4|Divination|1 action|Self|V,S,M|Concentration, up to 1 hour|Bard,Cleric,Druid,Paladin,Ranger,Wizard
Otiluke's Resilient Sphere|4|Evocation|1 action|30 ft|V,S,M|Concentration, up to 1 minute|Wizard
Phantasmal Killer|4|Illusion|1 action|120 ft|V,S|Concentration, up to 1 minute|Wizard
Polymorph|4|Transmutation|1 action|60 ft|V,S,M|Concentration, up to 1 hour|Bard,Druid,Sorcerer,Wizard
Staggering Smite|4|Evocation|1 bonus action|Self|V|Concentration, up to 1 minute|Paladin
Stone Shape|4|Transmutation|1 action|Touch|V,S,M|Instantaneous|Cleric,Druid,Wizard
Stoneskin|4|Abjuration|1 action|Touch|V,S,M|Concentration, up to 1 hour|Druid,Ranger,Sorcerer,Wizard
Wall of Fire|4|Evocation|1 action|120 ft|V,S,M|Concentration, up to 1 minute|Druid,Sorcerer,Wizard
Antilife Shell|5|Abjuration|1 action|Self (10-ft radius)|V,S|Concentration, up to 1 hour|Druid
Awaken|5|Transmutation|8 hours|Touch|V,S,M|Instantaneous|Bard,Druid
Banishing Smite|5|Abjuration|1 bonus action|Self|V|Concentration, up to 1 minute|Paladin
Bigby's Hand|5|Evocation|1 action|120 ft|V,S,M|Concentration, up to 1 minute|Wizard
Circle of Power|5|Abjuration|1 action|Self (30-ft radius)|V|Concentration, up to 10 minutes|Paladin
Cloudkill|5|Conjuration|1 action|120 ft|V,S|Concentration, up to 10 minutes|Sorcerer,Wizard
Commune|5|Divination|1 minute|Self|V,S,M|1 minute|Cleric
Commune with Nature|5|Divination|1 minute|Self|V,S|Instantaneous|Druid,Ranger
Cone of Cold|5|Evocation|1 action|Self (60-ft cone)|V,S,M|Instantaneous|Sorcerer,Wizard
Conjure Elemental|5|Conjuration|1 minute|90 ft|V,S,M|Concentration, up to 1 hour|Druid,Wizard
Conjure Volley|5|Conjuration|1 action|150 ft|V,S,M|Instantaneous|Ranger
Contact Other Plane|5|Divination|1 minute|Self|V|1 minute|Warlock,Wizard
Contagion|5|Necromancy|1 action|Touch|V,S|7 days|Cleric,Druid
Creation|5|Illusion|1 minute|30 ft|V,S,M|Special|Sorcerer,Wizard
Destructive Wave|5|Evocation|1 action|Self (30-ft radius)|V|Instantaneous|Paladin
Dispel Evil and Good|5|Abjuration|1 action|Self|V,S,M|Concentration, up to 1 minute|Cleric,Paladin
Dominate Person|5|Enchantment|1 action|60 ft|V,S|Concentration, up to 1 minute|Bard,Sorcerer,Wizard
Dream|5|Illusion|1 minute|Special|V,S,M|8 hours|Bard,Warlock,Wizard
Flame Strike|5|Evocation|1 action|60 ft|V,S,M|Instantaneous|Cleric
Geas|5|Enchantment|1 minute|60 ft|V|30 days|Bard,Cleric,Druid,Paladin,Wizard
Greater Restoration|5|Abjuration|1 action|Touch|V,S,M|Instantaneous|Bard,Cleric,Druid
Hallow|5|Evocation|24 hours|Touch|V,S,M|Until dispelled|Cleric
Hold Monster|5|Enchantment|1 action|90 ft|V,S,M|Concentration, up to 1 minute|Bard,Sorcerer,Warlock,Wizard
Insect Plague|5|Conjuration|1 action|300 ft|V,S,M|Concentration, up to 10 minutes|Cleric,Druid,Sorcerer
Legend Lore|5|Divination|10 minutes|Self|V,S,M|Instantaneous|Bard,Cleric,Wizard
Mass Cure Wounds|5|Evocation|1 action|60 ft|V,S|Instantaneous|Bard,Cleric,Druid
Mislead|5|Illusion|1 action|Self|S|Concentration, up to 1 hour|Bard,Wizard
Modify Memory|5|Enchantment|1 action|30 ft|V,S|Concentration, up to 1 minute|Bard,Wizard
Passwall|5|Transmutation|1 action|30 ft|V,S,M|1 hour|Wizard
Planar Binding|5|Abjuration|1 hour|60 ft|V,S,M|24 hours|Bard,Cleric,Druid,Wizard
Raise Dead|5|Necromancy|1 hour|Touch|V,S,M|Instantaneous|Bard,Cleric,Paladin
Reincarnate|5|Transmutation|1 hour|Touch|V,S,M|Instantaneous|Druid
Scrying|5|Divination|10 minutes|Self|V,S,M|Concentration, up to 10 minutes|Bard,Cleric,Druid,Warlock,Wizard
Seeming|5|Illusion|1 action|30 ft|V,S|8 hours|Bard,Sorcerer,Warlock,Wizard
Swift Quiver|5|Transmutation|1 bonus action|Touch|V,S,M|Concentration, up to 1 minute|Ranger
Telekinesis|5|Transmutation|1 action|60 ft|V,S|Concentration, up to 10 minutes|Sorcerer,Wizard
Teleportation Circle|5|Conjuration|1 minute|10 ft|V,M|1 round|Bard,Sorcerer,Wizard
Tree Stride|5|Conjuration|1 action|Self|V,S|Concentration, up to 1 minute|Druid,Ranger
Wall of Force|5|Evocation|1 action|120 ft|V,S,M|Concentration, up to 10 minutes|Wizard
Wall of Stone|5|Evocation|1 action|120 ft|V,S,M|Concentration, up to 10 minutes|Druid,Sorcerer,Wizard
Blade Barrier|6|Evocation|1 action|90 ft|V,S|Concentration, up to 10 minutes|Cleric
Chain Lightning|6|Evocation|1 action|150 ft|V,S,M|Instantaneous|Sorcerer,Wizard
Circle of Death|6|Necromancy|1 action|150 ft|V,S,M|Instantaneous|Sorcerer,Warlock,Wizard
Conjure Fey|6|Conjuration|1 minute|90 ft|V,S|Concentration, up to 1 hour|Druid,Warlock
Contingency|6|Evocation|10 minutes|Self|V,S,M|10 days|Wizard
Create Undead|6|Necromancy|1 minute|10 ft|V,S,M|Instantaneous|Cleric,Warlock,Wizard
Disintegrate|6|Transmutation|1 action|60 ft|V,S,M|Instantaneous|Sorcerer,Wizard
Drawmij's Instant Summons|6|Conjuration|1 minute|Touch|V,S,M|Until dispelled|Wizard
Eyebite|6|Necromancy|1 action|Self|V,S|Concentration, up to 1 minute|Bard,Sorcerer,Warlock,Wizard
Find the Path|6|Divination|1 minute|Self|V,S,M|Concentration, up to 1 day|Bard,Cleric,Druid
Flesh to Stone|6|Transmutation|1 action|60 ft|V,S,M|Concentration, up to 1 minute|Warlock,Wizard
Forbiddance|6|Abjuration|10 minutes|Touch|V,S,M|1 day|Cleric
Globe of Invulnerability|6|Abjuration|1 action|Self (10-ft radius)|V,S,M|Concentration, up to 1 minute|Sorcerer,Wizard
Guards and Wards|6|Abjuration|10 minutes|Touch|V,S,M|24 hours|Bard,Wizard
Harm|6|Necromancy|1 action|60 ft|V,S|Instantaneous|Cleric
Heal|6|Evocation|1 action|60 ft|V,S|Instantaneous|Cleric,Druid
Heroes' Feast|6|Conjuration|10 minutes|30 ft|V,S,M|Instantaneous|Cleric,Druid
Magic Jar|6|Necromancy|1 minute|Self|V,S,M|Until dispelled|Wizard
Mass Suggestion|6|Enchantment|1 action|60 ft|V,M|24 hours|Bard,Sorcerer,Warlock,Wizard
Move Earth|6|Transmutation|1 action|120 ft|V,S,M|Concentration, up to 2 hours|Druid,Sorcerer,Wizard
Otiluke's Freezing Sphere|6|Evocation|1 action|300 ft|V,S,M|Instantaneous|Wizard
Otto's Irresistible Dance|6|Enchantment|1 action|30 ft|V|Concentration, up to 1 minute|Bard,Wizard
Planar Ally|6|Conjuration|10 minutes|60 ft|V,S|Instantaneous|Cleric
Programmed Illusion|6|Illusion|1 action|120 ft|V,S,M|Until dispelled|Bard,Wizard
Sunbeam|6|Evocation|1 action|Self (60-ft line)|V,S,M|Concentration, up to 1 minute|Druid,Sorcerer,Wizard
Transport via Plants|6|Conjuration|1 action|10 ft|V,S|1 round|Druid
True Seeing|6|Divination|1 action|Touch|V,S,M|1 hour|Bard,Cleric,Sorcerer,Warlock,Wizard
Wall of Ice|6|Evocation|1 action|120 ft|V,S,M|Concentration, up to 10 minutes|Wizard
Wall of Thorns|6|Conjuration|1 action|120 ft|V,S,M|Concentration, up to 10 minutes|Druid
Wind Walk|6|Transmutation|1 minute|30 ft|V,S,M|8 hours|Druid
Word of Recall|6|Conjuration|1 action|5 ft|V|Instantaneous|Cleric
Arcane Sword|7|Evocation|1 action|60 ft|V,S,M|Concentration, up to 1 minute|Bard,Wizard
Conjure Celestial|7|Conjuration|1 minute|90 ft|V,S|Concentration, up to 1 hour|Cleric
Delayed Blast Fireball|7|Evocation|1 action|150 ft|V,S,M|Concentration, up to 1 minute|Sorcerer,Wizard
Divine Word|7|Evocation|1 bonus action|30 ft|V|Instantaneous|Cleric
Etherealness|7|Transmutation|1 action|Self|V,S|Up to 8 hours|Bard,Cleric,Sorcerer,Warlock,Wizard
Finger of Death|7|Necromancy|1 action|60 ft|V,S|Instantaneous|Sorcerer,Warlock,Wizard
Fire Storm|7|Evocation|1 action|150 ft|V,S|Instantaneous|Cleric,Druid,Sorcerer
Forcecage|7|Evocation|1 action|100 ft|V,S,M|1 hour|Bard,Warlock,Wizard
Mirage Arcane|7|Illusion|10 minutes|Sight|V,S|10 days|Bard,Druid,Wizard
Mordenkainen's Magnificent Mansion|7|Conjuration|1 minute|300 ft|V,S,M|24 hours|Bard,Wizard
Mordenkainen's Sword|7|Evocation|1 action|60 ft|V,S,M|Concentration, up to 1 minute|Bard,Wizard
Plane Shift|7|Conjuration|1 action|Touch|V,S,M|Instantaneous|Cleric,Druid,Sorcerer,Warlock,Wizard
Prismatic Spray|7|Evocation|1 action|Self (60-ft cone)|V,S|Instantaneous|Sorcerer,Wizard
Project Image|7|Illusion|1 action|500 miles|V,S,M|Concentration, up to 1 day|Bard,Wizard
Regenerate|7|Transmutation|1 minute|Touch|V,S,M|1 hour|Bard,Cleric,Druid
Resurrection|7|Necromancy|1 hour|Touch|V,S,M|Instantaneous|Bard,Cleric
Reverse Gravity|7|Transmutation|1 action|100 ft|V,S,M|Concentration, up to 1 minute|Druid,Sorcerer,Wizard
Sequester|7|Transmutation|1 action|Touch|V,S,M|Until dispelled|Wizard
Simulacrum|7|Illusion|12 hours|Touch|V,S,M|Until dispelled|Wizard
Symbol|7|Abjuration|1 minute|Touch|V,S,M|Until dispelled or triggered|Bard,Cleric,Wizard
Teleport|7|Conjuration|1 action|10 ft|V|Instantaneous|Bard,Sorcerer,Wizard
Antimagic Field|8|Abjuration|1 action|Self (10-ft radius)|V,S,M|Concentration, up to 1 hour|Cleric,Wizard
Antipathy/Sympathy|8|Enchantment|1 hour|60 ft|V,S,M|10 days|Druid,Wizard
Clone|8|Necromancy|1 hour|Touch|V,S,M|Instantaneous|Wizard
Control Weather|8|Transmutation|10 minutes|Self (5-mile radius)|V,S,M|Concentration, up to 8 hours|Cleric,Druid,Wizard
Demiplane|8|Conjuration|1 action|60 ft|S|1 hour|Warlock,Wizard
Dominate Monster|8|Enchantment|1 action|60 ft|V,S|Concentration, up to 1 hour|Bard,Sorcerer,Warlock,Wizard
Earthquake|8|Evocation|1 action|500 ft|V,S,M|Concentration, up to 1 minute|Cleric,Druid,Sorcerer
Feeblemind|8|Enchantment|1 action|150 ft|V,S,M|Instantaneous|Bard,Druid,Warlock,Wizard
Glibness|8|Transmutation|1 action|Self|V|1 hour|Bard,Warlock
Holy Aura|8|Abjuration|1 action|Self|V,S,M|Concentration, up to 1 minute|Cleric
Incendiary Cloud|8|Conjuration|1 action|150 ft|V,S|Concentration, up to 1 minute|Sorcerer,Wizard
Maze|8|Conjuration|1 action|60 ft|V,S|Concentration, up to 10 minutes|Wizard
Mind Blank|8|Abjuration|1 action|Touch|V,S|24 hours|Bard,Wizard
Power Word Stun|8|Enchantment|1 action|60 ft|V|Instantaneous|Bard,Sorcerer,Warlock,Wizard
Sunburst|8|Evocation|1 action|150 ft|V,S,M|Instantaneous|Druid,Sorcerer,Wizard
Tsunami|8|Conjuration|1 minute|Sight|V,S|Concentration, up to 6 rounds|Druid
Astral Projection|9|Necromancy|1 hour|10 ft|V,S,M|Special|Cleric,Warlock,Wizard
Foresight|9|Divination|1 minute|Touch|V,S,M|8 hours|Bard,Druid,Warlock,Wizard
Gate|9|Conjuration|1 action|60 ft|V,S,M|Concentration, up to 1 minute|Cleric,Sorcerer,Wizard
Imprisonment|9|Abjuration|1 minute|30 ft|V,S,M|Until dispelled|Warlock,Wizard
Mass Heal|9|Evocation|1 action|60 ft|V,S|Instantaneous|Cleric
Meteor Swarm|9|Evocation|1 action|1 mile|V,S|Instantaneous|Sorcerer,Wizard
Power Word Heal|9|Evocation|1 action|Touch|V,S|Instantaneous|Bard
Power Word Kill|9|Enchantment|1 action|60 ft|V|Instantaneous|Bard,Sorcerer,Warlock,Wizard
Prismatic Wall|9|Abjuration|1 action|60 ft|V,S|10 minutes|Wizard
Shapechange|9|Transmutation|1 action|Self|V,S,M|Concentration, up to 1 hour|Druid,Wizard
Storm of Vengeance|9|Conjuration|1 action|Sight|V,S|Concentration, up to 1 minute|Druid
Time Stop|9|Transmutation|1 action|Self|V|Instantaneous|Sorcerer,Wizard
True Polymorph|9|Transmutation|1 action|30 ft|V,S,M|Concentration, up to 1 hour|Bard,Warlock,Wizard
True Resurrection|9|Necromancy|1 hour|Touch|V,S,M|Instantaneous|Cleric,Druid
Weird|9|Illusion|1 action|120 ft|V,S|Concentration, up to 1 minute|Wizard
Wish|9|Conjuration|1 action|Self|V|Instantaneous|Sorcerer,Wizard
Ceremony|1|Abjuration|1 hour|Touch|V,S,M|Instantaneous|Cleric,Paladin
Chaos Bolt|1|Evocation|1 action|120 ft|V,S|Instantaneous|Sorcerer
Frost Fingers|1|Evocation|1 action|Self (15-ft cone)|V,S|Instantaneous|Wizard
Snare|1|Abjuration|1 minute|Touch|S,M|8 hours|Druid,Ranger,Wizard
Zephyr Strike|1|Transmutation|1 bonus action|Self|V|Concentration, up to 1 minute|Ranger
Guiding Hand|1|Divination|1 action|10 ft|V,S|Concentration, up to 1 hour|Cleric,Wizard
Cause Fear|1|Necromancy|1 action|60 ft|V|Concentration, up to 1 minute|Warlock,Wizard
Distort Value|1|Illusion|1 action|Touch|V,S,M|8 hours|Bard,Sorcerer,Warlock,Wizard
Silvery Barbs|1|Enchantment|1 reaction|60 ft|V|Instantaneous|Bard,Sorcerer,Wizard
Tasha's Bubbling Cauldron|1|Conjuration|1 bonus action|5 ft|V,S,M|10 minutes|Warlock,Wizard
Gift of Alacrity|1|Divination|1 minute|Touch|V,S|8 hours|Wizard
Jim's Magic Missile|1|Evocation|1 action|120 ft|V,S,M|Instantaneous|Sorcerer,Wizard
Wild Cunning|1|Transmutation|1 bonus action|Self|V,S|Instantaneous|Druid,Ranger
Bless Weapon|1|Transmutation|1 action|Touch|V,S|1 minute|Paladin
Immovable Object|2|Transmutation|1 action|Touch|V,S,M|1 minute|Bard,Sorcerer,Wizard
Kinetic Jaunt|2|Transmutation|1 bonus action|Self|S|Concentration, up to 1 minute|Bard,Sorcerer,Wizard
Nathair's Mischief|2|Illusion|1 action|60 ft|V,S,M|Concentration, up to 1 minute|Bard,Sorcerer,Wizard
Pyrotechnics|2|Transmutation|1 action|60 ft|V,S|Instantaneous|Bard,Sorcerer,Wizard
Skywrite|2|Transmutation|1 action|Sight|V,S|Concentration, up to 1 day|Bard,Druid,Wizard
Wither and Bloom|2|Necromancy|1 action|60 ft|V,S,M|Instantaneous|Druid,Sorcerer,Wizard
Wristpocket|2|Conjuration|1 action|Self|S|Concentration, up to 1 hour|Wizard
Earthbind|2|Transmutation|1 action|300 ft|V|Concentration, up to 1 minute|Druid,Sorcerer,Warlock,Wizard
Borrowed Knowledge|2|Divination|1 action|Self|V,S,M|1 hour|Bard,Cleric,Warlock,Wizard
Rime's Binding Ice|2|Evocation|1 action|Self (30-ft cone)|S,M|Instantaneous|Sorcerer,Wizard
Vortex Warp|2|Conjuration|1 action|90 ft|V,S|Instantaneous|Sorcerer,Wizard
Summon Beast|2|Conjuration|1 action|90 ft|V,S,M|Concentration, up to 1 hour|Druid,Ranger
Mind Spike|2|Divination|1 action|60 ft|S|Concentration, up to 1 hour|Sorcerer,Warlock,Wizard
Ashardalon's Stride|3|Transmutation|1 bonus action|Self|V,S|Concentration, up to 1 minute|Ranger,Sorcerer,Wizard
Enemies Abound|3|Enchantment|1 action|120 ft|V,S|Concentration, up to 1 minute|Bard,Sorcerer,Warlock,Wizard
Flame Arrows|3|Transmutation|1 action|Touch|V,S|Concentration, up to 1 hour|Druid,Ranger,Sorcerer,Wizard
Intellect Fortress|3|Abjuration|1 action|30 ft|V|Concentration, up to 1 hour|Bard,Sorcerer,Warlock,Wizard
Life Transference|3|Necromancy|1 action|30 ft|V,S|Instantaneous|Cleric,Wizard
Melf's Minute Meteors|3|Evocation|1 action|120 ft|V,S,M|Concentration, up to 10 minutes|Sorcerer,Wizard
Summon Lesser Demons|3|Conjuration|1 action|60 ft|V,S,M|Concentration, up to 1 hour|Warlock,Wizard
Thunder Step|3|Conjuration|1 action|90 ft|V|Instantaneous|Sorcerer,Warlock,Wizard
Tiny Servant|3|Transmutation|1 minute|Touch|V,S|8 hours|Wizard
Wall of Water|3|Evocation|1 action|60 ft|V,S,M|Concentration, up to 10 minutes|Druid,Sorcerer,Wizard
Wall of Sand|3|Evocation|1 action|90 ft|V,S,M|Concentration, up to 10 minutes|Wizard
Catnap|3|Enchantment|1 action|30 ft|S,M|10 minutes|Bard,Sorcerer,Wizard
Galder's Tower|3|Conjuration|10 minutes|30 ft|V,S,M|24 hours|Wizard
Summon Shadowspawn|3|Conjuration|1 action|90 ft|V,S,M|Concentration, up to 1 hour|Warlock,Wizard
Summon Undead|3|Necromancy|1 action|90 ft|V,S,M|Concentration, up to 1 hour|Warlock,Wizard
Blood Boil|3|Evocation|1 action|60 ft|V,S|Concentration, up to 1 minute|Sorcerer,Warlock,Wizard
Antagonize|3|Enchantment|1 action|60 ft|V,S|Instantaneous|Bard,Cleric,Sorcerer,Warlock,Wizard
Fount of Moonlight|4|Evocation|1 bonus action|Self|V,S|Concentration, up to 1 minute|Bard,Druid,Ranger,Warlock
Charm Monster|4|Enchantment|1 action|30 ft|V,S|1 hour|Bard,Druid,Sorcerer,Warlock,Wizard
Elemental Bane|4|Transmutation|1 action|90 ft|V,S|Concentration, up to 1 minute|Druid,Warlock,Wizard
Watery Sphere|4|Conjuration|1 action|90 ft|V,S,M|Concentration, up to 1 minute|Druid,Sorcerer,Wizard
Summon Aberration|4|Conjuration|1 action|90 ft|V,S,M|Concentration, up to 1 hour|Warlock,Wizard
Summon Construct|4|Conjuration|1 action|90 ft|V,S,M|Concentration, up to 1 hour|Wizard
Summon Elemental|4|Conjuration|1 action|90 ft|V,S,M|Concentration, up to 1 hour|Druid,Ranger,Wizard
Vitriolic Sphere|4|Evocation|1 action|150 ft|V,S,M|Instantaneous|Sorcerer,Wizard
Gravity Sinkhole|4|Evocation|1 action|120 ft|V,S,M|Instantaneous|Wizard
Raulothim's Psychic Lance|4|Enchantment|1 action|120 ft|V|Instantaneous|Bard,Sorcerer,Warlock,Wizard
Storm Sphere|4|Evocation|1 action|150 ft|V,S|Concentration, up to 1 minute|Sorcerer,Wizard
Shadow of Moil|4|Necromancy|1 action|Self|V,S,M|Concentration, up to 1 minute|Warlock
Ego Whip|4|Enchantment|1 action|60 ft|V|Concentration, up to 1 minute|Bard,Sorcerer,Warlock,Wizard
Danse Macabre|5|Necromancy|1 action|60 ft|V,S|Concentration, up to 1 hour|Warlock,Wizard
Enervation|5|Necromancy|1 action|60 ft|V,S|Concentration, up to 1 minute|Sorcerer,Warlock,Wizard
Far Step|5|Conjuration|1 bonus action|Self|V|Concentration, up to 1 minute|Sorcerer,Warlock,Wizard
Holy Weapon|5|Evocation|1 bonus action|Touch|V,S|Concentration, up to 1 hour|Cleric,Paladin
Immolation|5|Evocation|1 action|90 ft|V,S|Concentration, up to 1 minute|Sorcerer,Wizard
Infernal Calling|5|Conjuration|1 minute|90 ft|V,S,M|Concentration, up to 1 hour|Warlock,Wizard
Maelstrom|5|Evocation|1 action|120 ft|V,S,M|Concentration, up to 1 minute|Druid
Negative Energy Flood|5|Necromancy|1 action|60 ft|V,M|Instantaneous|Warlock,Wizard
Skill Empowerment|5|Transmutation|1 action|Touch|V,S|Concentration, up to 1 hour|Bard,Sorcerer,Wizard
Summon Celestial|5|Conjuration|1 action|90 ft|V,S,M|Concentration, up to 1 hour|Cleric,Paladin
Summon Draconic Spirit|5|Conjuration|1 action|60 ft|V,S,M|Concentration, up to 1 hour|Druid,Ranger,Wizard
Transmute Rock|5|Transmutation|1 action|120 ft|V,S,M|Instantaneous|Druid,Wizard
Wrath of Nature|5|Evocation|1 action|120 ft|V,S|Concentration, up to 1 minute|Druid,Ranger
Yolande's Regal Presence|5|Enchantment|1 action|Self (10-ft radius)|V,S,M|Concentration, up to 1 minute|Bard,Wizard
Rary's Telepathic Bond|5|Divination|1 action|30 ft|V,S,M|1 hour|Bard,Wizard
Bones of the Earth|6|Transmutation|1 action|120 ft|V,S|Instantaneous|Druid
Druid Grove|6|Abjuration|10 minutes|Touch|V,S,M|24 hours|Druid
Fizban's Platinum Shield|6|Abjuration|1 action|60 ft|V,S,M|Concentration, up to 1 minute|Sorcerer,Wizard
Investiture of Flame|6|Transmutation|1 action|Self|V,S|Concentration, up to 10 minutes|Druid,Sorcerer,Warlock,Wizard
Investiture of Ice|6|Transmutation|1 action|Self|V,S|Concentration, up to 10 minutes|Druid,Sorcerer,Warlock,Wizard
Investiture of Stone|6|Transmutation|1 action|Self|V,S|Concentration, up to 10 minutes|Druid,Sorcerer,Warlock,Wizard
Investiture of Wind|6|Transmutation|1 action|Self|V,S|Concentration, up to 10 minutes|Druid,Sorcerer,Warlock,Wizard
Mental Prison|6|Illusion|1 action|60 ft|S|Concentration, up to 1 minute|Sorcerer,Warlock,Wizard
Primordial Ward|6|Abjuration|1 action|Self|V,S|Concentration, up to 1 minute|Druid
Scatter|6|Conjuration|1 action|30 ft|V|Instantaneous|Sorcerer,Warlock,Wizard
Soul Cage|6|Necromancy|1 reaction|60 ft|V,S,M|8 hours|Warlock,Wizard
Summon Fiend|6|Conjuration|1 minute|90 ft|V,S,M|Concentration, up to 1 hour|Warlock,Wizard
Tasha's Otherworldly Guise|6|Transmutation|1 bonus action|Self|V,S|Concentration, up to 1 minute|Sorcerer,Warlock,Wizard
Tenser's Transformation|6|Transmutation|1 action|Self|V,S,M|Concentration, up to 10 minutes|Wizard
Gravity Fissure|6|Evocation|1 action|Self (100-ft line)|V,S,M|Instantaneous|Wizard
Create Homunculus|6|Transmutation|1 hour|Touch|V,S,M|Instantaneous|Wizard
Dream of the Blue Veil|7|Conjuration|10 minutes|20 ft|V,S,M|6 hours|Bard,Sorcerer,Warlock,Wizard
Crown of Stars|7|Evocation|1 action|Self|V,S|1 hour|Sorcerer,Warlock,Wizard
Power Word Pain|7|Enchantment|1 action|60 ft|V|Instantaneous|Sorcerer,Warlock,Wizard
Temple of the Gods|7|Conjuration|1 hour|120 ft|V,S,M|24 hours|Cleric
Whirlwind|7|Evocation|1 action|300 ft|V,S,M|Concentration, up to 1 minute|Druid,Sorcerer,Wizard
Draconic Transformation|7|Transmutation|1 bonus action|Self|V,S,M|Concentration, up to 1 minute|Druid,Sorcerer,Wizard
Abi-Dalzim's Horrid Wilting|8|Necromancy|1 action|150 ft|V,S,M|Instantaneous|Sorcerer,Wizard
Illusory Dragon|8|Illusion|1 action|120 ft|S|Concentration, up to 1 minute|Wizard
Maddening Darkness|8|Evocation|1 action|150 ft|V,M|Concentration, up to 10 minutes|Warlock,Wizard
Mighty Fortress|8|Conjuration|1 minute|1 mile|V,S,M|Instantaneous|Wizard
Reality Break|8|Conjuration|1 action|60 ft|V,S,M|Concentration, up to 1 minute|Sorcerer,Wizard
Befuddlement|8|Enchantment|1 action|150 ft|V,S,M|Instantaneous|Bard,Druid,Warlock,Wizard
Mass Polymorph|9|Transmutation|1 action|120 ft|V,S,M|Concentration, up to 1 hour|Bard,Sorcerer,Wizard
Blade of Disaster|9|Conjuration|1 bonus action|60 ft|V,S|Concentration, up to 1 minute|Sorcerer,Warlock,Wizard
Invulnerability|9|Abjuration|1 action|Self|V,S,M|Concentration, up to 10 minutes|Wizard
Psychic Scream|9|Enchantment|1 action|90 ft|S|Instantaneous|Bard,Sorcerer,Warlock,Wizard
Ravenous Void|9|Evocation|1 action|1000 ft|V,S,M|Concentration, up to 1 minute|Wizard
`.trim().split('\n').map(line => {
  const [name, level, school, time, range, components, duration, classes] = line.split('|');
  return { name, level: Number(level), school, source: 'SRD',
           time, range, components, duration,
           classes: (classes || '').split(',').filter(Boolean), desc: '' };
});

function seedSpells(force) { seedCatalog('spells', ['name', 'level', 'school', 'source'], SPELL_ROWS, force); }

// Basic class reference: hit die, the two saving-throw proficiencies, primary ability,
// armor/weapon proficiencies, spellcasting ability (blank = non-caster), and a note.
const CLASSES = [
  { name:'Barbarian', source:'PHB', hitDie:'d12', saves:['STR','CON'], primary:'STR', armor:'Light, medium, shields', weapons:'Simple, martial', spellAbility:'', note:'Rage, Unarmored Defense.' },
  { name:'Bard',      source:'PHB', hitDie:'d8',  saves:['DEX','CHA'], primary:'CHA', armor:'Light', weapons:'Simple, hand crossbows, longswords, rapiers, shortswords', spellAbility:'CHA', note:'Bardic Inspiration; full caster.' },
  { name:'Cleric',    source:'PHB', hitDie:'d8',  saves:['WIS','CHA'], primary:'WIS', armor:'Light, medium, shields', weapons:'Simple', spellAbility:'WIS', note:'Divine Domain; full caster.' },
  { name:'Druid',     source:'PHB', hitDie:'d8',  saves:['INT','WIS'], primary:'WIS', armor:'Light, medium, shields (nonmetal)', weapons:'Clubs, daggers, darts, javelins, maces, quarterstaffs, scimitars, sickles, slings, spears', spellAbility:'WIS', note:'Wild Shape; full caster.' },
  { name:'Fighter',   source:'PHB', hitDie:'d10', saves:['STR','CON'], primary:'STR or DEX', armor:'All armor, shields', weapons:'Simple, martial', spellAbility:'', note:'Fighting Style, Second Wind, Action Surge.' },
  { name:'Monk',      source:'PHB', hitDie:'d8',  saves:['STR','DEX'], primary:'DEX & WIS', armor:'None', weapons:'Simple, shortswords', spellAbility:'', note:'Martial Arts, Ki, Unarmored Defense.' },
  { name:'Paladin',   source:'PHB', hitDie:'d10', saves:['WIS','CHA'], primary:'STR & CHA', armor:'All armor, shields', weapons:'Simple, martial', spellAbility:'CHA', note:'Divine Smite, Lay on Hands; half caster.' },
  { name:'Ranger',    source:'PHB', hitDie:'d10', saves:['STR','DEX'], primary:'DEX & WIS', armor:'Light, medium, shields', weapons:'Simple, martial', spellAbility:'WIS', note:'Favored Enemy; half caster.' },
  { name:'Rogue',     source:'PHB', hitDie:'d8',  saves:['DEX','INT'], primary:'DEX', armor:'Light', weapons:'Simple, hand crossbows, longswords, rapiers, shortswords', spellAbility:'', note:'Sneak Attack, Expertise, Cunning Action.' },
  { name:'Sorcerer',  source:'PHB', hitDie:'d6',  saves:['CON','CHA'], primary:'CHA', armor:'None', weapons:'Daggers, darts, slings, quarterstaffs, light crossbows', spellAbility:'CHA', note:'Sorcery Points, Metamagic; full caster.' },
  { name:'Warlock',   source:'PHB', hitDie:'d8',  saves:['WIS','CHA'], primary:'CHA', armor:'Light', weapons:'Simple', spellAbility:'CHA', note:'Pact Magic, Eldritch Invocations.' },
  { name:'Wizard',    source:'PHB', hitDie:'d6',  saves:['INT','WIS'], primary:'INT', armor:'None', weapons:'Daggers, darts, slings, quarterstaffs, light crossbows', spellAbility:'INT', note:'Spellbook, Arcane Recovery; full caster.' },
];

function seedClasses(force) { seedCatalog('classes', ['name', 'source'], CLASSES, force); }

// ─── DB PERSISTENCE ──────────────────────────────────────────────────────────
// sql.js is SQLite compiled to WebAssembly: the whole database lives in memory and
// is written back by exporting it over the file. There is no file locking and no
// incremental write, which has one important consequence:
//
//   A program that edits map_data.db directly while this server is running will
//   have its changes silently destroyed by the next flush, because the flush
//   exports our in-memory copy over the whole file.
//
// So we track the mtime of every write we make. If the file's mtime no longer
// matches what we last wrote, something else edited it. Rather than blindly
// overwriting (destroying the external edit) or blindly reloading (destroying
// whatever the server just changed), we RE-APPLY: the external file becomes the
// new base, then the statements the server ran since its last successful flush
// are replayed on top. Both edits survive unless they touched the same row, in
// which case the server's — the later one — wins.
let _flushTimer = null;
let _lastWrittenMtime = 0;

function rememberMtime() {
  try { _lastWrittenMtime = fs.statSync(DB_FILE).mtimeMs; } catch (_) { _lastWrittenMtime = 0; }
}

// Did someone else write the file since our last flush?
function fileChangedExternally() {
  if (!_lastWrittenMtime) return false;          // nothing written yet this run
  try { return fs.statSync(DB_FILE).mtimeMs > _lastWrittenMtime + 1; }
  catch (_) { return false; }                    // missing file → let the write recreate it
}

// Statements run since the last successful flush, so they can be replayed onto a
// file that changed underneath us. Cleared on every successful write.
let _journal = [];

// EVERY write goes through here - the schema at boot, the seeders and each route - so it can be
// replayed when an outside edit forces a reload. A write that skips it is lost in that
// reload while the server has already answered "saved" (it happened: 32 call sites used to
// call the database directly). test/db-journal.test.js fails if one appears again.
// A statement that throws is not journaled. Reads use dbGetOne / dbGetAll / db.exec.
function dbWrite(sql, params) {
  db.run(sql, params);
  _journal.push([sql, params]);
}

// Adopt the external file as the new base, then replay our pending statements on
// top so nothing the server just did is lost.
function reloadAndReplay(reason) {
  try {
    if (!_SQL || !fs.existsSync(DB_FILE)) return false;
    const pending = _journal.slice();
    db = new _SQL.Database(fs.readFileSync(DB_FILE));
    let replayed = 0, failed = 0;
    pending.forEach(([sql, params]) => {
      try { db.run(sql, params); replayed++; } catch (_) { failed++; }
    });
    // Write the merged result straight back so the file and memory agree again.
    fs.writeFileSync(DB_FILE, Buffer.from(db.export()));
    rememberMtime();
    _journal = [];
    logLine(`DB: external edit detected (${reason}) — reloaded from disk and replayed ` +
            `${replayed} pending change${replayed === 1 ? '' : 's'}` +
            (failed ? `, ${failed} could not be replayed` : ''));
    return true;
  } catch (e) {
    console.error('DB reload/replay failed:', e);
    return false;
  }
}

function writeNow() {
  try {
    fs.writeFileSync(DB_FILE, Buffer.from(db.export()));
    rememberMtime();
    _journal = [];
  } catch (e) { console.error('DB flush error:', e); }
}

function flush() {
  clearTimeout(_flushTimer);
  _flushTimer = setTimeout(() => {
    if (fileChangedExternally()) { reloadAndReplay('before flush'); return; }
    writeNow();
  }, 500);
}
function flushSync() {
  clearTimeout(_flushTimer);
  _flushTimer = null;
  if (!db) return;
  if (fileChangedExternally()) { reloadAndReplay('before sync flush'); return; }
  writeNow();
}
//  Persistent log file: every boot, crash, and shutdown lands in server.log 
const SERVER_LOG = process.env.CAMPAIGN_LOG_FILE || path.join(__dirname, 'server.log');   // test hook: keep test boots out of the real log
function logLine(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  try { fs.appendFileSync(SERVER_LOG, line + '\n'); } catch (_) {}
  console.log(line);
}

process.on('exit',    (code) => { try { fs.appendFileSync(SERVER_LOG, `[${new Date().toISOString()}] server process exiting (code ${code})\n`); } catch (_) {} flushSync(); });
process.on('SIGINT',  () => { logLine('server stopping (SIGINT / Ctrl+C)');  flushSync(); process.exit(0); });
process.on('SIGTERM', () => { logLine('server stopping (SIGTERM / killed)'); flushSync(); process.exit(0); });

// Keep the server alive if a request handler ever throws unexpectedly, and log
// the cause instead of letting the process exit (which looked like "server keeps
// dying / empty NPC list"). Newer Node exits on unhandled rejections by default.
process.on('uncaughtException',  (err) => { logLine('uncaughtException  kept running: ' + ((err && err.stack) || err)); });
process.on('unhandledRejection', (err) => { logLine('unhandledRejection  kept running: ' + ((err && err.stack) || err)); });

function safeJson(s, def) { try { return JSON.parse(s); } catch(_) { return def; } }

// Flatten db.exec() result rows into plain objects. Any column named in `jsonCols` is
// parsed from its JSON string and, if `spread` is true, merged up onto the object (its
// own key removed). Shared by the reference-catalog GET endpoints.
function flattenRows(rows, jsonCols = [], spread = true) {
  if (!rows || !rows.length) return [];
  const { columns, values } = rows[0];
  return values.map(row => {
    const obj = {};
    columns.forEach((c, i) => obj[c] = row[i]);
    jsonCols.forEach(k => {
      const parsed = safeJson(obj[k], {});
      if (spread) { delete obj[k]; Object.assign(obj, parsed); }
      else obj[k] = parsed;
    });
    return obj;
  });
}

function dbGetOne(sql, params) {
  const stmt = db.prepare(sql);
  stmt.bind(params);
  const row = stmt.step() ? stmt.getAsObject() : null;
  stmt.free();
  return row;
}

function dbGetAll(sql, params = []) {
  const stmt = db.prepare(sql);
  if (params.length) stmt.bind(params);
  const rows = [];
  while (stmt.step()) rows.push(stmt.getAsObject());
  stmt.free();
  return rows;
}

//  TOWN / REGION DB HELPERS 
function loadTown(town) {
  const row = dbGetOne('SELECT * FROM town_state WHERE town = ?', [town]);
  if (!row) return {
    playerVis:      { houses: {}, npcs: {} },
    npcEdits:       {},
    npcSchema:      {},
    housePositions: {},
    locPositions:   {}
  };
  return {
    playerVis:      safeJson(row.player_vis,   { houses: {}, npcs: {} }),
    npcEdits:       safeJson(row.npc_edits,    {}),
    npcSchema:      safeJson(row.npc_schema,   {}),
    housePositions: safeJson(row.house_pos,    {}),
    locPositions:   safeJson(row.loc_pos,      {}),
    loreNotes:      safeJson(row.lore_notes,   []),
    activeMap:      Number(row.active_map) || 0,
  };
}

function saveTown(town, s) {
  dbWrite(
    `INSERT OR REPLACE INTO town_state (town, player_vis, npc_edits, npc_schema, house_pos, loc_pos, lore_notes, active_map)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      town,
      JSON.stringify(s.playerVis      || { houses: {}, npcs: {} }),
      JSON.stringify(s.npcEdits       || {}),
      JSON.stringify(s.npcSchema      || {}),
      JSON.stringify(s.housePositions || {}),
      JSON.stringify(s.locPositions   || {}),
      JSON.stringify(Array.isArray(s.loreNotes) ? s.loreNotes : []),
      // INSERT OR REPLACE rewrites the whole row, so this must be carried
      // explicitly or a save that omits it would reset the remembered map.
      Number.isFinite(+s.activeMap) ? Math.max(0, Math.trunc(+s.activeMap)) : 0,
    ]
  );
  flush();
}

function loadTownContent(town) {
  const row = dbGetOne('SELECT * FROM town_content WHERE town = ?', [town]);
  if (!row) return null;
  return {
    name:            row.name,
    mapImage:        row.map_image,
    totalHomes:      row.total_homes,
    totalResidents:  row.total_residents,
    households:      safeJson(row.households,       []),
    townLocations:   safeJson(row.town_locations,   []),
    houseMapDefault: safeJson(row.house_map_default, {}),
    extraMaps:       safeJson(row.extra_maps,        [])
  };
}

function saveTownContent(town, c) {
  dbWrite(
    `INSERT OR REPLACE INTO town_content
     (town, name, map_image, total_homes, total_residents, households, town_locations, house_map_default, extra_maps)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      town,
      c.name             || '',
      c.mapImage         || '',
      c.totalHomes       || 0,
      c.totalResidents   || 0,
      JSON.stringify(c.households       || []),
      JSON.stringify(c.townLocations    || []),
      JSON.stringify(c.houseMapDefault  || {}),
      JSON.stringify(c.extraMaps        || [])
    ]
  );
  flush();
}

function loadRegionContent(region) {
  const row = dbGetOne('SELECT * FROM region_content WHERE region = ?', [region]);
  if (!row) return null;
  return {
    name:               row.name,
    mapImage:           row.map_image,
    locations:          safeJson(row.locations,            []),
    locationMapDefault: safeJson(row.location_map_default, {})
  };
}

function saveRegionContent(region, c) {
  dbWrite(
    `INSERT OR REPLACE INTO region_content (region, name, map_image, locations, location_map_default)
     VALUES (?, ?, ?, ?, ?)`,
    [
      region,
      c.name                              || '',
      c.mapImage                          || '',
      JSON.stringify(c.locations          || []),
      JSON.stringify(c.locationMapDefault || {})
    ]
  );
  flush();
}

// Rename all name-keyed entries (visibility, DM edits, schema) when an NPC changes name.
// playerVis.npcs / npcEdits / npcSchema all use { houseId: { npcName: data } }.
function migrateNpcNameInTown(townSlug, oldName, newName) {
  if (!townSlug || !oldName || !newName || oldName === newName) return;
  const state = loadTown(townSlug);
  let changed = false;
  [state.playerVis && state.playerVis.npcs, state.npcEdits, state.npcSchema].forEach(obj => {
    if (!obj) return;
    Object.values(obj).forEach(house => {
      if (house && Object.prototype.hasOwnProperty.call(house, oldName)) {
        house[newName] = house[oldName];
        delete house[oldName];
        changed = true;
      }
    });
  });
  if (changed) saveTown(townSlug, state);
}

function migrateNpcName(townSlug, oldName, newName) {
  migrateNpcNameInTown(townSlug, oldName, newName);
  migrateNpcNameInContent(townSlug, oldName, newName);
}

// Rename the NPC entry inside the town_content households JSON so the map tool
// displays the new name without requiring a static content file edit.
function migrateNpcNameInContent(townSlug, oldName, newName) {
  if (!townSlug || !oldName || !newName || oldName === newName) return;
  const content = loadTownContent(townSlug);
  if (!content || !Array.isArray(content.households)) return;
  let changed = false;
  content.households.forEach(house => {
    if (!Array.isArray(house.npcs)) return;
    house.npcs.forEach(npc => {
      if (npc.name === oldName) { npc.name = newName; changed = true; }
    });
  });
  if (changed) saveTownContent(townSlug, content);
}

//  NPC SHEET DB HELPERS 
// Optimistic-concurrency tag for a sheet's notes. A short, stable hash of the notes
// array: two clients editing the same notes carry the same tag; when one saves, the
// tag changes, so a second (stale) save is detected and rejected (409) instead of
// silently overwriting. Rides along in every sheet payload as `notesSig`.
function notesSig(notes) {
  return crypto.createHash('sha1').update(JSON.stringify(notes || [])).digest('hex').slice(0, 12);
}

// Does this monster_data hold anything a DM actually entered? A brand-new sheet is created
// with the six ability scores defaulted to 10 and everything else blank, so that shape counts
// as EMPTY. Anything else — a filled field, or an ability score moved off 10 — counts as real
// content. Used to decide whether a sheet that predates has_monster_section should keep
// showing its Monster tab, so no existing stat block is ever hidden by the new gate.
const MS_ABILITY_KEYS = ['ms_str', 'ms_dex', 'ms_con', 'ms_int', 'ms_wis', 'ms_cha'];
function monsterDataIsFilled(md) {
  if (!md || typeof md !== 'object') return false;
  return Object.keys(md).some(k => {
    const v = md[k];
    if (v === '' || v === null || v === undefined) return false;
    if (Array.isArray(v)) return v.length > 0;
    if (MS_ABILITY_KEYS.includes(k)) return Number(v) !== 10;   // 10 = untouched default
    if (typeof v === 'object') return Object.keys(v).length > 0;
    return v !== 0;
  });
}

// charData keys only the server writes (see the sheet save route).
const SERVER_OWNED_CHAR_KEYS = ['bardicInsp', 'wmSurgeAt'];

function loadNpcSheet(npcId) {
  const row = dbGetOne('SELECT * FROM npc_sheets WHERE npc_id = ?', [npcId]);
  if (!row) return null;
  const notes = safeJson(row.notes, []);
  const monsterData = safeJson(row.monster_data, {});
  // -1 (or a missing column on an old row) means "never decided" → fall back to detection so
  // sheets with a real stat block keep it visible.
  const flag = row.has_monster_section;
  const hasMonsterSection = (flag === 1 || flag === 0)
    ? flag === 1
    : monsterDataIsFilled(monsterData);
  return {
    npcId:       row.npc_id,
    name:        row.name,
    type:        row.type,
    image:       row.image,
    location:    row.location  || '',
    premises:    row.premises  || '',
    inParty:     !!row.in_party,
    // Missing column on a very old row reads as undefined — treat that as protected.
    undeletable: row.undeletable === undefined || row.undeletable === null ? true : !!row.undeletable,
    charData:    safeJson(row.char_data,    {}),
    monsterData,
    hasMonsterSection,
    // undefined when never decided — the client then decides from the sheet's type
    // and whether char_data holds anything a person actually typed.
    hasCharSection: (row.has_char_section === 1 || row.has_char_section === 0)
      ? row.has_char_section === 1 : undefined,
    notes,
    playerNotes: safeJson(row.player_notes, []),
    notesSig:    notesSig(notes),
  };
}

function saveNpcSheet(npcId, data) {
  // has_monster_section is INSERT OR REPLACE'd like everything else, so it must be carried
  // explicitly — omitting it would reset the column to its default on every save. When the
  // caller doesn't state it, keep whatever the row already had (-1 stays "not decided", so
  // detection still applies on load).
  let flag;
  if (data.hasMonsterSection === true)       flag = 1;
  else if (data.hasMonsterSection === false) flag = 0;
  else {
    const prev = dbGetOne('SELECT has_monster_section FROM npc_sheets WHERE npc_id = ?', [npcId]);
    flag = (prev && (prev.has_monster_section === 0 || prev.has_monster_section === 1))
      ? prev.has_monster_section : -1;
  }
  // Same carry-forward rule as has_monster_section: INSERT OR REPLACE rewrites every
  // column, so a caller that says nothing about `undeletable` must keep the stored
  // value rather than silently reverting the sheet to protected (or unprotected).
  let undel;
  if (data.undeletable === true)       undel = 1;
  else if (data.undeletable === false) undel = 0;
  else {
    const prevU = dbGetOne('SELECT undeletable FROM npc_sheets WHERE npc_id = ?', [npcId]);
    undel = (prevU && (prevU.undeletable === 0 || prevU.undeletable === 1)) ? prevU.undeletable : 1;
  }
  // A party member, or a sheet a player controls, is never a throwaway — whatever the
  // caller sent. A sweep must not be able to take a player's character.
  if (data.inParty || assignedNpcIds().has(slug(npcId))) undel = 1;
  // Same carry-forward rule again: INSERT OR REPLACE rewrites every column, so a
  // caller that says nothing about hasCharSection must keep the stored value.
  let charFlag;
  if (data.hasCharSection === true)       charFlag = 1;
  else if (data.hasCharSection === false) charFlag = 0;
  else {
    const prevC = dbGetOne('SELECT has_char_section FROM npc_sheets WHERE npc_id = ?', [npcId]);
    charFlag = (prevC && (prevC.has_char_section === 0 || prevC.has_char_section === 1))
      ? prevC.has_char_section : -1;
  }
  dbWrite(
    `INSERT OR REPLACE INTO npc_sheets (npc_id, name, type, image, location, premises, in_party, char_data, monster_data, notes, player_notes, has_monster_section, undeletable, has_char_section)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      npcId,
      data.name        || '',
      data.type        || 'character',
      data.image       || null,
      data.location    || '',
      data.premises    || '',
      data.inParty     ? 1 : 0,
      JSON.stringify(data.charData    || {}),
      JSON.stringify(data.monsterData || {}),
      JSON.stringify(data.notes       || []),
      JSON.stringify(data.playerNotes || []),
      flag,
      undel,
      charFlag,
    ]
  );
  flush();
}

function listNpcSheets() {
  // monster_data comes along so callers know the creature's SIZE category (the map tool
  // scales a token's footprint from it). Only that one field is lifted out — the rest of
  // the stat block stays out of this list, which is meant to be lightweight.
  // `senses` rides along for the same reason as size: the map tool needs it for
  // every token at once (night vision is computed per token, per cell), and one
  // list request beats a fetch per sheet. Characters keep theirs in char_data,
  // monsters in monster_data.
  return dbGetAll('SELECT npc_id, name, type, image, location, premises, in_party, monster_data, char_data, undeletable FROM npc_sheets ORDER BY name')
    .map(r => {
      const md = safeJson(r.monster_data, {}) || {};
      const cd = safeJson(r.char_data, {}) || {};
      return {
        npcId: r.npc_id, name: r.name, type: r.type, image: r.image,
        location: r.location || '', premises: r.premises || '', inParty: !!r.in_party,
        // The NPC tool lists throwaways (one-encounter NPCs and monsters) apart from the
        // sheets that return. Only an explicit 0 is a throwaway; NULL means kept.
        throwaway: r.undeletable === 0,
        size: md.size || '',
        senses: String(md.senses || cd.senses || '').slice(0, 200),
        // Lifted out for the same reason as size/senses: the initiative panel wants an
        // AC for every combatant at once (players are auto-added without their sheet
        // open), and one list request beats a fetch per sheet.
        ac: String(md.ac || cd.ac || '').slice(0, 40),
        // HP rides along for exactly the same reason. Players are auto-added to the
        // initiative order without any sheet open, so without this their rows showed
        // a BLANK current HP until something else happened to sync each sheet — the
        // numbers were missing at the one moment they matter, the start of a fight.
        // Monsters print HP as a string ("11 (2d8 + 2)"); characters keep hpCurrent
        // and hpMax on the character sheet. Both are passed through as stored and
        // parsed by the caller, which already knows how.
        hp:    String(md.hpCurrent != null && md.hpCurrent !== '' ? md.hpCurrent
                     : (cd.hpCurrent != null ? cd.hpCurrent : '')).slice(0, 40),
        hpMax: String(md.hp || cd.hpMax || '').slice(0, 40)
      };
    });
}

// Merge NPC sheets that have a location into the town content so they appear in the map tool.
// NPCs with premises  injected into their matching household.
// NPCs without premises  grouped into a virtual "LocationName NPCs" household at the top.
function injectNpcSheetNpcs(townSlug, content) {
  if (!content || !Array.isArray(content.households)) return;
  const relevant = dbGetAll("SELECT npc_id, name, location, premises FROM npc_sheets WHERE location != '' ORDER BY npc_id")
    .filter(r => slug(r.location || '') === townSlug);
  if (!relevant.length) return;

  const unplaced = [];
  content.households.forEach(house => {
    const houseSlug = slug(house.name || '');
    relevant.filter(r => r.premises && slug(r.premises) === houseSlug).forEach(r => {
      if (!Array.isArray(house.npcs)) house.npcs = [];
      const existing = house.npcs.find(n => n.name === r.name);
      if (existing) { if (!existing.npcId) existing.npcId = r.npc_id; }  // link content-defined NPC to its sheet
      else house.npcs.push({ name: r.name, npcId: r.npc_id });
    });
  });
  relevant.filter(r => !r.premises).forEach(r => {
    unplaced.push({ name: r.name, npcId: r.npc_id });
  });
  if (unplaced.length > 0) {
    const locName = relevant[0].location || townSlug;
    content.households.unshift({
      id: '_loc_npcs',
      name: locName + ' NPCs',
      residents: unplaced.length,
      npcs: unplaced,
      desc: '',
      virtual: true
    });
  }
}

function getAllPlayerNotes() {
  const result = {};
  dbGetAll('SELECT npc_id, name, player_notes FROM npc_sheets').forEach(row => {
    const raw   = safeJson(row.player_notes, []);
    const notes = Array.isArray(raw) ? raw : (raw.notes || []);
    const image = Array.isArray(raw) ? null : (raw.image || null);
    if (notes.length > 0 || image) {
      const entry = { name: row.name, notes, image };
      result[row.npc_id] = entry;
      // Also index by name slug so map-tool lookups match even when npc_id differs from the map NPC name.
      const nameSlug = slug(row.name || '');
      if (nameSlug && nameSlug !== row.npc_id) result[nameSlug] = entry;
    }
  });
  return result;
}

function getAllNpcImages() {
  const result = {};
  dbGetAll('SELECT npc_id, name, image FROM npc_sheets WHERE image IS NOT NULL').forEach(row => {
    result[row.npc_id] = row.image;
    // Also index by name slug so map-tool lookups match even when npc_id differs from the map NPC name.
    const nameSlug = slug(row.name || '');
    if (nameSlug && nameSlug !== row.npc_id) result[nameSlug] = row.image;
  });
  return result;
}

//  DM DETECTION 
// A direct connection from this machine — i.e. the DM's own browser, not a player
// arriving through the Cloudflare tunnel. The CF headers are injected by cloudflared
// before the request reaches Express, and cloudflared itself connects from 127.0.0.1,
// so those headers must be ruled out BEFORE trusting the socket address.
function isLocalRequest(req) {
  if (req.headers['cf-ray'])           return false;
  if (req.headers['cf-connecting-ip']) return false;
  const ip = req.socket.remoteAddress || '';
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

/* Who is this request?
   ───────────────────────────────────────────────────────────────────────────
   The rule is: THE LINK DECIDES, per request. A ?key= in the URL means "this
   page is that player's view", full stop — even in a browser that is otherwise
   the DM. That is what lets the DM keep several player views open in one window
   alongside DM tabs, each tab showing exactly what that player sees.

   Order matters, and it is the opposite of what one might expect:
     1. ?forgetme      — clearing identity on this very response
     2. ?key= in URL   — an explicit request for a player view, beats everything
     3. DM cookie      — the browser's baseline role
     4. pid cookie     — a real player's stored session (tunnel only)
     5. localhost      — the machine running the server is the DM

   The DM cookie sits BELOW ?key= on purpose. Checking it first meant a player
   link opened in a DM browser silently stayed in DM view, which made the links
   untestable and is the opposite of what the URL asked for. */
function isDM(req) {
  if (req._forgotten) return isLocalRequest(req);

  // An explicit ?key= in THIS request wins over any stored role.
  if (req._playerPid) return false;

  if (req._isDmCookie || hasDmCookie(req)) return true;

  // A stored player session (set only for tunnel visitors — see the identity
  // middleware) keeps that browser a player across pages.
  if (verifyPid(parseCookies(req).pid)) return false;

  return isLocalRequest(req);
}

function dmOnly(req, res, next) {
  if (!isDM(req)) return res.status(403).json({ error: 'DM only' });
  next();
}

function slug(raw) {
  return (raw || '').toLowerCase().replace(/[^a-z0-9]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '');
}

//  PLAYER IDENTITY 
// A ?key=<token> link identifies a player and drops a signed, HttpOnly cookie so
// the browser stays that player. The cookie is HMAC-signed with a per-install
// secret (auto-generated, kept in a local dotfile the static server won't serve).
const SECRET_FILE = path.join(__dirname, '.player-cookie-secret');
let COOKIE_SECRET;
try { COOKIE_SECRET = fs.readFileSync(SECRET_FILE, 'utf8').trim(); } catch (_) {}
if (!COOKIE_SECRET) {
  COOKIE_SECRET = crypto.randomBytes(32).toString('hex');
  try { fs.writeFileSync(SECRET_FILE, COOKIE_SECRET); } catch (_) {}
}

function parseCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach(p => {
    const i = p.indexOf('=');
    if (i <= 0) return;
    const value = p.slice(i + 1).trim();
    // Cookies on localhost are shared by every local app, whatever its port. One of
    // theirs with a stray "%" must not throw here: that would answer 500 to every request.
    try { out[p.slice(0, i).trim()] = decodeURIComponent(value); } catch (_) { out[p.slice(0, i).trim()] = value; }
  });
  return out;
}
function signPid(pid) {
  const sig = crypto.createHmac('sha256', COOKIE_SECRET).update(pid).digest('hex').slice(0, 24);
  return pid + '.' + sig;
}
// Signed value for the DM cookie (set once via ?dmkey=<DM_KEY>).
function signDm() { return crypto.createHmac('sha256', COOKIE_SECRET).update('dm-role').digest('hex').slice(0, 32); }
function hasDmCookie(req) {
  const c = parseCookies(req).dm;
  return !!c && c === signDm();
}
function verifyPid(signed) {
  if (!signed) return null;
  const i = signed.lastIndexOf('.');
  if (i < 1) return null;
  const pid = signed.slice(0, i), sig = signed.slice(i + 1);
  const good = crypto.createHmac('sha256', COOKIE_SECRET).update(pid).digest('hex').slice(0, 24);
  if (sig.length !== good.length) return null;
  let diff = 0;
  for (let k = 0; k < sig.length; k++) diff |= sig.charCodeAt(k) ^ good.charCodeAt(k);
  return diff === 0 ? pid : null;
}

function listPlayers()          { return dbGetAll('SELECT * FROM players ORDER BY created'); }
function getPlayer(pid)         { return pid ? dbGetOne('SELECT * FROM players WHERE pid = ?',   [pid]) : null; }
function getPlayerByToken(tok)  { return tok ? dbGetOne('SELECT * FROM players WHERE token = ?', [tok]) : null; }
function touchPlayer(pid) {
  const p = getPlayer(pid);
  if (p && Date.now() - (p.last_seen || 0) > 60000) { dbWrite('UPDATE players SET last_seen = ? WHERE pid = ?', [Date.now(), pid]); flush(); }
}
// The player driving the current request (from ?key= this request, or the cookie).
function currentPlayer(req) {
  if (req._forgotten) return null;          // ?forgetme is clearing identity on this response
  if (req._playerPid) return getPlayer(req._playerPid);
  const pid = verifyPid(parseCookies(req).pid);
  return pid ? getPlayer(pid) : null;
}
// ── a player's characters ────────────────────────────────────────────────────
// A player may control SEVERAL sheets (a character and their familiar, a second
// PC, an NPC they are running). They are held in the existing players.character_id
// column as a comma-separated list of npcIds, so no migration is needed and a row
// written when only one was allowed is already a valid one-entry list.
//
// Every linked sheet is equal in CONTROL: each one is fully editable by that player,
// each can be moved as a token, and each one's HP is theirs to change. Which of them
// is the player's own character, and which merely belong to it, is a separate
// question - see "one PC per player" below.
function charIdList(raw) {
  return String(raw || '')
    .split(',')
    .map(x => slug(x))
    .filter(Boolean)
    // A sheet listed twice would let one player hold two slots for it.
    .filter((x, i, a) => a.indexOf(x) === i);
}
function playerCharIds(p) { return p ? charIdList(p.character_id) : []; }
// Serialise back to the column. Kept in one place so the storage format is only
// decided here.
function charIdsToColumn(ids) { return charIdList(ids.join(',')).join(','); }

// ── one PC per player, and what belongs to it ───────────────────────────────
// A player has ONE player character (players.pc_id). Every other sheet in their list
// - a mount, a familiar, an NPC ally - is a COMPANION that belongs to that character:
// Mira is a PC, her mule is a monster that belongs to Mira. Control is unchanged: the
// player may edit and move every sheet in character_id, PC or companion alike. What
// the distinction decides is how a sheet is labelled, which one the invite link
// opens, and who gets the once-a-level reroll (the PC only).
//
// The PC is always a CHARACTER sheet. It is chosen without asking in exactly two
// cases, both in pcAfterChange: a player with no PC is handed a character sheet, or
// the PC they had leaves their list while another character arrives in the same
// change. A companion already in the list is never promoted on its own - an NPC ally
// must not turn into a player character because the real one was unlinked. The DM
// names the PC by hand through POST /api/players/:pid { pcId }.

// npcId -> 'character' | 'monster' | '' (no such sheet), from one query.
function sheetTypeLookup() {
  const types = new Map(dbGetAll('SELECT npc_id, type FROM npc_sheets').map(r => [slug(r.npc_id), r.type || '']));
  return id => types.get(slug(id)) || '';
}
// The first character sheet in ids, '' when there is none. Pure.
function firstCharacterId(ids, typeOf) { return ids.find(id => typeOf(id) === 'character') || ''; }
// The PC after a player's list went from prevIds to nextIds. Pure.
function pcAfterChange(prevPc, prevIds, nextIds, typeOf) {
  if (prevPc && nextIds.includes(prevPc)) return prevPc;
  return firstCharacterId(nextIds.filter(id => !prevIds.includes(id)), typeOf);
}
// A stored pc_id only counts while the sheet is still in the player's list.
function playerPcId(p) {
  const pc = slug((p && p.pc_id) || '');
  return pc && playerCharIds(p).includes(pc) ? pc : '';
}
// What the player's links open first: their PC, or the first sheet they hold when
// they have companions but no PC yet.
function playerMainId(p) { return playerPcId(p) || playerCharIds(p)[0] || ''; }

// THE one place a player's sheets are written. nextIds replaces their list. A sheet
// has a single owner, so anything this player gains is taken from whoever held it;
// the PC of every player touched is worked out again. wantPc (optional) names this
// player's PC: '' for none, otherwise a character sheet in the new list - anything
// else is refused and nothing is written. Returns null (no such player), { error },
// or { ids, pcId }.
function setPlayerSheets(pid, nextIds, wantPc) {
  const me = getPlayer(pid);
  if (!me) return null;
  const typeOf = sheetTypeLookup();
  const next   = charIdList(nextIds.join(','));
  let pc = pcAfterChange(playerPcId(me), playerCharIds(me), next, typeOf);
  if (wantPc !== undefined) {
    const want = slug(wantPc);
    if (want && !(next.includes(want) && typeOf(want) === 'character')) {
      return { error: 'the PC must be a character sheet this player controls' };
    }
    pc = want;
  }
  listPlayers().forEach(o => {
    if (o.pid === pid) return;
    const ids  = playerCharIds(o);
    const kept = ids.filter(x => !next.includes(x));
    if (kept.length === ids.length) return;
    dbWrite('UPDATE players SET character_id = ?, pc_id = ? WHERE pid = ?',
           [charIdsToColumn(kept), pcAfterChange(playerPcId(o), ids, kept, typeOf), o.pid]);
  });
  dbWrite('UPDATE players SET character_id = ?, pc_id = ? WHERE pid = ?', [charIdsToColumn(next), pc, pid]);
  return { ids: next, pcId: pc };
}
// Take one sheet away from whoever holds it (unassigned, or deleted).
function releaseSheet(npcId) {
  listPlayers().forEach(o => {
    const ids = playerCharIds(o);
    if (ids.includes(npcId)) setPlayerSheets(o.pid, ids.filter(x => x !== npcId));
  });
}

// npcId -> { pid, player, role: 'pc' | 'companion', pcId } for every sheet a player
// holds. pcId is the owner's PC ('' when they have none yet).
function sheetOwners() {
  const out = new Map();
  listPlayers().forEach(p => {
    const pc = playerPcId(p);
    playerCharIds(p).forEach(id => out.set(id, { pid: p.pid, player: p.name || '', role: id === pc ? 'pc' : 'companion', pcId: pc }));
  });
  return out;
}
// The `owner` field of a sheet-list row: null for a sheet nobody holds, otherwise
// { role, pcId, pcName } - "this is a PC" or "this belongs to <pcName>". The player's
// own name is added for the DM only (withPlayer); the table sees characters, not who
// plays them.
function ownerLabel(owners, nameOf, npcId, withPlayer) {
  const o = owners.get(slug(npcId));
  if (!o) return null;
  const out = { role: o.role, pcId: o.pcId, pcName: o.pcId ? (nameOf(o.pcId) || o.pcId) : '' };
  if (withPlayer) out.player = o.player;
  return out;
}

// A character sheet may be edited by the DM, or by any player it is assigned to.
// The DM always retains full control of every sheet.
function canEditCharacter(req, npcId) {
  if (isDM(req)) return true;
  const p = currentPlayer(req);
  return playerCharIds(p).includes(slug(npcId));
}
// Middleware: allow the DM, or the player this :id character is assigned to.
function dmOrOwner(req, res, next) {
  if (canEditCharacter(req, slug(req.params.id))) return next();
  return res.status(403).json({ error: 'forbidden' });
}
// Middleware: allow the DM, or any identified player (e.g. to post a dice roll).
function dmOrPlayer(req, res, next) {
  if (isDM(req) || currentPlayer(req)) return next();
  return res.status(403).json({ error: 'forbidden' });
}

function publicBaseUrl() { return (tunnelUrl && tunnelUrl.replace(/\/$/, '')) || `http://localhost:${PORT}`; }
// A player's own character sheet in the NPC tool. `?key` sets their PLAYER identity (never DM —
// isDM() is false over the tunnel), and `&npc=<their character>` opens straight onto their sheet
// instead of the whole NPC tool. Omitting &npc (no assigned character) just opens the tool.
function buildPlayerLink(token, characterId) {
  const npc = characterId ? `&npc=${encodeURIComponent(characterId)}` : '';
  return `${publicBaseUrl()}/npcs/npc_tool.html?key=${token}${npc}`;
}
function buildMapLink(token)    { return `${publicBaseUrl()}/nocropi.html?key=${token}`; }          // maps (atlas)

// Live presence: pid  number of open SSE connections (wired when the player
// view lands in a later phase; the DM roster reads it as an online indicator).
const onlinePlayers = new Map();

//  SSE CLIENTS 
const sseClients    = new Map(); // town slug  Set<res>
const npcSseClients = new Set(); // all NPC tool SSE clients

function initSse(res) {
  res.setHeader('Content-Type',      'text/event-stream');
  // no-store (not just no-cache): an SSE stream must never be held by an
  // intermediary. Cloudflare's tunnel is happier when told outright.
  res.setHeader('Cache-Control',     'no-store');
  res.setHeader('Connection',        'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
}

// ── EVENT IDS + REPLAY BUFFER ────────────────────────────────────────────────
// Every broadcast carries a monotonic `id:`. On reconnect the browser
// automatically sends back the last id it saw in the `Last-Event-ID` header, so
// we can replay whatever it missed while the tunnel was down. Without this a
// dropped connection silently loses every event in the gap and the client only
// recovers on its next poll.
let _evtSeq = 0;
const EVT_LOG_MAX = 300;     // ~a few minutes of traffic; bounded so it can't grow

// The replay buffer is kept PER SCOPE, not as one global ring.
//
// It used to be a single shared log, which had two consequences. A reconnecting
// player was replayed every event newer than their last id REGARDLESS of which
// town it belonged to, so they received other towns' traffic. And because every
// broadcast shared one 300-entry window, a busy dice log (which reaches everyone
// via broadcastEverywhere) could push a town's own events out of the buffer
// before a reconnecting client asked for them -- the events most worth replaying
// were the first to be evicted.
//
// Keys are a town slug, or '*' for the genuinely global streams (dice rolls,
// live reload, token pool) that every client must receive.
const GLOBAL_SCOPE = '*';
const _evtLogs = new Map();  // scope -> [{ id, msg }]

function _logFor(scope) {
  if (!_evtLogs.has(scope)) _evtLogs.set(scope, []);
  return _evtLogs.get(scope);
}

// Frame one event and remember it for replay within `scope`.
// The id stays globally monotonic, so a client's Last-Event-ID is a single
// comparable number whichever scopes it has been reading from.
function sseFrame(data, scope) {
  const id  = ++_evtSeq;
  const msg = `id: ${id}
data: ${JSON.stringify(data)}

`;
  const log = _logFor(scope || GLOBAL_SCOPE);
  // Remember which character an event is about, so a replay can apply the same
  // per-owner filter as the live fan-out (see replayMissed).
  log.push({ id, msg, npcId: (data && data.npcId) ? slug(data.npcId) : null });
  if (log.length > EVT_LOG_MAX) log.shift();
  return msg;
}

// Replay everything newer than the id the client last received -- from this
// client's own town plus the global stream, and nothing else.
//
// Character-specific events (a sheetUpdate carries the WHOLE sheet, DM notes and all)
// are filtered exactly like broadcastNpc filters them live: a player is only ever
// replayed events about sheets they control. Without this, a player whose stream
// blipped was handed every other sheet updated during the gap.
function replayMissed(req, res, scope) {
  const since = parseInt(req.headers['last-event-id'], 10);
  if (!Number.isFinite(since)) return;
  const dm   = isDM(req);
  const mine = dm ? null : playerCharIds(currentPlayer(req));
  const logs = [_logFor(GLOBAL_SCOPE)];
  if (scope && scope !== GLOBAL_SCOPE) logs.push(_logFor(scope));
  // Merged in id order, so the client sees them as they happened.
  const missed = [];
  logs.forEach(l => l.forEach(e => { if (e.id > since) missed.push(e); }));
  missed.sort((a, b) => a.id - b.id);
  missed.forEach(e => {
    if (e.npcId && !dm && !(mine && mine.includes(e.npcId))) return;
    try { res.write(e.msg); } catch (_) {}
  });
}

// Subscribe an SSE response to a client Set: send stream headers, register it, keep
// the connection alive with a heartbeat, and clean up on disconnect. Consolidates the
// identical boilerplate that every SSE route used to repeat.
// `scope` is the town this stream belongs to, so a reconnect is replayed that
// town's missed events plus the global ones — and nothing from other towns.
function subscribeSse(req, res, set, scope) {
  initSse(res);
  res._isDM = isDM(req);   // tag DM connections so player-only broadcasts (Sync players) can skip them
  res._pid  = res._isDM ? '' : ((currentPlayer(req) || {}).pid || '');   // lets broadcastToPlayer reach one player
  set.add(res);
  replayMissed(req, res, scope);  // catch the client up before any new traffic arrives
  // Heartbeat as a real `data:` event, not a `: ping` comment. Comments do NOT
  // fire the client's onmessage, so a comment-only heartbeat is invisible to the
  // watchdog that detects a silently-dead stream.
  const hb = setInterval(() => {
    try { res.write(`data: ${JSON.stringify({ type: 'ping', t: Date.now() })}\n\n`); } catch (e) {}
  }, 20000);
  req.on('close', () => { clearInterval(hb); set.delete(res); });
}

// One town's own stream. Logged under that town, so only its clients replay it.
function broadcast(town, data) {
  const msg = sseFrame(data, town);
  sseClients.get(town)?.forEach(res => { try { res.write(msg); } catch(e) {} });
}

// `pre` lets a caller supply an already-framed message, so an event fanned out to
// both the map streams and the NPC tool is framed ONCE and carries a single id.
// Framing it twice gave one logical event two ids and two entries in the replay
// log, which both wasted the buffer and could replay it to a client twice.
function broadcastNpc(data, pre) {
  const msg   = pre || sseFrame(data, GLOBAL_SCOPE);
  const npcId = data.npcId ? slug(data.npcId) : null;
  npcSseClients.forEach(c => {
    // Character-specific events (with an npcId) reach the DM and ONLY the player who
    // owns that character; global events (dice rolls, live-reload) reach everyone.
    if (c.pid && npcId) {
      const p = getPlayer(c.pid);
      if (!playerCharIds(p).includes(npcId)) return;
    }
    try { c.res.write(msg); } catch (e) {}
  });
}

// Every map/atlas stream, in every town. Global scope: these events are not
// town-specific, so every client must be able to replay them.
function broadcastAll(data, pre) {
  const msg = pre || sseFrame(data, GLOBAL_SCOPE);
  sseClients.forEach(clients => {
    clients.forEach(res => { try { res.write(msg); } catch(e) {} });
  });
  return msg;
}

// Fan an event out to EVERY open stream (all town/atlas maps AND the NPC tool).
// Used so the roll log and live-reload can ride each tab's existing main SSE instead
// of opening their own connections -- browsers cap ~6 connections per origin and each
// persistent SSE permanently consumes one, which was starving tabs ("unreachable").
function broadcastEverywhere(data) {
  // Framed once, written to both fan-outs — see broadcastNpc's note on `pre`.
  const msg = sseFrame(data, GLOBAL_SCOPE);
  broadcastAll(data, msg);
  broadcastNpc(data, msg);
}

// Fan out to PLAYER streams only, skipping the DM's own tabs. Atlas connections are
// tagged with res._isDM at subscribe time; NPC-tool clients carry a pid ('' = DM).
// Used by "Sync players" so the DM's tab isn't reloaded out from under them.
//
// NOTE: deliberately NOT id-tagged / not written to the replay log. The replay
// buffer is global, so a reconnecting DM would be sent player-only events (and
// vice versa in broadcastDMs, which carries hidden rolls). Audience-filtered
// events must never be replayable; only the unfiltered fan-outs get ids.
function broadcastPlayers(data) {
  const msg = `data: ${JSON.stringify(data)}\n\n`;
  sseClients.forEach(clients => clients.forEach(res => { if (!res._isDM) { try { res.write(msg); } catch (e) {} } }));
  npcSseClients.forEach(c => { if (c.pid) { try { c.res.write(msg); } catch (e) {} } });
}

// Fan out to DM streams ONLY (the inverse of broadcastPlayers). A DM stream is a map/atlas
// connection tagged res._isDM, or an NPC-tool client with no pid (''  = the DM). Used for
// hidden rolls, which the DM sees but players must not.
function broadcastDMs(data) {
  const msg = `data: ${JSON.stringify(data)}\n\n`;
  sseClients.forEach(clients => clients.forEach(res => { if (res._isDM) { try { res.write(msg); } catch (e) {} } }));
  npcSseClients.forEach(c => { if (!c.pid) { try { c.res.write(msg); } catch (e) {} } });
}

// Fan out to ONE player's streams (map/atlas and NPC tool). Same no-replay rule as the
// other audience-filtered fan-outs. Used for a player's own Wild Magic request status.
function broadcastToPlayer(pid, data) {
  if (!pid) return;
  const msg = `data: ${JSON.stringify(data)}\n\n`;
  sseClients.forEach(clients => clients.forEach(res => { if (res._pid === pid) { try { res.write(msg); } catch (e) {} } }));
  npcSseClients.forEach(c => { if (c.pid === pid) { try { c.res.write(msg); } catch (e) {} } });
}

// Push updated player-notes and DM portrait index to all connected map-tool clients.
function broadcastPlayerNotesToAllTowns() {
  broadcastAll({ type: 'playerNotes', npcPlayerNotes: getAllPlayerNotes(), npcImages: getAllNpcImages() });
}

//  TUNNEL URL 
// Set by start.ps1 after cloudflared reports its public URL.
let tunnelUrl = null;

function broadcastTunnelUrl() {
  broadcastAll({ type: 'tunnelUrl', url: tunnelUrl });
}

//  LIVE RELOAD
// Watch ONLY the directories that hold editable tool source (html/js/css) -- and
// NON-recursively. Recursively watching __dirname pulled in node_modules (thousands
// of files); recursive fs.watch over a large tree on Windows is a known source of
// native, unlogged process crashes, and it also fired needlessly on every .db/.log
// write this server makes. Non-recursive per-dir watching avoids all of that.
let reloadTimer = null;
function scheduleReload() {
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => {
    // Live-reload rides the main per-tab streams (no separate reload SSE connection).
    broadcastEverywhere({ type: 'dr-reload' });
  }, 300);
}
const WATCH_DIRS = [__dirname, path.join(__dirname, 'map_tool'), path.join(__dirname, 'npcs')];
const WATCHED_CODE = /\.(html|js|css)$/i;
// "modified-time:size" of each watched code file when it was last seen. Windows also
// reports a change of a file's last-ACCESS time to fs.watch, so merely READING a code
// file -- this server serving it to a browser, antivirus, a backup, an editor's search --
// used to reload every open tab (measured 2026-12-22: one GET of /dice-roll.js sent
// dr-reload to all clients). A reload now needs the file itself to have changed.
const codeFileSeen = new Map();
function codeFileSig(file) {
  try { const st = fs.statSync(file); return st.mtimeMs + ':' + st.size; }
  catch (_) { return 'gone'; }                                 // deleted or renamed away
}
for (const dir of WATCH_DIRS) {
  try {
    if (!fs.existsSync(dir)) continue;
    fs.readdirSync(dir).filter(f => WATCHED_CODE.test(f))
      .forEach(f => codeFileSeen.set(path.join(dir, f), codeFileSig(path.join(dir, f))));
    const w = fs.watch(dir, { recursive: false }, (event, filename) => {
      try {
        if (!filename) return;
        const base = path.basename(String(filename));
        if (!WATCHED_CODE.test(base)) return;                  // only code files
        if (/^(server|specificUser)\.js$/i.test(base)) return; // never self-reload
        const file = path.join(dir, base), sig = codeFileSig(file);
        if (codeFileSeen.get(file) === sig) return;            // read or touched, not changed
        codeFileSeen.set(file, sig);
        scheduleReload();
      } catch (e) { console.error('fs.watch handler error:', e); }
    });
    w.on('error', e => console.error(`fs.watch error (${dir}):`, e));
  } catch (e) {
    console.error(`fs.watch could not watch ${dir} (live-reload disabled for it):`, e);
  }
}

//  IMAGE UPLOAD HELPERS 
// Allowed image MIME types  maps to the file extension we'll use on disk.
const MIME_TO_EXT = {
  'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/png': '.png',
  'image/gif': '.gif',  'image/webp': '.webp', 'image/svg+xml': '.svg',
};
// Note attachments allow the same image types PLUS PDF. Kept separate so NPC
// portrait uploads still reject non-image files.
const ATTACH_MIME_TO_EXT = { ...MIME_TO_EXT, 'application/pdf': '.pdf' };

// Parse a base64 data URL and resolve its file extension from an allowed-type map.
// Consolidates the identical parse+validate block the upload handlers used to repeat.
// Returns { ok:true, b64, mime, ext } or { ok:false, status, error }. `label` shapes
// the error text ("image" or "attachment") so messages stay meaningful per endpoint.
function parseDataUrl(dataUrl, mimeToExt, label) {
  if (!dataUrl || typeof dataUrl !== 'string') return { ok: false, status: 400, error: `Missing ${label} data` };
  const m = dataUrl.match(/^data:([^;]+);base64,(.+)$/s);
  if (!m) return { ok: false, status: 400, error: `Invalid ${label} data URL` };
  const mime = m[1].toLowerCase();
  const ext  = mimeToExt[mime];
  if (!ext) return { ok: false, status: 400, error: `Unsupported ${label} type: ${mime}` };
  return { ok: true, b64: m[2], mime, ext };
}

// Returns null on success, 'empty' if the buffer is zero bytes, 'write' on I/O error.
// ASYNC on purpose: a server must never block its event loop on file I/O. Antivirus
// real-time scanning can briefly LOCK a freshly-written image file, which would make a
// synchronous rename() freeze the entire server (every request hangs) until the scan
// releases it -- the "server unreachable, no log" symptom during portrait uploads.
async function atomicWriteFile(b64data, tmpPath, finalPath) {
  const buffer = Buffer.from(b64data, 'base64');
  if (!buffer.length) return 'empty';
  try {
    await fs.promises.writeFile(tmpPath, buffer);
    await fs.promises.rename(tmpPath, finalPath);
    return null;
  } catch(_) {
    try { await fs.promises.unlink(tmpPath); } catch(_) {}
    return 'write';
  }
}

function deleteFile(url, dir, prefix) {
  if (!url) return;
  // Never delete monster art. Files under npcs/monsters/ are placed there by the
  // DM and are SHARED — one file backs a template and every monster spawned from
  // it — so removing a portrait from one sheet must not destroy the picture the
  // others still use. Character and NPC portraits in npcs/images/ belong to a
  // single sheet and are deleted normally.
  if (isProtectedArt(url)) return;
  const basename = path.basename(String(url).split('?')[0]);
  if (!basename.startsWith(prefix)) return;
  try {
    const full = path.join(dir, basename);
    if (fs.existsSync(full)) fs.unlinkSync(full);
  } catch(_) {}
}

// Art that must survive any "remove the portrait" action, wherever it is called
// from. One predicate so the rule cannot be forgotten at a new call site.
function isProtectedArt(url) {
  return /^\/npcs\/monsters\//.test(String(url || '').split('?')[0]);
}

function deleteImageFile(imageUrl) {
  if (!imageUrl) return;
  const rel      = imageUrl.replace(/^\//, '').split('/').join(path.sep);
  const basename = path.basename(rel);
  // Never touch files that weren't created by this tool  originals are protected
  if (!basename.startsWith('temp_')) return;
  // Try both the web root and the map_tool subfolder (for location images)
  const allowed = __dirname + path.sep;
  [
    path.join(__dirname, rel),
    path.join(__dirname, 'map_tool', rel)
  ].forEach(full => {
    const resolved = path.resolve(full);
    if (!resolved.startsWith(allowed)) return;
    try { if (fs.existsSync(resolved)) fs.unlinkSync(resolved); } catch(_) {}
  });
}

//  MIDDLEWARE 
// Attachments arrive as base64 data URLs, which inflate the payload by 4/3 — so a
// 100 MB PDF (the client-side cap) is ~134 MB on the wire. 150mb leaves headroom
// for the JSON envelope without being unbounded.
app.use(express.json({ limit: '150mb' }));

// API responses must never be cached  otherwise the browser can serve a stale
// isDM / sheet list, making the DM badge and the sidebar disagree.
app.use((req, res, next) => {
  if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
  next();
});

// Identity from the URL:
//   ?dmkey=<DM_KEY>   marks this browser as the DM (works over the tunnel).
//   ?key=<token>      marks this browser as a specific player.
// Both drop a signed, HttpOnly cookie so the browser keeps that role.
const YEAR = 60 * 60 * 24 * 365;
app.use((req, res, next) => {
  const cookies = [];

  const dmkey = req.query && req.query.dmkey;
  if (dmkey && DM_KEY_VALUE) {
    const a = Buffer.from(String(dmkey)), b = Buffer.from(DM_KEY_VALUE);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      req._isDmCookie = true;
      cookies.push(`dm=${signDm()}; Path=/; Max-Age=${YEAR}; SameSite=Lax; HttpOnly`);
    }
  }

  const key = req.query && req.query.key;
  if (key) {
    const p = getPlayerByToken(String(key));
    if (p) {
      req._playerPid = p.pid;
      // The key identifies this REQUEST. On the DM's own machine we deliberately
      // store nothing: the identity lives in the URL, so a player-view tab stays a
      // player view while every other tab remains the DM. Storing a cookie here
      // would make one player link take over the whole browser.
      // A DM browser reaching the server over the tunnel is treated the same way,
      // so opening a player link remotely doesn't cost the DM their own session.
      if (isLocalRequest(req) || hasDmCookie(req)) {
        req._previewPlayer = true;
      } else {
        cookies.push(`pid=${encodeURIComponent(signPid(p.pid))}; Path=/; Max-Age=${YEAR}; SameSite=Lax; HttpOnly`);
        touchPlayer(p.pid);
      }
    }
  }

  // ?forgetme  — drop any stored identity and go back to being whoever this
  // machine is by default (the DM on localhost). Needed because a player cookie
  // otherwise lasts a year: without this, a browser that once opened a player
  // link has no way back short of clearing site data by hand.
  if (req.query && req.query.forgetme !== undefined) {
    req._playerPid = null;
    req._isDmCookie = false;
    req._forgotten = true;
    cookies.length = 0;
    cookies.push('pid=; Path=/; Max-Age=0; SameSite=Lax; HttpOnly');
    cookies.push('dm=; Path=/; Max-Age=0; SameSite=Lax; HttpOnly');
  }

  if (cookies.length) res.setHeader('Set-Cookie', cookies);
  next();
});

// ── What the web root may hand out ────────────────────────────────────────────
// The static handlers below serve the whole project folder, so this gate decides what a
// browser can download. It judges the file that WOULD BE READ — the URL percent-decoded
// and resolved to its real name on disk — not req.path, which is the raw URL. The rules
// used to test the raw URL, and "/map_data%2Edb", "//server.js", "/SPECIF~1.JS" (an 8.3
// alias) and "/server.js::$DATA" (an NTFS stream) all walked past them and were served:
// the whole database, the DM key file and the secret Wild Magic table included.
//
//   Everyone:   never server source or its old copies, keys, the database, logs, scripts,
//               notes (.md — the secret Wild Magic table is one), dotfiles, node_modules.
//   Not the DM: only web assets (pages, styles, scripts, images, cursors, fonts, PDFs),
//               and nothing from the working folders (monster stat dumps, study copies,
//               the public copy, retired files, the unit tests).
const WEB_ROOT     = fs.realpathSync.native(__dirname);
const STATIC_ROOTS = [path.join(__dirname, 'map_tool'), __dirname];   // the order the static handlers try them in
const STATIC_NEVER = [
  /(^|\/)(server\.js(\..*)?|specificUser\.js|wild-magic\.js|package(-lock)?\.json|start\.ps1)$/i,
  /\.(db|log|lock|ps1|sqlite|sqlite3|md)$/i,
  /(^|\/)\.[^/]/,                                  // any dotfile or dot-folder (.player-cookie-secret, .git)
  /(^|\/)node_modules(\/|$)/i,
  /^(map_tool\/)?content(\/|$)/i,          // the old DM content folder, should it ever come back
];
const STATIC_ASSET   = /\.(html|css|js|png|jpe?g|webp|gif|svg|ico|cur|ani|ttf|otf|woff2?|pdf|mp3|ogg|wav)$/i;
const STATIC_PRIVATE = /^(db checker|db backups|learning|monster-art|showcase|_junk|test)(\/|$)/i;

// A URL path as plain segments joined by "/" ("npcs/npc_tool.html"), or null when it is
// not a plain file path: bad percent-encoding, a control character, a back-slash, ":" (an
// NTFS stream or a drive), a dot segment (encoded or not), or a segment ending in a dot or
// a space (Windows drops those: "server.js." would open server.js).
function cleanUrlPath(rawPath) {
  let p;
  try { p = decodeURIComponent(String(rawPath == null ? '' : rawPath)); } catch (_) { return null; }
  if (/[\0-\x1f\\:*?"<>|]/.test(p)) return null;
  const segs = p.split('/').filter(Boolean);
  if (segs.some(seg => seg === '.' || seg === '..' || /[. ]$/.test(seg))) return null;
  return segs.join('/');
}

// May this file be downloaded? rel: its real path under the web root, "/"-separated.
function staticAllowed(rel, isDm) {
  if (STATIC_NEVER.some(re => re.test(rel))) return false;
  return !!isDm || (STATIC_ASSET.test(rel) && !STATIC_PRIVATE.test(rel));
}

// The real file a static request would be served from, relative to the web root. '' when
// there is no such file (the request goes on to a 404); null when it resolves outside the
// root. realpath gives the name on disk, so an 8.3 alias is judged by its real name.
function staticTarget(rel) {
  for (const root of STATIC_ROOTS) {
    let real;
    try { real = fs.realpathSync.native(path.join(root, rel)); } catch (_) { continue; }
    const back = path.relative(WEB_ROOT, real);
    if (!back || back.startsWith('..') || path.isAbsolute(back)) return null;
    return back.split(path.sep).join('/');
  }
  return '';
}

// The gate's answer for a request path: 0 = let it through, otherwise the HTTP status to
// refuse with. isDm is a function, so the role is only worked out when a file is at stake.
function gateVerdict(rawPath, isDm) {
  if (rawPath === '/') return 0;
  // An API request is a route, not a file — but only while no dot segment (plain or
  // percent-encoded) could carry it out of /api/ and on to the static handlers.
  if (rawPath.startsWith('/api/')) {
    let decoded;
    try { decoded = decodeURIComponent(rawPath); } catch (_) { return 400; }
    return /(^|[\\/])\.\.?([\\/]|$)/.test(decoded) ? 403 : 0;
  }
  const rel = cleanUrlPath(rawPath);
  const target = rel === null ? null : staticTarget(rel);
  if (target === null) return 403;
  // A missing file is judged by the name asked for, so a refusal never tells "exists" from "missing".
  return staticAllowed(target || rel, isDm()) ? 0 : 403;
}
app.use((req, res, next) => {
  const refuse = gateVerdict(req.path, () => isDM(req));
  return refuse ? res.status(refuse).end() : next();
});

// Cache headers helper.
//   Heavy files (images, PDFs  map images, NPC portraits, attachments) are
//    CACHED but REVALIDATED on every use: the browser keeps the bytes and asks
//    "changed?" via ETag/Last-Modified. Unchanged  304 (~200 bytes, instant,
//    cache used). Changed on disk  the new file is sent. So the cache is always
//    used when nothing changed, and always overridden when something did.
//   Everything else (pages, scripts, styles, data) is never cached  always fresh.
function imgHeaders(res, filePath) {
  if (/\.(png|jpg|jpeg|webp|gif|svg|ico|pdf)$/i.test(filePath)) {
    res.setHeader('Cache-Control', 'no-cache');
  } else {
    res.setHeader('Cache-Control', 'no-store');
  }
}

// Serve map tool files at root so existing URLs (/nocropi.html, /map_tool.html,
// /locations/xxx.png, /content/ etc.) keep working unchanged.
app.use(express.static(path.join(__dirname, 'map_tool'), { setHeaders: imgHeaders }));

// Serve everything else from the web root (covers /npcs/, /specificUser.js, etc.)
app.use(express.static(__dirname, { setHeaders: imgHeaders }));

//  SHARED ROUTES
app.get('/', (req, res) => {
  const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
  res.redirect('/nocropi.html' + qs);
});

app.get('/api/whoami', (req, res) => {
  const dm = isDM(req);
  // A DM is never a player. Only look up player identity for non-DM requests,
  // and never let that lookup throw  otherwise this endpoint would 500 and the
  // NPC tool would fall back to player view for the DM.
  let player = null;
  if (!dm) {
    try {
      const p = currentPlayer(req);
      if (p) {
        player = {
          pid: p.pid, name: p.name,
          // characterId is the sheet their links open (the PC, when they have one);
          // characterIds is everything they control; pcId is the PC alone - the one
          // sheet that carries the once-a-level reroll.
          characterId: playerMainId(p),
          characterIds: playerCharIds(p),
          pcId: playerPcId(p)
        };
      }
    } catch (_) {}
  }
  res.json({ isDM: dm, player });
});

//  MAP TOOL ROUTES 
app.get('/api/town/:town', (req, res) => {
  const town    = slug(req.params.town);
  if (!town) return res.status(400).json({ error: 'Invalid town name' });
  const state   = loadTown(town);
  const content = loadTownContent(town);
  state.npcPlayerNotes = getAllPlayerNotes();
  state.npcImages      = getAllNpcImages();
  state.tunnelUrl      = tunnelUrl;
  if (content) injectNpcSheetNpcs(town, content);
  jsonIfChanged(req, res, { isDM: isDM(req), content, ...state });   // polled every second by each player's map tab
});

app.post('/api/town/:town', dmOnly, (req, res) => {
  const town = slug(req.params.town);
  // saveTown() rewrites the whole row. Callers that don't know about activeMap
  // would otherwise reset the remembered map to 0 on every ordinary state save,
  // so carry the stored value forward when the payload omits it.
  const body = req.body || {};
  if (body.activeMap === undefined) body.activeMap = loadTown(town).activeMap;
  saveTown(town, body);
  const state = loadTown(town);
  state.npcPlayerNotes = getAllPlayerNotes();
  state.npcImages      = getAllNpcImages();
  broadcast(town, state);
  res.json({ ok: true });
});

// Remember which map the DM has open, so the link opens on the map in play.
// Kept as its own tiny endpoint rather than riding the full state save: switching
// maps is frequent, and this way it can't race with a larger in-flight save.
// Delete one extra map from a town. mapIndex is 1-based: index 0 is the town's
// own map and is never removable, only its image can be cleared.
//
// Everything attached to the map goes with it — house/location positions, tokens,
// walls, lights, effects — because they are stored INSIDE the extraMaps entry.
// The maps after it shift down by one, so any saved activeMap pointing past the
// deleted entry has to be pulled back or the town would open on a missing map.
app.post('/api/town/:town/delete-map', dmOnly, (req, res) => {
  const town = slug(req.params.town || '');
  const mapIndex = parseInt((req.body && req.body.mapIndex), 10);
  if (!town) return res.status(400).json({ error: 'town required' });
  if (!Number.isFinite(mapIndex) || mapIndex < 1) {
    return res.status(400).json({ error: 'mapIndex must be 1 or higher (0 is the town map)' });
  }

  const content = loadTownContent(town);
  if (!content || !Array.isArray(content.extraMaps) || !content.extraMaps[mapIndex - 1]) {
    return res.status(404).json({ error: 'no such map' });
  }

  const removed = content.extraMaps[mapIndex - 1];
  content.extraMaps.splice(mapIndex - 1, 1);
  saveTownContent(town, content);

  // Keep the remembered map valid: deleting the open map falls back to the town
  // map, and anything after it shifts down to stay pointing at the same map.
  const state = loadTown(town);
  let active = parseInt(state.activeMap, 10) || 0;
  if (active === mapIndex) active = 0;
  else if (active > mapIndex) active -= 1;
  if (active !== (parseInt(state.activeMap, 10) || 0)) {
    state.activeMap = active;
    saveTown(town, state);
  }

  broadcastEverywhere({ type: 'mapDeleted', town, mapIndex, activeMap: active,
                        label: String(removed.label || '') });
  res.json({ ok: true, activeMap: active, remaining: content.extraMaps.length });
});

app.post('/api/town/:town/active-map', dmOnly, (req, res) => {
  const town = slug(req.params.town);
  if (!town) return res.status(400).json({ error: 'Invalid town name' });
  const n = Math.max(0, Math.trunc(Number((req.body || {}).activeMap) || 0));
  const state = loadTown(town);
  state.activeMap = n;
  saveTown(town, state);
  res.json({ ok: true, activeMap: n });
});

app.post('/api/town/:town/content', dmOnly, (req, res) => {
  const town = slug(req.params.town);
  saveTownContent(town, req.body);
  res.json({ ok: true });
});

app.post('/api/town/:town/remove-premises', dmOnly, (req, res) => {
  const town      = slug(req.params.town);
  const houseSlug = slug(req.body.houseName || '');
  // location is stored mixed-case so slug-compare in JS (same as injectNpcSheetNpcs)
  const toUpdate = dbGetAll("SELECT npc_id, premises, location FROM npc_sheets WHERE location != ''")
    .filter(r => slug(r.location || '') === town && r.premises && slug(r.premises) === houseSlug)
    .map(r => r.npc_id);
  toUpdate.forEach(id => dbWrite("UPDATE npc_sheets SET premises = '' WHERE npc_id = ?", [id]));
  if (toUpdate.length > 0) {
    flush();
    broadcast(town, { type: 'npcSheetUpdate' });
  }
  res.json({ ok: true, updated: toUpdate.length });
});

app.get('/api/region/:region', (req, res) => {
  const region = slug(req.params.region);
  const state  = loadTown(region + '_atlas');
  const townsWithContent = [];
  const npcCountByTown   = {};
  // One pass over town_content: collect town slugs and count NPCs from households JSON
  dbGetAll('SELECT town, households FROM town_content').forEach(r => {
    townsWithContent.push(r.town);
    const cnt = safeJson(r.households, []).reduce((s, h) => s + (Array.isArray(h.npcs) ? h.npcs.length : 0), 0);
    if (cnt > 0) npcCountByTown[r.town] = cnt;
  });
  // Also count NPC sheets with location set but no premises (virtual "unplaced" group, not in household JSON)
  dbGetAll("SELECT location FROM npc_sheets WHERE location != '' AND premises = ''").forEach(r => {
    const ts = slug(r.location || '');
    if (ts) npcCountByTown[ts] = (npcCountByTown[ts] || 0) + 1;
  });
  // polled every second by each player's atlas tab
  jsonIfChanged(req, res, { isDM: isDM(req), content: loadRegionContent(region), townsWithContent, npcCountByTown, ...state });
});

app.post('/api/region/:region/content', dmOnly, (req, res) => {
  const region = slug(req.params.region);
  saveRegionContent(region, req.body);
  res.json({ ok: true });
});

// SSE stream for a town (map tool)
app.get('/api/events/:town', (req, res) => {
  const town = slug(req.params.town);
  if (!sseClients.has(town)) sseClients.set(town, new Set());
  subscribeSse(req, res, sseClients.get(town), town);

  const state = loadTown(town);
  state.npcPlayerNotes = getAllPlayerNotes();
  state.npcImages      = getAllNpcImages();
  state.tunnelUrl      = tunnelUrl;
  res.write(`data: ${JSON.stringify(state)}\n\n`);
});

// Called by start.ps1 once cloudflared reports its public URL.
// Only accepts connections from localhost (same machine as the DM).
app.get('/api/tunnel-url', dmOnly, (req, res) => {
  res.json({ url: tunnelUrl });
});

app.post('/api/tunnel-url', (req, res) => {
  if (!isDM(req)) return res.status(403).end();
  const body = req.body || {};
  tunnelUrl = (body.url && typeof body.url === 'string') ? body.url : null;
  broadcastTunnelUrl();
  res.json({ ok: true });
});

//  D&D BEYOND IMPORT 
const DDB_ALIGNMENTS = {
  1:'Lawful Good',2:'Neutral Good',3:'Chaotic Good',
  4:'Lawful Neutral',5:'True Neutral',6:'Chaotic Neutral',
  7:'Lawful Evil',8:'Neutral Evil',9:'Chaotic Evil'
};
const DDB_SKILL_MAP = {
  'athletics':'athletics','acrobatics':'acrobatics',
  'sleight-of-hand':'sleightOfHand','stealth':'stealth',
  'arcana':'arcana','history':'history','investigation':'investigation',
  'nature':'nature','religion':'religion','animal-handling':'animalHandling',
  'insight':'insight','medicine':'medicine','perception':'perception',
  'survival':'survival','deception':'deception','intimidation':'intimidation',
  'performance':'performance','persuasion':'persuasion'
};
const DDB_SAVE_MAP = {
  'strength-saving-throws':'str','dexterity-saving-throws':'dex',
  'constitution-saving-throws':'con','intelligence-saving-throws':'int',
  'wisdom-saving-throws':'wis','charisma-saving-throws':'cha'
};
const DDB_SPELL_ABILITY = {
  'bard':'CHA','cleric':'WIS','druid':'WIS','paladin':'CHA','ranger':'WIS',
  'sorcerer':'CHA','warlock':'CHA','wizard':'INT'
};
const DDB_WEAPON_KEYS = ['weapon','sword','axe','bow','crossbow','hammer','spear',
  'dagger','mace','staff','martial','simple','firearm','lance','pike','rapier',
  'scimitar','shortsword','longsword','handaxe','battleaxe','flail','glaive',
  'greataxe','greatsword','halberd','javelin','longbow','shortbow','sickle',
  'trident','warhammer','whip','blowgun','dart','net'];

const EQ_EXTRA_COLORS = ['#5a4030','#306050','#4a3058','#305840','#583040','#3a4858'];
function stripHtml(s) { return String(s || '').replace(/<[^>]*>/g, ' ').replace(/&[a-z]+;/gi, ' ').replace(/\s+/g, ' ').trim(); }

// Map a D&D Beyond character's inventory into the sheet's equipment model:
//   { weapons, armor, utility, extraTabs, customCoins }
// Classification: filterType "Weapon" -> weapons, "Armor" -> armor (shield = armorTypeId 4),
// everything else -> utility. Containers (backpack, etc.) become location tabs and items
// carried inside them get that location.
function mapDdbInventory(d) {
  const eq = { weapons: [], armor: [], utility: [], extraTabs: [], customCoins: [] };
  const inv = Array.isArray(d.inventory) ? d.inventory : [];
  let seq = 0;
  const mkId = () => `eqddb_${Date.now().toString(36)}_${++seq}`;

  // 1) Containers -> location tabs; map each container's inventory id to its location key.
  const containerLoc = {};
  inv.forEach(row => {
    const def = row.definition || {};
    if (def.isContainer) {
      const name   = def.name || 'Container';
      const locKey = `container:${name}`;
      if (!eq.extraTabs.find(t => t.type === 'container' && t.name === name)) {
        eq.extraTabs.push({ name, type: 'container', color: EQ_EXTRA_COLORS[eq.extraTabs.length % EQ_EXTRA_COLORS.length] });
      }
      containerLoc[row.id] = locKey;
    }
  });

  // 2) Every item -> its category, carrying its container location.
  inv.forEach(row => {
    const def  = row.definition || {};
    const base = {
      id: mkId(),
      name: def.name || 'Item',
      amount: row.quantity || 1,
      weight: def.weight || 0,
      worn: !!row.equipped,
      location: containerLoc[row.containerEntityId] || '',
    };
    const filter = def.filterType || def.type || '';
    if (filter === 'Weapon') {
      const dmg = def.damage || {};
      eq.weapons.push({ ...base,
        damage:     dmg.diceString || (dmg.diceCount && dmg.diceValue ? `${dmg.diceCount}d${dmg.diceValue}` : (dmg.fixedValue != null ? String(dmg.fixedValue) : '')),
        damageType: (def.damageType || '').toLowerCase(),
        // simple/martial best-effort (categoryId 1=simple, 2=martial); left blank if unknown.
        type:       ({ 1: 'simple', 2: 'martial' }[def.categoryId]) || (/(^|\s)simple/i.test(def.type || '') ? 'simple' : (/(^|\s)martial/i.test(def.type || '') ? 'martial' : (def.magic ? 'magical' : ''))),
        properties: (def.properties || []).map(p => p && p.name).filter(Boolean).join(', '),
      });
    } else if (filter === 'Armor') {
      eq.armor.push({ ...base,
        ac:       def.armorClass != null ? def.armorClass : '',
        type:     ({ 1: 'light', 2: 'medium', 3: 'heavy', 4: 'shield' }[def.armorTypeId]) || '',
        strength: def.strengthRequirement || '',
        notes:    '',
      });
    } else {
      eq.utility.push({ ...base, notes: stripHtml(def.description).slice(0, 200) });
    }
  });
  return eq;
}

function mapDdbCharacter(d) {
  //  All modifiers (race, class, background, item, feat, condition) — D&D Beyond's
  //  source of truth for computed values (racial ASIs, feats, expertise, HP bonuses…).
  const allMods = [];
  ['race','class','background','item','feat','condition'].forEach(k => {
    if (Array.isArray((d.modifiers||{})[k])) allMods.push(...d.modifiers[k]);
  });

  //  Ability scores — the FINAL values exactly as D&D Beyond shows them: base score +
  //  racial / ASI / feat bonuses (from modifiers) + misc bonus, or a full custom override.
  //  This transfers the character AS-IS (including custom tweaks) rather than re-deriving
  //  the scores from race + background.
  const ABIL_SUB = { 1:'strength-score', 2:'dexterity-score', 3:'constitution-score', 4:'intelligence-score', 5:'wisdom-score', 6:'charisma-score' };
  const _base = {}, _bonus = {}, _override = {}, _modBonus = {};
  (d.stats || []).forEach(s => { _base[s.id] = s.value; });
  (d.bonusStats || []).forEach(s => { if (s.value != null) _bonus[s.id] = s.value; });
  (d.overrideStats || []).forEach(s => { if (s.value != null) _override[s.id] = s.value; });
  allMods.forEach(m => {
    if (m && m.type === 'bonus' && typeof m.value === 'number') {
      const id = Object.keys(ABIL_SUB).find(k => ABIL_SUB[k] === m.subType);
      if (id) _modBonus[id] = (_modBonus[id] || 0) + m.value;
    }
  });
  const scoreOf = id => (_override[id] != null) ? _override[id]
    : ((_base[id] != null ? _base[id] : 10) + (_bonus[id] || 0) + (_modBonus[id] || 0));
  const str = scoreOf(1), dex = scoreOf(2), con = scoreOf(3), int = scoreOf(4), wis = scoreOf(5), cha = scoreOf(6);

  //  Class / level 
  const classes    = (d.classes||[]).map(c => `${c.definition?.name||''} ${c.level}`).join(' / ');
  // Subclass per class ({ sorcerer: 'Wild Magic' }) — the sheet's class editor shows it
  // and the subclass features key off it.
  const subclasses = {};
  (d.classes||[]).forEach(c => {
    const cn = String(c.definition?.name || '').toLowerCase();
    const sn = c.subclassDefinition?.name;
    if (cn && sn) subclasses[cn] = String(sn);
  });
  const totalLevel = Math.max(1, (d.classes||[]).reduce((s,c) => s + (c.level||0), 0));
  const profBonus  = Math.ceil(totalLevel / 4) + 1;

  //  Spellcasting 
  let spellClass = '', spellAbility = '';
  for (const c of (d.classes||[])) {
    const key = (c.definition?.name||'').toLowerCase();
    if (DDB_SPELL_ABILITY[key]) { spellClass = c.definition.name; spellAbility = DDB_SPELL_ABILITY[key]; break; }
  }

  //  Skill & save proficiencies from ALL sources (race, class-chosen skills, background,
  //  feats). Expertise is marked so the sheet doubles the bonus.
  const skillProfs = {}, saveProfs = {};
  allMods.forEach(m => {
    if (!m || !m.type) return;
    const sk = DDB_SKILL_MAP[m.subType];
    const sv = DDB_SAVE_MAP[m.subType];
    if (sk) {
      if (m.type === 'proficiency' || m.type === 'half-proficiency' || m.type === 'expertise') skillProfs[`skillProf_${sk}`] = true;
      if (m.type === 'expertise') skillProfs[`skillExp_${sk}`] = true;
    }
    if (sv && m.type === 'proficiency') saveProfs[`saveProf_${sv}`] = true;
  });

  //  Proficiencies & Languages 
  const langs = new Set(), tools = new Set(), weapons = new Set(), armors = new Set();
  allMods.forEach(m => {
    if (!m.type) return;
    const sub   = (m.subType||'').toLowerCase();
    const label = m.friendlySubtypeName || m.subType || '';
    if (m.type === 'language') { langs.add(label); return; }
    if (m.type !== 'proficiency') return;
    if (DDB_SKILL_MAP[sub] || DDB_SAVE_MAP[sub]) return;
    if (!label) return;
    if (sub.includes('armor') || sub.includes('shield')) armors.add(label);
    else if (DDB_WEAPON_KEYS.some(k => sub.includes(k))) weapons.add(label);
    else tools.add(label);
  });
  const profParts = [];
  if (langs.size)   profParts.push(`Languages: ${[...langs].join(', ')}`);
  if (armors.size)  profParts.push(`Armor: ${[...armors].join(', ')}`);
  if (weapons.size) profParts.push(`Weapons: ${[...weapons].join(', ')}`);
  if (tools.size)   profParts.push(`Tools: ${[...tools].join(', ')}`);

  //  HP  final max HP exactly as D&D Beyond computes it: base (hit dice) + CON per
  //  level + flat bonuses, or a full override. Current HP respects damage already taken.
  const conMod = Math.floor((con - 10) / 2);
  let maxHp;
  if (d.overrideHitPoints != null) maxHp = d.overrideHitPoints;
  else {
    maxHp = (d.baseHitPoints || 0) + conMod * totalLevel + (d.bonusHitPoints || 0);
    allMods.forEach(m => { if (m && m.type === 'bonus' && m.subType === 'hit-points-per-level' && typeof m.value === 'number') maxHp += m.value * totalLevel; });
  }
  if (maxHp < 1) maxHp = 1;
  const currHp = Math.max(0, maxHp - (d.removedHitPoints || 0));
  const speed  = d.race?.weightSpeeds?.normal?.walk || 30;

  //  Passive Perception (doubles the proficiency bonus if perception has expertise)
  const wisM = Math.floor((wis - 10) / 2);
  const passivePerception = 10 + wisM + (skillProfs['skillProf_perception'] ? profBonus * (skillProfs['skillExp_perception'] ? 2 : 1) : 0);

  //  Appearance / backstory 
  const traits    = d.traits || {};
  const heightRaw = d.height;
  const heightStr = typeof heightRaw === 'number'
    ? `${Math.floor(heightRaw/12)}'${heightRaw%12}"`
    : (heightRaw || '');
  const weightStr = d.weight ? `${d.weight} lbs` : '';

  const charData = {
    // Freestyle so the sheet keeps D&D Beyond's values AS-IS instead of re-deriving
    // hpMax / profBonus / etc. from the race+background "math" (which would discard
    // custom tweaks). The DM can toggle back to Auto on the sheet if they want.
    freestyle: true,
    str: String(str), dex: String(dex), con: String(con),
    int: String(int), wis: String(wis), cha: String(cha),
    classLevel: classes, race: d.race?.fullName || d.race?.baseName || '',
    background: d.background?.hasCustomBackground
      ? (d.background.customBackground?.name || 'Custom')
      : (d.background?.definition?.name || ''),
    alignment: DDB_ALIGNMENTS[d.alignmentId] || '',
    xp: String(d.currentXp || 0),
    hpMax: String(maxHp), hpCurrent: String(currHp),
    speed: String(speed), profBonus: String(profBonus),
    pp: String(passivePerception),
    profLang: profParts.join('\n'),
    backstory:          traits.backstory         || '',
    personalityTraits:  traits.personalityTraits || '',
    ideals:             traits.ideals            || '',
    bonds:              traits.bonds             || '',
    flaws:              traits.flaws             || '',
    age: String(d.age || ''), height: heightStr, weight: weightStr,
    hair: d.hair || '', eyes: d.eyes || '', skin: d.skin || '',
    // Currency (coins) from D&D Beyond.
    cp: String(d.currencies?.cp || 0), sp: String(d.currencies?.sp || 0),
    ep: String(d.currencies?.ep || 0), gp: String(d.currencies?.gp || 0),
    pp: String(d.currencies?.pp || 0),
    ...(spellClass ? { spellClass, spellAbility } : {}),
    ...(Object.keys(subclasses).length ? { subclasses } : {}),
    ...skillProfs,
    ...saveProfs,
  };

  const avatar = d.decorations?.avatarUrl || d.avatarUrl || null;
  return { name: d.name || 'Imported Character', charData, avatarUrl: avatar, equipment: mapDdbInventory(d) };
}

// DM or an identified player (a player can only apply the result to their own character,
// which the sheet-save endpoints enforce separately).
app.get('/api/import-ddb/:characterId', dmOrPlayer, async (req, res) => {
  const { characterId } = req.params;
  if (!/^\d+$/.test(characterId))
    return res.status(400).json({ error: 'Invalid character ID  must be the number from the D&D Beyond URL.' });
  try {
    const r = await fetch(
      `https://character-service.dndbeyond.com/character/v5/character/${characterId}`,
      { headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0' } }
    );
    if (r.status === 404) return res.status(404).json({ error: 'Character not found. Check the ID and make sure the character is set to Public on D&D Beyond.' });
    if (r.status === 401 || r.status === 403) return res.status(403).json({ error: 'This character is Private on D&D Beyond. Change the sharing setting to Public and try again.' });
    if (!r.ok) return res.status(502).json({ error: `D&D Beyond returned HTTP ${r.status}.` });
    const json = await r.json();
    if (!json.success || !json.data) return res.status(502).json({ error: 'Unexpected response from D&D Beyond.' });
    res.json(mapDdbCharacter(json.data));
  } catch (e) {
    res.status(502).json({ error: 'Could not reach D&D Beyond. Check your internet connection.' });
  }
});

//  BACKGROUNDS 
app.get('/api/backgrounds', (req, res) => {
  const rows = db.exec('SELECT name,skills,skill_choice,tools,tool_choice,language_count,feature,feature_desc FROM backgrounds ORDER BY name');
  res.json(flattenRows(rows, ['skills', 'tools'], false));   // skills/tools parsed but kept as their own keys
});

// Race catalog for the NPC tool's Race search field. Flattens the JSON blob so the
// client gets { name, source, ability, size, speed, darkvision, skills, languages, ... }.
app.get('/api/races', (req, res) => {
  res.json(flattenRows(db.exec('SELECT name, source, data FROM races ORDER BY name'), ['data']));
});

// Restore any MISSING built-in races (INSERT OR IGNORE). Deliberately does NOT delete or
// overwrite: custom rows, imported data, and edits to official rows are all left intact —
// a reset can only ADD back official entries that were removed, never destroy data.
app.post('/api/races/reset', dmOnly, (req, res) => {
  seedRaces(true);
  flush();
  res.json({ ok: true, count: RACES.length });
});

// Feat catalog for the NPC tool's "Add a feat" search. Flattens the JSON blob like races.
app.get('/api/feats', (req, res) => {
  res.json(flattenRows(db.exec('SELECT name, source, data FROM feats ORDER BY name'), ['data']));
});

app.post('/api/feats/reset', dmOnly, (req, res) => {
  seedFeats(true);   // restore missing built-ins only; never deletes/overwrites (see races/reset)
  flush();
  res.json({ ok: true, count: FEATS.length });
});

// Spell catalog for the sheet's spell search. Optional filters: ?level=3&class=Wizard&q=fire
app.get('/api/spells', (req, res) => {
  let spells = flattenRows(db.exec('SELECT name, level, school, source, data FROM spells ORDER BY level, name'), ['data']);
  const { level, class: cls, q } = req.query;
  if (level !== undefined && level !== '') spells = spells.filter(s => String(s.level) === String(level));
  if (cls) spells = spells.filter(s => (s.classes || []).some(c => c.toLowerCase() === String(cls).toLowerCase()));
  if (q) spells = spells.filter(s => s.name.toLowerCase().includes(String(q).toLowerCase()));
  res.json(spells);
});

app.post('/api/spells/reset', dmOnly, (req, res) => {
  // Restore missing built-in spells only. Critically does NOT delete — imported rules text,
  // damage/scaling data, and the expansion spells live only in the DB, so a delete+reseed
  // would wipe them (the seed holds bare SRD metadata). INSERT OR IGNORE is data-safe.
  seedSpells(true);
  flush();
  res.json({ ok: true, count: SPELL_ROWS.length });
});

// Class catalog (basic reference), flattened like races/feats.
app.get('/api/classes', (req, res) => {
  res.json(flattenRows(db.exec('SELECT name, source, data FROM classes ORDER BY name'), ['data']));
});

// Subclass rules. Book text, so only the DM and the game's players can read it — not an
// anonymous visitor who happens on the tunnel URL.
app.get('/api/subclasses', dmOrPlayer, (req, res) => {
  const rows = dbGetAll('SELECT cls, name, source, data FROM subclasses ORDER BY cls, name', []);
  res.json(rows.map(r => Object.assign({ cls: r.cls, name: r.name, source: r.source }, safeJson(r.data, {}))));
});

// DM only: replace-or-insert subclasses by (class, name). Body: { subclasses: [...] }.
// Each entry: { cls, name, source, page, intro, spells, spellsBy?, spellsByLabel?, features: [{ level, name, summary, text, ... }] }.
app.post('/api/subclasses/import', dmOnly, (req, res) => {
  const list = req.body && Array.isArray(req.body.subclasses) ? req.body.subclasses : null;
  if (!list) return res.status(400).json({ error: 'Expected { subclasses: [...] }.' });
  let saved = 0; const skipped = [];
  list.forEach(s => {
    const cls = String((s && s.cls) || '').trim().toLowerCase();
    const name = String((s && s.name) || '').trim();
    if (!cls || !name || !Array.isArray(s.features)) { skipped.push(name || '(unnamed)'); return; }
    const data = { page: s.page || null, intro: String(s.intro || ''), spells: s.spells || null,
                   features: s.features.map(f => ({ ...f, level: parseInt(f.level, 10) || 1, name: String(f.name || ''), summary: String(f.summary || ''), text: String(f.text || '') })) };
    // Spells that depend on a pick (Circle of the Land: { Arctic: { 3: [...] }, ... }).
    if (s.spellsBy && typeof s.spellsBy === 'object') { data.spellsBy = s.spellsBy; data.spellsByLabel = String(s.spellsByLabel || ''); }
    dbWrite('INSERT INTO subclasses (cls, name, source, data) VALUES (?, ?, ?, ?) ON CONFLICT(cls, name) DO UPDATE SET source = excluded.source, data = excluded.data',
           [cls, name, String(s.source || ''), JSON.stringify(data)]);
    saved++;
  });
  flush();
  res.json({ ok: true, saved, skipped });
});

app.post('/api/classes/reset', dmOnly, (req, res) => {
  seedClasses(true);   // restore missing built-ins only; never deletes/overwrites (see races/reset)
  flush();
  res.json({ ok: true, count: CLASSES.length });
});

// Fields the catalog is known to use. This is NOT a filter — every field in the payload
// is stored (see below). It exists only so the response can report which incoming field
// names are new/unrecognized, making typos ("dammage") visible instead of silent.
const KNOWN_SPELL_FIELDS = new Set([
  'name','level','school','source','classes',
  'time','range','components','duration','desc',
  'damage','damageType','save','attack','heal','higher',
  'effect','area','confidence','trigger','resave',
  'ritual','concentration','tags',
  'scaleDice','scaleStep','scaleBase',   // structured upcast scaling for the slot dropdown
  'roll','rollLabel','rollTable',        // a non-damage roll: its dice, what it decides, the result per number
  'seedMismatch',                        // note on a spell whose seed metadata is believed wrong (see spell-rules-batch-07..09)
]);

// Fill in (or extend) the catalog from an external dataset — the intended way to add
// rules text and structured combat data, which the built-in seed deliberately omits.
// Existing spells are updated in place (fields merged onto what's already stored);
// unknown names are inserted.
//
// Every field in the payload is persisted, including ones not listed in
// KNOWN_SPELL_FIELDS — an earlier whitelist silently DROPPED unlisted fields, which
// lost data twice without any error. Unrecognized names are still surfaced in the
// response as `newFields` so a typo can't quietly become a phantom column.
app.post('/api/spells/import', dmOnly, (req, res) => {
  const incoming = Array.isArray(req.body) ? req.body : (req.body && req.body.spells);
  if (!Array.isArray(incoming)) return res.status(400).json({ error: 'Expected an array of spells (or { spells: [...] }).' });
  let updated = 0, inserted = 0, skipped = 0;
  const newFields = new Set();
  const fieldCounts = {};
  incoming.forEach(sp => {
    const name = (sp && sp.name || '').trim();
    if (!name) { skipped++; return; }
    Object.keys(sp).forEach(k => {
      if (sp[k] == null || sp[k] === '') return;
      fieldCounts[k] = (fieldCounts[k] || 0) + 1;
      if (!KNOWN_SPELL_FIELDS.has(k)) newFields.add(k);
    });
    const row = dbGetOne('SELECT name, level, school, source, data FROM spells WHERE name = ?', [name]);
    if (row) {
      // Merge every provided field onto the stored blob (empty/null values are skipped
      // so a sparse payload never blanks out data that's already there).
      const merged = { ...safeJson(row.data, {}) };
      Object.keys(sp).forEach(k => {
        if (['name','level','school','source'].includes(k)) return;   // these are real columns
        if (sp[k] == null || sp[k] === '') return;
        if (Array.isArray(sp[k]) && !sp[k].length) return;
        merged[k] = sp[k];
      });
      dbWrite('UPDATE spells SET level = ?, school = ?, source = ?, data = ? WHERE name = ?', [
        sp.level != null ? Number(sp.level) : row.level,
        sp.school || row.school,
        sp.source || row.source,
        JSON.stringify(merged), name,
      ]);
      updated++;
    } else {
      const { name: _n, level, school, source, ...data } = sp;
      dbWrite('INSERT INTO spells (name, level, school, source, data) VALUES (?,?,?,?,?)', [
        name, Number(level) || 0, school || '', source || '', JSON.stringify(data),
      ]);
      inserted++;
    }
  });
  flush();
  const total = dbGetOne('SELECT COUNT(*) AS n FROM spells', []);
  res.json({
    ok: true, updated, inserted, skipped, total: total ? total.n : 0,
    fieldCounts,                              // how many entries carried each field
    newFields: [...newFields],                // field names not in KNOWN_SPELL_FIELDS
    warning: newFields.size
      ? `Stored ${newFields.size} unrecognized field name(s): ${[...newFields].join(', ')}. They were saved — check for typos.`
      : undefined,
  });
});

//  NPC SHEET ROUTES
// A read-only party summary a player may see for OTHER party members: name, portrait,
// class & level, and the notes the DM has explicitly shared with players. Never exposes
// private ability scores, monster data, or DM-only notes.
function partySummarySheet(s) {
  const pn = s.playerNotes;
  const visibleNotes = Array.isArray(pn) ? pn : ((pn && pn.notes) || []);
  return {
    npcId: s.npcId, name: s.name, type: s.type, image: s.image, inParty: !!s.inParty,
    classLevel: (s.charData && s.charData.classLevel) || '',
    visibleNotes,
    readOnly: true,
  };
}

app.get('/api/npc-sheets', (req, res) => {
  const dm  = isDM(req);
  const all = listNpcSheets();
  // Who each sheet belongs to: a player's PC, or a companion of that PC.
  const owners = sheetOwners();
  const names  = new Map(all.map(s => [slug(s.npcId), s.name || s.npcId]));
  const nameOf = id => names.get(id) || '';
  if (dm) return res.json({ isDM: true, sheets: all.map(s => ({ ...s, owner: ownerLabel(owners, nameOf, s.npcId, true) })) });
  // A player sees the whole party: their own character (editable) plus every other
  // party member as a read-only summary. The list is lightweight; details come from
  // /api/npc-sheet/:id (full for their own, summary for the rest).
  const p     = currentPlayer(req);
  const myIds = playerCharIds(p);
  const myId  = playerMainId(p);
  const sheets = all
    .filter(s => s.inParty || myIds.includes(slug(s.npcId)))
    // hp/hpMax ride along so a player's initiative rows show the party's HP the
    // moment combat starts. This list is party members only, whose HP players are
    // meant to see — monster HP is filtered separately, in combatStateFor().
    // mine = every sheet this player controls, not only the first: each linked
    // sheet is fully theirs to edit.
    // owner says whether a sheet is somebody's PC or belongs to one (no player names).
    .map(s => ({ npcId: s.npcId, name: s.name, type: s.type, image: s.image, inParty: !!s.inParty, mine: myIds.includes(slug(s.npcId)), owner: ownerLabel(owners, nameOf, s.npcId, false), senses: s.senses || '', ac: s.ac || '', hp: s.hp || '', hpMax: s.hpMax || '' }));
  // myCharacterId is the sheet their links open (the PC when they have one);
  // myCharacterIds is everything they control; myPcId is the PC alone.
  res.json({ isDM: false, sheets, myCharacterId: myId, myCharacterIds: myIds, myPcId: playerPcId(p) });
});

app.get('/api/npc-sheet/:id', (req, res) => {
  const npcId = slug(req.params.id);
  const dm    = isDM(req);
  const sheet = loadNpcSheet(npcId);

  if (!dm) {
    // The player's own character → full, editable.
    if (canEditCharacter(req, npcId)) {
      // polled every second by the player's sheet tab
      return jsonIfChanged(req, res, { isDM: false, canEdit: true, sheet: sheet || { npcId, name: '', type: 'character', image: null, charData: {}, monsterData: {}, notes: [], playerNotes: [] } });
    }
    // Another party member → read-only summary (name, portrait, class & level, shared notes).
    if (sheet && sheet.inParty) {
      return jsonIfChanged(req, res, { isDM: false, canEdit: false, sheet: partySummarySheet(sheet) });
    }
    // Not a party member (and not theirs) → denied.
    return res.status(403).json({ isDM: false, error: 'Not visible to players' });
  }

  if (!sheet) {
    return res.json({
      isDM: true,
      sheet: { npcId, name: '', type: 'character', image: null, charData: {}, monsterData: {}, notes: [], playerNotes: [] }
    });
  }
  jsonIfChanged(req, res, { isDM: true, sheet });
});

app.post('/api/npc-sheet/:id', dmOrOwner, (req, res) => {
  const npcId    = slug(req.params.id);
  const current  = loadNpcSheet(npcId);
  const oldName  = current?.name || '';
  const newName  = (req.body.name || '').trim();
  const oldImage = current ? (current.image || null) : null;
  const newImage = req.body.image || null;
  const oldLoc   = slug(current?.location || '');
  // Preserve player_notes  it is managed by the /notes and send-portrait-to-players endpoints
  const playerNotes = current ? current.playerNotes : [];
  // Preserve party membership if the client didn't include it in this save.
  const inParty = req.body.inParty !== undefined ? req.body.inParty : (current ? current.inParty : false);
  // Server-owned charData keys (a held Bardic Inspiration die, the last Wild Magic
  // surge) are carried forward from the stored sheet — never taken from the client,
  // whose copy may be older than the change, and never injectable by a client.
  if (req.body.charData && typeof req.body.charData === 'object') {
    SERVER_OWNED_CHAR_KEYS.forEach(k => {
      const v = current && current.charData ? current.charData[k] : undefined;
      if (v === undefined) delete req.body.charData[k];
      else req.body.charData[k] = v;
    });
  }
  saveNpcSheet(npcId, { ...req.body, npcId, playerNotes, inParty });
  // Made a throwaway by hand (the NPC tool's "+ NPC", or its Recurring box unticked):
  // remember that, so the automatic sweep never takes it. See manualThrowaways.
  if (req.body.undeletable === false && (!current || current.undeletable !== false)) setManualThrowaway(npcId, true);
  broadcastNpc({ type: 'sheetUpdate', npcId, sheet: loadNpcSheet(npcId) });
  const newLoc = slug(req.body.location || '');
  const townsToUpdate = new Set([oldLoc, newLoc].filter(Boolean));
  // Migrate name-keyed state and content when the name changed in this save
  if (oldName && newName && oldName !== newName) {
    townsToUpdate.forEach(town => migrateNpcName(town, oldName, newName));
  }
  // Also fix any stale content name whose slug matches this npcId but name diverged
  // (happens when PATCH renamed without a location set, so content was never updated)
  townsToUpdate.forEach(town => {
    const content = loadTownContent(town);
    if (!content || !Array.isArray(content.households)) return;
    let stale = false;
    content.households.forEach(house => {
      if (!Array.isArray(house.npcs)) return;
      house.npcs.forEach(npc => {
        if (npc.name !== newName && slug(npc.name) === npcId) {
          npc.name = newName; stale = true;
        }
      });
    });
    if (stale) saveTownContent(town, content);
  });
  townsToUpdate.forEach(town => broadcast(town, { type: 'npcSheetUpdate' }));
  if (newImage !== oldImage) {
    if (oldImage) deleteFile(oldImage, IMAGES_DIR, 'npcimg_');
    broadcastPlayerNotesToAllTowns();
  }
  res.json({ ok: true });
});

// Name-only rename  uses UPDATE so it can never create a new record
app.patch('/api/npc-sheet/:id/rename', dmOrOwner, (req, res) => {
  const npcId  = slug(req.params.id);
  const name   = (req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Name is required' });
  const before = loadNpcSheet(npcId);
  dbWrite('UPDATE npc_sheets SET name = ? WHERE npc_id = ?', [name, npcId]);
  flush();
  const after = loadNpcSheet(npcId);
  // Migrate visibility, DM edits, and schema from old name to new name in the town
  // Fall back to client-supplied hint when the sheet has no location set yet
  const hint = slug(req.body.town || '');
  const loc = slug(after?.location || before?.location || '') || hint;
  if (loc && before?.name && before.name !== name) {
    migrateNpcName(loc, before.name, name);
  }
  if (after) broadcastNpc({ type: 'sheetUpdate', npcId, sheet: after });
  if (loc) broadcast(loc, { type: 'npcSheetUpdate' });
  res.json({ ok: true });
});

// Set just the CURRENT HP on a sheet, without rewriting the whole thing. The
// initiative panel posts here when its HP box is edited, so damage entered in combat
// lands on the creature's own sheet — and the sheet posts to /api/combat/combatant
// when edited there, keeping the two in step in both directions.
//
// Writes to monsterData.hpCurrent for a monster and charData.hpCurrent for a
// character, so each lands in the field that sheet actually displays.
app.post('/api/npc-sheet/:id/hp', dmOrOwner, (req, res) => {
  const npcId = slug(req.params.id);
  const sheet = loadNpcSheet(npcId);
  if (!sheet) return res.status(404).json({ error: 'No such sheet' });
  const raw = (req.body || {}).hpCurrent;
  const hp  = (raw === null || raw === '' || raw === undefined) ? '' : String(parseInt(raw, 10) || 0);
  if (sheet.type === 'monster') {
    sheet.monsterData = sheet.monsterData || {};
    sheet.monsterData.hpCurrent = hp;
  } else {
    sheet.charData = sheet.charData || {};
    sheet.charData.hpCurrent = hp;
  }
  saveNpcSheet(npcId, sheet);
  broadcastNpc({ type: 'sheetUpdate', npcId, sheet: loadNpcSheet(npcId) });
  res.json({ ok: true, hpCurrent: hp });
});

// Image upload  client sends the file as a base64 data URL inside JSON.
// This bypasses multipart parsing entirely: the bytes are read client-side by FileReader,
// sent as a plain text string, and written byte-for-byte to disk here.
// The source file is never touched and the data cannot be corrupted by stream parsing.
app.post('/api/npc-sheet/:id/image', dmOrOwner, async (req, res) => {
  const { dataUrl, filename } = req.body || {};
  const parsed = parseDataUrl(dataUrl, MIME_TO_EXT, 'image');
  if (!parsed.ok) return res.status(parsed.status).json({ error: parsed.error });
  const { b64: b64data, ext } = parsed;

  const npcId = slug(req.params.id);
  // Derive the saved filename from the original uploaded file name, not the NPC name.
  // A timestamp suffix ensures uniqueness so two NPCs using files with identical names
  // never collide, and replacing a portrait always creates a fresh file (old one deleted below).
  const origStem = filename
    ? path.basename(filename, path.extname(filename))
        .toLowerCase().replace(/[^a-z0-9]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '').slice(0, 60) || 'portrait'
    : 'portrait';
  const fname     = 'npcimg_' + origStem + '_' + Date.now() + ext;
  const imagePath = `/npcs/images/${fname}`;
  const filePath  = path.join(IMAGES_DIR, fname);
  const tmpPath   = path.join(IMAGES_DIR, '.upload_' + fname + '.' + process.pid + '.part');

  const err = await atomicWriteFile(b64data, tmpPath, filePath);
  if (err === 'empty') return res.status(400).json({ error: 'Empty image' });
  if (err) return res.status(500).json({ error: 'Failed to write image file' });

  const sheet = loadNpcSheet(npcId) || {
    npcId, name: npcId, type: 'character', image: null,
    charData: {}, monsterData: {}, notes: [], playerNotes: []
  };
  const oldImage = sheet.image;
  sheet.image = imagePath;
  // Save first so DB is consistent; delete old file only after save succeeds.
  saveNpcSheet(npcId, sheet);
  if (oldImage && path.basename(oldImage.split('?')[0]) !== fname) deleteFile(oldImage, IMAGES_DIR, 'npcimg_');
  broadcastNpc({ type: 'imageUpdate', npcId, image: imagePath });
  broadcastPlayerNotesToAllTowns();
  res.json({ ok: true, image: imagePath });
});

// Portrait for a monster TEMPLATE. This is the default art every monster spawned
// from that template starts with; the DM can then change any individual sheet's
// portrait without affecting the template or its siblings (the spawn copies the
// path, it does not link to it).
app.post('/api/monster-templates/:id/image', dmOnly, async (req, res) => {
  const { dataUrl, filename } = req.body || {};
  const parsed = parseDataUrl(dataUrl, MIME_TO_EXT, 'image');
  if (!parsed.ok) return res.status(parsed.status).json({ error: parsed.error });
  const { b64: b64data, ext } = parsed;

  const id = slug(req.params.id);
  const row = dbGetOne('SELECT * FROM monster_templates WHERE template_id = ?', [id]);
  if (!row) return res.status(404).json({ error: 'No such template' });

  // Monster art lives in npcs/monsters/ and is named after the creature rather
  // than the uploaded file, so the folder stays browsable ("wolf.png", not
  // "npcimg_mt_img_20260818.png"). The template id is already a slug of the name.
  const stem = String(row.template_id).replace(/^(?:srd|book|custom)_/, '')
                 .replace(/[^a-z0-9_]/g, '').slice(0, 60) || 'monster';
  const fname     = stem + ext;
  const imagePath = `/npcs/monsters/${fname}`;
  const filePath  = path.join(MONSTERS_DIR, fname);
  const tmpPath   = path.join(MONSTERS_DIR, '.upload_' + fname + '.' + process.pid + '.part');

  const err = await atomicWriteFile(b64data, tmpPath, filePath);
  if (err === 'empty') return res.status(400).json({ error: 'Empty image' });
  if (err) return res.status(500).json({ error: 'Failed to write image file' });

  const data = safeJson(row.data, {});
  const oldImage = data.image || null;
  // Cache-bust: the filename is stable per monster, so a replaced picture would
  // otherwise keep showing the old one from the browser cache.
  data.image = imagePath + '?v=' + Date.now();
  dbWrite('UPDATE monster_templates SET data = ? WHERE template_id = ?', [JSON.stringify(data), id]);
  flush();
  // The new file is in npcs/monsters/ and its name is derived from the monster,
  // so a re-upload overwrites in place and orphans nothing. If the template was
  // previously pointing at a per-template upload under npcs/images/, that one IS
  // now unused and gets cleaned up — deleteFile() refuses anything in
  // npcs/monsters/, so this can never remove curated art.
  if (oldImage && !isProtectedArt(oldImage)) {
    const stillUsed = dbGetAll('SELECT npc_id FROM npc_sheets WHERE image = ?', [oldImage]).length;
    if (!stillUsed) deleteFile(oldImage, IMAGES_DIR, 'npcimg_');
  }
  res.json({ ok: true, image: imagePath });
});

// Remove a template's default portrait (the file is kept if a sheet still uses it).
app.post('/api/monster-templates/:id/image-delete', dmOnly, (req, res) => {
  const id = slug(req.params.id);
  const row = dbGetOne('SELECT * FROM monster_templates WHERE template_id = ?', [id]);
  if (!row) return res.status(404).json({ error: 'No such template' });
  const data = safeJson(row.data, {});
  const oldImage = data.image || null;
  delete data.image;
  dbWrite('UPDATE monster_templates SET data = ? WHERE template_id = ?', [JSON.stringify(data), id]);
  flush();
  // For monster art this only clears the reference — deleteFile() refuses
  // anything under npcs/monsters/, because one file backs the template and every
  // monster spawned from it. A legacy per-template upload in npcs/images/ is
  // deleted normally once nothing else points at it.
  if (oldImage) {
    const stillUsed = dbGetAll('SELECT npc_id FROM npc_sheets WHERE image = ?', [oldImage]).length;
    if (!stillUsed) deleteFile(oldImage, IMAGES_DIR, 'npcimg_');
  }
  res.json({ ok: true });
});

// Location map image upload  saves image to locations/ and seeds town_content row
app.post('/api/location-map/image', dmOnly, async (req, res) => {
  const { dataUrl, filename, slug: rawSlug, name } = req.body || {};
  const parsed = parseDataUrl(dataUrl, MIME_TO_EXT, 'image');
  if (!parsed.ok) return res.status(parsed.status).json({ error: parsed.error });
  const { b64: b64data, ext: extFromMime } = parsed;
  const townSlug = slug(rawSlug || '');
  if (!townSlug) return res.status(400).json({ error: 'Missing slug' });
  const fname    = 'temp_' + townSlug + '_map_' + Date.now() + extFromMime;
  const filePath = path.join(LOCATIONS_IMG_DIR, fname);
  const imgPath  = 'locations/' + fname;
  const tmpMapPath = filePath + '.' + process.pid + '.part';
  const err = await atomicWriteFile(b64data, tmpMapPath, filePath);
  if (err === 'empty') return res.status(400).json({ error: 'Empty image' });
  if (err) return res.status(500).json({ error: 'Failed to write image file' });
  const existing = loadTownContent(townSlug);
  deleteImageFile(existing && existing.mapImage); // remove previous temp map if any
  saveTownContent(townSlug, {
    name:            (existing && existing.name) || name || townSlug,
    mapImage:        imgPath,
    totalHomes:      existing ? existing.totalHomes      : 0,
    totalResidents:  existing ? existing.totalResidents  : 0,
    households:      existing ? existing.households      : [],
    townLocations:   existing ? existing.townLocations   : [],
    houseMapDefault: existing ? existing.houseMapDefault : {},
    extraMaps:       existing ? existing.extraMaps       : []
  });
  res.json({ ok: true, mapImage: imgPath, slug: townSlug });
});

// Extra (secondary) map image upload for a town.
// Uses a content hash for the filename so uploading the same image twice reuses
// the existing file instead of creating a duplicate.
app.post('/api/town/:town/extra-map', dmOnly, async (req, res) => {
  const town = slug(req.params.town);
  if (!town) return res.status(400).json({ error: 'Invalid town' });
  const { dataUrl } = req.body || {};
  const parsed = parseDataUrl(dataUrl, MIME_TO_EXT, 'image');
  if (!parsed.ok) return res.status(parsed.status).json({ error: parsed.error });
  const { b64: b64data, ext } = parsed;
  const hash     = crypto.createHash('sha256').update(b64data).digest('hex').slice(0, 16);
  const fname    = `map_${town}_${hash}${ext}`;
  const filePath = path.join(LOCATIONS_IMG_DIR, fname);
  const imgPath  = 'locations/' + fname;
  if (!fs.existsSync(filePath)) {
    const tmpPath = filePath + '.' + process.pid + '.part';
    const err = await atomicWriteFile(b64data, tmpPath, filePath);
    if (err === 'empty') return res.status(400).json({ error: 'Empty image' });
    if (err) return res.status(500).json({ error: 'Failed to write image file' });
  }
  res.json({ ok: true, url: imgPath });
});

// "Sync players": pull every open PLAYER tool back into step, skipping the DM's own
// tabs. The DM (who clicks this) isn't touched.
//
// This used to send `dr-reload`, i.e. location.reload() in every player tab. That
// worked, but a reload throws away everything the page was holding that is not on
// the server: an open dice log, a scroll position, a half-typed note, which map
// panel was expanded. Players had their tab rearranged under them every time the
// DM pressed a button meant only to fix drift.
//
// `dr-resync` instead: each tool re-fetches its state and re-applies it through the
// same path its poller already uses. Same recovery from dropped connections,
// buffered tunnels and stale tabs — the page keeps its UI.
//
// `dr-reload` still exists and is still sent by the file watcher, where a real
// reload IS the point: the page's own code changed on disk.
app.post('/api/sync-players', dmOnly, (req, res) => {
  broadcastPlayers({ type: 'dr-resync' });
  res.json({ ok: true });
});

app.post('/api/npc-sheet/:id/send-portrait-to-players', dmOnly, (req, res) => {
  const npcId = slug(req.params.id);
  const existing = loadNpcSheet(npcId);
  if (!existing) return res.status(404).json({ error: 'NPC not found' });
  const existingNotes = Array.isArray(existing.playerNotes) ? existing.playerNotes : (existing.playerNotes?.notes || []);
  const newPlayerNotes = { notes: existingNotes, image: req.body.image ?? null };
  dbWrite('UPDATE npc_sheets SET player_notes = ? WHERE npc_id = ?', [JSON.stringify(newPlayerNotes), npcId]);
  flush();
  broadcastPlayerNotesToAllTowns();
  res.json({ ok: true });
});

// Upload an image/PDF attachment for a single note. Stored atomically under a
// stable per-note name so replacing an attachment overwrites in place.
app.post('/api/npc-sheet/:id/note-attachment', dmOrOwner, async (req, res) => {
  const { noteId, dataUrl, filename } = req.body || {};
  if (noteId === undefined || noteId === null || noteId === '') return res.status(400).json({ error: 'Missing noteId' });
  const parsed = parseDataUrl(dataUrl, ATTACH_MIME_TO_EXT, 'attachment');
  if (!parsed.ok) return res.status(parsed.status).json({ error: parsed.error });
  const { b64, mime, ext } = parsed;

  const npcId   = slug(req.params.id);
  const noteKey = String(noteId).replace(/[^a-z0-9_-]/gi, '');
  if (!noteKey) return res.status(400).json({ error: 'Invalid note ID' });
  const fname   = `att_${npcId}_${noteKey}${ext}`;
  const finalPath = path.join(ATTACH_DIR, fname);
  const tmpPath   = path.join(ATTACH_DIR, '.upload_' + fname + '.' + process.pid + '.' + Date.now() + '.part');

  const err = await atomicWriteFile(b64, tmpPath, finalPath);
  if (err === 'empty') return res.status(400).json({ error: 'Empty file' });
  if (err) return res.status(500).json({ error: 'Failed to write attachment' });
  // Drop any prior attachment for this note with a different extension.
  try {
    fs.readdirSync(ATTACH_DIR)
      .filter(f => f.startsWith(`att_${npcId}_${noteKey}.`) && f !== fname)
      .forEach(f => { try { fs.unlinkSync(path.join(ATTACH_DIR, f)); } catch(_) {} });
  } catch(_) {}

  const type = mime === 'application/pdf' ? 'pdf' : 'image';
  res.json({ ok: true, attachment: { url: `/npcs/attachments/${fname}`, type, name: filename || fname } });
});

app.post('/api/npc-sheet/:id/note-attachment-delete', dmOrOwner, (req, res) => {
  deleteFile(req.body && req.body.url, ATTACH_DIR, 'att_');
  res.json({ ok: true });
});

// Unified notes save  used by BOTH the NPC tool and the map tool. Persists the
// full notes array, derives the player-visible subset (shared notes, attachments
// included), cleans up orphaned attachment files, and broadcasts to both surfaces.
app.post('/api/npc-sheet/:id/notes', dmOrOwner, (req, res) => {
  const npcId = slug(req.params.id);
  const sheet = loadNpcSheet(npcId);
  if (!sheet) return res.status(404).json({ error: 'NPC not found' });

  // Optimistic concurrency: if the client tells us which version it edited from
  // (baseSig) and the notes have changed since (someone else saved first), reject
  // the stale write instead of clobbering their edit. The client re-syncs and
  // re-applies its own change on top. Omitting baseSig keeps older clients working.
  const baseSig = req.body.baseSig;
  if (baseSig != null && baseSig !== sheet.notesSig) {
    return res.status(409).json({ conflict: true, notes: sheet.notes, playerNotes: sheet.playerNotes, sig: sheet.notesSig });
  }

  const notes = (Array.isArray(req.body.notes) ? req.body.notes : []).filter(n => n != null);

  // Remove attachment files that are no longer referenced by any note.
  const oldNotes = (Array.isArray(sheet.notes) ? sheet.notes : []).filter(n => n != null);
  const keepUrls = new Set(notes.map(n => n.attachment && n.attachment.url).filter(Boolean));
  oldNotes.forEach(n => {
    const u = n.attachment && n.attachment.url;
    if (u && !keepUrls.has(u)) deleteFile(u, ATTACH_DIR, 'att_');
  });

  sheet.notes = notes;
  const shared        = notes.filter(n => n.shared);
  const existing      = sheet.playerNotes;
  const existingImage = Array.isArray(existing) ? null : (existing && existing.image) || null;
  sheet.playerNotes   = { notes: shared, image: existingImage };
  saveNpcSheet(npcId, sheet);

  broadcastNpc({ type: 'sheetUpdate', npcId, sheet: loadNpcSheet(npcId) });
  broadcastPlayerNotesToAllTowns();
  const loc = slug(sheet.location || '');
  if (loc) broadcast(loc, { type: 'npcSheetUpdate' });
  res.json({ ok: true, notes: sheet.notes, playerNotes: sheet.playerNotes, sig: notesSig(sheet.notes) });
});

// Every sheet id that some player controls (a player may hold several).
function assignedNpcIds() {
  const out = new Set();
  dbGetAll('SELECT character_id FROM players').forEach(p => charIdList(p.character_id).forEach(id => out.add(slug(id))));
  return out;
}

// Throwaways the DM made or marked by hand (ids), as opposed to copies spawned from the
// monster library. The automatic sweep leaves these alone. Ids of sheets that no longer
// exist, or that were promoted, are dropped whenever the list is written.
function manualThrowaways() { const a = kvGet('manual_throwaways', []); return Array.isArray(a) ? a : []; }
function setManualThrowaway(npcId, on) {
  const id = slug(npcId || '');
  const live = new Set(dbGetAll('SELECT npc_id FROM npc_sheets WHERE undeletable = 0').map(r => slug(r.npc_id)));
  const next = manualThrowaways().filter(x => x !== id && live.has(x));
  if (on && id) next.push(id);
  kvSet('manual_throwaways', next);
}

// Move a sheet between the two systems the NPC tool shows: { keep: true } makes it a
// sheet that returns (never swept), { keep: false } makes it a throwaway (removed by a
// sweep once nothing uses it). DM only. Party members and players' sheets stay kept.
app.post('/api/npc-sheet/:id/keep', dmOnly, (req, res) => {
  const npcId = slug(req.params.id);
  const row = dbGetOne('SELECT npc_id, in_party FROM npc_sheets WHERE npc_id = ?', [npcId]);
  if (!row) return res.status(404).json({ error: 'No such sheet.' });
  const keep = !(req.body && req.body.keep === false);
  if (!keep && (row.in_party || assignedNpcIds().has(npcId))) {
    return res.status(400).json({ error: 'A party member or a player\'s sheet cannot be a throwaway.' });
  }
  dbWrite('UPDATE npc_sheets SET undeletable = ? WHERE npc_id = ?', [keep ? 1 : 0, npcId]);
  setManualThrowaway(npcId, !keep);
  flush();
  broadcastNpc({ type: 'sheetUpdate', npcId, sheet: loadNpcSheet(npcId) });
  res.json({ ok: true, npcId, undeletable: keep });
});

app.delete('/api/npc-sheet/:id', dmOnly, (req, res) => {
  const npcId = slug(req.params.id);
  const sheet = loadNpcSheet(npcId);
  const loc   = slug(sheet?.location || '');
  deleteFile(sheet?.image, IMAGES_DIR, 'npcimg_');
  (Array.isArray(sheet?.notes) ? sheet.notes : []).forEach(n => deleteFile(n.attachment && n.attachment.url, ATTACH_DIR, 'att_'));
  dbWrite('DELETE FROM npc_sheets WHERE npc_id = ?', [npcId]);
  // A deleted sheet is nobody's any more - left in a player's list it would still
  // count as their PC and keep the next character from taking that place.
  releaseSheet(npcId);
  flush();
  broadcastNpc({ type: 'sheetDeleted', npcId });
  if (loc) broadcast(loc, { type: 'npcSheetUpdate' });
  broadcastPlayerNotesToAllTowns();
  res.json({ ok: true });
});

// ─── MONSTER TEMPLATES ───────────────────────────────────────────────────────
// A reusable library of stat blocks the DM can spawn monsters from. Spawning COPIES the
// template's data into the new sheet's monster_data — there is no live link back, so editing
// a template never rewrites monsters already created from it.

// List templates (metadata only — the full stat block is fetched on spawn). DM only: this is
// prep material, and players have no use for it.
/* Find art for a monster in npcs/monsters/ by NAME, so dropping "wolf.png" into
   that folder is all it takes — no upload step, no database edit.
   Matches "Adult Red Dragon" against adult_red_dragon.png, adult-red-dragon.jpg,
   adultreddragon.webp and so on. An explicit data.image always wins. */
const MONSTER_ART_EXTS = ['.png', '.jpg', '.jpeg', '.webp', '.gif'];
let _monsterArtCache = { at: 0, byKey: new Map() };

// Web-sized JPEG copies of the same art, produced by
// monster-art/Convert-MonsterArt.ps1. The masters in npcs/monsters/ stay as they
// are; these are ~86% smaller (1.41 GB -> 206 MB across the library) and the
// tokens that display them are about 112px across, so the difference is
// invisible on screen and large over the tunnel.
const MONSTERS_JPEG_DIR = path.join(MONSTERS_DIR, 'jpeg images');

function monsterArtIndex() {
  // Cheap re-read: the folder is small and this only refreshes every 5s.
  if (Date.now() - _monsterArtCache.at < 5000) return _monsterArtCache.byKey;
  const byKey = new Map();
  try {
    fs.readdirSync(MONSTERS_DIR).forEach(f => {
      const ext = path.extname(f).toLowerCase();
      if (!MONSTER_ART_EXTS.includes(ext)) return;
      const key = path.basename(f, path.extname(f)).toLowerCase().replace(/[^a-z0-9]/g, '');
      if (key && !byKey.has(key)) byKey.set(key, f);
    });
  } catch (_) { /* folder may not exist yet */ }
  // Overlay the JPEG copies AFTER the masters, so a JPEG wins wherever one
  // exists and every key without one keeps its original file. That fallback is
  // what makes this safe for the six images with real transparency, which the
  // converter deliberately skips (JPEG has no alpha) -- they simply stay PNG.
  // Deleting the whole folder reverts the app to serving masters with no
  // further change.
  try {
    fs.readdirSync(MONSTERS_JPEG_DIR).forEach(f => {
      if (path.extname(f).toLowerCase() !== '.jpg') return;
      const key = path.basename(f, path.extname(f)).toLowerCase().replace(/[^a-z0-9]/g, '');
      // Stored URL-encoded: the value is concatenated straight into an href by
      // monsterArtFor(), and a raw space in a path is not a valid URL.
      if (key) byKey.set(key, 'jpeg%20images/' + encodeURIComponent(f));
    });
  } catch (_) { /* not converted yet -- masters are served, exactly as before */ }
  _monsterArtCache = { at: Date.now(), byKey };
  return byKey;
}

function monsterArtFor(name, templateId) {
  const idx = monsterArtIndex();
  const keys = [];
  if (name) keys.push(String(name).toLowerCase().replace(/[^a-z0-9]/g, ''));
  if (templateId) keys.push(String(templateId).replace(/^(?:srd|book|custom)_/, '').replace(/[^a-z0-9]/g, ''));
  for (const k of keys) {
    if (k && idx.has(k)) return '/npcs/monsters/' + idx.get(k);
  }
  return '';
}

app.get('/api/monster-templates', dmOnly, (req, res) => {
  const rows = dbGetAll('SELECT template_id, name, source, cr, type, size, data FROM monster_templates ORDER BY name');
  res.json({ templates: rows.map(r => {
    const d = safeJson(r.data, {});
    return {
      templateId: r.template_id, name: r.name, source: r.source, cr: r.cr, type: r.type, size: r.size,
      // Stored image first; otherwise a file in npcs/monsters/ named after the monster.
      image: d.image || monsterArtFor(r.name, r.template_id) || null
    };
  }) });
});

// One template, including its full stat block.
app.get('/api/monster-templates/:id', dmOnly, (req, res) => {
  const row = dbGetOne('SELECT * FROM monster_templates WHERE template_id = ?', [slug(req.params.id)]);
  if (!row) return res.status(404).json({ error: 'No such template' });
  const data = safeJson(row.data, {});
  // Surface art found by filename so the editor shows it, without writing it to
  // the row — the file on disk stays the single source of truth.
  if (!data.image) {
    const found = monsterArtFor(row.name, row.template_id);
    if (found) { data.image = found; data._imageFromFolder = true; }
  }
  res.json({ template: {
    templateId: row.template_id, name: row.name, source: row.source,
    cr: row.cr, type: row.type, size: row.size, data
  } });
});

// Save the posted stat block as a new custom template (from "Save as Template" on a sheet).
app.post('/api/monster-templates', dmOnly, (req, res) => {
  const name = String((req.body && req.body.name) || '').trim();
  if (!name) return res.status(400).json({ error: 'A template needs a name' });
  const data = (req.body && req.body.data) || {};
  // Custom templates are keyed by name; saving the same name again updates it in place
  // rather than silently creating a near-duplicate the DM has to tell apart.
  const id = 'custom_' + slug(name);
  dbWrite(
    'INSERT OR REPLACE INTO monster_templates (template_id, name, source, cr, type, size, data, created) VALUES (?,?,?,?,?,?,?,?)',
    [id, name, 'custom', String(data.cr ?? ''), data.type || '', data.size || '', JSON.stringify(data), Date.now()]
  );
  flush();
  res.json({ ok: true, templateId: id });
});

app.delete('/api/monster-templates/:id', dmOnly, (req, res) => {
  dbWrite('DELETE FROM monster_templates WHERE template_id = ?', [slug(req.params.id)]);
  flush();
  res.json({ ok: true });
});

// Spawn a monster sheet from a template. Returns the new sheet's npcId so the client can
// open it. The sheet is created with the Monster tab explicitly ON.
app.post('/api/monster-templates/:id/spawn', dmOnly, (req, res) => {
  const row = dbGetOne('SELECT * FROM monster_templates WHERE template_id = ?', [slug(req.params.id)]);
  if (!row) return res.status(404).json({ error: 'No such template' });
  const data = safeJson(row.data, {});
  const wanted = String((req.body && req.body.name) || row.name || 'Monster').trim();
  // Never overwrite an existing sheet: find the first free slug (wolf, wolf_2, wolf_3…).
  let npcId = slug(wanted), n = 1;
  while (dbGetOne('SELECT npc_id FROM npc_sheets WHERE npc_id = ?', [npcId])) {
    n++; npcId = slug(wanted) + '_' + n;
  }
  const displayName = n === 1 ? wanted : `${wanted} ${n}`;
  saveNpcSheet(npcId, {
    name: displayName,
    type: 'monster',
    // The template's portrait becomes this monster's starting portrait. It is a
    // COPY of the path, not a link, so changing either one later leaves the other
    // alone — the DM can give this individual its own art.
    image: data.image || monsterArtFor(row.name, row.template_id) || null,
    location: String((req.body && req.body.location) || ''),
    premises: '',
    inParty: false,
    charData: {},
    monsterData: { ...data, name: displayName },
    hasMonsterSection: true,
    // Spawned from a template: a stat block, not a person. No character sheet
    // until the DM presses "Make it an NPC" on the sheet.
    hasCharSection: false,
    // A spawned copy is disposable: it exists to be dropped on a map and fought.
    // Once its last token is gone the cleaner removes it. The template it came from
    // is untouched, so "Wolf" stays available to spawn again forever. The DM can
    // promote an individual to permanent from the sheet.
    undeletable: false,
    notes: [],
    playerNotes: [],
  });
  broadcastNpc({ type: 'sheetUpdate', npcId, sheet: loadNpcSheet(npcId) });
  // The caller is about to save a pool token for this sheet, and that POST runs a sweep.
  markRecentSpawn(npcId);
  res.json({ ok: true, npcId, name: displayName });
});

// Spawn a GROUP: one sheet holding the shared stat block, plus `count` lightweight members.
// Each member rolls its own HP (from the template's hit dice when parseable) and its own
// initiative. The group lives on the sheet as monsterData.__group__ so it travels with the
// sheet; the combat tracker gets a single entry carrying the members.
app.post('/api/monster-templates/:id/spawn-group', dmOnly, (req, res) => {
  const row = dbGetOne('SELECT * FROM monster_templates WHERE template_id = ?', [slug(req.params.id)]);
  if (!row) return res.status(404).json({ error: 'No such template' });
  const data  = safeJson(row.data, {});
  const count = Math.max(2, Math.min(60, parseInt((req.body && req.body.count), 10) || 2));
  const base  = String((req.body && req.body.name) || row.name || 'Monster').trim();

  let npcId = slug(base), n = 1;
  while (dbGetOne('SELECT npc_id FROM npc_sheets WHERE npc_id = ?', [npcId])) { n++; npcId = slug(base) + '_' + n; }

  const members = [];
  for (let i = 1; i <= count; i++) {
    const hp = rollMonsterHp(data.hp);
    members.push({
      id: 'm' + i, name: `${base} ${i}`,
      hp: hp.value, hpMax: hp.value, init: null,
      ac: String(data.ac || ''), conditions: [], splitNpcId: ''
    });
  }
  saveNpcSheet(npcId, {
    name: `${base} (group of ${count})`,
    type: 'monster',
    // Template art (or a matching file in npcs/monsters/) becomes the pack's
    // default. It is a copy of the path, so members can be given their own.
    image: data.image || monsterArtFor(row.name, row.template_id) || null,
    location: String((req.body && req.body.location) || ''),
    premises: '', inParty: false,
    charData: {},
    monsterData: { ...data, name: base, __group__: { base, count, members } },
    hasMonsterSection: true,
    // Spawned from a template: a stat block, not a person. No character sheet
    // until the DM presses "Make it an NPC" on the sheet.
    hasCharSection: false,
    undeletable: false,   // spawned pack — swept once its tokens are gone
    notes: [], playerNotes: [],
  });
  broadcastNpc({ type: 'sheetUpdate', npcId, sheet: loadNpcSheet(npcId) });
  markRecentSpawn(npcId);
  res.json({ ok: true, npcId, name: base, count, members });
});

// Roll HP from an SRD hp string like "11 (2d8 + 2)". Falls back to the flat average shown
// before the parenthesis, then to null, so a template with an odd format still spawns.
function rollMonsterHp(hpStr) {
  const s = String(hpStr || '');
  const dice = s.match(/(\d+)d(\d+)\s*([+-]\s*\d+)?/);
  if (dice) {
    const num = parseInt(dice[1], 10), face = parseInt(dice[2], 10);
    const mod = dice[3] ? parseInt(dice[3].replace(/\s+/g, ''), 10) : 0;
    let total = mod;
    for (let i = 0; i < num; i++) total += 1 + Math.floor(Math.random() * face);
    return { value: Math.max(1, total) };
  }
  const flat = s.match(/^\s*(\d+)/);
  return { value: flat ? parseInt(flat[1], 10) : null };
}

// Promote one group member to a full, standalone NPC sheet ("split"). The new sheet copies
// the group's stat block and the member's current HP; the member keeps a splitNpcId pointer
// so the group knows it has left the pack.
app.post('/api/combat/group/:npcId/split', dmOnly, (req, res) => {
  const groupNpcId = slug(req.params.npcId);
  const memberId   = String((req.body && req.body.memberId) || '');
  const gi = combatState.combatants.findIndex(c => slug(c.npcId) === groupNpcId && c.isGroup);
  if (gi < 0) return res.status(404).json({ error: 'No such group in combat' });
  const group  = combatState.combatants[gi];
  const member = (group.members || []).find(m => m.id === memberId);
  if (!member) return res.status(404).json({ error: 'No such member' });
  if (member.splitNpcId) return res.json({ ok: true, npcId: member.splitNpcId, already: true });

  // The shared stat block lives on the group's sheet.
  const groupSheet = loadNpcSheet(groupNpcId);
  const md = (groupSheet && groupSheet.monsterData) || {};
  const { __group__, ...statBlock } = md;

  let newId = slug(member.name), k = 1;
  while (dbGetOne('SELECT npc_id FROM npc_sheets WHERE npc_id = ?', [newId])) { k++; newId = slug(member.name) + '_' + k; }

  saveNpcSheet(newId, {
    name: member.name,
    type: 'monster',
    image: (groupSheet && groupSheet.image) || null,   // inherit the pack's art
    location: (groupSheet && groupSheet.location) || '',
    premises: (groupSheet && groupSheet.premises) || '',
    inParty: false,
    charData: {},
    monsterData: { ...statBlock, name: member.name, hp: String(member.hpMax ?? statBlock.hp ?? '') },
    hasMonsterSection: true,
    // Spawned from a template: a stat block, not a person. No character sheet
    // until the DM presses "Make it an NPC" on the sheet.
    hasCharSection: false,
    undeletable: false,   // split off a spawned pack — still disposable
    notes: [], playerNotes: [],
  });
  // Read the pack's score BEFORE marking the member as split: groupInitiative() ignores
  // split-off members, so afterwards it returns the pack's NEW average, not the one this
  // monster was acting on.
  const groupInit = groupInitiative(group);
  member.splitNpcId = newId;

  // The split member becomes its own combatant, keeping its HP and conditions. It takes
  // the GROUP's initiative, not its own member roll: it was acting on the pack's turn a
  // moment ago and splitting shouldn't move it elsewhere in the order.
  combatState.combatants.push(sanitizeCombatant({
    npcId: newId, name: member.name,
    init: (groupInit === null || groupInit === undefined) ? member.init : groupInit,
    hp: member.hp, hpMax: member.hpMax, isPlayer: false,
    // Same stat block as the pack it left, so it keeps the member's ac.
    ac: member.ac || md.ac,
    conditions: member.conditions, attacks: []
  }));
  reorderCombat();
  persistCombat();
  broadcastCombat();
  broadcastNpc({ type: 'sheetUpdate', npcId: newId, sheet: loadNpcSheet(newId) });
  markRecentSpawn(newId);
  res.json({ ok: true, npcId: newId });
});

// Split a PACK IN TWO: move `count` members out of one group into a brand-new group
// sheet. Unlike /split (which promotes ONE member to a standalone monster), this keeps
// the leavers together as a second pack. The members carry their CURRENT hp across, so
// total HP is conserved — the original pack simply has that much less.
app.post('/api/combat/group/:npcId/split-group', dmOnly, (req, res) => {
  const groupNpcId = slug(req.params.npcId);
  const gi = combatState.combatants.findIndex(c => slug(c.npcId) === groupNpcId && c.isGroup);
  if (gi < 0) return res.status(404).json({ error: 'No such group in combat' });
  const group = combatState.combatants[gi];

  const inPack = (group.members || []).filter(m => !m.splitNpcId);
  const want = parseInt((req.body && req.body.count), 10);
  // At least one must stay behind, so a "split" always leaves two packs.
  if (!want || want < 1 || want >= inPack.length) {
    return res.status(400).json({ error: `Choose between 1 and ${inPack.length - 1}` });
  }

  const groupSheet = loadNpcSheet(groupNpcId);
  const md = (groupSheet && groupSheet.monsterData) || {};
  const { __group__, ...statBlock } = md;
  const base = (__group__ && __group__.base) || md.name || group.name || 'Monster';

  // Healthiest first, matching the single split: the DM is peeling off a fighting force.
  const leaving = inPack.slice().sort((a, b) => (b.hp ?? 0) - (a.hp ?? 0)).slice(0, want);
  const leavingIds = new Set(leaving.map(m => m.id));

  let newId = slug(base) + '_split', k = 1;
  while (dbGetOne('SELECT npc_id FROM npc_sheets WHERE npc_id = ?', [newId])) { k++; newId = slug(base) + '_split_' + k; }

  // Renumber into the new pack (m1..mN) while keeping each member's own hp/init.
  const newMembers = leaving.map((m, i) => ({
    id: 'm' + (i + 1), name: `${base} ${i + 1}`,
    hp: m.hp, hpMax: m.hpMax, init: m.init,
    ac: m.ac || String(statBlock.ac || ''), conditions: (m.conditions || []).slice(), splitNpcId: ''
  }));

  saveNpcSheet(newId, {
    name: `${base} (group of ${newMembers.length})`,
    type: 'monster',
    image: (groupSheet && groupSheet.image) || null,
    location: (groupSheet && groupSheet.location) || '',
    premises: (groupSheet && groupSheet.premises) || '',
    inParty: false,
    charData: {},
    monsterData: { ...statBlock, name: base, __group__: { base, count: newMembers.length, members: newMembers } },
    hasMonsterSection: true,
    // Spawned from a template: a stat block, not a person. No character sheet
    // until the DM presses "Make it an NPC" on the sheet.
    hasCharSection: false,
    undeletable: false,   // split off a spawned pack — still disposable
    notes: [], playerNotes: [],
  });

  // The new pack acts on the ORIGINAL pack's turn, for the same reason a single split
  // does — read before the leavers are removed, or the average shifts under us.
  const groupInit = groupInitiative(group);
  group.members = (group.members || []).filter(m => !leavingIds.has(m.id));
  const stayed = group.members.filter(m => !m.splitNpcId).length;
  group.name = String(group.name || base).replace(/\s*×\d+$/, '') + ' ×' + stayed;

  combatState.combatants.push(sanitizeCombatant({
    npcId: newId, name: `${base} ×${newMembers.length}`,
    init: (groupInit === null || groupInit === undefined) ? null : groupInit,
    hp: null, hpMax: null, isPlayer: false, conditions: [], attacks: [],
    ac: String(statBlock.ac || ''),   // same stat block as the pack it left
    isGroup: true, expanded: false, members: newMembers
  }));

  // Keep the ORIGINAL sheet's stored pack in step with the tracker.
  if (groupSheet && groupSheet.monsterData && groupSheet.monsterData.__group__) {
    groupSheet.monsterData.__group__.members = group.members;
    groupSheet.monsterData.__group__.count = stayed;
    saveNpcSheet(groupNpcId, groupSheet);
    broadcastNpc({ type: 'sheetUpdate', npcId: groupNpcId, sheet: loadNpcSheet(groupNpcId) });
  }

  reorderCombat();
  persistCombat();
  broadcastCombat();
  broadcastNpc({ type: 'sheetUpdate', npcId: newId, sheet: loadNpcSheet(newId) });
  markRecentSpawn(newId);
  res.json({ ok: true, npcId: newId, name: base, count: newMembers.length, remaining: stayed });
});

// Export the BOOK monsters as a standalone file for the offline corrections editor
// (the "db checker" tool alongside this file). Its exports are book content: they are
// gitignored there and must never be copied into showcase/.
// SRD templates are deliberately excluded: they came from published data and are already
// correct, so there is nothing for a player to fix — and they must not be round-tripped
// back in. Custom templates are excluded too; they're the DM's own work.
app.get('/api/monster-templates/export-book', dmOnly, (req, res) => {
  const rows = dbGetAll("SELECT template_id, name, cr, type, size, data FROM monster_templates WHERE source = 'book' ORDER BY name");
  // Also drop any book monster the SRD already covers. Those get replaced by their
  // published version at seed time, so correcting them by hand is wasted work.
  const srdNames = new Set(
    dbGetAll("SELECT name FROM monster_templates WHERE source = 'srd'")
      .map(r => String(r.name || '').trim().toLowerCase())
  );
  const wanted = rows.filter(r => !srdNames.has(String(r.name || '').trim().toLowerCase()));
  res.json({
    kind: 'adamat-monster-corrections',
    version: 1,
    exported: Date.now(),
    // Only the fields a corrector needs. Portraits are left out: they'd bloat the file
    // and aren't what anyone is proofreading.
    monsters: wanted.map(r => {
      const d = safeJson(r.data, {});
      const { image, ...rest } = d;
      return { templateId: r.template_id, name: r.name, data: rest };
    })
  });
});

// Current player-visible notes and DM portrait index  used by map tool on load
app.get('/api/player-npc-notes', (req, res) => {
  res.json({ isDM: isDM(req), npcPlayerNotes: getAllPlayerNotes(), npcImages: getAllNpcImages() });
});

// SSE stream for NPC tool  DM only; contains full unredacted sheet data
// The DM sees every character's live changes; a player sees live changes only for the
// character assigned to them. Each connection is tagged with its identity so broadcastNpc
// can filter. (dmOrPlayer: unassigned players connect but simply receive nothing character-specific.)
app.get('/api/npc-events', dmOrPlayer, (req, res) => {
  initSse(res);
  const entry = { res, pid: isDM(req) ? '' : ((currentPlayer(req) || {}).pid || '') };
  npcSseClients.add(entry);
  // This route can't use subscribeSse() (it stores an {res,pid} entry, not a bare
  // res), so it repeats the same two behaviours: replay what the client missed,
  // and heartbeat as a real `data:` event that fires the client-side watchdog.
  // No scope: the NPC tool is not town-specific, so it replays the global log
  // only — which is exactly what broadcastNpc/broadcastEverywhere write to.
  replayMissed(req, res, GLOBAL_SCOPE);
  const hb = setInterval(() => {
    try { res.write(`data: ${JSON.stringify({ type: 'ping', t: Date.now() })}\n\n`); } catch (e) {}
  }, 20000);
  req.on('close', () => { clearInterval(hb); npcSseClients.delete(entry); });
});

//  EQUIPMENT 
// Grouped { weapons, armor, utility }  consumed by the NPC tool autocomplete
// (public read) and the database tool. Writes are DM only.
app.get('/api/equipment', (req, res) => {
  const rows = dbGetAll('SELECT category, data FROM equipment ORDER BY category, sort_order, id');
  const out = { weapons: [], armor: [], utility: [] };
  rows.forEach(r => {
    const item = safeJson(r.data, null);
    if (item && out[r.category]) out[r.category].push(item);
  });
  res.json(out);
});

// Replace the entire equipment set in one shot (matches the tool's edit-all-then-save model).
app.post('/api/equipment', dmOnly, (req, res) => {
  const body = req.body || {};
  const cats = ['weapons', 'armor', 'utility'];
  if (!cats.every(c => Array.isArray(body[c]))) {
    return res.status(400).json({ error: 'weapons/armor/utility arrays required' });
  }
  dbWrite('DELETE FROM equipment');
  cats.forEach(cat => body[cat].forEach((item, i) => dbWrite(EQUIPMENT_INSERT, [cat, i, JSON.stringify(item)])));
  flush();
  res.json({ ok: true });
});

// Reset equipment to the built-in defaults.
app.post('/api/equipment/reset', dmOnly, (req, res) => {
  dbWrite('DELETE FROM equipment');
  seedEquipment();
  flush();
  res.json({ ok: true });
});

//  GENERIC DATABASE ADMIN (DM only) 
// A raw table browser/editor over every user table in map_data.db. Table and
// column names are validated against the live schema (never interpolated from
// unchecked input), so only real identifiers reach a SQL string.
function dbUserTables() {
  return dbGetAll(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
  ).map(r => r.name);
}
function dbTableColumns(table) {
  return dbGetAll(`PRAGMA table_info("${table}")`).map(c => ({
    name: c.name, type: c.type, pk: !!c.pk, notnull: !!c.notnull, dflt: c.dflt_value
  }));
}
function resolveTable(req, res) {
  const t = req.params.table;
  if (!dbUserTables().includes(t)) { res.status(404).json({ error: 'Unknown table' }); return null; }
  return t;
}
function normalizeCell(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'object')  return JSON.stringify(v);
  if (typeof v === 'boolean') return v ? 1 : 0;
  return v;
}

app.get('/api/db/tables', dmOnly, (req, res) => {
  const tables = dbUserTables().map(name => {
    const cnt = dbGetOne(`SELECT COUNT(*) AS n FROM "${name}"`, []);
    return { name, columns: dbTableColumns(name), rowCount: cnt ? cnt.n : 0 };
  });
  res.json({ tables });
});

app.get('/api/db/table/:table', dmOnly, (req, res) => {
  const t = resolveTable(req, res); if (!t) return;
  const columns = dbTableColumns(t);
  res.json({
    table: t,
    columns,
    primaryKeys: columns.filter(c => c.pk).map(c => c.name),
    rows: dbGetAll(`SELECT * FROM "${t}"`)
  });
});

// Insert-or-replace a row (keyed by primary key). Omit an AUTOINCREMENT id to insert new.
app.post('/api/db/table/:table/upsert', dmOnly, (req, res) => {
  const t = resolveTable(req, res); if (!t) return;
  const colNames = dbTableColumns(t).map(c => c.name);
  const row = req.body && req.body.row;
  if (!row || typeof row !== 'object') return res.status(400).json({ error: 'row required' });
  const keys = Object.keys(row).filter(k => colNames.includes(k) && row[k] !== undefined);
  if (!keys.length) return res.status(400).json({ error: 'no valid columns supplied' });
  const sql = `INSERT OR REPLACE INTO "${t}" (${keys.map(k => `"${k}"`).join(',')}) `
            + `VALUES (${keys.map(() => '?').join(',')})`;
  try {
    dbWrite(sql, keys.map(k => normalizeCell(row[k])));
    flush();
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: String(e.message || e) }); }
});

// Delete a row by its primary-key column values.
app.post('/api/db/table/:table/delete', dmOnly, (req, res) => {
  const t = resolveTable(req, res); if (!t) return;
  const cols = dbTableColumns(t);
  const pks  = cols.filter(c => c.pk).map(c => c.name);
  const key  = req.body && req.body.key;
  if (!key || typeof key !== 'object') return res.status(400).json({ error: 'key required' });
  const whereCols = (pks.length ? pks : cols.map(c => c.name)).filter(c => key[c] !== undefined);
  if (!whereCols.length) return res.status(400).json({ error: 'no key columns supplied' });
  const where = whereCols.map(c => `"${c}" = ?`).join(' AND ');
  try {
    dbWrite(`DELETE FROM "${t}" WHERE ${where}`, whereCols.map(c => normalizeCell(key[c])));
    flush();
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: String(e.message || e) }); }
});

//  SHARED DICE ROLL LOG 
// A small in-memory ring buffer of recent rolls, streamed over SSE so the dice
// log panel shows the same history live in every open tool (NPC + map tools).
const rollLog = [];            // newest last — the in-memory view served to panels
const ROLL_LOG_MAX = 200;      // how many the panels get; the DB keeps the full 2 weeks
const ROLL_RETENTION_DAYS = 14;
let _rollSeq = 0;
// The DM's "clear" button empties the log for everyone. It is a MARK, not a delete:
// every read starts after this time, and the rows themselves stay in the table until
// the normal 2-week prune — so a mis-click can still be recovered from the DB.
// Kept in kv_state so a restart doesn't bring the cleared rolls back.
let rollClearedAt = 0;

// Drop anything older than the retention window. Called on startup and after each new
// roll, so the table can't grow without bound across a long campaign.
function pruneRollLog() {
  const cutoff = Date.now() - ROLL_RETENTION_DAYS * 86400000;
  try { dbWrite('DELETE FROM roll_log WHERE ts < ?', [cutoff]); } catch (e) {}
  return cutoff;
}

// Restore the log from the DB at boot so a restart doesn't wipe the history.
// Only the most recent ROLL_LOG_MAX are held in memory; older-but-still-retained
// rolls stay in the table and are reachable through /api/rolls?all=1.
function loadRollLog() {
  const cutoff = pruneRollLog();
  rollClearedAt = Number(kvGet('roll_log_cleared_at', 0)) || 0;
  try {
    const rows = dbGetAll(
      'SELECT * FROM roll_log WHERE ts >= ? ORDER BY ts DESC LIMIT ?',
      [rollReadFrom(cutoff), ROLL_LOG_MAX]
    );
    rollLog.length = 0;
    // Stored newest-first; the buffer is oldest-first, so reverse.
    rows.reverse().forEach(r => rollLog.push(rollRowToEntry(r)));
  } catch (e) { console.error('[rolls] could not restore log:', e.message); }
}

// The oldest ts a panel may see: inside the retention window AND after the last clear.
function rollReadFrom(cutoff) { return Math.max(cutoff, rollClearedAt + 1); }

// One roll_log row → the entry shape the panels render.
function rollRowToEntry(r) {
  return {
    id: r.id, ts: r.ts, who: r.who, action: r.action, mode: r.mode,
    // total is stored as TEXT to survive non-numeric rolls; restore numbers as numbers.
    total: (r.total !== '' && !isNaN(Number(r.total))) ? Number(r.total) : r.total,
    detail: r.detail, extra: r.extra, hidden: !!r.hidden,
    ping: r.ping || null, meta: r.meta ? safeJson(r.meta, null) : null,
  };
}

function broadcastRoll(entry) {
  // The roll log rides the main per-tab streams (no separate roll SSE connection).
  // A HIDDEN roll goes to DM streams only, so players never receive it over SSE.
  if (entry.hidden) broadcastDMs({ type: 'dr-roll', entry });
  else              broadcastEverywhere({ type: 'dr-roll', entry });
}

// History (oldest→newest is fine; the panel prepends). DM sees everything; players
// never receive hidden rolls (they're stripped from the history for non-DM requests).
app.get('/api/rolls', (req, res) => {
  const dm = isDM(req);
  // ?all=1 reads the full retained window (2 weeks) straight from the DB rather than
  // the in-memory tail, for scrolling back through older rolls.
  if (req.query.all) {
    const cutoff = Date.now() - ROLL_RETENTION_DAYS * 86400000;
    const rows = dbGetAll('SELECT * FROM roll_log WHERE ts >= ? ORDER BY ts ASC', [rollReadFrom(cutoff)]);
    const all = rows.map(rollRowToEntry);
    return res.json({ rolls: dm ? all : all.filter(e => !e.hidden), retentionDays: ROLL_RETENTION_DAYS, clearedAt: rollClearedAt });
  }
  // clearedAt rides every response so a tab that missed the live 'dr-clear' event
  // (dropped stream, tab asleep) still empties its list on the next poll.
  res.json({ rolls: dm ? rollLog : rollLog.filter(e => !e.hidden), retentionDays: ROLL_RETENTION_DAYS, clearedAt: rollClearedAt });
});

// DM only: empty the roll log for everyone. Every open panel hears 'dr-clear' and
// drops what it shows; the "older rolls" button can't reach past the mark either.
app.post('/api/rolls/clear', dmOnly, (req, res) => {
  rollClearedAt = Date.now();
  kvSet('roll_log_cleared_at', rollClearedAt);
  rollLog.length = 0;
  broadcastEverywhere({ type: 'dr-clear', clearedAt: rollClearedAt });
  res.json({ ok: true, clearedAt: rollClearedAt });
});

// Record a completed roll and fan it out. DM or a player may roll; a hidden roll
// (b.hidden) is visible to the DM only. Only the DM may hide a roll — a player can't
// secretly roll, so a player's hidden flag is ignored.
// A ping is "<town>|<mapIndex>|<q>|<r>". Rejected outright rather than repaired if
// it is malformed: a half-parsed ping would pan someone to the wrong place, which is
// worse than no button at all.
function sanitizePing(v) {
  if (v == null || v === '') return null;
  const parts = String(v).split('|');
  if (parts.length !== 4) return null;
  const town = slug(parts[0]).slice(0, 60);
  const mi   = parseInt(parts[1], 10);
  const q    = parseInt(parts[2], 10);
  const r    = parseInt(parts[3], 10);
  if (!town || ![mi, q, r].every(Number.isFinite)) return null;
  if (mi < 0 || mi > 99 || Math.abs(q) > 999 || Math.abs(r) > 999) return null;
  return [town, mi, q, r].join('|');
}

// The Metamagic banner on a spell roll: { name, pts, effect } as short plain text.
function sanitizeMetamagic(v) {
  if (!v || typeof v !== 'object') return null;
  const name = String(v.name || '').trim().slice(0, 40);
  if (!name) return null;
  const pts = parseInt(v.pts, 10);
  return { name, pts: Number.isFinite(pts) ? Math.max(0, Math.min(20, pts)) : null, effect: String(v.effect || '').slice(0, 200) };
}

app.post('/api/roll', dmOrPlayer, (req, res) => {
  const b = req.body || {};
  const entry = {
    id:     Date.now() + '-' + (++_rollSeq),
    ts:     Date.now(),
    who:    String(b.who || 'Someone').slice(0, 80),
    action: String(b.action || 'Roll').slice(0, 120),
    mode:   (b.mode === 'adv' || b.mode === 'disadv') ? b.mode : 'normal',
    total:  b.total,
    detail: String(b.detail == null ? '' : b.detail).slice(0, 200),
    extra:  b.extra == null ? null : String(b.extra).slice(0, 200),
    hidden: !!b.hidden && isDM(req),
    // A map ping rides along as structured coords rather than text, so the roll
    // panel can offer a "pan here" button. Stored as "town|mapIndex|q|r" — the
    // map matters as much as the cell, since a ping on an extra map must not
    // scroll the town map to those coordinates.
    ping:   sanitizePing(b.ping),
  };
  // A client can't attach meta: it carries server-made follow-up buttons (Wild Magic),
  // and those must only ever come from the server. The one thing a sheet may add is a
  // Metamagic note — reduced here to plain name / points / effect text.
  const mm = sanitizeMetamagic(b.mm);
  if (mm) entry.meta = { mm };
  recordRoll(entry);
  res.json({ ok: true, entry });
});

// Persist one entry and fan it out. Shared by /api/roll and the entries the server
// writes itself (Wild Magic results, Bardic Inspiration, Song of Rest).
// Persist before broadcasting, so a roll that reached a panel is always in the DB.
function recordRoll(entry) {
  entry.id   = entry.id || (Date.now() + '-' + (++_rollSeq));
  entry.ts   = entry.ts || Date.now();
  // A roll landing in the same millisecond as a clear would sit ON the mark and be
  // hidden as if it were cleared; nudge it just past.
  if (entry.ts <= rollClearedAt) entry.ts = rollClearedAt + 1;
  entry.mode = entry.mode || 'normal';
  rollLog.push(entry);
  if (rollLog.length > ROLL_LOG_MAX) rollLog.shift();
  try {
    dbWrite(
      'INSERT OR REPLACE INTO roll_log (id,ts,who,action,mode,total,detail,extra,hidden,ping,meta) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      [entry.id, entry.ts, entry.who, entry.action, entry.mode,
       entry.total == null ? '' : String(entry.total), entry.detail || '', entry.extra == null ? null : entry.extra,
       entry.hidden ? 1 : 0, entry.ping || null, entry.meta ? JSON.stringify(entry.meta) : null]
    );
    flush();
    if (Math.random() < 0.02) pruneRollLog();   // amortised cleanup; no timer needed
  } catch (e) { console.error('[rolls] save failed:', e.message); }
  broadcastRoll(entry);
  return entry;
}

// Replace an existing entry's meta (e.g. retire a "roll the subtable" button once it
// has been pressed) and tell every panel to redraw that one entry.
function updateRollMeta(id, meta) {
  try { dbWrite('UPDATE roll_log SET meta = ? WHERE id = ?', [JSON.stringify(meta), id]); flush(); }
  catch (e) { console.error('[rolls] meta update failed:', e.message); }
  let entry = rollLog.find(x => x.id === id);
  if (!entry) { const row = dbGetOne('SELECT * FROM roll_log WHERE id = ?', [id]); entry = row ? rollRowToEntry(row) : null; }
  // A cleared entry stays cleared: redrawing it would put it back at the top of every log.
  if (!entry || entry.ts <= rollClearedAt) return;
  entry.meta = meta;
  if (entry.hidden) broadcastDMs({ type: 'dr-roll-update', entry });
  else              broadcastEverywhere({ type: 'dr-roll-update', entry });
}

// ─── WILD MAGIC SURGES ───────────────────────────────────────────────────────
// The DM's homebrew surge table is SECRET. It is parsed and rolled here, from the
// .md the DM edits (see wild-magic.js), and a result reaches the table only once
// the DM has approved the roll:
//   1. A player presses "Wild Magic" on a Wild Magic sorcerer's sheet → a REQUEST.
//      Only the DM's streams hear about it; nothing reaches the roll log yet.
//   2. The DM approves (or declines) it in the dice panel. Approval rolls the main
//      table and posts the result to everyone.
//   3. A result that points at a subtable carries a "roll it" button for the player
//      who asked (and the DM). One approval covers the whole chain; each step can be
//      pressed exactly once, so the button can't be used to page through the table.
// The DM's own presses skip step 1 — the DM is the one who would approve them.
// Optional in this public build: without the module (or without a table file) every
// Wild Magic endpoint answers 503 and the rest of the server runs as usual.
let WildMagic;
try { WildMagic = require('./wild-magic'); } catch (_) { WildMagic = { load: () => null }; }
const WILD_MAGIC_FILE = process.env.CAMPAIGN_WILD_MAGIC_FILE || path.join(__dirname, 'wild_magic_table.md');
const WM_DENY_COOLDOWN_MS = 15000;      // after a "no", that sheet waits this long before asking again
const WM_KEEP_MS = 7 * 86400000;        // chains (and their buttons) expire after a week

function wmLoadState() {
  const s = kvGet('wild_magic', null) || {};
  return { requests: s.requests || {}, chains: s.chains || {}, cooldown: s.cooldown || {} };
}
function wmSaveState(s) {
  const now = Date.now(), cutoff = now - WM_KEEP_MS;
  for (const k of Object.keys(s.chains))   if ((s.chains[k].ts || 0) < cutoff) delete s.chains[k];
  for (const k of Object.keys(s.requests)) if ((s.requests[k].ts || 0) < cutoff) delete s.requests[k];
  for (const k of Object.keys(s.cooldown)) if (s.cooldown[k] < now - WM_DENY_COOLDOWN_MS) delete s.cooldown[k];
  kvSet('wild_magic', s);
}
function wmId(prefix) { return prefix + '_' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex'); }

// Levels in a class, read from the sheet's "Sorcerer 5 / Bard 2" string.
function classLevelOf(sheet, cls) {
  const m = String(((sheet && sheet.charData) || {}).classLevel || '').match(new RegExp('\\b' + cls + '\\s*(\\d+)', 'i'));
  return m ? parseInt(m[1], 10) : 0;
}
// Wild Magic sorcerer level of a sheet (0 when it isn't one).
function wildMagicLevel(sheet) {
  const sub = String((((sheet && sheet.charData) || {}).subclasses || {}).sorcerer || '');
  return /wild/i.test(sub) ? classLevelOf(sheet, 'sorcerer') : 0;
}

// Tell the people a request concerns — every DM, and the player who asked — that
// the Wild Magic state changed. The payload never carries table text: clients
// re-read /api/wild-magic/state, which is audience-filtered.
function wmNotify(pid, extra) {
  const data = Object.assign({ type: 'wm-state' }, extra || {});
  broadcastDMs(data);
  broadcastToPlayer(pid, data);
}

// What a client may see: the DM sees every open request and every pending Controlled
// Chaos choice; a player sees only their own.
function wmVisibleState(req) {
  const s = wmLoadState();
  const dm = isDM(req);
  const pid = dm ? '' : ((currentPlayer(req) || {}).pid || '');
  const requests = Object.values(s.requests).filter(r => dm || r.pid === pid)
    .map(r => ({ id: r.id, npcId: r.npcId, who: r.who, ts: r.ts }));
  const choices = Object.values(s.chains).filter(c => c.choice && (dm || c.pid === pid))
    .map(c => ({ chain: c.id, npcId: c.npcId, who: c.who,
                 options: c.choice.map(o => ({ n: o.n, die: o.die, text: o.text })) }));
  return { requests, choices, tableReady: !!WildMagic.load(WILD_MAGIC_FILE) };
}

// Post a main-table result and remember where the chain goes next.
function wmPublishMain(chain, r) {
  chain.next = r.next ? Object.assign({ done: false }, r.next) : null;
  const entry = recordRoll({
    who: chain.who, action: 'Wild Magic Surge',
    total: r.n, detail: 'd' + r.die + '[' + r.n + ']', extra: r.text,
    meta: { wm: { chain: chain.id, npcId: chain.npcId, step: 0, next: chain.next } },
  });
  chain.entryId = entry.id;
  // Tides of Chaos comes back whenever a surge happens. wmSurgeAt is server-owned
  // (a sheet save carries it forward), so no client holding an old copy can undo it.
  const sheet = loadNpcSheet(chain.npcId);
  if (sheet) {
    sheet.charData = sheet.charData || {};
    sheet.charData.wmSurgeAt = Date.now();
    saveNpcSheet(chain.npcId, sheet);
    broadcastNpc({ type: 'sheetUpdate', npcId: chain.npcId, sheet: loadNpcSheet(chain.npcId) });
  }
}

// Start a surge for an approved request (or for the DM's own press).
function wmBegin(s, { npcId, who, pid }) {
  const table = WildMagic.load(WILD_MAGIC_FILE);
  if (!table) return { error: 'The Wild Magic table file is missing.' };
  const chain = { id: wmId('wmc'), npcId, who, pid: pid || '', ts: Date.now(), step: 0, next: null };
  s.chains[chain.id] = chain;
  // Controlled Chaos (Wild Magic 14): roll twice and the sorcerer picks one. Both
  // options go only to that player and the DM; nothing is public until the pick.
  if (wildMagicLevel(loadNpcSheet(npcId)) >= 14) {
    chain.choice = [WildMagic.rollMain(table), WildMagic.rollMain(table)];
    return { chain: chain.id, choice: true };
  }
  wmPublishMain(chain, WildMagic.rollMain(table));
  return { chain: chain.id };
}

app.get('/api/wild-magic/state', dmOrPlayer, (req, res) => res.json(wmVisibleState(req)));

// Ask for a surge. A player's request waits for the DM; the DM's own press rolls now.
app.post('/api/wild-magic/request', dmOrPlayer, (req, res) => {
  const npcId = slug((req.body || {}).npcId || '');
  if (!npcId || !canEditCharacter(req, npcId)) return res.status(403).json({ error: 'forbidden' });
  const sheet = loadNpcSheet(npcId);
  if (!sheet) return res.status(404).json({ error: 'No such sheet' });
  if (!WildMagic.load(WILD_MAGIC_FILE)) return res.status(503).json({ error: 'The Wild Magic table file is missing.' });
  const s = wmLoadState();
  const who = sheet.name || npcId;
  if (isDM(req)) {
    const out = wmBegin(s, { npcId, who, pid: '' });
    wmSaveState(s);
    if (out.choice) wmNotify('');
    return res.json(Object.assign({ ok: true, approved: true }, out));
  }
  const pid = (currentPlayer(req) || {}).pid || '';
  // One open request per sheet: pressing again only re-shows the wait, so the button
  // can't queue up a pile of prompts for the DM.
  const open = Object.values(s.requests).find(r => r.npcId === npcId);
  if (open) return res.json({ ok: true, pending: true, id: open.id });
  if (s.cooldown[npcId] && Date.now() - s.cooldown[npcId] < WM_DENY_COOLDOWN_MS)
    return res.status(429).json({ error: 'The DM just declined — wait a moment before asking again.' });
  const r = { id: wmId('wmr'), npcId, who, pid, ts: Date.now() };
  s.requests[r.id] = r;
  wmSaveState(s);
  wmNotify(pid, { asked: { id: r.id, who } });
  res.json({ ok: true, pending: true, id: r.id });
});

// The DM's decision on a pending request.
app.post('/api/wild-magic/:id/decide', dmOnly, (req, res) => {
  const s = wmLoadState();
  const r = s.requests[String(req.params.id)];
  if (!r) return res.status(404).json({ error: 'That request is gone (already decided?)' });
  delete s.requests[r.id];
  const approve = !!(req.body || {}).approve;
  const out = approve ? wmBegin(s, r) : {};
  if (!approve) s.cooldown[r.npcId] = Date.now();
  wmSaveState(s);
  wmNotify(r.pid, { decided: { id: r.id, npcId: r.npcId, approved: approve, who: r.who } });
  res.json(Object.assign({ ok: true, approved: approve }, out));
});

// Controlled Chaos: the sorcerer (or the DM) picks one of the two rolls.
app.post('/api/wild-magic/chain/:chain/choose', dmOrPlayer, (req, res) => {
  const s = wmLoadState();
  const c = s.chains[String(req.params.chain)];
  if (!c || !c.choice) return res.status(404).json({ error: 'Nothing to choose' });
  if (!canEditCharacter(req, c.npcId)) return res.status(403).json({ error: 'forbidden' });
  const pick = c.choice[parseInt((req.body || {}).pick, 10) === 1 ? 1 : 0];
  delete c.choice;
  wmPublishMain(c, pick);
  wmSaveState(s);
  wmNotify(c.pid);
  res.json({ ok: true });
});

// Roll the subtable a chain is waiting on — exactly once per step.
app.post('/api/wild-magic/chain/:chain/next', dmOrPlayer, (req, res) => {
  const s = wmLoadState();
  const c = s.chains[String(req.params.chain)];
  if (!c) return res.status(404).json({ error: 'That surge has expired' });
  if (!canEditCharacter(req, c.npcId)) return res.status(403).json({ error: 'forbidden' });
  if (!c.next || c.next.done) return res.status(409).json({ error: 'Already rolled' });
  const table = WildMagic.load(WILD_MAGIC_FILE);
  const r = table && WildMagic.rollSub(table, c.next.id);
  if (!r) return res.status(503).json({ error: 'That subtable is missing from the table file.' });
  // Retire the button on the entry that offered this roll…
  c.next.done = true;
  updateRollMeta(c.entryId, { wm: { chain: c.id, npcId: c.npcId, step: c.step || 0, next: c.next } });
  // …and post the new result, which may offer the next roll in turn.
  c.step = (c.step || 0) + 1;
  c.next = r.next ? Object.assign({ done: false }, r.next) : null;
  const entry = recordRoll({
    who: c.who, action: 'Wild Magic — ' + r.title,
    total: r.n, detail: 'd' + r.die + '[' + r.n + ']', extra: r.text,
    meta: { wm: { chain: c.id, npcId: c.npcId, step: c.step, next: c.next } },
  });
  c.entryId = entry.id;
  wmSaveState(s);
  res.json({ ok: true });
});

// ─── BARDIC INSPIRATION + SONG OF REST ───────────────────────────────────────
// Die sizes by bard level (PHB): Inspiration d6/d8/d10/d12 at 1/5/10/15,
// Song of Rest d6/d8/d10/d12 at 2/9/13/17.
function bardicDie(lv) { return lv >= 15 ? 12 : lv >= 10 ? 10 : lv >= 5 ? 8 : 6; }
function songDie(lv)   { return lv >= 17 ? 12 : lv >= 13 ? 10 : lv >= 9 ? 8 : 6; }
const SONG_TTL_MS = 2 * 3600000;   // a short rest is an hour; the prompt stays up a little longer

// Give a party member a Bardic Inspiration die. The die lands on THEIR sheet, marked
// as a bardic die with its size, giver and duration. The bard's own use-counter is
// spent by the bard's sheet only once this succeeds.
app.post('/api/bardic-inspiration/give', dmOrPlayer, (req, res) => {
  const b = req.body || {};
  const from = slug(b.from || ''), to = slug(b.to || '');
  if (!from || !to || !canEditCharacter(req, from)) return res.status(403).json({ error: 'forbidden' });
  if (from === to) return res.status(400).json({ error: 'A bard can\'t inspire themselves.' });
  const bard = loadNpcSheet(from), target = loadNpcSheet(to);
  if (!bard || !target) return res.status(404).json({ error: 'No such sheet' });
  const lv = classLevelOf(bard, 'bard');
  if (!lv) return res.status(400).json({ error: 'Only a bard can give Bardic Inspiration.' });
  // A player may inspire party members (and their own other sheets); the DM anyone.
  if (!target.inParty && !canEditCharacter(req, to)) return res.status(403).json({ error: 'forbidden' });
  target.charData = target.charData || {};
  // RAW: a creature can hold only one Bardic Inspiration die at a time.
  if (target.charData.bardicInsp) return res.status(409).json({ error: (target.name || to) + ' already has a Bardic Inspiration die.' });
  const die = bardicDie(lv);
  target.charData.bardicInsp = { die, from: bard.name || from, fromId: from, ts: Date.now(), minutes: 10 };
  saveNpcSheet(to, target);
  broadcastNpc({ type: 'sheetUpdate', npcId: to, sheet: loadNpcSheet(to) });
  recordRoll({
    who: bard.name || from, action: 'Bardic Inspiration → ' + (target.name || to),
    total: 'd' + die, detail: 'Bardic Inspiration die (d' + die + ')',
    extra: 'Lasts 10 minutes — add it to one ability check, attack roll or saving throw.',
  });
  res.json({ ok: true, die });
});

// Spend (roll) or discard the Bardic Inspiration die a sheet is holding.
app.post('/api/npc-sheet/:id/bardic-use', dmOrOwner, (req, res) => {
  const npcId = slug(req.params.id);
  const sheet = loadNpcSheet(npcId);
  const bi = sheet && sheet.charData && sheet.charData.bardicInsp;
  if (!bi) return res.status(404).json({ error: 'No Bardic Inspiration die to use.' });
  delete sheet.charData.bardicInsp;
  saveNpcSheet(npcId, sheet);
  broadcastNpc({ type: 'sheetUpdate', npcId, sheet: loadNpcSheet(npcId) });
  if ((req.body || {}).discard) return res.json({ ok: true, discarded: true });
  const n = crypto.randomInt(1, bi.die + 1);
  recordRoll({
    who: sheet.name || npcId, action: 'Bardic Inspiration (from ' + bi.from + ')',
    total: n, detail: '1d' + bi.die + '[' + n + ']', extra: 'add to the ability check, attack roll or save',
  });
  res.json({ ok: true, total: n });
});

// Song of Rest: the bard starts it; every party member's open sheet then offers to
// spend a Hit Die with the song die added (or to pass).
app.get('/api/song-of-rest', dmOrPlayer, (req, res) => {
  const song = kvGet('song_of_rest', null);
  res.json({ song: (song && Date.now() - song.ts < SONG_TTL_MS) ? song : null });
});
app.post('/api/song-of-rest', dmOrPlayer, (req, res) => {
  const from = slug((req.body || {}).from || '');
  if (!from || !canEditCharacter(req, from)) return res.status(403).json({ error: 'forbidden' });
  const bard = loadNpcSheet(from);
  const lv = classLevelOf(bard, 'bard');
  if (lv < 2) return res.status(400).json({ error: 'Song of Rest needs Bard level 2.' });
  const die = songDie(lv);
  const song = { id: wmId('song'), bardId: from, bard: bard.name || from, die, ts: Date.now() };
  kvSet('song_of_rest', song);
  broadcastEverywhere({ type: 'song-of-rest', song });
  recordRoll({
    who: bard.name || from, action: 'Song of Rest',
    total: 'd' + die, detail: 'Song of Rest (d' + die + ')',
    extra: 'Anyone spending Hit Dice this short rest may add a d' + die + ' to the healing.',
  });
  res.json({ ok: true, song });
});

// ─── ATTACK-USAGE TRACKING (per character) ───────────────────────────────────
// The attacks side panel featurises a character's MOST-USED attacks. We keep, per
// character (npcId), a rolling buffer of the last 100 attack-roll events — one event
// per tracked roll (weapon → its attack-bonus button; spell → its damage; other/trait →
// attack bonus if it has one, else damage). The panel tallies names within these 100 to
// rank them. Stored in kv_state under 'attack_usage' as { <npcId>: [{name,source,ts}, …] }.
const ATTACK_USAGE_MAX = 100;
function getAttackUsage() { return kvGet('attack_usage', {}) || {}; }

// Return the last-100 usage buffer for one character (empty array if none). Open to the
// DM and to the player who owns that character (they need it to rank their own panel).
app.get('/api/attack-usage/:npcId', dmOrPlayer, (req, res) => {
  const npcId = slug(req.params.npcId || '');
  if (!npcId) return res.json({ events: [] });
  if (!isDM(req) && !canEditCharacter(req, npcId)) return res.status(403).json({ error: 'forbidden' });
  const all = getAttackUsage();
  res.json({ events: Array.isArray(all[npcId]) ? all[npcId] : [] });
});

// Record one attack-roll usage event for a character. Only the DM or the character's own
// player may record it. Body: { npcId, name, source }. Keeps only the last 100 per character.
app.post('/api/attack-usage', dmOrPlayer, (req, res) => {
  const b = req.body || {};
  const npcId = slug(b.npcId || '');
  if (!npcId) return res.status(400).json({ error: 'npcId required' });
  if (!isDM(req) && !canEditCharacter(req, npcId)) return res.status(403).json({ error: 'forbidden' });
  const evt = {
    name:   String(b.name || '').slice(0, 120),
    source: (b.source === 'weapon' || b.source === 'spell' || b.source === 'trait') ? b.source : 'trait',
    ts:     Date.now()
  };
  if (!evt.name) return res.status(400).json({ error: 'name required' });
  const all = getAttackUsage();
  const buf = Array.isArray(all[npcId]) ? all[npcId] : [];
  buf.push(evt);
  while (buf.length > ATTACK_USAGE_MAX) buf.shift();
  all[npcId] = buf;
  kvSet('attack_usage', all);
  res.json({ ok: true, count: buf.length });
});

// ─── COMBAT / INITIATIVE TRACKER ─────────────────────────────────────────────
// Shared, live combat state (in-memory, like the roll log). One active encounter:
//   { combatants:[{ npcId, name, init, hp, hpMax, isPlayer, conditions:[], attacks:[] }],
//     activeIdx, round, active }
// The DM edits the whole state; a player may update only their own combatant's live
// data (attacks/conditions/hp) so the shared attacks panel stays current across tools.
// Persisted to kv_state so an active encounter survives a server restart (loaded from the
// DB once it's open — see openDb().then(...), because `db` isn't ready at module load).
let combatState = { combatants: [], activeIdx: 0, round: 1, active: false };

// ── what a PLAYER is allowed to see of the initiative order ──────────────────
// Two rules, both enforced HERE rather than in the panel's markup: the combat
// state is sent to every tab over SSE, so anything merely hidden with CSS or
// skipped while rendering would still be sitting in the payload for anyone who
// opened devtools.
//
//   1. A MONSTER's AC and HP are the DM's information. Players see the row (they
//      know a creature is acting, and when) with no numbers on it — no ac, no hp,
//      no hpMax, and no per-member hp inside a pack. A PLAYER CHARACTER's own
//      numbers stay: the party sheet is theirs and they track it anyway.
//   2. A creature whose TOKEN THE DM HAS HIDDEN is not in the order at all. The
//      hidden flag already means "the table does not know this is here", and
//      leaving its name and initiative on the list would announce the ambush the
//      hidden token exists to conceal.
//
// hpMax is dropped alongside hp deliberately: "—/58" still tells the party how
// tough the thing is, which is most of what hiding HP is meant to withhold.

// Every npcId that has a HIDDEN token instance on some map. Mirrors placedPoolIds()
// but keyed on the pool token's source sheet, since combat rows are keyed by npcId.
function hiddenTokenNpcIds() {
  const pool = getTokenPool();
  const byId = new Map(pool.map(t => [String(t.id), t]));
  const out = new Set();
  const eat = locPos => {
    const toks = locPos && locPos['__tokens__'];
    if (!Array.isArray(toks)) return;
    toks.forEach(t => {
      if (!t || !t.hidden) return;
      const pt = byId.get(String(t.poolId));
      if (pt && pt.npcId) out.add(slug(pt.npcId));
    });
  };
  try {
    dbGetAll('SELECT loc_pos FROM town_state').forEach(r => eat(safeJson(r.loc_pos, {})));
    dbGetAll('SELECT extra_maps FROM town_content').forEach(r => {
      const ex = safeJson(r.extra_maps, []);
      (Array.isArray(ex) ? ex : []).forEach(m => eat(m && m.locPositions));
    });
    dbGetAll('SELECT locations FROM region_content').forEach(r => eat(safeJson(r.locations, {})));
  } catch (_) { /* a read failure must never break combat for the table */ }
  return out;
}

// Strip a combatant down to what a player may see. mine is the npcId of the
// character this player controls — their own numbers are never hidden.
// mine is the list of npcIds this player controls (empty for the broadcast view).
function playerSafeCombatant(c, mine) {
  const isOwn = Array.isArray(mine) && mine.includes(slug(c.npcId || ''));
  // A player character's row is untouched: isPlayer marks party members, and a
  // player may see the whole party's HP the way they always could round the table.
  if (c.isPlayer || isOwn) return c;
  // down replaces the HP numbers for the one fact that is not secret: whether the
  // creature has dropped. A monster falling over is plainly visible at the table, and
  // the greyed-out row is how the order stays readable — but it is a BOOLEAN, so it
  // says "it is down" without saying at what HP, or how much it had.
  const down = (c.hp !== null && c.hp !== undefined && c.hp <= 0);
  const out = { ...c, ac: '', hp: null, hpMax: null, down };
  if (Array.isArray(c.members)) {
    // A pack's per-member HP is what groupSummary totals, so it has to go too or
    // the summary would rebuild the number that was just removed. Each member keeps
    // its own down flag, which is what the "x3 still standing" count is built from —
    // the party can see how many of the pack are still on their feet.
    out.members = c.members.map(m => ({
      ...m, hp: null, hpMax: null,
      down: (m.hp !== null && m.hp !== undefined && m.hp <= 0)
    }));
  }
  return out;
}

// req may be a real request (the GET below) or the marker object the broadcast
// passes, which stands for "every player at once" and so belongs to no character:
// the fan-out is one message to many players, and a per-player payload would need
// one message each. The effect is that over SSE a player's OWN row is filtered
// like any other; the GET they make on load restores their own numbers, and that
// is also what the panel re-reads whenever it needs them.
function combatStateFor(req) {
  const everyPlayer = !!(req && req._playersView);
  if (!everyPlayer && isDM(req)) return combatState;
  const p = everyPlayer ? null : currentPlayer(req);
  const mine = playerCharIds(p);
  const hidden = hiddenTokenNpcIds();
  const combatants = combatState.combatants
    .filter(c => !hidden.has(slug(c.npcId || '')))
    .map(c => playerSafeCombatant(c, mine));
  // activeIdx points into the FULL list, so it has to be remapped onto the
  // filtered one or the wrong row would be highlighted as taking its turn. If the
  // creature whose turn it is was filtered out, no row is marked active — which is
  // right: the players are not meant to know something hidden is acting.
  const activeNpc = (combatState.combatants[combatState.activeIdx] || {}).npcId;
  const activeIdx = combatants.findIndex(c => c.npcId === activeNpc);
  return {
    combatants,
    activeIdx: activeIdx < 0 ? 0 : activeIdx,
    round: combatState.round,
    active: combatState.active
  };
}

// The DM's tabs get the true state; player tabs get the filtered one. Two fan-outs
// rather than one, because the payloads genuinely differ.
function broadcastCombat() {
  broadcastDMs({ type: 'combat', state: combatState });
  const forPlayers = combatStateFor({ _playersView: true });
  broadcastPlayers({ type: 'combat', state: forPlayers });
}
// Combat is small and valuable mid-session, so persist it synchronously — that way even a
// hard kill (no graceful shutdown signal) can't lose the in-progress encounter.
function persistCombat() {
  try {
    dbWrite('INSERT OR REPLACE INTO kv_state (key, value) VALUES (?, ?)', ['combat', JSON.stringify(combatState)]);
    if (typeof flushSync === 'function') flushSync(); else flush();
  } catch (_) {}
}
function loadCombatFromDb() {
  const saved = kvGet('combat', null);
  if (saved && typeof saved === 'object' && Array.isArray(saved.combatants)) combatState = saved;
  backfillCombatAc();
}

// A combat entry is a snapshot taken when the creature was ADDED, so an encounter that was
// already running when `ac` was introduced has combatants with no AC at all — their rows
// would show no shield for the rest of the fight. Fill any missing one in from the
// creature's own sheet. Only touches entries where ac is absent, so a DM-edited value is
// never overwritten, and it is cheap: it reads a sheet only for the entries still missing.
function backfillCombatAc() {
  let changed = false;
  (combatState.combatants || []).forEach(c => {
    if (c.ac !== undefined && c.ac !== null && String(c.ac) !== '') return;
    let ac = '';
    try {
      const sheet = loadNpcSheet(slug(c.npcId));
      const md = (sheet && sheet.monsterData) || {}, cd = (sheet && sheet.charData) || {};
      // A pack shares one stat block, so any member's ac is the pack's.
      ac = String(md.ac || cd.ac || (c.members && c.members[0] && c.members[0].ac) || '');
    } catch (_) { ac = ''; }
    if (ac) { c.ac = ac.slice(0, 40); changed = true; }
  });
  return changed;
}

// Sanitise one combatant's attack list (derived on the client, mirrored here for sync).
function sanitizeAttacks(arr) {
  if (!Array.isArray(arr)) return [];
  // The first of the values that is filled in ('' and null are not).
  const filled = (...values) => { const v = values.find(x => x != null && x !== ''); return v == null ? '' : v; };
  return arr.slice(0, 60).map(a => ({
    source:   ['weapon', 'trait', 'spell'].includes(a.source) ? a.source : 'weapon',
    name:     String(a.name || 'Attack').slice(0, 80),
    // The sheet writes `bonus` and `dmgType`; the combat panel's own "add a monster" writes the
    // stat block's names (`toHit`, `damageType`). One shape is stored.
    bonus:    String(filled(a.bonus, a.toHit)).slice(0, 12),
    damage:   String(a.damage == null ? '' : a.damage).slice(0, 40),
    dmgType:  String(filled(a.dmgType, a.damageType)).slice(0, 24),
    heal:     String(a.heal == null ? '' : a.heal).slice(0, 40),
    save:     String(a.save == null ? '' : a.save).slice(0, 24),
    extras:   Array.isArray(a.extras) ? a.extras.slice(0, 10).map(e => ({ title: String(e.title || '').slice(0, 40), dice: String(e.dice || '').slice(0, 40) })) : [],
    // The action's own text ("Melee Weapon Attack: +3 to hit…"). A combat entry is a
    // snapshot, so an entry saved before the tool filled in `bonus` would otherwise
    // show damage with no attack-roll button for the rest of the encounter; keeping
    // the text lets the attacks panel recover the bonus from it.
    notes:    String(a.notes == null ? '' : a.notes).slice(0, 400),
    // A weapon's special trait ("Awkward to aim"), already folded into `bonus`.
    // Carried so the attack card can explain an unusual-looking number.
    trait:    String(a.trait == null ? '' : a.trait).slice(0, 120),
    // "User input damage" trait: the card shows a sword button that opens a box for a
    // one-off number or dice expression instead of a fixed damage value.
    userDamage: !!a.userDamage,
    // Rules the sheet worked out, which a roll made elsewhere (the map tool's attacks panel)
    // must follow too: the lowest d20 face that crits (20, unless a weapon or a class feature
    // makes it 18 or 19), and Great Weapon Fighting's "reroll a die showing this or less".
    critRange: [18, 19].includes(parseInt(a.critRange, 10)) ? parseInt(a.critRange, 10) : 20,
    reroll:    Math.min(5, Math.max(0, parseInt(a.reroll, 10) || 0)),
    // How far the attack reaches ("5 ft.", "80/320 ft."). The attack card shows it, and a
    // ranged attack gets its long-range (disadvantage) button from it.
    range:        String(a.range == null ? '' : a.range).slice(0, 40),
    rangeKind:    typeof a.rangeKind === 'string' && /^[a-z]{1,12}$/.test(a.rangeKind) ? a.rangeKind : '',
    rangeAssumed: !!a.rangeAssumed,
    disabled: !!a.disabled,
    disabledReason: String(a.disabledReason == null ? '' : a.disabledReason).slice(0, 60)
  }));
}
function sanitizeConditions(arr) {
  return Array.isArray(arr) ? arr.slice(0, 20).map(c => String(c || '').slice(0, 24)).filter(Boolean) : [];
}
// One member of a monster group ("Wolf 3"). Lightweight by design: stats come from the
// group's shared block, so a member only carries what actually differs between individuals.
// `init` is each member's OWN roll — the group row shows the average, but the per-member
// scores stay visible in the group table.
function sanitizeGroupMember(m, idx) {
  return {
    id:    String(m.id || ('m' + (idx + 1))).slice(0, 40),
    name:  String(m.name || ('Member ' + (idx + 1))).slice(0, 80),
    hp:    (m.hp === null || m.hp === undefined || m.hp === '') ? null : (parseInt(m.hp, 10) || 0),
    hpMax: (m.hpMax === null || m.hpMax === undefined || m.hpMax === '') ? null : (parseInt(m.hpMax, 10) || 0),
    init:  (m.init === null || m.init === undefined || m.init === '') ? null : (Number.isFinite(+m.init) ? +m.init : 0),
    ac:    String(m.ac || '').slice(0, 40),
    conditions: sanitizeConditions(m.conditions),
    // Set once a member is promoted to its own sheet — from then on it is a normal NPC and
    // the group stops treating it as one of the pack.
    splitNpcId: String(m.splitNpcId || '').slice(0, 120)
  };
}

function sanitizeCombatant(c) {
  const members = Array.isArray(c.members) ? c.members.slice(0, 60).map(sanitizeGroupMember) : null;
  return {
    npcId:    String(c.npcId || '').slice(0, 120),
    name:     String(c.name || 'Combatant').slice(0, 80),
    // null init = "hasn't rolled yet" (a player waiting to roll); keep it null, don't
    // collapse to 0 (which would place them at score 0 instead of unscored).
    init:     (c.init === null || c.init === undefined || c.init === '') ? null : (Number.isFinite(+c.init) ? +c.init : 0),
    hp:       (c.hp === null || c.hp === undefined || c.hp === '') ? null : (parseInt(c.hp, 10) || 0),
    hpMax:    (c.hpMax === null || c.hpMax === undefined || c.hpMax === '') ? null : (parseInt(c.hpMax, 10) || 0),
    isPlayer: !!c.isPlayer,
    // Armour Class, kept as the printed string ("15", "18 (plate)") the way a group
    // member's ac is — the initiative row strips the parenthetical for display.
    ac:       String(c.ac == null ? '' : c.ac).slice(0, 40),
    conditions: sanitizeConditions(c.conditions),
    attacks:  sanitizeAttacks(c.attacks),
    // ── monster group (absent on ordinary combatants) ──
    ...(members ? {
      isGroup:  true,
      members,
      // The DM can split the pack into one initiative row per member and merge it back.
      expanded: !!c.expanded
    } : {})
  };
}

// Conditional JSON: hash the payload into an ETag and answer an unchanged poll
// with a bodyless 304 (~200 bytes) instead of re-shipping the whole state. The
// polls are a safety net for a tunnel that drops SSE, so they run forever —
// making the common "nothing changed" case nearly free is what keeps that cheap.
// Mirrors the ETag/revalidate strategy already used for static images.
//
// Used by everything a player's tab polls once a second: the combat state, the open town,
// the open sheet and the atlas (measured 2026-12-22: the town alone was 170 KB a second per
// map tab). The tag is a fingerprint of the exact answer for THIS asker, so a DM and a
// player never match each other's.
//
// The answer stays "no-store" like every /api/ answer (see the middleware above): nothing of
// the game is left on a player's disk, and a page that polls names the tag itself. Only an
// answer that a page re-reads with a plain fetch() passes `browserMayKeep`, so that the
// browser keeps it and re-checks it for the page.
function jsonIfChanged(req, res, payload, browserMayKeep) {
  const body = JSON.stringify(payload);
  const tag  = '"' + crypto.createHash('sha1').update(body).digest('hex').slice(0, 16) + '"';
  res.setHeader('ETag', tag);
  if (browserMayKeep) res.setHeader('Cache-Control', 'private, no-cache');   // keep it, but ask again each time
  // The asker may name several tags, and a proxy that compresses the answer on its way out
  // (the tunnel) marks the tag as weak: W/"…". Either still means "I hold exactly this".
  const held = String(req.headers['if-none-match'] || '').split(',').map(t => t.trim().replace(/^W\//, ''));
  if (held.includes(tag)) return res.status(304).end();
  res.type('application/json').send(body);
}

app.get('/api/combat', (req, res) => {
  // Also backfill here, not just at boot: an encounter that was already in memory when the
  // server was updated never passes through loadCombatFromDb(), so this is what gets a
  // running fight its AC shields without the DM having to restart or re-add anyone.
  if (backfillCombatAc()) persistCombat();
  // Filtered per requester: the DM gets everything, a player gets the order with
  // monster AC/HP stripped and hidden-token creatures removed entirely.
  jsonIfChanged(req, res, { state: combatStateFor(req) }, true);   // the sheet re-reads it with a plain fetch() every second
});

// Replace the whole combat state (DM only). The client owns ordering/turn logic and
// posts the resulting state; the server just stores + fans it out.
app.post('/api/combat', dmOnly, (req, res) => {
  const b = req.body && req.body.state ? req.body.state : req.body || {};
  const combatants = Array.isArray(b.combatants) ? b.combatants.slice(0, 60).map(sanitizeCombatant) : [];
  combatState = {
    combatants,
    activeIdx: Math.max(0, Math.min(combatants.length ? combatants.length - 1 : 0, parseInt(b.activeIdx, 10) || 0)),
    round:     Math.max(1, parseInt(b.round, 10) || 1),
    active:    !!b.active
  };
  persistCombat();
  broadcastCombat();
  res.json({ ok: true, state: combatState });
});

// Update just ONE combatant's live data (attacks/conditions/hp/hpMax/name) in place.
// Allowed for the DM or the player who owns that character — so a player's attacks panel
// (spells dropping out of slots, etc.) live-updates for everyone. No reordering here.
app.post('/api/combat/combatant/:id', dmOrOwner, (req, res) => {
  const npcId = slug(req.params.id);
  const i = combatState.combatants.findIndex(c => slug(c.npcId) === npcId);
  if (i < 0) return res.json({ ok: true, notInCombat: true });   // not an error — just not in the order
  const b = req.body || {};
  const c = combatState.combatants[i];
  if (b.attacks !== undefined)    c.attacks    = sanitizeAttacks(b.attacks);
  if (b.conditions !== undefined) c.conditions = sanitizeConditions(b.conditions);
  if (b.hp !== undefined)         c.hp    = (b.hp === null || b.hp === '') ? null : (parseInt(b.hp, 10) || 0);
  if (b.hpMax !== undefined)      c.hpMax = (b.hpMax === null || b.hpMax === '') ? null : (parseInt(b.hpMax, 10) || 0);
  if (b.name !== undefined)       c.name  = String(b.name || c.name).slice(0, 80);
  if (b.ac !== undefined)         c.ac    = String(b.ac == null ? '' : b.ac).slice(0, 40);
  // A player rolling Initiative sets their own score → the order is re-sorted here (server
  // side) so everyone sees the same placement. The active combatant stays selected.
  if (b.init !== undefined) {
    c.init = (b.init === null || b.init === '') ? null : (parseInt(b.init, 10) || 0);
    reorderCombat();
  }
  persistCombat();
  broadcastCombat();
  res.json({ ok: true });
});

// Update one member of a monster group: HP, conditions, or its own initiative roll.
// Returns which members died as a result, so the DM's client can show the "a wolf died —
// the pack is now ×7" popup. DM only: the pack is the DM's to run.
app.post('/api/combat/group/:npcId/member', dmOnly, (req, res) => {
  const groupNpcId = slug(req.params.npcId);
  const gi = combatState.combatants.findIndex(c => slug(c.npcId) === groupNpcId && c.isGroup);
  if (gi < 0) return res.status(404).json({ error: 'No such group in combat' });
  const group = combatState.combatants[gi];
  const b = req.body || {};
  const member = (group.members || []).find(m => m.id === String(b.memberId || ''));
  if (!member) return res.status(404).json({ error: 'No such member' });

  const wasAlive = member.hp === null || member.hp === undefined || member.hp > 0;
  if (b.hp !== undefined)         member.hp = (b.hp === null || b.hp === '') ? null : (parseInt(b.hp, 10) || 0);
  if (b.hpMax !== undefined)      member.hpMax = (b.hpMax === null || b.hpMax === '') ? null : (parseInt(b.hpMax, 10) || 0);
  if (b.ac !== undefined)         member.ac = String(b.ac).slice(0, 40);
  if (b.conditions !== undefined) member.conditions = sanitizeConditions(b.conditions);
  if (b.init !== undefined)       member.init = (b.init === null || b.init === '') ? null : (Number.isFinite(+b.init) ? +b.init : 0);
  if (b.name !== undefined)       member.name = String(b.name || member.name).slice(0, 80);

  const nowDead = !(member.hp === null || member.hp === undefined || member.hp > 0);
  const died = wasAlive && nowDead;

  reorderCombat();   // a member's init change moves the whole group (its average shifted)
  persistCombat();
  broadcastCombat();
  res.json({ ok: true, died, member, living: livingGroupCount(group) });
});

// Apply damage to the GROUP total. Per the DM's chosen model this lands on the first living
// member and OVERFLOWS into the next, so a big hit can drop several. Returns every member
// that died so the client can report "Wolf 1 and Wolf 2 died — the pack is now ×6".
app.post('/api/combat/group/:npcId/damage', dmOnly, (req, res) => {
  const groupNpcId = slug(req.params.npcId);
  const gi = combatState.combatants.findIndex(c => slug(c.npcId) === groupNpcId && c.isGroup);
  if (gi < 0) return res.status(404).json({ error: 'No such group in combat' });
  const group = combatState.combatants[gi];
  let remaining = parseInt((req.body && req.body.amount), 10) || 0;
  const healing = remaining < 0;
  const killed = [];

  if (healing) {
    // Healing tops up the first damaged living member, overflowing to the next.
    let heal = -remaining;
    for (const m of group.members) {
      if (m.splitNpcId || heal <= 0) continue;
      if (m.hp === null || m.hpMax === null || m.hp <= 0) continue;
      const room = m.hpMax - m.hp;
      const give = Math.min(room, heal);
      m.hp += give; heal -= give;
    }
  } else {
    for (const m of group.members) {
      if (remaining <= 0) break;
      if (m.splitNpcId) continue;                       // no longer part of the pack
      if (m.hp === null || m.hp === undefined) continue;
      if (m.hp <= 0) continue;                          // already down
      const dealt = Math.min(m.hp, remaining);
      m.hp -= dealt; remaining -= dealt;
      if (m.hp <= 0) killed.push({ id: m.id, name: m.name });
    }
  }
  persistCombat();
  broadcastCombat();
  res.json({ ok: true, killed, living: livingGroupCount(group) });
});

// How many of a group's members are still standing (split-off ones don't count).
function livingGroupCount(group) {
  if (!group || !Array.isArray(group.members)) return 0;
  return group.members.filter(m => !m.splitNpcId && !(m.hp !== null && m.hp !== undefined && m.hp <= 0)).length;
}

// Sort combatants by init desc (null/no-score to the bottom), keeping the active one
// selected by identity. Shared by the per-combatant init update.
// A group's initiative is the AVERAGE of its living members' own rolls, rounded down.
// Members that were split off no longer count toward it (they roll as their own combatant).
// Returns null when nobody in the group has rolled, so the group sorts as "no score".
function groupInitiative(c) {
  if (!c || !c.isGroup || !Array.isArray(c.members)) return null;
  // DEAD members still count toward the average. Dropping them would make the pack jump
  // around the order every time one falls — the pack acts on one turn, and that turn should
  // not move mid-fight. Members SPLIT off are excluded: they roll as their own combatant now.
  const scores = c.members
    .filter(m => !m.splitNpcId && m.init !== null && m.init !== undefined)
    .map(m => +m.init);
  if (!scores.length) return null;
  return Math.floor(scores.reduce((a, b) => a + b, 0) / scores.length);
}

// The initiative a combatant actually sorts by: its own score, or the group average.
function effectiveInit(c) {
  const v = c.isGroup ? groupInitiative(c) : c.init;
  return (v === null || v === undefined) ? -Infinity : v;
}

function reorderCombat() {
  const active = combatState.combatants[combatState.activeIdx];
  // Keep each group's stored init in sync with its members so every consumer (the map tool's
  // panel, the polling clients) sees the average without recomputing it.
  combatState.combatants.forEach(c => { if (c.isGroup) c.init = groupInitiative(c); });
  combatState.combatants.sort((a, b) => effectiveInit(b) - effectiveInit(a));
  if (active) combatState.activeIdx = Math.max(0, combatState.combatants.indexOf(active));
}

// ─── MAP TOKENS ──────────────────────────────────────────────────────────────
// A GLOBAL pool of token definitions (persisted in kv_state), plus per-map instances
// (stored in each map's locPositions['__tokens__'] — town_state for the main map, the
// extra_maps JSON for extra maps). Define a token once from a sheet, drop instances on
// any map. Position/size live on the instance; art/name/owner come from the pool.
//   pool token: { id, npcId, name, image, ownerPid, defaultSizeHexes }
//   instance:   { poolId, q, r, sizeHexes }

function sanitizeToken(t) {
  // No ownerPid: control is derived live from the source sheet's player assignment
  // (canEditCharacter on npcId), so re-assigning a character updates who controls the token.
  return {
    id:       String(t.id || '').slice(0, 60),
    npcId:    String(t.npcId || '').slice(0, 120),
    name:     String(t.name || 'Token').slice(0, 80),
    image:    String(t.image || '').slice(0, 300),
    defaultSizeHexes: Math.max(1, Math.min(6, parseInt(t.defaultSizeHexes, 10) || 1))
  };
}
function getTokenPool() { const p = kvGet('token_pool', []); return Array.isArray(p) ? p : []; }

app.get('/api/tokens', (req, res) => { res.json({ pool: getTokenPool() }); });

// Replace the whole pool (DM only). The client owns add/edit/remove and posts the result.
app.post('/api/tokens', dmOnly, (req, res) => {
  const arr = Array.isArray(req.body && req.body.pool) ? req.body.pool : [];
  const pool = arr.slice(0, 300).map(sanitizeToken).filter(t => t.id);
  kvSet('token_pool', pool);
  broadcastEverywhere({ type: 'tokenPool', pool });
  // Removing a token here is how a throwaway monster's last reference disappears, so
  // this is the natural moment to collect the sheet it leaves behind. Undeletable
  // sheets and anything still in combat or on a map are untouched — see sweepThrowaways.
  const swept = sweepThrowaways(true);   // automatic: spawned copies only
  res.json({ ok: true, pool: getTokenPool(), swept: swept.sheets.map(s => s.npcId) });
});

// The source character sheet (npcId) a pool token was made from — permission keys off this.
function tokenSourceNpc(poolId) {
  const t = getTokenPool().find(x => x.id === poolId);
  return t ? slug(t.npcId || '') : '';
}

//  THROWAWAY MONSTER CLEANUP
// Spawning "Bandit" fifty times leaves fifty sheets behind, and they used to live in
// the DB forever. A spawned copy is disposable: it is marked undeletable = 0 when it
// is created, and once nothing refers to it any more it goes.
//
// What NEVER gets swept:
//   • anything with undeletable = 1 — every player character, every NPC, and every
//     monster sheet that existed before this feature (the column defaults to 1), plus
//     any one-off the DM promotes from the sheet;
//   • anything currently in the initiative tracker, even mid-fight with no token;
//   • anything with a token instance still placed on any map.
//
// Monster TEMPLATES are a separate table and are never touched, so "Wolf" stays
// available to spawn again no matter how many Wolf 17s come and go.

// Every poolId that has at least one instance placed on some map.
function placedPoolIds() {
  const out = new Set();
  const eat = locPos => {
    const toks = locPos && locPos['__tokens__'];
    if (Array.isArray(toks)) toks.forEach(t => { if (t && t.poolId) out.add(String(t.poolId)); });
  };
  dbGetAll('SELECT town, loc_pos FROM town_state').forEach(r => eat(safeJson(r.loc_pos, {})));
  dbGetAll('SELECT town, extra_maps FROM town_content').forEach(r => {
    const ex = safeJson(r.extra_maps, []);
    (Array.isArray(ex) ? ex : []).forEach(m => eat(m && m.locPositions));
  });
  dbGetAll('SELECT region, locations FROM region_content').forEach(r => eat(safeJson(r.locations, {})));
  return out;
}

// Sheets spawned in the last SPAWN_GRACE_MS, protected from the sweep while the DM is
// still placing them. Dropping a monster from the token picker spawns the sheet FIRST and
// only creates the map instance when the DM clicks a hex — and saving the new pool token
// in between is itself a POST /api/tokens, which runs a sweep. Without this grace period
// that sweep sees a sheet with no placed instance and deletes the creature out from under
// the placement that is still in progress (this is what "adding the wagon token failed"
// was: the spawn succeeded, then the very request meant to save its token threw both away).
const SPAWN_GRACE_MS = 5 * 60 * 1000;
const recentSpawns = new Map();   // npcId -> Date.now() of the spawn
function markRecentSpawn(npcId) {
  const id = slug(npcId || '');
  if (!id) return;
  recentSpawns.set(id, Date.now());
  // Opportunistic prune so a long session can't grow this without bound.
  if (recentSpawns.size > 500) {
    const cutoff = Date.now() - SPAWN_GRACE_MS;
    recentSpawns.forEach((t, k) => { if (t < cutoff) recentSpawns.delete(k); });
  }
}
function isRecentSpawn(npcId) {
  const t = recentSpawns.get(slug(npcId || ''));
  return t !== undefined && (Date.now() - t) < SPAWN_GRACE_MS;
}

// Returns { sheets:[npcId], tokens:[poolId] } — what a sweep would remove.
// `auto` = the AUTOMATIC sweep, run when the token pool is saved. It collects spawned
// copies only: a throwaway the DM made or marked BY HAND (see manualThrowaways) may be
// an NPC with no token at all, in the middle of a scene, so it is never taken behind
// the DM's back — it waits for "Clear unused" in the NPC tool, which sweeps everything.
function findSweepable(auto) {
  const placed   = placedPoolIds();
  const pool     = getTokenPool();
  const inCombat = new Set((combatState.combatants || []).map(c => slug(c.npcId || '')).filter(Boolean));
  // A sheet is protected by a token only when that token is actually ON a map.
  // An unplaced pool entry is part of the same throwaway and goes with it.
  const protectedByToken = new Set(
    pool.filter(t => placed.has(String(t.id))).map(t => slug(t.npcId || '')).filter(Boolean)
  );

  const assigned = assignedNpcIds();
  const manual   = auto ? new Set(manualThrowaways()) : null;
  const sheets = dbGetAll('SELECT npc_id, name, type, undeletable, in_party FROM npc_sheets')
    .filter(r => !(r.undeletable === undefined || r.undeletable === null ? 1 : r.undeletable))
    .filter(r => !r.in_party && !assigned.has(slug(r.npc_id)))   // never a player's sheet
    .filter(r => !manual || !manual.has(slug(r.npc_id)))
    .filter(r => !inCombat.has(slug(r.npc_id)))
    .filter(r => !isRecentSpawn(r.npc_id))
    .filter(r => !protectedByToken.has(slug(r.npc_id)));

  const doomed = new Set(sheets.map(r => slug(r.npc_id)));
  // Their unplaced pool tokens go too — a token pointing at a deleted sheet is debris.
  const tokens = pool.filter(t => !placed.has(String(t.id)) && doomed.has(slug(t.npcId || '')));
  return {
    sheets: sheets.map(r => ({ npcId: r.npc_id, name: r.name, type: r.type })),
    tokens: tokens.map(t => ({ id: t.id, name: t.name, npcId: t.npcId })),
  };
}

function sweepThrowaways(auto) {
  const plan = findSweepable(auto);
  if (!plan.sheets.length && !plan.tokens.length) return plan;
  plan.sheets.forEach(s => {
    // Same teardown as DELETE /api/npc-sheet/:id — drop the sheet's own portrait and
    // note attachments too, or the sweep would leave orphaned files on disk.
    // deleteFile refuses anything under npcs/monsters/ (isProtectedArt), so shared
    // monster art survives even though a spawned sheet points straight at it.
    const sheet = loadNpcSheet(s.npcId);
    deleteFile(sheet && sheet.image, IMAGES_DIR, 'npcimg_');
    (Array.isArray(sheet && sheet.notes) ? sheet.notes : [])
      .forEach(n => deleteFile(n.attachment && n.attachment.url, ATTACH_DIR, 'att_'));
    dbWrite('DELETE FROM npc_sheets WHERE npc_id = ?', [s.npcId]);
    broadcastNpc({ type: 'sheetDeleted', npcId: s.npcId });
  });
  if (plan.tokens.length) {
    const gone = new Set(plan.tokens.map(t => t.id));
    const pool = getTokenPool().filter(t => !gone.has(t.id));
    kvSet('token_pool', pool);
    broadcastEverywhere({ type: 'tokenPool', pool });
  }
  flush();
  return plan;
}

// Preview: what would go, without touching anything.
app.get('/api/cleanup/monsters', dmOnly, (req, res) => res.json(findSweepable()));
// Run it.
app.post('/api/cleanup/monsters', dmOnly, (req, res) => res.json({ ok: true, removed: sweepThrowaways() }));

// Move / resize ONE token instance on a specific map. Allowed for the DM, or the player who
// controls the token's SOURCE CHARACTER SHEET — the same per-character mechanism that already
// lets a player edit their own sheet (players[].character_id via canEditCharacter). Body:
// { town, mapIndex, poolId, q, r, sizeHexes }. Broadcasts.
// A token's carried light, cleaned before it is stored. Everything here arrives
// from a browser, and `custom` ends up in a style attribute on every client — so
// the colour is VALIDATED against a strict pattern and replaced when it does not
// match, rather than escaped. Same rule as sanitizeEffect() uses for its colour.
//
// Returns null for "no light", which is how a light is put out.
function sanitizeTokenLight(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const COLORS = ['fire', 'white', 'custom'];
  const rawCol = String(raw.custom || '#ffb347');
  return {
    radius:    Math.max(1, Math.min(40, parseInt(raw.radius, 10) || 4)),
    intensity: Math.max(0.1, Math.min(1, Number(raw.intensity) || 0.8)),
    color:     COLORS.includes(String(raw.color)) ? String(raw.color) : 'fire',
    custom:    /^#[0-9a-f]{3}([0-9a-f]{3})?$/i.test(rawCol) ? rawCol : '#ffb347',
    label:     String(raw.label || '').slice(0, 40),
    on:        raw.on !== false
  };
}

app.post('/api/tokens/move', dmOrPlayer, (req, res) => {
  const b = req.body || {};
  const town     = slug(b.town || '');
  const mapIndex = parseInt(b.mapIndex, 10) || 0;
  const poolId   = String(b.poolId || '');
  if (!town || !poolId) return res.status(400).json({ error: 'town + poolId required' });

  // Permission: DM always; else the requester must control the token's source character sheet.
  if (!canEditCharacter(req, tokenSourceNpc(poolId))) return res.status(403).json({ error: 'forbidden' });

  const q = Number.isFinite(+b.q) ? +b.q : 0;
  const r = Number.isFinite(+b.r) ? +b.r : 0;
  const sizeHexes = (b.sizeHexes === undefined) ? undefined : Math.max(1, Math.min(6, parseInt(b.sizeHexes, 10) || 1));

  // Load the target map's locPositions, update its __tokens__ list, save back.
  let locPos, saver;
  if (mapIndex === 0) {
    const state = loadTown(town);
    locPos = state.locPositions || (state.locPositions = {});
    saver = () => { state.locPositions = locPos; saveTown(town, state); };
  } else {
    const content = loadTownContent(town);
    if (!content || !Array.isArray(content.extraMaps) || !content.extraMaps[mapIndex - 1]) return res.status(404).json({ error: 'no such map' });
    const em = content.extraMaps[mapIndex - 1];
    em.locPositions = em.locPositions || {};
    locPos = em.locPositions;
    saver = () => saveTownContent(town, content);
  }
  const tokens = Array.isArray(locPos['__tokens__']) ? locPos['__tokens__'] : (locPos['__tokens__'] = []);
  let inst = tokens.find(t => t.poolId === poolId);
  // `hidden` marks a token the players should not see at all. Only the DM may set
  // it, and it is left untouched by a plain move so dragging a hidden token does
  // not silently reveal it.
  const hidden = (b.hidden === undefined) ? undefined : !!b.hidden;

  // A light CARRIED BY THE TOKEN. Sent by the map tool whenever the token's light
  // is created, edited or put out — without this a plain move would drop it, and a
  // player recolouring their own lantern would watch the change vanish on reload.
  //
  // `null` is a real value here (put the light out), so absent and null must be
  // told apart: `undefined` means "this request is not about the light".
  //  `group` is the token-group number, likewise carried through.
  let light;
  if (b.light !== undefined) {
    light = sanitizeTokenLight(b.light);
  }
  const group = (b.group === undefined) ? undefined
              : Math.max(0, Math.min(99, parseInt(b.group, 10) || 0));

  if (!inst) { inst = { poolId, q, r, sizeHexes: sizeHexes || 1 }; tokens.push(inst); }
  else { inst.q = q; inst.r = r; if (sizeHexes !== undefined) inst.sizeHexes = sizeHexes; }
  if (hidden !== undefined) {
    if (!isDM(req)) return res.status(403).json({ error: 'only the DM can hide a token' });
    inst.hidden = hidden;
  }
  if (light !== undefined) {
    if (light) inst.light = light; else delete inst.light;
  }
  if (group !== undefined) {
    // Grouping is map organisation, like hiding — the DM's call.
    if (!isDM(req)) return res.status(403).json({ error: 'only the DM can group tokens' });
    if (group > 0) inst.group = group; else delete inst.group;
  }
  saver();

  // Broadcast a lightweight move event to every tool watching this town.
  broadcastEverywhere({ type: 'tokenMove', town, mapIndex, poolId, q, r, sizeHexes: inst.sizeHexes,
                        hidden: !!inst.hidden, light: inst.light || null, group: inst.group || 0 });
  res.json({ ok: true });
});


// Assign a player to control this character. One player per character: the character
// is first cleared from any other player, then set on this one. DM only.
//  AREA EFFECTS ON COMBAT MAPS 
// A spell/hazard area drawn over a map: cone, line, or a painted set of hex cells.
// Stored per map in locPositions['__effects__'], the same place tokens live, so an
// effect follows its map and survives a reload. Shape is stored in HEX COORDINATES
// (origin cell + target cell), never in pixels — the client redraws from the hex
// grid, so effects stay put when the window resizes or the map is zoomed.
//
// DM only: these are the DM's battlefield annotations. Players see them via SSE.
function sanitizeEffect(e) {
  const KINDS  = ['cone', 'line', 'circle', 'cells'];
  // 'explosion' is a fire that ARRIVES with a shockwave — the blast is client-side
  // animation only, so what persists is an ordinary burning circle.
  const STYLES = ['fire', 'poison', 'acid', 'darkness', 'magic', 'water', 'explosion', 'custom'];
  const kind  = KINDS.includes(String(e.kind)) ? String(e.kind) : 'cone';
  const style = STYLES.includes(String(e.style)) ? String(e.style) : 'fire';
  // A custom effect carries its own colour. #rgb or #rrggbb only — this string is
  // written straight into a style attribute, so anything else is rejected rather
  // than escaped, and a bad value falls back to a safe default.
  const rawCol = String(e.color || '#c86ef0');
  const color  = /^#[0-9a-f]{3}([0-9a-f]{3})?$/i.test(rawCol) ? rawCol : '#c86ef0';
  const cell = c => ({
    q: Math.max(-999, Math.min(999, parseInt(c && c.q, 10) || 0)),
    r: Math.max(-999, Math.min(999, parseInt(c && c.r, 10) || 0))
  });
  const out = {
    id:    String(e.id || '').slice(0, 60),
    kind, style, color,
    origin: cell(e.origin),
    target: cell(e.target),
    width:  Math.max(1, Math.min(20, parseInt(e.width, 10) || 1)),
    label:  String(e.label || '').slice(0, 60),
    // Author tag, so a player's Undo/Clear can be scoped to their own shapes.
    by:     String(e.by || 'dm').slice(0, 60)
  };
  // 'cells' carries an explicit painted list; cap it so one effect can't bloat the row.
  if (kind === 'cells') out.cells = (Array.isArray(e.cells) ? e.cells : []).slice(0, 400).map(cell);
  // A circle stores its radius in hex steps rather than a cell list — the client
  // regrows the burst from it, so the shape survives a grid rescale. 0 is valid
  // (a single cell), so this must not fall back to a truthy default.
  if (kind === 'circle') out.radius = Math.max(0, Math.min(20, parseInt(e.radius, 10) || 0));
  return out;
}

// Resolve a town+mapIndex to its locPositions object plus a saver, exactly as
// /api/tokens/move does. Returns null when the map doesn't exist.
function mapLocPositions(town, mapIndex) {
  if (mapIndex === 0) {
    const state = loadTown(town);
    const locPos = state.locPositions || (state.locPositions = {});
    return { locPos, save: () => { state.locPositions = locPos; saveTown(town, state); } };
  }
  const content = loadTownContent(town);
  if (!content || !Array.isArray(content.extraMaps) || !content.extraMaps[mapIndex - 1]) return null;
  const em = content.extraMaps[mapIndex - 1];
  em.locPositions = em.locPositions || {};
  return { locPos: em.locPositions, save: () => saveTownContent(town, content) };
}

// The map a /api/map-* request is about: { b, town, mapIndex, target }. When the request
// names no town, or a map that does not exist, it answers 400 / 404 itself and returns null.
function mapOfRequest(req, res) {
  const b = req.body || {};
  const town     = slug(b.town || '');
  const mapIndex = parseInt(b.mapIndex, 10) || 0;
  if (!town) { res.status(400).json({ error: 'town required' }); return null; }
  const target = mapLocPositions(town, mapIndex);
  if (!target) { res.status(404).json({ error: 'no such map' }); return null; }
  return { b, town, mapIndex, target };
}

// Replace the whole effect list for one map. The client owns add/edit/remove and
// posts the result, matching how the token pool is saved.
// Players may draw effects too: marking a fireball or a wall of water is part of
// describing your own turn, and the DM can clear anything with Clear all. Walls,
// lights and tokens stay DM-only — those are map construction, not annotation.
app.post('/api/map-effects', dmOrPlayer, (req, res) => {
  const m = mapOfRequest(req, res);
  if (!m) return;
  const { b, town, mapIndex, target } = m;

  const effects = (Array.isArray(b.effects) ? b.effects : [])
    .slice(0, 60).map(sanitizeEffect).filter(e => e.id);
  target.locPos['__effects__'] = effects;
  target.save();

  broadcastEverywhere({ type: 'mapEffects', town, mapIndex, effects });
  res.json({ ok: true, effects });
});


// ─────────────────────────────────────────────────────────────────────────────
// VISION: WALLS AND LIGHT SOURCES
// Two more per-map layers, stored beside tokens and effects in locPositions:
//
//   __walls__  = { points: [{id,q,r}], links: [[idA,idB], ...] }
//       Numbered points the DM drops on the map, joined by straight segments.
//       A segment blocks line of sight: a token on one side cannot see past it.
//       Points are stored in HEX COORDS so walls survive zoom and resize, like
//       everything else on this map.
//
//   __lights__ = [{ id, q, r, radius, intensity, color, custom }]
//       radius is in HEX LAYERS (rings out from the source cell), matching how a
//       DM actually measures on the grid. color is 'fire' | 'white' | 'custom',
//       and `custom` carries the hex chosen from the palette.
//
// DM only — these are the DM's map construction. Broadcast so open tools follow.
// ─────────────────────────────────────────────────────────────────────────────
function sanitizeWalls(w) {
  // Points are stored as a PERCENT of the map image (x,y), not hex cells: walls
  // trace doorways and pillars drawn on the art, which rarely line up with the
  // grid. Percent also survives zoom and resize, exactly like house markers.
  // Older rows carry q/r hex coords; those are kept so an existing wall still
  // loads, and the client converts them on first render.
  const num = (v, lo, hi, dflt) => {
    const n = parseFloat(v);
    return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : dflt;
  };
  const cell = c => {
    const out = { id: Math.max(1, Math.min(9999, parseInt(c && c.id, 10) || 1)) };
    if (c && c.x !== undefined && c.y !== undefined) {
      out.x = num(c.x, 0, 100, 0);
      out.y = num(c.y, 0, 100, 0);
    } else {
      // legacy hex point — preserved verbatim, converted client-side
      out.q = Math.max(-999, Math.min(999, parseInt(c && c.q, 10) || 0));
      out.r = Math.max(-999, Math.min(999, parseInt(c && c.r, 10) || 0));
    }
    return out;
  };
  const points = (Array.isArray(w && w.points) ? w.points : []).slice(0, 400).map(cell);
  const valid = new Set(points.map(p => p.id));
  // Keep only links whose BOTH endpoints still exist, and store each undirected
  // pair once (low,high) so a link can't be duplicated by connecting it twice.
  const seen = new Set();
  const links = [];
  (Array.isArray(w && w.links) ? w.links : []).slice(0, 2000).forEach(l => {
    const a = parseInt(l && l[0], 10), b = parseInt(l && l[1], 10);
    if (!valid.has(a) || !valid.has(b) || a === b) return;
    const key = Math.min(a, b) + ':' + Math.max(a, b);
    if (seen.has(key)) return;
    seen.add(key);
    links.push([Math.min(a, b), Math.max(a, b)]);
  });

  // OPENINGS — a door, window or archway breaking a wall.
  //
  // An opening owns TWO existing points (its edges) that are deliberately NOT
  // linked to each other; each is linked onward to the rest of the wall. So the
  // gap between them is simply a missing link, and every sight-line test already
  // treats it as open with no special case.
  //
  // When the opening is CLOSED the client adds that missing segment back, which
  // is the whole of "closed acts like a wall".
  const openIds = new Set();
  const openings = (Array.isArray(w && w.openings) ? w.openings : []).slice(0, 200)
    .map(o => {
      const a = parseInt(o && o.a, 10), b = parseInt(o && o.b, 10);
      if (!valid.has(a) || !valid.has(b) || a === b) return null;
      const key = Math.min(a, b) + ':' + Math.max(a, b);
      if (openIds.has(key)) return null;          // one opening per pair
      openIds.add(key);
      return {
        id:     String((o && o.id) || '').slice(0, 60) || ('op' + a + '_' + b),
        a: Math.min(a, b), b: Math.max(a, b),
        width:  Math.max(1, Math.min(20, parseInt(o && o.width, 10) || 1)),
        // closed blocks sight; open does not. Absent means OPEN, so an opening
        // is a gap until someone shuts it.
        closed: !!(o && o.closed),
        // Hidden hides the DOOR SYMBOL from players only — the gap itself still
        // behaves normally, so a hidden open door is an ordinary gap to them.
        hidden: !!(o && o.hidden),
        label:  String((o && o.label) || '').slice(0, 40)
      };
    }).filter(Boolean);

  return { points, links, openings };
}

function sanitizeLight(l) {
  const COLORS = ['fire', 'white', 'custom'];
  const color = COLORS.includes(String(l && l.color)) ? String(l.color) : 'fire';
  // #rgb or #rrggbb only — this string goes straight into a style attribute.
  const raw = String((l && l.custom) || '#ffb347');
  const custom = /^#[0-9a-f]{3}([0-9a-f]{3})?$/i.test(raw) ? raw : '#ffb347';
  return {
    id:        String((l && l.id) || '').slice(0, 60),
    q:         Math.max(-999, Math.min(999, parseInt(l && l.q, 10) || 0)),
    r:         Math.max(-999, Math.min(999, parseInt(l && l.r, 10) || 0)),
    radius:    Math.max(1, Math.min(40, parseInt(l && l.radius, 10) || 4)),
    intensity: Math.max(0.1, Math.min(1, parseFloat(l && l.intensity) || 0.8)),
    color, custom,
    // A light can be switched OFF without being deleted — a doused torch that
    // will be relit. Absent means on, so every light saved before this existed
    // keeps working.
    on:        (l && l.on === false) ? false : true,
    label:     String((l && l.label) || '').slice(0, 40),
    // Who owns this light. '' = the DM's own. A player's light carries their pid,
    // which is what lets them move and edit it while leaving everyone else's alone.
    ownerPid:  String((l && l.ownerPid) || '').slice(0, 40)
  };
}

// A player may create at most this many lights per map. The DM is unlimited.
// Keeps one player from filling a map with lamps (each light is a full
// line-of-sight pass per lit cell, so the cost is real, not just visual clutter).
const PLAYER_LIGHT_LIMIT = 10;

// Replace this map's wall graph. The client owns add/remove and posts the result.
app.post('/api/map-walls', dmOnly, (req, res) => {
  const m = mapOfRequest(req, res);
  if (!m) return;
  const { b, town, mapIndex, target } = m;

  const walls = sanitizeWalls(b.walls);
  target.locPos['__walls__'] = walls;
  target.save();
  broadcastEverywhere({ type: 'mapWalls', town, mapIndex, walls });
  res.json({ ok: true, walls });
});

// Day / night for one map. Stored beside the walls and lights it affects, so a
// map remembers whether it is fought in daylight or in the dark.
app.post('/api/map-night', dmOnly, (req, res) => {
  const m = mapOfRequest(req, res);
  if (!m) return;
  const { b, town, mapIndex, target } = m;

  const night = !!b.night;
  target.locPos['__night__'] = night;
  target.save();
  broadcastEverywhere({ type: 'mapNight', town, mapIndex, night });
  res.json({ ok: true, night });
});

// Replace this map's light sources.
// Replace this map's light list. The DM owns every light and may post the whole
// list. A PLAYER may post too, but the server rebuilds the result so they can only
// ever change their OWN lights: everyone else's are taken from what is already
// stored and the player's copy of them is discarded. That means a stale or hostile
// client cannot move, edit, relabel, extinguish or delete another player's light —
// or the DM's — no matter what it sends.
app.post('/api/map-lights', dmOrPlayer, (req, res) => {
  const m = mapOfRequest(req, res);
  if (!m) return;
  const { b, town, mapIndex, target } = m;

  const incoming = (Array.isArray(b.lights) ? b.lights : [])
    .slice(0, 120).map(sanitizeLight).filter(l => l.id);

  let lights;
  if (isDM(req)) {
    // The DM edits everything, including players' lights (they are props on the
    // DM's map). ownerPid is preserved by sanitizeLight, so a player keeps control
    // of their light after the DM nudges it.
    lights = incoming;
  } else {
    const me = currentPlayer(req);
    if (!me) return res.status(403).json({ error: 'forbidden' });
    const existing = Array.isArray(target.locPos['__lights__']) ? target.locPos['__lights__'] : [];
    const others = existing.map(sanitizeLight).filter(l => l.id && l.ownerPid !== me.pid);
    // Anything the player sends is stamped as theirs, whatever ownerPid it claims.
    const mine = incoming.filter(l => {
      const prev = existing.find(x => x && x.id === l.id);
      // An id that already exists and is NOT theirs cannot be hijacked.
      return !prev || prev.ownerPid === me.pid;
    }).map(l => ({ ...l, ownerPid: me.pid })).slice(0, PLAYER_LIGHT_LIMIT);
    lights = others.concat(mine);
  }

  target.locPos['__lights__'] = lights;
  target.save();
  broadcastEverywhere({ type: 'mapLights', town, mapIndex, lights });
  res.json({ ok: true, lights });
});


// Give a player control of this character. A player may hold SEVERAL sheets, so
// this ADDS to their list rather than replacing it. One sheet still belongs to one
// player, though: it is removed from anyone else who had it, so two people can never
// both control the same character.
app.post('/api/npc-sheet/:id/assign', dmOnly, (req, res) => {
  const npcId = slug(req.params.id);
  const pid   = String((req.body && req.body.pid) || '');
  const p     = getPlayer(pid);
  if (!p) return res.status(404).json({ error: 'no such player' });
  // A character sheet handed to a player who has no PC becomes their PC; anything
  // else arrives as a companion of the PC they have (setPlayerSheets).
  setPlayerSheets(pid, playerCharIds(p).concat([npcId]));
  // NOTE: inParty is deliberately NOT set here.
  //
  // It used to be, on the reasoning that "a controlled character must be a party
  // member so the player can see/open it". That conflated two different things:
  //   inParty = the WHOLE TABLE may see this sheet (it is a party member);
  //   assigned = THIS player controls it.
  // Handing someone a familiar, an NPC ally or a monster then announced that
  // creature to every other player's sheet list. Control alone now grants access —
  // /api/npc-sheets and /api/npc-sheet/:id both admit a sheet the requester is
  // assigned to, whatever inParty says — so a private companion stays private.
  // A player character still shows to the party because the DM marks it inParty,
  // which is what that flag has always meant.
  flush();
  broadcastNpc({ type: 'assignmentUpdate', npcId });
  res.json({ ok: true });
});

// Remove any player's assignment to this character. DM only.
app.post('/api/npc-sheet/:id/unassign', dmOnly, (req, res) => {
  const npcId = slug(req.params.id);
  // Drop just THIS character from whoever holds it; their other sheets stay.
  releaseSheet(npcId);
  flush();
  broadcastNpc({ type: 'assignmentUpdate', npcId });
  res.json({ ok: true });
});

//  PLAYERS (roster) + DISCORD LINK DELIVERY
function newId(prefix) { return prefix + '_' + crypto.randomBytes(6).toString('hex'); }
function publicPlayer(p) {
  return {
    pid: p.pid, name: p.name,
    discordChannel: p.discord_channel, discordTarget: p.discord_target,
    // characterId is the sheet their links open (the PC, when they have one);
    // characterIds is everything they control. pcId is their one player character
    // and companionIds the sheets that belong to it.
    characterId: playerMainId(p),
    characterIds: playerCharIds(p),
    pcId: playerPcId(p),
    companionIds: playerCharIds(p).filter(id => id !== playerPcId(p)),
    lastSeen: p.last_seen, created: p.created,
    online: (onlinePlayers.get(p.pid) || 0) > 0,
    link: buildPlayerLink(p.token),        // characters (NPC tool)
    mapLink: buildMapLink(p.token)         // maps (atlas)
  };
}

app.get('/api/players', dmOnly, (req, res) => {
  res.json({
    players: listPlayers().map(publicPlayer),
    hasTunnel: !!tunnelUrl,
    discordConfigured: !!BOT_SECRET,
    // Ready-made DM link for the CURRENT tunnel. The trycloudflare domain changes
    // on every tunnel restart, and cookies are per-domain  so the DM cookie dies
    // with the old domain. Opening this once on the new domain re-authenticates.
    dmLink: (tunnelUrl && DM_KEY_VALUE) ? `${tunnelUrl}/nocropi.html?dmkey=${encodeURIComponent(DM_KEY_VALUE)}` : null,
  });
});

app.post('/api/players', dmOnly, (req, res) => {
  const name = String((req.body && req.body.name) || '').trim() || 'Player';
  const pid = newId('p'), token = crypto.randomBytes(16).toString('hex');
  dbWrite('INSERT INTO players (pid,name,token,discord_target,character_id,last_seen,created) VALUES (?,?,?,?,?,0,?)',
    [pid, name, token, '', '', Date.now()]);
  flush();
  res.json({ ok: true, player: publicPlayer(getPlayer(pid)) });
});

// DM queues each selected player's private link for the bot to deliver.
// NOTE: must be declared BEFORE the "/:pid" routes, or Express matches this path
// as :pid = "send-links" and returns "no such player".
app.post('/api/players/send-links', dmOnly, (req, res) => {
  if (!BOT_SECRET) return res.status(503).json({ error: 'Discord bot secret not configured (set DISCORD_BOT_SECRET in specificUser.js).' });
  // Refuse to queue anything without a public tunnel: otherwise the links fall back to
  // http://localhost:<port>, which is useless to a remote player (points at THEIR machine)
  // and — if opened locally — grants the DM view (localhost === DM). No tunnel ⇒ no links.
  if (!tunnelUrl) return res.status(409).json({ error: 'No public URL yet — start the Cloudflare tunnel before sending links (otherwise links would be localhost).' });
  const only = Array.isArray(req.body && req.body.pids) ? new Set(req.body.pids) : null;
  let queued = 0; const skipped = [];
  listPlayers().forEach(p => {
    if (only && !only.has(p.pid)) return;
    // Links are delivered to the player's channel; a channel ID is required.
    if (!p.discord_channel) { skipped.push(p.name || p.pid); return; }
    const mention = p.discord_target ? `<@${p.discord_target}> ` : '';
    // Characters link points at the player's OWN character (via &npc); if they have none
    // assigned, still send the map link and a note rather than a bare NPC-tool link.
    // A player may hold several sheets, so each one gets its own line and can be
    // opened directly rather than having to be hunted for inside the tool.
    // The PC comes first under its own heading; what belongs to it follows.
    const pcId = playerPcId(p);
    const companions = playerCharIds(p).filter(id => id !== pcId);
    const charLine = (pcId || companions.length)
      ? (pcId ? `\n\nyour character:\n${buildPlayerLink(p.token, pcId)}` : '') +
        (companions.length
          ? `\n\nyour companion${companions.length > 1 ? 's' : ''}:\n` + companions.map(id => buildPlayerLink(p.token, id)).join('\n')
          : '')
      : `\n\n(no character assigned to you yet — ask the DM)`;
    discordOutbox.push({
      id: Date.now() + '-' + (++_dcSeq),
      channel: p.discord_channel,     // where the bot posts the link
      target:  p.discord_target,      // the player's user id (for the mention / optional DM)
      content: `${mention}${p.name || 'Adventurer'} — your private Adamat links (do not share them):${charLine}\n\nmap:\n${buildMapLink(p.token)}`,
      ts: Date.now()
    });
    queued++;
  });
  res.json({ ok: true, queued, skipped, hasTunnel: !!tunnelUrl });
});

app.post('/api/players/:pid', dmOnly, (req, res) => {
  const p = getPlayer(req.params.pid);
  if (!p) return res.status(404).json({ error: 'no such player' });
  const b = req.body || {};
  const map = { name: 'name', discordChannel: 'discord_channel', discordTarget: 'discord_target' };
  Object.keys(map).forEach(k => { if (b[k] !== undefined) dbWrite(`UPDATE players SET ${map[k]} = ? WHERE pid = ?`, [String(b[k]), p.pid]); });
  // A player's characters can be set as an array (characterIds) or as the older
  // single value / comma string (characterId). Both go through charIdsToColumn, so
  // whatever arrives is normalised, de-duplicated and slugged before it is stored.
  const rawIds = (b.characterIds !== undefined) ? b.characterIds
               : (b.characterId  !== undefined) ? b.characterId : undefined;
  // pcId names the player's one PC ('' = none). It may come alone, or with the list.
  const wantPc = (b.pcId !== undefined) ? String(b.pcId) : undefined;
  if (rawIds !== undefined || wantPc !== undefined) {
    const ids = (rawIds === undefined) ? playerCharIds(p)
              : charIdList((Array.isArray(rawIds) ? rawIds.map(String) : [String(rawIds)]).join(','));
    const done = setPlayerSheets(p.pid, ids, wantPc);
    if (done && done.error) { flush(); return res.status(400).json({ error: done.error }); }
    // Every open NPC tool re-reads who holds what (the DM's markers).
    broadcastNpc({ type: 'assignmentUpdate' });
  }
  flush();
  res.json({ ok: true, player: publicPlayer(getPlayer(p.pid)) });
});

// Rotate a player's link token  invalidates their old link.
app.post('/api/players/:pid/regen', dmOnly, (req, res) => {
  const p = getPlayer(req.params.pid);
  if (!p) return res.status(404).json({ error: 'no such player' });
  dbWrite('UPDATE players SET token = ? WHERE pid = ?', [crypto.randomBytes(16).toString('hex'), p.pid]);
  flush();
  res.json({ ok: true, player: publicPlayer(getPlayer(p.pid)) });
});

app.delete('/api/players/:pid', dmOnly, (req, res) => {
  dbWrite('DELETE FROM players WHERE pid = ?', [req.params.pid]);
  flush();
  res.json({ ok: true });
});

// Discord outbox  our server only queues messages; the bot polls and delivers.
const discordOutbox = [];
let _dcSeq = 0;
function botSecretOk(req) {
  if (!BOT_SECRET) return false;
  const got = Buffer.from(String(req.headers['x-bot-secret'] || ''));
  const exp = Buffer.from(BOT_SECRET);
  return got.length === exp.length && crypto.timingSafeEqual(got, exp);
}

// Bot polls for pending messages, then acks the ones it delivered.
app.get('/api/discord/outbox', (req, res) => {
  if (!botSecretOk(req)) return res.status(403).json({ error: 'forbidden' });
  res.json({ messages: discordOutbox });
});
app.post('/api/discord/ack', (req, res) => {
  if (!botSecretOk(req)) return res.status(403).json({ error: 'forbidden' });
  const ids = new Set((req.body && req.body.ids) || []);
  for (let i = discordOutbox.length - 1; i >= 0; i--) if (ids.has(discordOutbox[i].id)) discordOutbox.splice(i, 1);
  res.json({ ok: true, remaining: discordOutbox.length });
});

// Edge cases: turn body-parser and uncaught route errors into clean JSON instead of
// Express's default HTML page (clients call .json() on every response). Must be last,
// after all routes. Handles oversized uploads (413), malformed JSON (400), else 500.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err.status || err.statusCode || 500;
  // The wire limit is 150 MB, but what a user recognises is the FILE they picked,
  // and base64 makes that ~4/3 larger — so the message quotes the file-size cap.
  if (status === 413) return res.status(413).json({ error: 'Request too large (attachments are capped at 100 MB).' });
  if (err.type === 'entity.parse.failed' || err instanceof SyntaxError) {
    return res.status(400).json({ error: 'Malformed request body.' });
  }
  logLine('request error on ' + req.method + ' ' + req.path + ': ' + ((err && err.stack) || err));
  res.status(status).json({ error: 'Server error.' });
});

//  START (only when run directly; `require('./server')` loads helpers without listening)
module.exports = { mapDdbCharacter };
if (require.main === module)
openDb().then(() => {
  loadCombatFromDb();   // restore an in-progress encounter across restarts
  loadRollLog();        // restore the dice-roll history (pruned to the retention window)
  const httpServer = app.listen(PORT, () => {
    logLine(`server started  pid ${process.pid}, port ${PORT}`);
    console.log(`\n  1. DM map tool  -- http://localhost:${PORT}`);
    console.log(`  2. DM NPC tool  -- http://localhost:${PORT}/npcs/npc_tool.html`);
    console.log(`  3. Players link -- cloudflared tunnel --url http://localhost:${PORT}\n`);
    // Heartbeat: writes a liveness line to server.log every 30s with memory and open
    // client counts. If the process is ever killed silently (no crash handler fires),
    // the last heartbeat pins the moment of death and shows whether memory or client
    // connections were climbing right before it -- turning an invisible kill visible.
    setInterval(() => {
      try {
        const m = process.memoryUsage();
        let town = 0; sseClients.forEach(s => town += s.size);
        logLine(`alive uptime=${Math.round(process.uptime())}s rss=${Math.round(m.rss / 1048576)}MB heap=${Math.round(m.heapUsed / 1048576)}MB clients[maps=${town} npc=${npcSseClients.size}]`);
      } catch (_) {}
    }, 30000).unref();
  });
  // A server that can't bind its port is useless  exit cleanly (so the launcher
  // knows) instead of being kept alive as a non-serving zombie by the handlers above.
  httpServer.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE') {
      logLine(`FATAL: port ${PORT} is already in use  another server instance is running. Exiting.`);
    } else {
      logLine('FATAL: server listen error: ' + ((err && err.stack) || err));
    }
    process.exit(1);
  });
}).catch(err => {
  logLine('FATAL: failed to open database: ' + ((err && err.stack) || err));
  process.exit(1);
});
