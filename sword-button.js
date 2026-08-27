// ─── USER-INPUT DAMAGE: THE SWORD BUTTON ─────────────────────────────────────
// One implementation, used by BOTH the character sheet's attack hub (npc_tool)
// and the docked attacks panel (combat-panel). Previously each carried its own
// copy and they drifted; this file is the single source.
//
// The interaction:
//   collapsed  a single sword, angled like a drawn blade
//   click   →  the button widens, the sword swings across to the left and a box
//              opens in the space it vacated
//   click   →  rolls what was typed, sends it to the roll log, collapses
//   click with an empty box →
//              a second sword flies in from the right, both turn red and cross,
//              they scale up with an overshoot, settle, then the second tilts,
//              exits right and fades. The button returns to its open state.
//
// The sword is inline SVG rather than the ⚔ glyph or a PNG: a glyph cannot be
// rotated into a cross, and an image would need a CSS filter to recolour. SVG
// paths take `fill: currentColor`, so the red state is a colour change.
(function (global) {
  'use strict';

  // A blade + crossguard + grip, drawn tip-up in a 24×64 box, origin at centre.
  // Kept deliberately simple: at ~14px tall on an attack card, detail is noise.
  const SWORD_PATH =
    'M12 2 L15 12 L15 40 L9 40 L9 12 Z' +          // blade
    'M4 41 H20 V45 H4 Z' +                          // crossguard
    'M10.5 45 H13.5 V57 H10.5 Z' +                  // grip
    'M8.5 57 H15.5 V61 H8.5 Z';                     // pommel

  function makeSword(cls) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 64');
    svg.setAttribute('class', cls);
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    p.setAttribute('d', SWORD_PATH);
    p.setAttribute('fill', 'currentColor');
    svg.appendChild(p);
    return svg;
  }

  // opts: { title, placeholder, onRoll(text) -> true if it rolled }
  // Class names are passed in so each host keeps its own visual weight.
  function createSwordButton(opts) {
    const P = opts.prefix;                       // 'cp-udmg' or 'hub-udmg'
    const b = document.createElement('button');
    b.type = 'button';
    b.className = (opts.className || '') + ' ' + P;
    b.title = opts.title || 'Damage decided now — click, type a number or 2d6+3, then click the sword';

    const s1 = makeSword(P + '-sword ' + P + '-s1');
    const s2 = makeSword(P + '-sword ' + P + '-s2');   // only seen during the error
    const inp = document.createElement('input');
    inp.className = P + '-in';
    inp.type = 'text';
    inp.placeholder = opts.placeholder || '2d6+3';
    inp.tabIndex = -1;
    b.appendChild(s1); b.appendChild(s2); b.appendChild(inp);

    let busy = false;
    const wait = ms => new Promise(r => setTimeout(r, ms));

    const collapse = () => {
      b.classList.remove(P + '-open');
      inp.value = ''; inp.tabIndex = -1;
    };

    // The full cross-swords sequence. Timings mirror the reference animation.
    async function failAnimation() {
      if (busy) return;
      busy = true;
      b.classList.add(P + '-bad');       // red

      // 1. the second sword flies in from the right and crosses the first
      b.classList.add(P + '-x-in');
      await wait(360);

      // 2. both scale up with an overshoot
      b.classList.add(P + '-x-big');
      await wait(280);

      // 3. and settle back
      b.classList.remove(P + '-x-big');
      await wait(280);

      // 4. the second tilts to match the first
      b.classList.add(P + '-x-tilt');
      await wait(220);

      // 5. then exits right and fades
      b.classList.add(P + '-x-out');
      await wait(420);

      // 6. reset, still open, box focused so you can type
      b.classList.remove(P + '-x-in', P + '-x-tilt', P + '-x-out', P + '-bad');
      busy = false;
      inp.focus();
    }

    const fire = () => {
      if (busy) return;
      const raw = (inp.value || '').trim();
      if (!raw) { failAnimation(); return; }
      const rolled = opts.onRoll(raw);            // host does the rolling + logging
      if (!rolled) { failAnimation(); return; }   // unparseable reads as an error too
      collapse();
    };

    b.addEventListener('click', ev => {
      if (ev.target === inp) return;              // typing must not re-fire
      if (busy) return;
      if (!b.classList.contains(P + '-open')) {
        b.classList.add(P + '-open');
        inp.tabIndex = 0;
        setTimeout(() => inp.focus(), 180);
      } else fire();
    });
    inp.addEventListener('keydown', ev => {
      if (ev.key === 'Enter')  { ev.preventDefault(); fire(); }
      if (ev.key === 'Escape') { ev.preventDefault(); collapse(); }
    });

    return b;
  }

  // Shared CSS, parameterised by prefix so each host can size it differently.
  function swordButtonCss(P, opts) {
    opts = opts || {};
    const h    = opts.height   || 15;     // sword height in px
    const boxW = opts.boxWidth || 62;     // input width when open
    return [
      // The button is the positioning context; both swords are absolute inside it
      // so the second can fly in without affecting layout.
      '.' + P + '{position:relative;display:inline-flex;align-items:center;gap:0;' +
        'overflow:hidden;transition:background .18s ease,border-color .18s ease}',
      '.' + P + ' .' + P + '-sword{height:' + h + 'px;width:auto;flex:none;' +
        'transition:transform .5s cubic-bezier(.4,0,.2,1),opacity .35s ease,color .18s ease}',
      // At rest: one sword, angled like a drawn blade.
      '.' + P + ' .' + P + '-s1{transform:rotate(45deg)}',
      // The second sits off to the right, invisible, until the error runs.
      '.' + P + ' .' + P + '-s2{position:absolute;left:6px;top:50%;opacity:0;' +
        'pointer-events:none;transform:translate(90px,-50%) rotate(-45deg)}',
      // Opening: the sword swings the other way and the box grows behind it.
      '.' + P + '.' + P + '-open{background:#3a2a10}',
      '.' + P + '.' + P + '-open .' + P + '-s1{transform:rotate(-45deg)}',
      '.' + P + ' .' + P + '-in{width:0;max-width:0;opacity:0;padding:0;margin:0;' +
        'border:0;outline:0;background:transparent;color:#f0e2b8;' +
        'font-family:Cinzel,serif;font-size:.62rem;' +
        'transition:width .55s cubic-bezier(.4,0,.2,1),max-width .55s cubic-bezier(.4,0,.2,1),' +
        'opacity .35s ease .06s,margin .55s ease}',
      '.' + P + '.' + P + '-open .' + P + '-in{width:' + boxW + 'px;max-width:' + boxW + 'px;' +
        'opacity:1;margin-left:6px;border-bottom:1px solid #6a4a10}',
      '.' + P + ' .' + P + '-in::placeholder{color:#8a7a5a}',

      // ── error: cross the swords ──
      '.' + P + '.' + P + '-bad{background:#4a1414;border-color:#a03030}',
      '.' + P + '.' + P + '-bad .' + P + '-sword{color:#ff6a5a}',
      // 1. fly in and cross
      '.' + P + '.' + P + '-x-in .' + P + '-s2{opacity:1;' +
        'transform:translate(0,-50%) rotate(-45deg);' +
        'transition:transform .35s cubic-bezier(.4,0,.2,1),opacity .2s ease}',
      '.' + P + '.' + P + '-x-in .' + P + '-s1{transform:rotate(45deg)}',
      // 2. overshoot bigger, then settle (the -big class is removed to settle)
      '.' + P + '.' + P + '-x-big .' + P + '-s1{transform:rotate(45deg) scale(1.55);' +
        'transition:transform .25s cubic-bezier(.34,1.56,.64,1)}',
      '.' + P + '.' + P + '-x-big .' + P + '-s2{transform:translate(0,-50%) rotate(-45deg) scale(1.55);' +
        'transition:transform .25s cubic-bezier(.34,1.56,.64,1)}',
      // 4. the second tilts to match the first
      '.' + P + '.' + P + '-x-tilt .' + P + '-s2{transform:translate(0,-50%) rotate(45deg);' +
        'transition:transform .2s ease}',
      // 5. exits right and fades
      '.' + P + '.' + P + '-x-out .' + P + '-s2{opacity:0;' +
        'transform:translate(90px,-50%) rotate(45deg) scale(.85);' +
        'transition:transform .4s ease-out,opacity .35s ease-out}',
    ].join('\n');
  }

  global.SwordButton = { create: createSwordButton, css: swordButtonCss };
})(window);
