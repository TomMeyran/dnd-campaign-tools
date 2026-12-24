// ─── SHARED DICE ROLLER + CROSS-TOOL ROLL LOG ────────────────────────────────
// One self-contained module used by the NPC tool and the map tool. Provides:
//   • dice math (d20 checks with advantage/disadvantage, flat damage expressions)
//   • a reusable "roll trigger" you attach to any element, with a 0.5s-hover
//     advantage/disadvantage picker (green = adv, red = disadv)
//   • a right-docked, slide-in/out log panel shown in every tool
//   • sync: each roll is POSTed to the server, which broadcasts it over SSE so
//     the same log appears live in all open tools.
(function () {
  'use strict';
  if (window.DiceRoll) return;

  // ── dice math ──────────────────────────────────────────────────────────────
  function rollDie(sides) { return 1 + Math.floor(Math.random() * sides); }
  function rollN(n, sides) { var a = []; for (var i = 0; i < n; i++) a.push(rollDie(sides)); return a; }

  // A d20 check/attack/save with the chosen mode. Returns the kept d20, the
  // pair (for adv/disadv), the final total and a human breakdown string.
  //   critFrom: the lowest d20 face that counts as a critical hit (default 20). A weapon with an
  //   expanded crit range passes 19 (crit on 19-20) or 18 (crit on 18-20). `crit` is true when the
  //   kept die is >= critFrom (nat20 stays specifically === 20 for callers that want it).
  function d20Check(modifier, mode, critFrom) {
    var mod = parseInt(modifier, 10) || 0;
    var cf = parseInt(critFrom, 10); if (!(cf >= 2 && cf <= 20)) cf = 20;
    var rolls, kept;
    if (mode === 'adv' || mode === 'disadv') {
      rolls = rollN(2, 20);
      kept = mode === 'adv' ? Math.max(rolls[0], rolls[1]) : Math.min(rolls[0], rolls[1]);
    } else {
      rolls = rollN(1, 20);
      kept = rolls[0];
    }
    var total = kept + mod;
    var d20txt = rolls.length > 1 ? ('d20[' + rolls.join(',') + '→' + kept + ']') : ('d20[' + kept + ']');
    var detail = d20txt + (mod ? (mod > 0 ? ' +' + mod : ' ' + mod) : '');
    return { rolls: rolls, kept: kept, mod: mod, total: total, detail: detail,
             nat20: kept === 20, nat1: kept === 1, crit: kept >= cf, critFrom: cf };
  }

  // Parse & roll a damage-style expression like "2d6+3", "1d8", "1d4+1d6+2".
  // Returns { total, detail } or null when nothing rollable is found.
  //
  // crit === true applies the house critical-hit rule to every DICE term (flat modifiers are
  // untouched — they apply once, never doubled): the dice COUNT is doubled, the dice are rolled,
  // and the FIRST die of the (doubled) term is set to its maximum. e.g. on a crit
  //   2d6 + 3  →  [6(max), r, r, r] + 3   (4 dice, first maxed, +3 once)
  //   1d8 + 3  →  [8(max), r]      + 3
  //
  // opts.rerollBelow (Great Weapon Fighting): a die showing this number or lower is
  // rerolled ONCE and the new roll kept, even if it is also low. Shown as "2↻5".
  // The result also carries dice: [{ sides, rolls, sign }] so a caller can react to
  // individual faces (Spell Bombardment looks for a maximum).
  //
  // The text may be a free-typed "Damage / Type" box, so a bare number is a modifier only
  // when it is written as arithmetic: signed ("+3"), or the very first thing in the text
  // ("5 fire"). Numbers inside the wording — "(1: Acid, 2: Cold…)", "range 20-60", the
  // average in "7 (1d8 + 3)" — are left alone (they used to be added to the total).
  function expressionTerms(expr) {
    var src = String(expr).toLowerCase();
    var re = /([+-])?\s*(\d*d\d+|\d+)/g, m, terms = [], skippedEnd = -1;
    while ((m = re.exec(src))) {
      if (m[2].indexOf('d') < 0) {
        var after = src.slice(re.lastIndex);
        var wording = m[1]
          ? m.index === skippedEnd                                   // "20-60": the tail of a skipped number
          : terms.length > 0 || /\S/.test(src.slice(0, m.index)) || /^\s*\(|^[a-z]/.test(after);
        if (wording) { skippedEnd = re.lastIndex; continue; }
      }
      terms.push(m[0]);
    }
    return terms;
  }
  function rollExpression(expr, crit, opts) {
    if (expr == null) return null;
    var terms = expressionTerms(expr);
    if (!terms.length) return null;
    var reroll = parseInt(opts && opts.rerollBelow, 10) || 0;
    var total = 0, pieces = [], found = false, dice = [];
    terms.forEach(function (raw) {
      var t = raw.replace(/\s+/g, '');
      var sign = t[0] === '-' ? -1 : 1;
      t = t.replace(/^[+-]/, '');
      var dm = t.match(/^(\d*)d(\d+)$/);
      if (dm) {
        found = true;
        var n = parseInt(dm[1] || '1', 10);
        var sides = parseInt(dm[2], 10);
        if (n > 0 && n <= 100 && sides > 0) {
          var count = crit ? n * 2 : n;        // crit: double the number of dice
          if (count > 200) count = 200;
          var rs = rollN(count, sides);
          var shown = rs.map(String);
          if (reroll) rs = rs.map(function (v, i) {
            if (v > reroll) return v;
            var nv = rollDie(sides); shown[i] = v + '↻' + nv; return nv;
          });
          if (crit && rs.length) { rs[0] = sides; shown[0] = String(sides); }  // crit: first die is maxed
          var sub = rs.reduce(function (a, b) { return a + b; }, 0) * sign;
          total += sub;
          dice.push({ sides: sides, rolls: rs.slice(), sign: sign });
          pieces.push((sign < 0 ? '-' : '') + count + 'd' + sides + '[' + shown.join(',') + ']');
        }
      } else {
        var v = parseInt(t, 10);
        if (!isNaN(v)) { total += v * sign; pieces.push((sign < 0 ? '-' : '+') + v); found = true; }
      }
    });
    if (!found) return null;
    return { total: total, detail: pieces.join(' ').replace(/^\+/, ''), dice: dice };
  }

  function fmtMod(n) { return (n >= 0 ? '+' : '') + n; }

  // ── the actor whose sheet is currently driving rolls (set by the host tool) ──
  var currentActor = 'Someone';
  // Whether the current user is the DM. Only the DM may make a roll hidden (players
  // can't secretly roll). The host tool sets this via DiceRoll.setDM(true/false).
  var isDMUser = false;

  // ── send a completed roll to the shared log ────────────────────────────────
  function emit(entry) {
    entry.who = entry.who || currentActor;
    // Optimistic id-less render happens via the server echo; POST and let SSE
    // deliver the canonical, ordered entry to every tool (including this one).
    fetch('/api/roll', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(entry)
    }).catch(function () {
      // Offline fallback: render locally so the DM still sees it.
      renderEntry(Object.assign({ id: 'local-' + Date.now(), ts: Date.now() }, entry), true);
    });
  }

  // ── advantage/disadvantage hover picker + click-to-roll ────────────────────
  var MODES = ['adv', 'normal', 'disadv'];
  var MODE_LABEL = { adv: 'Advantage', normal: 'Regular', disadv: 'Disadvantage' };

  function applyModeColor(el, mode) {
    el.classList.remove('dr-mode-adv', 'dr-mode-disadv');
    if (mode === 'adv') el.classList.add('dr-mode-adv');
    else if (mode === 'disadv') el.classList.add('dr-mode-disadv');
  }

  var openMenu = null;
  function closeMenu() { if (openMenu) { openMenu.remove(); openMenu = null; } }

  function showModeMenu(el) {
    closeMenu();
    var cur = el._drMode || 'normal';
    var menu = document.createElement('div');
    menu.className = 'dr-mode-menu';
    // Always ordered adv > regular > disadv, excluding the current choice.
    MODES.filter(function (m) { return m !== cur; }).forEach(function (m) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'dr-mode-opt dr-mode-opt-' + m;
      b.textContent = MODE_LABEL[m];
      b.addEventListener('click', function (ev) {
        ev.stopPropagation(); ev.preventDefault();
        el._drMode = m; applyModeColor(el, m); closeMenu();
      });
      menu.appendChild(b);
    });
    document.body.appendChild(menu);
    var r = el.getBoundingClientRect();
    menu.style.left = Math.round(r.left) + 'px';
    menu.style.top = Math.round(r.bottom + 4) + 'px';
    // keep on-screen
    var mr = menu.getBoundingClientRect();
    if (mr.right > window.innerWidth - 6) menu.style.left = Math.round(window.innerWidth - mr.width - 6) + 'px';
    openMenu = menu;
    var leave = function () { setTimeout(function () { if (openMenu === menu && !menu.matches(':hover') && !el.matches(':hover')) closeMenu(); }, 120); };
    menu.addEventListener('mouseleave', leave);
  }

  // A one-shot advantage for the NEXT d20 roll made in this tab — Tides of Chaos.
  // Armed by the host tool; consumed by whichever d20 roll comes next. Advantage and
  // a chosen disadvantage cancel to a straight roll, as in 5e.
  var armedD20 = null, armListener = null;
  function armNextD20(note) { armedD20 = note ? { note: String(note) } : null; if (armListener) armListener(!!armedD20); }

  // Perform the roll for a trigger and emit it. `hidden` → DM-only entry.
  function doRoll(el, spec, hidden) {
    var mode = spec.d20 ? (el._drMode || 'normal') : 'normal';
    var armed = spec.d20 ? armedD20 : null;
    if (armed) { mode = (mode === 'disadv') ? 'normal' : 'adv'; armNextD20(null); }
    var r = spec.roll(mode);
    if (!r) return;
    if (armed) r.detail = (r.detail || '') + ' (' + armed.note + ')';
    emit({
      who: spec.who ? spec.who() : currentActor,
      action: r.action, mode: spec.d20 ? mode : null,
      total: r.total, detail: r.detail, extra: r.extra || null,
      mm: r.mm || null,                 // a Metamagic note from the sheet (shown as a banner)
      hidden: !!hidden
    });
  }

  // A tiny right-click menu offering "Roll hidden" (DM only). Rolls immediately when picked.
  function showHiddenMenu(el, spec, x, y) {
    closeMenu();
    var menu = document.createElement('div');
    menu.className = 'dr-mode-menu';
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'dr-mode-opt dr-mode-opt-hidden';
    b.textContent = '🕶 Roll hidden';
    b.title = 'Roll so only the DM sees the result';
    b.addEventListener('click', function (ev) {
      ev.stopPropagation(); ev.preventDefault();
      closeMenu();
      doRoll(el, spec, true);
    });
    menu.appendChild(b);
    document.body.appendChild(menu);
    menu.style.left = Math.round(x) + 'px';
    menu.style.top = Math.round(y) + 'px';
    var mr = menu.getBoundingClientRect();
    if (mr.right > window.innerWidth - 6) menu.style.left = Math.round(window.innerWidth - mr.width - 6) + 'px';
    if (mr.bottom > window.innerHeight - 6) menu.style.top = Math.round(window.innerHeight - mr.height - 6) + 'px';
    openMenu = menu;
    var leave = function () { setTimeout(function () { if (openMenu === menu && !menu.matches(':hover')) closeMenu(); }, 2000); };
    menu.addEventListener('mouseleave', leave);
  }

  // Attach roll behaviour to an element.
  //   spec.d20   : true → show adv/disadv picker on hover
  //   spec.roll(mode) → return { action, total, detail, extra } (may do side effects)
  //   spec.who() : optional actor override
  function trigger(el, spec) {
    if (!el || el._drWired) return; el._drWired = true;
    el.classList.add('dr-trigger');
    el._drMode = 'normal';

    el.addEventListener('click', function (ev) {
      ev.preventDefault(); ev.stopPropagation();
      closeMenu();
      doRoll(el, spec, false);
    });

    // Right-click → "Roll hidden" (DM only). Available on EVERY roll trigger.
    el.addEventListener('contextmenu', function (ev) {
      if (!isDMUser) return;              // players can't hide rolls
      ev.preventDefault(); ev.stopPropagation();
      showHiddenMenu(el, spec, ev.clientX, ev.clientY);
    });

    if (spec.d20) {
      var hoverTimer = null;
      el.addEventListener('mouseenter', function () {
        hoverTimer = setTimeout(function () { showModeMenu(el); }, 500);
      });
      el.addEventListener('mouseleave', function () {
        clearTimeout(hoverTimer);
        setTimeout(function () { if (openMenu && !openMenu.matches(':hover')) closeMenu(); }, 150);
      });
    }
  }

  // ── the docked log panel ───────────────────────────────────────────────────
  var listEl = null, panelEl = null;

  // A target-shaped button on any entry carrying map coordinates. The SVG is inline
  // rather than an emoji so the rings can carry the same red / yellow / gold as the
  // marker drawn on the map — the button and the hex read as the same thing.
  var PING_SVG =
    '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true">' +
      '<circle cx="12" cy="12" r="9.5" fill="none" stroke="#e03a2f" stroke-width="2.4"/>' +
      '<circle cx="12" cy="12" r="5.5" fill="none" stroke="#ffd24a" stroke-width="2.2"/>' +
      '<circle cx="12" cy="12" r="2"   fill="#ffb000"/>' +
    '</svg>';

  function pingBtn(e) {
    if (!e.ping) return '';
    return '<button type="button" class="dr-e-ping" data-ping="' + escapeHtml(e.ping) +
           '" title="Pan the map to this spot">' + PING_SVG + '<span>show me</span></button>';
  }

  // Clicking any ping button asks the host tool to go there. Delegated, so buttons
  // added by later entries work without rewiring. The map tool provides the handler;
  // in a tool with no map (the NPC sheet) nothing is registered and the click is
  // simply ignored rather than erroring.
  var _pingHandler = null;
  document.addEventListener('click', function (ev) {
    var b = ev.target && ev.target.closest && ev.target.closest('.dr-e-ping');
    if (!b) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (_pingHandler) _pingHandler(b.dataset.ping);
  });

  // ─── VEGAS ───
  // An attack named "vegas" gets a neon sign in its roll entry. The action text is
  // built by the host tools as "<attack name> — attack" / "— damage" / "— CRIT damage",
  // so we match the NAME part (before the em dash) rather than the whole string —
  // otherwise "Vegas" anywhere in a detail line would set it off.
  //
  // Word-boundary matched and case-insensitive, so "Vegas", "vegas strike" and
  // "Double Vegas" all count, while "Vegasaurus" and "Las Vegas Map Ping" do not.
  var VEGAS_RE = /\bvegas\b/i;

  function isVegasAttack(e) {
    if (!e) return false;
    var action = String(e.action || '');
    var name = action.split('—')[0];        // text before the em dash = the attack's name
    if (!VEGAS_RE.test(name)) return false;
    // Only ATTACK-shaped rolls, not a save or a skill check that happens to be named this.
    return /attack|damage|cast|heal/i.test(action) || action === name;
  }

  // Build the collapsed sign element for one entry. Kept out of the innerHTML string
  // above so the <img> is only created for the rare Vegas roll, not on every render.
  function vegasSign() {
    var wrap = document.createElement('div');
    wrap.className = 'dr-e-vegas';
    var inner = document.createElement('div');
    var img = document.createElement('img');
    img.src = '/art/vegas.svg';
    img.alt = 'VEGAS';
    // Decorative: the roll entry already says what happened in text.
    img.setAttribute('aria-hidden', 'true');
    inner.appendChild(img);
    wrap.appendChild(inner);
    return wrap;
  }

  // The follow-up control a Wild Magic result carries: a button for the player who
  // asked (and the DM) when a subtable roll is waiting, otherwise a quiet note.
  function wildNextHtml(e) {
    var wm = e.meta && e.meta.wm;
    if (!wm || !wm.next) return '';
    var n = wm.next, label = escapeHtml(n.title) + ' (d' + escapeHtml(String(n.die)) + ')';
    if (n.done) return '<div class="dr-wm-note">✓ ' + label + ' rolled</div>';
    var mayPress = isDMUser || myChars.indexOf(wm.npcId) >= 0;
    return mayPress
      ? '<button type="button" class="dr-wm-next" data-chain="' + escapeHtml(wm.chain) + '">Roll: ' + label + ' ▸</button>'
      : '<div class="dr-wm-note">waiting for the ' + label + ' roll</div>';
  }

  // An advantage/disadvantage pair is stored as "d20[a,b→kept]" with a and b in the order
  // they were ROLLED (never sorted by size). The log marks which die counted without
  // moving either: the kept die bold, the other struck through. Equal dice: the first.
  function detailHtml(detail) {
    return escapeHtml(detail || '').replace(/d20\[(\d+),(\d+)→(\d+)\]/g, function (m, a, b, k) {
      var first = a === k;
      var kept = function (v) { return '<b class="dr-kept">' + v + '</b>'; };
      var drop = function (v) { return '<s class="dr-drop">' + v + '</s>'; };
      return '<span title="In the order rolled: ' + a + ' then ' + b + '; ' + k + ' counts">d20[' +
             (first ? kept(a) : drop(a)) + ', ' + (first ? drop(b) : kept(b)) + ']</span>';
    });
  }

  function renderEntry(e, prepend) {
    if (!listEl) return;
    if (e.ts && e.ts <= clearedAt) return;     // cleared by the DM
    var sig = JSON.stringify(e.meta || null);
    var existing = document.getElementById('dr-entry-' + e.id);
    // dedupe echoes — but an entry whose meta changed (a subtable button that was
    // just used) is redrawn in place, wherever it sits in the list.
    if (existing && existing.dataset.sig === sig) return;
    var item = document.createElement('div');
    var mm = e.meta && e.meta.mm;
    item.className = 'dr-entry' + (e.mode === 'adv' ? ' dr-e-adv' : e.mode === 'disadv' ? ' dr-e-disadv' : '') + (e.hidden ? ' dr-e-hidden' : '') +
                     ((e.meta && e.meta.wm) ? ' dr-e-wild' : '') + (mm ? ' dr-e-mm' : '');
    item.id = 'dr-entry-' + e.id;
    item.dataset.sig = sig;
    item._entry = e;
    var extra = e.extra ? '<div class="dr-e-extra">' + escapeHtml(e.extra) + '</div>' : '';
    // A hidden roll (DM-only) is badged so the DM knows the players didn't see it.
    var hiddenBadge = e.hidden ? '<span class="dr-e-hidden-badge" title="Hidden — players did not see this roll">🕶 hidden</span>' : '';
    item.innerHTML =
      '<div class="dr-e-top"><span class="dr-e-who">' + escapeHtml(e.who || '—') + hiddenBadge + '</span>' +
      '<span class="dr-e-total">' + escapeHtml(String(e.total)) + '</span></div>' +
      '<div class="dr-e-action">' + escapeHtml(e.action || '') +
      (e.mode && e.mode !== 'normal' ? ' <span class="dr-e-mode">(' + (e.mode === 'adv' ? 'adv' : 'dis') + ')</span>' : '') +
      '</div>' +
      // Metamagic: a banner right under the action, so it reads before the dice do.
      (mm ? '<div class="dr-mm"><span class="dr-mm-tag">✦ METAMAGIC</span> <b>' + escapeHtml(mm.name || '') + '</b>' +
            (mm.pts ? ' <span class="dr-mm-pts">' + escapeHtml(String(mm.pts)) + (mm.pts == 1 ? ' pt' : ' pts') + '</span>' : '') +
            (mm.effect ? '<div class="dr-mm-eff">' + escapeHtml(mm.effect) + '</div>' : '') + '</div>' : '') +
      '<div class="dr-e-detail">' + detailHtml(e.detail) + '</div>' + extra + pingBtn(e) + wildNextHtml(e);
    // A "vegas" attack lights up: the entry takes a neon rail and a sign unfolds under it.
    // Appended as a real element (not part of the innerHTML above) so the <img> is built
    // only for these rolls. The open class is set on the next frame so the collapsed
    // start state is painted first and the transition actually runs.
    if (isVegasAttack(e)) {
      item.classList.add('dr-e-vegas-hit');
      var sign = vegasSign();
      item.appendChild(sign);
      requestAnimationFrame(function () {
        requestAnimationFrame(function () { sign.classList.add('dr-vegas-in'); });
      });
    }
    if (existing) { existing.parentNode.replaceChild(item, existing); return; }
    // Newest always sits on top: live rolls prepend, and history is iterated oldest→newest
    // and prepended too, so the final order is newest-first either way.
    listEl.insertBefore(item, listEl.firstChild);
  }

  // ── WILD MAGIC: the DM's approval prompts and the player's waiting state ──
  // The surge table is secret and rolled on the server. A player's press is only a
  // REQUEST: it shows here for the DM (approve / decline) and, for the player who
  // asked, as a "waiting for DM approval" line — nothing reaches the shared log until
  // the DM approves. Controlled Chaos choices appear here for that player and the DM.
  var wild = { requests: [], choices: [] };
  var myChars = [];          // sheets this viewer controls (from /api/whoami)
  var wildBusy = false;

  function fetchWild() {
    return fetch('/api/wild-magic/state', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (!d) return;
        wild = { requests: d.requests || [], choices: d.choices || [] };
        renderWild();
        // Tell the host page too (the NPC tool's "waiting for DM approval" line), so it
        // stays right even when the live stream is down and only this poll gets through.
        try { document.dispatchEvent(new CustomEvent('dr-wild-state', { detail: d })); } catch (_) {}
      })
      .catch(function () {});
  }

  function renderWild() {
    var host = document.getElementById('dr-wild');
    if (!host) return;
    var html = '';
    wild.requests.forEach(function (r) {
      html += isDMUser
        ? '<div class="dr-wild-card"><div class="dr-wild-title">✦ ' + escapeHtml(r.who) + ' asks for a Wild Magic roll</div>' +
          '<div class="dr-wild-btns"><button type="button" class="dr-wild-yes" data-wm-decide="' + escapeHtml(r.id) + '" data-yes="1">Approve &amp; roll</button>' +
          '<button type="button" class="dr-wild-no" data-wm-decide="' + escapeHtml(r.id) + '" data-yes="0">Decline</button></div></div>'
        : '<div class="dr-wild-card dr-wild-wait"><div class="dr-wild-title">✦ ' + escapeHtml(r.who) + ': Wild Magic</div>' +
          '<div class="dr-wild-sub">⏳ Waiting for DM approval — the result appears here once the DM allows the roll.</div></div>';
    });
    wild.choices.forEach(function (c) {
      html += '<div class="dr-wild-card"><div class="dr-wild-title">✦ ' + escapeHtml(c.who) + ' — Controlled Chaos: choose one</div>';
      c.options.forEach(function (o, i) {
        html += '<button type="button" class="dr-wild-opt" data-wm-chain="' + escapeHtml(c.chain) + '" data-pick="' + i + '">' +
                '<b>' + escapeHtml(String(o.n)) + '</b> ' + escapeHtml(o.text) + '</button>';
      });
      html += '</div>';
    });
    host.innerHTML = html;
    host.style.display = html ? '' : 'none';
    // The DM must notice a request even with the log closed: badge the handle.
    var handle = document.getElementById('dr-handle');
    if (handle) handle.classList.toggle('dr-handle-alert', isDMUser && wild.requests.length > 0);
  }

  function wildPost(url, body) {
    if (wildBusy) return Promise.resolve();
    wildBusy = true;
    return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { if (!r.ok && d && d.error) toast(escapeHtml(d.error)); }); })
      .catch(function () {})
      .then(function () { wildBusy = false; return fetchWild(); });
  }

  document.addEventListener('click', function (ev) {
    var t = ev.target && ev.target.closest && ev.target.closest('[data-wm-decide],[data-wm-chain],.dr-wm-next');
    if (!t) return;
    ev.preventDefault(); ev.stopPropagation();
    if (t.dataset.wmDecide) return wildPost('/api/wild-magic/' + encodeURIComponent(t.dataset.wmDecide) + '/decide', { approve: t.dataset.yes === '1' });
    if (t.dataset.wmChain)  return wildPost('/api/wild-magic/chain/' + encodeURIComponent(t.dataset.wmChain) + '/choose', { pick: parseInt(t.dataset.pick, 10) || 0 });
    if (t.classList.contains('dr-wm-next')) {
      t.disabled = true; t.textContent = 'rolling…';
      wildPost('/api/wild-magic/chain/' + encodeURIComponent(t.dataset.chain) + '/next');
    }
  });

  // A small corner notice (same corner as ping toasts).
  function toast(html, ms) {
    var host = document.getElementById('dr-ping-toasts');
    if (!host) { host = document.createElement('div'); host.id = 'dr-ping-toasts'; document.body.appendChild(host); }
    var t = document.createElement('div');
    t.className = 'dr-ping-toast dr-wild-toast';
    t.innerHTML = '<span class="dr-ping-who">' + html + '</span>';
    host.appendChild(t);
    setTimeout(function () { t.classList.add('dr-ping-out'); }, (ms || 6000) - 400);
    setTimeout(function () { if (t.parentNode) t.parentNode.removeChild(t); }, ms || 6000);
  }

  // A 'wm-state' event from the host page's stream: re-read the (audience-filtered)
  // state, and tell the right person what just happened.
  function ingestWild(d) {
    d = d || {};
    if (d.asked && isDMUser) toast('✦ ' + escapeHtml(d.asked.who) + ' asks for a Wild Magic roll — open the dice log to approve', 9000);
    if (d.decided && !isDMUser) toast(d.decided.approved
      ? '✦ The DM approved ' + escapeHtml(d.decided.who) + '’s Wild Magic roll'
      : '✦ The DM declined ' + escapeHtml(d.decided.who) + '’s Wild Magic roll');
    fetchWild();
  }

  // Redraw every Wild Magic entry (who may press its button depends on myChars).
  function refreshWildEntries() {
    if (!listEl) return;
    Array.prototype.slice.call(listEl.querySelectorAll('.dr-e-wild')).forEach(function (el) {
      if (el._entry) { el.dataset.sig = ''; renderEntry(el._entry, false); }
    });
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // Panel open/closed, remembered for this tab. Every access is wrapped: storage
  // throws outright in some privacy modes, and a dice log that cannot be opened
  // because remembering it failed would be a worse bug than the one being fixed.
  var DR_OPEN_KEY = 'dr-panel-open';
  function drPanelWasOpen() {
    try { return sessionStorage.getItem(DR_OPEN_KEY) === '1'; } catch (_) { return false; }
  }
  function drRememberPanel(open) {
    try { sessionStorage.setItem(DR_OPEN_KEY, open ? '1' : '0'); } catch (_) {}
  }

  function buildPanel() {
    if (document.getElementById('dr-panel')) return;
    var style = document.createElement('style');
    style.textContent = CSS;
    document.head.appendChild(style);

    panelEl = document.createElement('div');
    panelEl.id = 'dr-panel';
    // Remember whether the log was open. A reload — the live-reload that fires
    // when a source file changes, or any ordinary refresh — used to drop the panel
    // back to collapsed, so anyone watching the rolls had to reopen it every time.
    // The rolls themselves were never lost (they come from /api/rolls); it was
    // only this one bit of UI state, and it lives in the DOM and nowhere else.
    //
    // sessionStorage, not localStorage: "I had the log open" belongs to this tab's
    // session. A tab opened fresh tomorrow should start tidy.
    panelEl.className = (drPanelWasOpen() ? '' : 'dr-collapsed');
    panelEl.innerHTML =
      '<button id="dr-handle" title="Show / hide dice log">🎲<span>ROLLS</span></button>' +
      '<div class="dr-panel-inner">' +
      '  <div class="dr-panel-head"><span>Dice Log</span><button id="dr-clear" type="button" title="Clear the roll log for everyone (DM only)" style="display:none">clear</button></div>' +
      // Dice demon: type any expression and roll it. The parser behind every other
      // button in the app already handles arbitrary sides and modifiers, so this is
      // a way IN to it rather than new dice logic — 1d7 and 5d19+4 work because
      // rollExpression never assumed real-world dice.
      '  <div class="dr-demon">' +
      '    <div class="dr-demon-head">🜁 dice demon</div>' +
      // What the roll is FOR. Optional — a bare expression is a perfectly good
      // entry — but it turns "5d19+4" in the log into "Summoning the demon".
      '    <input id="dr-demon-say" type="text" placeholder="dice declaration (optional)" autocomplete="off" maxlength="60">' +
      '    <div class="dr-demon-row">' +
      '      <input id="dr-demon-in" type="text" placeholder="1d7, 5d19+4, 8d9-4" autocomplete="off" spellcheck="false">' +
      '      <button id="dr-demon-go" type="button" title="Roll it">roll</button>' +
      '    </div>' +
      '    <div class="dr-demon-note" id="dr-demon-note"></div>' +
      '  </div>' +
      '  <div class="dr-wild" id="dr-wild" style="display:none"></div>' +
      '  <div class="dr-list" id="dr-list"></div>' +
      // The panel holds the recent tail; the DB keeps the full retention window.
      '  <button id="dr-older" title="Load the rest of the saved history">↑ older rolls</button>' +
      '</div>';
    document.body.appendChild(panelEl);
    listEl = document.getElementById('dr-list');
    document.getElementById('dr-handle').addEventListener('click', function () {
      panelEl.classList.toggle('dr-collapsed');
      drRememberPanel(!panelEl.classList.contains('dr-collapsed'));
    });
    // ── dice demon ──
    // Rolls whatever is typed and posts it like any other roll, so it lands in the
    // shared log under the player's own name and everyone at the table sees it.
    var demonIn   = document.getElementById('dr-demon-in');
    var demonSay  = document.getElementById('dr-demon-say');
    var demonGo   = document.getElementById('dr-demon-go');
    var demonNote = document.getElementById('dr-demon-note');

    function demonRoll() {
      var raw = (demonIn.value || '').trim();
      if (!raw) { demonNote.textContent = 'type something like 2d6+3'; return; }
      var res = rollExpression(raw);
      if (!res) {
        // Say what was wrong rather than failing silently — a typo in an expression
        // is the most likely reason nothing happened.
        demonNote.textContent = "couldn't read “" + raw + '” — try 1d7 or 5d19+4';
        demonIn.classList.add('dr-demon-bad');
        setTimeout(function () { demonIn.classList.remove('dr-demon-bad'); }, 700);
        return;
      }
      demonNote.textContent = '';
      // The declaration becomes the entry's title, with the expression kept alongside
      // so the log still shows what was actually rolled. Unnamed rolls just show the
      // expression, which is what a bare "2d6+3" should look like.
      var say = (demonSay.value || '').trim();
      // who is filled in by emit() from the current actor, so the entry reads as
      // that player's roll wherever it appears.
      emit({
        action: say ? (say + ' — ' + raw) : raw,
        total: res.total, detail: res.detail, extra: null
      });
      demonIn.select();          // ready to roll the same thing again
    }

    demonGo.addEventListener('click', demonRoll);
    demonIn.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter') { ev.preventDefault(); demonRoll(); }
    });
    // Enter in the declaration rolls too, so you can type a name and fire without
    // reaching for the mouse.
    demonSay.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter') { ev.preventDefault(); demonRoll(); }
    });
    // Clear the complaint as soon as the expression is edited.
    demonIn.addEventListener('input', function () { demonNote.textContent = ''; });

    // DM only. It clears the log for EVERYONE (the server keeps a "cleared at" mark
    // and every panel drops what is older), so it asks once more before it fires:
    // the first click turns the button red, a second click within 4 s clears.
    var clearBtn = document.getElementById('dr-clear'), clearArmTimer = null;
    function disarmClear() {
      clearTimeout(clearArmTimer); clearArmTimer = null;
      clearBtn.classList.remove('dr-clear-arm'); clearBtn.textContent = 'clear';
    }
    clearBtn.addEventListener('click', function () {
      if (!isDMUser) return;
      if (!clearArmTimer) {
        clearBtn.classList.add('dr-clear-arm');
        clearBtn.textContent = 'clear for everyone?';
        clearArmTimer = setTimeout(disarmClear, 4000);
        return;
      }
      disarmClear();
      clearBtn.disabled = true;
      fetch('/api/rolls/clear', { method: 'POST' })
        .then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) {
          if (r.ok) applyClear(d.clearedAt);
          else toast(escapeHtml((d && d.error) || "couldn't clear the log"));
        }); })
        .catch(function () { toast("couldn't reach the server — log not cleared"); })
        .then(function () { clearBtn.disabled = false; });
    });
    syncClearBtn();
    document.getElementById('dr-older').addEventListener('click', loadFullHistory);
  }

  // ── the DM's clear ──
  // The server answers every /api/rolls with clearedAt, and sends 'dr-clear' live.
  // Anything at or before that mark is dropped from the list and never drawn again,
  // so neither the poll nor a replayed stream event can bring a cleared roll back.
  var clearedAt = 0;
  function applyClear(t) {
    t = Number(t) || 0;
    if (t <= clearedAt) return;
    clearedAt = t;
    if (listEl) Array.prototype.slice.call(listEl.children).forEach(function (el) {
      var e = el._entry;
      if (!e || !(e.ts > t)) el.parentNode.removeChild(el);
    });
    var ob = document.getElementById('dr-older');
    if (ob) { ob.style.display = ''; ob.disabled = false; ob.textContent = '↑ older rolls'; }
  }
  function syncClearBtn() {
    var b = document.getElementById('dr-clear');
    if (b) b.style.display = isDMUser ? '' : 'none';
  }

  // Pull everything still inside the server's retention window (2 weeks). renderEntry
  // dedupes by id, so the rolls already on screen aren't duplicated - only older ones
  // are added, below what's already there.
  function loadFullHistory() {
    var btn = document.getElementById('dr-older');
    if (btn) { btn.disabled = true; btn.textContent = 'loading…'; }
    return fetch('/api/rolls?all=1', { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        applyClear(d.clearedAt);
        var before = listEl ? listEl.children.length : 0;
        (d.rolls || []).forEach(function (e) { renderEntry(e, false); });
        var added = (listEl ? listEl.children.length : 0) - before;
        if (btn) {
          if (added > 0) { btn.disabled = false; btn.textContent = '↑ older rolls'; }
          else { btn.textContent = 'nothing older kept'; btn.disabled = true; }
        }
      })
      .catch(function () {
        if (btn) { btn.disabled = false; btn.textContent = '↑ older rolls'; }
      });
  }

  // ── sync with the server (history + live SSE + a polling fallback) ─────────
  // The log fetches /api/rolls and renders each entry; renderEntry() dedupes by id, so
  // fetching the same history repeatedly only ever adds rolls we haven't shown yet.
  function loadHistory() {
    return fetch('/api/rolls').then(function (r) { return r.json(); }).then(function (d) {
      applyClear(d.clearedAt);
      // Oldest→newest so prepending leaves the newest on top; already-shown ids are skipped.
      (d.rolls || []).forEach(function (e) { renderEntry(e, false); });
    }).catch(function () {});
  }

  // Live roll sync PRIMARILY rides the host tool's MAIN SSE stream (DiceRoll.ingestRemote is
  // called per 'dr-roll' event) — that's instant and needs no extra connection. BUT SSE can be
  // buffered or dropped over the Cloudflare tunnel (the same reason the atlas/NPC tools poll
  // their content), and the roll log had no fallback — so a player's roll never appeared for
  // others until a reload. This poll is the safety net: every 2s it re-fetches the history and
  // renders anything SSE missed. Cheap (≤200 short entries, deduped; a poll with nothing new
  // does zero DOM work), and it makes EVERY roll from EVERYONE show up live in just the rolls
  // window — no page refresh. 2s keeps a dropped-SSE roll feeling near-instant; the extra no-op
  // requests when SSE is healthy are negligible at this scale (~a few small GETs/sec, tab-paused
  // when hidden). Rolls poll faster than combat (4s) because they're the most time-sensitive.
  // ADAPTIVE: 2s only matters when SSE isn't delivering. While the stream is
  // provably alive (window.SSEHealth — fed by the host page's heartbeat), rolls
  // already arrive instantly via ingestRemote, so the poll drops to a slow
  // backstop. The moment the stream goes quiet it snaps back to 2s.
  var POLL_MS      = 2000;    // SSE looks dead → near-instant recovery
  var POLL_SLOW_MS = 15000;   // SSE delivering → just a backstop
  var pollTimer = null;
  function pollDelay() {
    var h = window.SSEHealth;
    return (h && typeof h.isHealthy === 'function' && h.isHealthy()) ? POLL_SLOW_MS : POLL_MS;
  }
  function pollTick() {
    if (isDMUser || wild.requests.length || wild.choices.length) fetchWild();
    loadHistory().then(function () { pollTimer = setTimeout(pollTick, pollDelay()); },
                       function () { pollTimer = setTimeout(pollTick, pollDelay()); });
  }
  function startPolling() {
    if (pollTimer) return;
    // Pause polling while the tab is hidden (no one's watching); resume on focus and catch up.
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) { clearTimeout(pollTimer); pollTimer = null; }
      else if (!pollTimer) { loadHistory(); pollTimer = setTimeout(pollTick, pollDelay()); }
    });
    pollTimer = setTimeout(pollTick, pollDelay());
  }

  function init() {
    buildPanel();
    loadHistory();
    startPolling();
    fetchWild();
    // Which sheets this viewer controls decides who may press a Wild Magic follow-up.
    fetch('/api/whoami', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (w) {
      var p = w && w.player;
      myChars = p ? (Array.isArray(p.characterIds) && p.characterIds.length ? p.characterIds : (p.characterId ? [p.characterId] : [])) : [];
      refreshWildEntries();
    }).catch(function () {});
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  var CSS = [
    '#dr-panel{position:fixed;right:0;bottom:16px;z-index:4000;display:flex;align-items:flex-end;font-family:system-ui,Segoe UI,sans-serif;transition:transform .25s ease}',
    '#dr-panel.dr-collapsed{transform:translateX(calc(100% - 34px))}',
    // Collapsed: hide the content so the panel shrinks to just the fixed-height handle tab,
    // never covering the panels stacked above it regardless of how many rolls are logged.
    '#dr-panel.dr-collapsed .dr-panel-inner{display:none}',
    '#dr-panel.dr-collapsed #dr-handle{align-self:flex-end;height:120px}',
    '#dr-handle{align-self:stretch;width:34px;border:none;border-radius:6px 0 0 6px;background:#2a1e0c;color:#e8c96a;cursor:url(\'/art/link.cur\'), pointer;font-size:16px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;padding:10px 0;box-shadow:-2px 0 10px rgba(0,0,0,.4)}',
    '#dr-handle span{writing-mode:vertical-rl;text-orientation:upright;font-size:9px;letter-spacing:2px;color:#b8924a}',
    '.dr-panel-inner{width:270px;max-height:60vh;background:#140f06;border:1px solid #3a2a0a;border-right:none;border-radius:6px 0 0 6px;display:flex;flex-direction:column;box-shadow:-4px 0 24px rgba(0,0,0,.5)}',
    '.dr-panel-head{display:flex;align-items:center;justify-content:space-between;padding:8px 10px;background:#0e0a04;color:#e8c96a;font-family:Cinzel,serif;font-size:.8rem;letter-spacing:.06em;border-bottom:1px solid #3a2a0a}',
    '#dr-clear{background:none;border:1px solid #3a2a0a;color:#8a6a30;border-radius:3px;font-size:.6rem;padding:2px 7px;cursor:url(\'/art/link.cur\'), pointer;letter-spacing:.05em}',
    '#dr-clear:hover{color:#e8c96a;border-color:#6a4a10}',
    '#dr-clear.dr-clear-arm{color:#f0c0ba;border-color:#c04a44;background:rgba(192,74,68,.18)}',
    '#dr-clear:disabled{opacity:.5;cursor:default}',
    // See .cp-list in combat-panel.js: min-height:0 is required for a flex child to scroll
    // inside a max-height flex column, otherwise the list overflows and the top is cut off.
    '.dr-list{overflow-y:auto;overscroll-behavior:contain;min-height:0;flex:1 1 auto;padding:6px;display:flex;flex-direction:column;gap:5px}',
    '#dr-older{flex:0 0 auto;background:#12100a;border:none;border-top:1px solid #3a2a0a;color:#9a8a5a;font-family:inherit;font-size:.7rem;padding:6px;cursor:pointer;letter-spacing:.04em}',
    '#dr-older:hover:not(:disabled){background:#1e1a10;color:#c8a04a}',
    '#dr-older:disabled{cursor:default;opacity:.6}',
    '.dr-entry{background:#1c1509;border:1px solid #2e2410;border-left:3px solid #6a5a2a;border-radius:4px;padding:5px 8px}',
    // Advantage → green, disadvantage → red: a thicker coloured rail + a tinted background so an
    // adv/dis roll reads as green/red at a glance (matching the green/red on the roll trigger).
    '.dr-entry.dr-e-adv{border-left-width:4px;border-left-color:#3f9d54;background:linear-gradient(90deg,rgba(63,157,84,.16),rgba(28,21,9,0))}',
    '.dr-entry.dr-e-disadv{border-left-width:4px;border-left-color:#c04a44;background:linear-gradient(90deg,rgba(192,74,68,.16),rgba(28,21,9,0))}',
    '.dr-entry.dr-e-adv .dr-e-mode{color:#5fbf74;font-weight:600}',
    '.dr-entry.dr-e-disadv .dr-e-mode{color:#e07a72;font-weight:600}',
    '.dr-entry.dr-e-adv .dr-e-total{color:#bfe8c8}.dr-entry.dr-e-disadv .dr-e-total{color:#f0c0ba}',
    // hidden roll (DM-only view): muted + a dashed steel-blue rail so it reads as "secret"
    '.dr-entry.dr-e-hidden{border-left-style:dashed;border-left-color:#5a7a9a;background:#141a20;opacity:.92}',
    '.dr-e-hidden-badge{font-size:.56rem;color:#7fa0c0;margin-left:6px;letter-spacing:.04em;font-weight:600;vertical-align:middle}',
    '.dr-e-top{display:flex;align-items:baseline;justify-content:space-between;gap:8px}',
    '.dr-e-who{font-family:Cinzel,serif;font-size:.72rem;color:#c8a04a;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.dr-e-total{font-size:1.15rem;font-weight:700;color:#f0e6c8;font-variant-numeric:tabular-nums}',
    '.dr-e-action{font-size:.74rem;color:#cbbfa0;margin-top:1px}',
    '.dr-e-mode{color:#8a7a50;font-style:italic}',
    '.dr-e-detail{font-family:Consolas,monospace;font-size:.62rem;color:#7f7050;margin-top:2px;word-break:break-word}',
    '.dr-e-extra{font-size:.66rem;color:#9a8a5a;font-style:italic;margin-top:2px}',
    // The die that did not count stays readable: struck through, not faded out.
    '.dr-kept{color:#f0e6c8;font-weight:700}.dr-drop{color:#a39370}',
    // ── dice demon ──
    // Sits between the panel header and the log, so it is the first thing under
    // the title and never scrolls away with the entries.
    '.dr-demon{padding:7px 9px;border-bottom:1px solid #3a2a10;background:#171008;' +
      'display:flex;flex-direction:column;gap:5px;flex:none}',
    '.dr-demon-head{font-family:Cinzel,serif;font-size:.6rem;letter-spacing:.09em;' +
      'text-transform:uppercase;color:#c8922a}',
    '.dr-demon-row{display:flex;gap:5px}',
    '.dr-demon input{flex:1;min-width:0;background:#0e0a04;border:1px solid #4a3410;' +
      'border-radius:3px;color:#f0e2b8;font-family:Cinzel,serif;font-size:.66rem;' +
      'padding:3px 6px;outline:none}',
    '.dr-demon input:focus{border-color:#c8922a}',
    '.dr-demon input::placeholder{color:#7a6a4a;font-style:italic}',
    '#dr-demon-go{flex:none;background:#2a1e0c;border:1px solid #6a4a10;border-radius:3px;' +
      'color:#e8c96a;font-family:Cinzel,serif;font-size:.62rem;letter-spacing:.05em;' +
      'padding:3px 12px;cursor:pointer}',
    '#dr-demon-go:hover{background:#3a2a10;color:#fff;border-color:#c8922a}',
    // A rejected expression flashes red rather than failing silently.
    '.dr-demon input.dr-demon-bad{border-color:#a03030;background:#2a1010}',
    '.dr-demon-note{font-size:.6rem;color:#c07a5a;font-style:italic;min-height:0}',
    // ── map ping ──
    '.dr-e-ping{display:inline-flex;align-items:center;gap:5px;margin-top:4px;padding:2px 8px;' +
      'background:#2a1e0c;border:1px solid #6a4a10;border-radius:3px;color:#e8c96a;' +
      'font-family:Cinzel,serif;font-size:.6rem;letter-spacing:.04em;cursor:pointer}',
    '.dr-e-ping:hover{background:#3a2a10;color:#fff;border-color:#c8922a}',
    '.dr-e-ping svg{flex:none}',
    // Corner toasts: fixed, above everything, and click-through except the buttons
    // themselves so a ping never blocks the map underneath it.
    '#dr-ping-toasts{position:fixed;right:14px;bottom:14px;z-index:9000;display:flex;' +
      'flex-direction:column;gap:6px;align-items:flex-end;pointer-events:none}',
    '.dr-ping-toast{pointer-events:auto;display:flex;align-items:center;gap:9px;' +
      'padding:7px 11px;background:rgba(20,14,6,.96);border:1px solid #c8922a;' +
      'border-left:3px solid #e03a2f;border-radius:4px;box-shadow:0 4px 16px rgba(0,0,0,.5);' +
      'animation:drPingIn .22s ease-out}',
    '.dr-ping-toast .dr-ping-who{font-family:Cinzel,serif;font-size:.72rem;color:#ffd98a}',
    '.dr-ping-toast .dr-e-ping{margin-top:0}',
    '.dr-ping-toast.dr-ping-out{opacity:0;transform:translateX(12px);transition:opacity .4s ease,transform .4s ease}',
    '@keyframes drPingIn{from{opacity:0;transform:translateX(16px)}to{opacity:1;transform:none}}',
    // trigger + mode colours
    '.dr-trigger{cursor:url(\'/art/link.cur\'), pointer;border-radius:3px;transition:background .1s,color .1s;position:relative}',
    '.dr-trigger:hover{background:rgba(212,160,23,.18);box-shadow:0 0 0 1px rgba(212,160,23,.4)}',
    '.dr-mode-adv{color:#2f8f47 !important;box-shadow:0 0 0 1px rgba(47,143,71,.6)}',
    '.dr-mode-disadv{color:#b6433f !important;box-shadow:0 0 0 1px rgba(182,67,63,.6)}',
    '.dr-mode-menu{position:fixed;z-index:4100;background:#140f06;border:1px solid #3a2a0a;border-radius:5px;box-shadow:0 6px 20px rgba(0,0,0,.6);display:flex;flex-direction:column;overflow:hidden}',
    '.dr-mode-opt{background:none;border:none;text-align:left;padding:6px 14px;font-family:Cinzel,serif;font-size:.7rem;letter-spacing:.04em;cursor:url(\'/art/link.cur\'), pointer;color:#cbbfa0;white-space:nowrap}',
    '.dr-mode-opt:hover{background:rgba(212,160,23,.15)}',
    '.dr-mode-opt-adv{color:#3f9d54}.dr-mode-opt-disadv{color:#c85a56}',
    '.dr-mode-opt-hidden{color:#7fa0c0}',
    // small round "use" buttons the host tools reuse
    '.dr-use-btn{background:#2a1e0c;color:#e8c96a;border:1px solid #6a4a10;border-radius:3px;font-size:.62rem;letter-spacing:.04em;padding:2px 8px;cursor:url(\'/art/link.cur\'), pointer;font-family:Cinzel,serif}',
    '.dr-use-btn:hover{background:#3a2a10;color:#fff}',
    // ── user-input damage button (character sheet's attack hub) ──
    // Markup, behaviour and animation live in sword-button.js, shared with the
    // docked attacks panel. Only the padding is set here.
    '.hub-udmg{padding:2px 7px}',
    // ── VEGAS attack celebration ──
    // A neon sign that plays inside the roll entry when an attack named "vegas" lands.
    // The art is /art/vegas.svg, loaded in an <img> so its internal SMIL animation runs
    // without its markup (and its ids, e.g. #glow) colliding with the host page.
    // grid-template-rows 0fr->1fr animates the height without hard-coding a pixel value,
    // so the entry expands smoothly whatever the panel width.
    '.dr-e-vegas{display:grid;grid-template-rows:0fr;opacity:0;margin-top:0;' +
      'transition:grid-template-rows .45s ease,opacity .45s ease,margin-top .45s ease}',
    '.dr-e-vegas.dr-vegas-in{grid-template-rows:1fr;opacity:1;margin-top:5px}',
    '.dr-e-vegas>div{overflow:hidden;min-height:0}',
    '.dr-e-vegas img{display:block;width:100%;height:auto;border-radius:3px;' +
      'background:radial-gradient(ellipse at center,#241a3a 0%,#0d0a16 70%)}',
    // The entry itself gets a neon rail while its sign is playing.
    '.dr-entry.dr-e-vegas-hit{border-left-color:#ff2d55;' +
      'background:linear-gradient(90deg,rgba(155,89,182,.20),rgba(28,21,9,0))}',
    // Reduced-motion: show the sign, skip the expand/fade.
    '@media (prefers-reduced-motion: reduce){' +
      '.dr-e-vegas{transition:none;grid-template-rows:1fr;opacity:1;margin-top:5px}}',
    // ── Wild Magic ──
    '.dr-wild{padding:6px 8px;border-bottom:1px solid #3a2a0a;background:#1a1024;display:flex;flex-direction:column;gap:6px;max-height:40vh;overflow:auto}',
    '.dr-wild-card{border:1px solid #6b3fa0;border-radius:4px;padding:6px 7px;background:rgba(120,60,180,.14)}',
    '.dr-wild-card.dr-wild-wait{border-style:dashed}',
    '.dr-wild-title{color:#e2c8ff;font-size:.74rem;font-weight:600;margin-bottom:4px}',
    '.dr-wild-sub{color:#bfa8d8;font-size:.66rem;line-height:1.35}',
    '.dr-wild-btns{display:flex;gap:6px}',
    '.dr-wild-btns button,.dr-wild-opt,.dr-wm-next{font:inherit;font-size:.68rem;border-radius:3px;padding:3px 8px;cursor:url(\'/art/link.cur\'), pointer}',
    '.dr-wild-yes{background:#3e7a3a;border:1px solid #5aa055;color:#f2fbef}',
    '.dr-wild-no{background:#3a1e1e;border:1px solid #7a3a3a;color:#f0c8c8}',
    '.dr-wild-opt{display:block;width:100%;text-align:left;margin-top:4px;background:#2a1a3a;border:1px solid #6b3fa0;color:#ecdcff;line-height:1.3}',
    '.dr-wild-opt b{color:#ffd24a;margin-right:4px}',
    '.dr-entry.dr-e-wild{border-left-color:#9b59b6;background:linear-gradient(90deg,rgba(155,89,182,.18),rgba(28,21,9,0))}',
    // Metamagic: a teal rail and a banner under the action naming the option, its cost and effect.
    '.dr-entry.dr-e-mm{border-left-width:4px;border-left-color:#2fb5a8;background:linear-gradient(90deg,rgba(47,181,168,.16),rgba(28,21,9,0))}',
    '.dr-mm{margin:3px 0 2px;padding:3px 6px;border:1px solid rgba(47,181,168,.45);border-radius:3px;background:rgba(47,181,168,.10);font-size:.68rem;color:#c8f0ea}',
    '.dr-mm-tag{font-size:.56rem;letter-spacing:.1em;color:#5fe0d2;font-weight:700}',
    '.dr-mm-pts{font-size:.6rem;color:#8fd8cf}',
    '.dr-mm-eff{margin-top:1px;font-style:italic;color:#a9e6de}',
    '.dr-wm-next{margin-top:5px;background:#4a2a6a;border:1px solid #9b59b6;color:#f2e6ff}',
    '.dr-wm-next:hover:not(:disabled){background:#5d3585}',
    '.dr-wm-next:disabled{opacity:.6}',
    '.dr-wm-note{margin-top:4px;font-size:.62rem;color:#bfa8d8;font-style:italic}',
    '#dr-handle.dr-handle-alert{background:#4a2a6a;color:#ffd24a;animation:drWildPulse 1.4s ease-in-out infinite}',
    '@keyframes drWildPulse{50%{box-shadow:-2px 0 14px rgba(255,210,74,.7)}}',
    '.dr-wild-toast{border-color:#9b59b6}',
    (window.SwordButton ? window.SwordButton.css('hub-udmg', { height: 14, boxWidth: 62 }) : '')
  ].join('\n');

  // public API
  window.DiceRoll = {
    trigger: trigger,
    emit: emit,
    // The map tool registers what "pan to this ping" means; tools without a map
    // register nothing and the buttons stay inert.
    onPing: function (fn) { _pingHandler = fn; },
    // A corner toast announcing someone's ping, with the same button. Shown for
    // `ms` and then removed. Separate from the roll panel so it is seen even when
    // the panel is closed — which is the point of a ping.
    pingToast: function (who, ping, ms) {
      var host = document.getElementById('dr-ping-toasts');
      if (!host) {
        host = document.createElement('div');
        host.id = 'dr-ping-toasts';
        document.body.appendChild(host);
      }
      var t = document.createElement('div');
      t.className = 'dr-ping-toast';
      t.innerHTML = '<span class="dr-ping-who">Ping by ' + escapeHtml(who || 'someone') + '</span>' +
                    '<button type="button" class="dr-e-ping" data-ping="' + escapeHtml(ping || '') +
                    '" title="Pan the map to this spot">' + PING_SVG + '<span>show me</span></button>';
      host.appendChild(t);
      // Fade, then remove — the element must go, or the corner slowly fills with
      // invisible toasts that still capture clicks.
      setTimeout(function () { t.classList.add('dr-ping-out'); }, (ms || 5000) - 400);
      setTimeout(function () { if (t.parentNode) t.parentNode.removeChild(t); }, ms || 5000);
    },
    d20Check: d20Check,
    rollExpression: rollExpression,
    fmtMod: fmtMod,
    setActor: function (name) { currentActor = name || 'Someone'; },
    getActor: function () { return currentActor; },
    // Host tools call this once whoami resolves so only the DM can hide rolls.
    // Redraws what depends on it: the Wild Magic prompts and the follow-up buttons
    // (history can render before the host page knows who is looking).
    setDM: function (v) { isDMUser = !!v; refreshWildEntries(); renderWild(); syncClearBtn(); },
    // Called by the host tool when a roll event arrives on its MAIN SSE stream.
    // The roll log no longer opens its own EventSource: each extra persistent SSE
    // consumes one of the browser's ~6 connections-per-origin, which starved tabs.
    ingestRemote: function (entry) { try { if (entry && entry.id) renderEntry(entry, true); } catch (_) {} },
    // An existing entry changed (a Wild Magic follow-up was used): redraw it in place.
    ingestUpdate: function (entry) { try { if (entry && entry.id) renderEntry(entry, false); } catch (_) {} },
    // The DM cleared the log ('dr-clear' on the host page's stream).
    ingestClear: function (t) { try { applyClear(t); } catch (_) {} },
    // A 'wm-state' event arrived on the host page's stream.
    ingestWild: ingestWild,
    refreshWild: fetchWild,
    // Tides of Chaos: the next d20 roll in this tab gets advantage.
    armNextD20: armNextD20,
    isArmed: function () { return !!armedD20; },
    onArmChange: function (fn) { armListener = fn; },
    toast: toast
  };
})();
