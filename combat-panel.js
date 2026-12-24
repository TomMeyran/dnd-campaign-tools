// ─── SHARED COMBAT PANELS (initiative + attacks) ─────────────────────────────
// A self-contained module for the MAP TOOL (atlas). It renders the same docked
// INITIATIVE and ATTACKS side windows the NPC tool has, driven entirely by the
// shared server combat state (/api/combat + SSE 'combat'). The NPC tool keeps its
// own inline version; both read the same state, so they stay in sync.
//
// Host page must define, before this runs:
//   window.CombatPanel.config = {
//     isDM: <bool>,
//     myCharacterId: '<npcId or "">',   // the player's own character (for the attacks panel)
//     diceRoll: <the DiceRoll module; when left out, window.DiceRoll is used>
//   }
// The page must also load dice-roll.js: every attack and damage die in this file is rolled
// by it, so a damage text, advantage and a critical hit mean here what they mean on the sheet.
// The host feeds SSE 'combat' events by calling window.CombatPanel.ingest(state).
//
// The ATTACKS panel shows a sheet's own attacks window in a frame
// (/npcs/npc_tool.html?npc=<id>&embed=attacks): see "the sheet's own ATTACKS window" below.
(function () {
  'use strict';
  if (window.CombatPanel && window.CombatPanel._built) return;

  const cfg = (window.CombatPanel && window.CombatPanel.config) || {};
  const IS_DM = !!cfg.isDM;
  const MY_ID = cfg.myCharacterId || '';
  // A player may control several sheets, and each one is equally theirs: they may
  // edit its HP and see its numbers. MY_ID stays the FIRST (it is what the attacks
  // panel shows by default); MY_IDS is the whole set.
  const MY_IDS = (Array.isArray(cfg.myCharacterIds) && cfg.myCharacterIds.length)
    ? cfg.myCharacterIds.map(x => slug(x))
    : (MY_ID ? [slug(MY_ID)] : []);
  const isMine = npcId => MY_IDS.includes(slug(npcId));
  // The shared dice roller. Looked up when it is needed, not once: this file is added to the
  // page after a fetch, and on a slow link it can run before dice-roll.js has.
  const dice = () => cfg.diceRoll || window.DiceRoll || null;
  // Which docked panels this host wants: 'init', 'attacks', or 'both' (default).
  // The town map tool, the only host today, asks for 'both'.
  const PANELS = cfg.panels || 'both';
  const WANT_INIT = PANELS === 'both' || PANELS === 'init';
  const WANT_ATK  = PANELS === 'both' || PANELS === 'attacks';

  let state = { combatants: [], activeIdx: 0, round: 1, active: false };
  let saveTimer = null;

  function intFrom(v) { const m = String(v == null ? '' : v).match(/-?\d+/); return m ? parseInt(m[0], 10) : 0; }
  function slug(raw) { return (raw || '').toLowerCase().replace(/[^a-z0-9]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, ''); }

  function normalize(s) {
    const combatants = (Array.isArray(s.combatants) ? s.combatants : []).map(c => ({
      ...c, conditions: Array.isArray(c.conditions) ? c.conditions : [], attacks: Array.isArray(c.attacks) ? c.attacks : []
    }));
    return {
      combatants,
      activeIdx: Math.max(0, Math.min(combatants.length ? combatants.length - 1 : 0, parseInt(s.activeIdx, 10) || 0)),
      round: Math.max(1, parseInt(s.round, 10) || 1),
      active: !!s.active
    };
  }

  // DM writes the whole state; players never write it here (they can't run combat).
  function saveState() {
    if (!IS_DM) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      fetch('/api/combat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ state }) }).catch(() => {});
    }, 120);
  }

  // ── turn logic (mirrors the NPC tool) ──
  const isLiving = c => !(c && c.hp !== null && c.hp !== undefined && c.hp <= 0);
  const initKey = c => (c.init === null || c.init === undefined) ? -Infinity : c.init;   // no-score → bottom
  // Monster group (a pack run from the NPC tool): summarise living count and total HP.
  // Returns null for ordinary combatants. The group's `init` is already the members'
  // average — the server keeps it in sync — so sorting needs no special case here.
  function groupSummary(c) {
    if (!c || !c.isGroup || !Array.isArray(c.members)) return null;
    const inPack = c.members.filter(m => !m.splitNpcId);
    let hp = 0, hpMax = 0;
    inPack.forEach(m => {
      if (typeof m.hp === 'number')    hp    += Math.max(0, m.hp);
      if (typeof m.hpMax === 'number') hpMax += m.hpMax;
    });
    return {
      // Same as the row's dead flag: a member with no numbers still reports whether
      // it is down, so the "x3 still standing" count works in a player's view.
      living: inPack.filter(m => !((m.hp !== null && m.hp !== undefined && m.hp <= 0) || m.down)).length,
      total: inPack.length, hp, hpMax
    };
  }
  function sortCombat() {
    const active = state.combatants[state.activeIdx];
    state.combatants.sort((a, b) => (initKey(b) - initKey(a)));
    if (active) state.activeIdx = Math.max(0, state.combatants.indexOf(active));
  }
  function step(dir) {
    if (!IS_DM || !state.combatants.length) return;
    const n = state.combatants.length;
    if (!state.combatants.some(isLiving)) return;
    let idx = state.activeIdx, guard = 0;
    do {
      idx += dir;
      if (idx >= n) { idx = 0; state.round++; }
      else if (idx < 0) { idx = n - 1; state.round = Math.max(1, state.round - 1); }
      guard++;
    } while (!isLiving(state.combatants[idx]) && guard <= n);
    state.activeIdx = idx; render(); saveState();
  }
  /* Pull every party member into the order, exactly as the NPC tool's Start does.
     Without this the panel bailed on an empty list, so pressing Start in the map
     tool appeared to do nothing at all — the players were never added.

     Players enter with no score (init = null) and sort to the bottom until each
     rolls their own Initiative, which sets it and reorders. HP is left null here:
     this panel has no sheet open to read it from, and the per-combatant endpoint
     fills it in as soon as a player's sheet syncs. */
  function autoIncludePlayers() {
    return fetch('/api/npc-sheets', { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        var added = 0;
        (d.sheets || []).filter(function (s) { return s.inParty; }).forEach(function (s) {
          if (state.combatants.some(function (c) { return c.npcId === s.npcId; })) return;
          // The sheet list carries ac AND hp/hpMax, so the shield and the current
          // HP both show from the moment combat starts, with no sheet open. HP used
          // to be left null here and only filled in when a sheet happened to sync,
          // which meant the party's rows were blank exactly when the fight began.
          var pMax = parseHp(s.hpMax);
          var pCur = parseHp(s.hp);
          state.combatants.push({
            npcId: s.npcId, name: s.name || 'Player', init: null,
            hp: (pCur === null ? pMax : pCur), hpMax: pMax,
            isPlayer: true, ac: s.ac || '', conditions: [], attacks: []
          });
          added++;
        });
        return added;
      })
      .catch(function () { return 0; });
  }

  /* ── Quick-add a creature to the initiative order ────────────────────────────
     The panel travels with the map and combat tools, which have no sheet open, so
     it fetches what it needs from the sheet itself: HP, the Dex modifier for the
     roll, and the monster's actions. Like addToCombat() in the NPC tool, a score
     rolled BEFORE the add (pendingInitRolls) wins over a fresh roll, so adding a
     creature that already rolled doesn't throw its number away. */
  var _addOpen = false, _addSheets = null;

  // "11 (2d8 + 2)" -> 11. Monster HP is stored as the printed string.
  function parseHp(v) {
    if (typeof v === 'number') return v;
    var m = String(v == null ? '' : v).match(/-?\d+/);
    return m ? parseInt(m[0], 10) : null;
  }
  function abilityMod(score) {
    var n = parseInt(score, 10);
    return isNaN(n) ? 0 : Math.floor((n - 10) / 2);
  }

  // Pull the combat-relevant bits out of a full sheet (DM view returns everything).
  // The DM edits anyone's HP; a player edits only their own character's. Matches the
  // server's dmOrOwner rule on /api/combat/combatant/:id, so the UI never offers an
  // edit the server would refuse.
  function canEditHp(c) {
    if (!c || c.isGroup) return false;
    return IS_DM || isMine(c.npcId);
  }

  // Write a new current HP: to the combat entry (so every open panel updates), and to
  // the creature's own sheet (so the number survives leaving combat and shows on the
  // monster/character sheet). The two directions are symmetrical — the NPC tool posts
  // the same way when HP is edited on the sheet.
  function setCombatantHp(c, n) {
    c.hp = n;                          // optimistic, so the row updates immediately
    render();
    fetch('/api/combat/combatant/' + encodeURIComponent(c.npcId), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hp: n })
    }).catch(() => {});
    fetch('/api/npc-sheet/' + encodeURIComponent(c.npcId) + '/hp', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hpCurrent: n })
    }).catch(() => {});
  }

  function sheetCombatInfo(sheet) {
    var isMonster = sheet.type === 'monster';
    var md = sheet.monsterData || {}, cd = sheet.charData || {};
    if (isMonster) {
      // Max comes from the stat block's "Hit Points"; current is tracked separately on
      // the monster sheet so damage survives leaving and rejoining combat. A blank
      // current means undamaged.
      var hpMax = parseHp(md.hp);
      var hpCur = parseHp(md.hpCurrent);
      var hp = (hpCur === null) ? hpMax : hpCur;
      return {
        hp: hp, hpMax: hpMax, isPlayer: false, initMod: abilityMod(md.ms_dex), ac: md.ac,
        attacks: (md.actions || []).map(function (a) {
          return { name: a.name || 'Attack', toHit: a.toHit, damage: a.damage, damageType: a.damageType,
                   range: a.range, rangeKind: a.rangeKind, rangeAssumed: a.rangeAssumed,
                   notes: a.notes || a.text || '' };
        })
      };
    }
    var cur = parseHp(cd.hpCurrent), max = parseHp(cd.hpMax);
    return {
      hp: cur === null ? max : cur, hpMax: max, isPlayer: !!sheet.inParty, ac: cd.ac,
      // charData.initiative is the sheet's own initiative bonus when set.
      initMod: cd.initiative != null && cd.initiative !== '' ? (parseInt(cd.initiative, 10) || 0) : abilityMod(cd.dex),
      attacks: []   // character attacks are derived from equipment by the NPC tool; not available here
    };
  }

  function addCombatantById(npcId, name) {
    if (!IS_DM) return;
    if (state.combatants.some(function (c) { return c.npcId === npcId; })) return;   // already in
    fetch('/api/npc-sheet/' + encodeURIComponent(npcId), { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        var sheet = d.sheet || {};
        var info = sheetCombatInfo(sheet);
        var entry = {
          npcId: npcId, name: sheet.name || name || 'Creature', init: null,
          hp: info.hp, hpMax: info.hpMax, isPlayer: info.isPlayer, ac: info.ac,
          conditions: [], attacks: info.attacks
        };
        // pendingInitRolls (the NPC tool's "rolled before being added" memory) is that
        // tool's own state and isn't reachable from here, so this always rolls fresh.
        // Re-rolling from the creature's row afterwards overwrites it either way.
        var roll = 1 + Math.floor(Math.random() * 20);
        entry.init = roll + info.initMod;
        if (window.DiceRoll) DiceRoll.emit({
          who: entry.name, action: 'Initiative (enters combat)', total: entry.init,
          detail: 'd20[' + roll + '] ' + (DiceRoll.fmtMod ? DiceRoll.fmtMod(info.initMod) : info.initMod), extra: null
        });
        state.combatants.push(entry);
        sortCombat(); _addOpen = false; render(); saveState();
      })
      .catch(function () { _addOpen = false; render(); });
  }

  /* ── "group wolf 3" in the search box ────────────────────────────────────────
     Typing a query that starts with "group" switches the picker into pack mode: the
     matching template spawns a GROUP sheet instead of a single monster. A trailing
     number is the size; without one the DM is asked. Everything after "group" and
     before the optional count is the monster name, so "group dire wolf 4" works. */
  function parseGroupQuery(raw) {
    var m = String(raw || '').trim().match(/^group\b\s*(.*)$/i);
    if (!m) return null;
    var rest = m[1].trim();
    var count = null;
    var num = rest.match(/\s+(\d+)$/);           // trailing count, e.g. "wolf 3"
    if (num) { count = parseInt(num[1], 10); rest = rest.slice(0, num.index).trim(); }
    return { name: rest, count: count };
  }

  // Spawn a pack and put it in the order as ONE entry. Each member rolls its own
  // initiative (the group's score is the average of those, floored - see the panel's
  // groupInitiative), its own HP comes from the server's hit-dice roll.
  function spawnGroupAndAdd(t, count, item) {
    if (item && item.classList.contains('cp-add-busy')) return;
    if (item) item.classList.add('cp-add-busy');
    fetch('/api/monster-templates/' + encodeURIComponent(t.templateId) + '/spawn-group', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ count: count })
    })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (!d || !d.ok) throw new Error((d && d.error) || 'spawn failed');
        if (state.combatants.some(function (c) { return c.npcId === d.npcId; })) return;
        // Roll each member separately, so the pack's average is built from real rolls
        // and the per-member table shows what each one got.
        var initMod = abilityMod((t && t.ms_dex) || 0);
        var members = (d.members || []).map(function (m) {
          var roll = 1 + Math.floor(Math.random() * 20);
          return Object.assign({}, m, { init: roll + initMod });
        });
        // The pack's score is the average of the members' rolls, floored — the same rule
        // the server applies in groupInitiative(). Computed here too so the entry sorts
        // into the right slot immediately, before the state round-trip.
        var scores = members.map(function (m) { return +m.init; });
        var avg = scores.length ? Math.floor(scores.reduce(function (a, b) { return a + b; }, 0) / scores.length) : null;
        // The whole pack shares one stat block, so any member's ac is the pack's ac.
        var entry = {
          npcId: d.npcId, name: d.name + ' ×' + d.count, init: avg,
          hp: null, hpMax: null, isPlayer: false, conditions: [], attacks: [],
          ac: (members[0] || {}).ac,
          isGroup: true, expanded: false, members: members
        };
        state.combatants.push(entry);
        if (window.DiceRoll) DiceRoll.emit({
          who: d.name + ' ×' + d.count, action: 'Initiative (pack enters combat)',
          total: avg,
          detail: members.map(function (m) { return m.init; }).join(', '),
          extra: 'Average of ' + members.length + ' rolls, rounded down', hidden: true
        });
        sortCombat(); _addOpen = false; _addQ = ''; render(); saveState();
      })
      .catch(function () { if (item) item.classList.remove('cp-add-busy'); });
  }

  // The picker: existing sheets first, then monster templates (which spawn a fresh
  // monster, so a wandering wolf can be dropped into the fight without leaving the map).
  var _addQ = '';
  function renderAddPicker(list) {
    var wrap = document.createElement('div');
    wrap.className = 'cp-add-panel';
    var inHere = {};
    state.combatants.forEach(function (c) { inHere[c.npcId] = true; });

    var search = document.createElement('input');
    search.className = 'cp-add-search'; search.id = 'cp-add-search';
    search.type = 'text'; search.value = _addQ;
    search.placeholder = 'Search — or "group wolf 3"';
    search.title = 'Type a name to add one creature, or "group <monster> [count]" to add a pack.';
    search.addEventListener('input', function () {
      _addQ = search.value;
      var box = wrap.querySelector('.cp-add-results');
      if (box) fillAddResults(box, inHere);
    });
    // Enter adds the first match — the fast path for "goblin<enter>".
    search.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') { _addOpen = false; _addQ = ''; render(); return; }
      if (ev.key !== 'Enter') return;
      var first = wrap.querySelector('.cp-add-item');
      if (first) first.click();
    });
    wrap.appendChild(search);

    var results = document.createElement('div');
    results.className = 'cp-add-results';
    wrap.appendChild(results);
    list.appendChild(wrap);

    if (!_addSheets) {
      results.innerHTML = '<div class="cp-add-hint">Loading…</div>';
      Promise.all([
        fetch('/api/npc-sheets', { cache: 'no-store' }).then(function (r) { return r.json(); }).catch(function () { return {}; }),
        fetch('/api/monster-templates', { cache: 'no-store' }).then(function (r) { return r.json(); }).catch(function () { return {}; })
      ]).then(function (res) {
        _addSheets = { sheets: res[0].sheets || [], templates: res[1].templates || [] };
        if (_addOpen) fillAddResults(results, inHere);
      });
    } else {
      fillAddResults(results, inHere);
    }
  }

  function fillAddResults(box, inHere) {
    if (!_addSheets) return;
    var box_q = (_addQ || '').toLowerCase().trim();
    box.innerHTML = '';
    var n = 0;

    // "group <monster> [count]" → pack mode: only templates match, and picking one
    // spawns a group rather than a single monster.
    var grp = parseGroupQuery(_addQ);
    if (grp) {
      var gq = grp.name.toLowerCase();
      var hits = (_addSheets.templates || []).filter(function (t) {
        return !gq || (t.name || '').toLowerCase().indexOf(gq) >= 0;
      });
      box.appendChild(elText('div', 'cp-add-group',
        grp.count ? ('Add a group of ' + grp.count) : 'Add a group — pick the monster'));
      if (!gq) {
        box.appendChild(elText('div', 'cp-add-hint', 'Type a monster name after "group".'));
        return;
      }
      hits.slice(0, 60).forEach(function (t) {
        var it = document.createElement('div');
        it.className = 'cp-add-item cp-add-tpl';
        it.innerHTML = '<span class="cp-add-name"></span><span class="cp-add-kind"></span>';
        it.querySelector('.cp-add-name').textContent = t.name || '(unnamed)';
        it.querySelector('.cp-add-kind').textContent = grp.count ? ('×' + grp.count) : 'group';
        it.addEventListener('click', function () {
          var c = grp.count;
          if (!c) {
            // No count typed — ask. The server clamps to 2..60; mirror that here so the
            // prompt rejects nonsense rather than silently correcting it.
            var ans = window.prompt('How many ' + (t.name || 'monsters') + ' in the group?', '4');
            if (ans === null) return;                     // cancelled
            c = parseInt(ans, 10);
            if (!c || c < 2 || c > 60) { window.alert('Enter a number between 2 and 60.'); return; }
          }
          spawnGroupAndAdd(t, c, it);
        });
        box.appendChild(it);
      });
      if (!hits.length) box.appendChild(elText('div', 'cp-add-hint', 'No monster matches "' + grp.name + '".'));
      return;
    }

    var q = box_q;

    /* Two sections, each with a heading. An already-spawned monster shows up as a SHEET
       here and as its TEMPLATE below - same name, different meaning (add this creature /
       create another one). The headings are what stop that reading as a duplicate. */
    var sheetHits = _addSheets.sheets.filter(function (sh) {
      return !inHere[sh.npcId] && (!q || (sh.name || '').toLowerCase().indexOf(q) >= 0);
    });
    if (sheetHits.length) box.appendChild(elText('div', 'cp-add-group', 'Existing creatures'));

    _addSheets.sheets.forEach(function (sh) {
      if (inHere[sh.npcId]) return;                                   // already fighting
      if (q && (sh.name || '').toLowerCase().indexOf(q) < 0) return;
      if (n++ > 60) return;
      var it = document.createElement('div');
      it.className = 'cp-add-item';
      it.innerHTML = '<span class="cp-add-name"></span><span class="cp-add-kind"></span>';
      it.querySelector('.cp-add-name').textContent = sh.name || '(unnamed)';
      it.querySelector('.cp-add-kind').textContent = sh.type === 'monster' ? 'monster' : (sh.inParty ? 'party' : 'npc');
      it.addEventListener('click', function () { addCombatantById(sh.npcId, sh.name); });
      box.appendChild(it);
    });

    var tplHits = (_addSheets.templates || []).filter(function (t) {
      return !q || (t.name || '').toLowerCase().indexOf(q) >= 0;
    });
    if (tplHits.length) box.appendChild(elText('div', 'cp-add-group', 'Monster library — creates a new creature'));

    tplHits.forEach(function (t) {
      if (n++ > 120) return;
      var it = document.createElement('div');
      it.className = 'cp-add-item cp-add-tpl';
      it.innerHTML = '<span class="cp-add-name"></span><span class="cp-add-kind">new</span>';
      it.querySelector('.cp-add-name').textContent = t.name || '(unnamed)';
      it.addEventListener('click', function () { spawnAndAdd(t, it); });
      box.appendChild(it);
    });

    if (!box.children.length) box.innerHTML = '<div class="cp-add-hint">Nothing matches.</div>';
  }

  // Template picked → spawn a real monster sheet (auto-numbered by the server), then add it.
  function spawnAndAdd(t, it) {
    if (it.classList.contains('cp-add-busy')) return;
    it.classList.add('cp-add-busy');
    fetch('/api/monster-templates/' + encodeURIComponent(t.templateId) + '/spawn', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({})
    })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (!d || !d.npcId) throw new Error('spawn failed');
        if (_addSheets) _addSheets.sheets.push({ npcId: d.npcId, name: d.name, type: 'monster' });
        addCombatantById(d.npcId, d.name);
      })
      .catch(function () { it.classList.remove('cp-add-busy'); });
  }

  /* Split one monster out of a pack. The server does the real work (creates the
     standalone sheet, copies the member's CURRENT hp/hpMax and initiative onto the new
     combatant, and marks the member splitNpcId so the pack drops by one) - so the HP
     genuinely moves rather than being duplicated. Here we pick which member leaves and,
     on the map, drop its token beside the pack's.

     Which member: the healthiest one still standing. Splitting the nearly-dead one is
     rarely what the DM wants, and it keeps the pack's remaining HP predictable. */
  function splitFromGroup(c) {
    if (!IS_DM || !c || !c.isGroup) return;
    const pool = (c.members || []).filter(m => !m.splitNpcId && !(m.hp !== null && m.hp !== undefined && m.hp <= 0));
    if (pool.length < 2) return;   // never empty the pack entirely
    const pick = pool.slice().sort((a, b) => (b.hp ?? 0) - (a.hp ?? 0))[0];
    fetch('/api/combat/group/' + encodeURIComponent(c.npcId) + '/split', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ memberId: pick.id })
    })
      .then(r => r.json())
      .then(d => {
        if (!d || !d.ok) return;
        // On the map tool, give the new monster a token next to the pack's.
        if (typeof window.placeSplitToken === 'function') {
          window.placeSplitToken(c.npcId, d.npcId, pick.name, null, null);
        }
        if (window.DiceRoll) DiceRoll.emit({
          who: pick.name, action: 'Splits from the pack',
          total: pick.init, detail: (pick.hp ?? '?') + ' HP', extra: null, hidden: true
        });
      })
      .catch(() => {});
  }

  function startCombat() {
    if (!IS_DM) return;
    // Add the party first, THEN check whether there is anything to run.
    autoIncludePlayers().then(function () {
      if (!state.combatants.length) { render(); return; }
      sortCombat(); state.active = true; state.round = 1; state.activeIdx = 0;
      if (state.combatants[0] && state.combatants[0].hp !== null && state.combatants[0].hp <= 0) step(1);
      render(); saveState();
    });
  }
  function endCombat() { if (!IS_DM) return; state.active = false; render(); saveState(); }
  function removeCombatant(npcId) {
    if (!IS_DM) return;
    const i = state.combatants.findIndex(c => c.npcId === npcId);
    if (i < 0) return;
    state.combatants.splice(i, 1);
    // Removing an earlier entry shifts the active index down by one — keep the highlight
    // on the same creature (then clamp).
    if (i < state.activeIdx) state.activeIdx--;
    if (state.activeIdx >= state.combatants.length) state.activeIdx = 0;
    render(); saveState();
  }
  function editInit(cell, idx) {
    const c = state.combatants[idx]; if (!c) return;
    const inp = document.createElement('input');
    inp.type = 'number'; inp.className = 'cp-init-edit'; inp.value = c.init;
    cell.replaceWith(inp); inp.focus(); inp.select();
    let done = false;
    const commit = (save) => {
      if (done) return; done = true;
      if (save) { const v = parseInt(inp.value, 10); if (Number.isFinite(v)) c.init = v; sortCombat(); saveState(); }
      render();
    };
    inp.addEventListener('blur', () => commit(true));
    inp.addEventListener('keydown', e => { if (e.key === 'Enter') commit(true); else if (e.key === 'Escape') commit(false); });
  }

  // ── mutual exclusion between the two docked panels ──
  function closeOthers(keep) {
    const ip = document.getElementById('cp-init-panel'), ap = document.getElementById('cp-atk-panel');
    if (keep !== 'init' && ip) ip.classList.add('cp-collapsed');
    if (keep !== 'atk' && ap && !ap.classList.contains('cp-collapsed')) { ap.classList.add('cp-collapsed'); atkPanelToggled(); }
  }

  // ── build the docked panels ──
  function build() {
    if (document.getElementById('cp-init-panel')) return;
    const style = document.createElement('style'); style.textContent = CSS; document.head.appendChild(style);

    if (WANT_INIT) {
      const initP = document.createElement('div');
      initP.id = 'cp-init-panel'; initP.className = 'cp-panel cp-collapsed';
      initP.innerHTML =
        '<button class="cp-handle cp-handle-init" title="Show / hide initiative">⚑<span>INITIATIVE</span></button>' +
        '<div class="cp-inner">' +
        '  <div class="cp-head"><span>Initiative</span><span class="cp-round">Round <span id="cp-round-num">1</span></span></div>' +
        '  <div class="cp-controls" id="cp-controls"></div>' +
        '  <div class="cp-list" id="cp-init-list"></div>' +
        '</div>';
      document.body.appendChild(initP);
      initP.querySelector('.cp-handle').addEventListener('click', () => {
        const opening = initP.classList.contains('cp-collapsed');
        initP.classList.toggle('cp-collapsed');
        if (opening) closeOthers('init');
      });
    }

    if (WANT_ATK) {
      const atkP = document.createElement('div');
      atkP.id = 'cp-atk-panel'; atkP.className = 'cp-panel cp-collapsed';
      // Always docked above the ROLLS panel (bottom:118 vs ROLLS at bottom:16).
      atkP.innerHTML =
        '<button class="cp-handle cp-handle-atk" title="Show / hide attacks">⚔<span>ATTACKS</span></button>' +
        '<div class="cp-inner">' +
        '  <div class="cp-head"><span id="cp-atk-title">Attacks</span></div>' +
        '  <div class="cp-list" id="cp-atk-list"></div>' +
        '</div>';
      document.body.appendChild(atkP);
      atkP.querySelector('.cp-handle').addEventListener('click', () => {
        const opening = atkP.classList.contains('cp-collapsed');
        atkP.classList.toggle('cp-collapsed');
        if (opening) closeOthers('atk');
        atkPanelToggled();
      });
    }
  }

  function render() {
    build();
    renderAttacks();   // attacks panel renders independently of the init panel
    const list = document.getElementById('cp-init-list');
    const roundEl = document.getElementById('cp-round-num');
    const controls = document.getElementById('cp-controls');
    if (!list) return;   // no init panel on this host (attacks-only) — attacks already rendered
    if (roundEl) roundEl.textContent = state.round;

    if (controls) {
      controls.innerHTML = '';
      if (IS_DM) {
        if (!state.active) {
          const s = mkBtn('▶ Start', 'cp-start', startCombat); controls.appendChild(s);
        } else {
          controls.appendChild(mkBtn('◀ Prev', '', () => step(-1)));
          controls.appendChild(mkBtn('Next ▶', '', () => step(1)));
          controls.appendChild(mkBtn('End', 'cp-end', endCombat));
        }
        // Available before AND during combat: reinforcements arrive mid-fight.
        controls.appendChild(mkBtn(_addOpen ? '× Close' : '+ Add', 'cp-add', function () {
          _addOpen = !_addOpen; render();
          if (_addOpen) setTimeout(function () {
            var f = document.getElementById('cp-add-search'); if (f) f.focus();
          }, 30);
        }));
      } else {
        controls.appendChild(elText('div', 'cp-controls-ro', state.active ? 'Combat in progress' : 'No combat active'));
      }
    }

    list.innerHTML = '';
    if (_addOpen && IS_DM) renderAddPicker(list);
    if (!state.combatants.length) {
      list.insertAdjacentHTML('beforeend', '<div class="cp-empty">No combatants yet.</div>');
      return;
    }
    state.combatants.forEach((c, i) => {
      // A player's copy of a monster has no HP numbers, so "dead" comes from the
      // boolean the server sends instead: the row still greys out when a creature
      // drops, without revealing the number it dropped at.
      const dead = (c.hp !== null && c.hp !== undefined && c.hp <= 0) || !!c.down;
      const isActive = state.active && i === state.activeIdx;
      const row = document.createElement('div');
      row.className = 'cp-row' + (isActive ? ' cp-active' : '') + (dead ? ' cp-dead' : '') + (c.isPlayer ? ' cp-player' : '') + hpClass(c);

      const noScore = (c.init === null || c.init === undefined);   // player who hasn't rolled yet
      // A group's score is DERIVED (the average of its members' own rolls), so it isn't
      // editable here — typing over it would just be recomputed away. Edit members in the
      // NPC tool's initiative panel instead.
      const editable = IS_DM && !c.isGroup;
      const initEl = document.createElement('span');
      initEl.className = 'cp-init' + (editable ? '' : ' cp-readonly') + (noScore ? ' cp-noscore' : '');
      initEl.textContent = noScore ? '—' : c.init;
      if (editable) { initEl.title = noScore ? 'No score yet — click to set (reorders)' : 'Click to edit — reorders'; initEl.addEventListener('click', () => editInit(initEl, i)); }
      else if (c.isGroup) { initEl.title = 'Average of the pack’s individual rolls — edit them in the NPC tool'; }
      row.appendChild(initEl);

      const nameWrap = document.createElement('div'); nameWrap.className = 'cp-name-wrap';
      const nameEl = document.createElement('span'); nameEl.className = 'cp-name'; nameEl.textContent = c.name;
      nameEl.title = c.name + (c.isPlayer ? ' (player)' : '');
      nameWrap.appendChild(nameEl);
      // A monster group: show how many are still standing. The per-member table lives in the
      // NPC tool (where the DM runs the pack); here it is a read-only summary.
      const grp = groupSummary(c);
      if (grp) {
        const cnt = document.createElement('span');
        cnt.style.cssText = 'font-size:.6rem;color:#c8a052;background:rgba(200,110,30,.18);border:1px solid rgba(200,110,30,.4);border-radius:8px;padding:0 5px;white-space:nowrap';
        cnt.textContent = '×' + grp.living;
        cnt.title = grp.living + ' of ' + grp.total + ' still standing';
        nameWrap.appendChild(cnt);
      }
      const tag = hpTag(c);
      if (tag) nameWrap.appendChild(tag);
      const conds = condDots(c.conditions);
      if (conds) nameWrap.appendChild(conds);
      row.appendChild(nameWrap);

      // A pack shows its total and stays read-only — members are edited in the group
      // table. A single combatant gets an editable current-HP box that writes back to
      // the creature's sheet, so damage entered here shows on the monster sheet and
      // damage entered there shows here.
      if (!canSeeStats(c)) {
        // A monster, seen by a player: no HP cell at all. The column still exists
        // (an empty span keeps the row's grid aligned with everyone else's) but it
        // carries no number, and no bloodied/dying tag was added above either.
        const hpEl = document.createElement('span');
        hpEl.className = 'cp-hp cp-hp-unknown';
        hpEl.title = 'Unknown';
        hpEl.textContent = '';
        row.appendChild(hpEl);
      } else if (grp) {
        const hpEl = document.createElement('span');
        hpEl.className = 'cp-hp' + (dead ? ' cp-hp-zero' : '');
        hpEl.textContent = grp.hpMax ? (grp.hp + '/' + grp.hpMax) : '';
        hpEl.title = 'Total HP across the pack';
        row.appendChild(hpEl);
      } else if (canEditHp(c)) {
        const wrap = document.createElement('span');
        wrap.className = 'cp-hp cp-hp-edit' + (dead ? ' cp-hp-zero' : '');
        const inp = document.createElement('input');
        inp.className = 'cp-hp-in'; inp.type = 'text'; inp.inputMode = 'numeric';
        inp.value = (c.hp === null || c.hp === undefined) ? '' : String(c.hp);
        inp.title = 'Current HP — edit to apply damage or healing';
        inp.addEventListener('click', ev => ev.stopPropagation());   // don't select the row
        const commit = () => {
          const raw = inp.value.trim();
          const n = raw === '' ? null : (parseInt(raw, 10));
          if (raw !== '' && !Number.isFinite(n)) { inp.value = c.hp == null ? '' : String(c.hp); return; }
          if (n === c.hp) return;
          setCombatantHp(c, n);
        };
        inp.addEventListener('change', commit);
        inp.addEventListener('keydown', ev => {
          if (ev.key === 'Enter')  { ev.preventDefault(); inp.blur(); }
          if (ev.key === 'Escape') { ev.preventDefault(); inp.value = c.hp == null ? '' : String(c.hp); inp.blur(); }
        });
        wrap.appendChild(inp);
        if (c.hpMax) { const m = document.createElement('span'); m.className = 'cp-hp-max'; m.textContent = '/' + c.hpMax; wrap.appendChild(m); }
        row.appendChild(wrap);
      } else {
        const hpEl = document.createElement('span');
        hpEl.className = 'cp-hp' + (dead ? ' cp-hp-zero' : '');
        hpEl.textContent = (c.hp === null || c.hp === undefined) ? '' : (dead ? '✖ 0' : c.hp + (c.hpMax ? '/' + c.hpMax : ''));
        row.appendChild(hpEl);
      }

      // AC, in a shield, between the HP and the token marker. Monster AC is stored as the
      // printed string ("15 (chain mail)"), so only the leading number goes in the shield —
      // the full text stays on the tooltip. Nothing is drawn when the sheet has no AC.
      const acEl = acBadge(c);
      if (acEl) row.appendChild(acEl);

      if (IS_DM) {
        // Token marker: a small hex with a T in it. Filled when this creature already has
        // a token on the open map, hollow when it doesn't; clicking places one. Only shown
        // where a map is present to place onto (the NPC tool has no map).
        if (typeof window.tokenStateFor === 'function') {
          const st = window.tokenStateFor(c.npcId);
          const tk = document.createElement('button');
          tk.className = 'cp-token' + (st.placed ? ' cp-token-on' : '');
          tk.innerHTML = TOKEN_HEX_SVG;
          tk.title = st.placed ? 'On the map — click to re-place' : 'Place a token on the map';
          tk.addEventListener('click', ev => {
            ev.stopPropagation();
            window.placeTokenForCombatant(c.npcId, c.name);
          });
          row.appendChild(tk);
        }
        // Split one monster out of the pack: it becomes its own combatant (same
        // initiative, carrying its own HP) and the pack drops by one.
        if (grp && grp.living > 1) {
          const sp = document.createElement('button');
          sp.className = 'cp-split'; sp.textContent = '⤴'; 
          sp.title = 'Split one ' + c.name.replace(/\s*×\d+$/, '') + ' out of the pack';
          sp.addEventListener('click', ev => { ev.stopPropagation(); splitFromGroup(c); });
          row.appendChild(sp);
        }
        const rm = document.createElement('button'); rm.className = 'cp-remove'; rm.textContent = '✕'; rm.title = 'Remove from combat';
        rm.addEventListener('click', () => removeCombatant(c.npcId));
        row.appendChild(rm);
      }
      list.appendChild(row);
    });
  }

  // ── AC shield ──────────────────────────────────────────────────────────────
  // Returns null (draw nothing) when the creature has no AC on its sheet, so a
  // player who hasn't filled one in doesn't get an empty shield.
  function acBadge(c) {
    if (!canSeeStats(c)) return null;
    const raw = (c && c.ac !== null && c.ac !== undefined) ? String(c.ac).trim() : '';
    if (!raw) return null;
    const m = raw.match(/-?\d+/);
    if (!m) return null;
    const wrap = document.createElement('span');
    wrap.className = 'cp-ac';
    wrap.title = 'AC ' + raw;
    wrap.innerHTML = AC_SHIELD_SVG;
    const num = document.createElement('span');
    num.className = 'cp-ac-num';
    num.textContent = m[0];
    wrap.appendChild(num);
    return wrap;
  }

  // A monster's AC and HP belong to the DM. The server already strips them from a
  // player's copy of the combat state, so this is not what keeps them secret — it
  // is here so the panel never draws an empty shield or a stray "bloodied" tag from
  // a stale row, and so the rule is visible where the drawing happens. A player
  // character's numbers are always shown: the party tracks its own HP.
  function canSeeStats(c) {
    return IS_DM || !c || !!c.isPlayer;
  }

  // ── HP indicators (Part 5): bloodied ≤50%, dying ≤10% (and not dead at 0) ──
  function hpStatus(c) {
    if (!canSeeStats(c)) return '';
    if (c.hp === null || c.hp === undefined || !c.hpMax || c.hpMax <= 0) return '';
    if (c.hp <= 0) return '';                       // dead is handled separately (greyed)
    const pct = c.hp / c.hpMax;
    if (pct <= 0.10) return 'dying';
    if (pct <= 0.50) return 'bloodied';
    return '';
  }
  function hpClass(c) { const s = hpStatus(c); return s ? ' cp-' + s : ''; }
  function hpTag(c) {
    const s = hpStatus(c); if (!s) return null;
    const t = document.createElement('span'); t.className = 'cp-hptag cp-tag-' + s;
    t.textContent = s === 'dying' ? 'dying' : 'bloodied'; t.title = s === 'dying' ? 'At or below 10% HP' : 'At or below 50% HP';
    return t;
  }

  // ── conditions (Part 6): colored dots on init rows (colours mirror the NPC tool) ──
  const CONDITION_COLORS = {
    blinded: '#5a6b8c', charmed: '#d46aa8', deafened: '#7d7d7d', frightened: '#9c6ad4',
    grappled: '#b5852a', incapacitated: '#8a8a8a', invisible: '#4aa6c0', paralyzed: '#c0522a',
    petrified: '#6b7a6b', poisoned: '#4a9c4a', prone: '#a08040', restrained: '#c08a3a',
    stunned: '#c0a040', unconscious: '#3a4a6a', exhaustion: '#8a4a4a',
    'liquid courage': '#b9741f', hangover: '#6f7d3a'    // the drinking rules (homebrew)
  };
  function condName(id) { return id ? id.charAt(0).toUpperCase() + id.slice(1) : ''; }
  function condDots(conds) {
    if (!Array.isArray(conds) || !conds.length) return null;
    const wrap = document.createElement('span'); wrap.className = 'cp-cond-dots';
    conds.forEach(id => {
      const dot = document.createElement('span'); dot.className = 'cp-cond-dot';
      dot.style.background = CONDITION_COLORS[id] || '#888'; dot.title = condName(id);
      wrap.appendChild(dot);
    });
    return wrap;
  }

  // ── dice ──
  // No dice math lives here: the shared roller reads the damage text and rolls. (This file
  // used to carry a smaller copy of it, which knew nothing of the house crit rule: a crit
  // rolled from this panel dealt plain damage.) Null while the roller is not on the page.
  function rollExpression(expr, crit, opts) {
    const DR = dice();
    return DR ? DR.rollExpression(expr, crit, opts) : null;
  }

  // ── crit memory (the house rule, as on the sheet) ──
  // An attack roll that crits is remembered for that creature's attack; the NEXT damage roll
  // of the same attack doubles its dice with the first die maxed, and the memory is cleared.
  // Keyed by creature as well as attack: two wolves both have a Bite.
  const _critPending = {};
  const critKey = (npcId, a) => npcId + '|' + (a.name || '') + '|' + (a.source || '');

  // What a creature's conditions do to its attack rolls: { mode, causes }. The same answer
  // its sheet gives (conditionAttackMode / attackModeCauses in npc_tool.html, from the
  // atkDis / atkAdv flags of CONDITIONS_5E — a unit test keeps these two lists equal to
  // those flags). Disadvantage wins over advantage, as there. Exhaustion is not here: the
  // level decides (3 or more), and the combat state carries the conditions' names only.
  const ATK_DIS_CONDITIONS = ['blinded', 'frightened', 'poisoned', 'prone', 'restrained'];
  const ATK_ADV_CONDITIONS = ['invisible'];
  function conditionAttackMode(conds) {
    const list = Array.isArray(conds) ? conds : [];
    const dis = list.filter(id => ATK_DIS_CONDITIONS.includes(id)), adv = list.filter(id => ATK_ADV_CONDITIONS.includes(id));
    if (dis.length) return { mode: 'disadv', causes: dis.map(condName) };
    if (adv.length) return { mode: 'adv', causes: adv.map(condName) };
    return { mode: 'normal', causes: [] };
  }

  // One attack roll. Honours the attack's own crit range (a weapon that crits on 19-20, or a
  // class feature the sheet already counted in) and remembers a crit for the damage roll.
  // `conds` — the creature's conditions: when no advantage or disadvantage was picked by
  // hand they decide the roll, and the log says so (a pick made by hand always wins).
  // Returns what the roll log shows, or null while the dice roller is not on the page.
  function rollToHit(npcId, a, mode, label, conds) {
    const DR = dice();
    if (!DR) return null;
    const critFrom = parseInt(a.critRange, 10) || 20;
    const picked = (mode === 'adv' || mode === 'disadv') ? mode : 'normal';
    const cond = picked === 'normal' ? conditionAttackMode(conds).mode : 'normal';
    const r = DR.d20Check(intFrom(a.bonus), cond !== 'normal' ? cond : picked, critFrom);
    if (r.crit) _critPending[critKey(npcId, a)] = true; else delete _critPending[critKey(npcId, a)];
    return {
      action: a.name + (label || ' — attack'), total: r.total,
      detail: r.detail + (cond !== 'normal' ? ' (condition: ' + (cond === 'adv' ? 'advantage' : 'disadvantage') + ')' : '') +
              (r.crit ? (critFrom < 20 ? ' ✦ CRIT (' + critFrom + '-20)' : ' ✦ CRIT') : ''),
      extra: r.crit ? 'Critical hit!' : r.nat1 ? 'Critical miss!' : null
    };
  }

  // The attack's main damage: crit damage when its last attack roll crit, and the Great
  // Weapon Fighting reroll when the sheet sent one. Null when the text holds no dice (a
  // remembered crit then waits for a roll that does).
  function rollDamage(npcId, a) {
    const key = critKey(npcId, a), crit = !!_critPending[key];
    const r = rollExpression(a.damage, crit, a.reroll ? { rerollBelow: a.reroll } : null);
    if (!r) return null;
    delete _critPending[key];
    return { action: a.name + (crit ? ' — CRIT damage' : ' — damage'), total: r.total, detail: r.detail, extra: a.dmgType || null };
  }

  function emitRoll(who, action, total, detail, extra, mode) {
    var payload = { who, action, total, detail, extra: extra || null, mode: (mode === 'adv' || mode === 'disadv') ? mode : null };
    const DR = dice();
    if (DR && DR.emit) { DR.emit(payload); return; }
    fetch('/api/roll', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }).catch(() => {});
  }

  // ── attacks panel (Part 3) ──
  //   player → the full attacks window of the sheet they hold (renderAttacksPlayer);
  //   DM     → every NPC and monster in the order, one row each (renderAttacksDM).

  // ── the sheet's own ATTACKS window, inside this panel ──
  // The quick cards further down are a SNAPSHOT of a creature's attacks: a bonus and a
  // damage text. What rides on an attack — the spell slots and the level a spell is cast
  // at, Metamagic, Divine Smite, Sneak Attack, ammunition, concentration, conditions —
  // lives on the character sheet. Rather than keep a second, thinner copy of all that
  // here, the panel shows the sheet's own ATTACKS window in a frame
  // (npc_tool.html?embed=attacks): the same buttons, the same rules, the same spending.
  //
  // ONE frame exists at a time, and it is made only when the panel is open (it loads a
  // whole sheet). It has to stay where it stands in the page — a frame that is taken out
  // and put back loads its page again — so the list is never emptied with innerHTML:
  // clearAtkList() leaves the frame, and CSS `order` puts it in its place among the rows.
  //
  // A frame holds a live stream to the server of its own, and over plain http (the DM, on
  // localhost) a browser gives one address six connections for all its tabs. So the DM's
  // frame is dropped as soon as nothing shows it (row closed, quick cards chosen, panel
  // closed). A player's is kept once made: reloading it would forget the Metamagic they
  // had picked, and players come through the tunnel, where the limit does not apply.

  // The sheets this viewer may open: npcId → { name, type }. Read once, on demand.
  let _sheets = null, _sheetsAsked = false;
  const _sheetsRetried = {};   // an id the list did not know: the list is read once more for it
  function loadSheets() {
    if (_sheetsAsked) return;
    _sheetsAsked = true;
    fetch('/api/npc-sheets').then(r => r.json()).then(d => {
      const map = {};
      (d && Array.isArray(d.sheets) ? d.sheets : []).forEach(s => { map[slug(s.npcId)] = { name: s.name || s.npcId, type: s.type || 'character' }; });
      _sheets = map;
      renderAttacks();
    }).catch(() => { _sheetsAsked = false; });
  }
  // What is known of a creature's sheet; null when it has none (a monster added straight
  // from the library) or while the list is still on its way.
  function sheetInfo(npcId) {
    const id = slug(npcId);
    if (!id) return null;
    if (!_sheets) { loadSheets(); return null; }
    // A sheet made after the list was read: ask once more, then take "none" for an answer.
    if (!_sheets[id] && !_sheetsRetried[id]) { _sheetsRetried[id] = true; _sheetsAsked = false; loadSheets(); }
    return _sheets[id] || null;
  }

  // The address of a sheet's attacks window. A page opened with a player's ?key= (`search`
  // is the page's own query string) hands the key on, so the frame is that player too.
  function embedUrl(npcId, search) {
    const key = new URLSearchParams(search || '').get('key');
    return '/npcs/npc_tool.html?npc=' + encodeURIComponent(slug(npcId)) + '&embed=attacks' + (key ? '&key=' + encodeURIComponent(key) : '');
  }
  // How tall the frame is made: what its content asks for, within the room the panel has
  // left — and never under EMBED_MIN, so a cramped panel still shows a card or two (the
  // window scrolls inside the frame).
  const EMBED_MIN = 150;
  function embedHeight(content, room) {
    const want = Math.max(EMBED_MIN, Math.ceil(Number(content) || 0));
    return Math.max(EMBED_MIN, Math.min(want, Math.floor(Number(room) || 0)));
  }
  // The DM's open row: the full window, or the quick cards? What the DM picked for that
  // creature, when they did; otherwise the full window for a character sheet (slots,
  // class features) and the quick cards for a monster. Never the window without a sheet.
  const _dmFull = {};            // npcId → true / false: the DM's own pick
  function showsFullWindow(info, picked) {
    if (!info) return false;
    if (picked === true || picked === false) return picked;
    return info.type !== 'monster';
  }

  let _embed = null;             // the one frame: { el, frame, npcId, content }
  function embedElFor(npcId) {
    const id = slug(npcId);
    if (_embed && _embed.npcId === id) return _embed.el;
    dropEmbed();
    const el = document.createElement('div');
    el.className = 'cp-embed cp-embed-loading';
    const frame = document.createElement('iframe');
    frame.className = 'cp-embed-frame';
    frame.title = 'Attacks';
    frame.src = embedUrl(id, location.search);
    el.appendChild(frame);
    _embed = { el, frame, npcId: id, content: 0 };
    return el;
  }
  function dropEmbed() { if (_embed) { _embed.el.remove(); _embed = null; } }
  const atkPanelOpen = () => { const p = document.getElementById('cp-atk-panel'); return !!p && !p.classList.contains('cp-collapsed'); };
  // Size the frame: the panel's ceiling (the CSS: 100vh − 136px − 16px) less its head and
  // whatever else stands in the list. With many rows the DM's frame keeps a usable
  // height and the list scrolls instead.
  function fitEmbed() {
    if (!_embed || !_embed.el.isConnected || !atkPanelOpen()) return;
    const list = document.getElementById('cp-atk-list'), head = document.querySelector('#cp-atk-panel .cp-head');
    let used = (head ? head.offsetHeight : 0) + 16;
    Array.from(list.children).forEach(ch => { if (ch !== _embed.el) used += ch.offsetHeight + 4; });
    const room = window.innerHeight - 136 - 16 - used;
    _embed.frame.style.height = embedHeight(_embed.content, Math.max(room, IS_DM ? 260 : EMBED_MIN)) + 'px';
  }
  // The window in the frame says how tall its content is (reportEmbedSize in npc_tool.html).
  // Only OUR frame is listened to: same address, and the frame's own window.
  window.addEventListener('message', ev => {
    if (!_embed || ev.origin !== location.origin || ev.source !== _embed.frame.contentWindow) return;
    const d = ev.data;
    if (!d || d.type !== 'attacks-embed-size') return;
    _embed.content = Number(d.height) || 0;
    _embed.el.classList.remove('cp-embed-loading');
    fitEmbed();
  });
  window.addEventListener('resize', fitEmbed);

  // Empty the list, leaving the frame where it stands.
  function clearAtkList(box) {
    Array.from(box.children).forEach(ch => { if (!_embed || ch !== _embed.el) ch.remove(); });
  }
  // Show this sheet's window in the list, at `order` among the list's other children.
  // `under`: it hangs from the DM's row above it, drawn as that row's body.
  function placeEmbed(box, npcId, order, under) {
    const el = embedElFor(npcId);
    el.style.order = String(order);
    el.classList.toggle('cp-embed-under', !!under);
    if (el.parentNode !== box) box.appendChild(el);
    fitEmbed();
  }
  // The ATTACKS panel was opened or closed — by its handle, or by the other panel taking
  // its place. Opening is what makes the frame; closing ends the DM's (see above).
  function atkPanelToggled() {
    if (IS_DM && !atkPanelOpen()) dropEmbed();
    renderAttacks();
  }

  // ── attack-usage ranking (mirrors the NPC tool) ──
  // Featured cap per category; the most-used up to this many weapons/spells/others float to a
  // "Most used" section on top, the rest scroll below. Usage is the last-100 window the server
  // keeps per character. Tracked roll per category: weapon → attack-bonus button (or damage if
  // no bonus), spell → damage, trait/other → attack bonus if present else damage.
  const ATK_FEATURED_PER_CAT = 5;
  let _atkUsage = [];         // [{name,source,ts}] for the current attacks subject
  let _atkUsageFor = null;    // npcId the buffer was loaded for
  const _atkMode = {};        // remembered adv/dis per attack name (sticky across re-renders)
  function trackedButtonKind(a) {
    if (a.source === 'spell')  return a.damage ? 'dmg' : (a.heal ? 'heal' : (a.bonus ? 'atk' : null));
    if (a.bonus)  return 'atk';
    if (a.damage) return 'dmg';
    return null;
  }
  function atkUseCount(name) { let n = 0; for (const e of _atkUsage) if (e.name === name) n++; return n; }
  function loadAtkUsage(npcId) {
    if (!npcId) { _atkUsage = []; _atkUsageFor = null; renderAttacks(); return; }
    if (_atkUsageFor === npcId) return;                 // already have it
    _atkUsageFor = npcId;
    fetch('/api/attack-usage/' + encodeURIComponent(npcId)).then(r => r.json())
      .then(d => { if (_atkUsageFor === npcId) { _atkUsage = Array.isArray(d.events) ? d.events : []; renderAttacks(); } })
      .catch(() => {});
  }
  function recordAtkUse(npcId, a) {
    if (!npcId || !a || !a.name) return;
    _atkUsage.push({ name: a.name, source: a.source || 'trait', ts: Date.now() });
    while (_atkUsage.length > 100) _atkUsage.shift();
    fetch('/api/attack-usage', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ npcId: npcId, name: a.name, source: a.source || 'trait' }) }).catch(() => {});
    renderAttacks();
  }

  /* Which creature's attacks are expanded in the DM's list. Only one at a time:
     opening a row closes the others, so the panel stays short enough to use at
     the table. Remembered across re-renders (the panel rebuilds on every combat
     update) but deliberately not persisted — it is a per-moment focus. */
  let _atkOpenFor = '';

  function renderAttacks() {
    const box = document.getElementById('cp-atk-list');
    const title = document.getElementById('cp-atk-title');
    if (!box) return;

    /* The DM sees EVERY non-player combatant as a collapsed row, so any NPC or
       monster is one click away regardless of whose turn it is. A player sees the
       attacks window of their own sheet. */
    box.classList.toggle('cp-atk-solo', !IS_DM);
    if (IS_DM) { renderAttacksDM(box, title); return; }
    renderAttacksPlayer(box, title);
  }

  /* A player: the full attacks window of the sheet they hold — in a fight or out of one,
     the sheet is theirs to roll from. Holding several (a PC and what belongs to it), a
     menu on top picks which; the PC (MY_ID) comes first. */
  let _playerPick = '';
  function renderAttacksPlayer(box, title) {
    clearAtkList(box);
    if (!MY_IDS.length) {
      dropEmbed();
      if (title) title.textContent = 'Attacks';
      box.appendChild(elText('div', 'cp-empty', 'Your attacks appear here once a character is linked to you.'));
      return;
    }
    if (!MY_IDS.includes(_playerPick)) _playerPick = MY_IDS.includes(slug(MY_ID)) ? slug(MY_ID) : MY_IDS[0];
    if (!_sheets) loadSheets();                      // the names, for the title and the menu
    const nameOf = id => {
      const s = _sheets && _sheets[id], c = state.combatants.find(x => slug(x.npcId) === id);
      return (s && s.name) || (c && c.name) || '';
    };
    if (title) title.textContent = nameOf(_playerPick) || 'Attacks';
    if (MY_IDS.length > 1) {
      const sel = document.createElement('select');
      sel.className = 'cp-atk-pick'; sel.title = 'Whose attacks';
      sel.style.order = '0';
      MY_IDS.forEach(id => {
        const o = document.createElement('option');
        o.value = id; o.textContent = nameOf(id) || id; o.selected = id === _playerPick;
        sel.appendChild(o);
      });
      sel.addEventListener('change', () => { _playerPick = sel.value; renderAttacks(); });
      box.appendChild(sel);
    }
    // Made when the panel is first opened, not before; after that it stays (see above).
    if (atkPanelOpen() || (_embed && _embed.npcId === _playerPick)) placeEmbed(box, _playerPick, 1, false);
    else dropEmbed();
  }

  /* DM view: one collapsible row per NPC/monster in the initiative order.
     Rows start closed; clicking one opens it and closes the rest. */
  function renderAttacksDM(box, title) {
    if (title) title.textContent = 'Attacks';
    clearAtkList(box);

    const foes = state.combatants.filter(c => !c.isPlayer);
    if (!foes.length) {
      dropEmbed();
      box.appendChild(elText('div', 'cp-empty', 'No NPCs or monsters in the initiative order.'));
      return;
    }

    // Keep the open row valid if that creature left the fight.
    if (_atkOpenFor && !foes.some(c => slug(c.npcId) === _atkOpenFor)) _atkOpenFor = '';
    let framed = false;          // is some row showing the sheet's full window?

    foes.forEach((c, i) => {
      const id = slug(c.npcId);
      const open = _atkOpenFor === id;
      const usable = (c.attacks || []).filter(a => !a.disabled);
      const isActive = state.active && state.combatants[state.activeIdx] === c;

      const row = document.createElement('div');
      row.className = 'cp-atk-row' + (open ? ' cp-atk-open' : '') + (isActive ? ' cp-atk-turn' : '');
      row.style.order = String(i * 2);     // the frame of an open row takes the odd place after it

      const head = document.createElement('button');
      head.type = 'button';
      head.className = 'cp-atk-rowhead';
      head.innerHTML =
        '<span class="cp-atk-caret">' + (open ? '▾' : '▸') + '</span>' +
        '<span class="cp-atk-rowname"></span>' +
        '<span class="cp-atk-count">' + usable.length + '</span>';
      head.querySelector('.cp-atk-rowname').textContent = c.name;
      if (isActive) head.title = 'Acting now';
      head.addEventListener('click', () => {
        // Toggle: opening this one closes whichever was open.
        _atkOpenFor = open ? '' : id;
        // The usage window is per-creature, so fetch it when a row opens.
        if (!open && id && _atkUsageFor !== id) loadAtkUsage(id);
        renderAttacks();
      });
      row.appendChild(head);

      if (open) {
        const body = document.createElement('div');
        body.className = 'cp-atk-rowbody';
        // A creature with a sheet: the sheet's own window, or the quick cards (a switch).
        const info = sheetInfo(id);
        const full = showsFullWindow(info, _dmFull[id]);
        if (info) body.appendChild(modeSwitch(id, full));
        if (full) {
          row.classList.add('cp-atk-framed');
          if (atkPanelOpen()) { placeEmbed(box, id, i * 2 + 1, true); framed = true; }
        }
        else if (!usable.length) body.appendChild(elText('div', 'cp-empty', 'No attacks available.'));
        else renderAttackCards(body, c, usable);
        row.appendChild(body);
      }
      box.appendChild(row);
    });
    if (!framed) dropEmbed();
    else fitEmbed();             // the rows around the frame are in place now
  }

  // The switch on the DM's open row: the sheet's full window, or the quick cards.
  function modeSwitch(id, full) {
    const wrap = document.createElement('div');
    wrap.className = 'cp-atk-modes';
    [['Full window', true, 'The sheet\'s own attacks window: spell slots and levels, Metamagic, smites, Sneak Attack, ammunition, concentration, conditions'],
     ['Quick cards', false, 'Only the to-hit and damage buttons']].forEach(([label, value, tip]) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'cp-atk-mode' + (value === full ? ' cp-on' : '');
      b.textContent = label; b.title = tip;
      b.addEventListener('click', () => { if (value !== full) { _dmFull[id] = value; renderAttacks(); } });
      wrap.appendChild(b);
    });
    return wrap;
  }

  // Build the ranked attack cards for one creature into `box`. Shared by the DM's
  // expanded rows and the player's single-subject view.
  function renderAttackCards(box, subj, usable) {
    const who = subj.name;
    const npcId = subj.npcId ? slug(subj.npcId) : '';
    // What the creature's conditions do to an attack roll — said once on top, and applied
    // to every to-hit roll below that has no mode picked by hand.
    const conds = subj.conditions;
    const cm = conditionAttackMode(conds);
    if (cm.mode !== 'normal') {
      box.appendChild(elText('div', 'cp-atk-cond cp-atk-cond-' + cm.mode,
        'Attack rolls: ' + (cm.mode === 'adv' ? 'advantage' : 'disadvantage') + ' — ' + cm.causes.join(', ')));
    }

    // rank each category by usage, feature top-N, keep the rest (original order)
    const cats = { weapon: [], spell: [], trait: [] };
    usable.forEach((a, i) => { (cats[a.source] || cats.trait).push({ a, i }); });
    const featured = [], rest = [];
    ['weapon', 'spell', 'trait'].forEach(src => {
      const entries = cats[src]; if (!entries.length) return;
      const ranked = entries.slice().sort((x, y) => {
        const d = atkUseCount(y.a.name) - atkUseCount(x.a.name);
        return d !== 0 ? d : (x.i - y.i);
      });
      const top = ranked.slice(0, ATK_FEATURED_PER_CAT);
      const topSet = new Set(top.map(e => e.i));
      top.forEach(e => featured.push(e.a));
      entries.filter(e => !topSet.has(e.i)).forEach(e => rest.push(e.a));
    });

    // Last-resort recovery of a to-hit bonus from the action's own text. A combat
    // entry is a SNAPSHOT taken when the creature joined the fight: an entry saved
    // before the tool learned to fill in `bonus` keeps an empty one for the whole
    // encounter, so the card showed damage but no attack-roll button even though
    // the stat block plainly reads "+3 to hit". The text rides along in `notes`,
    // so parse it rather than leave the DM without a button.
    const hitFromText = t => {
      const m = /([+-]\s*\d+)\s*to\s*h\s*i\s*t/i.exec(String(t || ''));
      return m ? m[1].replace(/\s+/g, '') : '';
    };

    const addCard = a0 => {
      // Attacks arrive from two places: the combat tracker (the NPC tool writes the
      // attack bonus as `bonus`) and sheet lookups (which write `toHit`). Normalise
      // once here so everything below can read one name.
      const a = Object.assign({}, a0, {
        bonus: a0.bonus || a0.toHit || hitFromText(a0.notes || a0.text || a0.desc),
        dmgType: a0.dmgType || a0.damageType,
      });
      const card = document.createElement('div');
      card.className = 'cp-atk-card cp-atk-' + (a.source || 'weapon');
      const nameEl = document.createElement('div'); nameEl.className = 'cp-atk-name'; nameEl.textContent = a.name;
      const uses = atkUseCount(a.name);
      if (uses) { const u = document.createElement('span'); u.className = 'cp-atk-uses'; u.textContent = '×' + uses; u.title = 'Used ' + uses + '× in the last 100 rolls'; nameEl.appendChild(u); }
      // Reach/range, so the DM can see whether a target is even in range without
      // opening the description. A ranged weapon reads "30/120 ft.": normal range,
      // then long range, where the attack is made with disadvantage.
      if (a.range) {
        const rg = document.createElement('span');
        rg.className = 'cp-atk-range';
        rg.textContent = a.range;
        rg.title = a.rangeKind === 'ranged'
          ? 'Normal / long range — attacks beyond the first number are made with disadvantage'
          : (a.rangeKind === 'area' ? 'Area of effect' : 'Melee reach') +
            (a.rangeAssumed ? ' (assumed — the source gave none)' : '');
        if (a.rangeAssumed) rg.classList.add('cp-atk-range-guess');
        nameEl.appendChild(rg);
      }
      // A weapon's special trait. The penalty or bonus is already inside a.bonus, so
      // this is purely so a -1 sling does not look like a mistake mid-fight.
      if (a.trait) {
        const tr = document.createElement('span');
        tr.className = 'cp-atk-trait';
        tr.textContent = a.trait;
        tr.title = 'Special: ' + a.trait + ' — already included in the attack bonus';
        nameEl.appendChild(tr);
      }
      card.appendChild(nameEl);
      const btns = document.createElement('div'); btns.className = 'cp-atk-btns';
      const tracked = trackedButtonKind(a);
      if (a.bonus) {
        const b = document.createElement('button'); b.className = 'cp-use'; b.textContent = a.bonus; b.title = 'Roll to hit (hover for advantage / disadvantage)';
        // Route to-hit through DiceRoll.trigger so it gets the shared adv/disadv hover picker and
        // the chosen mode rides into the roll + the rolls log. Falls back to a plain roll if the
        // shared roller isn't present.
        const DR = dice();
        if (DR && DR.trigger) {
          DR.trigger(b, { d20: true, who: () => who, roll: (mode) => {
            _atkMode[a.name] = mode;      // remember adv/dis so it STICKS across panel re-renders
            if (tracked === 'atk') recordAtkUse(npcId, a);
            return rollToHit(npcId, a, mode, null, conds);
          }});
          // The panel re-renders on every combat update (new button element each time), so
          // re-apply this attack's remembered adv/dis mode + its green/red colour after wiring.
          var savedMode = _atkMode[a.name];
          if (savedMode === 'adv' || savedMode === 'disadv') {
            b._drMode = savedMode;
            b.classList.add(savedMode === 'adv' ? 'dr-mode-adv' : 'dr-mode-disadv');
          }
        } else {
          // The dice roller was not on the page yet when this card was drawn (see dice()): a
          // click still rolls once it is there, only without the advantage picker.
          b.addEventListener('click', () => { const r = rollToHit(npcId, a, null, null, conds); if (!r) return; if (tracked === 'atk') recordAtkUse(npcId, a); emitRoll(who, r.action, r.total, r.detail, r.extra); });
        }
        btns.appendChild(b);
      }
      // Ranged weapons carry "normal/long". Beyond the normal range the attack is made
      // with disadvantage, so offer that roll directly rather than making the DM
      // remember to switch the hover picker.
      const longRange = (a.rangeKind === 'ranged' && /^(\d+)\s*\/\s*(\d+)/.exec(a.range || ''));
      if (a.bonus && longRange) {
        const lb = document.createElement('button');
        lb.className = 'cp-use cp-use-long';
        lb.textContent = '➤ ' + longRange[2] + ' ft.';
        lb.title = 'Roll to hit at long range (' + longRange[1] + '–' + longRange[2] + ' ft.) — disadvantage';
        lb.addEventListener('click', () => {
          const r = rollToHit(npcId, a, 'disadv', ' — attack at long range');
          if (!r) return;
          if (tracked === 'atk') recordAtkUse(npcId, a);
          emitRoll(who, r.action, r.total, r.detail, r.extra || 'Disadvantage (beyond ' + longRange[1] + ' ft.)');
        });
        btns.appendChild(lb);
      }
      if (a.damage) {
        const b = document.createElement('button'); b.className = 'cp-use'; b.textContent = a.damage + (a.dmgType ? ' ' + a.dmgType : ''); b.title = 'Roll damage';
        b.addEventListener('click', () => { if (tracked === 'dmg') recordAtkUse(npcId, a); const r = rollDamage(npcId, a); if (r) emitRoll(who, r.action, r.total, r.detail, r.extra); });
        btns.appendChild(b);
      }
      // ── user-input damage ──────────────────────────────────────────────────
      // Some weapons deal damage that only the moment decides. This button starts as
      // a lone sword; clicking it slides the sword aside and opens a box for a number
      // or an XdY+Z expression. Clicking the sword again rolls what was typed and
      // collapses. Clicking it empty crosses the swords and flashes red instead.
      if (a.userDamage && window.SwordButton) {
        btns.appendChild(window.SwordButton.create({
          prefix: 'cp-udmg',
          className: 'cp-use',
          onRoll: raw => {
            const r = rollExpression(raw);
            if (!r) return false;                 // unparseable → the error animation
            if (tracked === 'dmg') recordAtkUse(npcId, a);
            emitRoll(who, a.name + ' — damage', r.total, r.detail, a.dmgType || null);
            return true;
          }
        }));
      }
      if (a.heal) {
        const b = document.createElement('button'); b.className = 'cp-use'; b.textContent = '♥ ' + a.heal; b.title = 'Roll healing';
        b.addEventListener('click', () => { if (tracked === 'heal') recordAtkUse(npcId, a); const r = rollExpression(a.heal); if (r) emitRoll(who, a.name + ' — healing', r.total, r.detail, a.heal); });
        btns.appendChild(b);
      }
      (a.extras || []).forEach(ex => {
        const b = document.createElement('button'); b.className = 'cp-use'; b.textContent = ex.title; b.title = 'Roll ' + ex.dice;
        b.addEventListener('click', () => { const r = rollExpression(ex.dice); if (r) emitRoll(who, a.name + ' — ' + ex.title, r.total, r.detail, null); });
        btns.appendChild(b);
      });
      if (a.save && !a.damage && !a.heal) { const s = document.createElement('span'); s.className = 'cp-atk-save'; s.textContent = a.save; btns.appendChild(s); }
      card.appendChild(btns);
      box.appendChild(card);
    };

    if (rest.length) { const h = document.createElement('div'); h.className = 'cp-atk-section'; h.textContent = 'Most used'; box.appendChild(h); }
    featured.forEach(addCard);
    if (rest.length) { const h = document.createElement('div'); h.className = 'cp-atk-section cp-atk-section-more'; h.textContent = 'More attacks'; box.appendChild(h); rest.forEach(addCard); }
  }

  // ── helpers ──
  function mkBtn(text, cls, fn) { const b = document.createElement('button'); b.className = 'cp-btn ' + (cls || ''); b.textContent = text; b.addEventListener('click', fn); return b; }
  function elText(tag, cls, text) { const e = document.createElement(tag); e.className = cls; e.textContent = text; return e; }

  // ── public API + wiring ──
  // The DM's SSE payload is the true state and is used as it arrives. A PLAYER's
  // is filtered for "every player at once", so it cannot carry the one exception
  // that is personal to them — their OWN character's HP. Rather than show a player
  // their own row blanked, a player treats the event purely as a change signal and
  // re-reads /api/combat, which IS personalised. That request is conditional
  // (ETag), so an event carrying nothing new costs a 304 and no re-render.
  function ingest(s) {
    if (!IS_DM) { load(); return; }
    state = normalize(s); _stateSig = JSON.stringify(state); render();
  }
  // Used by load() and the poll, which already hold a personalised payload.
  function ingestDirect(s) { state = normalize(s); _stateSig = JSON.stringify(state); render(); }
  function load() {
    fetch('/api/combat').then(r => {
      const tag = r.headers.get('ETag');
      if (tag) _combatEtag = tag;                 // seed the conditional-poll validator
      return r.json();
    }).then(d => { if (d && d.state) ingestDirect(d.state); }).catch(() => {});
  }

  // ── polling fallback (initiative + attacks) ────────────────────────────────
  // Combat state (which drives BOTH the initiative and attacks panels) normally arrives live
  // via the 'combat' SSE event. SSE can be buffered/dropped over the Cloudflare tunnel, so we
  // also poll /api/combat as a safety net. Guards against thrashing and clobbering edits:
  //   • only ingest when the server state actually CHANGED (signature compare), so an unchanged
  //     poll is a no-op — no re-render, no flicker;
  //   • skip while the DM is mid-edit (an init input is focused, or this DM just saved) so the
  //     poll never overwrites an in-progress change with its own stale echo.
  //   • ADAPTIVE INTERVAL: when the SSE stream is provably healthy (the host page
  //     heard from it recently, via window.SSEHealth) the poll backs off to
  //     COMBAT_POLL_SLOW; if the stream goes quiet it drops back to COMBAT_POLL_FAST.
  //     Same safety net, a fraction of the requests.
  //   • CONDITIONAL REQUEST: the server ETags /api/combat, so an unchanged poll
  //     comes back 304 with no body and we skip the JSON parse entirely.
  var _stateSig = JSON.stringify(state);
  var _combatPollTimer = null;
  var COMBAT_POLL_FAST = 4000;    // SSE looks dead → keep the net tight
  var COMBAT_POLL_SLOW = 20000;   // SSE is delivering → just a backstop
  var _combatEtag = null;

  // How long to wait before the next poll, based on SSE health.
  function combatPollDelay() {
    var h = window.SSEHealth;
    return (h && typeof h.isHealthy === 'function' && h.isHealthy())
      ? COMBAT_POLL_SLOW : COMBAT_POLL_FAST;
  }

  function combatPollTick() {
    var editing = document.querySelector('.cp-init-edit');            // DM typing an init value
    var busy = IS_DM && (editing || saveTimer);                       // ...or a save is in flight
    var done = function () { _combatPollTimer = setTimeout(combatPollTick, combatPollDelay()); };
    if (busy) { done(); return; }
    var opts = _combatEtag ? { headers: { 'If-None-Match': _combatEtag } } : undefined;
    fetch('/api/combat', opts).then(function (r) {
      var tag = r.headers.get('ETag');
      if (tag) _combatEtag = tag;
      if (r.status === 304) { done(); return; }      // unchanged → nothing to do
      return r.json().then(function (d) {
        if (d && d.state) {
          var sig = JSON.stringify(normalize(d.state));
          // ingestDirect, not ingest: this payload came from /api/combat and is
          // already personalised, so re-fetching it would be a pointless round trip.
          if (sig !== _stateSig) ingestDirect(d.state);   // changed → apply (and refresh the sig)
        }
        done();
      });
    }, done);
  }
  function startCombatPolling() {
    if (_combatPollTimer) return;
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) { clearTimeout(_combatPollTimer); _combatPollTimer = null; }
      else if (!_combatPollTimer) { load(); _combatPollTimer = setTimeout(combatPollTick, combatPollDelay()); }
    });
    _combatPollTimer = setTimeout(combatPollTick, combatPollDelay());
  }

  window.CombatPanel = Object.assign(window.CombatPanel || {}, {
    _built: true,
    config: cfg,
    ingest: ingest,
    getState: () => state,
    render: render,
    // Add a creature to the initiative order from outside the panel (the map tool's
    // token right-click uses this), rolling its initiative like the "+ Add" picker does.
    addCombatant: addCombatantById,
    hasCombatant: function (npcId) { return state.combatants.some(function (c) { return c.npcId === npcId; }); },
    _internal: { normalize, sortCombat, step, startCombat, endCombat, removeCombatant, isLiving }
  });

  // A pointy-top hexagon with a T inside — the token marker on an initiative row.
  // AC shield. The number is drawn as a sibling <span> on top rather than SVG <text>,
  // so it inherits the row's font and stays legible at 2 digits or 3 ("18", "22").
  const AC_SHIELD_SVG =
    '<svg viewBox="0 0 20 22" width="17" height="18" aria-hidden="true">' +
    '<path class="cp-ac-shield" d="M10 1.2 L18 4 V11.5 C18 16.4 14.6 19.6 10 20.8 ' +
    'C5.4 19.6 2 16.4 2 11.5 V4 Z" fill="none" stroke="currentColor" ' +
    'stroke-width="1.6" stroke-linejoin="round"/></svg>';

  const TOKEN_HEX_SVG =
    '<svg viewBox="0 0 20 22" width="13" height="14" aria-hidden="true">' +
    '<path class="cp-token-hex" d="M10 1 L18.7 6 L18.7 16 L10 21 L1.3 16 L1.3 6 Z" ' +
    'fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/>' +
    '<text x="10" y="15.3" text-anchor="middle" font-size="10" font-weight="700" ' +
    'font-family="Cinzel, serif" fill="currentColor">T</text></svg>';

  const CSS = [
    '.cp-panel{position:fixed;right:0;z-index:3950;display:flex;align-items:flex-end;font-family:system-ui,Segoe UI,sans-serif;transition:transform .25s ease}',
    // Collapsed handles stack adjacently up the right edge, bottom→top: ROLLS (dice-roll.js,
    // bottom:16, 120px tall → occupies 16–136), then ATTACKS directly above it (bottom:136,
    // 120px → 136–256), then INITIATIVE directly above that (bottom:256). The INITIATIVE handle
    // is taller (150px) so the upright 10-letter word fits; it's on top so the extra height
    // grows upward into empty space and doesn't shove the others.
    '#cp-atk-panel{bottom:136px}#cp-init-panel{bottom:256px}',
    '.cp-panel.cp-collapsed{transform:translateX(calc(100% - 34px))}',
    // Collapsed: hide the content so the panel is just a fixed-height handle tab and never
    // covers the panels stacked above/below it, no matter how many rows are in the list.
    '.cp-panel.cp-collapsed .cp-inner{display:none}',
    '.cp-panel.cp-collapsed .cp-handle{align-self:flex-end;height:120px}',
    '#cp-init-panel.cp-collapsed .cp-handle{height:150px}',   // taller so "INITIATIVE" fits
    '.cp-handle{align-self:stretch;width:34px;border:none;border-radius:6px 0 0 6px;cursor:url(\'/art/link.cur\'), pointer;font-size:16px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;padding:10px 0;box-shadow:-2px 0 10px rgba(0,0,0,.4)}',
    '.cp-handle-init{background:#2a1408;color:#f0c86a}.cp-handle-atk{background:#3a1410;color:#f0b46a}',
    '.cp-handle span{writing-mode:vertical-rl;text-orientation:upright;font-size:9px;letter-spacing:2px}',
    '.cp-handle-init span{color:#c8a052}.cp-handle-atk span{color:#c88a52}',
    // The panels are anchored from the BOTTOM (attacks at 136px, initiative at 256px)
    // and grow upward, so a flat 62vh let a tall list run off the top of the screen:
    // 62vh + 256px is taller than the viewport on anything under ~670px. Each panel's
    // ceiling now subtracts its own offset plus a 16px margin, so it can never reach
    // the top edge — and .cp-list inside already scrolls once that ceiling is hit.
    '.cp-inner{width:268px;max-height:calc(100vh - 32px);background:#140f06;border:1px solid #4a3410;border-right:none;border-radius:6px 0 0 6px;display:flex;flex-direction:column;box-shadow:-4px 0 24px rgba(0,0,0,.5)}',
    '#cp-atk-panel .cp-inner{max-height:calc(100vh - 136px - 16px)}',
    '#cp-init-panel .cp-inner{max-height:calc(100vh - 256px - 16px)}',
    // INITIATIVE is 30% wider than the shared 268px (→ 348px): its rows carry the most per
    // row of any panel — score, name, HP box, AC shield, token, split and remove — so the
    // name was the first thing to ellipsis away. ATTACKS keeps the original width.
    // Capped at the viewport so it can't overflow a narrow window, since the panel is
    // pinned to the right edge and would otherwise push its left side off-screen.
    '#cp-init-panel .cp-inner{width:min(348px, calc(100vw - 34px))}',
    '#cp-atk-panel .cp-inner{border-color:#4a2a1a;background:#17100a}',
    '.cp-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;background:#0e0a04;color:#f0c86a;font-family:Cinzel,serif;font-size:.8rem;letter-spacing:.05em;border-bottom:1px solid #4a3410}',
    '#cp-atk-panel .cp-head{color:#f0b46a;border-color:#4a2a1a}',
    '.cp-round-num,#cp-round-num{font-variant-numeric:tabular-nums;font-weight:700;color:#ffe08a}',
    '.cp-controls{display:flex;gap:6px;padding:7px 10px;border-bottom:1px solid #2e2410}',
    '.cp-controls-ro{font-size:.7rem;color:#8a7040;font-style:italic;padding:2px 0}',
    '.cp-btn{flex:1;background:#2a1e0c;color:#e8c96a;border:1px solid #6a4a10;border-radius:4px;font-family:Cinzel,serif;font-size:.68rem;letter-spacing:.04em;padding:5px 0;cursor:url(\'/art/link.cur\'), pointer}',
    '.cp-btn:hover{background:#3a2a10;color:#fff}',
    '.cp-btn.cp-start{background:#2a4a2a;border-color:#3a6a3a;color:#b8f0b8}.cp-btn.cp-start:hover{background:#3a6a3a}',
    '.cp-btn.cp-add{background:#2a3a4a;border-color:#3a5a7a;color:#b8d8f0}.cp-btn.cp-add:hover{background:#3a5a7a}',
    '.cp-add-panel{border:1px solid #4a3a1a;border-radius:6px;background:#1a1408;padding:6px;margin-bottom:8px}',
    '.cp-add-search{width:100%;box-sizing:border-box;background:#0f0c05;border:1px solid #4a3a1a;border-radius:4px;color:#f0e2bc;padding:5px 7px;font-size:0.82rem;font-family:inherit}',
    '.cp-add-search:focus{outline:none;border-color:#8a6a2a}',
    '.cp-add-results{max-height:210px;overflow-y:auto;margin-top:5px}',
    '.cp-add-item{display:flex;align-items:center;gap:8px;padding:5px 7px;border-radius:4px;cursor:pointer;font-size:0.84rem;color:#e8dcc0}',
    '.cp-add-item:hover{background:#2f2410}',
    '.cp-add-name{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.cp-add-kind{flex-shrink:0;font-size:0.64rem;text-transform:uppercase;letter-spacing:0.05em;color:#9a8a5a}',
    '.cp-add-tpl .cp-add-kind{color:#d8b25a;border:1px solid #6a4a10;border-radius:999px;padding:1px 6px}',
    '.cp-add-item.cp-add-busy{opacity:0.5;pointer-events:none}',
    '.cp-add-group{font-size:0.62rem;text-transform:uppercase;letter-spacing:0.08em;color:#9a8a5a;padding:8px 7px 3px;border-bottom:1px solid #3a2c12;margin-bottom:3px}',
    '.cp-add-hint{padding:6px 7px;font-size:0.78rem;color:#9a8a5a;font-style:italic}',
    '.cp-btn.cp-end{background:#4a2020;border-color:#6a3030;color:#f0b8b8}',
    // min-height:0 is what actually makes this scroll. .cp-inner is a max-height flex
    // column; without it a flex item keeps min-height:auto and refuses to shrink below its
    // content, so a long list overflowed the panel (top rows cut off) instead of scrolling.
    '.cp-list{overflow-y:auto;overscroll-behavior:contain;min-height:0;flex:1 1 auto;padding:6px;display:flex;flex-direction:column;gap:4px}',
    '.cp-empty{color:#8a7040;font-size:.72rem;font-style:italic;padding:12px 6px;text-align:center}',
    '.cp-row{display:flex;align-items:center;gap:8px;background:#1c1509;border:1px solid #2e2410;border-left:3px solid #6a5a2a;border-radius:4px;padding:5px 8px}',
    '.cp-row.cp-active{background:linear-gradient(90deg,rgba(200,160,40,.32),rgba(120,90,20,.14));border-left-color:#ffd23a;box-shadow:0 0 0 1px rgba(255,210,58,.35) inset}',
    '.cp-row.cp-dead{opacity:.45;filter:grayscale(.7)}',
    '.cp-row.cp-player{border-left-color:#4a7ad0}.cp-row.cp-active.cp-player{border-left-color:#ffd23a}',
    '.cp-init{font-variant-numeric:tabular-nums;font-weight:700;font-size:.95rem;color:#ffe08a;min-width:26px;text-align:center;cursor:text}',
    '.cp-init.cp-readonly{cursor:url(\'/art/pointer.cur\'), default}',
    '.cp-init.cp-noscore{color:#7a6a3a;font-weight:400}',
    '.cp-init-edit{width:40px;font-size:.9rem;text-align:center;background:#0e0a04;border:1px solid #6a4a10;color:#ffe08a;border-radius:3px}',
    '.cp-name-wrap{flex:1;display:flex;align-items:center;gap:5px;min-width:0}',
    // A name too long for the row scrolls sideways instead of being cut off with an
    // ellipsis: a pack like "Adult Crystal Dragon (group of 15)" is otherwise unreadable
    // past the first few words. overflow-x:auto (not scroll) keeps the bar absent entirely
    // on names that already fit, so ordinary rows look untouched. overscroll-behavior
    // stops a scroll that reaches the end of a name from chaining out to the .cp-list and
    // scrolling the whole initiative order. min-width:0 lets it shrink below its text
    // width inside the flex wrap — without it the element never overflows and never
    // scrolls. The siblings (pack count, bloodied tag, condition dots) don't shrink, so
    // the name scrolls within whatever room they leave.
    '.cp-name{font-family:Cinzel,serif;font-size:.74rem;color:#e8d9b0;white-space:nowrap;' +
      'min-width:0;overflow-x:auto;overflow-y:hidden;overscroll-behavior-x:contain}',
    // The bar itself is hidden — dragging, wheel/trackpad and touch still scroll the name.
    // display:none also gives back the row the height the bar would have reserved, so a
    // long name sits on the same baseline as a short one. scrollbar-width:none is the
    // standard property (Firefox); the ::-webkit- rule covers Chrome/Edge/Safari.
    '.cp-name{scrollbar-width:none}',
    '.cp-name::-webkit-scrollbar{display:none}',
    '.cp-row.cp-active .cp-name{color:#fff6d8}',
    '.cp-hp{font-size:.66rem;color:#9a8a5a;font-variant-numeric:tabular-nums;white-space:nowrap}.cp-hp.cp-hp-zero{color:#d08070}',
    // Editable current HP. Borderless until hovered or focused so the row still reads
    // as a list rather than a form, but wide enough for three digits.
    '.cp-hp-edit{display:inline-flex;align-items:center;gap:1px}',
    '.cp-hp-in{width:32px;text-align:right;background:transparent;border:1px solid transparent;' +
      'border-radius:2px;color:inherit;font:inherit;font-variant-numeric:tabular-nums;padding:0 2px}',
    '.cp-hp-in:hover{border-color:#4a3410;background:#0e0a04}',
    '.cp-hp-in:focus{outline:none;border-color:#c8922a;background:#0e0a04;color:#ffe08a}',
    '.cp-hp-max{opacity:.75}',
    // AC shield, between the HP and the token marker. The number is centred over the
    // outline by stacking it in the same grid cell as the <svg>, so the badge is exactly
    // as wide as the shield and the row's flex layout doesn't shift with 2- vs 3-digit AC.
    '.cp-ac{display:inline-grid;place-items:center;flex-shrink:0;color:#7a86a8;line-height:0}',
    '.cp-ac>*{grid-area:1/1}',
    '.cp-ac-num{font-size:.56rem;font-weight:700;font-variant-numeric:tabular-nums;' +
      'color:#b8c4e0;line-height:1;padding-bottom:1px;letter-spacing:-.02em}',
    '.cp-row.cp-active .cp-ac{color:#98a4c8}.cp-row.cp-active .cp-ac-num{color:#dce4f6}',
    // Token marker. Hollow hex = no token on this map; filled = already placed.
    '.cp-token{background:none;border:none;padding:0 1px;line-height:0;color:#6a5a3a;cursor:url(\'/art/link.cur\'), pointer;opacity:.75}',
    '.cp-token:hover{opacity:1;color:#f0d68a}',
    '.cp-token.cp-token-on{color:#c8a04a;opacity:1}',
    '.cp-token.cp-token-on .cp-token-hex{fill:rgba(200,160,74,.28)}',
    '.cp-remove{background:none;border:none;color:#8a6a4a;cursor:url(\'/art/link.cur\'), pointer;font-size:.85rem;line-height:1;opacity:.6;padding:0 2px}.cp-remove:hover{opacity:1;color:#d08070}',
    '.cp-split{background:none;border:none;color:#8a7a4a;cursor:url(\'/art/link.cur\'), pointer;font-size:.85rem;line-height:1;opacity:.6;padding:0 2px}.cp-split:hover{opacity:1;color:#e0c070}',
    // DM attacks panel: one collapsible row per NPC/monster, closed by default.
    '.cp-atk-row{border:1px solid #34220f;border-radius:4px;background:#1a1108;overflow:hidden}',
    '.cp-atk-row+.cp-atk-row{margin-top:4px}',
    // The creature acting right now gets the same gold edge the initiative row uses.
    '.cp-atk-row.cp-atk-turn{border-left:3px solid #ffd23a}',
    '.cp-atk-rowhead{width:100%;display:flex;align-items:center;gap:6px;background:none;border:none;' +
      'padding:6px 8px;cursor:url(\'/art/link.cur\'), pointer;font-family:Cinzel,serif;font-size:.72rem;' +
      'color:#e8c9a0;text-align:left}',
    '.cp-atk-rowhead:hover{background:#241708}',
    '.cp-atk-row.cp-atk-open .cp-atk-rowhead{background:#241708;border-bottom:1px solid #34220f}',
    '.cp-atk-caret{color:#a07850;font-size:.7rem;flex-shrink:0;width:10px}',
    '.cp-atk-rowname{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    // Attack count, so a creature with nothing to roll is obvious while closed.
    '.cp-atk-count{font-family:Crimson Pro,serif;font-size:.62rem;color:#8a6a4a;background:#2a1c0e;' +
      'border-radius:8px;padding:0 6px;flex-shrink:0}',
    '.cp-atk-rowbody{padding:6px;display:flex;flex-direction:column;gap:6px}',
    // The switch on an open row (full window / quick cards).
    '.cp-atk-modes{display:flex;gap:4px}',
    '.cp-atk-mode{flex:1;background:#1a1108;color:#a07850;border:1px solid #34220f;border-radius:3px;font-family:Cinzel,serif;' +
      'font-size:.58rem;letter-spacing:.05em;padding:3px 0;cursor:url(\'/art/link.cur\'), pointer}',
    '.cp-atk-mode:hover{color:#e8c9a0}',
    '.cp-atk-mode.cp-on{background:#3a2a10;color:#f0d68a;border-color:#6a4a10;cursor:default}',
    // The sheet's own attacks window, in a frame. flex-shrink:0 — the wrapper clips, so a
    // flex column would otherwise squeeze it to nothing before it let the list scroll.
    '.cp-embed{position:relative;flex-shrink:0;border:1px solid #34220f;border-radius:4px;background:#17100a;overflow:hidden}',
    '.cp-embed-frame{display:block;width:100%;height:' + EMBED_MIN + 'px;border:0;background:#17100a;color-scheme:dark}',
    '.cp-embed-loading::after{content:"Opening the sheet\\2026";position:absolute;inset:0;display:flex;align-items:center;' +
      'justify-content:center;background:#17100a;color:#8a7040;font-size:.72rem;font-style:italic}',
    // Under the DM's open row it is drawn as that row's body (the list's 4px gap closed).
    '.cp-atk-row.cp-atk-framed{border-bottom-left-radius:0;border-bottom-right-radius:0}',
    '.cp-embed.cp-embed-under{margin-top:-5px;border-top:none;border-radius:0 0 4px 4px}',
    // A player's panel is the window alone: no second padding or border around it.
    '#cp-atk-list.cp-atk-solo{padding:0;gap:0}',
    '.cp-atk-solo .cp-embed{border:none;border-radius:0}',
    '.cp-atk-pick{flex-shrink:0;margin:6px 6px 2px;background:#2a1e0c;color:#e8c96a;border:1px solid #6a4a10;border-radius:4px;' +
      'font-family:Cinzel,serif;font-size:.7rem;padding:4px 6px}',
    // What the creature's conditions do to its attack rolls (quick cards).
    '.cp-atk-cond{font-size:.66rem;border-radius:4px;padding:3px 7px;border:1px solid #4a3a1a;color:#c8a870;background:#1f170b}',
    '.cp-atk-cond.cp-atk-cond-disadv{border-color:#6a2a2a;color:#f0a090;background:rgba(150,40,40,.14)}',
    '.cp-atk-cond.cp-atk-cond-adv{border-color:#2a6a3a;color:#a8e8b0;background:rgba(40,150,70,.14)}',
    // attacks panel cards
    '.cp-atk-card{background:#22160d;border:1px solid #34220f;border-left:3px solid #7a4a2a;border-radius:4px;padding:6px 8px}',
    '.cp-atk-card.cp-atk-weapon{border-left-color:#b06a2a}.cp-atk-card.cp-atk-trait{border-left-color:#8a5ac8}.cp-atk-card.cp-atk-spell{border-left-color:#3a6ad0}',
    '.cp-atk-name{font-family:Cinzel,serif;font-size:.74rem;color:#e8c9a0;margin-bottom:4px;display:flex;align-items:center;gap:2px}',
    '.cp-atk-range{margin-left:6px;font-size:.6rem;color:#8a7a5a;font-weight:400;white-space:nowrap}',
    '.cp-atk-range.cp-atk-range-guess{opacity:.6;font-style:italic}',
    // Special trait chip: italic and dimmer than the range, because it explains the
    // bonus rather than adding a number the reader has to apply themselves.
    '.cp-atk-trait{margin-left:6px;font-size:.6rem;color:#a08bbf;font-style:italic;font-weight:400}',
    '.cp-use.cp-use-long{background:#2a2416;border-color:#4a3a1a;color:#c8a870;font-size:.66rem}',
    '.cp-use.cp-use-long:hover{background:#3a3020;color:#f0d68a}',
    '.cp-atk-uses{margin-left:auto;font-family:Crimson Pro,serif;font-size:.62rem;color:#8a6a4a;flex-shrink:0}',
    '.cp-atk-section{font-family:Cinzel,serif;font-size:.58rem;letter-spacing:.1em;text-transform:uppercase;color:#a07850;padding:4px 2px 2px;border-bottom:1px solid #34220f;margin-top:2px}',
    '.cp-atk-section.cp-atk-section-more{color:#7a5a3a;margin-top:6px}',
    '.cp-atk-btns{display:flex;flex-wrap:wrap;gap:4px}',
    '.cp-use{background:#2a1e0c;color:#e8c96a;border:1px solid #6a4a10;border-radius:3px;font-size:.62rem;letter-spacing:.04em;padding:2px 8px;cursor:url(\'/art/link.cur\'), pointer;font-family:Cinzel,serif}.cp-use:hover{background:#3a2a10;color:#fff}',
    '.cp-atk-save{font-size:.66rem;color:#9ab4e8;background:rgba(60,90,180,.14);border:1px solid rgba(90,130,210,.4);border-radius:8px;padding:1px 7px}',
    // ── user-input damage button ──
    // Markup, behaviour and animation all live in sword-button.js, shared with the
    // character sheet's attack hub. Only the padding is set here.
    '.cp-udmg{padding:2px 7px}',
    (window.SwordButton ? window.SwordButton.css('cp-udmg', { height: 15, boxWidth: 62 }) : ''),
    // bloodied / dying tags
    '.cp-hptag{font-size:.52rem;text-transform:uppercase;letter-spacing:.06em;padding:1px 5px;border-radius:7px;font-family:Cinzel,serif;flex-shrink:0}',
    '.cp-tag-bloodied{background:rgba(180,30,30,.22);border:1px solid #b83030;color:#ff8a7a}',
    '.cp-tag-dying{background:rgba(40,0,10,.7);border:1px solid #5a1020;color:#c04050}',
    '.cp-row.cp-bloodied{border-left-color:#b83030}',
    '.cp-row.cp-dying{border-left-color:#5a1020}.cp-row.cp-dying .cp-hp{color:#c04050}',
    '.cp-row.cp-active.cp-bloodied,.cp-row.cp-active.cp-dying{border-left-color:#ffd23a}',
    // condition dots
    '.cp-cond-dots{display:inline-flex;gap:2px;flex-shrink:0}',
    '.cp-cond-dot{width:8px;height:8px;border-radius:50%;display:inline-block;box-shadow:0 0 0 1px rgba(0,0,0,.35)}'
  ].join('\n');

  build();
  load();
  startCombatPolling();   // SSE-fallback poll so initiative + attacks stay live over the tunnel
})();
