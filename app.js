"use strict";
/* Фото → раскрой — Telegram Mini App.
   Движок (Python, engine/raskroi) работает здесь же, в Pyodide: engine.zip + catalog.json, сервер не нужен.
   Проект = {id, name, item, template, edits, pick, level, prices, ui, step, updated} — то, что задал мастер;
   детали, проверки и смету каждый раз заново считает движок (raskroi/api.py). Шаблон и прайс мастера — общие. */

const BUILD = window.BUILD || "dev";
const PYODIDE = "https://cdn.jsdelivr.net/pyodide/v0.27.2/full/";
const tg = window.Telegram && window.Telegram.WebApp;
const inTG = !!(tg && tg.initData);
const $app = document.getElementById("app");

// ---------- мелочи ----------
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const clone = o => (o === undefined ? undefined : JSON.parse(JSON.stringify(o)));
const fmt = x => (x == null || x === "" ? "" : Number.isInteger(+x) ? String(+x) : (+x).toFixed(1).replace(".", ","));
const money = x => (+x).toLocaleString("ru-RU", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const isObj = o => o && typeof o === "object" && !Array.isArray(o);
const NUMRX = /^-?\d+(?:[.,]\d+)?$/;

function getIn(o, path) {
  return path.split(".").reduce((a, k) => (a == null ? undefined : a[k]), o);
}
function setIn(o, path, v) {
  const ks = path.split(".");
  let a = o;
  for (const k of ks.slice(0, -1)) {
    if (a[k] == null || typeof a[k] !== "object") a[k] = /^\d+$/.test(k) ? [] : {};
    a = a[k];
  }
  const last = ks[ks.length - 1];
  if (v === undefined) {
    if (Array.isArray(a) && /^\d+$/.test(last)) a.splice(+last, 1);
    else delete a[last];
  } else a[last] = v;
}
function merge(base, over) {
  const out = clone(base || {});
  for (const [k, v] of Object.entries(over || {})) out[k] = isObj(v) && isObj(out[k]) ? merge(out[k], v) : clone(v);
  return out;
}
// значение из поля: число — числом; «60 см», «+10» — строкой (движок сам разберёт единицы и даст понятную ошибку)
function readVal(el) {
  const t = el.dataset.t || "str";
  if (t === "bool") return el.checked;
  const raw = (el.value ?? "").trim();
  if (raw === "") return undefined;
  if (t === "json") return JSON.parse(raw);
  if (t === "num" || t === "int") return NUMRX.test(raw) ? Number(raw.replace(",", ".")) : raw;
  return raw;
}

// ---------- хранилище: Telegram CloudStorage (до 4096 символов на ключ — частями), вне Telegram — localStorage ----------
const Store = {
  cloud: inTG && !!tg.CloudStorage && tg.isVersionAtLeast && tg.isVersionAtLeast("6.9"),
  cs(method, ...args) {
    return new Promise((res, rej) => tg.CloudStorage[method](...args, (err, val) => (err ? rej(new Error(err)) : res(val))));
  },
  get(key) { return this.queue(key, () => this.read(key)); }, // чтение — после ждущих записей этого ключа
  async keys() {
    if (!this.cloud) return Object.keys(localStorage).filter(k => k.startsWith("fr_")).map(k => k.slice(3));
    return this.cs("getKeys");
  },
  async read(key) {
    if (!this.cloud) {
      const v = localStorage.getItem("fr_" + key);
      return v ? JSON.parse(v) : null;
    }
    const head = await this.cs("getItem", key); // «версия:частей»
    if (!head) return null;
    const [ver, n] = head.split(":");
    const keys = Array.from({ length: +n }, (_, i) => `${key}_${ver}_${i}`);
    const vals = await this.cs("getItems", keys);
    return JSON.parse(keys.map(k => vals[k] || "").join(""));
  },
  q: {},
  // записи одного ключа — строго по очереди: две параллельные записи частями могли бы перемешать части
  set(key, obj) { return this.queue(key, () => this.write(key, obj)); },
  del(key) { return this.queue(key, () => this.remove(key)); },
  queue(key, job) {
    const run = (this.q[key] || Promise.resolve()).catch(() => {}).then(job);
    this.q[key] = run;
    return run;
  },
  async write(key, obj) {
    const s = JSON.stringify(obj);
    if (!this.cloud) return localStorage.setItem("fr_" + key, s);
    const old = await this.cs("getItem", key);
    const ver = old && old.split(":")[0] === "a" ? "b" : "a"; // новая версия рядом со старой: сбой посередине не портит проект
    const CH = 4000, n = Math.max(1, Math.ceil(s.length / CH));
    for (let i = 0; i < n; i++) await this.cs("setItem", `${key}_${ver}_${i}`, s.slice(i * CH, (i + 1) * CH));
    await this.cs("setItem", key, `${ver}:${n}`);
    if (old) {
      const [ov, on] = old.split(":");
      if (ov !== ver) await this.cs("removeItems", Array.from({ length: +on }, (_, i) => `${key}_${ov}_${i}`)).catch(() => {});
    }
  },
  async remove(key) {
    if (!this.cloud) return localStorage.removeItem("fr_" + key);
    const old = await this.cs("getItem", key);
    if (old) {
      const [ov, on] = old.split(":");
      await this.cs("removeItems", Array.from({ length: +on }, (_, i) => `${key}_${ov}_${i}`)).catch(() => {});
    }
    await this.cs("removeItem", key);
  },
};

// ---------- движок ----------
const Engine = {
  py: null,
  cat: null,
  async init(say) {
    say("Загружаю расчёт… (первый раз — до минуты)");
    this.py = await loadPyodide({ indexURL: PYODIDE });
    say("Загружаю движок и каталог Viyar…");
    const get = async (url, how) => {
      const r = await fetch(`${url}?v=${BUILD}`);
      if (!r.ok) throw new Error(`${url}: ${r.status}`);
      return r[how]();
    };
    const [zip, cat, mats, pre] = await Promise.all([get("engine.zip", "arrayBuffer"), get("catalog.json", "text"),
      get("materials.json", "text"), get("presets.json", "json")]);
    PRESETS = pre.presets;
    ROOMS = pre.rooms;
    ORDERS = pre.orders || [];
    this.pre = pre;
    this.py.unpackArchive(zip, "zip", { extractDir: "/home/pyodide/app" });
    this.py.globals.set("CAT_JSON", cat);
    this.py.globals.set("MAT_JSON", mats);
    this.py.runPython('import sys, json\nsys.path.insert(0, "/home/pyodide/app")\nfrom raskroi import api\nCAT = json.loads(CAT_JSON)\nCAT["materials"] = json.loads(MAT_JSON)\ndel CAT_JSON, MAT_JSON');
    this.cat = JSON.parse(cat);
    this.mats = JSON.parse(mats); // для поиска в окне выбора; цены в смету ставит движок (materials.py)
    for (const x of [...this.mats.sheets, ...this.mats.edges]) x._s = casef(`${x.name} ${x.code}`);
    SELF.ready(this.pre);
  },
  call(expr, args) {
    for (const [k, v] of Object.entries(args)) this.py.globals.set(k, JSON.stringify(v));
    try {
      return JSON.parse(this.py.runPython(`json.dumps(${expr}, ensure_ascii=False)`));
    } catch (e) {
      console.error(e);
      const last = String(e.message || e).trim().split("\n").filter(Boolean).pop();
      return { ok: false, error: "Сбой расчёта: " + last };
    }
  },
  compute(p) {
    return this.call("api.compute(json.loads(P), CAT)", { P: p });
  },
  born(p) {
    const r = this.call("api.born(json.loads(P), CAT)", { P: p });
    return r && !("ok" in r && !r.ok) ? r : null;
  },
  effects(p) {
    const r = this.call("api.effects(json.loads(P), CAT)", { P: p });
    return r && !("ok" in r && !r.ok) ? r : null;
  },
  choices(p, names) {
    const r = this.call("api.choices(json.loads(P), CAT, json.loads(N))", { P: p, N: names });
    return Array.isArray(r) ? r : [];
  },
  async files(p, kind) {
    if (kind === "xlsx" && !this.xlsx) {
      try { await this.py.loadPackage("openpyxl"); } catch (e) {
        await this.py.loadPackage("micropip");
        await this.py.runPythonAsync('import micropip\nawait micropip.install("openpyxl")');
      }
      this.xlsx = true;
    }
    return this.call("api.files(json.loads(P), CAT, json.loads(K))", { P: p, K: kind });
  },
};

// ---------- что можно сделать ----------
// готовые изделия по комнатам — engine/examples/presets.json (build.py → presets.json), грузятся в Engine.init
let PRESETS = [], ROOMS = [], ORDERS = []; // ORDERS — заказы из модулей целиком (кухня)
const group = item => (!item ? "" : item.kind === "стол" ? "table" : item.kind === "по деталям" ? "parts" : "corpus");
const STEPS = {
  corpus: [["kind", "Что делаем"], ["size", "Размеры"], ["material", "Материал"], ["edge", "Кромка"], ["fit", "Фурнитура"], ["groove", "Пазы и подсветка"]],
  table: [["kind", "Что делаем"], ["size", "Размеры"], ["material", "Материал"], ["edge", "Кромка"], ["fit", "Фурнитура"], ["light", "Подсветка"]],
  parts: [["kind", "Что делаем"], ["parts", "Детали"], ["material", "Материал"], ["fit", "Фурнитура"], ["light", "Подсветка"]],
  "": [["kind", "Что делаем"]],
};
const ROLE_RU = { side: "боковина", top: "крыша", bottom: "дно", plinth: "цоколь", back: "задняя стенка", shelf: "полка",
  door: "дверь", drawer_front: "фасад ящика", box_side: "бок ящика", box_fb: "перед/зад ящика", box_bottom: "дно ящика",
  partition: "перегородка", rail: "планка", divider: "полка-разделитель", tabletop: "столешница", table_side: "опора стола",
  modesty: "царга", fixed_shelf: "полка неподвижная", apron: "царга", "": "—" };
const OPS_RU = { set: "параметр", size: "размер", edge: "кромка", corner: "угол", bevel: "скос торца", qty: "количество",
  material: "материал", grain: "текстура", rotate: "поворот", mirror: "зеркально", delete: "удалить", add: "новая деталь",
  copy: "копия", reset: "вернуть как было", rename: "название", note: "примечание", group: "группа", role: "назначение",
  fitting: "фурнитура", accept: "оставить как есть", layers: "слои", groove: "паз" };
const LEVEL_RU = [["", "Как в каталоге"], ["budget", "Бюджет"], ["middle", "Средний"], ["premium", "Премиум"]];
const MAT_TYPES = ["ЛДСП", "МДФ", "ЛМДФ", "ДСП"];
const DECORS = ["белый", "дуб сонома", "графит", "серый", "венге", "бетон", "орех", "дуб крафт"];
const EDGE_T = ["нет", 0.4, 0.8, 1, 2];
const SIDES = ["Д1", "Д2", "Ш1", "Ш2"];
const CORNERS = ["Д1Ш1", "Д1Ш2", "Д2Ш1", "Д2Ш2", "all"];

// ---------- состояние ----------
const S = { screen: "loading", msg: "Загрузка…", list: [], master: { template: {}, prices: {} }, p: null, r: null,
  ch: null, step: 0, tab: "checks", modal: null, out: null, toast: "", busy: false };

function eff(p = S.p, one = false) { // one — только текущий модуль заказа, как отдельное изделие (для отмены правки)
  const base = { pick: p.pick || {}, level: p.level || "", edge_pick: p.edge_pick || {},
    template: merge(S.master.template, p.template), prices: merge(S.master.prices, p.prices) };
  if (isOrder(p) && !one) return { modules: p.modules.filter(m => m.item).map(m => ({ id: m.id, item: m.item, edits: m.edits || [] })),
    edits: p.oedits || [], title: p.title || "", ...(p.room ? { room: p.room } : {}), ...base };
  return { item: p.item || {}, edits: p.edits || [], ...base };
}
// ---------- заказ из модулей (кухня): S.p.modules, S.p.cur — модуль на шагах, S.p.oedits — правки всего заказа ----------
// у заказа S.p.item, .edits, .ui, .step — поля текущего модуля: шаги, окна и правки работают как у одного изделия
const isOrder = (p = S.p) => !!(p && Array.isArray(p.modules));
function bindOrder(p) {
  if (!isOrder(p)) return p;
  for (const k of ["item", "edits", "ui", "step"]) {
    delete p[k];
    Object.defineProperty(p, k, { configurable: true, enumerable: false, // в JSON не попадают: хранятся в модулях
      get() { const m = p.modules[p.cur]; return m ? m[k] : undefined; },
      set(v) { const m = p.modules[p.cur]; if (m) m[k] = v; } });
  }
  if (!Number.isInteger(p.cur) || p.cur < 0 || p.cur >= p.modules.length) p.cur = 0;
  p.oedits = p.oedits || [];
  for (const m of p.modules) { m.edits = m.edits || []; m.ui = m.ui || {}; }
  return p;
}
const mcode = i => `М${i + 1}`;
const modIndex = id => S.p.modules.findIndex(m => m.id === id);
const modTitle = i => { const m = S.r && S.r.ok && S.r.modules && S.r.modules[i]; return m && m.id === S.p.modules[i].id ? m.title : ""; };
const local = pid => (isOrder() && pid ? pid.slice(pid.indexOf(":") + 1) : pid); // id детали в её модуле
const why = s => String(s).replace(/^(М\d+: )?Правка (заказа )?\d+:?\s*/, "");
function toOrder() { // изделие → заказ: оно — первый модуль, со своими правками
  const p = S.p, m = { id: "m" + uid(), item: p.item, edits: p.edits || [], ui: p.ui || {}, step: p.step };
  for (const k of ["item", "edits", "ui", "step"]) delete p[k];
  Object.assign(p, { modules: [m], cur: 0, oedits: [] });
  bindOrder(p);
  S.fromSingle = p.id; // второй модуль так и не выбрали — снова изделие
}
function fromOrder() {
  const p = S.p, m = p.modules[0];
  for (const k of ["item", "edits", "ui", "step"]) { delete p[k]; if (m[k] !== undefined) p[k] = m[k]; }
  for (const k of ["modules", "cur", "oedits", "title"]) delete p[k];
  S.fromSingle = null;
}
function toModules() { // с шагов модуля — к списку модулей; новый модуль без выбранного изделия не остаётся
  const p = S.p, cur = p.modules[p.cur];
  p.modules = p.modules.filter(m => m.item);
  if (!p.modules.length) return ACT.home();
  p.cur = p.modules.includes(cur) ? p.modules.indexOf(cur) : p.modules.length - 1;
  S.modal = null;
  if (S.fromSingle === p.id && p.modules.length === 1) {
    fromOrder();
    recalc(); S.screen = "result"; S.tab = "checks";
    return render();
  }
  recalc(); S.screen = "result"; S.tab = "modules";
  render();
}
function recalc() {
  (isOrder() ? S.p.modules : [S.p]).forEach(m => ensureIds(m && m.item));
  S.r = S.p && S.p.item ? Engine.compute(eff()) : null;
  S.ch = null;
  S.out = null; // список «ввести руками» — от прежнего расчёта
}
// у каждой своей детали — постоянный id: правки ссылаются на него, удаление строки выше их не сдвигает
const newPid = () => "d" + uid();
function ensureIds(it) {
  if (!it || !Array.isArray(it.parts)) return;
  const used = new Set(it.parts.map(p => p && p.id).filter(Boolean));
  it.parts.forEach((p, i) => { // старые проекты: id как у движка по порядку — их правки не меняют адресата
    if (!p || p.id) return;
    p.id = used.has(`p${i + 1}`) ? newPid() : `p${i + 1}`;
    used.add(p.id);
  });
}
// поля, которые без своего условия движок не примет
function collapse(it) { // секции → одинаковые: полки и штанга не теряются
  it.shelves = it.sections.reduce((a, s) => a + (+s.shelves || 0), 0);
  if (it.sections.some(s => s.rod) && it.kind === "шкаф") it.rod = true;
  delete it.sections;
}
function tidy(it) {
  if (!it || group(it) !== "corpus") return;
  if (Array.isArray(it.sections) && it.sections.length) { // кнопкой или вручную — секций на одну больше перегородок
    if (it.partitions == null) it.partitions = it.sections.length - 1;
    const k = it.partitions === "" ? 0 : Number(it.partitions);
    if (Number.isInteger(k) && k >= 0 && k <= 10) { // «1,5», «2 шт» — не трогать: движок скажет, что не так
      if (k === 0) collapse(it);
      else { while (it.sections.length < k + 1) it.sections.push({ shelves: 0 }); it.sections.length = k + 1; }
    }
  }
  if (!(it.doors && it.drawers)) delete it.drawer_front;
  if (!it.drawers) delete it.drawer_bottom;
}
function choices() {
  if (!S.ch) S.ch = S.r && S.r.ok ? Engine.choices(eff(), S.r.fittings.map(f => f.name)) : [];
  return S.ch;
}
const steps = () => STEPS[group(S.p && S.p.item)];

// отложенная запись: у каждого изделия своя; перед открытием и копией — дописать, при удалении — отменить
const pending = {}, deleted = new Set(), ver = {}, unsaved = {}; // unsaved — последняя версия, пока её запись не подтверждена
let writing = 0, masterDirty = false; // записи в пути и несохранённые настройки: закрытие переспрашивает
function save() {
  if (!S.p) return;
  S.p.updated = Date.now();
  if (S.r && S.r.ok) S.p.name = S.r.title;
  const p = clone(S.p);
  if (pending[p.id]) clearTimeout(pending[p.id].timer);
  ver[p.id] = (ver[p.id] || 0) + 1;
  pending[p.id] = { p, v: ver[p.id], timer: setTimeout(() => flush(p.id), 400) };
  unsaved[p.id] = p;
  closing();
}
async function flush(id) {
  const job = pending[id];
  if (!job) return;
  clearTimeout(job.timer);
  delete pending[id];
  const p = job.p;
  writing++;
  try {
    await Store.set("p_" + p.id, p);
    if (job.v === ver[id]) delete unsaved[id];
    if (deleted.has(p.id)) return;
    const i = S.list.findIndex(x => x.id === p.id);
    const row = { id: p.id, name: p.name || "Без названия", updated: p.updated };
    if (i >= 0) S.list[i] = row; else S.list.unshift(row);
    await Store.set("idx", S.list);
    if (S.screen === "home") render();
  } catch (e) { // не терять: повторить, только если это всё ещё последняя версия изделия
    if (job.v === ver[id] && !pending[id] && !deleted.has(id)) pending[id] = { ...job, timer: setTimeout(() => flush(id), 5000) };
    toast("Не сохранилось, повторю: " + e.message);
  } finally { writing--; closing(); }
}
const flushAll = () => Promise.all(Object.keys(pending).map(flush));
function closing() { // Telegram переспросит при закрытии, пока запись не дошла
  const on = writing > 0 || masterDirty || Object.keys(pending).length > 0;
  try { if (inTG && tg.isVersionAtLeast("6.2")) on ? tg.enableClosingConfirmation() : tg.disableClosingConfirmation(); } catch (e) { /* старый клиент */ }
}
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flushAll(); });
async function saveMaster() {
  clearTimeout(saveMaster.retry);
  const v = saveMaster.v = (saveMaster.v || 0) + 1;
  masterDirty = true;
  writing++;
  closing();
  try {
    await Store.set("master", S.master);
    if (v === saveMaster.v) masterDirty = false;
  } catch (e) {
    if (v === saveMaster.v) saveMaster.retry = setTimeout(saveMaster, 5000); // новее уже пишется — повтор её
    toast("Настройки не сохранились, повторю: " + e.message);
  } finally { writing--; closing(); }
}
function toast(msg) {
  S.toast = msg;
  render();
  clearTimeout(toast.t);
  toast.t = setTimeout(() => { S.toast = ""; render(); }, 3500);
}
function ask(msg) {
  return new Promise(res => (inTG && tg.showConfirm ? tg.showConfirm(msg, ok => res(!!ok)) : res(window.confirm(msg))));
}
function haptic() {
  try { tg && tg.HapticFeedback && tg.HapticFeedback.selectionChanged(); } catch (e) { /* нет — не страшно */ }
}

// ---------- кусочки разметки ----------
const seg = (path, opts, cur, extra = "") =>
  `<div class="seg">${opts.map(([v, t]) => `<button data-act="set" data-path="${path}" data-val='${esc(JSON.stringify(v))}' ${extra}
    class="${JSON.stringify(cur ?? null) === JSON.stringify(v) ? "on" : ""}">${esc(t)}</button>`).join("")}</div>`;
const inp = (path, val, t = "num", attrs = "") =>
  `<input class="inp" data-bind="${path}" data-t="${t}" value="${esc(val ?? "")}" ${t === "num" || t === "int" ? 'inputmode="decimal"' : ""} ${attrs}>`;
const row = (label, ctrl, small = "") => `<div class="row"><div class="lbl">${label}${small ? `<small>${small}</small>` : ""}</div>${ctrl}</div>`;
const stepper = (path, val, min, max) => {
  const b = (d, t) => `<button data-act="inc" data-path="${path}" data-d="${d}" data-min="${min}" data-max="${max}" data-cur="${esc(val ?? 0)}">${t}</button>`;
  return `<div class="stepper">${b(-1, "−")}${inp(path, val ?? 0, "int", "data-re")}${b(1, "+")}</div>`;
};
const sw = (path, on) => `<label class="sw"><input type="checkbox" data-bind="${path}" data-t="bool" data-re ${on ? "checked" : ""}><span></span></label>`;
const mm = ctrl => `<span class="field">${ctrl}<span class="unit">мм</span></span>`;

function liveHTML() {
  const r = S.r;
  if (!r) return "";
  if (!r.ok) return r.questions ? `❔ ${esc(r.questions[0])}` : `⛔ ${esc(r.error)}`;
  const err = r.issues.filter(i => i.level === "error" && !i.accepted).length;
  const warn = r.issues.filter(i => i.level === "warn" && !i.accepted).length;
  const n = r.parts.reduce((a, p) => a + p.qty, 0);
  const sheets = r.sheets.reduce((a, s) => a + s.sheets, 0);
  return [`${isOrder() ? "Заказ: " : ""}${n} дет.`, `${sheets} л.`, err ? `⛔ ${err}` : "", warn ? `⚠️ ${warn}` : "", err || warn ? "" : "✓ без замечаний",
    r.estimate ? `${money(r.estimate.total)} грн` : ""].filter(Boolean).join(" · ");
}
function bannerHTML() {
  const r = S.r;
  if (!r || r.ok) return "";
  return r.questions ? `<div class="note warn">${r.questions.map(esc).join("<br>")}</div>` : `<div class="note error">${esc(r.error)}</div>`;
}
function updateLive() {
  const a = document.getElementById("live"), b = document.getElementById("banner");
  if (a) a.innerHTML = liveHTML();
  if (b) b.innerHTML = bannerHTML();
}

// ---------- экраны ----------
const SCREENS = {
  loading: () => `<div class="loading"><div class="spin"></div><div>${esc(S.msg)}</div></div>`,
  fatal: () => `<div class="loading"><div style="font-size:34px">⚠️</div><div>${esc(S.msg)}</div>
    <button class="btn small" data-act="reload">Перезагрузить</button></div>`,

  self: () => SELF.screen(), // простой путь «Делаю сам» — self.js

  home: () => SELF.home() || `${SELF.masterTop()}
    <h1>Фото → раскрой</h1>
    <p class="sub">Деталировка, проверки по правилам Viyar, смета и файлы импорта.</p>
    <div class="btns">
      <button class="btn" data-act="new">Новое изделие по шагам</button>
      <button class="btn ghost" data-act="squick">Быстро под размер: кухня, шкаф, комод…</button>
      <button class="btn ghost" data-act="go" data-to="ready">Готовый проект: список деталей</button>
    </div>
    <h2>Мои изделия</h2>
    ${S.list.length ? `<div class="sec">${S.list.map(x => `<div class="item">
        <button class="link t" style="text-align:left;color:var(--text)" data-act="open" data-id="${x.id}"><b>${esc(x.name)}</b>
          <small>${new Date(x.updated).toLocaleString("ru-RU", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}</small></button>
        <button class="link" data-act="copyp" data-id="${x.id}" title="Копия">⧉</button>
        <button class="link btn danger" style="width:auto;background:none;padding:0 0 0 10px" data-act="del" data-id="${x.id}" title="Удалить">✕</button>
      </div>`).join("")}</div>` : `<p class="sub">Пока пусто. Начните с нового изделия.</p>`}
    <div class="btns" style="margin-top:14px"><button class="btn ghost" data-act="go" data-to="settings">Настройки мастера: зазоры, крепёж, цены</button></div>
    ${Store.cloud ? "" : `<p class="hint" style="margin:10px 4px">Изделия хранятся в этом браузере${inTG ? "" : ". В Telegram — в облаке Telegram"}.</p>`}`,

  ready: () => `
    <h1>Готовый проект</h1>
    <p class="sub">Вставьте список деталей: по строке на деталь — название, длина, ширина, количество.</p>
    <div class="sec"><div class="row col">
      <textarea class="inp wide" id="plist" placeholder="Боковина 2400 x 580 2 шт&#10;Полка 862 560 4&#10;Дно 964×580">${esc(S.paste || "")}</textarea>
      <span class="hint">Размеры — готовые, с кромкой. Кромку, материал и всё остальное зададите на следующих шагах.</span>
    </div></div>
    <div class="btns"><button class="btn" data-act="parse">Разобрать список</button></div>
    <h2>Скоро</h2>
    <div class="sec"><div class="row"><div class="lbl">Фото эскиза, чертёж или голосовое<small>Отправите боту в чат — он разберёт размеры и откроет изделие здесь. Появится вместе с ботом.</small></div></div></div>`,

  wizard: () => {
    const st = steps(), cur = st[S.step] || st[0];
    const last = S.step >= st.length - 1;
    return `
      <div class="steps">${st.map(([id, t], i) => `<button data-act="step" data-n="${i}" class="${i === S.step ? "on" : i < S.step ? "done" : ""}"
        ${!S.p.item && i ? "disabled" : ""}>${i + 1}. ${t}</button>`).join("")}</div>
      ${isOrder() ? `<div class="modline"><span>Модуль <b>${mcode(S.p.cur)}</b> из ${S.p.modules.length}${modTitle(S.p.cur) ? ` · ${esc(modTitle(S.p.cur))}` : ""}</span>
        <button class="link" data-act="tomods">к заказу</button></div>` : ""}
      <h1>${cur[1]}</h1>
      <div id="banner">${cur[0] === "kind" ? "" : bannerHTML()}</div>
      ${STEP[cur[0]]()}
      <div class="bar"><div class="in">
        ${S.p.item ? `<div class="sum" id="live">${liveHTML()}</div>` : ""}
        <div class="acts"><button class="btn ghost" data-act="back">Назад</button>
        <button class="btn" data-act="next" ${!S.p.item ? "disabled" : ""}>${last ? "Посчитать" : "Далее"}</button></div>
      </div></div>`;
  },

  result: () => {
    const r = S.r;
    if (!r || !r.ok) {
      if (isOrder()) { // заказ не считается из-за одного модуля: список модулей и правки под рукой
        const bad = r && r.module ? modIndex(r.module) : -1, k = bad >= 0 ? bad : S.p.cur;
        return `<h1>${esc(S.p.title || S.p.name || "Заказ")}</h1>${bannerHTML()}
          <div class="btns"><button class="btn" data-act="modopen" data-i="${k}">Исправить ${mcode(k)} на шагах</button></div>
          <div class="tabs">${[["modules", "Модули"], ["edits", "Правки"]].map(([id, t]) => `<button data-act="tab" data-tab="${id}" class="${S.tab === id ? "on" : ""}">${t}</button>`).join("")}</div>
          ${S.tab === "edits" ? TABS.edits() : TABS.modules()}`;
      }
      return `<h1>${esc(S.p.name || "Изделие")}</h1>${bannerHTML()}
        <div class="btns"><button class="btn" data-act="step" data-n="1">Исправить на шагах</button>
        ${(S.p.edits || []).length ? `<button class="btn ghost" data-act="tab" data-tab="edits">Правки (${S.p.edits.length})</button>` : ""}</div>
        ${S.tab === "edits" ? TABS.edits() : ""}`;
    }
    const err = r.issues.filter(i => i.level === "error" && !i.accepted).length;
    const warn = r.issues.filter(i => i.level === "warn" && !i.accepted).length;
    const n = r.parts.reduce((a, p) => a + p.qty, 0);
    const ne = isOrder() ? S.p.modules.reduce((a, m) => a + (m.edits || []).length, (S.p.oedits || []).length) : (S.p.edits || []).length;
    const tabs = [...(isOrder() ? [["modules", `Модули ${S.p.modules.length}`]] : []),
      ["checks", `Проверки${err + warn ? ` ${err + warn}` : ""}`], ["view", "3D"], ["parts", "Детали"], ["cut", "Раскрой"], ["money", "Смета"], ["files", "Файлы"],
      ["edits", `Правки${ne ? ` ${ne}` : ""}`]];
    if (!isOrder() && S.tab === "modules") S.tab = "checks";
    return `${S.master.mode !== "master" ? `<button class="link" style="margin:2px 4px 6px" data-act="sdone">‹ Простой вид</button>` : ""}
      <h1><button class="link" style="color:var(--text);font:inherit;text-align:left" data-act="modal" data-m="rename">${esc(r.title)}${r.qty > 1 ? ` × ${r.qty}` : ""}</button></h1>
      <div class="chips">
        <span class="chip">${n} деталей</span>
        ${r.sheets.map(s => `<span class="chip">${esc(s.material)}: ${s.sheets} л.</span>`).join("")}
        ${err ? `<span class="chip error">⛔ ${err}</span>` : ""}${warn ? `<span class="chip warn">⚠️ ${warn}</span>` : ""}
        ${!err && !warn ? `<span class="chip ok">✓ без замечаний</span>` : ""}
        ${r.estimate ? `<span class="chip">${money(r.estimate.total)} грн</span>` : ""}
      </div>
      ${isOrder() ? "" : `<div style="margin:0 2px 10px"><button class="link small" data-act="modadd">+ Ещё модуль — заказ из нескольких изделий (кухня)</button></div>`}
      <div class="tabs">${tabs.map(([id, t]) => `<button data-act="tab" data-tab="${id}" class="${S.tab === id ? "on" : ""}">${t}</button>`).join("")}</div>
      ${TABS[S.tab]()}
      <div class="bar"><div class="in"><div class="acts">
        ${isOrder() ? `<button class="btn ghost" data-act="modadd">+ Модуль</button>` : `<button class="btn ghost" data-act="step" data-n="1">Шаги</button>`}
        <button class="btn" data-act="tab" data-tab="files" ${S.tab === "files" ? "disabled" : ""}>Файлы для Viyar</button>
      </div></div></div>`;
  },

  settings: () => {
    const t = S.master.template || {};
    const g = (p) => getIn(t, p);
    const m = (p, t2 = "num") => `<input class="inp" data-mbind="template.${p}" data-t="${t2}" inputmode="decimal" value="${esc(g(p) ?? "")}" placeholder="${esc(DEF[p] ?? "")}">`;
    return `
      <h1>Настройки мастера</h1>
      <p class="sub">Действуют на все изделия. Пусто — значение по умолчанию (серым).</p>
      <h2>Зазоры, мм</h2>
      <div class="sec">
        ${row("Фасад по краю корпуса", m("gaps.front_edge"))}
        ${row("Между фасадами", m("gaps.front_between"))}
        ${row("Полка — с каждой стороны", m("gaps.shelf_side"))}
        ${row("Полка короче глубины на", m("gaps.shelf_setback"))}
        ${row("Задняя стенка меньше корпуса с каждой стороны", m("gaps.back_inset"))}
        ${row("Направляющие ящиков — на сторону", m("slides.side_gap"))}
      </div>
      <h2>Кромка по умолчанию, мм</h2>
      <div class="sec">${row("Фасады", m("edges.front"))}${row("Видимые торцы корпуса", m("edges.corpus"))}</div>
      <h2>Подсветка</h2>
      <div class="sec">${row("Лента, Вт на метр", m("lighting.power"))}${row("Запас мощности блока питания", m("lighting.reserve"), "0,25 = 25 %")}</div>
      <h2>Все настройки шаблона (JSON)</h2>
      <div class="sec"><div class="row col">
        <textarea class="inp wide" id="tplj">${esc(JSON.stringify(t, null, 1))}</textarea>
        <span class="hint">Любой параметр движка: см. README. Ограничения производства Viyar здесь тоже можно поменять — под другой распил.</span>
        <button class="btn small" data-act="savej" data-k="template">Сохранить шаблон</button>
      </div></div>
      <h2>Мой прайс (JSON)</h2>
      <div class="sec"><div class="row col">
        <textarea class="inp wide" id="prj">${esc(JSON.stringify(S.master.prices || {}, null, 1))}</textarea>
        <span class="hint">sheets — цена листа по материалу («ЛДСП белый 18 мм»), edge — цена метра кромки по толщине («2», «0.8»), fittings — своя цена фурнитуры: она важнее каталога Viyar. Цены можно вписывать прямо в смете.</span>
        <button class="btn small" data-act="savej" data-k="prices">Сохранить прайс</button>
      </div></div>
      <div class="bar"><div class="in"><div class="acts one"><button class="btn ghost" data-act="home">Готово</button></div></div></div>`;
  },
};
const DEF = { "gaps.front_edge": 1.5, "gaps.front_between": 2, "gaps.shelf_side": 1, "gaps.shelf_setback": 20, "gaps.back_inset": 2,
  "slides.side_gap": 13, "edges.front": 2, "edges.corpus": 0.8, "lighting.power": 10, "lighting.reserve": 0.25 };

// ---------- шаги мастера ----------
function kindTiles() { // плитки изделий выбранной комнаты или найденные по всем
  const cur = S.p.ui && S.p.ui.preset, words = casef(S.kq).split(/\s+/).filter(Boolean);
  const list = words.length ? PRESETS.filter(x => words.every(w => casef(`${x.t} ${x.d} ${x.item.name || ""}`).includes(w)))
    : PRESETS.filter(x => x.rooms.includes(S.room));
  const orders = isOrder() ? [] : words.length ? ORDERS.filter(x => words.every(w => casef(`${x.t} ${x.d} заказ модули`).includes(w)))
    : ORDERS.filter(x => x.rooms.includes(S.room)); // заказ целиком — для нового изделия, не для модуля заказа
  const tiles = orders.map(x => `<button class="tile order" data-act="order" data-id="${esc(x.id)}">
      <b>${esc(x.t)}</b><span>${esc(x.d)} · заказ из ${x.modules.length} модулей</span></button>`).join("");
  return list.length || orders.length ? tiles + list.map(x => `<button class="tile ${cur === x.id ? "on" : ""}" data-act="kind" data-id="${esc(x.id)}">
      <b>${esc(x.t)}</b><span>${esc(x.d)}</span></button>`).join("") : `<p class="hint">Ничего не нашлось — выберите «Свои детали» в «Основных».</p>`;
}
const STEP = {
  kind: () => {
    const cur = S.p.ui && S.p.ui.preset, pr = PRESETS.find(x => x.id === cur);
    if (!S.room) S.room = pr && !pr.rooms.includes("main") ? pr.rooms[0] : "main"; // открыть там, где выбранное
    return `<p class="sub">Выберите изделие — размеры и устройство подставятся типовые, всё меняется на следующих шагах.</p>
    <input class="inp wide" id="kq" value="${esc(S.kq || "")}" placeholder="Найти: пенал, обувница, ТВ-тумба…" autocomplete="off" style="margin-bottom:8px">
    <div class="rooms">${ROOMS.map(r => `<button data-act="room" data-v="${r.id}" class="${!S.kq && S.room === r.id ? "on" : ""}">${esc(r.t)}</button>`).join("")}</div>
    <div class="tiles" id="klist">${kindTiles()}</div>`;
  },

  size: () => {
    const it = S.p.item, g = group(it);
    if (g === "table") {
      const tt = it.table_type || "письменный";
      return `
        <div class="sec">
          ${row("Название", inp("item.name", it.name, "str", 'placeholder="необязательно" style="width:170px"'))}
          ${row("Длина столешницы", mm(inp("item.width", it.width)))}
          ${row("Глубина", mm(inp("item.depth", it.depth)))}
          ${row("Высота от пола", mm(inp("item.height", it.height)))}
          ${row("Сколько изделий", stepper("item.qty", it.qty ?? 1, 1, 100))}
        </div>
        <h2>Устройство</h2>
        <div class="sec">
          ${row("Тип стола", seg("item.table_type", [["письменный", "Письменный"], ["журнальный", "Журнальный"], ["обеденный", "Обеденный"]], tt, "data-re"))}
          ${row("Слоёв в столешнице", seg("item.top_layers", [[null, "1"], [2, "2"], [3, "3"]], it.top_layers ?? null), "сшивка Viyar: 2×18 = 36 мм")}
          ${tt === "письменный" ? row("Задняя царга, высота", mm(inp("item.modesty", it.modesty, "num", 'placeholder="300"')), "0 — без царги") : ""}
          ${tt === "обеденный" ? row("Царги, высота", mm(inp("item.apron", it.apron, "num", 'placeholder="100"')), "0 — подстолье покупное") : ""}
          ${tt !== "обеденный" ? row("Полки между опорами", stepper("item.shelves", it.shelves ?? (tt === "журнальный" ? 1 : 0), 0, 30)) : ""}
          ${tt !== "обеденный" ? row("Свес столешницы спереди", mm(inp("item.overhang.front", getIn(it, "overhang.front"), "num", 'placeholder="20"'))) +
            row("Свес с боков", mm(inp("item.overhang.side", getIn(it, "overhang.side"), "num", 'placeholder="0"'))) +
            row("Свес сзади", mm(inp("item.overhang.back", getIn(it, "overhang.back"), "num", 'placeholder="0"'))) : ""}
        </div>`;
    }
    const sections = Array.isArray(it.sections) && it.sections.length;
    return `
      <div class="sec">
        ${row("Название", inp("item.name", it.name, "str", 'placeholder="необязательно" style="width:170px"'))}
        ${row("Ширина", mm(inp("item.width", it.width)))}
        ${row("Высота", mm(inp("item.height", it.height)))}
        ${row("Глубина", mm(inp("item.depth", it.depth)))}
        ${row("Сколько изделий", stepper("item.qty", it.qty ?? 1, 1, 100))}
      </div>
      <h2>Устройство</h2>
      <div class="sec">
        ${row("Двери", stepper("item.doors", it.doors, 0, 10))}
        ${row("Ящики", stepper("item.drawers", it.drawers, 0, 12), it.drawers && sections ? "ящики с перегородками пока не считаю" : "")}
        ${it.doors && it.drawers ? row("Высота фасада ящика", mm(inp("item.drawer_front", it.drawer_front, "num", 'placeholder="150"'))) : ""}
        ${sections ? "" : row("Полки", stepper("item.shelves", it.shelves, 0, 30), "раскладываются по секциям поровну")}
        ${row("Перегородки", stepper("item.partitions", it.partitions, 0, 10))}
        ${!sections && it.kind === "шкаф" ? row("Штанга для одежды", sw("item.rod", it.rod), "в каждой секции") : ""}
        ${it.kind === "навесной шкаф" ? "" : row("Цоколь", mm(inp("item.plinth", it.plinth, "num", `placeholder="${it.kind === "шкаф" ? 70 : 0}"`)), "0 — на ножках")}
        ${row("Крыша", seg("item.top", [[null, "по умолчанию"], ["inset", "между боковинами"], ["overlay", "на боковины"]].concat(it.kind === "тумба" ? [["rails", "2 планки под столешницу"]] : []), it.top ?? null))}
      </div>
      ${it.partitions ? `<h2>Секции слева направо</h2>
        <div class="sec">
          ${row("Секции разные", `<label class="sw"><input type="checkbox" data-act="sections" ${sections ? "checked" : ""}><span></span></label>`, "своя ширина, полки и штанга у каждой")}
          ${sections ? it.sections.map((s, i) => `<div class="row col"><b>Секция ${i + 1}</b><div class="grid3">
              <label>Ширина в свету, мм${inp(`item.sections.${i}.width`, s.width, "num", 'placeholder="поровну"')}</label>
              <label>Полки${inp(`item.sections.${i}.shelves`, s.shelves ?? 0, "int")}</label>
              <label>Штанга<select class="inp" data-bind="item.sections.${i}.rod" data-t="json"><option value="false">нет</option><option value="true" ${s.rod ? "selected" : ""}>есть</option></select></label>
            </div></div>`).join("") : ""}
        </div>` : ""}`;
  },

  parts: () => {
    const it = S.p.item, parts = it.parts || [];
    const edgeSel = (i, k) => {
      const v = getIn(parts[i], `sides.${k}`) ?? getIn(parts[i], "sides.all");
      return `<select class="inp" data-bind="item.parts.${i}.sides.${k}" data-t="num" data-re>${[["", `${k} —`], ...EDGE_T.slice(1).map(t => [t, `${k} ${fmt(t)}`])]
        .map(([v2, t]) => `<option value="${v2}" ${String(v ?? "") === String(v2) ? "selected" : ""}>${t}</option>`).join("")}</select>`;
    };
    return `
      <div class="sec">${row("Название изделия", inp("item.name", it.name, "str", 'placeholder="Кровать 1600" style="width:170px"'))}
        ${row("Сколько изделий", stepper("item.qty", it.qty ?? 1, 1, 100))}</div>
      <p class="sub">Размеры готовые, с кромкой. Кромка по торцам: Д1, Д2 — вдоль длины, Ш1, Ш2 — вдоль ширины.</p>
      <div class="sec">
        <div class="prow hint"><span>Название</span><span>Длина</span><span>Ширина</span><span>Шт</span><span></span></div>
        ${parts.map((p, i) => `
          <div class="prow">${inp(`item.parts.${i}.name`, p.name, "str")}${inp(`item.parts.${i}.length`, p.length)}${inp(`item.parts.${i}.width`, p.width)}${inp(`item.parts.${i}.qty`, p.qty ?? 1, "int")}
            <button class="x" data-act="delrow" data-i="${i}" title="Удалить">✕</button></div>
          <div class="pedges">${SIDES.map(k => edgeSel(i, k)).join("")}<span class="hint">кромка</span></div>`).join("")}
      </div>
      <div class="btns"><button class="btn ghost" data-act="addrow">+ Деталь</button></div>
      <p class="hint" style="margin:10px 4px">Углы, скосы, пазы, материал отдельной детали — в итоге, вкладка «Детали».</p>`;
  },

  material: () => {
    const it = S.p.item, g = group(it);
    const mat = it.material || {}, front = it.front_material;
    const back = it.back || {};
    return `
      <h2>${g === "corpus" ? "Корпус" : "Плита"}</h2>${matBlock("material", mat)}
      ${g === "corpus" ? `
        <h2>Фасады</h2>
        <div class="sec">${row("Фасады из другого материала", `<label class="sw"><input type="checkbox" data-act="front" ${front ? "checked" : ""}><span></span></label>`)}</div>
        ${front ? matBlock("front_material", front) : ""}
        ${(getIn(it, "back.type") ?? getIn(merge(S.master.template, S.p.template), "back.type")) === "none" ? "" : `<h2>Задняя стенка</h2>
        <div class="sec">
          ${row("Материал", inp("item.back.name", back.name, "str", 'placeholder="ДВП белый" style="width:170px"'))}
          ${row("Толщина", mm(inp("item.back.thickness", back.thickness, "num", 'placeholder="3"')))}
          ${catRow("back", back)}
        </div>`}` : ""}
      ${isOrder() && S.p.modules.filter(m => m.item).length > 1 ? `<div class="btns"><button class="btn ghost" data-act="matall">${g === "corpus" ? "Корпус, фасады и стенку — во все модули" : "Эту плиту — во все модули"}</button></div>` : ""}
      ${sheetPrices()}`;
  },

  edge: () => {
    const t = S.p.template || {}, m = S.master.template || {};
    const cur = k => getIn(t, `edges.${k}`) ?? null;
    const dflt = k => getIn(m, `edges.${k}`) ?? DEF[`edges.${k}`];
    const opts = k => [[null, `по умолчанию (${fmt(dflt(k))})`], [0, "нет"], [0.4, "0,4"], [0.8, "0,8"], [1, "1"], [2, "2"]];
    return `<p class="sub">По правилам: кромка на видимых торцах, задние и нижние у цоколя — без. Любой торец любой детали меняется в итоге.</p>
      <div class="sec">
        <div class="row col"><div class="lbl">Фасады и столешница, мм</div>${seg("template.edges.front", opts("front"), cur("front"))}</div>
        <div class="row col"><div class="lbl">Видимые торцы корпуса, мм</div>${seg("template.edges.corpus", opts("corpus"), cur("corpus"))}</div>
      </div>
      ${edgePrices()}`;
  },

  fit: () => {
    const p = S.p, et = merge(S.master.template, p.template); // как посчитает движок: проект поверх настроек мастера
    const method = getIn(et, "joints.method") ?? "конфирмат";
    const list = choices();
    const r = S.r && S.r.ok ? S.r : null;
    const other = r ? r.fittings.filter(f => !f.position) : [];
    return `
      <div class="sec"><div class="row col"><div class="lbl">Уровень фурнитуры<small>Подбирает по цене каждую позицию: самую дешёвую, среднюю или самую дорогую из каталога Viyar. Любую можно заменить.</small></div>
        <div class="seg">${LEVEL_RU.map(([v, tt]) => `<button data-act="level" data-v="${v}" class="${(p.level || "") === v ? "on" : ""}">${tt}</button>`).join("")}</div></div></div>
      ${group(p.item) === "parts" ? "" : `<h2>Чем крепим детали</h2>
      <div class="sec"><div class="row col">${seg("template.joints.method", [["конфирмат", "конфирмат"], ["эксцентрик", "эксцентрик"], ["шкант", "шкант на клей"]], method)}
        ${method === "эксцентрик" ? seg("template.joints.system", [["Rastex", "Rastex (Hettich)"], ["MFix", "MFix (Muller)"]], getIn(et, "joints.system") ?? "Rastex") : ""}</div></div>`}
      <h2>Позиции из каталога Viyar</h2>
      ${!r ? `<p class="sub">Сначала исправьте размеры — без расчёта не видно, какая фурнитура нужна.</p>` :
        list.length ? `<div class="sec">${list.map(c => optRow(c)).join("")}</div>` : `<p class="sub">Фурнитуры из каталога в изделии нет.</p>`}
      ${other.length ? `<h2>Не из каталога</h2><div class="sec">${other.map(f => `<div class="item"><span class="t">${esc(f.name)}</span><span class="r">${f.qty}</span></div>`).join("")}</div>` : ""}`;
  },

  groove: () => {
    const it = S.p.item, et = merge(S.master.template, S.p.template);
    const bt = getIn(it, "back.type") ?? getIn(et, "back.type") ?? "overlay";
    return `
      <h2>Задняя стенка</h2>
      <div class="sec"><div class="row col">${seg("item.back.type", [["overlay", "накладная на гвозди"], ["groove", "в паз"], ["none", "без стенки"]], bt, "data-re")}
        <span class="hint">В паз: паз в боковинах, дне и крыше, стенка в свету. Не с планками под столешницу.</span></div></div>
      ${it.drawers ? `<h2>Дно ящиков</h2><div class="sec"><div class="row col">${seg("item.drawer_bottom", [["overlay", "накладное"], ["groove", "в паз"]], it.drawer_bottom ?? getIn(et, "drawer_bottom.type") ?? "overlay")}</div></div>` : ""}
      ${lightBlock()}`;
  },

  light: () => lightBlock(),
};

function matBlock(key, m) {
  const name = m.name || "";
  const type = MAT_TYPES.find(t => name.toUpperCase().startsWith(t)) || "";
  const decor = type ? name.slice(type.length).trim() : name;
  const tt = m.thickness;
  return `<div class="sec">
    <div class="row col"><div class="lbl">Плита</div><div class="seg">${MAT_TYPES.map(t => `<button data-act="mat" data-key="${key}" data-k="type" data-v="${t}" class="${t === type ? "on" : ""}">${t}</button>`).join("")}</div></div>
    <div class="row col"><div class="lbl">Декор<small>как в каталоге Viyar: «Egger W1000 белый», «дуб сонома»</small></div>
      <input class="inp wide" data-matk="${key}" value="${esc(decor)}" placeholder="белый">
      <div class="seg">${DECORS.map(d => `<button data-act="mat" data-key="${key}" data-k="decor" data-v="${d}" class="${d === decor ? "on" : ""}">${d}</button>`).join("")}</div></div>
    ${row("Толщина", `<div class="seg">${[16, 18].map(x => `<button data-act="mat" data-key="${key}" data-k="thickness" data-v="${x}" class="${tt === x ? "on" : ""}">${x}</button>`).join("")}
      ${mm(inp(`item.${key}.thickness`, [16, 18].includes(tt) ? "" : tt, "num", 'placeholder="другая" style="width:72px" data-re'))}</div>`)}
    ${row("Рисунок дерева", sw(`item.${key}.grain`, m.grain), "текстура вдоль длины, деталь на листе не поворачивается")}
    ${name ? "" : `<div class="row"><span class="hint">Не выбрано — ЛДСП белый 18 мм (шаблон).</span></div>`}
    ${catRow(key, m)}
  </div>`;
}
// плита из каталога Viyar: что выбрано сейчас и кнопка выбора
function catRow(key, m) {
  const s = m && m.name ? catSheet(m.name, m.thickness ?? (key === "back" ? 3 : 18)) : null;
  return `<div class="row"><span class="hint" style="flex:1">${s ? `Viyar ${esc(s.code)} · ${money(s.price)} грн/лист${s.sheet ? ` · лист ${s.sheet.map(fmt).join("×")}` : ""}${s.stock ? "" : " · под заказ"}` : "Не из каталога Viyar — цену листа впишите ниже."}</span>
    <button class="link" data-act="modal" data-m="matpick" data-key="${key}">${s ? "Другая" : "Из каталога Viyar"}</button></div>`;
}
function catSheet(name, t) {
  const k = casef(`${String(name).trim()} ${fmt(+t)}`);
  return (Engine.mats ? Engine.mats.sheets : []).find(s => casef(`${s.name} ${fmt(s.t)}`) === k) || null;
}
const MKIND = [["dsp", "ДСП"], ["mdf", "МДФ"], ["dvp", "ДВП/ХДФ"]];
function matList() {
  const md = S.modal, words = casef(md.q).split(/\s+/).filter(Boolean);
  const easy = md.key === "self"; // «Делаю сам»: без голых плит, уценки и тонких листов — их легко взять по ошибке
  const all = Engine.mats.sheets.filter(s => (!easy || (s.t >= 16 && s.t <= 19 && !/шлифован|шліфован|уцен|уцін|односторон/i.test(s.name))) && (!md.kind || s.kind === md.kind) && (!md.t || Math.abs(s.t - md.t) < 0.05)
    && words.every(w => s._s.includes(w)));
  const list = all.slice().sort((a, b) => b.stock - a.stock || a.price - b.price).slice(0, 60);
  return list.length ? list.map(s => `<button class="item" data-act="matset" data-code="${esc(s.code)}"><span class="t"><b>${esc(s.name)}</b>
      <small>${esc(s.code)} · ${fmt(s.t)} мм${s.sheet ? ` · ${s.sheet.map(fmt).join("×")}` : ""}${s.grain ? " · текстура" : ""}${s.stock ? "" : " · под заказ"}</small></span>
      <span class="r">${money(s.price)}<small class="hint" style="display:block">грн/лист</small></span></button>`).join("")
      + (all.length > list.length ? `<p class="hint" style="margin:8px 0">Показаны ${list.length} из ${all.length} — уточните поиск.</p>` : "")
    : `<p class="hint" style="margin:10px 0">Ничего не нашлось. Попробуйте код декора (W1000, 0110) или часть названия.</p>`;
}
function edgeNeed(label) { const m = /×(\d+)\s*мм/.exec(label || ""); return m ? +m[1] : null; }
// название кромки → декор для детали: код и цвет без типа, размера и метража («U999 Чёрный TM28 EGGER»)
function edgeLabel(e) {
  return e.name.replace(/\([^)]*\)/g, " ").replace(/\d+([.,]\d+)?\s*[хxХX×*]\s*\d+([.,]\d+)?\s*(мм|mm)?/g, " ")
    .replace(/(^|\s)(Кромка|кромка|ПВХ|ABS|PVC|ЛАЗЕРНАЯ|лазерная|PRO|матовая|глянцевая)(?=\s|$)/g, " ").replace(/\s+/g, " ").trim();
}
// своя кромка из каталога на детали (строку или выбранные): толщина выбранной — на торцах с кромкой, декор — её,
// цена — её же (edge_pick по ключу «толщина декор», ключ считает движок)
function edgeForParts(e) {
  if (!e) return;
  const md = S.modal, label = edgeLabel(e);
  S.modal = md.ret;
  render();
  const p = S.modal.pid && S.r.parts.find(x => x.pid === S.modal.pid);
  const sides = {};
  if (p) { SIDES.forEach((k, i) => { if (+p.edges[i] > 0) sides[k] = e.t; }); if (!Object.keys(sides).length) sides.all = e.t; }
  const op = { op: "edge", decor: label, ...(p ? { sides } : {}) };
  if (!pushEdit(op)) return;
  const dn = Engine.call("__import__('raskroi.model', fromlist=['m']).decor_name(json.loads(P))", { P: label });
  if (typeof dn === "string") {
    S.p.edge_pick = { ...(S.p.edge_pick || {}), [`${e.t} ${dn}`]: String(e.code) };
    changed();
  }
  toast(`Кромка ${e.code} ${fmt(e.t)} мм · ${money(e.price)} грн/м`);
}
function edgeList() {
  const md = S.modal, words = casef(md.q).split(/\s+/).filter(Boolean);
  const all = Engine.mats.edges.filter(e => (md.t == null || Math.abs(e.t - md.t) < 1e-9) && (!md.w || e.w >= md.w) && words.every(w => e._s.includes(w)));
  const list = all.slice().sort((a, b) => b.stock - a.stock || a.w - b.w || a.price - b.price).slice(0, 60);
  const cur = !md.part && ((((S.r || {}).price_src || {}).edges || {})[md.ekey] || {}).code; // какая стоит сейчас
  return list.length ? list.map(e => `<button class="item" data-act="edgeset" data-code="${esc(e.code)}"><span class="t"><b>${String(e.code) === String(cur) ? "✓ " : ""}${esc(e.name)}</b>
      <small>${esc(e.code)} · ${fmt(e.t)}×${e.w} мм${e.stock ? "" : " · под заказ"}${String(e.code) === String(cur) ? " · сейчас" : ""}</small></span><span class="r">${money(e.price)}<small class="hint" style="display:block">грн/м</small></span></button>`).join("")
      + (all.length > list.length ? `<p class="hint" style="margin:8px 0">Показаны ${list.length} из ${all.length} — уточните поиск.</p>` : "")
    : `<p class="hint" style="margin:10px 0">Ничего не нашлось.</p>`;
}
function sheetPrices() {
  const r = S.r && S.r.ok ? S.r : null;
  if (!r || !r.sheets.length) return "";
  const pr = merge(S.master.prices, S.p.prices).sheets || {};
  const src = (r.price_src || {}).sheets || {};
  return `<h2>Цена листа, грн</h2><div class="sec">${r.sheets.map(s => row(esc(s.material),
    `<input class="inp" data-sheet="${esc(s.material)}" inputmode="decimal" value="${esc(pr[s.material] ?? "")}" placeholder="${src[s.material] ? `Viyar ${money(src[s.material].price)}` : "нет цены"}">`,
    src[s.material] ? (pr[s.material] != null ? "своя цена важнее каталога" : `цена Viyar на ${esc(Engine.mats.date)}`) : "")).join("")}</div>
    <p class="hint" style="margin:-4px 4px 10px">Своя цена запоминается для всех изделий и важнее цены каталога Viyar. Пусто — по каталогу.</p>`;
}
function edgePrices() {
  const r = S.r && S.r.ok ? S.r : null;
  if (!r || !r.edges.length) return "";
  const pr = merge(S.master.prices, S.p.prices).edge || {};
  const ts = [...new Set(r.edges.map(e => String(e.t)))];
  return `<h2>Цена кромки, грн за метр</h2><div class="sec">${ts.map(t => row(`Кромка ${fmt(t)} мм`,
    `<input class="inp" data-edgep="${esc(t)}" inputmode="decimal" value="${esc(pr[t] ?? "")}" placeholder="${r.edges.some(e => String(e.t) === t && ((r.price_src || {}).edges || {})[`${e.t} ${e.decor}`]) ? "по каталогу" : "нет цены"}">`)).join("")}
    ${r.edges.map(e => { const k = `${e.t} ${e.decor}`, c = ((r.price_src || {}).edges || {})[k];
      const lost = c && c.lost ? `<span style="color:var(--warn)">Выбранной кромки ${esc(c.lost)} нет в каталоге Viyar (сняли с продажи или другой толщины)${c.by === "lost" ? " — выберите другую" : " — подобрана заново"}</span><br>` : "";
      return `<div class="row col" style="gap:2px"><div class="row" style="min-height:0;padding:0"><span class="hint" style="flex:1">${esc(e.label)}</span><span class="num">${fmt(e.m)} м</span></div>
        <div class="row" style="min-height:0;padding:0"><span class="hint" style="flex:1">${lost}${c && c.by === "lost" ? "" : c && c.by === "narrow" ? `<span style="color:var(--warn)">Выбранная кромка ${esc(c.code)} ${c.need ? `уже нужной (от ${fmt(c.need)} мм)` : "не подходит по ширине"} — выберите другую</span>` : c && c.by === "typical" ? `Средняя цена кромки ${fmt(e.t)} мм по каталогу Viyar · ${money(c.price)} грн/м${c.own ? " · действует своя цена" : " — выберите точную"}` : c ? `Viyar ${esc(c.code)} ${esc(c.name)} · ${money(c.price)} грн/м · ${c.by === "pick" ? "выбрана" : "подобрана по декору"}${c.narrow ? ` (выбранная ${esc(c.narrow)} уже нужной)` : ""}${c.own ? " · действует своя цена" : ""}` : "Кромка из каталога не подобрана"}</span>
        <button class="link" data-act="modal" data-m="edgepick" data-key="${esc(k)}" data-t="${e.t}">${c && c.code ? "Другая" : "Выбрать"}</button></div></div>`; }).join("")}</div>
    <p class="hint" style="margin:-4px 4px 10px">Цена за толщину — своя, для всех изделий; она важнее подобранной кромки, но не выбранной вами.</p>`;
}
function optLabel(o) {
  if (!o) return "";
  const pr = o.price != null ? `${money(o.price)} грн` : `${money(o.price_m)} грн/м`;
  return `${esc(o.name)} · ${pr}`;
}
function optRow(c) {
  const o = c.options.find(x => x.code === c.chosen);
  const by = { pick: "выбрано", level: "по уровню", system: "той же системы", price: "своя цена", default: "по умолчанию", "": "нет подходящего" }[c.by];
  const short = c.position.replace(" {мм} мм", "").replace(", высота {мм} мм", "");
  return `<button class="item" data-act="modal" data-m="opt" data-pos="${esc(c.position)}">
    <span class="t"><b>${esc(short)}</b>${c.sizes.length ? ` <span class="tag">${c.sizes.map(fmt).join(", ")} мм</span>` : ""}
      <small>${o ? optLabel(o) : c.by === "price" ? "своя цена из прайса мастера" : "выберите вариант"}</small></span>
    <span class="r hint">${by} ›</span></button>`;
}
function lightBlock() {
  const runs = S.p.item.lighting || [];
  const part = p => ({ shelf: "полки", side: "боковины", top: "крыша", bottom: "дно", partition: "перегородки", tabletop: "столешница", table_side: "опоры" }[p] || p);
  return `<h2>Подсветка</h2>
    <div class="sec">${runs.length ? runs.map((x, i) => `<button class="item" data-act="modal" data-m="light" data-i="${i}">
        <span class="t"><b>Линия ${i + 1}: ${esc(part(x.part))}</b><small>${esc([x.profile || "накладной", `торец ${x.side || "Д1"}`, x.switch ? `выключатель ${x.switch}` : "", x.power ? `${fmt(x.power)} Вт/м` : ""].filter(Boolean).join(" · "))}</small></span>
        <span class="r hint">›</span></button>`).join("") : `<div class="row"><span class="hint">Без подсветки. Линия — это LED-лента вдоль торца деталей, профиль, блок питания и выключатель.</span></div>`}</div>
    <div class="btns"><button class="btn ghost" data-act="modal" data-m="light" data-i="-1">+ Линия подсветки</button></div>`;
}

// ---------- вкладки итога ----------
const LVL = { error: "⛔", warn: "⚠️", info: "ℹ️" };
function v3Info() { // карточка выбранной в 3D детали
  const p = V3.st.sel != null && S.r && S.r.ok && S.r.parts.find(x => x.pid === V3.st.sel);
  if (!p) return "";
  return `<div class="v3card"><div><b>№${p.n} ${esc(p.name)}</b><small class="hint">${fmt(p.length)}×${fmt(p.width)}×${fmt(p.thick)} мм · ${p.qty} шт · ${esc(p.material)}${p.processing ? ` · ${esc(p.processing)}` : ""}</small></div>
    <button class="btn" data-act="modal" data-m="part" data-pid="${esc(p.pid)}">Править</button></div>`;
}
const TABS = {
  modules: () => { // заказ: модули по порядку; каждый — изделие со своими шагами и правками
    const r = S.r && S.r.ok ? S.r : null, n = S.p.modules.length;
    return `<div class="sec">${S.p.modules.map((m, i) => {
      const x = r && r.modules.find(q => q.id === m.id), bad = S.r && !S.r.ok && S.r.module === m.id;
      const t = x ? x.title : (m.item && m.item.name) || "Модуль";
      const info = [x ? `${x.parts} дет.` : bad ? "⛔ здесь ошибка" : "", x && x.errors ? `⛔ ${x.errors}` : "", x && x.warnings ? `⚠️ ${x.warnings}` : "",
        (m.edits || []).length ? `правок ${m.edits.length}` : ""].filter(Boolean).join(" · ");
      return `<div class="item"><span class="n">${mcode(i)}</span>
        <button class="link t" style="text-align:left;color:var(--text)" data-act="modopen" data-i="${i}"><b>${esc(t)}${x && x.qty > 1 ? ` × ${x.qty}` : ""}</b><small>${info}</small></button>
        <span class="macts"><button class="link" data-act="modmove" data-i="${i}" data-d="-1" ${i ? "" : "disabled"} title="Выше">↑</button>
          <button class="link" data-act="modmove" data-i="${i}" data-d="1" ${i < n - 1 ? "" : "disabled"} title="Ниже">↓</button>
          <button class="link" data-act="modcopy" data-i="${i}" title="Копия">⧉</button>
          <button class="link danger" data-act="moddel" data-i="${i}" title="Удалить">✕</button></span></div>`;
    }).join("")}</div>
      ${rowWidths()}
      <div class="btns"><button class="btn ghost" data-act="modadd">+ Добавить модуль</button></div>
      <p class="hint" style="margin:8px 4px">Каждый модуль — отдельное изделие со своими размерами, правками и проверками. Детали всех модулей кроятся вместе: листов меньше, смета и файлы Viyar — на весь заказ. Названия деталей начинаются с кода модуля (М1, М2…).</p>`;
  },
  checks: () => {
    const r = S.r, mine = i => (isOrder() ? (i.module ? (S.p.modules[modIndex(i.module)] || {}).edits || [] : S.p.oedits || []) : S.p.edits || []);
    const acc = i => mine(i).some(e => e.op === "accept" && e.key === i.key); // принято правкой своего модуля (или заказа)
    const list = [...r.issues].filter(i => i.code !== "SIZE_MODE").sort((a, b) => "ewi".indexOf(a.level[0]) - "ewi".indexOf(b.level[0]));
    const mode = r.issues.find(i => i.code === "SIZE_MODE");
    return `${mode ? `<div class="note">${esc(mode.message)}</div>` : ""}
      ${list.length ? `<div class="sec">${list.map(i => `<div class="issue ${i.accepted ? "accepted" : ""}">
        <div class="m"><i>${LVL[i.level]}</i><span>${i.mcode ? `<b>${esc(i.mcode)}</b> ` : ""}${esc(i.message)}</span></div>
        ${i.fix ? `<div class="fix">→ ${esc(i.fix)}</div>` : ""}
        <div class="a">${i.n ? `<button class="link" data-act="modal" data-m="part" data-pid="${esc(i.part)}">деталь №${i.n}</button>` : ""}
          ${i.level === "warn" && !i.accepted && i.code !== "EDIT_SKIPPED" ? `<button class="link" data-act="accept" data-code="${esc(i.code)}" data-key="${i.key}" data-mod="${esc(i.module || "")}">Оставить как есть</button>` : ""}
          ${i.accepted && acc(i) ? `<button class="link" data-act="unaccept" data-key="${i.key}" data-mod="${esc(i.module || "")}">Вернуть замечание</button>` : ""}</div>
      </div>`).join("")}</div>` : `<div class="note ok">Замечаний нет.</div>`}`;
  },
  parts: () => {
    const r = S.r;
    const head = (p, k) => (isOrder() && (k === 0 || r.parts[k - 1].module !== p.module) // заказ: заголовок модуля
      ? `${k ? `</div><div class="sec">` : ""}<div class="row mhead"><b>${esc(p.mcode)}</b>&nbsp;${esc(((r.modules || []).find(m => m.id === p.module) || {}).title || "")}</div>` : "");
    return `<div class="sec">${r.parts.map((p, k) => `${head(p, k)}<button class="item" data-act="modal" data-m="part" data-pid="${esc(p.pid)}">
        <span class="n">${p.n}</span>
        <span class="t"><b>${esc(p.name)}</b>${p.manual.length ? ' <span class="tag on">изменено</span>' : ""}
          <small>${fmt(p.length)}×${fmt(p.width)} готовая · в Viyar ${fmt(p.viyar[0])}×${fmt(p.viyar[1])}</small>
          <small>${esc(p.material)} · кромка ${p.edge_text.map(esc).join(" / ")}${p.grain ? " · текстура" : ""}</small>
          ${p.processing ? `<small>${esc(p.processing)}</small>` : ""}</span>
        <span class="r">×${p.qty}</span></button>`).join("")}</div>
      ${r.removed.length ? `<p class="hint" style="margin:0 4px 10px">Удалено: ${r.removed.map(esc).join(", ")}</p>` : ""}
      <div class="btns two"><button class="btn ghost" data-act="modal" data-m="add">+ Добавить деталь</button>
        <button class="btn ghost" data-act="modal" data-m="mass">Править несколько сразу</button></div>`;
  },
  view: () => { // 3D: сцену считает движок (scene.py), рисует view3d.js в #v3; холст ставит render()
    const sc = S.r.scene || { error: "нет сцены" }, st = V3.st;
    if (sc.error || V3.failed) return `<div class="note warn">${esc(sc.error ? `3D-вид не построился (${sc.error}). На расчёт и файлы это не влияет.` : V3.failed)}</div>`;
    if (!sc.units.length && !sc.loose) return `<div class="note">Деталей нет — показывать нечего.</div>`;
    V3.enter(S.p.id);
    V3.plain(false, false);
    const seg = (act, list, cur) => `<div class="seg">${list.map(([v, t]) => `<button data-act="${act}" data-v="${v}" class="${cur === v ? "on" : ""}">${t}</button>`).join("")}</div>`;
    const moves = sc.units.some(u => u.groups.length), asm = sc.units.length > 0;
    return `<div id="v3" class="v3"><div id="v3info">${v3Info()}</div></div>
      <div class="sec v3bar">
        ${asm ? `<div class="seg">${moves ? `<button data-act="v3open" id="v3open">${V3.opened ? "Закрыть всё" : "Открыть всё"}</button>` : ""}<button data-act="v3explode" class="${st.explode ? "on" : ""}">Разобрать</button><button data-act="v3dims" class="${st.dims ? "on" : ""}">Размеры</button></div>` : ""}
        ${moves ? `<div class="v3row"><span class="hint">Фасады</span>${seg("v3fronts", [["on", "есть"], ["glass", "прозрачные"], ["off", "убрать"]], st.fronts)}</div>` : ""}
        <div class="v3row"><span class="hint">Вид</span>${seg("v3view", [["all", "общий"], ["front", "спереди"], ["side", "сбоку"], ["top", "сверху"]], st.view)}</div>
      </div>
      <p class="hint" style="margin:0 6px 10px">Крутите пальцем, двумя — ближе и в сторону. Нажмите на дверь или ящик — откроется, на любую деталь — её размеры и правка.
      ${sc.loose && asm ? "Рядом с изделием — детали «без места»: добавлены вручную или лишние, где они стоят, программа не знает." : ""}
      ${sc.more ? `Показаны не все изделия: ещё ${sc.more}.` : ""}
      Высота полок, сторона петель, ручки и ножки — условно; цвет — примерно, по названию декора.${isOrder() ? " Высота верхнего ряда — тоже условно." : ""}</p>`;
  },

  cut: () => { // карта раскроя: по материалу, одинаковые листы — одной картой; нажатие на деталь — её правка
    const r = S.r, z = S.cutZoom ? 2.5 : 1, wpx = (Math.min(innerWidth, 560) - 44) * z; // «Крупнее» — шире экрана, листается вбок
    if (!r.sheets.some(s => s.maps.length)) return `<div class="note">Нет листов для карты раскроя${r.sheets.some(s => s.unplaced.length) ? ": ни одна деталь не ложится на лист" : ""}.</div>`;
    return `<div class="btns" style="margin:0 0 8px"><button class="btn ghost" data-act="cutzoom">${S.cutZoom ? "Обычный размер" : "Крупнее — мелкие детали"}</button></div>` + r.sheets.map(s => {
      const k = wpx / s.size[0];
      return `<h2>${esc(s.material)}</h2>
        <p class="hint" style="margin:0 4px 8px">${s.sheets} ${plural(s.sheets, "лист", "листа", "листов")} · заполнение ${Math.round(s.fill * 100)} % · лист ${fmt(s.size[0])}×${fmt(s.size[1])}, обпил ${fmt(s.trim[0])}, пропил ${fmt(s.kerf)}${s.grain ? " · текстура вдоль длины листа" : ""}</p>
        ${s.unplaced.length ? `<div class="note error">Не ложится на лист и не показано на карте: ${(s.lost || []).map(x => `${x.n != null ? `№${x.n} ` : ""}${esc(x.name)}${x.size ? ` ${fmt(x.size[0])}×${fmt(x.size[1])}` : ""}${x.count > 1 ? ` ×${x.count}` : ""}`).join(", ")}</div>` : ""}
        ${cutMaps(s).map(mp => `<div class="sec cutmap"><div class="cuthead"><b>${mp.label}</b><span class="hint">заполнение ${Math.round(mp.fill * 100)} %</span></div>
          <div class="cutwrap"><svg viewBox="0 0 ${s.size[0]} ${s.size[1]}" width="${S.cutZoom ? `${Math.round(wpx)}px` : "100%"}" role="img" aria-label="Карта раскроя: ${esc(mp.label)}">${sceneSVG(cutScene(s, mp, k), k)}</svg></div>
          <div class="legend">${cutLegend(mp).map(x => `<span><b>${x.n ?? "—"}</b> ${esc(x.name)} ${x.size}${x.c > 1 ? ` ×${x.c}` : ""}${x.layers > 1 ? " (слой)" : ""}</span>`).join("")}</div></div>`).join("")}`;
    }).join("") + `<div class="btns"><button class="btn ghost" data-act="cutpdf" ${S.busy ? "disabled" : ""}>Скачать карту раскроя (PDF)</button></div>
      <p class="hint" style="margin:8px 4px">${CUT_NOTE} Нажмите на деталь — откроется её правка. Viyar кроит своей программой: их карта может отличаться.</p>`;
  },
  money: () => {
    const r = S.r, est = r.estimate;
    const pr = merge(S.master.prices, S.p.prices);
    const line = name => est && est.lines.find(l => l.name === name);
    const sum = l => (l ? `${money(l.sum)}` : "—");
    const byPos = Object.fromEntries(choices().map(c => [c.position, c]));
    return `
      <div class="sec"><div class="row col"><div class="lbl">Уровень фурнитуры</div>
        <div class="seg">${LEVEL_RU.map(([v, tt]) => `<button data-act="level" data-v="${v}" class="${(S.p.level || "") === v ? "on" : ""}">${tt}</button>`).join("")}</div></div></div>
      <h2>Плита</h2><div class="sec">${r.sheets.map(s => {
        const l = line(`${s.material}, листов`);
        return `<div class="item"><span class="t">${esc(s.material)}<small>${s.sheets} л. · заполнение ${Math.round(s.fill * 100)} %${s.unplaced.length ? ` · не легло: ${s.unplaced.map(esc).join(", ")}` : ""}</small></span>
          <input class="inp" style="width:90px" data-sheet="${esc(s.material)}" inputmode="decimal" value="${esc((pr.sheets || {})[s.material] ?? "")}" placeholder="цена">
          <span class="r num" style="min-width:76px">${sum(l)}</span></div>`;
      }).join("")}</div>
      <h2>Кромка</h2><div class="sec">${r.edges.map(e => {
        const l = line(`Кромка ${String(e.t)} мм ${e.decor}, м`) || (est && est.lines.find(x => x.name.startsWith(`Кромка ${String(e.t).replace(/\.0$/, "")} мм ${e.decor}`)));
        return `<div class="item"><span class="t">${esc(e.label)}<small>${fmt(e.m)} м с запасом</small></span>
          <input class="inp" style="width:90px" data-edgep="${esc(String(e.t))}" inputmode="decimal" value="${esc((pr.edge || {})[String(e.t)] ?? "")}" placeholder="за м">
          <span class="r num" style="min-width:76px">${sum(l)}</span></div>`;
      }).join("") || `<div class="row hint">Без кромки.</div>`}</div>
      <h2>Фурнитура</h2><div class="sec">${r.fittings.map(f => {
        const l = line(f.name), c = f.position && byPos[f.position];
        return `<div class="item"><span class="t">${c ? `<button class="link" style="text-align:left" data-act="modal" data-m="opt" data-pos="${esc(f.position)}">${esc(f.name)}</button>` : esc(f.name)}
          <button class="link small" style="display:block;text-align:left" data-act="modal" data-m="fitprice" data-pos="${esc(f.name)}">${l ? `${money(l.price)} грн` : "нет цены"}${((S.master.prices || {}).fittings || {})[f.name] != null ? " · своя" : ""} ✎</button></span>
          <input class="inp" style="width:64px" data-fit="${esc(f.name)}" inputmode="numeric" value="${f.qty}">
          <span class="r num" style="min-width:76px">${sum(l)}</span></div>`;
      }).join("") || `<div class="row hint">Без фурнитуры.</div>`}</div>
      <div class="btns"><button class="btn ghost" data-act="modal" data-m="fitadd">+ Фурнитура</button>
        <button class="btn ghost" data-act="spage" data-v="hard">Крепёж: к какой детали и сколько саморезов</button></div>
      ${est ? `<div class="sec"><div class="total"><span>Итого</span><span class="num">${money(est.total)} грн</span></div>
        ${est.missing.length ? `<div class="row"><span class="hint">Без цены, не вошло в итог: ${est.missing.map(esc).join(", ")}</span></div>` : ""}</div>` : ""}`;
  },
  files: () => {
    const r = S.r, o = S.out;
    return `
      ${r.blocked ? `<div class="note error">Есть ошибки ⛔ — файлы для Viyar не создаются, пока их не исправить (вкладка «Проверки»).</div>` : ""}
      <div class="btns">
        <button class="btn" data-act="file" data-k="viyar" ${r.blocked || S.busy ? "disabled" : ""}>Файлы импорта Viyar (CSV)</button>
        <div class="btns two"><button class="btn ghost" data-act="file" data-k="xlsx" ${S.busy ? "disabled" : ""}>Таблица XLSX</button>
        <button class="btn ghost" data-act="file" data-k="csv" ${S.busy ? "disabled" : ""}>Таблица CSV</button></div>
        <button class="btn ghost" data-act="cutpdf" ${S.busy || !S.r.sheets.some(s => s.maps.length) ? "disabled" : ""}>Карта раскроя (PDF)</button>
      </div>
      <p class="hint" style="margin:8px 4px">В Viyar: «Деталі → Імпорт з текстового файлу», по файлу на материал. Расчёт и заказ запускаете сами.</p>
      ${o && o.todo && o.todo.length ? `<h2>Ввести в Viyar руками</h2><div class="sec"><ul class="todo">${o.todo.map(t => `<li>${esc(t)}</li>`).join("")}</ul>
        <div class="row"><button class="btn small ghost" data-act="copytodo">Скопировать список</button></div></div>` : ""}
      <h2>Карточка</h2><div class="sec"><div class="row col"><pre style="white-space:pre-wrap;margin:0;font:13px/1.45 inherit">${esc(r.card)}</pre>
        <button class="btn small ghost" data-act="copycard">Скопировать</button></div></div>`;
  },
  edits: () => {
    if (isOrder()) return orderEdits();
    const es = S.p.edits || [];
    const name = pid => { const p = S.r && S.r.ok && S.r.parts.find(x => x.pid === pid); return p ? `№${p.n} ${p.name}` : pid; };
    const who = e => e.id ? name(e.id) : e.part ? name(e.part) : e.group ? `группа «${e.group}»` : e.all ? "все детали" : "";
    const rest = e => Object.entries(e).filter(([k]) => !["op", "id", "part", "group", "all", "key"].includes(k))
      .map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : v}`).join(", ");
    return es.length ? `<div class="sec">${es.map((e, i) => `<div class="item"><span class="n">${i + 1}</span>
        <span class="t"><b>${OPS_RU[e.op] || e.op}</b>${who(e) ? ` · ${esc(who(e))}` : ""}<small>${esc(rest(e))}</small></span>
        <button class="x" data-act="undo" data-i="${i}" title="Отменить">✕</button></div>`).join("")}</div>
      <p class="hint" style="margin:0 4px">Правки хранятся списком и применяются заново при каждом пересчёте: размеры изделия можно менять — правки не потеряются.</p>`
      : `<p class="sub">Правок нет. Нажмите на деталь во вкладке «Детали», чтобы поменять в ней что угодно.</p>`;
  },
};

// ---------- окна ----------
const sel = (k, opts, t = "str", cur) => `<select class="inp" data-k="${k}" data-t="${t}">${opts.map(([v, x]) => `<option value="${esc(v)}" ${cur != null && String(cur) === String(v) ? "selected" : ""}>${esc(x)}</option>`).join("")}</select>`;
const fld = (k, label, t = "num", ph = "", val) => `<label>${label}<input class="inp" data-k="${k}" data-t="${t}" ${t === "num" || t === "int" ? 'inputmode="decimal"' : ""} placeholder="${esc(ph)}" value="${esc(val ?? "")}"></label>`;
const opform = (op, title, body, btn = "Применить", open = false) => `<details class="sec" ${open ? "open" : ""}><summary>${title}</summary>
  <div class="opform" data-op="${op}">${body}<div style="margin-top:10px"><button class="btn small" data-act="apply">${btn}</button></div></div></details>`;
const EDGE_OPTS = [["", "—"], ["нет", "нет"], ["0.4", "0,4"], ["0.8", "0,8"], ["1", "1"], ["2", "2"]];

// чертёж детали: как у Viyar — длина по горизонтали, Д1 сверху (В), Д2 снизу (Н), Ш1 слева (Л), Ш2 справа (П)
function partSVG(p) {
  const L = +p.length, W = +p.width, g = p.geo || { grooves: [], corners: {}, bevels: {} };
  if (!(L > 0 && W > 0)) return "";
  const PW = 300, m = 30, sx = PW / L;
  const raw = W * sx, PH = Math.max(40, Math.min(240, raw)), sy = PH / W, exact = Math.abs(PH - raw) < 0.5;
  const X = v => +(m + v * sx).toFixed(1), Y = v => +(m + v * sy).toFixed(1);
  const cs = { TL: g.corners["Д1Ш1"], TR: g.corners["Д1Ш2"], BR: g.corners["Д2Ш2"], BL: g.corners["Д2Ш1"] };
  const dx = k => (k && k.kind !== "none" ? (k.kind === "radius" ? k.r : k.x) : 0);
  const dy = k => (k && k.kind !== "none" ? (k.kind === "radius" ? k.r : k.y) : 0);
  // по часовой: A — где приходим к углу, B — где уходим, C — вершина
  const pt = {
    TL: { A: [0, dy(cs.TL)], B: [dx(cs.TL), 0], C: [0, 0] }, TR: { A: [L - dx(cs.TR), 0], B: [L, dy(cs.TR)], C: [L, 0] },
    BR: { A: [L, W - dy(cs.BR)], B: [L - dx(cs.BR), W], C: [L, W] }, BL: { A: [dx(cs.BL), W], B: [0, W - dy(cs.BL)], C: [0, W] },
  };
  const P = ([x, y]) => `${X(x)} ${Y(y)}`;
  const toward = (from, to, r) => { const vx = to[0] - from[0], vy = to[1] - from[1], n = Math.hypot(vx, vy) || 1, k = Math.min(r, n) / n; return [from[0] + vx * k, from[1] + vy * k]; };
  // контур обработки угла от A до B: части (для кромки заріза по сторонам X/Y) — [путь, горизонтальная ли]
  const cornerParts = k => {
    const c = cs[k], { A, B, C } = pt[k];
    if (!c || c.kind === "none") return [];
    if (c.kind === "radius") return [[` A ${(c.r * sx).toFixed(1)} ${(c.r * sy).toFixed(1)} 0 0 1 ${P(B)}`, null]];
    if (c.kind === "notch") {
      const I = [A[0] + B[0] - C[0], A[1] + B[1] - C[1]], r = !c.square && c.r > 0 ? c.r : 0;
      const hz = (a, b) => Math.abs(a[1] - b[1]) < 1e-6; // горизонтальный отрезок (размеры бывают дробные)
      if (!r) return [[` L ${P(I)}`, hz(A, I)], [` L ${P(B)}`, hz(I, B)]];
      // внутренний радиус — вогнутая дуга; делим её пополам (по 45°): половина — к каждой стороне, как edge_runs движка
      const p1 = toward(I, A, r), p2 = toward(I, B, r), O = [p1[0] + p2[0] - I[0], p1[1] + p2[1] - I[1]];
      const mid = [O[0] + (I[0] - O[0]) / Math.SQRT2, O[1] + (I[1] - O[1]) / Math.SQRT2], R = `${(r * sx).toFixed(1)} ${(r * sy).toFixed(1)}`;
      return [[` L ${P(p1)} A ${R} 0 0 0 ${P(mid)}`, hz(A, I)], [` A ${R} 0 0 0 ${P(p2)} L ${P(B)}`, hz(I, B)]];
    }
    return [[` L ${P(B)}`, null]]; // срез угла
  };
  const corner = k => cornerParts(k).map(x => x[0]).join("");
  const cornerEdges = Object.keys(cs).map(k => { // кромка по контуру обработки угла
    const c = cs[k];
    if (!c || c.kind === "none" || !(+c.edge > 0)) return "";
    const parts = cornerParts(k), w = +c.edge >= 2 ? 4 : +c.edge >= 1 ? 3 : 2;
    const pick = c.kind === "notch" && c.edge_side === "x" ? [parts[0][1] ? 0 : 1] : c.kind === "notch" && c.edge_side === "y" ? [parts[0][1] ? 1 : 0] : parts.map((_, i) => i);
    let start = pt[k].A, out = "";
    parts.forEach(([d], i) => {
      if (pick.includes(i)) out += `<path d="M ${P(start)}${d}" fill="none" stroke="var(--btn)" stroke-width="${w}" stroke-linecap="round"/>`;
      const m2 = d.trim().split(/\s+/); start = [(+m2[m2.length - 2] - m) / sx, (+m2[m2.length - 1] - m) / sy];
    });
    return out;
  }).join("");
  const d = `M ${P(pt.TL.B)} L ${P(pt.TR.A)}${corner("TR")} L ${P(pt.BR.A)}${corner("BR")} L ${P(pt.BL.A)}${corner("BL")} L ${P(pt.TL.A)}${corner("TL")} Z`;
  const sides = { Д1: [pt.TL.B, pt.TR.A], Ш2: [pt.TR.B, pt.BR.A], Д2: [pt.BR.B, pt.BL.A], Ш1: [pt.BL.B, pt.TL.A] };
  const idx = { Д1: 0, Д2: 1, Ш1: 2, Ш2: 3 };
  const lines = Object.entries(sides).map(([s, [a, b]]) => {
    const t = +p.edges[idx[s]] || 0, bev = g.bevels[s];
    return (t ? `<line x1="${X(a[0])}" y1="${Y(a[1])}" x2="${X(b[0])}" y2="${Y(b[1])}" stroke="var(--btn)" stroke-width="${t >= 2 ? 4 : t >= 1 ? 3 : 2}" stroke-linecap="round"/>` : "")
      + (bev ? `<line x1="${X(a[0])}" y1="${Y(a[1])}" x2="${X(b[0])}" y2="${Y(b[1])}" stroke="var(--warn)" stroke-width="2" stroke-dasharray="5 3"/>` : "");
  }).join("");
  // контур плиты многоугольником (радиус — хордой): номер паза — посередине самого длинного видимого участка
  const poly = ["TL", "TR", "BR", "BL"].flatMap(k => {
    const c = cs[k], { A, B, C } = pt[k];
    if (!c || c.kind === "none") return [C];
    return c.kind === "notch" ? [A, [A[0] + B[0] - C[0], A[1] + B[1] - C[1]], B] : [A, B];
  });
  const inside = (x, y) => { let r = false; for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) { const [xi, yi] = poly[i], [xj, yj] = poly[j]; if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) r = !r; } return r; };
  const shown = (a, b, at) => { // отрезок a→b (мм) по оси паза; at(t) → точка; null — паз целиком в вырезе
    const N = 120; let best = null, run = null;
    for (let i = 0; i <= N; i++) {
      const v = a + (b - a) * i / N, ok = inside(...at(v));
      if (ok) run = run ? [run[0], v] : [v, v];
      if ((!ok || i === N) && run) { if (!best || run[1] - run[0] > best[1] - best[0]) best = run; run = null; }
    }
    return best && (best[0] + best[1]) / 2;
  };
  const gq = g.grooves.map(q => {
    const len = q.length == null ? null : +q.length;
    let x0, y0, w, h;
    // отступ и начало — от края плиты без кромки (как у Viyar), чертёж — по готовому размеру: плюс кромка торца
    const e = s => +p.edges[{ Д1: 0, Д2: 1, Ш1: 2, Ш2: 3 }[s]] || 0;
    if (q.along === "Д") { y0 = q.ref === "Д1" ? e("Д1") + q.offset : W - e("Д2") - q.offset - q.width; h = q.width; x0 = e("Ш1") + (len == null ? 0 : q.start); w = len == null ? L - e("Ш1") - e("Ш2") : len; }
    else { x0 = q.ref === "Ш1" ? e("Ш1") + q.offset : L - e("Ш2") - q.offset - q.width; w = q.width; y0 = e("Д1") + (len == null ? 0 : q.start); h = len == null ? W - e("Д1") - e("Д2") : len; }
    const rw = Math.max(1.5, w * sx), rh = Math.max(1.5, h * sy);
    const back = q.face === "тыл";
    const cx = x0 + w / 2, cy = y0 + h / 2;
    const v = q.along === "Д" ? shown(x0, x0 + w, t => [t, cy]) : shown(y0, y0 + h, t => [cx, t]);
    const lx = q.along === "Д" ? X(v) : X(x0) + rw / 2, ly = q.along === "Д" ? Y(y0) + rh / 2 : Y(v);
    return [`<rect x="${X(x0)}" y="${Y(y0)}" width="${rw.toFixed(1)}" height="${rh.toFixed(1)}" fill="${back ? "none" : "var(--hint)"}" fill-opacity="0.55" stroke="var(--hint)" stroke-width="1" ${back ? 'stroke-dasharray="3 2"' : ""}/>`,
      v == null ? "" : `<text x="${(lx + 3).toFixed(1)}" y="${(ly - 3).toFixed(1)}" font-size="9" fill="var(--hint)">${q.n}</text>`];
  });
  // паз рисуется только по плите (через заріз — не по пустому месту), номер — поверх, не обрезается
  const grooves = gq.map(x => x[0]).join(""), gnums = gq.map(x => x[1]).join("");
  const lab = (s, x, y, anchor, rot = "") => {
    const t = p.edge_text[idx[s]], bev = g.bevels[s];
    return `<text x="${x}" y="${y}" font-size="10" fill="var(--hint)" text-anchor="${anchor}" ${rot}>${s} · ${esc(t)}${bev ? ` · скос ${bev.angle}°` : ""}</text>`;
  };
  const H = PH + 2 * m;
  return `<div class="draw"><svg viewBox="0 0 ${PW + 2 * m} ${H.toFixed(0)}" width="100%" role="img" aria-label="Чертёж детали">
    <clipPath id="pclip"><path d="${d}"/></clipPath>
    <path d="${d}" fill="var(--btn)" fill-opacity="0.07" stroke="var(--text)" stroke-width="1"/><g clip-path="url(#pclip)">${grooves}</g>${lines}${cornerEdges}${gnums}
    ${lab("Д1", m + PW / 2, m - 8, "middle")}${lab("Д2", m + PW / 2, m + PH + 16, "middle")}
    ${lab("Ш1", m - 8, m + PH / 2, "middle", `transform="rotate(-90 ${m - 8} ${m + PH / 2})"`)}${lab("Ш2", m + PW + 12, m + PH / 2, "middle", `transform="rotate(90 ${m + PW + 12} ${m + PH / 2})"`)}
  </svg><div class="hint">${fmt(L)} × ${fmt(W)} мм готовая${exact ? "" : " · высота не в масштабе"}${p.grain ? " · текстура вдоль длины" : ""}${g.grooves.length ? " · пазы — серым, с тыла — пунктиром" : ""}${Object.keys(g.bevels).length ? " · скос — пунктиром" : ""}</div></div>`;
}

// ---------- карта раскроя ----------
// одна сцена — и для экрана (SVG), и для PDF (canvas): координаты в мм листа, толщины линий и шрифт — в пикселях (k — пикселей на мм)
const CUT_FONT = "-apple-system, system-ui, 'Segoe UI', Roboto, sans-serif";
const plural = (n, a, b, c) => (n % 10 === 1 && n % 100 !== 11 ? a : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? b : c);
function cutScene(s, mp, k, font = [7, 14]) { // font — шрифт номера от и до, px
  const [L, H] = s.size, ox = s.trim[0] + s.kerf, oy = s.trim[2] + s.kerf;
  const out = [{ t: "rect", x: 0, y: 0, w: L, h: H, fill: "#e9ecef", stroke: "#adb5bd", sw: 1 },
    { t: "rect", x: ox, y: oy, w: s.usable[0], h: s.usable[1], fill: "#f8f9fa", stroke: "#ced4da", sw: 1, dash: true }];
  for (const p of mp.parts) {
    const x = ox + p.x, y = oy + p.y, wp = p.w * k, hp = p.h * k;
    out.push({ t: "rect", x, y, w: p.w, h: p.h, fill: p.layers > 1 ? "#fff9db" : "#fff", stroke: "#495057", sw: 1, pid: p.pid });
    p.edges.forEach((e, i) => { // кромка — линия внутри детали по её стороне: толстая — от 1,5 мм
      if (!(e > 0)) return;
      const across = i % 2 ? wp : hp; // на узкой детали линия остаётся у своей стороны, до четверти поперёк
      const thick = Math.min(3, across / 3), sw = e >= 1.5 ? thick : thick / 2; // 2 мм вдвое толще и на узкой
      const d = Math.min(sw / 2 + 1.5, across / 4) / k;
      const [x1, y1, x2, y2] = [[x, y + d, x + p.w, y + d], [x + p.w - d, y, x + p.w - d, y + p.h],
        [x, y + p.h - d, x + p.w, y + p.h - d], [x + d, y, x + d, y + p.h]][i];
      out.push({ t: "line", x1, y1, x2, y2, stroke: "#e8590c", sw });
    });
    if (p.n == null) continue;
    const dims = `${fmt(p.w)}×${fmt(p.h)}`;
    const fit = (a, b) => { // a — вдоль надписи, b — поперёк, px: номер и размер, только номер или ничего
      const size = Math.max(font[0], Math.min(font[1], b / 2.4, a / 2.2));
      const two = b >= size * 2.6 && a >= size * 0.8 * 0.56 * dims.length + 6;
      return two || (b >= size * 1.15 && a >= size * (0.62 * String(p.n).length + 0.3)) ? { size, two } : null;
    };
    let f = fit(wp, hp), vert = false;
    if (hp > wp && !(f && f.two)) { const g = fit(hp, wp); if (g && (!f || g.two)) [f, vert] = [g, true]; } // узкая высокая — снизу вверх
    if (!f) continue; // не влезает даже номер: он в легенде, нажатие откроет деталь
    const { size, two } = f, cx = x + p.w / 2, cy = y + p.h / 2, at = off => (vert ? [cx + off / k, cy] : [cx, cy + off / k]);
    const [nx, ny] = at(two ? -0.1 * size : 0.36 * size);
    out.push({ t: "text", x: nx, y: ny, s: String(p.n), size, bold: true, fill: "#212529", vert });
    if (two) { const [dx, dy] = at(0.95 * size); out.push({ t: "text", x: dx, y: dy, s: dims, size: size * 0.8, fill: "#495057", vert }); }
  }
  return out;
}
function sceneSVG(sc, k) {
  const n = v => +v.toFixed(1);
  return sc.map(o => o.t === "rect"
    ? `<rect x="${n(o.x)}" y="${n(o.y)}" width="${n(o.w)}" height="${n(o.h)}" fill="${o.fill}" stroke="${o.stroke}" stroke-width="${n(o.sw / k)}"${o.dash ? ` stroke-dasharray="${n(6 / k)} ${n(4 / k)}"` : ""}${o.pid ? ` data-act="modal" data-m="part" data-pid="${esc(o.pid)}" style="cursor:pointer"` : ""}/>`
    : o.t === "line"
      ? `<line x1="${n(o.x1)}" y1="${n(o.y1)}" x2="${n(o.x2)}" y2="${n(o.y2)}" stroke="${o.stroke}" stroke-width="${n(o.sw / k)}" pointer-events="none"/>`
      : `<text x="${n(o.x)}" y="${n(o.y)}" font-size="${n(o.size / k)}" text-anchor="middle"${o.bold ? ' font-weight="700"' : ""}${o.vert ? ` transform="rotate(-90 ${n(o.x)} ${n(o.y)})"` : ""} fill="${o.fill}" pointer-events="none">${esc(o.s)}</text>`).join("");
}
function sceneCanvas(ctx, sc, ox, oy, k) {
  for (const o of sc) {
    if (o.t === "rect") {
      ctx.fillStyle = o.fill; ctx.fillRect(ox + o.x * k, oy + o.y * k, o.w * k, o.h * k);
      ctx.setLineDash(o.dash ? [6, 4] : []); ctx.lineWidth = o.sw; ctx.strokeStyle = o.stroke;
      ctx.strokeRect(ox + o.x * k, oy + o.y * k, o.w * k, o.h * k); ctx.setLineDash([]);
    } else if (o.t === "line") {
      ctx.lineWidth = o.sw; ctx.strokeStyle = o.stroke; ctx.beginPath();
      ctx.moveTo(ox + o.x1 * k, oy + o.y1 * k); ctx.lineTo(ox + o.x2 * k, oy + o.y2 * k); ctx.stroke();
    } else {
      ctx.font = `${o.bold ? "700 " : ""}${o.size}px ${CUT_FONT}`; ctx.fillStyle = o.fill; ctx.textAlign = "center";
      ctx.save(); ctx.translate(ox + o.x * k, oy + o.y * k); if (o.vert) ctx.rotate(-Math.PI / 2);
      ctx.fillText(o.s, 0, 0); ctx.restore();
    }
  }
}
function cutMaps(s) { // одинаковые листы — одна карта: «Листы 2–3 из 3»
  let i = 1;
  return s.maps.map(mp => {
    const a = i; i += mp.count;
    return { ...mp, label: mp.count > 1 ? `Листы ${a}–${a + mp.count - 1} из ${s.sheets} · ${mp.count} одинаковых` : `Лист ${a} из ${s.sheets}` };
  });
}
function cutLegend(mp, parts = S.r.parts) { // какие детали на этой карте и сколько штук
  const by = new Map();
  for (const p of mp.parts) {
    const x = by.get(p.n);
    if (x) x.c++;
    else by.set(p.n, { n: p.n, c: 1, size: `${fmt(p.rot ? p.h : p.w)}×${fmt(p.rot ? p.w : p.h)}`, layers: p.layers,
      name: ((parts || []).find(q => q.n === p.n) || {}).name || "" });
  }
  return [...by.values()].sort((a, b) => (a.n ?? 1e9) - (b.n ?? 1e9));
}
const CUT_NOTE = "Размеры — заготовки: пильный размер плюс фугование под кромку. Оранжевая линия — кромка (толстая — 2 мм). Резы сквозные, как на форматно-раскроечном станке.";
function cutPDF(r) { // по странице A4 (альбом) на карту: рисунок canvas → JPEG → PDF; длинная легенда — на следующих
  const PW = 1754, PH = 1240, M = 56, FS = 20, LH = 27, aw = PW - 2 * M;
  const maps = r.sheets.flatMap(s => cutMaps(s).map(mp => [s, mp]));
  if (!maps.length) throw new Error("нет ни одного листа — карту раскроя не из чего строить");
  // не легли на лист: по детали — номер, название, пильный размер, штуки, под заголовком материала; число — на каждой странице
  const lost = r.sheets.flatMap(s => ((s.lost || []).length ? [{ head: s.material }, ...s.lost.map(x => ({ ...x,
    tail: ` — ${x.size ? `${fmt(x.size[0])}×${fmt(x.size[1])}` : "?"}${x.count > 1 ? ` × ${x.count}` : ""}` }))] : []));
  const lostN = lost.reduce((a, x) => a + (x.count || 0), 0), lostLine = lost.filter(x => !x.head).map(x => `${x.n ?? ""} ${x.name}${x.tail}`.trim()).join(", ");
  const top = M + 146 + (lostN ? 34 : 0), room = PH - top - M;
  const rows1 = Math.floor((room / 2 - 40) / LH), rowsN = Math.floor(room / LH); // карте — не меньше половины места
  const kFor = (s, rows) => Math.min(aw / s.size[0], (room - rows * LH - (rows ? 40 : 0)) / s.size[1]);
  const plan = [];
  for (const [s, mp] of maps) {
    const leg = cutLegend(mp, r.parts), cols = leg.length > 3 * rows1 ? 4 : 3, k = kFor(s, Math.ceil(leg.length / cols));
    const need = mp.parts.filter(p => p.n != null).length;
    if (leg.length <= 4 * rows1 && cutScene(s, mp, k, [9, 28]).filter(o => o.t === "text" && o.bold).length >= need) {
      plan.push({ s, mp, leg, cols }); continue;
    }
    plan.push({ s, mp, leg: [], cols: 4 }); // легенда длинная или рядом с ней теряются номера: карта — на всю страницу, легенда — следом
    for (let i = 0; i < leg.length; i += 4 * rowsN) plan.push({ s, mp, leg: leg.slice(i, i + 4 * rowsN), cols: 4, more: true });
  }
  const lostPages = []; // полный список того, что не легло, — если в строку не влез
  for (let i = 0; i < lost.length; i += 2 * rowsN) lostPages.push(lost.slice(i, i + 2 * rowsN));
  const cut = (ctx, t, w) => { if (ctx.measureText(t).width <= w) return t; while (t.length > 1 && ctx.measureText(t + "…").width > w) t = t.slice(0, -1); return t + "…"; };
  let full = true; // список «не легли» влез в строку
  { const ctx = document.createElement("canvas").getContext("2d"); ctx.font = `700 21px ${CUT_FONT}`;
    full = ctx.measureText(`Раскрой неполный — ${lostN} дет. не ложатся на лист и не показаны: ${lostLine}`).width <= aw; }
  const total = plan.length + (full ? 0 : lostPages.length);
  const pages = plan.map(({ s, mp, leg, cols, more }, pi) => {
    const c = document.createElement("canvas"); c.width = PW; c.height = PH;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, PW, PH);
    ctx.textAlign = "left"; ctx.fillStyle = "#212529"; ctx.font = `700 30px ${CUT_FONT}`;
    ctx.fillText(cut(ctx, `${r.title}${r.qty > 1 ? ` × ${r.qty}` : ""}`, aw - 200), M, M + 24);
    ctx.font = `24px ${CUT_FONT}`;
    const lab = ` · ${mp.label}${more ? " · легенда, продолжение" : ` · заполнение ${Math.round(mp.fill * 100)} %`}`;
    ctx.fillText(cut(ctx, s.material, aw - ctx.measureText(lab).width) + lab, M, M + 62); // длинное название материала — сокращается
    ctx.fillStyle = "#6c757d"; ctx.font = `19px ${CUT_FONT}`;
    ctx.fillText(`Лист ${fmt(s.size[0])}×${fmt(s.size[1])} мм, обпил ${fmt(s.trim[0])}, пропил ${fmt(s.kerf)}${s.grain ? ", текстура вдоль длины листа" : ""}.`, M, M + 94);
    ctx.fillText(cut(ctx, CUT_NOTE, aw), M, M + 120);
    ctx.textAlign = "right"; ctx.fillText(`стр. ${pi + 1} из ${total}`, PW - M, M + 24);
    if (lostN) {
      ctx.textAlign = "left"; ctx.fillStyle = "#c92a2a"; ctx.font = `700 21px ${CUT_FONT}`;
      ctx.fillText(full ? `Раскрой неполный — ${lostN} дет. не ложатся на лист и не показаны: ${lostLine}`
        : `Раскрой неполный — ${lostN} дет. не ложатся на лист и не показаны, список — на стр. ${plan.length + 1}`, M, M + 152);
    }
    const rows = Math.ceil(leg.length / cols);
    let y0 = top + 4;
    if (!more) {
      const k = kFor(s, rows);
      sceneCanvas(ctx, cutScene(s, mp, k, [9, 28]), M, top, k);
      y0 = top + s.size[1] * k + 40;
    }
    const cw = aw / cols;
    ctx.textAlign = "left"; ctx.fillStyle = "#212529";
    leg.forEach((x, i) => { // размер, штуки и сшивка — целиком, сокращается только название
      const cx = M + Math.floor(i / rows) * cw, cy = y0 + (i % rows) * LH;
      const tail = ` — ${x.size}${x.c > 1 ? ` × ${x.c}` : ""}${x.layers > 1 ? " (слой сшивки)" : ""}`;
      ctx.font = `700 ${FS}px ${CUT_FONT}`; ctx.fillText(String(x.n ?? "—"), cx, cy);
      ctx.font = `${FS}px ${CUT_FONT}`;
      const name = cut(ctx, x.name, Math.max(cw - FS * 3.2 - ctx.measureText(tail).width, FS * 2));
      ctx.fillText(name + tail, cx + FS * 2.3, cy);
    });
    return { data: Uint8Array.from(atob(c.toDataURL("image/jpeg", 0.92).split(",")[1]), ch => ch.charCodeAt(0)), w: PW, h: PH };
  });
  if (!full) lostPages.forEach((list, li) => {
    const c = document.createElement("canvas"); c.width = PW; c.height = PH;
    const ctx = c.getContext("2d"), rows = Math.ceil(list.length / 2), cw = aw / 2;
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, PW, PH);
    ctx.textAlign = "left"; ctx.fillStyle = "#c92a2a"; ctx.font = `700 30px ${CUT_FONT}`;
    ctx.fillText(`Не ложатся на лист и не показаны на карте: ${lostN} дет.${li ? " (продолжение)" : ""}`, M, M + 24);
    ctx.fillStyle = "#6c757d"; ctx.font = `19px ${CUT_FONT}`; ctx.textAlign = "right";
    ctx.fillText(`стр. ${plan.length + li + 1} из ${total}`, PW - M, M + 24);
    ctx.textAlign = "left"; ctx.fillStyle = "#212529"; ctx.font = `${FS}px ${CUT_FONT}`;
    list.forEach((x, i) => { // материал — заголовком; размер и штуки — целиком, сокращается только название
      const cx = M + Math.floor(i / rows) * cw, cy = top + 4 + (i % rows) * LH;
      ctx.font = `700 ${FS}px ${CUT_FONT}`;
      if (x.head) { ctx.fillStyle = "#c92a2a"; ctx.fillText(cut(ctx, x.head, cw - FS), cx, cy); ctx.fillStyle = "#212529"; return; }
      ctx.fillText(String(x.n ?? "—"), cx, cy);
      ctx.font = `${FS}px ${CUT_FONT}`;
      ctx.fillText(cut(ctx, x.name, Math.max(cw - FS * 3.2 - ctx.measureText(x.tail).width, FS * 2)) + x.tail, cx + FS * 2.3, cy);
    });
    pages.push({ data: Uint8Array.from(atob(c.toDataURL("image/jpeg", 0.92).split(",")[1]), ch => ch.charCodeAt(0)), w: PW, h: PH });
  });
  return pdfJpegs(pages);
}
function pdfJpegs(pages) { // минимальный PDF: по картинке JPEG на страницу A4 альбомной (842×595 pt)
  const enc = new TextEncoder(), chunks = [], offs = [];
  let len = 0;
  const push = x => { const b = typeof x === "string" ? enc.encode(x) : x; chunks.push(b); len += b.length; };
  const obj = (id, body) => { offs[id] = len; push(`${id} 0 obj\n`); body(); push("\nendobj\n"); };
  push("%PDF-1.4\n"); push(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));
  obj(1, () => push("<</Type/Catalog/Pages 2 0 R>>"));
  obj(2, () => push(`<</Type/Pages/Count ${pages.length}/Kids[${pages.map((_, i) => `${3 + 3 * i} 0 R`).join(" ")}]>>`));
  pages.forEach((p, i) => {
    const id = 3 + 3 * i, draw = "q 842 0 0 595 0 0 cm /Im0 Do Q";
    obj(id, () => push(`<</Type/Page/Parent 2 0 R/MediaBox[0 0 842 595]/Resources<</XObject<</Im0 ${id + 2} 0 R>>>>/Contents ${id + 1} 0 R>>`));
    obj(id + 1, () => push(`<</Length ${draw.length}>>\nstream\n${draw}\nendstream`));
    obj(id + 2, () => { push(`<</Type/XObject/Subtype/Image/Width ${p.w}/Height ${p.h}/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/DCTDecode/Length ${p.data.length}>>\nstream\n`); push(p.data); push("\nendstream"); });
  });
  const xref = len, size = 3 + 3 * pages.length;
  push(`xref\n0 ${size}\n0000000000 65535 f \n${offs.slice(1).map(o => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`);
  push(`trailer\n<</Size ${size}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`);
  const out = new Uint8Array(len);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

// формы правки: одной строки (p) или нескольких сразу (p = null — группа, название или все детали)
function editForms(p) {
  const one = !!p, now = (i, d = "") => (one ? ` · сейчас ${esc(p.edge_text[i])}` : d);
  const ge = one && S.modal.gedit ? p.geo.grooves.find(q => q.n === +S.modal.gedit) : null;
  const glist = one && p.geo.grooves.length ? `<div class="glist">${p.geo.grooves.map(q => `<div class="row" style="min-height:0;gap:8px">
      <span class="hint" style="flex:1">№${q.n} ${esc(q.text)}${q.light ? " — от линии подсветки, меняется в подсветке" : ""}</span>
      ${q.light ? "" : `<button class="link" data-act="gedit" data-n="${q.n}">изменить</button><button class="link" data-act="apply-raw" data-op='${esc(JSON.stringify({ op: "groove", remove: q.n }))}'>убрать</button>`}</div>`).join("")}</div>` : "";
  return `
      ${opform("size", "Размер", `<div class="grid2">${fld("length", "Длина, мм", "num", one ? `${fmt(p.length)} или +10` : "число или +10")}${fld("width", "Ширина, мм", "num", one ? `${fmt(p.width)} или -5` : "число или -5")}</div>
        <label class="row" style="min-height:0"><span class="lbl">Это пильный размер (без кромки)</span><input type="checkbox" data-k="cut" data-t="bool"></label>`)}
      ${opform("qty", "Количество", `<div class="grid2">${fld("value", one ? "Штук на весь заказ" : "Штук в каждой строке", "int", one ? `${p.qty} или +2` : "число или +1")}</div>`)}
      ${opform("edge", "Кромка по торцам", `<div class="grid4">${SIDES.map((k, i) => `<label>${k}${now(i)}${sel(`sides.${k}`, EDGE_OPTS)}</label>`).join("")}</div>
        <div class="grid2" style="margin-top:8px">${fld("decor", "Декор кромки", "str", "в тон")}</div>
        <div class="row" style="min-height:0"><span class="hint" style="flex:1">Или своя кромка из каталога Viyar — с её ценой (например, контрастная на фасады).</span><button class="link" data-act="modal" data-m="edgepick" data-key="part">Из каталога</button></div>
        <label class="row" style="min-height:0"><span class="lbl">Сохранить пильный размер (готовый изменится)</span><input type="checkbox" data-k="keep" data-t="bool"></label>
        <span class="hint">Д1, Д2 — вдоль длины (Д1 лицевой), Ш1, Ш2 — вдоль ширины.${one ? " Только декор — сменится на торцах, где кромка уже есть." : ""}</span>`)}
      ${opform("corner", "Угол: радиус, срез, заріз", `<div class="grid2">
        <label>Угол${sel("corner", CORNERS.map(c => [c, c === "all" ? "все" : c]))}</label>
        <label>Что сделать${sel("type", [["radius", "радиус"], ["chamfer", "срез угла"], ["notch", "заріз (вырез)"], ["none", "убрать обработку"], ["", "поправить заданный"]])}</label>
        ${fld("r", "Радиус R, мм")}${fld("x", "Вдоль длины X, мм")}${fld("y", "Вдоль ширины Y, мм")}
        <label>Кромка${sel("edge", EDGE_OPTS)}</label>
        <label>Заріз: кромка${sel("edge_side", [["", "—"], ["both", "обе стороны"], ["x", "сторона X"], ["y", "сторона Y"]])}</label>
        ${fld("decor", "Декор кромки", "str", "в тон")}</div>
        <label class="row" style="min-height:0"><span class="lbl">Заріз с прямым внутренним углом</span><input type="checkbox" data-k="square" data-t="bool"></label>
        <span class="hint">${one ? `Сейчас: ${p.corners.length ? Object.entries(p.geo.corners).map(([c, v]) => `${c} ${esc(v.text)}`).join(", ") : "углы прямые"}. ` : ""}Минимумы проверяются по правилам Viyar.</span>`)}
      ${opform("bevel", "Скос торца", `<div class="grid3"><label>Торец${sel("side", SIDES.map(s => [s, s]))}</label>${fld("angle", "Угол, °", "int", "0 — убрать")}
        <label>Сторона${sel("face", [["", "—"], ["лицо", "лицо"], ["тыл", "тыл"]])}</label></div>`)}
      ${opform("groove", ge ? `Паз №${ge.n}: изменить` : "Паз", `${glist}${ge ? `<div class="note">Меняю паз №${ge.n}. <button class="link" data-act="gedit" data-n="">не менять, добавить новый</button></div>` : ""}
        <div class="grid3"><label>От торца${sel("ref", SIDES.map(s => [s, s]), "str", ge && ge.ref)}</label>${fld("offset", "Отступ, мм", "num", "", ge && ge.offset)}${fld("width", "Ширина, мм", "num", "", ge && ge.width)}
        ${fld("depth", "Глубина, мм", "num", "", ge && ge.depth)}<label>Сторона${sel("face", [["", "лицо"], ["тыл", "тыл"]], "str", ge && ge.face === "тыл" ? "тыл" : "")}</label>
        <label>Для чего${sel("purpose", [["", "—"], ["back", "задняя стенка"], ["box_bottom", "дно ящика"], ["led", "LED-профиль"]], "str", ge && ge.purpose)}</label>
        ${fld("length", "Длина, мм", "num", "насквозь", ge && ge.length)}${fld("start", "Начало, мм", "num", "", ge && ge.length != null ? ge.start : "")}</div>
        <label class="row" style="min-height:0"><span class="lbl">Зеркально у пары деталей</span><input type="checkbox" data-k="pair" data-t="bool" ${ge && ge.pair ? "checked" : ""}></label>
        ${one && p.grooves > 1 ? `<div class="row" style="min-height:0"><span class="hint">Пазов на детали: ${p.grooves}</span><button class="link" data-act="apply-raw" data-op='${esc(JSON.stringify({ op: "groove", remove: "all" }))}'>Убрать все пазы</button></div>` : ""}`,
        ge ? `Сохранить паз №${ge.n}` : one ? "Добавить паз" : "Добавить паз всем", !!ge)}
      ${opform("material", "Материал детали", `<div class="grid3">${fld("material.name", "Плита", "str", one ? p.mat.name : "ЛДСП белый")}${fld("material.thickness", "Толщина, мм", "num", one ? fmt(p.mat.thickness) : "")}
        <label>Рисунок${sel("material.grain", [["", "—"], ["true", "есть"], ["false", "нет"]], "json")}</label></div>
        <div class="row" style="min-height:0"><span class="hint" style="flex:1">Или плита из каталога Viyar — с ценой листа в смете.</span><button class="link" data-act="modal" data-m="matpick" data-key="part">Из каталога</button></div>`)}
      ${opform("layers", "Сшивка слоёв (Viyar «Зшивання»)", `<div class="grid2"><label>Слоёв${sel("value", [["1", "1"], ["2", "2"], ["3", "3"]], "int")}</label></div><span class="hint">${one ? `Сейчас: ${p.layers}. ` : ""}Соседние детали не пересчитываются.</span>`)}
      ${opform("grain", "Поворот на листе", `<div class="grid2"><label>Деталь на листе${sel("value", [["", "—"], ["true", "не поворачивать"], ["false", "можно поворачивать"], ["null", "как у материала"]], "json")}</label></div>`)}
      ${opform("rename", "Название", `<div class="grid2">${fld("name", "Новое название", "str", one ? p.name : "")}</div>`)}
      ${opform("note", "Примечание", `<div class="grid2">${fld("text", "Текст", "str", one ? p.note : "")}</div>`)}
      ${opform("group", "Группа", `<div class="grid2">${fld("value", "Группа", "str", one ? p.group : "")}</div>`)}
      ${opform("role", "Назначение", `<div class="grid2"><label>Назначение${sel("value", [["", "—"], ...Object.entries(ROLE_RU).filter(([k]) => k)])}</label></div><span class="hint">От него зависят петли, полкодержатели и проверки.</span>`)}
      ${one ? opform("copy", "Копия строки", `<div class="grid2">${fld("qty", "Штук в копии", "int", String(p.qty))}${fld("name", "Название копии", "str", p.name)}</div>`, "Сделать копию") : ""}
      <div class="btns two" style="margin-top:10px">
        <button class="btn ghost" data-act="apply-raw" data-op='{"op":"rotate"}'>Текстура вдоль другой стороны</button>
        <button class="btn ghost" data-act="apply-raw" data-op='{"op":"mirror","swap":"Д"}'>Зеркально Д1↔Д2</button>
        <button class="btn ghost" data-act="apply-raw" data-op='{"op":"mirror","swap":"Ш"}'>Зеркально Ш1↔Ш2</button>
        ${one ? `<button class="btn ghost" data-act="apply-raw" data-op='{"op":"reset"}' data-nocount>Вернуть как было</button>` : "<span></span>"}
      </div>
      <div class="btns" style="margin-top:8px"><button class="btn ghost danger" data-act="apply-raw" data-op='{"op":"delete"}'>${one ? "Удалить деталь" : "Удалить все эти детали"}</button></div>`;
}
const casef = s => String(s || "").toLocaleLowerCase("ru");
function massRows(sel) { // в заказе — по названию детали в её модуле (без «М1»), sel.module — только этот модуль
  const r = S.r, nm = p => (isOrder() ? p.lname : p.name);
  return !r || !r.ok ? [] : r.parts.filter(p => (!sel.module || p.module === sel.module)
    && (sel.all || (sel.group != null ? casef(p.group) === casef(sel.group) : casef(nm(p)) === casef(sel.part))));
}
function massTitle(sel) {
  return sel.all ? (sel.module ? `Все детали ${mcode(modIndex(sel.module))}` : isOrder() ? "Все детали заказа" : "Все детали")
    : (sel.group != null ? `Группа «${sel.group}»` : `Все «${sel.part}»`) + (isOrder() ? " во всех модулях" : "");
}

const MODALS = {
  part: () => {
    const p = S.r && S.r.ok && S.r.parts.find(x => x.pid === S.modal.pid);
    if (!p) return `<div class="head"><h3>Детали больше нет</h3><button class="x" data-act="close">✕</button></div>`;
    const iss = S.r.issues.filter(i => i.part === p.pid && i.level !== "info");
    return `<div class="head"><div><h3>№${p.n} ${esc(p.name)}</h3><div class="hint">${fmt(p.length)}×${fmt(p.width)} готовая · в Viyar ${fmt(p.viyar[0])}×${fmt(p.viyar[1])} · ×${p.qty}<br>${esc(p.material)}${p.role ? ` · ${ROLE_RU[p.role] || p.role}` : ""}${p.processing ? ` · ${esc(p.processing)}` : ""}</div></div>
      <button class="x" data-act="close">✕</button></div>
      ${partSVG(p)}
      ${S.r.scene && S.r.scene.units ? `<button class="link small" data-act="v3show" data-pid="${esc(p.pid)}">Показать в 3D, где она стоит</button>` : ""}
      ${iss.map(i => `<div class="note ${i.level}">${LVL[i.level]} ${esc(i.message)}${i.fix ? `<div class="hint">→ ${esc(i.fix)}</div>` : ""}</div>`).join("")}
      ${p.qty > 1 ? `<div class="sec">${row("Менять не все, а", `<span class="field"><input class="inp" id="cnt" inputmode="numeric" placeholder="все ${p.qty}" style="width:90px" value="${esc(S.modal.cnt || "")}"><span class="unit">шт</span></span>`, "строка разделится: остальные останутся как есть")}</div>` : ""}
      ${editForms(p)}`;
  },

  mass: () => {
    const r = S.r, sel = S.modal.sel;
    const head = t => `<div class="head"><div><h3>${t}</h3><div class="hint">Правка сразу для нескольких строк — каждая строка меняется так же, как по одной.</div></div><button class="x" data-act="close">✕</button></div>`;
    if (!sel) {
      const count = list => `${list.length} стр. · ${list.reduce((a, p) => a + p.qty, 0)} шт`;
      const groups = [...new Set(r.parts.map(p => p.group).filter(Boolean))];
      const names = [...new Set(r.parts.map(p => (isOrder() ? p.lname : p.name)))].filter(n => massRows({ part: n }).length > 1);
      const it = (k, v, t, list) => `<button class="item" data-act="masssel" data-k="${k}" data-v="${esc(v)}"><span class="t"><b>${esc(t)}</b><small>${count(list)}</small></span><span class="r hint">›</span></button>`;
      return `${head("Править несколько сразу")}
        <div class="sec">${it("all", "", isOrder() ? "Все детали заказа" : "Все детали", r.parts)}${isOrder() ? S.p.modules.map((m, k) => it("all", m.id, `Все детали ${mcode(k)}`, massRows({ all: true, module: m.id }))).join("") : ""}</div>
        ${groups.length ? `<h2>Группа</h2><div class="sec">${groups.map(g => it("group", g, g, massRows({ group: g }))).join("")}</div>` : ""}
        ${names.length ? `<h2>Все с одним названием</h2><div class="sec">${names.map(n => it("part", n, n, massRows({ part: n }))).join("")}</div>` : ""}`;
    }
    const rows = massRows(sel);
    return `${head(massTitle(sel))}
      <div class="sec"><div class="row" style="min-height:0"><span class="hint" style="flex:1">${rows.map(p => `№${p.n} ${esc(p.name)}`).join(", ") || "таких строк нет"}</span><button class="link" data-act="masssel" data-k="">сменить</button></div></div>
      ${editForms(null)}`;
  },

  matpick: () => {
    const md = S.modal, back = md.key === "back";
    const head = `<div class="head"><div><h3>${back ? "Задняя стенка" : md.key === "front_material" ? "Фасады" : "Плита"} из каталога Viyar</h3>
      <div class="hint">Цены на ${esc(Engine.mats.date)}, с НДС. Цена листа попадёт в смету; своя цена мастера важнее.</div></div><button class="x" data-act="close">✕</button></div>`;
    return `${head}<div class="sec" style="padding:10px 14px">
      <input class="inp wide" id="ms" value="${esc(md.q || "")}" placeholder="Поиск: Egger W1000, дуб сонома, 0110…" autocomplete="off">
      <div class="seg" style="margin-top:8px">${MKIND.filter(([v]) => md.key !== "self" || v !== "dvp").map(([v, t]) => `<button data-act="mfilt" data-k="kind" data-v="${v}" class="${md.kind === v ? "on" : ""}">${t}</button>`).join("")}</div>
      ${back ? "" : `<div class="seg" style="margin-top:6px">${[["", "любая"], ["16", "16 мм"], ["18", "18 мм"], ["18.6", "18,6"], ["19", "19 мм"]].map(([v, t]) => `<button data-act="mfilt" data-k="t" data-v="${v}" class="${String(md.t || "") === v ? "on" : ""}">${t}</button>`).join("")}</div>`}
      </div><div class="sec" id="mlist">${matList()}</div>`;
  },

  edgepick: () => {
    const md = S.modal, picked = !md.part && (S.p.edge_pick || {})[md.ekey];
    const chips = md.part ? `<div class="seg" style="margin-top:8px">${[0.4, 0.8, 1, 2].map(t => `<button data-act="mfilt" data-k="t" data-v="${t}" class="${md.t === t ? "on" : ""}">${fmt(t)} мм</button>`).join("")}</div>` : "";
    const quick = md.q0 ? `<div class="row" style="min-height:0"><button class="link small" data-act="eq" data-v="${esc(md.q0)}">под декор плиты</button><button class="link small" data-act="eq" data-v="">все кромки</button></div>` : "";
    return `<div class="head"><div><h3>${md.part ? `Кромка для ${esc(md.title)}` : `Кромка ${fmt(md.t)} мм`}</h3><div class="hint">${md.part ? (md.ret.pid ? "Встанет на торцы, где кромка есть (нет — на все), с толщиной и ценой выбранной." : "Сменится декор на торцах с кромкой, толщина та же; цена — выбранной кромки этой толщины.") : esc(md.decor)}${md.w ? ` · нужна ширина от ${fmt(md.w)} мм` : ""}. Цены Viyar на ${esc(Engine.mats.date)}.</div></div><button class="x" data-act="close">✕</button></div>
      <div class="sec" style="padding:10px 14px"><input class="inp wide" id="es" value="${esc(md.q || "")}" placeholder="Поиск: код декора, цвет, Egger, Maag…" autocomplete="off">${chips}${quick}
        ${picked ? `<div class="row" style="min-height:0"><span class="hint" style="flex:1">Выбрана кромка ${esc(picked)}</span><button class="link" data-act="edgeclear">Подбирать по декору</button></div>` : ""}</div>
      <div class="sec" id="elist">${edgeList()}</div>`;
  },

  fitprice: () => {
    const name = S.modal.pos, r = S.r;
    const f = r.ok && r.fittings.find(x => x.name === name);
    const l = r.ok && r.estimate && r.estimate.lines.find(x => x.name === name);
    const own = ((S.master.prices || {}).fittings || {})[name];
    return `<div class="head"><div><h3>${esc(name)}</h3><div class="hint">${f ? `${f.qty} шт в ${isOrder() ? "заказе" : "изделии"} · ` : ""}${l ? `сейчас ${money(l.price)} грн за шт` : "цены нет"}${own != null ? " (своя)" : ""}</div></div><button class="x" data-act="close">✕</button></div>
      <div class="sec" style="padding:12px 14px"><label>Своя цена за штуку, грн<input class="inp wide" id="fp" inputmode="decimal" value="${esc(own ?? "")}" placeholder="${l ? esc(String(l.price)) : "например 45"}"></label>
        <p class="hint">Запоминается для всех изделий и важнее цены каталога и уровня фурнитуры.</p>
        <div class="btns two">${own != null ? `<button class="btn ghost" data-act="fitpricedel">Убрать свою цену</button>` : "<span></span>"}<button class="btn" data-act="fitpricesave">Сохранить</button></div></div>`;
  },

  add: () => `<div class="head"><h3>Новая деталь</h3><button class="x" data-act="close">✕</button></div>
    <div class="sec opform" data-op="add" style="padding:12px 14px"><div class="grid2">
      ${fld("name", "Название", "str", "Полка доп.")}${fld("qty", "Штук", "int", "1")}${fld("length", "Длина, мм")}${fld("width", "Ширина, мм")}
      ${fld("material.name", "Плита", "str", "как корпус")}${fld("material.thickness", "Толщина, мм", "num", "")}
      <label>Назначение${sel("role", [["", "—"], ...Object.entries(ROLE_RU).filter(([k]) => k)])}</label>${fld("group", "Группа", "str", "корпус")}
      ${isOrder() ? `<label>В модуль<select class="inp" id="addmod">${S.p.modules.map((m, k) => m.item ? `<option value="${k}" ${k === S.p.cur ? "selected" : ""}>${mcode(k)} ${esc(modTitle(k) || m.item.name || "")}</option>` : "").join("")}</select></label>` : ""}</div>
      <div class="grid4" style="margin-top:8px">${SIDES.map(k => `<label>Кромка ${k}${sel(`sides.${k}`, EDGE_OPTS)}</label>`).join("")}</div>
      <label class="row" style="min-height:0"><span class="lbl">Пильный размер (без кромки)</span><input type="checkbox" data-k="cut" data-t="bool"></label>
      <div style="margin-top:10px"><button class="btn" data-act="apply">Добавить</button></div></div>`,

  fitadd: () => `<div class="head"><h3>Фурнитура</h3><button class="x" data-act="close">✕</button></div>
    <div class="sec opform" data-op="fitting" style="padding:12px 14px"><div class="grid2">${fld("name", "Название", "str", "Подъёмник газовый")}${fld("qty", "Штук", "int", "2")}</div>
      <span class="hint">Позиция из каталога Viyar — точным названием (как в смете), тогда возьмётся её цена.</span>
      <div style="margin-top:10px"><button class="btn" data-act="apply">Добавить</button></div></div>`,

  opt: () => {
    const c = choices().find(x => x.position === S.modal.pos);
    if (!c) return `<div class="head"><h3>Позиции нет в расчёте</h3><button class="x" data-act="close">✕</button></div>`;
    const explicit = (S.p.pick || {})[c.position];
    return `<div class="head"><div><h3>${esc(c.position.replace(" {мм} мм", "").replace(", высота {мм} мм", ""))}</h3>
      ${c.sizes.length ? `<div class="hint">Размер в расчёте: ${c.sizes.map(fmt).join(", ")} мм</div>` : ""}</div><button class="x" data-act="close">✕</button></div>
      <div class="sec">${c.options.map(o => `<button class="opt ${o.code === c.chosen ? "on" : ""}" data-act="pick" data-pos="${esc(c.position)}" data-code="${esc(o.code)}" ${o.fits ? "" : "disabled"}>
        <span class="dot"></span><span class="t" style="flex:1"><b>${esc(o.name)}</b><small class="hint">код ${esc(o.code)}${o.system ? ` · система ${esc(o.system)}` : ""}${o.unit ? ` · ${esc(o.unit)}` : ""}${o.fits ? "" : " · не подходит по размеру"}${o.pick_only ? " · только по выбору" : ""}</small></span>
        <span class="r num">${o.price != null ? money(o.price) : money(o.price_m) + "/м"}</span></button>`).join("")}</div>
      ${explicit ? `<div class="btns"><button class="btn ghost" data-act="unpick" data-pos="${esc(c.position)}">Вернуть ${S.p.level ? "по уровню" : "по умолчанию"}</button></div>` : ""}
      <p class="hint" style="margin:8px 4px">Цены каталога Viyar на дату выгрузки; своя цена мастера из прайса важнее варианта по умолчанию и уровня.</p>`;
  },

  light: () => {
    const i = +S.modal.i, x = i >= 0 ? (S.p.item.lighting || [])[i] || {} : {};
    const g = group(S.p.item);
    const parts = g === "table" ? [["tabletop", "столешница"], ["table_side", "опоры"], ["shelf", "полки"]]
      : g === "parts" ? (S.r && S.r.ok ? [...new Map(S.r.parts.filter(p => !isOrder() || p.module === S.p.modules[S.p.cur].id)
        .map(p => (isOrder() ? [p.lname, p.lname] : [p.name, p.name]))).entries()] : [])
        : [["shelf", "полки"], ["side", "боковины"], ["top", "крыша"], ["bottom", "дно"], ["partition", "перегородки"]];
    const sticks = Object.keys(merge({ lighting: { sticks: { "врезной": 1, "скрытый": 1, "накладной": 1, "угловой": 1, "врезной SLIM": 1, "врезной со шторкой": 1, "торцевой": 1, "без профиля": 1 } } }, S.master.template).lighting.sticks);
    const opt = (k, list, cur) => `<select class="inp" data-k="${k}" data-t="str">${list.map(([v, t]) => `<option value="${esc(v)}" ${String(cur ?? "") === String(v) ? "selected" : ""}>${esc(t)}</option>`).join("")}</select>`;
    return `<div class="head"><h3>${i >= 0 ? `Линия ${i + 1}` : "Новая линия подсветки"}</h3><button class="x" data-act="close">✕</button></div>
      <div class="sec opform" data-op="light" style="padding:12px 14px"><div class="grid2">
        <label>Какие детали${opt("part", parts.concat(x.part && !parts.some(p => p[0] === x.part) ? [[x.part, x.part]] : []), x.part)}</label>
        <label>Профиль${opt("profile", sticks.map(s => [s, s]), x.profile || "накладной")}</label>
        <label>Вдоль торца${opt("side", [["Д1", "Д1 — лицевой"], ["Д2", "Д2 — задний"], ["Ш1", "Ш1"], ["Ш2", "Ш2"]], x.side || "Д1")}</label>
        <label>Сторона${opt("face", [["лицо", "лицо"], ["тыл", "тыл"]], x.face || "лицо")}</label>
        <label>Выключатель${opt("switch", [["", "по умолчанию"], ["сенсорный", "сенсорный"], ["механический", "механический"], ["нет", "нет"]], x.switch)}</label>
        <label>Лента, Вт/м<input class="inp" data-k="power" data-t="num" inputmode="decimal" value="${esc(x.power ?? "")}" placeholder="10"></label>
        <label>Ширина ленты, мм<input class="inp" data-k="width" data-t="num" inputmode="decimal" value="${esc(x.width ?? "")}" placeholder="как берёт профиль"></label>
        <label>Паз от края, мм<input class="inp" data-k="offset" data-t="num" inputmode="decimal" value="${esc(x.offset ?? "")}" placeholder="30"></label></div>
        <span class="hint">Врезной, скрытый, SLIM и со шторкой ставятся в паз — паз добавится к детали сам. Блок питания и выключатель — на каждое изделие.</span>
        <div class="btns two" style="margin-top:10px">${i >= 0 ? `<button class="btn ghost danger" data-act="lightdel">Удалить линию</button>` : "<span></span>"}<button class="btn" data-act="lightsave">Сохранить</button></div>
      </div>`;
  },

  rename: () => isOrder() ? `<div class="head"><h3>Название заказа</h3><button class="x" data-act="close">✕</button></div>
    <div class="sec" style="padding:12px 14px"><input class="inp wide" id="rn" value="${esc(S.p.title || "")}" placeholder="${esc(S.r && S.r.ok ? S.r.title : "Кухня")}">
      <p class="hint">Пусто — «Заказ: N модулей». Модуль переименовывается на его шаге «Размеры».</p><button class="btn" data-act="renamesave">Сохранить</button></div>`
    : `<div class="head"><h3>Название изделия</h3><button class="x" data-act="close">✕</button></div>
    <div class="sec" style="padding:12px 14px"><input class="inp wide" id="rn" value="${esc(S.p.item.name || "")}" placeholder="${esc(S.r && S.r.ok ? S.r.title : "")}">
      <p class="hint">Пусто — по виду и размерам.</p><button class="btn" data-act="renamesave">Сохранить</button></div>`,
};

function rowWidths() { // заказ: сколько занимает каждый ряд по стене — сверить с замером; размеры — как посчитал движок
  const ms = S.r && S.r.ok && S.r.modules ? S.r.modules : [];
  const rows = [["base", "нижние"], ["wall", "верхние"], ["wardrobe", "высокие"]].map(([k, t]) => {
    const list = ms.filter(m => m.kind === k && m.width);
    return list.length ? `${t} ${fmt(list.reduce((a, m) => a + m.width * m.qty, 0))} мм` : "";
  }).filter(Boolean);
  return rows.length ? `<p class="hint" style="margin:0 4px 10px">По ширине: ${rows.join(" · ")}</p>` : "";
}
function orderEdits() { // заказ: правки по модулям и правки всего заказа (фурнитура, «оставить как есть»)
  const r = S.r && S.r.ok ? S.r : null;
  const name = (mid, pid) => { const p = r && r.parts.find(x => x.module === mid && x.lpid === pid); return p ? `№${p.n} ${p.name}` : pid; };
  const who = (mid, e) => (e.id ? name(mid, e.id) : e.part ? name(mid, e.part) : e.group ? `группа «${e.group}»` : e.all ? "все детали" : "");
  const rest = e => Object.entries(e).filter(([k]) => !["op", "id", "part", "group", "all", "key"].includes(k))
    .map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : v}`).join(", ");
  const block = (title, es, mid) => (es.length ? `<h2>${esc(title)}</h2><div class="sec">${es.map((e, i) => `<div class="item"><span class="n">${i + 1}</span>
      <span class="t"><b>${OPS_RU[e.op] || e.op}</b>${who(mid, e) ? ` · ${esc(who(mid, e))}` : ""}<small>${esc(rest(e))}</small></span>
      <button class="x" data-act="undo" data-i="${i}" data-mod="${esc(mid || "")}" title="Отменить">✕</button></div>`).join("")}</div>` : "");
  const html = S.p.modules.map((m, k) => block(`${mcode(k)} ${modTitle(k) || (m.item && m.item.name) || ""}`.trim(), m.edits || [], m.id)).join("")
    + block("Весь заказ", S.p.oedits || [], "");
  return html ? `${html}<p class="hint" style="margin:0 4px">Правки модуля — к его деталям, номера свои у каждого модуля. Количество фурнитуры в смете — правка всего заказа.</p>`
    : `<p class="sub">Правок нет. Нажмите на деталь во вкладке «Детали», чтобы поменять в ней что угодно.</p>`;
}

// ---------- отрисовка ----------
let lastView = "";
function render() {
  const view = `${S.screen}|${S.step}|${S.tab}|${S.p && S.p.cur}|${SELF.viewKey()}`;
  const y = window.scrollY;
  const sheet = document.querySelector(".sheet");
  const sy = sheet ? sheet.scrollTop : 0;
  const open = [...document.querySelectorAll(".sheet details[open] > summary")].map(s => s.textContent);
  $app.innerHTML = SCREENS[S.screen]() +
    (S.modal ? `<div class="veil" data-act="veil"><div class="sheet">${MODALS[S.modal.type]()}</div></div>` : "") +
    (S.toast ? `<div class="toast">${esc(S.toast)}</div>` : "");
  if (view === lastView) window.scrollTo(0, y); else window.scrollTo(0, 0);
  lastView = view;
  const sh = document.querySelector(".sheet");
  if (sh && S.modal && S.modal.keep) {
    sh.querySelectorAll("details > summary").forEach(s => { if (open.includes(s.textContent)) s.parentElement.open = true; });
    sh.scrollTop = sy;
  }
  if (S.modal) S.modal.keep = true;
  const v3 = document.getElementById("v3");
  if (v3) {
    V3.mount(v3, S.r.scene, S.p.id, () => { const el = document.getElementById("v3info"); if (el) el.innerHTML = S.screen === "self" ? SELF.card() : v3Info();
      const o = document.getElementById("v3open"); if (o) o.textContent = V3.opened ? "Закрыть всё" : "Открыть всё"; });
    if (V3.failed) v3.outerHTML = `<div class="note warn">${esc(V3.failed)}</div>`;
  }
  if (inTG && tg.isVersionAtLeast && tg.isVersionAtLeast("7.7")) v3 ? tg.disableVerticalSwipes() : tg.enableVerticalSwipes(); // крутить изделие, а не закрывать приложение
  if (inTG) {
    const back = S.screen !== "home" && S.screen !== "loading" && S.screen !== "fatal";
    back ? tg.BackButton.show() : tg.BackButton.hide();
  }
}

// ---------- действия ----------
function changed(full = true) {
  tidy(S.p && S.p.item);
  recalc();
  save();
  full ? render() : updateLive();
}
function openModal(m) {
  S.modal = { ...m, keep: false };
  render();
}
function collect(form) {
  const op = { op: form.dataset.op };
  for (const el of form.querySelectorAll("[data-k]")) {
    let v;
    try { v = readVal(el); } catch (e) { throw new Error(`«${el.dataset.k}»: не разобрал значение.`); }
    if (v === undefined || v === false && el.dataset.t === "bool") continue;
    if (typeof v === "number" && /^[+-]/.test(el.value.trim()) && ["size", "qty"].includes(op.op)) v = el.value.trim().replace(",", "."); // «-5» — изменение, не размер
    setIn(op, el.dataset.k, el.dataset.k.startsWith("sides.") && NUMRX.test(String(v)) ? Number(v) : v);
  }
  return op;
}
// новые правки: принимаются, только если движок понял и применил каждую; иначе — откат всех и причина.
// В окне детали — по её id (и «менять не все» у первой правки; следующие — к отделённой строке), в окне «несколько
// сразу» — по группе, названию или ко всем.
function pushEdit(op, opts) { return pushEdits([op], opts); }
function pushEdits(ops, { count = true, check = null, order = false } = {}) {
  const p = S.modal && S.modal.pid && S.r.parts.find(x => x.pid === S.modal.pid);
  const sel = S.modal && S.modal.type === "mass" && S.modal.sel;
  if (isOrder() && sel) return pushMass(ops, sel);
  if (isOrder() && p) S.p.cur = modIndex(p.module); // деталь заказа: правка — в её модуль, по её id в модуле
  let n = 0;
  if (p && count && ops.some(op => !["add", "fitting", "accept", "set", "qty", "reset", "copy"].includes(op.op))) {
    const c = document.getElementById("cnt"), raw = c ? c.value.trim() : "";
    if (raw && (!/^\d+$/.test(raw) || +raw < 1 || +raw > p.qty)) { toast(`«Менять не все»: целое число от 1 до ${p.qty}.`); return false; }
    if (raw && +raw < p.qty) n = +raw;
  }
  const before = clone(S.p.edits || []), obefore = clone(S.p.oedits);
  const undo = () => { S.p.edits = before; if (isOrder()) S.p.oedits = obefore; recalc(); };
  let pid = p && p.pid, fresh = null;
  for (const [j, op] of ops.entries()) {
    if (!["add", "fitting", "accept", "set"].includes(op.op)) {
      if (p) {
        op.id = local(pid);
        if (j === 0 && n && !["qty", "reset", "copy"].includes(op.op)) op.count = n;
      } else if (sel) Object.assign(op, sel);
    }
    if (op.op === "add" && !op.id) op.id = "c" + uid(); // постоянный id: отмена более ранней правки его не сдвинет
    if (op.op === "copy" && !op.new_id && !sel) op.new_id = "c" + uid();
    const pids = new Set(S.r.ok ? S.r.parts.map(x => x.pid) : []);
    const to = isOrder() && (order || op.op === "fitting") ? "oedits" : "edits"; // фурнитура в заказе — на весь заказ
    const mod = isOrder() && to === "edits" ? S.p.modules[S.p.cur].id : undefined;
    S.p[to] = [...S.p[to], op];
    recalc();
    const i = S.p[to].length, pre = to === "oedits" ? "Правка заказа" : "Правка";
    const bad = !S.r.ok ? S.r.error || (S.r.questions || []).join(" ")
      : (S.r.issues.find(x => x.code === "EDIT_SKIPPED" && x.message.startsWith(`${pre} ${i} `) && x.module === mod) || {}).message;
    if (bad) {
      undo();
      toast(why(bad));
      return false;
    }
    if (op.count) { // строка разделилась: дальше — отделённая часть
      const f = S.r.parts.find(x => !pids.has(x.pid) && x.pid.startsWith(pid + "."));
      if (f) { pid = f.pid; fresh = f; }
    }
  }
  const bad = check && check(S.r, pid); // pid — строка, куда ушла правка (отделённая, если «менять не все»)
  if (bad) { undo(); toast(bad); return false; }
  save();
  haptic();
  if (fresh && S.modal && S.modal.pid) {
    S.modal.pid = fresh.pid;
    S.modal.cnt = ""; // отделённая строка — уже ровно столько штук
    toast(`Изменённые ${n} шт — отдельной строкой №${S.r.parts.find(x => x.pid === fresh.pid).n}`);
  }
  return true;
}
// заказ, «несколько сразу»: та же правка — в каждый модуль, где есть такие детали (по названию в модуле, группе, все)
function pushMass(ops, sel) {
  const ids = [...new Set(massRows(sel).map(x => x.module))];
  if (!ids.length) { toast("Таких деталей нет."); return false; }
  const cur = S.p.cur, before = S.p.modules.map(m => clone(m.edits || []));
  const { module, ...what } = sel;
  for (const id of ids) {
    S.p.cur = modIndex(id);
    for (const op0 of ops) {
      const op = { ...clone(op0), ...(["add", "fitting", "accept", "set"].includes(op0.op) ? {} : what) };
      S.p.edits = [...S.p.edits, op];
      recalc();
      const i = S.p.edits.length;
      const bad = !S.r.ok ? S.r.error || (S.r.questions || []).join(" ")
        : (S.r.issues.find(x => x.code === "EDIT_SKIPPED" && x.module === id && x.message.startsWith(`Правка ${i} `)) || {}).message;
      if (bad) {
        S.p.modules.forEach((m, k) => { m.edits = before[k]; });
        S.p.cur = cur;
        recalc();
        toast(`${mcode(modIndex(id))}: ${why(bad)}`);
        return false;
      }
    }
  }
  S.p.cur = cur;
  save();
  haptic();
  return true;
}
function undoOrder(i) { // правка всего заказа: фурнитура или «оставить как есть» — на строки деталей не ссылается
  const old = clone(S.p.oedits);
  const skipped = r => new Set(r.ok ? r.issues.filter(x => x.code === "EDIT_SKIPPED" && /^Правка заказа \d+/.test(x.message))
    .map(x => +x.message.match(/^Правка заказа (\d+)/)[1]) : []);
  const before = skipped(S.r);
  S.p.oedits = old.filter((_, k) => k !== i);
  recalc();
  const lost = S.r.ok ? [...skipped(S.r)].map(n => (n <= i ? n : n + 1)).filter(n => !before.has(n)) : [];
  if (!S.r.ok || lost.length) {
    const msg = S.r.ok ? `После отмены не применятся правки заказа ${lost.map(n => "№" + n).join(", ")} — сначала отмените их.` : S.r.error;
    S.p.oedits = old;
    recalc();
    return toast(msg);
  }
  save();
  render();
}

const ACT = {
  reload: () => location.reload(),
  home: () => { flushAll(); S.screen = "home"; S.p = null; S.r = null; S.modal = null; render(); },
  go: el => { S.screen = el.dataset.to; render(); },
  new: () => {
    S.p = { id: uid(), name: "", item: null, template: {}, edits: [], pick: {}, level: "", prices: {}, ui: {}, created: Date.now() };
    S.r = null; S.step = 0; S.screen = "wizard"; S.tab = "checks"; S.out = null; S.room = null; S.kq = "";
    render();
  },
  open: async el => {
    S.room = null; S.kq = ""; // шаг «Что делаем» откроется в комнате изделия
    await flush(el.dataset.id);
    const got = await Store.get("p_" + el.dataset.id).catch(() => null);
    const w = unsaved[el.dataset.id]; // запись не подтверждена (упала, ждёт повтора, идёт) — новее она
    const p = w ? clone(w) : got;
    if (!p) return toast("Изделие не нашлось.");
    if (isOrder(p)) { // модуль без выбранного изделия не хранится; пустой заказ — выбрать первый модуль
      p.modules = p.modules.filter(m => m && m.item);
      if (!p.modules.length) p.modules.push({ id: "m" + uid(), item: null, edits: [], ui: {} });
    }
    S.p = bindOrder(p); S.out = null; S.tab = isOrder(p) ? "modules" : "checks"; S.fromSingle = null;
    recalc();
    S.screen = S.r && S.r.ok ? "result" : "wizard";
    S.step = Math.min(p.step || 1, steps().length - 1);
    if (S.master.mode !== "master" && S.screen === "result") return SELF.opened();
    render();
  },
  copyp: async el => {
    await flush(el.dataset.id);
    const got = await Store.get("p_" + el.dataset.id).catch(() => null);
    const w = unsaved[el.dataset.id];
    const p = w ? clone(w) : got;
    if (!p) return;
    S.p = { ...p, id: uid(), created: Date.now() };
    if (isOrder(S.p)) {
      S.p.modules = S.p.modules.filter(m => m && m.item);
      if (!S.p.modules.length) return toast("В заказе нет модулей.");
      bindOrder(S.p);
      if (S.p.title) S.p.title += " (копия)";
    } else S.p.item = { ...(S.p.item || {}), name: ((p.item && p.item.name) || "") + (p.item && p.item.name ? " (копия)" : "") };
    recalc(); save(); S.screen = "result"; S.tab = isOrder() ? "modules" : "checks"; render();
  },
  del: async el => {
    const x = S.list.find(q => q.id === el.dataset.id);
    if (!x || !(await ask(`Удалить «${x.name}»?`))) return;
    if (pending[x.id]) { clearTimeout(pending[x.id].timer); delete pending[x.id]; }
    deleted.add(x.id);
    delete unsaved[x.id];
    SELF.forget(x.id);
    S.list = S.list.filter(q => q.id !== x.id);
    await Store.del("p_" + x.id).catch(() => {});
    await Store.set("idx", S.list).catch(() => {});
    render();
  },
  kind: async el => {
    const pr = PRESETS.find(x => x.id === el.dataset.id);
    const keep = S.p.item && S.p.ui && S.p.ui.preset === pr.id;
    if (!keep) {
      if ((S.p.edits || []).length && !(await ask(`Правки (${S.p.edits.length}) относятся к прежнему изделию и сбросятся. Продолжить?`))) return;
      // новый модуль заказа — из того же материала, что соседний
      const old = S.p.item || (isOrder() && [...S.p.modules.slice(0, S.p.cur)].reverse().concat(S.p.modules.slice(S.p.cur + 1)).map(m => m.item).find(Boolean)) || {};
      S.p.item = clone(pr.item);
      (S.p.item.parts || []).forEach(q => { q.id = newPid(); });
      for (const k of ["material", "front_material"]) if (old[k] && (k === "material" || group(pr.item) === "corpus")) S.p.item[k] = clone(old[k]); // копия: у модулей заказа материал не общий
      S.p.edits = clone(pr.edits || []); // правки, с которыми изделие задумано (стеллаж-перегородка: кромка сзади)
      S.p.ui = { preset: pr.id };
    }
    S.fromSingle = null;
    S.step = 1;
    haptic();
    changed();
  },
  step: el => {
    S.step = Math.min(+el.dataset.n, steps().length - 1);
    S.screen = "wizard";
    S.p.step = S.step;
    render();
  },
  next: () => {
    const st = steps();
    if (S.step < st.length - 1) { S.step++; S.p.step = S.step; render(); return; }
    recalc();
    S.screen = "result"; S.tab = isOrder() ? "modules" : "checks";
    save(); render();
  },
  back: () => back(),
  set: el => {
    if (el.dataset.path === "item.table_type" && JSON.parse(el.dataset.val) !== (S.p.item.table_type || "письменный"))
      for (const k of ["shelves", "modesty", "apron", "overhang"]) delete S.p.item[k];
    setIn(S.p, el.dataset.path, JSON.parse(el.dataset.val) ?? undefined);
    haptic();
    changed();
  },
  inc: el => {
    const cur = +(getIn(S.p, el.dataset.path) ?? el.dataset.cur ?? 0) || 0; // как показано на экране
    const v = Math.max(+el.dataset.min, Math.min(+el.dataset.max, cur + +el.dataset.d));
    setIn(S.p, el.dataset.path, v); // секции под новое число перегородок — в tidy()
    haptic();
    changed();
  },
  sections: el => {
    const it = S.p.item;
    if (el.checked) {
      const k = Number(it.partitions);
      if (!Number.isInteger(k) || k < 1 || k > 10) { render(); return toast("Перегородки — целое число от 1 до 10."); }
      const n = k + 1, sh = +it.shelves || 0;
      it.sections = Array.from({ length: n }, (_, i) => ({ shelves: Math.floor(sh / n) + (i < sh % n ? 1 : 0), ...(it.rod ? { rod: true } : {}) }));
      delete it.shelves; delete it.rod;
    } else collapse(it);
    changed();
  },
  front: el => {
    if (el.checked) S.p.item.front_material = clone(S.p.item.material || { name: "ЛДСП белый", thickness: 18 });
    else delete S.p.item.front_material;
    changed();
  },
  mat: el => {
    const key = el.dataset.key, it = S.p.item;
    const m = it[key] || (it[key] = {});
    const name = m.name || "";
    const type = MAT_TYPES.find(t => name.toUpperCase().startsWith(t)) || "";
    const decor = type ? name.slice(type.length).trim() : name;
    if (el.dataset.k === "thickness") m.thickness = +el.dataset.v;
    else {
      const t2 = el.dataset.k === "type" ? el.dataset.v : type || "ЛДСП";
      const d2 = el.dataset.k === "decor" ? el.dataset.v : decor;
      m.name = `${t2} ${d2}`.trim();
      delete m.sheet; // размер листа был от плиты каталога
    }
    if (m.thickness == null) m.thickness = 18;
    haptic();
    changed();
  },
  addrow: () => { S.p.item.parts.push({ id: newPid(), name: `Деталь ${S.p.item.parts.length + 1}`, length: 600, width: 400, qty: 1 }); changed(); },
  delrow: async el => {
    if (S.p.item.parts.length < 2) return toast("Хотя бы одна деталь должна остаться.");
    S.p.item.parts.splice(+el.dataset.i, 1);
    changed();
  },
  level: el => { S.p.level = el.dataset.v; haptic(); changed(); },
  pick: el => {
    const pos = el.dataset.pos, prev = (S.p.pick || {})[pos];
    S.p.pick = { ...(S.p.pick || {}), [pos]: el.dataset.code };
    recalc();
    if (!S.r.ok) {
      const msg = S.r.error || "Не получилось.";
      if (prev === undefined) delete S.p.pick[pos]; else S.p.pick[pos] = prev; // прежний рабочий выбор
      recalc();
      return toast(msg);
    }
    save(); haptic(); render();
  },
  room: el => { S.room = el.dataset.v; S.kq = ""; render(); },
  order: async el => { // заказ целиком (кухня): модули — готовые изделия, каждый меняется на своих шагах
    const o = ORDERS.find(x => x.id === el.dataset.id);
    if (!o) return;
    if ((S.p.edits || []).length && !(await ask(`Правки (${S.p.edits.length}) относятся к прежнему изделию и сбросятся. Продолжить?`))) return;
    const old = S.p.item || {}, p = S.p;
    const modules = o.modules.map(m => {
      const item = clone(m.item);
      (item.parts || []).forEach(q => { q.id = newPid(); });
      for (const k of ["material", "front_material"]) if (old[k] && (k === "material" || group(item) === "corpus")) item[k] = clone(old[k]);
      return { id: "m" + uid(), item, edits: clone(m.edits || []), ui: { room: o.rooms[0] } };
    });
    for (const k of ["item", "edits", "ui", "step"]) delete p[k];
    Object.assign(p, { modules, cur: 0, oedits: [], title: o.t });
    bindOrder(p);
    S.fromSingle = null;
    haptic();
    recalc(); save();
    S.screen = "result"; S.tab = "modules";
    render();
  },
  tomods: () => toModules(),
  modopen: el => {
    S.p.cur = Math.max(0, Math.min(+el.dataset.i, S.p.modules.length - 1));
    S.room = null; S.kq = ""; S.modal = null;
    S.step = S.p.item ? 1 : 0; // модуль открывается на размерах
    S.screen = "wizard";
    render();
  },
  modadd: () => {
    if (!isOrder()) toOrder();
    const prev = S.p.modules[S.p.cur] || S.p.modules[S.p.modules.length - 1], pu = (prev && prev.ui) || {};
    const pr = PRESETS.find(x => x.id === pu.preset);
    S.p.modules.push({ id: "m" + uid(), item: null, edits: [], ui: {} });
    S.p.cur = S.p.modules.length - 1;
    S.room = (pr && !pr.rooms.includes("main") && pr.rooms[0]) || pu.room || null; S.kq = "";
    S.r = null; S.step = 0; S.screen = "wizard"; S.modal = null;
    render();
  },
  modcopy: el => {
    const i = +el.dataset.i, m = clone(S.p.modules[i]);
    m.id = "m" + uid();
    S.p.modules.splice(i + 1, 0, m);
    if (S.p.cur > i) S.p.cur++;
    changed();
    toast(`Копия — ${mcode(i + 1)}`);
  },
  moddel: async el => {
    const i = +el.dataset.i, m = S.p.modules[i];
    if (S.p.modules.length < 2) return toast("В заказе должен остаться хотя бы один модуль.");
    if (!(await ask(`Удалить модуль ${mcode(i)}${modTitle(i) ? ` «${modTitle(i)}»` : ""}${(m.edits || []).length ? ` вместе с его правками (${m.edits.length})` : ""}?`))) return;
    S.p.modules.splice(i, 1);
    if (S.p.cur > i || S.p.cur >= S.p.modules.length) S.p.cur = Math.max(0, S.p.cur - 1);
    changed();
  },
  modmove: el => {
    const i = +el.dataset.i, j = i + +el.dataset.d, ms = S.p.modules;
    if (j < 0 || j >= ms.length) return;
    [ms[i], ms[j]] = [ms[j], ms[i]];
    if (S.p.cur === i) S.p.cur = j; else if (S.p.cur === j) S.p.cur = i;
    changed();
  },
  matall: () => { // материал текущего модуля — во все модули заказа (корпусным — и фасады, и задняя стенка)
    const it = S.p.item, g = group(it);
    let n = 0;
    S.p.modules.forEach((m, i) => {
      if (i === S.p.cur || !m.item) return;
      const mi = m.item;
      if (it.material) mi.material = clone(it.material); else delete mi.material;
      if (g === "corpus" && group(mi) === "corpus") {
        if (it.front_material) mi.front_material = clone(it.front_material); else delete mi.front_material;
        const b = it.back || {}; // материал стенки — как у этого модуля (и «по умолчанию»), способ установки — свой
        mi.back = { ...(mi.back || {}) };
        for (const k of ["name", "thickness", "sheet"]) { if (b[k] != null) mi.back[k] = clone(b[k]); else delete mi.back[k]; }
        if (!Object.keys(mi.back).length) delete mi.back;
      }
      n++;
    });
    changed();
    toast(`Готово: ${n} ${n % 10 === 1 && n % 100 !== 11 ? "модуль" : [2, 3, 4].includes(n % 10) && ![12, 13, 14].includes(n % 100) ? "модуля" : "модулей"}`);
  },
  unpick: el => { delete S.p.pick[el.dataset.pos]; changed(); },
  tab: el => { if (S.screen !== "result") { recalc(); S.screen = "result"; } S.tab = el.dataset.tab; render(); },
  modal: el => {
    const m = { type: el.dataset.m, pid: el.dataset.pid, pos: el.dataset.pos, i: el.dataset.i };
    if (m.type === "matpick" && el.dataset.key === "part") { // материал детали: после выбора — обратно в окно правки
      const p = S.modal.pid && S.r.parts.find(x => x.pid === S.modal.pid);
      const cnt = document.getElementById("cnt");
      Object.assign(m, { key: "part", ret: { ...S.modal, cnt: cnt ? cnt.value : S.modal.cnt }, q: "", kind: p && /мдф|mdf/.test(casef(p.mat.name)) ? "mdf" : "dsp", t: p ? p.mat.thickness : null });
      return openModal(m);
    }
    if (m.type === "matpick") {
      const key = el.dataset.key, cur = (key === "back" ? (S.p.item.back || {}) : S.p.item[key]) || {};
      const nm = casef(cur.name);
      Object.assign(m, { key, q: "", kind: key === "back" ? "dvp" : /мдф|mdf/.test(nm) ? "mdf" : "dsp", t: key === "back" ? null : cur.thickness || 18 });
    }
    if (m.type === "edgepick") {
      const k = el.dataset.key, e = S.r.edges.find(x => `${x.t} ${x.decor}` === k) || {};
      const sh = S.r.sheets.map(x => x.material).find(x => casef(x).includes(e.decor || "\u0000"));
      const src = sh && ((S.r.price_src || {}).sheets || {})[sh];
      const plate = src && Engine.mats.sheets.find(x => x.code === src.code);
      // поиск сразу по коду декора плиты, если такая кромка есть, иначе — по названию декора («дуб крафт»)
      const code = plate && plate.decor.find(d => Engine.mats.edges.some(x => x.decor.includes(d) && Math.abs(x.t - +el.dataset.t) < 1e-9));
      const words = plate ? plate.name.split(/\s+/).filter(w => /^[А-Яа-яЁёІіЇїЄє]{3,}$/.test(w) && !/^(ДСП|ЛДСП|МДФ|ЛМДФ|лам|плита)$/i.test(w)).slice(0, 2).join(" ") : "";
      const need = (((S.r.price_src || {}).edges || {})[k] || {}).need; // толщина детали + 3 мм, без округления
      Object.assign(m, { ekey: k, t: +el.dataset.t, decor: e.decor || "", w: need || edgeNeed(e.label), q: code || casef(words), q0: code || casef(words) });
    }
    if (m.type === "edgepick" && el.dataset.key === "part") { // своя кромка из каталога для детали (или выбранных)
      const p = S.modal.pid && S.r.parts.find(x => x.pid === S.modal.pid), rows = p ? [p] : massRows(S.modal.sel);
      const cnt = document.getElementById("cnt"), ts = rows.flatMap(x => x.edges.map(Number)).filter(t => t > 0);
      Object.assign(m, { part: true, ekey: null, ret: { ...S.modal, cnt: cnt ? cnt.value : S.modal.cnt }, title: p ? `«${p.name}»` : massTitle(S.modal.sel).toLowerCase(),
        t: ts.length ? Math.max(...ts) : 2, w: rows.length ? Math.max(...rows.map(x => +x.thick)) + 3 : null, q: "" });
    }
    openModal(m);
  },
  mfilt: el => {
    const k = el.dataset.k, v = el.dataset.v;
    S.modal[k] = k === "t" ? (v ? +v : null) : S.modal[k] === v ? "" : v;
    render();
  },
  matset: el => {
    const sh = Engine.mats.sheets.find(x => x.code === el.dataset.code), key = S.modal.key, it = S.p.item;
    if (!sh) return;
    if (key === "self") return SELF.setColor(sh.code);
    if (key === "part") { // правка material выбранной детали (или группы) — как из формы
      S.modal = S.modal.ret;
      render();
      if (pushEdit({ op: "material", material: { name: sh.name, thickness: sh.t, grain: !!sh.grain, ...(sh.sheet ? { sheet: sh.sheet } : {}) } })) {
        toast(`${sh.name} · ${money(sh.price)} грн/лист`);
        render();
      }
      return;
    }
    if (key === "back") it.back = { ...(it.back || {}), name: sh.name, thickness: sh.t, ...(sh.sheet ? { sheet: sh.sheet } : {}) };
    else {
      it[key] = { name: sh.name, thickness: sh.t, grain: !!sh.grain };
      if (sh.sheet) it[key].sheet = sh.sheet;
    }
    if (key === "back" && !sh.sheet) delete it.back.sheet;
    S.modal = null;
    haptic();
    changed();
    toast(`${sh.name} · ${money(sh.price)} грн/лист`);
  },
  edgeset: el => {
    if (S.modal.part) return edgeForParts(Engine.mats.edges.find(x => String(x.code) === el.dataset.code));
    S.p.edge_pick = { ...(S.p.edge_pick || {}), [S.modal.ekey]: el.dataset.code };
    S.modal = null;
    changed();
  },
  eq: el => { S.modal.q = el.dataset.v; render(); },
  edgeclear: () => {
    const ep = { ...(S.p.edge_pick || {}) };
    delete ep[S.modal.ekey];
    S.p.edge_pick = ep;
    S.modal = null;
    changed();
  },
  close: () => { S.modal = S.modal && S.modal.ret ? S.modal.ret : null; render(); }, // из выбора плиты — обратно к детали
  veil: (el, e) => { if (e.target === el) { S.modal = null; render(); } },
  apply: el => {
    const form = el.closest(".opform");
    let op;
    try { op = collect(form); } catch (e) { return toast(e.message); }
    if (Object.keys(op).length < 2 && !["copy"].includes(op.op)) return toast("Заполните, что поменять.");
    if (op.op === "edge" && !op.sides) { // только декор — на торцах, где кромка уже есть
      const p = S.modal && S.r.parts.find(x => x.pid === S.modal.pid), sides = {};
      if (p && op.decor) SIDES.forEach((k, i) => { if (p.edges[i]) sides[k] = p.edges[i]; });
      if (!Object.keys(sides).length) return toast("Выберите кромку хотя бы на одном торце.");
      op.sides = sides;
    }
    if (op.op === "edge" && op.keep) op.keep = "cut";
    if (op.op === "groove" && !op.face) op.face = "лицо";
    if (op.op === "add" && isOrder()) { const am = document.getElementById("addmod"); if (am) S.p.cur = +am.value; } // в какой модуль
    const ge = op.op === "groove" && S.modal && S.modal.gedit ? +S.modal.gedit : 0; // изменить паз = убрать и поставить новый, одним шагом
    const one = op.op === "groove" && S.modal && S.modal.pid && S.r.parts.find(x => x.pid === S.modal.pid);
    const check = one ? (r, pid) => { // такой паз уже есть — движок новый не добавит: «изменить» убрало бы паз
      const q = r.parts.find(x => x.pid === pid);
      return q && q.geo.grooves.length < one.geo.grooves.length + (ge ? 0 : 1) ? "Такой паз на детали уже есть." : "";
    } : null;
    if (pushEdits(ge ? [{ op: "groove", remove: ge }, op] : [op], { check })) {
      if (["add", "fitting", "delete", "copy"].includes(op.op)) S.modal = null;
      else {
        if (ge) S.modal.gedit = null;
        if (!op.count && !(ge && S.p.edits[S.p.edits.length - 2].count)) toast("Готово");
      }
      render();
    }
  },
  "apply-raw": el => {
    const op = JSON.parse(el.dataset.op);
    if (pushEdit(op, { count: !el.hasAttribute("data-nocount") })) {
      if (op.op === "delete") S.modal = null;
      if (op.op === "groove" && S.modal) S.modal.gedit = null; // номера пазов сдвинулись
      if (!op.count) toast("Готово");
      render();
    }
  },
  gedit: el => { S.modal.gedit = el.dataset.n || null; render(); },
  masssel: el => {
    const k = el.dataset.k, v = el.dataset.v;
    S.modal.sel = !k ? null : k === "all" ? { all: true, ...(v ? { module: v } : {}) } : { [k]: v }; // v у «все» — модуль заказа
    S.modal.keep = false;
    render();
  },
  fitpricesave: () => {
    const name = S.modal.pos, raw = document.getElementById("fp").value.trim();
    if (!raw) return ACT.fitpricedel();
    const v = NUMRX.test(raw) ? Number(raw.replace(",", ".")) : NaN;
    if (!Number.isFinite(v) || v < 0) return toast("Цена — число, например 45 или 12,5.");
    S.master.prices = S.master.prices || {};
    S.master.prices.fittings = { ...(S.master.prices.fittings || {}), [name]: v };
    const f = S.r.ok && S.r.fittings.find(x => x.name === name);
    let note = "";
    if (f && f.position && S.p.pick && S.p.pick[f.position]) { delete S.p.pick[f.position]; note = " Выбор варианта из каталога снят."; }
    saveMaster();
    S.modal = null;
    changed();
    const l = S.r.ok && S.r.estimate && S.r.estimate.lines.find(x => x.name === name);
    toast(l && Math.abs(l.price - v) > 0.005
      ? "Своя цена не действует: у связанной позиции выбран вариант — эта берётся той же системы по цене каталога. Снимите тот выбор, чтобы действовала своя."
      : "Сохранено." + note);
  },
  fitpricedel: () => {
    const fit = (S.master.prices || {}).fittings || {};
    delete fit[S.modal.pos];
    saveMaster();
    S.modal = null;
    changed();
  },
  undo: el => {
    if (isOrder()) { // правка модуля — как у изделия, в своём модуле; правка заказа — отдельно
      if (!el.dataset.mod) return undoOrder(+el.dataset.i);
      S.p.cur = modIndex(el.dataset.mod);
    }
    const i = +el.dataset.i, es = S.p.edits || [];
    // адресат каждой более поздней правки — та же строка: её создала та же правка (разделения нумеруются по порядку)
    const bB = Engine.born(eff(S.p, true)), bA = Engine.born({ ...eff(S.p, true), edits: es.filter((_, k) => k !== i) });
    const orig = n => (n == null ? -1 : n <= i ? n : n + 1);
    const dep = bB && bA ? es.map((e, k) => [k + 1, e]).slice(i + 1).filter(([, e]) => e.id && e.id in bB && orig(bA[e.id]) !== bB[e.id]) : [];
    if (dep.length) return toast(`Сначала отмените правки ${dep.map(x => "№" + x[0]).join(", ")}: после отмены они попадут на другую строку.`);
    // более поздние правки должны задеть те же строки и убрать те же пазы («убрать паз №n», группа, копия, название)
    const fB = Engine.effects(eff(S.p, true)), fA = Engine.effects({ ...eff(S.p, true), edits: es.filter((_, k) => k !== i) });
    const sig = x => (x ? JSON.stringify([[...x.rows].sort(), Object.entries(x.removed).sort()]) : "");
    const gdep = fB && fA ? es.map((e, k) => [k + 1, e]).slice(i + 1).filter(([n]) => sig(fB[n]) !== sig(fA[n - 1])) : [];
    if (!fB || !fA) return toast("Не удалось проверить, что отмена не заденет другие правки.");
    if (gdep.length) return toast(`Сначала отмените правки ${gdep.map(x => "№" + x[0]).join(", ")}: после отмены они заденут другие детали или пазы.`);
    const mod = isOrder() ? S.p.modules[S.p.cur].id : undefined; // в заказе — пропуски только этого модуля
    const skipped = r => new Set(r.ok ? r.issues.filter(x => x.code === "EDIT_SKIPPED" && x.module === mod).map(x => +(x.message.match(/^Правка (\d+)/) || [])[1]) : []);
    const oskip = r => new Set(isOrder() && r.ok ? r.issues.filter(x => x.code === "EDIT_SKIPPED" && !x.module) // правки заказа
      .map(x => +(x.message.match(/^Правка заказа (\d+)/) || [])[1]) : []);
    const before = skipped(S.r), obefore = oskip(S.r), old = clone(es);
    S.p.edits = es.filter((_, k) => k !== i);
    recalc();
    const lost = S.r.ok ? [...skipped(S.r)].map(n => (n <= i ? n : n + 1)).filter(n => !before.has(n)) : [];
    const olost = S.r.ok ? [...oskip(S.r)].filter(n => !obefore.has(n)) : [];
    if (!S.r.ok || lost.length || olost.length) {
      const msg = !S.r.ok ? S.r.error : lost.length ? `После отмены не применятся правки ${lost.map(n => "№" + n).join(", ")} — сначала отмените их.`
        : `После отмены не применятся правки всего заказа ${olost.map(n => "№" + n).join(", ")} — сначала отмените их.`;
      S.p.edits = old;
      recalc();
      return toast(msg);
    }
    save();
    render();
  },
  accept: el => {
    const whole = isOrder() && !el.dataset.mod; // замечание всего заказа — правкой заказа, модуля — правкой модуля
    if (isOrder() && el.dataset.mod) S.p.cur = modIndex(el.dataset.mod);
    if (pushEdit({ op: "accept", code: el.dataset.code, key: el.dataset.key }, { order: whole })) render();
  },
  unaccept: el => {
    const drop = es => es.filter(e => !(e.op === "accept" && e.key === el.dataset.key));
    if (isOrder() && !el.dataset.mod) S.p.oedits = drop(S.p.oedits || []);
    else { if (isOrder()) S.p.cur = modIndex(el.dataset.mod); S.p.edits = drop(S.p.edits); }
    changed();
  },
  lightsave: el => {
    const form = el.closest(".opform"), run = {};
    for (const f of form.querySelectorAll("[data-k]")) { const v = readVal(f); if (v !== undefined) run[f.dataset.k] = v; }
    if (!run.part) return toast("Выберите, на каких деталях линия.");
    const before = clone(S.p.item.lighting || []);
    const list = clone(before), i = +S.modal.i;
    if (i >= 0) list[i] = run; else list.push(run);
    S.p.item.lighting = list;
    recalc();
    if (!S.r.ok) { S.p.item.lighting = before; recalc(); return toast(S.r.error); }
    S.modal = null; save(); render();
  },
  lightdel: () => {
    S.p.item.lighting.splice(+S.modal.i, 1);
    if (!S.p.item.lighting.length) delete S.p.item.lighting;
    S.modal = null; changed();
  },
  renamesave: () => {
    const v = document.getElementById("rn").value.trim();
    if (isOrder()) { if (v) S.p.title = v; else delete S.p.title; }
    else if (v) S.p.item.name = v; else delete S.p.item.name;
    S.modal = null; changed();
  },
  parse: () => {
    const text = document.getElementById("plist").value;
    S.paste = text;
    const { parts, bad } = parseList(text);
    if (!parts.length) return toast("Не нашёл ни одной детали: нужны название и два размера в строке.");
    S.p = { id: uid(), name: "", item: { kind: "по деталям", name: "", parts }, template: {}, edits: [], pick: {}, level: "", prices: {},
      ui: { preset: "детали" }, created: Date.now() };
    S.step = 1; S.screen = "wizard"; S.out = null;
    changed();
    if (bad.length) toast(`Не разобрал строк: ${bad.length} — «${bad[0].slice(0, 40)}»`);
  },
  file: async el => {
    const kind = el.dataset.k;
    S.busy = true; render();
    try {
      const out = await Engine.files(eff(), kind);
      if (!out.ok) return toast(out.error);
      if (kind === "viyar") S.out = out;
      for (const f of out.files) await download(f.name, f.b64, kind);
      if (!out.files.length) toast("Файлов нет: всё вводится руками (список ниже).");
    } catch (e) { toast("Не получилось: " + e.message); } finally { S.busy = false; render(); }
  },
  cutpdf: async () => {
    S.busy = true; render();
    try {
      await new Promise(res => setTimeout(res, 30)); // кнопка успевает погаснуть до рисования
      const b = cutPDF(S.r);
      let s = "";
      for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
      const slug = String(S.r.title).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "_").replace(/^_+|_+$/g, "").slice(0, 40);
      await download(`карта_раскроя_${slug || "изделие"}.pdf`, btoa(s), "pdf");
    } catch (e) { toast("Не получилось: " + e.message); } finally { S.busy = false; render(); }
  },
  v3open: () => { V3.toggleAll(); render(); },
  v3explode: () => { V3.explode(); render(); },
  v3dims: () => { V3.dims(); render(); },
  v3fronts: el => { V3.fronts(el.dataset.v); render(); },
  v3view: el => { V3.view(el.dataset.v); render(); },
  v3show: el => { S.modal = null; S.screen = "result"; S.tab = "view"; render(); V3.select(el.dataset.pid); render(); },
  cutzoom: () => { S.cutZoom = !S.cutZoom; render(); },
  copytodo: () => copy(S.out.todo.join("\n")),
  copycard: () => copy(S.r.card),
  savej: async el => {
    const k = el.dataset.k, box = document.getElementById(k === "template" ? "tplj" : "prj");
    let v;
    try { v = box.value.trim() ? JSON.parse(box.value) : {}; } catch (e) { return toast("Это не JSON: " + e.message); }
    if (!isObj(v)) return toast("Нужен объект { … }.");
    const test = Engine.compute({ item: { kind: "шкаф", width: 1000, height: 2400, depth: 600, doors: 2, shelves: 4 },
      template: k === "template" ? v : S.master.template, prices: k === "prices" ? v : S.master.prices });
    if (!test.ok) return toast(test.error);
    S.master[k] = v;
    await saveMaster();
    toast("Сохранено");
  },
};

function back() {
  if (S.modal) { S.modal = null; return render(); }
  if (SELF.back()) return;
  if (S.screen === "wizard") {
    if (S.step > 0 && S.p.item) { S.step--; S.p.step = S.step; return render(); }
    if (isOrder()) return toModules();
    return ACT.home();
  }
  if (S.screen === "result") {
    if (isOrder()) return ACT.home(); // у заказа шаги — у каждого модуля свои: из итога — к списку изделий
    S.screen = "wizard"; S.step = steps().length - 1; return render();
  }
  ACT.home();
}

function parseList(text) {
  const parts = [], bad = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(/^(?:\d+[.)]\s+)?([^\d]*?)[\s:;,–—-]*(\d+(?:[.,]\d+)?)\s*(?:мм)?\s*[xх×*XХ\s]\s*(\d+(?:[.,]\d+)?)\s*(?:мм)?(?:\s*(?:[xх×*XХ,;–—-]|\s)\s*(\d+)\s*(?:шт\.?|pcs)?)?\s*\.?$/i);
    if (!m) { bad.push(line); continue; }
    const n = s => Number(s.replace(",", "."));
    parts.push({ id: newPid(), name: m[1].trim().replace(/[\s:;,–—-]+$/, "") || `Деталь ${parts.length + 1}`, length: n(m[2]), width: n(m[3]), qty: m[4] ? +m[4] : 1 });
  }
  return { parts, bad };
}

async function download(name, b64, kind) {
  const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
  const mime = { xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", csv: "text/csv", viyar: "text/csv",
    pdf: "application/pdf" }[kind];
  const blob = new Blob([bytes], { type: mime });
  try {
    const file = new File([blob], name, { type: mime });
    if (inTG && navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file] }); return; }
  } catch (e) { if (e && e.name === "AbortError") return; }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
}
async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast("Скопировано"); } catch (e) { toast("Не удалось скопировать"); }
}

// ---------- события ----------
$app.addEventListener("click", e => {
  const el = e.target.closest("[data-act]");
  if (!el || el.disabled) return;
  if (el.tagName === "INPUT") return; // переключатели с data-act обрабатываются по change
  const f = ACT[el.dataset.act];
  if (f) f(el, e); // без preventDefault: клик внутри окна (по фону) не должен ломать раскрытие разделов
});
$app.addEventListener("input", e => { // поиск в каталоге: список обновляется на месте, поле не теряет фокус
  const el = e.target;
  if (S.modal && el.id === "cnt") { S.modal.cnt = el.value; return; } // окно перерисуется — число не теряется
  if (el.id === "kq") { // поиск изделия: плитки обновляются на месте
    S.kq = el.value;
    const box = document.getElementById("klist");
    if (box) box.innerHTML = kindTiles();
    document.querySelectorAll(".rooms button").forEach(b => b.classList.toggle("on", !S.kq && b.dataset.v === S.room));
    return;
  }
  if (!S.modal || !["ms", "es"].includes(el.id)) return;
  S.modal.q = el.value;
  const box = document.getElementById(el.id === "ms" ? "mlist" : "elist");
  if (box) box.innerHTML = el.id === "ms" ? matList() : edgeList();
});
$app.addEventListener("change", e => {
  const el = e.target;
  try {
    if (el.dataset.act && el.tagName === "INPUT") return ACT[el.dataset.act](el, e);
    if (el.dataset.bind) {
      const m = el.dataset.bind.match(/^(item\.parts\.\d+\.sides)\.(Д1|Д2|Ш1|Ш2)$/);
      const sides = m && getIn(S.p, m[1]);
      if (sides && sides.all !== undefined) {
        for (const k of SIDES) if (sides[k] === undefined) sides[k] = sides.all;
        delete sides.all;
      }
      setIn(S.p, el.dataset.bind, readVal(el));
      const mb = el.dataset.bind.match(/^item\.(material|front_material|back)\.name$/);
      if (mb && S.p.item[mb[1]]) delete S.p.item[mb[1]].sheet; // размер листа был от плиты каталога
      return changed(el.hasAttribute("data-re"));
    }
    if (el.dataset.matk) {
      const m = S.p.item[el.dataset.matk] || (S.p.item[el.dataset.matk] = { thickness: 18 });
      const type = MAT_TYPES.find(t => (m.name || "").toUpperCase().startsWith(t)) || "ЛДСП";
      m.name = `${type} ${el.value.trim()}`.trim();
      delete m.sheet; // размер листа был от плиты каталога
      return changed();
    }
    if (el.dataset.mbind) {
      setIn(S.master, el.dataset.mbind, readVal(el));
      saveMaster();
      if (S.p) recalc();
      return;
    }
    const price = (sect, key) => {
      const raw = el.value.trim();
      const v = raw === "" ? undefined : NUMRX.test(raw) ? Number(raw.replace(",", ".")) : NaN;
      S.master.prices = S.master.prices || {};
      S.master.prices[sect] = S.master.prices[sect] || {};
      if (v === undefined) delete S.master.prices[sect][key];
      else if (!Number.isFinite(v) || v < 0) return toast("Цена — число, например 1450 или 18,5.");
      else S.master.prices[sect][key] = v;
      saveMaster();
      changed();
    };
    if (el.dataset.sheet) return price("sheets", el.dataset.sheet);
    if (el.dataset.edgep) return price("edge", el.dataset.edgep);
    if (el.dataset.fit) {
      const v = el.value.trim();
      if (!/^\d+$/.test(v)) return toast("Количество — целое число, 0 — убрать.");
      if (pushEdit({ op: "fitting", name: el.dataset.fit, qty: +v })) render();
    }
  } catch (err) { toast(err.message); }
});

// ---------- запуск ----------
async function loadKey(key) { // null — данных нет; испорченные — тоже null (их не прочитать); сбой связи — три попытки
  let err;
  for (let i = 0; i < 3; i++) {
    try { return await Store.get(key); } catch (e) {
      if (e instanceof SyntaxError) return null;
      err = e;
      await new Promise(r => setTimeout(r, 700 * (i + 1)));
    }
  }
  throw err;
}
async function rebuildList() {
  const ids = (await Store.keys()).filter(k => /^p_[0-9a-z]+$/.test(k)).map(k => k.slice(2));
  const rows = [];
  for (const id of ids) {
    const p = await loadKey("p_" + id); // сбой связи — не собирать неполный список (throw), испорченный — пропустить
    if (p && isObj(p)) rows.push({ id, name: p.name || "Без названия", updated: p.updated || 0 });
  }
  return rows;
}
async function start() {
  if (tg) {
    tg.ready();
    tg.expand();
    tg.BackButton.onClick(back);
  }
  if (BUILD !== "dev") {
    fetch(`version.json?t=${Date.now()}`).then(r => r.json()).then(v => {
      if (v.build && v.build !== BUILD && sessionStorage.getItem("fr_reload") !== v.build) {
        sessionStorage.setItem("fr_reload", v.build);
        location.reload();
      }
    }).catch(() => {});
  }
  const say = m => { S.msg = m; render(); };
  try { // сбой чтения — не «пусто»: иначе первая же запись затёрла бы список изделий и настройки
    let [list, master] = await Promise.all([loadKey("idx"), loadKey("master")]);
    if (!Array.isArray(list)) { // списка нет или он испорчен — собрать по самим изделиям
      list = await rebuildList();
      if (list.length) Store.set("idx", list).catch(() => {});
    }
    S.list = list.sort((a, b) => b.updated - a.updated);
    S.master = master && isObj(master) ? { template: master.template || {}, prices: master.prices || {}, ...(["self", "master"].includes(master.mode) ? { mode: master.mode } : {}) } : S.master;
  } catch (e) {
    console.error(e);
    S.screen = "fatal";
    S.msg = "Не прочитались сохранённые изделия: " + (e.message || e) + ". Откройте приложение ещё раз — ничего не потеряно.";
    return render();
  }
  try {
    await Engine.init(say);
  } catch (e) {
    console.error(e);
    S.screen = "fatal";
    S.msg = "Не загрузился расчёт: " + (e.message || e) + ". Проверьте интернет и откройте ещё раз.";
    return render();
  }
  S.screen = "home";
  if (!fromLink()) render();
}
// изделие из бота: ?p= — проект {"item", "edits"} в JSON, сжатый zlib, base64url (bot/flow.py → pack)
function fromLink() {
  const token = new URLSearchParams(location.search).get("p");
  if (!token) return false;
  history.replaceState(null, "", location.pathname + location.hash); // при перезагрузке второй раз не открывать
  let p = null;
  try {
    Engine.py.globals.set("P_LINK", token);
    p = JSON.parse(Engine.py.runPython('import base64, zlib\nzlib.decompress(base64.urlsafe_b64decode(P_LINK + "=" * (-len(P_LINK) % 4))).decode("utf-8")'));
  } catch (e) { console.error(e); }
  if (isObj(p) && isObj(p.plan) && (S.master.mode !== "master" || !isObj(p.item)) && SELF.fromBot(p.plan)) return true;
  if (!isObj(p) || !isObj(p.item)) { toast("Изделие из бота не открылось: ссылка повреждена."); return false; }
  S.p = { id: uid(), name: "", item: p.item, template: {}, edits: Array.isArray(p.edits) ? p.edits : [], pick: {}, level: "",
    prices: {}, ui: {}, created: Date.now() };
  S.out = null; S.tab = "checks"; S.fromSingle = null; S.room = null; S.kq = "";
  recalc(); save(); // сразу в «Мои изделия»
  S.screen = S.r && S.r.ok ? "result" : "wizard";
  S.step = 1;
  render();
  return true;
}
Object.assign(ACT, SELF.acts);
Object.assign(MODALS, SELF.modals);
window.addEventListener("error", e => { if (S.screen !== "loading") toast("Ошибка: " + e.message); });
start();
