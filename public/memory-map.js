'use strict';
// ---------------------------------------------------------------------------
// The memory map — what it knows, and how that knowledge is connected.
// ---------------------------------------------------------------------------
//
// Mitchell asked to watch memory grow. The temptation with a graph view is to
// make it impressive; the requirement is that it be READABLE, which is the
// opposite pressure. Everything here is chosen to keep it legible as it grows:
//
//   - Edge weight carries meaning. An explicit [[ref]] is drawn solid because
//     something wrote it down; an inferred link is faint because it is a guess.
//     Drawing them identically would launder inference into fact.
//   - Isolated memories stay visible and are counted. A map that quietly hides
//     what it failed to connect flatters itself.
//   - The time scrubber is the feature he actually asked for — not decoration.
//     Dragging it to the left rewinds to an emptier mind.
//
// No D3. A force simulation is ~60 lines and adding a charting library to the
// dependency tree for one screen is a bad trade. It is O(n²) per tick, which is
// fine to a few hundred nodes and is capped below.

const KIND = {
  lesson:     { color: '#f5b23d', label: 'Lesson' },
  fact:       { color: '#7cc4ff', label: 'Fact' },
  person:     { color: '#4ec97a', label: 'Person' },
  project:    { color: '#b48cff', label: 'Project' },
  decision:   { color: '#ff9f7c', label: 'Decision' },
  preference: { color: '#7cffe0', label: 'Preference' },
  note:       { color: '#8a97a6', label: 'Note' },
  research:   { color: '#f0665e', label: 'Research' },
  memory:     { color: '#7cc4ff', label: 'Memory' },
};
const colorOf = (k) => (KIND[k] || KIND.memory).color;

// Beyond this the O(n²) tick stops being free AND the picture stops being
// readable, which matters more. We show the most connected and say so.
const MAX_RENDER = 400;

function layout(nodes, edges, w, h) {
  const sim = nodes.map((n, i) => ({
    ...n,
    // Seeded ring rather than random, so the same graph lays out the same way
    // twice — a map that rearranges itself on every visit cannot be learned.
    x: w / 2 + Math.cos((i / nodes.length) * Math.PI * 2) * (Math.min(w, h) / 3),
    y: h / 2 + Math.sin((i / nodes.length) * Math.PI * 2) * (Math.min(w, h) / 3),
    vx: 0, vy: 0,
  }));
  const byId = new Map(sim.map((n) => [n.id, n]));
  const links = edges
    .map((e) => ({ ...e, a: byId.get(e.source), b: byId.get(e.target) }))
    .filter((l) => l.a && l.b);

  // Repulsion scales with the room each node actually has. A fixed constant
  // packs a small graph into the middle of a large canvas — which is what made
  // eleven memories look like a knot with the labels on top of each other —
  // and lets a large one fly apart. Tie it to area-per-node instead.
  const REPULSION = Math.max(2600, Math.min(26000, (w * h) / Math.max(4, nodes.length) * 0.09));
  // How long a link wants to be. Labels are drawn beside their node, so the rest
  // length has to leave room for text, not just for the dots.
  const REST = Math.max(90, Math.min(190, Math.sqrt((w * h) / Math.max(6, nodes.length)) * 0.75));
  const SPRING = 0.05;
  const DAMP = 0.85;

  for (let step = 0; step < 300; step += 1) {
    for (let i = 0; i < sim.length; i += 1) {
      const a = sim[i];
      for (let j = i + 1; j < sim.length; j += 1) {
        const b = sim[j];
        let dx = b.x - a.x, dy = b.y - a.y;
        let d2 = dx * dx + dy * dy;
        if (d2 < 1) { dx = (i - j) || 1; dy = 1; d2 = 2; }
        const f = REPULSION / d2;
        const d = Math.sqrt(d2);
        const fx = (dx / d) * f, fy = (dy / d) * f;
        a.vx -= fx; a.vy -= fy; b.vx += fx; b.vy += fy;
      }
    }
    for (const l of links) {
      // A spring with a REST LENGTH, not a pull proportional to distance.
      // Proportional attraction has no equilibrium — connected nodes keep
      // pulling until they sit on top of each other, which is why the cluster
      // collapsed into a knot while the unconnected nodes had the whole canvas.
      // Now a link relaxes at REST and pushes back if it gets shorter than that.
      const k = SPRING * (l.kind !== 'relates' ? 1.5 : 0.5 + l.strength);
      const dx = l.b.x - l.a.x, dy = l.b.y - l.a.y;
      const d = Math.sqrt(dx * dx + dy * dy) || 1;
      const pull = (d - REST) * k / d;
      l.a.vx += dx * pull; l.a.vy += dy * pull;
      l.b.vx -= dx * pull; l.b.vy -= dy * pull;
    }
    for (const n of sim) {
      n.vx += (w / 2 - n.x) * 0.0016;
      n.vy += (h / 2 - n.y) * 0.0016;
      n.vx *= DAMP; n.vy *= DAMP;
      n.x += Math.max(-24, Math.min(24, n.vx));
      n.y += Math.max(-24, Math.min(24, n.vy));
      const m = 34;
      n.x = Math.max(m, Math.min(w - m, n.x));
      n.y = Math.max(m, Math.min(h - m, n.y));
    }
  }
  return { sim, links, byId };
}

const radius = (n) => 5 + Math.min(9, (n.degree || 0) * 1.4) + (n.kind === 'research' ? 1.5 : 0);

/**
 * Mount the map into `host`. Returns a controller so the pane can dispose of it
 * — an abandoned canvas that keeps re-rendering on resize is a leak you only
 * notice as unexplained slowness.
 */
function mountMemoryMap(host, graph, opts = {}) {
  const all = graph.nodes || [];
  const edges = graph.edges || [];
  const stats = graph.stats || {};
  const span = stats.span && stats.span[1] ? stats.span : [0, Date.now()];

  if (!all.length) {
    host.innerHTML = `<div class="empty" style="margin-top:16vh">
      <h2>Nothing remembered yet</h2>
      <p class="dim">As your agents learn things, research topics and write notes,
      they appear here and link themselves together.<br>
      Ask one to research something and watch this fill in.</p></div>`;
    return { destroy() {} };
  }

  const kinds = Object.keys(stats.byKind || {}).sort();
  host.innerHTML = `
    <div class="row" style="margin-bottom:10px;align-items:center">
      <div class="grow">
        <b>${all.length} memories</b>
        <span class="dim">· ${stats.explicit || 0} written links · ${stats.inferred || 0} inferred
        · ${stats.isolated || 0} unconnected</span>
        <span id="mm-truncated" class="tag" style="display:none;color:var(--amber);border-color:var(--amber)"></span>
      </div>
      <label class="dim" style="font-size:12px">
        <input type="checkbox" id="mm-iso" checked> show unconnected
      </label>
    </div>
    <div id="mm-legend" class="row" style="gap:14px;margin-bottom:10px;font-size:11.5px">
      ${kinds.map((k) => `<span class="dim"><i style="display:inline-block;width:9px;height:9px;
        border-radius:50%;background:${colorOf(k)};margin-right:5px"></i>${(KIND[k] || {}).label || k}
        ${stats.byKind[k]}</span>`).join('')}
      <span style="margin-left:auto;color:#a8b6c6">
        <b style="color:#e8eef5">—</b> written down &nbsp; <b style="color:#a8b6c6">┄</b> inferred</span>
    </div>
    <style>
      /* The detail panel WRAPS below the map rather than taking a fixed column.
         At a 1080px window the fixed 270px column left the canvas too narrow to
         read — labels clipped and the cluster bunched up. Flex-basis lets both
         sit side by side when there is room and stack when there is not, which
         is decided by the pane's own width, not the viewport's. */
      .mm-layout { display:flex; gap:14px; align-items:flex-start; flex-wrap:wrap; }
      /* 640, not 440. At 440 the panel still fitted beside the map in a 1080px
         window and the map got ~465px — enough to render, not enough to read.
         The map is the thing; the panel goes underneath as soon as keeping it
         alongside would cost the map its width. */
      .mm-main   { flex:1 1 640px; min-width:0; }
      .mm-side   { flex:1 1 260px; min-width:260px; }
    </style>
    <div class="mm-layout">
      <div class="mm-main">
        <canvas id="mm-canvas" tabindex="0" role="img"
          aria-label="Network map of ${all.length} memories and ${edges.length} links.
          Use arrow keys to move between memories."
          style="width:100%;height:min(62vh,560px);display:block;border:1px solid var(--line);
                 border-radius:10px;background:#0b0d10;outline-offset:2px;cursor:grab"></canvas>
        <div class="row" style="margin-top:10px;align-items:center;gap:10px">
          <label for="mm-time" class="dim" style="font-size:12px;white-space:nowrap">Grew over time</label>
          <input id="mm-time" type="range" min="0" max="1000" value="1000" step="1"
            style="flex:1;height:24px" aria-describedby="mm-when">
          <span id="mm-when" class="dim" style="font-size:12px;min-width:132px;text-align:right"></span>
        </div>
      </div>
      <div id="mm-detail" class="mm-side"></div>
    </div>`;

  const canvas = host.querySelector('#mm-canvas');
  const detail = host.querySelector('#mm-detail');
  const slider = host.querySelector('#mm-time');
  const when = host.querySelector('#mm-when');
  const isoBox = host.querySelector('#mm-iso');
  const ctx = canvas.getContext('2d');

  const NOTHING_SELECTED = `<div class="card" style="border-style:dashed">
      <b style="font-size:12.5px">Nothing selected</b>
      <div class="dim" style="font-size:12px;margin-top:5px">Click a memory — or focus the map and
      use the arrow keys — to read it and see what it connects to.</div></div>`;
  detail.innerHTML = NOTHING_SELECTED;

  let placed = null;      // laid-out nodes for the CURRENT filter
  let selected = null;
  let hover = null;
  let cutoff = span[1];
  let showIsolated = true;

  const visibleNodes = () => {
    const base = all.filter((n) => n.at <= cutoff);
    const keep = showIsolated ? base : base.filter((n) => n.degree > 0);
    if (keep.length <= MAX_RENDER) return keep;
    return [...keep].sort((a, b) => b.degree - a.degree).slice(0, MAX_RENDER);
  };

  function relayout() {
    const nodes = visibleNodes();
    // Say so when the map is not showing everything. The comment above MAX_RENDER
    // promised this and nothing did it, so past the cap the header read as if the
    // whole mind were on screen.
    const eligible = all.filter((n) => n.at <= cutoff && (showIsolated || n.degree > 0)).length;
    const trunc = host.querySelector('#mm-truncated');
    if (trunc) {
      const hidden = eligible - nodes.length;
      trunc.style.display = hidden > 0 ? '' : 'none';
      trunc.textContent = hidden > 0 ? `showing the ${nodes.length} most connected · ${hidden} not drawn` : '';
    }
    const ids = new Set(nodes.map((n) => n.id));
    const es = edges.filter((e) => ids.has(e.source) && ids.has(e.target));
    const w = canvas.width / (window.devicePixelRatio || 1);
    const h = canvas.height / (window.devicePixelRatio || 1);
    placed = nodes.length ? layout(nodes, es, w, h) : { sim: [], links: [], byId: new Map() };
    if (selected && !placed.byId.has(selected)) selected = null;
    draw();
  }

  function resize() {
    const dpr = window.devicePixelRatio || 1;
    const r = canvas.getBoundingClientRect();
    if (!r.width) return;
    canvas.width = Math.round(r.width * dpr);
    canvas.height = Math.round(r.height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    relayout();
  }

  function draw() {
    const w = canvas.width / (window.devicePixelRatio || 1);
    const h = canvas.height / (window.devicePixelRatio || 1);
    ctx.clearRect(0, 0, w, h);
    if (!placed || !placed.sim.length) {
      ctx.fillStyle = '#8a97a6';
      ctx.font = '13px system-ui';
      ctx.textAlign = 'center';
      ctx.fillText('Nothing had been learned yet at this point in time.', w / 2, h / 2);
      ctx.textAlign = 'start';
      return;
    }

    const labelBoxes = [];        // reset every frame; labels must not stack up
    const near = new Set();
    if (selected) {
      for (const l of placed.links) {
        if (l.source === selected) near.add(l.target);
        else if (l.target === selected) near.add(l.source);
      }
    }
    const dim = (n) => selected && n.id !== selected && !near.has(n.id);

    for (const l of placed.links) {
      const touches = selected && (l.source === selected || l.target === selected);
      const explicit = l.kind !== 'relates';
      ctx.beginPath();
      ctx.setLineDash(explicit ? [] : [3, 4]);
      // Contrast, not taste. "Solid means written down, faint means a guess" is
      // the map's central honesty claim, and it was drawn at 1.32:1 against the
      // canvas — effectively invisible in daylight, which makes the distinction
      // decorative. Both classes now clear 3:1 (WCAG 1.4.11 for meaningful
      // graphics); they stay distinguishable by DASH and WIDTH, which survive
      // being legible.
      ctx.strokeStyle = touches ? '#7cc4ff'
        : explicit ? 'rgba(232,238,245,.85)' : 'rgba(168,182,198,.62)';
      ctx.lineWidth = touches ? 2.2 : explicit ? 1.6 : 1.1;
      ctx.moveTo(l.a.x, l.a.y);
      ctx.lineTo(l.b.x, l.b.y);
      ctx.stroke();
    }
    ctx.setLineDash([]);

    for (const n of placed.sim) {
      const r = radius(n);
      const faded = dim(n);
      ctx.globalAlpha = faded ? 0.5 : 1;   // 0.22 was erasure, not de-emphasis
      ctx.beginPath();
      ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
      ctx.fillStyle = colorOf(n.kind);
      ctx.fill();
      if (n.id === selected || n.id === hover) {
        ctx.lineWidth = 2;
        ctx.strokeStyle = '#e8eef5';
        ctx.stroke();
      }
      // Label only what can be read: everything when the map is small, and the
      // well-connected plus the current selection when it is not. A map where
      // every label overlaps has no labels.
      const labelled = placed.sim.length <= 45 || n.degree >= 3 || n.id === selected || n.id === hover;
      if (labelled && !faded) {
        ctx.globalAlpha = 0.92;
        ctx.fillStyle = '#c6d2de';
        ctx.font = '11px system-ui,sans-serif';
        const t = n.title.length > 26 ? `${n.title.slice(0, 25)}…` : n.title;
        // Flip to the left when the label would run past the edge. A clipped
        // label is worse than an offset one: it reads as a different, shorter
        // memory rather than as a rendering limit.
        const tw = ctx.measureText(t).width;
        const right = n.x + r + 4;
        const lx = right + tw > w - 6 ? Math.max(4, n.x - r - 4 - tw) : right;
        const ly = n.y + 3.5;
        // Two labels on top of each other are unreadable AND misleading — the
        // overlap reads as one long title. The selected and hovered nodes always
        // win; anything else steps aside.
        const box = { x: lx - 2, y: ly - 10, w: tw + 4, h: 13 };
        const clash = labelBoxes.some((b) => box.x < b.x + b.w && box.x + box.w > b.x
          && box.y < b.y + b.h && box.y + box.h > b.y);
        const mustShow = n.id === selected || n.id === hover;
        if (!clash || mustShow) {
          labelBoxes.push(box);
          ctx.fillText(t, lx, ly);
        }
      }
      ctx.globalAlpha = 1;
    }
  }

  function showDetail(id) {
    const n = placed.byId.get(id) || all.find((x) => x.id === id);
    if (!n) { detail.innerHTML = ''; return; }
    const links = placed.links
      .filter((l) => l.source === id || l.target === id)
      .map((l) => ({ other: l.source === id ? l.b : l.a, kind: l.kind, strength: l.strength }))
      .sort((a, b) => b.strength - a.strength);
    detail.innerHTML = `<div class="card">
        <div class="row"><span class="tag" style="color:${colorOf(n.kind)};border-color:${colorOf(n.kind)}">
          ${(KIND[n.kind] || {}).label || n.kind}</span>
          <b class="grow">${esc(n.title)}</b></div>
        <pre>${esc(String(n.body || '').slice(0, 700)) || '(no detail)'}</pre>
        <div class="dim" style="font-size:11.5px;margin-top:7px">
          ${esc(n.agent || 'unattributed')} · ${n.at ? new Date(n.at).toLocaleDateString() : 'undated'}</div>
      </div>
      <div class="card">
        <b style="font-size:12.5px">Connected to</b>
        ${links.length ? `<table>${links.map((l) => `<tr>
            <td><button class="ghost mm-jump" data-id="${esc(l.other.id)}"
                  style="max-width:100%;text-align:left;white-space:normal">${esc(l.other.title)}</button></td>
            <td class="dim">${l.kind === 'same' ? 'same subject' : l.kind === 'refers' ? 'written' : `inferred ${Math.round(l.strength * 100)}%`}</td>
          </tr>`).join('')}</table>`
          : '<div class="dim" style="font-size:12px;margin-top:6px">Nothing yet — this memory stands alone.</div>'}
      </div>`;
    for (const b of detail.querySelectorAll('.mm-jump')) {
      b.onclick = () => { selected = b.dataset.id; draw(); showDetail(selected); };
    }
  }

  const at = (ev) => {
    const r = canvas.getBoundingClientRect();
    return { x: ev.clientX - r.left, y: ev.clientY - r.top };
  };
  const hit = (p) => {
    if (!placed) return null;
    // NEAREST wins, and only within its own reach. The previous form kept a
    // `radius + 6` floor after bestD had shrunk, so a big hub 15px away could
    // steal a click from a small node 4px away — clicking one dot and getting
    // another's contents, which reads as "the app is broken".
    let best = null, bestD = Infinity;
    for (const n of placed.sim) {
      const d = Math.hypot(n.x - p.x, n.y - p.y);
      if (d <= radius(n) + 8 && d < bestD) { best = n; bestD = d; }
    }
    return best;
  };

  const onMove = (ev) => {
    const n = hit(at(ev));
    const id = n ? n.id : null;
    if (id !== hover) { hover = id; canvas.style.cursor = id ? 'pointer' : 'grab'; draw(); }
  };
  const onClick = (ev) => {
    const n = hit(at(ev));
    selected = n ? n.id : null;
    draw();
    if (n) showDetail(n.id); else detail.innerHTML = NOTHING_SELECTED;
  };
  // Arrow keys walk the map in reading order, so it is usable without a mouse
  // rather than merely focusable — a canvas that takes focus and then does
  // nothing is worse than one that cannot be focused at all.
  const onKey = (ev) => {
    if (!placed || !placed.sim.length) return;
    const order = [...placed.sim].sort((a, b) => (a.y - b.y) || (a.x - b.x));
    const i = order.findIndex((n) => n.id === selected);
    let next = null;
    if (ev.key === 'ArrowRight' || ev.key === 'ArrowDown') next = order[(i + 1 + order.length) % order.length];
    else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowUp') next = order[(i - 1 + order.length) % order.length];
    else if (ev.key === 'Escape') { selected = null; detail.innerHTML = NOTHING_SELECTED; draw(); return; }
    else return;
    ev.preventDefault();
    selected = next.id;
    draw();
    showDetail(selected);
  };

  // The label follows the drag immediately; the expensive relayout waits for the
  // drag to settle. Laying out on every input event meant each pixel of travel
  // queued a synchronous O(n²) pass — at the render cap that is ~2s of frozen UI
  // per pixel, on the one control Mitchell actually asked for.
  let timeTimer = null;
  const onTime = () => {
    const f = Number(slider.value) / 1000;
    cutoff = span[0] + (span[1] - span[0]) * f;
    const n = all.filter((x) => x.at <= cutoff).length;
    when.textContent = f >= 1
      ? `all ${all.length}, to now`
      : `${n} of ${all.length} · ${new Date(cutoff).toLocaleDateString()}`;
    clearTimeout(timeTimer);
    timeTimer = setTimeout(relayout, 90);
  };
  const onIso = () => { showIsolated = isoBox.checked; relayout(); };

  canvas.addEventListener('mousemove', onMove);
  canvas.addEventListener('click', onClick);
  canvas.addEventListener('keydown', onKey);
  slider.addEventListener('input', onTime);
  isoBox.addEventListener('change', onIso);

  // First paint is driven by ResizeObserver, NOT requestAnimationFrame.
  // rAF does not fire in a background tab, so a map mounted while the window is
  // behind another one stays at the canvas default of 300×150 and draws nothing
  // — and comes back wrong-sized rather than empty, which is harder to notice.
  // ResizeObserver fires on layout regardless of visibility, and gives us the
  // window-resize handling in the same subscription.
  const ro = new ResizeObserver(() => { resize(); });
  ro.observe(canvas);
  onTime();                 // label + cutoff are independent of measurement
  resize();                 // and if the element is already measurable, draw now

  return {
    destroy() {
      ro.disconnect();
      canvas.removeEventListener('mousemove', onMove);
      canvas.removeEventListener('click', onClick);
      canvas.removeEventListener('keydown', onKey);
    },
  };
}
