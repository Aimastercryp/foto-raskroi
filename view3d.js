"use strict";
/* 3D-вид изделия. Сцену (где стоит каждая деталь, её форма, что открывается) считает движок — raskroi/scene.py;
   здесь только показ: WebGL без библиотек. Один холст на всё приложение: перерисовка экрана переставляет его,
   вид, открытые двери и выбранная деталь остаются. */

const V3 = (() => {
  const st = { yaw: -0.55, pitch: 0.28, dist: 3000, target: [0, 0, 0], view: "all", fronts: "on", explode: false, dims: true,
    sel: null, only: "", open: {}, free: false }; // free — мастер сам приблизил или сдвинул: кадр за ним не подгоняем
  let canvas, gl, prog, wrap, lab, scene = null, key = null, chunks = [], groups = [], picks = [], dimBuf = null, labels = [];
  let boundsLo = [0, 0, 0], boundsHi = [1, 1, 1], raf = 0, kx = 0, last = 0, ro = null, onPick = () => {}, failed = "", bg = [1, 1, 1], goal = null, fitDist = 1, fresh = false;
  const STRIDE = 17, AX = { x: 0, y: 1, z: 2 };

  // ---------- цвет по названию декора (приблизительно) ----------
  const hex = s => [1, 3, 5].map(i => parseInt(s.slice(i, i + 2), 16) / 255);
  const mix = (a, b, k) => a.map((x, i) => x + (b[i] - x) * k);
  const WOODS = [[/венге|wenge/, "#46342c"], [/сонома|sonoma/, "#d6bd9a"], [/орех|горіх|noce|walnut/, "#80604a"], [/ясень|ясен/, "#cdb795"],
    [/каштан/, "#8d6242"], [/вишн|яблон|груш|махагон/, "#a4653f"], [/ольх|вільх|клен|берез|сосн|бук(?![а-я])/, "#dab88b"],
    [/гикори|ильм|вяз|акаци|тик(?![а-я])|олива/, "#a98360"], [/дуб|oak|quercia/, "#c4a070"], [/дерево|древес/, "#bd9870"]];
  const PLAIN = [[/антрацит|графит|графіт|graphite|anthracite/, "#4b4f54"], [/черн|чорн|black|оникс|угольн/, "#2c2d30"],
    [/крем|ванил|молоч|магнол|слонов/, "#efe6d3"], [/бел|біл|white|снег|альпий|алебастр/, "#f5f5f2"],
    [/кашемир|cashmere/, "#d9cebf"], [/капучино|латте|бежев|песоч|песок|шампан/, "#d6c4a8"], [/трюфел|табак|шокол|какао|коричн/, "#6f5140"],
    [/бетон|камен|шифер|цемент|concret/, "#a6a7a4"], [/серебр|алюмин|металл|платин/, "#b9bcc0"], [/сер|сір|grey|gray|пепел/, "#a7abb0"],
    [/красн|червон|бордо|рубин/, "#a5342f"], [/голуб|блакит/, "#a3c2d6"], [/син|морск|индиго|blue/, "#35507c"],
    [/зелен|олив|шалф|мят/, "#72866a"], [/желт|жовт|золот|лимон/, "#ddb547"], [/оранж|помаранч/, "#d97c3b"], [/розов|рожев|пудр/, "#dfb8b2"],
    [/фиолет|сирен|лаванд/, "#8f7fa8"], [/двп|хдф|лхдф|hdf/, "#b7905f"], [/мдф|mdf/, "#c9a87c"], [/фанер/, "#d9bd8f"], [/osb/, "#cda667"]];
  let memo = {}, tints = []; // tints — точный цвет плит из палитры: [часть названия, цвет]
  const plate = name => String(name || "").toLowerCase().replace(/ё/g, "е").replace(/^(л?дсп|л?мдф)\s+/, "");
  function decorColor(name) {
    if (memo[name]) return memo[name];
    const s = String(name || "").toLowerCase().replace(/ё/g, "е"), q = plate(name);
    const own = tints.find(([k]) => q === k || (k.length > 12 && q.includes(k)));
    if (own) return (memo[name] = own[1]);
    const w = WOODS.find(([rx]) => rx.test(s));
    let c;
    if (w) {
      c = hex(w[1]);
      if (/бел|біл|white|выбелен/.test(s)) c = mix(c, [0.95, 0.93, 0.9], 0.6);
      else if (/сер|сір|grey|gray/.test(s)) c = mix(c, [0.62, 0.62, 0.62], 0.6);
      else if (/черн|чорн|black/.test(s)) c = mix(c, [0.16, 0.15, 0.15], 0.8);
    } else c = hex((PLAIN.find(([rx]) => rx.test(s)) || [0, "#d8d2c6"])[1]);
    if (/темн/.test(s)) c = mix(c, [0, 0, 0], 0.25);
    if (/светл|світл/.test(s)) c = mix(c, [1, 1, 1], 0.25);
    return (memo[name] = c);
  }
  const rawColor = mat => (/мдф|mdf|хдф|двп/i.test(mat) ? hex("#b2895a") : hex("#c4a574")); // торец без кромки: видна сама плита
  const METAL = [0.62, 0.64, 0.67], LED = [1, 0.95, 0.74], ACCENT = [0.16, 0.48, 0.89];

  // ---------- техника и столешница (сцена кухни: things) — узнаваемые бруски, не модели ----------
  const STEEL = [0.74, 0.75, 0.77], DARK = [0.13, 0.14, 0.15], WHITE = [0.95, 0.95, 0.94], HOLE = [0.5, 0.52, 0.55];
  function look(t) { // [x, y, z, ширина, высота, глубина, цвет, форма]
    const [x, y, z] = t.o, [w, h, d] = t.s, door = (y0, h0, c) => [x + 4, y + y0, z - 4, w - 8, h0, 5, c];
    const body = c => [x, y, z, w, h, d, c], bar = (y0, c = STEEL) => [x + w * 0.12, y + y0, z - 42, w * 0.76, 12, 12, c, "x"];
    switch (t.k) {
      case "top": return [body(t.mat ? decorColor(t.mat) : hex("#cfc8bc"))];
      case "fridge": return [body(STEEL), door(20, h * 0.36, mix(STEEL, [1, 1, 1], 0.35)), door(h * 0.36 + 28, h * 0.64 - 36, mix(STEEL, [1, 1, 1], 0.35)),
        [x + w - 60, y + h * 0.36 + 80, z - 40, 14, h * 0.3, 14, STEEL, "y"], [x + w - 60, y + h * 0.16, z - 40, 14, h * 0.16, 14, STEEL, "y"]];
      case "oven": return [body(DARK), [x, y + h - 95, z - 4, w, 95, 5, STEEL], bar(h - 130)];
      case "mw": return [body(DARK), [x + w * 0.8, y, z - 4, w * 0.2, h, 5, STEEL]];
      case "stove": return [body(WHITE), [x + 25, y + 170, z - 4, w - 50, h * 0.42, 5, DARK], bar(170 + h * 0.42 + 20), [x + 10, y + h, z + 20, w - 20, 5, d - 40, DARK]];
      case "wash": return [body(WHITE), [x + w / 2 - 165, y + h * 0.42 - 165, z - 6, 330, 330, 7, STEEL, "z"], [x + w / 2 - 125, y + h * 0.42 - 125, z - 10, 250, 250, 7, DARK, "z"],
        [x, y + h - 110, z - 3, w, 110, 4, mix(WHITE, [0, 0, 0], 0.08)]];
      case "dish": return [body(mix(STEEL, [1, 1, 1], 0.2)), [x, y + h - 100, z - 3, w, 100, 4, DARK]];
      case "hob": return [body(DARK)];
      case "sink": return [body(STEEL), [x + 25, y + h, z + 25, w - 50, 1, d - 90, HOLE], [x + w / 2 - 12, y, z + d - 40, 24, 280, 24, STEEL, "y"], [x + w / 2 - 10, y + 262, z + d - 210, 20, 20, 190, STEEL]];
      case "handle": return [body(METAL)];
      default: return [body(STEEL)]; // вытяжка
    }
  }

  // ---------- геометрия ----------
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]], dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const norm = a => { const l = Math.hypot(...a) || 1; return a.map(x => x / l); };

  function triangulate(p) { // ушами: контур с вырезами (зарізи) не выпуклый
    const n = p.length, idx = [...Array(n).keys()], out = [];
    let area = 0;
    for (let i = 0; i < n; i++) { const a = p[i], b = p[(i + 1) % n]; area += a[0] * b[1] - b[0] * a[1]; }
    const s = area < 0 ? -1 : 1, cr = (a, b, c) => s * ((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]));
    let guard = 0;
    while (idx.length > 3 && guard++ < 2000) {
      let cut = false;
      for (let i = 0; i < idx.length; i++) {
        const ia = idx[(i + idx.length - 1) % idx.length], ib = idx[i], ic = idx[(i + 1) % idx.length], a = p[ia], b = p[ib], c = p[ic];
        const k = cr(a, b, c);
        if (k < -1e-9) continue;
        if (k > 1e-9 && idx.some(j => j !== ia && j !== ib && j !== ic && cr(a, b, p[j]) >= 0 && cr(b, c, p[j]) >= 0 && cr(c, a, p[j]) >= 0
          && !(p[j][0] === a[0] && p[j][1] === a[1]) && !(p[j][0] === c[0] && p[j][1] === c[1]))) continue;
        if (k > 1e-9) out.push([ia, ib, ic]);
        idx.splice(i, 1);
        cut = true;
        break;
      }
      if (!cut) break;
    }
    if (idx.length === 3) out.push([...idx]);
    return out;
  }

  // точка детали (вдоль u, вдоль v, от тыла к лицу) → место в изделии
  function toWorld(b, at) {
    const f = (a, x) => { const k = AX[a[1]]; return [k, at[k] + b.o[k] + (a[0] === "+" ? x : b.s[k] - x)]; };
    return (u, v, w) => { const r = [0, 0, 0]; for (const [k, x] of [f(b.u, u), f(b.v, v), f(b.n, w)]) r[k] = x; return r; };
  }

  function build() {
    for (const c of chunks) { gl.deleteBuffer(c.vb); gl.deleteBuffer(c.lb); }
    if (dimBuf) gl.deleteBuffer(dimBuf.b);
    chunks = []; groups = []; picks = []; labels = []; dimBuf = null;
    const parts = new Map(); // «группа|фасад» → {v: [], l: []}
    const chunk = (g, f) => { const k = `${g}|${f}`; if (!parts.has(k)) parts.set(k, { g, f, v: [], l: [] }); return parts.get(k); };
    const lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
    const all = [...scene.units, ...(scene.loose ? [{ ...scene.loose, groups: [], deco: [], loose: true }] : [])];
    const things = scene.things || [];
    if (things.length) all.push({ at: [0, 0, 0], boxes: [], groups: [], deco: [], room: true });
    for (const d of things) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], d.o[k]); hi[k] = Math.max(hi[k], d.o[k] + d.s[k]); }
    for (const un of all) for (const b of un.boxes) for (let k = 0; k < 3; k++) {
      lo[k] = Math.min(lo[k], un.at[k] + b.o[k]); hi[k] = Math.max(hi[k], un.at[k] + b.o[k] + b.s[k]);
    }
    for (const un of all) for (const d of un.deco) if (d.g == null) for (let k = 0; k < 3; k++) { // и покупные ноги
      lo[k] = Math.min(lo[k], un.at[k] + d.o[k]); hi[k] = Math.max(hi[k], un.at[k] + d.o[k] + d.s[k]);
    }
    if (lo[0] > hi[0]) { lo.fill(0); hi.fill(100); }
    boundsLo = lo; boundsHi = hi;
    for (const un of all) {
      const base = groups.length, at = un.at;
      for (const g of un.groups) groups.push({ ...g, x: at[0] + (g.x || 0), z: at[2] + (g.z || 0), k: 0 });
      const ub = [[1e9, 1e9, 1e9], [-1e9, -1e9, -1e9]];
      for (const b of un.boxes) for (let k = 0; k < 3; k++) { ub[0][k] = Math.min(ub[0][k], at[k] + b.o[k]); ub[1][k] = Math.max(ub[1][k], at[k] + b.o[k] + b.s[k]); }
      const mid = ub[0].map((x, k) => (x + ub[1][k]) / 2);
      const away = b => { // «разобрать»: каждая деталь отъезжает от середины изделия
        if (un.loose || un.room) return [0, 0, 0];
        const c = b.o.map((x, k) => at[k] + x + b.s[k] / 2);
        return c.map((x, k) => (x - mid[k]) * 0.55);
      };
      let tris = null; // у срезанных углов, вырезов и скосов нажатие проверяется по самим граням
      const push = (ch, pts, n, col, uv, mode, ex, id) => {
        if (tris) for (let i = 0; i < pts.length; i += 3) tris.push([pts[i], pts[i + 1], pts[i + 2]]);
        pts.forEach((p, i) => ch.v.push(p[0], p[1], p[2], n[0], n[1], n[2], col[0], col[1], col[2], uv ? uv[i][0] : 0, uv ? uv[i][1] : 0, mode, ex[0], ex[1], ex[2], id, 0));
      };
      const line = (ch, a, b, ex, id, soft = 0) => {
        for (const p of [a, b]) ch.l.push(p[0], p[1], p[2], 0, 0, 0, 0, 0, 0, 0, 0, 0, ex[0], ex[1], ex[2], id, soft);
      };
      const frontEx = {}; // ящик уезжает целиком: короб и фасад — с одним смещением
      for (const b of un.boxes) if (b.f && b.g != null) frontEx[b.g] = away(b);
      un.boxes.forEach(b => {
        const sh = scene.shapes[b.k], g = b.g == null ? -1 : base + b.g, ch = chunk(g, b.f ? 1 : 0), id = picks.length;
        const ex = b.g != null && frontEx[b.g] ? frontEx[b.g] : away(b), W = toWorld(b, at), t = sh.t;
        tris = sh.p.length > 4 || sh.bevel ? [] : null;
        picks.push({ pid: b.pid, b, sh, tris, g, f: !!b.f, ex, at, lo: b.o.map((x, k) => x + at[k]), hi: b.o.map((x, k) => x + at[k] + b.s[k]) });
        const clampTo = c => sh.p.map(([u, v]) => [Math.min(Math.max(u, c[2]), sh.l - c[3]), Math.min(Math.max(v, c[0]), sh.c - c[1])]);
        const F = sh.bevel ? clampTo(sh.bevel[0]) : sh.p, B = sh.bevel ? clampTo(sh.bevel[1]) : sh.p;
        const col = decorColor(sh.mat), nF = [0, 0, 0], wood = sh.wood ? 1 : 0;
        nF[AX[b.n[1]]] = b.n[0] === "+" ? 1 : -1;
        const grain = p => (sh.gu ? [p[0], p[1]] : [p[1], p[0]]);
        for (const [i, j, k] of triangulate(F)) push(ch, [F[i], F[j], F[k]].map(p => W(p[0], p[1], t)), nF, col, [F[i], F[j], F[k]].map(grain), wood, ex, id);
        for (const [i, j, k] of triangulate(B)) push(ch, [B[i], B[j], B[k]].map(p => W(p[0], p[1], 0)), nF.map(x => -x), col, [B[i], B[j], B[k]].map(grain), wood, ex, id);
        const n = F.length, raw = rawColor(sh.mat);
        const ctr = W(sh.l / 2, sh.c / 2, t / 2);
        for (let i = 0; i < n; i++) {
          const j = (i + 1) % n, q = [W(...F[i].slice(0, 2), t), W(...F[j].slice(0, 2), t), W(...B[j].slice(0, 2), 0), W(...B[i].slice(0, 2), 0)];
          if (Math.hypot(F[i][0] - F[j][0], F[i][1] - F[j][1]) + Math.hypot(B[i][0] - B[j][0], B[i][1] - B[j][1]) < 0.01) continue;
          let nn = norm(cross(sub(q[2], q[0]), sub(q[3], q[1])));
          // наружу: у выпуклых участков — от середины; у выреза нормаль может смотреть внутрь, свет от этого почти не меняется
          if (dot(nn, sub(q[0], ctr)) < 0) nn = nn.map(x => -x);
          const e = sh.p[i][2], c = e ? decorColor(e) : raw;
          push(ch, [q[0], q[1], q[2], q[0], q[2], q[3]], nn, c, null, 0, ex, id);
          line(ch, q[0], q[1], ex, id); line(ch, q[3], q[2], ex, id);
          const h = (i + n - 1) % n, d1 = norm([F[i][0] - F[h][0], F[i][1] - F[h][1], 0]), d2 = norm([F[j][0] - F[i][0], F[j][1] - F[i][1], 0]);
          if (dot(d1, d2) < 0.9) line(ch, q[0], q[3], ex, id); // на дуге рёбер нет
        }
        tris = null;
        for (const gr of sh.gr || []) {
          const w = gr.f > 0 ? t + 0.4 : -0.4, [u0, u1, v0, v1] = gr.r;
          push(ch, [[u0, v0], [u1, v0], [u1, v1], [u0, v0], [u1, v1], [u0, v1]].map(p => W(p[0], p[1], w)), gr.f > 0 ? nF : nF.map(x => -x), mix(raw, [0, 0, 0], 0.45), null, 0, ex, id);
        }
      });
      const solid = (d, col, mode, id, f) => { // фурнитура и подсветка: брусок или цилиндр
        const g = d.g == null ? -1 : base + d.g, ch = chunk(g, f), o = d.o.map((x, k) => x + at[k]), s = d.s;
        const ex = d.g != null && frontEx[d.g] ? frontEx[d.g] : away(d);
        const ax = AX[d.k] ?? 1, [a, c] = [0, 1, 2].filter(k => k !== ax), ring = [];
        const N = d.k in AX ? 14 : 4;
        for (let i = 0; i < N; i++) {
          const p = [0, 0];
          if (N === 4) { p[0] = i === 1 || i === 2 ? 1 : 0; p[1] = i > 1 ? 1 : 0; } else { p[0] = 0.5 + 0.5 * Math.cos(i / N * 2 * Math.PI); p[1] = 0.5 + 0.5 * Math.sin(i / N * 2 * Math.PI); }
          ring.push(p);
        }
        const P = (p, e) => { const r = [0, 0, 0]; r[ax] = o[ax] + e * s[ax]; r[a] = o[a] + p[0] * s[a]; r[c] = o[c] + p[1] * s[c]; return r; };
        const cap = [0, 0, 0]; cap[ax] = 1;
        for (let i = 0; i < N; i++) {
          const p = ring[i], q = ring[(i + 1) % N], m = [0, 0, 0];
          m[a] = p[0] + q[0] - 1; m[c] = p[1] + q[1] - 1;
          push(ch, [P(p, 0), P(q, 0), P(q, 1), P(p, 0), P(q, 1), P(p, 1)], norm(m), col, null, mode, ex, id);
          if (i > 0 && i < N - 1) {
            push(ch, [P(ring[0], 1), P(p, 1), P(q, 1)], cap, col, null, mode, ex, id);
            push(ch, [P(ring[0], 0), P(p, 0), P(q, 0)], cap.map(x => -x), col, null, mode, ex, id);
          }
        }
      };
      if (un.room) {
        for (const d of things) for (const [x, y, z, w, h, dp, col, form] of look(d)) solid({ o: [x, y, z], s: [w, h, dp], k: form || "box" }, col, 0, -5, 0);
        continue;
      }
      for (const d of un.deco) solid(d, METAL, 0, -5, d.g == null ? 0 : 1);
      for (const l of un.lights || []) solid({ ...l, k: "box" }, LED, 2, -5, l.f ? 1 : 0);
      if (!un.loose || un.boxes.length > 1 || !scene.units.length) { // тень на полу
        const y = Math.min(0, ...un.deco.map(d => at[1] + d.o[1])), pad = 0.08 * Math.max(ub[1][0] - ub[0][0], ub[1][2] - ub[0][2]) + 40;
        if (ub[0][1] < 200) {
          const x0 = ub[0][0] - pad, x1 = ub[1][0] + pad, z0 = ub[0][2] - pad, z1 = ub[1][2] + pad, ch = chunk(-2, 0);
          const q = [[x0, y, z0, -1, -1], [x1, y, z0, 1, -1], [x1, y, z1, 1, 1], [x0, y, z0, -1, -1], [x1, y, z1, 1, 1], [x0, y, z1, -1, 1]];
          push(ch, q, [0, 1, 0], [0, 0, 0], q.map(p => [p[3], p[4]]), 3, [0, 0, 0], -5);
        }
      }
      if (un.code) labels.push({ at: [(ub[0][0] + ub[1][0]) / 2, ub[1][1] - 70, ub[0][2]], t: un.code, code: true });
      else if (un.n > 1 || (scene.units.length > 1 && !un.loose)) labels.push({ at: [(ub[0][0] + ub[1][0]) / 2, ub[1][1] + 40, ub[0][2]], t: `×${un.n}`, code: true });
      if (un.loose) { // лишняя деталь — в каждом из одинаковых изделий
        const ms = un.boxes.map(b => b.m || 1), same = ms.every(m => m === ms[0]);
        if (scene.units.length || (same && ms[0] > 1)) labels.push({ at: [(ub[0][0] + ub[1][0]) / 2, ub[1][1] + 50, 0], t: [scene.units.length ? "без места" : "", same && ms[0] > 1 ? `×${ms[0]}` : ""].filter(Boolean).join(" "), code: true });
        if (!same) un.boxes.forEach(b => { if (b.m) labels.push({ at: b.o.map((x, k) => at[k] + x + b.s[k] / 2), t: `×${b.m}`, code: true }); });
      }
    }
    const buf = data => { const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(data), gl.STATIC_DRAW); return b; };
    for (const c of parts.values()) chunks.push({ g: c.g, f: c.f, vb: buf(c.v), n: c.v.length / STRIDE, lb: buf(c.l), ln: c.l.length / STRIDE });
    const d = [];
    for (const m of scene.dims) { // размерные линии с засечками
      const dir = norm(sub(m.b, m.a)), tick = Math.abs(dir[1]) > 0.5 ? [12, 0, 0] : [0, 12, 0];
      const seg = (a, b) => { for (const p of [a, b]) d.push(p[0], p[1], p[2], 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, -5, 0); };
      seg(m.a, m.b);
      for (const p of [m.a, m.b]) seg(p.map((x, k) => x - tick[k]), p.map((x, k) => x + tick[k]));
      labels.push({ at: m.a.map((x, k) => (x + m.b[k]) / 2), t: m.t, dim: true });
    }
    dimBuf = { b: buf(d), n: d.length / STRIDE };
    lab.innerHTML = labels.map(l => `<span class="${l.code ? "code" : ""}"></span>`).join("");
    relabel();
  }
  const relabel = () => [...lab.children].forEach((el, i) => { // простой вид — в сантиметрах
    const l = labels[i], v = +String(l.t).replace(",", ".");
    el.textContent = l.dim && st.cm && Number.isFinite(v) ? `${String(Math.round(v) / 10).replace(".", ",")} см` : l.t;
  });

  // ---------- WebGL ----------
  const VS = `attribute vec3 p; attribute vec3 n; attribute vec3 c; attribute vec3 t; attribute vec3 e; attribute float i;
    uniform mat4 V; uniform vec4 M; uniform vec3 T; uniform float X; uniform float S;
    varying vec3 vn, vc, vt; varying float vs;
    void main() {
      vec3 q = p; q.xz -= M.zw;
      q = vec3(M.x * q.x + M.y * q.z, q.y, -M.y * q.x + M.x * q.z); q.xz += M.zw;
      vn = vec3(M.x * n.x + M.y * n.z, n.y, -M.y * n.x + M.x * n.z);
      vc = c; vt = t; vs = abs(i - S) < 0.5 ? 1.0 : 0.0;
      gl_Position = V * vec4(q + T + X * e, 1.0);
    }`;
  const FS = `precision highp float;
    uniform vec4 L; uniform float A; uniform vec3 K; uniform vec3 D;
    varying vec3 vn, vc, vt; varying float vs;
    float h(float x) { return fract(sin(x * 12.9898) * 43758.5453); }
    float nz(float x) { float f = floor(x), r = x - f; r = r * r * (3.0 - 2.0 * r); return mix(h(f), h(f + 1.0), r); }
    void main() {
      if (L.w > 1.5) { if (vs < 0.5) discard; gl_FragColor = vec4(K, 1.0); return; }
      if (L.w > 0.5) { gl_FragColor = vec4(vs > 0.5 ? K : L.xyz, vs > 0.5 ? 1.0 : A); return; }
      if (vt.z > 2.5) { vec2 q = max(abs(vt.xy) * 1.28 - 0.5, 0.0) / 0.78; float r = clamp(1.0 - length(q), 0.0, 1.0); gl_FragColor = vec4(0.0, 0.0, 0.0, 0.2 * r * r); return; }
      if (vt.z > 1.5) { gl_FragColor = vec4(vc, 1.0); return; }
      vec3 n = normalize(vn), c = vc;
      if (vt.z > 0.5) {
        float w = vt.y + 9.0 * sin(vt.x * 0.0031) + 4.0 * sin(vt.x * 0.0093 + 1.7);
        float g = 0.5 * nz(w * 0.09) + 0.3 * nz(w * 0.31) + 0.2 * nz(w * 0.9 + vt.x * 0.004);
        c *= 0.84 + 0.28 * g;
      }
      float a = max(dot(n, D), 0.0), b = max(dot(n, normalize(vec3(0.75, 0.25, -0.4))), 0.0);
      c *= min(0.7 + 0.36 * a + 0.08 * b + 0.04 * n.y, 1.04);
      if (vs > 0.5) c = mix(c, K, 0.42);
      gl_FragColor = vec4(c, A);
    }`;

  function init() {
    canvas = document.createElement("canvas");
    lab = document.createElement("div");
    lab.className = "v3lab";
    wrap = document.createElement("div");
    wrap.className = "v3in";
    wrap.append(canvas, lab);
    gl = canvas.getContext("webgl", { antialias: true, alpha: false }) || canvas.getContext("experimental-webgl");
    if (!gl) { failed = "На этом устройстве нет WebGL — 3D-вид недоступен. Детали, раскрой и файлы работают как обычно."; return; }
    setup();
    canvas.addEventListener("webglcontextlost", e => { e.preventDefault(); cancelAnimationFrame(raf); raf = 0; prog = null; });
    canvas.addEventListener("webglcontextrestored", () => { chunks = []; dimBuf = null; setup(); if (scene) { const ks = groups.map(g => g.k); build(); groups.forEach((g, i) => { g.k = ks[i] || 0; }); } redraw(); });
    controls();
    if (window.ResizeObserver) { ro = new ResizeObserver(() => { if (wrap.isConnected && size()) { reframe(); draw(); } }); ro.observe(wrap); }
  }
  function setup() {
    const sh = (t, s) => { const o = gl.createShader(t); gl.shaderSource(o, s); gl.compileShader(o); if (!gl.getShaderParameter(o, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error("3D: " + gl.getShaderInfoLog(o)); return o; };
    prog = gl.createProgram();
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS));
    ["p", "n", "c", "t", "e", "i"].forEach((a, i) => gl.bindAttribLocation(prog, i, a));
    gl.linkProgram(prog);
    gl.useProgram(prog);
    prog.u = {};
    for (const u of ["V", "M", "T", "X", "S", "L", "A", "K", "D"]) prog.u[u] = gl.getUniformLocation(prog, u);
    for (let i = 0; i < 6; i++) gl.enableVertexAttribArray(i);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  }
  function bind(b) {
    gl.bindBuffer(gl.ARRAY_BUFFER, b);
    let off = 0;
    [3, 3, 3, 3, 3, 1].forEach((n, i) => { gl.vertexAttribPointer(i, n, gl.FLOAT, false, STRIDE * 4, off * 4); off += n; });
  }

  // ---------- камера: X вправо, Y вверх, Z от зрителя к стене ----------
  const FOV = Math.tan(14 * Math.PI / 180);
  function camera() {
    const cp = Math.cos(st.pitch), f = [-Math.sin(st.yaw) * cp, -Math.sin(st.pitch), Math.cos(st.yaw) * cp];
    const r = [Math.cos(st.yaw), 0, Math.sin(st.yaw)], u = cross(f, r);
    return { f, r, u, eye: st.target.map((x, k) => x - f[k] * st.dist) };
  }
  const aspect = () => (canvas.clientWidth || 1) / (canvas.clientHeight || 1);
  const lift = () => (st.cm ? 0.05 : Math.min(64 / (canvas.clientHeight || 1), 0.2)); // середина кадра — выше: внизу карточка выбранной детали
  const near = () => Math.max(st.dist * 0.05, 5); // ближе — не рисуется и не нажимается
  function matrix(c) {
    const a = aspect(), n = near(), far = st.dist * 6 + 20000, sx = 1 / (FOV * a), sy = 1 / FOV;
    const A = (far + n) / (far - n), B = -2 * far * n / (far - n), e = c.eye, up = lift();
    return new Float32Array([sx * c.r[0], sy * c.u[0] + up * c.f[0], A * c.f[0], c.f[0], sx * c.r[1], sy * c.u[1] + up * c.f[1], A * c.f[1], c.f[1],
      sx * c.r[2], sy * c.u[2] + up * c.f[2], A * c.f[2], c.f[2], -sx * dot(c.r, e), -sy * dot(c.u, e) - up * dot(c.f, e), -A * dot(c.f, e) + B, -dot(c.f, e)]);
  }
  function fit() { // всё изделие — с размерами, открытыми дверями и ящиками — в кадр
    const pts = [], box = (lo, hi, f) => { for (let i = 0; i < 8; i++) pts.push(f([0, 1, 2].map(k => ((i >> k) & 1 ? hi[k] : lo[k])))); };
    const one = st.only ? picks.filter(p => p.pid.startsWith(st.only)) : []; // в кадре один шкаф
    if (!one.length) box(boundsLo, boundsHi, p => p);
    (one.length ? one : picks).forEach(p => {
      if ((p.g < 0 && !st.explode && !one.length) || !visible(p.f)) return;
      const { M, T } = pose(p.g, st.open[p.g] ? 1 : 0), X = st.explode ? 1 : 0;
      box(p.lo, p.hi, ([x, y, z]) => { x -= M[2]; z -= M[3]; return [M[0] * x + M[1] * z + M[2] + T[0] + X * p.ex[0], y + X * p.ex[1], M[0] * z - M[1] * x + M[3] + T[2] + X * p.ex[2]]; });
    });
    if (st.dims && !st.explode && scene && !one.length) for (const d of scene.dims) pts.push(d.a, d.b);
    const lo = [0, 1, 2].map(k => Math.min(...pts.map(p => p[k]))), hi = [0, 1, 2].map(k => Math.max(...pts.map(p => p[k])));
    st.target = lo.map((x, k) => (x + hi[k]) / 2);
    const c = camera(), a = aspect();
    let d = 100;
    for (const q of pts) {
      const p = sub(q, st.target);
      d = Math.max(d, Math.abs(dot(p, c.r)) / (0.9 * FOV * a) - dot(p, c.f), Math.abs(dot(p, c.u)) / ((0.95 - lift()) * FOV) - dot(p, c.f));
    }
    st.dist = fitDist = d;
    goal = null;
  }
  function reframe() { // изменился экран: тот же масштаб относительно «всё в кадре»
    const k = st.dist / fitDist, t = st.target;
    fit();
    if (st.free) { st.dist *= k; st.target = t; }
  }
  function glide() { // открыли, разобрали — камера плавно отъезжает, чтобы всё вошло
    if (st.free) return;
    const was = [st.dist, st.target];
    fit();
    if (!still()) { goal = { dist: st.dist, target: st.target }; [st.dist, st.target] = was; }
  }

  function pose(g, k0) { // положение группы: [cos, sin, ось x, ось z], сдвиг; k0 — насколько открыта
    if (g < 0) return { M: [1, 0, 0, 0], T: [0, 0, 0] };
    const q = groups[g], v = k0 == null ? q.k : k0, k = v * v * (3 - 2 * v);
    if (q.t === "drawer") return { M: [1, 0, 0, 0], T: [0, 0, -q.d * k] };
    const a = k * Math.PI / 2 * q.d;
    return { M: [Math.cos(a), Math.sin(a), q.x, q.z], T: [0, 0, 0] };
  }
  function size() {
    const r = Math.min(window.devicePixelRatio || 1, 2.5), w = Math.round(wrap.clientWidth * r), h = Math.round(wrap.clientHeight * r);
    if (w && h && (canvas.width !== w || canvas.height !== h)) { canvas.width = w; canvas.height = h; return true; }
    return false;
  }
  const visible = f => !(f && st.fronts === "off");
  const chosen = pid => (Array.isArray(st.sel) ? st.sel.includes(pid) : pid === st.sel);
  function draw() {
    if (!gl || !prog || !scene || !wrap.isConnected || !canvas.width) return;
    const c = camera(), V = matrix(c), U = prog.u;
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clearColor(bg[0], bg[1], bg[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.useProgram(prog);
    gl.uniformMatrix4fv(U.V, false, V);
    gl.uniform1f(U.X, kx * kx * (3 - 2 * kx));
    gl.uniform3fv(U.K, ACCENT);
    gl.uniform3fv(U.D, norm([-0.12 * c.r[0] - 0.9 * c.f[0], 0.6, -0.12 * c.r[2] - 0.9 * c.f[2]])); // свет — слева из-за плеча
    const sel = st.sel == null ? [-9] : picks.map((p, i) => (chosen(p.pid) ? i : -1)).filter(i => i >= 0);
    const put = ch => { const p = pose(ch.g); gl.uniform4fv(U.M, p.M); gl.uniform3fv(U.T, p.T); };
    const faces = (ch, alpha) => {
      put(ch); bind(ch.vb);
      gl.uniform4f(U.L, 0, 0, 0, 0); gl.uniform1f(U.A, alpha); gl.uniform1f(U.S, -9);
      gl.drawArrays(gl.TRIANGLES, 0, ch.n);
    };
    const dark = (bg[0] + bg[1] + bg[2]) / 3 < 0.4;
    const lines = (ch, alpha) => {
      if (!ch.ln) return;
      put(ch); bind(ch.lb);
      gl.uniform4f(U.L, dark ? 0.05 : 0.18, dark ? 0.05 : 0.18, dark ? 0.06 : 0.2, 1); gl.uniform1f(U.A, alpha); gl.uniform1f(U.S, -9);
      gl.drawArrays(gl.LINES, 0, ch.ln);
    };
    const floor = chunks.find(ch => ch.g === -2), body = chunks.filter(ch => ch.g !== -2 && visible(ch.f));
    if (floor && st.pitch > 0.02 && !kx) { gl.depthMask(false); faces(floor, 1); gl.depthMask(true); }
    const glass = st.fronts === "glass", solid = body.filter(ch => !(glass && ch.f)), clear = body.filter(ch => glass && ch.f);
    gl.enable(gl.POLYGON_OFFSET_FILL); gl.polygonOffset(1, 1);
    solid.forEach(ch => faces(ch, 1));
    gl.disable(gl.POLYGON_OFFSET_FILL);
    solid.forEach(ch => lines(ch, 0.5));
    if (clear.length) { gl.depthMask(false); clear.forEach(ch => faces(ch, 0.2)); clear.forEach(ch => lines(ch, 0.5)); gl.depthMask(true); }
    if (sel[0] >= 0) { // выбранная: подкраска и контур поверх всего — видно и за дверью
      for (const i of sel) {
        const ch = body.find(x => x.g === picks[i].g && x.f === (picks[i].f ? 1 : 0));
        if (!ch) continue;
        put(ch); bind(ch.vb);
        gl.uniform4f(U.L, 0, 0, 0, 2); gl.uniform1f(U.S, i);
        gl.blendColor(0, 0, 0, 0.32); gl.blendFunc(gl.CONSTANT_ALPHA, gl.ONE_MINUS_CONSTANT_ALPHA);
        gl.depthMask(false); gl.drawArrays(gl.TRIANGLES, 0, ch.n); gl.depthMask(true);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        bind(ch.lb); gl.disable(gl.DEPTH_TEST); gl.drawArrays(gl.LINES, 0, ch.ln); gl.enable(gl.DEPTH_TEST);
      }
    }
    const dims = st.dims && !st.explode && !kx && !st.only;
    if (dims && dimBuf && dimBuf.n) {
      gl.uniform4f(U.M, 1, 0, 0, 0); gl.uniform3f(U.T, 0, 0, 0); gl.uniform1f(U.S, -9);
      gl.uniform4f(U.L, ACCENT[0], ACCENT[1], ACCENT[2], 1); gl.uniform1f(U.A, 1);
      bind(dimBuf.b); gl.drawArrays(gl.LINES, 0, dimBuf.n);
    }
    const w = canvas.clientWidth, h = canvas.clientHeight;
    labels.forEach((l, i) => {
      const el = lab.children[i], p = l.at, z = V[3] * p[0] + V[7] * p[1] + V[11] * p[2] + V[15];
      const show = l.dim ? dims : !kx && !(l.code && st.plain);
      if (!show || z <= 0) { el.style.display = "none"; return; }
      const x = (V[0] * p[0] + V[4] * p[1] + V[8] * p[2] + V[12]) / z, y = (V[1] * p[0] + V[5] * p[1] + V[9] * p[2] + V[13]) / z;
      el.style.display = "";
      el.style.transform = `translate(${((x + 1) / 2 * w).toFixed(1)}px,${((1 - y) / 2 * h).toFixed(1)}px) translate(-50%,-50%)`;
    });
  }
  const still = () => window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches;
  function tick(now) { // двери, ящики и «разобрать» — плавно
    raf = 0;
    const dt = last ? Math.min((now - last) / 1000, 0.05) : 0.016, step = still() ? 1 : dt / 0.45;
    let more = false;
    const ease = (v, to) => { const d = to - v; if (Math.abs(d) <= step) return to; more = true; return v + Math.sign(d) * step; };
    groups.forEach((g, i) => { g.k = ease(g.k, st.open[i] ? 1 : 0); });
    kx = ease(kx, st.explode ? 1 : 0);
    if (goal && more && goal.dist < st.dist) { /* приближаемся, когда двери и ящики уже закрылись */ }
    else if (goal) {
      const k = 1 - Math.exp(-dt * 8);
      st.dist += (goal.dist - st.dist) * k;
      st.target = st.target.map((x, i) => x + (goal.target[i] - x) * k);
      if (Math.abs(goal.dist - st.dist) < goal.dist * 0.002) { st.dist = goal.dist; st.target = goal.target; goal = null; } else more = true;
    }
    last = more ? now : 0;
    draw();
    if (more) redraw();
  }
  function redraw() { if (!raf && gl) raf = requestAnimationFrame(tick); }

  // ---------- палец и мышь ----------
  function pick(px, py) {
    const c = camera(), a = aspect(), x = (px / canvas.clientWidth * 2 - 1) * FOV * a, y = (1 - py / canvas.clientHeight * 2 - lift()) * FOV;
    const dir = c.f.map((v, k) => v + c.r[k] * x + c.u[k] * y), X = kx * kx * (3 - 2 * kx);
    const N = near();
    let best = null;
    picks.forEach((p, id) => {
      if (!visible(p.f)) return;
      const q = pose(p.g), [co, si, ax, az] = q.M;
      const back = (v, pt) => { // обратно в закрытое положение
        const r = pt ? v.map((t, k) => t - q.T[k] - X * p.ex[k]) : v, dx = r[0] - (pt ? ax : 0), dz = r[2] - (pt ? az : 0);
        return [co * dx - si * dz + (pt ? ax : 0), r[1], si * dx + co * dz + (pt ? az : 0)];
      };
      const o = back(c.eye, true), d = back(dir, false);
      let t0 = 0, t1 = Infinity;
      for (let k = 0; k < 3; k++) {
        if (Math.abs(d[k]) < 1e-9) { if (o[k] < p.lo[k] || o[k] > p.hi[k]) return; continue; }
        const u = (p.lo[k] - o[k]) / d[k], v = (p.hi[k] - o[k]) / d[k];
        t0 = Math.max(t0, Math.min(u, v)); t1 = Math.min(t1, Math.max(u, v));
      }
      if (t0 > t1 || t1 <= N || (best && t0 >= best.t)) return;
      if (p.tris) { // срезанный угол, вырез, скос: сквозь него видно то, что за деталью
        t0 = Infinity;
        for (const [A, B, C] of p.tris) {
          const e1 = sub(B, A), e2 = sub(C, A), h = cross(d, e2), q0 = dot(e1, h);
          if (Math.abs(q0) < 1e-9) continue;
          const s0 = sub(o, A), u = dot(s0, h) / q0, q1 = cross(s0, e1), v = dot(d, q1) / q0, t = dot(e2, q1) / q0;
          if (u >= 0 && v >= 0 && u + v <= 1 && t > N && t < t0) t0 = t;
        }
        if (t0 === Infinity) return;
      } else if (t0 < N) t0 = t1; // передняя грань срезана краем кадра — видна задняя
      if (best && t0 >= best.t) return;
      best = { t: t0, id };
    });
    return best && picks[best.id];
  }
  function controls() {
    const ptr = new Map();
    let moved = 0, two = null, down = 0;
    const at = e => { const r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    const pan = (dx, dy) => { st.free = true; goal = null; const c = camera(), k = 2 * FOV * st.dist / canvas.clientHeight; st.target = st.target.map((x, i) => x - c.r[i] * dx * k + c.u[i] * dy * k); };
    const zoom = k => { st.free = true; goal = null; const r = Math.hypot(...sub(boundsHi, boundsLo)); st.dist = Math.min(Math.max(st.dist * k, r * 0.15 + 60), r * 12 + 500); };
    canvas.addEventListener("pointerdown", e => {
      try { canvas.setPointerCapture(e.pointerId); } catch (_) { /* указатель уже отпущен */ }
      ptr.set(e.pointerId, at(e));
      if (ptr.size === 1) { moved = 0; down = e.button; } else moved = 99; // второй палец — это жест, а не нажатие
      two = null;
    });
    canvas.addEventListener("pointermove", e => {
      const p = ptr.get(e.pointerId);
      if (!p) return;
      const q = at(e), dx = q[0] - p[0], dy = q[1] - p[1];
      ptr.set(e.pointerId, q);
      moved += Math.abs(dx) + Math.abs(dy);
      if (moved < 7) return;
      if (ptr.size === 1) {
        if (e.shiftKey || down === 2 || down === 1) pan(dx, dy);
        else { st.yaw -= dx * 0.008; st.pitch = Math.min(Math.max(st.pitch + dy * 0.007, -0.6), 1.5); st.view = ""; if (!st.free) fit(); }
      } else if (ptr.size === 2) {
        const [a, b] = [...ptr.values()], now = { d: Math.hypot(a[0] - b[0], a[1] - b[1]), m: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] };
        if (two) { zoom(two.d / Math.max(now.d, 1)); pan(now.m[0] - two.m[0], now.m[1] - two.m[1]); }
        two = now;
        moved += 10;
      }
      redraw();
    });
    const up = e => {
      if (!ptr.has(e.pointerId)) return;
      const tap = e.type === "pointerup" && ptr.size === 1 && moved < 7 && down === 0;
      ptr.delete(e.pointerId);
      two = null;
      if (tap) tapped(...at(e));
    };
    canvas.addEventListener("pointerup", up);
    canvas.addEventListener("pointercancel", up);
    canvas.addEventListener("contextmenu", e => e.preventDefault());
    canvas.addEventListener("wheel", e => { e.preventDefault(); zoom(Math.exp(Math.max(-60, Math.min(60, e.deltaY)) * 0.004)); redraw(); }, { passive: false });
  }
  function tapped(x, y) {
    const p = pick(x, y);
    st.sel = p ? p.pid : null;
    if (p && p.f && p.g >= 0 && !st.explode) { st.open[p.g] = !st.open[p.g]; glide(); }
    redraw();
    onPick(st.sel);
  }

  const VIEWS = { all: [-0.55, 0.28], front: [0, 0], side: [-Math.PI / 2, 0], top: [0, 1.5] };
  return {
    st,
    get failed() { return failed; },
    get movable() { return !!scene && scene.units.some(u => u.groups.length); },
    get opened() { return groups.some((g, i) => st.open[i]); },
    // другой проект — вид с начала; зовётся до разметки, чтобы кнопки и карточка были уже его
    enter(id) {
      if (id === key) return;
      key = id; fresh = true; kx = 0; goal = null;
      Object.assign(st, { sel: null, only: "", open: {}, fronts: "on", explode: false, free: false, view: "all", yaw: VIEWS.all[0], pitch: VIEWS.all[1] });
    },
    // el — место на экране; sc — сцена движка; id — проект
    mount(el, sc, id, pickCb) {
      if (!canvas && !failed) init();
      if (failed) return;
      onPick = pickCb;
      el.appendChild(wrap);
      const m = getComputedStyle(el).backgroundColor.match(/[\d.]+/g);
      bg = m ? m.slice(0, 3).map(x => x / 255) : [1, 1, 1];
      this.enter(id);
      const turned = size();
      let refit = fresh;
      if (sc !== scene) {
        const was = groups.map(g => g.k), n = groups.length, box = [...boundsLo, ...boundsHi].join();
        scene = sc;
        if (prog) build();
        if (!fresh && groups.length === n) groups.forEach((g, i) => { g.k = was[i]; }); else st.open = {};
        if (st.sel != null && !picks.some(p => chosen(p.pid))) st.sel = null;
        if (!st.free && box !== [...boundsLo, ...boundsHi].join()) refit = true; // размеры изменились — снова в кадр
      }
      if (refit) fit(); else if (turned) reframe();
      fresh = false;
      draw();
      redraw();
    },
    plain(codes, cm) { // простой вид: без номеров модулей, размеры в сантиметрах
      if (st.plain === codes && st.cm === cm) return;
      st.plain = codes; st.cm = cm;
      if (lab && scene) { relabel(); reframe(); redraw(); }
    },
    tint(list) { tints = list.map(([n, h]) => [plate(n), hex(h)]); memo = {}; },
    view(v) { [st.yaw, st.pitch] = VIEWS[v]; st.view = v; st.free = false; fit(); redraw(); },
    toggleAll() { const on = !groups.some((g, i) => st.open[i]); st.open = {}; if (on) groups.forEach((g, i) => { st.open[i] = true; }); glide(); redraw(); },
    fronts(v) { st.fronts = v; glide(); redraw(); },
    explode() { st.explode = !st.explode; if (st.explode) st.open = {}; glide(); redraw(); },
    dims() { st.dims = !st.dims; glide(); redraw(); },
    mark(pids, only = "") { // крепёж и сборка: подсветить детали, приблизить их шкаф (only — начало id его деталей)
      st.sel = pids && pids.length ? pids : null;
      const moved = only !== st.only;
      if (only && !st.only) st.was = [st.yaw, st.pitch];
      if (only && moved) [st.yaw, st.pitch] = [-0.22, 0.2]; // почти спереди: соседний холодильник не загораживает
      if (!only && st.only) [st.yaw, st.pitch] = st.was;
      st.only = only;
      if (!gl) return;
      if (moved) { st.free = false; glide(); }
      redraw();
    },
    select(pid) { // «Показать в 3D»: деталь за фасадом видна сквозь него
      st.sel = pid;
      const p = picks.find(x => x.pid === pid);
      if (p && !p.f && st.fronts === "on" && groups.length) st.fronts = "glass";
      if (p && p.f && st.fronts === "off") { st.fronts = "on"; glide(); }
      redraw();
    },
    // для проверок
    _debug: () => ({ gl, picks, groups, chunks, pick, camera, matrix, draw, tick, pose, boundsLo, boundsHi, labels, decorColor, triangulate, kx }),
  };
})();
