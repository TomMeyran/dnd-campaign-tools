/* ═══════════════════════════════════════════════════════════════════════════
   SHARED MAP METHODS — used by BOTH the atlas (nocropi.html) and the map tool
   (map_tool.html). Served from the map-tool directory; both pages load it with
   a plain <script src> before their own inline script.

   WHAT BELONGS HERE
   Code that was byte-identical in both tools AND has no coupling to either
   tool's DOM or storage model:
     • SSEHealth              — the stream liveness watchdog
     • connectSharedSSE()     — EventSource + exponential backoff + watchdog
     • PARTY_MARKER_SVG       — the interlaced octagram markup
     • renderPartyMarkerEl()  — position a marker element from a {x,y} percent
     • hexPatternSvg()        — the honeycomb <svg> pattern source
     • hexPatternScale()      — pattern transform for a given cell size
     • HEX_TILE_W             — the pattern's base tile width

   WHAT DOES NOT BELONG HERE
   The hex-grid STATE layer stays in each tool. They look similar but sit on
   different storage (atlas: one global grid on locVisibility['__hexgrid__'];
   map tool: per-map grids on LOC_MAP['__hexgrid__']), different defaults, and
   different DOM lifecycles (atlas' SVG is static markup; the map tool clears
   #mapFrame on every buildMap() and re-mounts). Unifying that would need a
   storage adapter and an anchor strategy — more abstraction than it removes.
   ═══════════════════════════════════════════════════════════════════════════ */

/* ── SSE HEALTH WATCHDOG ────────────────────────────────────────────────────
   The tunnel can leave a stream OPEN while silently forwarding nothing: no
   error fires, so the browser never auto-reconnects and the page quietly goes
   stale. Silence is the only reliable signal — the server pings every 20s, so
   hearing nothing for much longer means the stream is dead. isHealthy() also
   lets the polling fallbacks back off while SSE is provably working. */
window.SSEHealth = window.SSEHealth || (function () {
  const SILENCE_MS = 50000;   // > 2 missed 20s heartbeats
  let lastBeat = Date.now();
  return {
    beat() { lastBeat = Date.now(); },
    sinceBeat() { return Date.now() - lastBeat; },
    isHealthy() { return (Date.now() - lastBeat) < SILENCE_MS; },
    SILENCE_MS
  };
})();

/* Open an SSE stream with reconnect handling shared by both tools.
     url     — the /api/events/... endpoint
     onData  — called with the PARSED message payload. 'ping' frames are
               swallowed here (they only prove liveness), so onData never sees
               them. Throwing inside onData is caught and ignored, matching the
               previous per-tool behaviour.
   Everything tool-specific lives in onData; the scaffolding below (backoff,
   jitter, silence watchdog) was identical in both files. */
function connectSharedSSE(url, onData) {
  let _retry = 0;
  let _watchdog = null;

  function attach() {
    const es = new EventSource(url);

    // Exponential backoff + jitter: a fixed retry means every open tab hammers a
    // downed tunnel forever, and tabs sync into simultaneous bursts.
    const reconnect = () => {
      if (_watchdog) { clearInterval(_watchdog); _watchdog = null; }
      try { es.close(); } catch (_) {}
      const wait = Math.min(30000, 1000 * Math.pow(2, _retry++)) + Math.random() * 1000;
      setTimeout(attach, wait);
    };

    es.onopen = () => { _retry = 0; SSEHealth.beat(); };

    // Force a reconnect when the stream goes silent past the heartbeat window.
    _watchdog = setInterval(() => {
      if (SSEHealth.sinceBeat() > SSEHealth.SILENCE_MS) reconnect();
    }, 10000);

    es.onmessage = e => {
      SSEHealth.beat();   // any traffic (incl. pings) proves liveness
      try {
        const data = JSON.parse(e.data);
        if (data.type === 'ping') return;   // heartbeat only
        onData(data);
      } catch (_) {}
    };

    // On connection error, close and reconnect with backoff. The server sends the
    // full current state on every (re)connect, so no updates are lost.
    es.onerror = () => reconnect();
  }
  attach();
}

/* ── PARTY MARKER ──────────────────────────────────────────────────────────
   Interlaced 8-point star ({8/3} octagram): 8 equal-width chords that weave
   over/under. Each <line> is a separate stroke so it can run its own staggered
   hue animation (see .oct-line in shared_map_style.css). */
const PARTY_MARKER_SVG = `
    <div class="party-label party-label-top">Party</div>
    <div class="party-star-wrap">
      <svg class="party-svg" viewBox="0 0 40 40" width="36" height="36" xmlns="http://www.w3.org/2000/svg">
        <line class="oct-line" x1="20"    y1="3"     x2="32.02" y2="32.02"/>
        <line class="oct-line" x1="32.02" y1="7.98"  x2="20"    y2="37"   />
        <line class="oct-line" x1="37"    y1="20"    x2="7.98"  y2="32.02"/>
        <line class="oct-line" x1="32.02" y1="32.02" x2="3"     y2="20"   />
        <line class="oct-line" x1="20"    y1="37"    x2="7.98"  y2="7.98" />
        <line class="oct-line" x1="7.98"  y1="32.02" x2="20"    y2="3"    />
        <line class="oct-line" x1="3"     y1="20"    x2="32.02" y2="7.98" />
        <line class="oct-line" x1="7.98"  y1="7.98"  x2="37"    y2="20"   />
      </svg>
    </div>
    <div class="party-label party-label-bot">Location</div>`;

/* Position a party-marker element from a {x, y} percent position, or hide it
   when there is none. Each tool keeps its own getPartyPos() (they read from
   different stores) and passes the result in. */
function renderPartyMarkerEl(el, pos) {
  if (!el) return;
  if (!pos) { el.style.display = 'none'; return; }
  el.style.display = 'block';
  el.style.left = pos.x + '%';
  el.style.top  = pos.y + '%';
}

/* ── HEX GRID PATTERN ──────────────────────────────────────────────────────
   Two pointy-top hexagons per tile (34.641 × 60) tiling into a seamless
   honeycomb. Circumradius 20 → neighbour distance √3·20.
   HEX_TILE_W is the pattern's base tile width: a cell of N px needs
   patternTransform="scale(N / HEX_TILE_W)". */
const HEX_TILE_W = 34.641;

function hexPatternSvg() {
  return '<svg id="hex-grid-overlay" xmlns="http://www.w3.org/2000/svg" preserveAspectRatio="none">' +
    '<defs><pattern id="hex-pattern" width="34.641" height="60" patternUnits="userSpaceOnUse" patternTransform="scale(3.2)">' +
    '<path fill="none" stroke="#000000" stroke-width="1.4" stroke-linejoin="round" ' +
    'd="M17.3205 0L34.641 10L34.641 30L17.3205 40L0 30L0 10Z M0 30L17.3205 40L17.3205 60L0 70L-17.3205 60L-17.3205 40Z"/>' +
    '</pattern></defs><rect width="100%" height="100%" fill="url(#hex-pattern)"/></svg>';
}

/* The patternTransform for a given on-screen cell width in px. */
function hexPatternScale(cellPx) {
  return 'scale(' + (cellPx / HEX_TILE_W) + ')';
}
