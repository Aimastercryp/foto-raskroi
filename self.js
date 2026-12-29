"use strict";
/* Простой путь — «Делаю сам»: что хочу → мои размеры → моя техника → мой цвет → готово (заказать, купить, собрать).
   Ни одного слова «модуль», «кромка», «паз»: подгоняет движок (raskroi/kitchen.py, fit.py), здесь только вопросы и показ.
   Проект — обычный: в подробном режиме мастера открывается и правится целиком. Что выбрал человек, лежит в p.plan:
   {what: "kitchen" | "item", preset, spec, col: {front, front_up, body, top}, out: {notes, fix, buy, check}, made}.
   Файл грузится раньше app.js: к его функциям обращаемся только изнутри своих. */

const SELF = (() => {
  // page: home-страницы what | more | photo, шаги step; готовая мебель — вкладки done | order | hard | build
  // open — раскрытая строка, tab — вид крепежа (buy | where), row — выбранная строка крепежа или шаг, glass — смотреть сквозь дверцы,
  // edit — зашли в шаги поправить готовую мебель
  const st = { page: "done", n: 0, slot: "front", err: null, photo: null, near: [], kept: false, room: "main", guide: null,
    open: "", tab: "buy", row: "", glass: false, edit: false, tone: "" };
  let PAL = [], TOPS = [];

  // ---------- размеры: человек мерит рулеткой — в сантиметрах ----------
  const cm = mm => fmt(Math.round(+mm) / 10);
  const cmText = s => String(s ?? "").replace(/ Размер вводится в миллиметрах[^.]*\./, "")
    .replace(/от (\d+) до (\d+) мм/g, (_, a, b) => `от ${a / 10} до ${b / 10} см`)
    .replace(/(\d+(?:[.,]\d+)?(?:×\d+(?:[.,]\d+)?)*) мм/g, (m, x) => {
      const v = x.split("×").map(q => +q.replace(",", "."));
      return v.every(q => q >= 100) ? `${v.map(q => fmt(q / 10)).join("×")} см` : m;
    });
  // «320», «3200», «3,2» → мм. Пишут кто как привык: берём ту единицу, при которой размер ближе к нынешнему
  function toMM(raw, cur, lo, hi) {
    const m = String(raw).trim().toLowerCase().replace(/\s+/g, "").match(/^(\d+(?:[.,]\d+)?)(мм|mm|см|cm|м|m)?$/);
    if (!m) return null;
    const v = +m[1].replace(",", ".");
    if (m[2]) return v * { "мм": 1, mm: 1, "см": 10, cm: 10, "м": 1000, m: 1000 }[m[2]];
    // у поля написано «см» — так и понимаем; миллиметры и метры — только когда в сантиметрах вышла бы нелепость
    return [v * 10, v, v * 1000].find(x => x >= lo && x <= hi) ?? v * 10;
  }
  const LIM = { wall: [900, 8000], ceiling: [2000, 4500], w: [200, 6000], h: [150, 3500], d: [120, 1200],
    fridge_w: [450, 950], fridge_h: [800, 2200], fridge_d: [450, 800] };

  // ---------- цвет ----------
  const sheet = code => Engine.mats.sheets.find(x => x.code === code);
  const matOf = code => {
    const s = sheet(code);
    return s ? { name: s.name, thickness: s.t, grain: !!s.grain, ...(s.sheet ? { sheet: s.sheet } : {}) } : undefined;
  };
  const BACK = "29558"; // задняя стенка: белая, 2,5 мм — есть в каталоге с ценой
  const pal = code => PAL.find(x => x.code === code);
  const colorName = code => (pal(code) || {}).t || (sheet(code) || {}).name || "";
  const rgb = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
  function lab(c) { // цвета сравниваем так, как их различает глаз
    const l = c.map(v => { v /= 255; return v > 0.04045 ? ((v + 0.055) / 1.055) ** 2.4 : v / 12.92; });
    const x = (0.4124 * l[0] + 0.3576 * l[1] + 0.1805 * l[2]) / 0.9505, y = 0.2126 * l[0] + 0.7152 * l[1] + 0.0722 * l[2],
      z = (0.0193 * l[0] + 0.1192 * l[1] + 0.9505 * l[2]) / 1.089;
    const f = t => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
    return [116 * f(y) - 16, 500 * (f(x) - f(y)), 200 * (f(y) - f(z))];
  }
  const nearest = (c, list) => {
    const a = lab(c), d = h => { const b = lab(rgb(h)); return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]); };
    return [...list].sort((p, q) => d(p.hex) - d(q.hex));
  };
  function frontEdge(codes) { // кромка фасадов — самая толстая из тех, что продаются в тон этим плитам
    const has = (code, t) => { const s = sheet(code); return s && Engine.mats.edges.some(e => Math.abs(e.t - t) < 1e-9 && e.w >= 21 && e.decor.some(d => s.decor.includes(d))); };
    return [2, 1].find(t => codes.every(c => has(c, t))) || 0.8;
  }

  // ---------- план → проект ----------
  const plan = () => S.p && S.p.plan;
  const isKitchen = () => plan() && plan().what === "kitchen";
  const preset = () => (plan().item ? { item: plan().item } : PRESETS.find(x => x.id === plan().preset)); // item — изделие с фото, от бота
  const steps = () => (isKitchen() ? [["wall", "Стена"], ["tech", "Техника"], ["color", "Цвет"]]
    : group(preset().item) === "table" ? [["size", "Размеры"], ["color", "Цвет"]] : [["size", "Размеры"], ["inside", "Внутри"], ["color", "Цвет"]]);
  const sig = p => { // отпечаток: правил ли человек детали в подробном режиме
    const s = JSON.stringify([isOrder(p) ? p.modules.map(m => [m.id, m.item, m.edits]) : [p.item, p.edits], p.oedits || []]);
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = (h * 33 ^ s.charCodeAt(i)) >>> 0;
    return h.toString(36) + s.length.toString(36);
  };
  function build() { // ответы → мебель. Не помещается — причина и замены в st.err, прежняя мебель остаётся на экране
    const p = S.p, pl = p.plan, c = pl.col, front = c.front || c.body;
    const mats = { body: matOf(c.body), front: matOf(front), back: matOf(BACK) };
    if (isKitchen()) Object.assign(mats, { front_up: matOf(c.front_up || front), top: { name: c.top } });
    const spec = { ...pl.spec, mats, ...(isKitchen() ? {} : { item: preset().item, title: preset().item.name || preset().t || "" }) };
    const k = Engine.call("api.simple(json.loads(W), json.loads(P))", { W: isKitchen() ? "kitchen" : "item", P: spec });
    if (!k.ok) { st.err = { error: cmText(k.error), fix: k.fix || [] }; return false; }
    st.err = null;
    st.guide = null;
    for (const x of ["item", "edits", "ui", "step", "modules", "cur", "oedits", "title", "room"]) delete p[x];
    if (k.modules) {
      Object.assign(p, { modules: k.modules.map(m => ({ id: m.id, item: m.item, edits: m.edits || [], ui: {} })), cur: 0,
        oedits: k.edits || [], title: k.title, room: k.room });
      bindOrder(p);
    } else Object.assign(p, { item: k.item, edits: [], ui: { preset: pl.preset } });
    p.template = { edges: { front: frontEdge([front, ...(isKitchen() ? [c.front_up || front] : [])]) } };
    p.pick = p.pick || {};
    pl.out = { notes: k.notes || [], fix: k.fix || [], buy: k.buy || [], check: k.check || [], ...(k.inside ? { inside: k.inside } : {}), ...(k.drawers != null ? { drawers: k.drawers } : {}) };
    recalc();
    pl.made = sig(p);
    return true;
  }
  async function mayChange() { // детали правили руками — подгонка их затрёт: предупредить один раз
    const pl = plan();
    if (!pl.made || pl.made === sig(S.p)) return true;
    if (!(await ask("Детали меняли в подробном режиме. Новая подгонка соберёт мебель заново, и те правки пропадут. Продолжить?"))) return false;
    pl.made = sig(S.p);
    return true;
  }
  async function change(fn) {
    if (!(await mayChange())) return render();
    fn(plan());
    haptic();
    build();
    if (st.kept && !st.err) save(); // не помещается — в проекте остаётся последняя мебель, которая помещалась
    render();
  }
  function begin(what, id, extra = {}, seen = null, hex = {}) { // seen, hex — изделие и цвета, которые бот узнал на фото
    const white = PAL[0].code;
    const it = what === "item" ? seen || PRESETS.find(x => x.id === id).item : null;
    const as = (k, list, key) => (/^#[0-9a-f]{6}$/i.test(hex[k] || "") ? nearest(rgb(hex[k]), list)[0][key] : "");
    S.p = { id: uid(), name: "", template: {}, pick: {}, level: "", prices: {}, created: Date.now(), plan: { what, preset: id || "", ...(seen ? { item: seen } : {}),
      spec: what === "kitchen" ? { wall: 3000, ceiling: 2700, worktop: 860, fridge_w: 600, fridge_h: 1850, fridge_d: 650, ...extra } : { w: it.width, h: it.height, d: it.depth, ...extra },
      col: { body: as("body", PAL, "code") || (what === "item" && as("front", PAL, "code")) || white, front: as("front", PAL, "code") || white,
        front_up: as("front_up", PAL, "code"), top: as("top", TOPS, "t") || TOPS[0].t } } };
    Object.assign(st, { page: "step", n: 0, slot: what === "kitchen" ? "front" : "body", err: null, near: [], kept: false, open: "", edit: false, tone: "" });
    S.r = null; S.out = null; S.fromSingle = null; S.modal = null;
    S.screen = "self";
    build();
    if (st.photo) keepPhoto();
    render();
  }

  function fromBot(pl) { // ссылка бота: ответы, угаданные по фото; размеры и остальное человек подправит на шагах
    const it = pl.item, spec = isObj(pl.spec) ? pl.spec : {}, hex = isObj(pl.hex) ? pl.hex : {};
    st.photo = null;
    if (pl.what === "kitchen") begin("kitchen", "", spec, null, hex);
    else if (pl.what === "item" && isObj(it) && ["corpus", "table"].includes(group(it)) && [it.width, it.height, it.depth].every(x => +x > 0)) begin("item", "", {}, it, hex);
    else return false;
    return true;
  }

  // ---------- фото: остаётся в телефоне ----------
  const imgKey = id => "frimg_" + id;
  function keepPhoto() { try { localStorage.setItem(imgKey(S.p.id), st.photo); } catch (e) { /* нет места — фото только на этот раз */ } }
  function forget(id) { try { localStorage.removeItem(imgKey(id)); } catch (e) { /* нечего убирать */ } }
  function loadPhoto(id) { try { return localStorage.getItem(imgKey(id)); } catch (e) { return null; } }
  function readPhoto(file) {
    return new Promise((res, rej) => {
      const url = URL.createObjectURL(file), im = new Image();
      im.onload = () => {
        const k = Math.min(1, 1100 / Math.max(im.naturalWidth, im.naturalHeight)), c = document.createElement("canvas");
        c.width = Math.max(1, Math.round(im.naturalWidth * k)); c.height = Math.max(1, Math.round(im.naturalHeight * k));
        c.getContext("2d").drawImage(im, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        res(c.toDataURL("image/jpeg", 0.82));
      };
      im.onerror = () => { URL.revokeObjectURL(url); rej(new Error("Картинка не открылась. Пришлите скриншот или JPG.")); };
      im.src = url;
    });
  }
  function colorAt(im, fx, fy) { // средний цвет пятна под пальцем; середина ряда — блик и щель не мешают
    const c = document.createElement("canvas"), w = c.width = im.naturalWidth, h = c.height = im.naturalHeight, r = Math.max(3, Math.round(Math.min(w, h) * 0.015));
    const g = c.getContext("2d", { willReadFrequently: true });
    g.drawImage(im, 0, 0);
    const x = Math.min(Math.max(Math.round(fx * w) - r, 0), Math.max(w - 2 * r, 0)), y = Math.min(Math.max(Math.round(fy * h) - r, 0), Math.max(h - 2 * r, 0));
    const d = g.getImageData(x, y, Math.min(2 * r, w), Math.min(2 * r, h)).data, ch = [[], [], []];
    for (let i = 0; i < d.length; i += 4) for (let k = 0; k < 3; k++) ch[k].push(d[i + k]);
    return ch.map(a => a.sort((p, q) => p - q)[a.length >> 1]);
  }

  // ---------- кусочки ----------
  const opt = (key, label, list, cur, small = "") => `<div class="row col">${label || small ? `<div class="lbl">${label}${small ? `<small>${small}</small>` : ""}</div>` : ""}
    <div class="seg">${list.map(([v, t]) => `<button data-act="sset" data-k="${key}" data-v='${esc(JSON.stringify(v))}' class="${cur === v ? "on" : ""}">${t}</button>`).join("")}</div></div>`;
  const num = (key, label, small = "") => `<div class="row"><div class="lbl">${label}${small ? `<small>${small}</small>` : ""}</div>
    <span class="field"><input class="inp" data-act="snum" data-k="${key}" inputmode="decimal" value="${plan().spec[key] == null ? "" : cm(plan().spec[key])}"><span class="unit">см</span></span></div>`;
  // вопрос строкой: видно, что выбрано; нажали — варианты. Так весь шаг умещается на одном экране
  const fold = (id, label, value, body, cls = "") => `<div class="q ${cls} ${st.open === id ? "open" : ""}"><button class="qh" data-act="sopen" data-id="${esc(id)}" aria-expanded="${st.open === id}">
    <span class="t">${label}</span><span class="v">${value}</span><i></i></button>${st.open === id ? `<div class="qb">${body}</div>` : ""}</div>`;
  const pick1 = (key, label, list, cur, small = "") => fold(key, label, (list.find(([v]) => v === cur) || ["", "—"])[1], opt(key, small, list, cur));
  const bar = (html, sum = "") => `<div class="bar"><div class="in">${sum ? `<div class="sum">${sum}</div>` : ""}<div class="acts">${html}</div></div></div>`;
  const backBtn = `<button class="btn ghost" data-act="sback">Назад</button>`;
  const ICON = { // рисунки изделий: 48×40, линии цветом текста
    kitchen: "M3 5h28v11H3zM12 5v11M21 5v11M3 23h28v13H3zM12 23v13M21 23v13M35 5h10v31H35zM35 20h10",
    wardrobe: "M9 3h30v33H9zM24 3v33M21 18v5M27 18v5M12 36v2M36 36v2",
    chest: "M8 9h32v25H8zM8 17h32M8 25.500h32M21 13h6M21 21h6M21 30h6M11 34v4M37 34v4",
    tv: "M10 5h28v16H10zM3 25h42v10H3zM17 25v10M31 25v10M7 35v3M41 35v3",
    shelf: "M10 3h28v34H10zM10 11.500h28M10 20h28M10 28.500h28",
    shoes: "M8 9h32v26H8zM8 18h32M8 26.500h32M12 35v3M36 35v3",
    desk: "M3 11h42v3H3zM6 14v23M42 14v23M28 14v9h14",
    night: "M12 14h24v20H12zM12 24h24M21 19h6M21 29h6M15 34v4M33 34v4M20 14l1.500-8h5L28 14",
    wall: "M6 8h36v18H6zM18 8v18M30 8v18M3 4h42", more: "M9 20a3 3 0 1 0 6 0a3 3 0 1 0-6 0M21 20a3 3 0 1 0 6 0a3 3 0 1 0-6 0M33 20a3 3 0 1 0 6 0a3 3 0 1 0-6 0",
  };
  const icon = k => `<svg class="ico" viewBox="0 0 48 40" aria-hidden="true"><path d="${ICON[k]}"/></svg>`;
  const MAIN = [["", "Кухня", "kitchen"], ["шкаф", "Шкаф", "wardrobe"], ["комод", "Комод", "chest"], ["тв тумба", "Тумба под ТВ", "tv"],
    ["стеллаж", "Стеллаж", "shelf"], ["обувница", "Обувница", "shoes"], ["письменный", "Стол", "desk"], ["прикроватная", "Прикроватная тумба", "night"],
    ["навесной", "Навесной шкаф", "wall"]];
  const whatTiles = () => `<div class="stiles">${MAIN.map(([id, t, ic]) => `<button class="stile" data-act="${id ? "sitem" : "skitchen"}" data-id="${esc(id)}">${icon(ic)}<b>${t}</b></button>`).join("")}
    <button class="stile" data-act="smore">${icon("more")}<b>Другое</b></button></div>`;
  const photoBtn = (t, cls = "btn") => `<label class="${cls} filebtn">${t}<input type="file" accept="image/*" data-act="sphoto"></label>`;
  const modeSeg = () => `<div class="seg modes"><button data-act="smode" data-v="self" class="${S.master.mode === "self" ? "on" : ""}">Делаю сам</button>
    <button data-act="smode" data-v="master" class="${S.master.mode === "self" ? "" : "on"}">Я мастер</button></div>`;

  // ---------- экраны до проекта ----------
  function welcome() {
    return `<h1 style="margin-top:18px">Мебель под ваш размер</h1>
      <p class="sub">Из картинки или с нуля — до готового заказа деталей. Кто вы?</p>
      <button class="bigcard" data-act="smode" data-v="self">${icon("kitchen")}<span><b>Делаю сам</b>
        <small>Ремонт, хочу не переплачивать. Введу размеры и технику, выберу цвет — программа всё подгонит, скажет, что заказать и как собрать.</small></span></button>
      <button class="bigcard" data-act="smode" data-v="master">${icon("chest")}<span><b>Я мастер</b>
        <small>Детали, кромка, пазы, раскрой, смета и файлы для Viyar. Каждый размер правится вручную.</small></span></button>
      <p class="hint" style="margin:10px 6px">Режим меняется в любой момент на главном экране.</p>`;
  }
  const list = () => (S.list.length ? `<h2>Мои проекты</h2><div class="sec">${S.list.map(x => `<div class="item">
      <button class="link t" style="text-align:left;color:var(--text)" data-act="open" data-id="${x.id}"><b>${esc(x.name)}</b>
        <small>${new Date(x.updated).toLocaleString("ru-RU", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}</small></button>
      <button class="link danger x" data-act="del" data-id="${x.id}" title="Удалить">✕</button></div>`).join("")}</div>` : "");
  const home = () => `${modeSeg()}
    <h1>Мебель под ваш размер</h1>
    <p class="sub">Понравилась картинка — загрузите её. Или выберите, что нужно.</p>
    ${photoBtn("Загрузить фото или скриншот")}
    <h2>Что делаем</h2>${whatTiles()}${list()}`;
  const PAGE = {
    what: () => `<h1>Быстрый старт</h1><p class="sub">Размеры и техника — программа соберёт заказ сама, дальше правьте любую деталь.</p>${whatTiles()}
      ${bar(`<button class="btn ghost" data-act="home">Назад</button><span></span>`)}`,
    more: () => `<h1>Другая мебель</h1>
      <div class="rooms">${ROOMS.map(r => `<button data-act="sroom" data-v="${r.id}" class="${st.room === r.id ? "on" : ""}">${esc(r.t)}</button>`).join("")}</div>
      <div class="tiles">${PRESETS.filter(x => x.rooms.includes(st.room) && group(x.item) !== "parts").map(x => `<button class="tile" data-act="sitem" data-id="${esc(x.id)}">
        <b>${esc(x.t)}</b><span>${cm(x.item.width)}×${cm(x.item.height)}×${cm(x.item.depth)} см — подгоните под себя</span></button>`).join("")}</div>
      ${bar(`${backBtn}<span></span>`)}`,
    photo: () => `<h1>Что на фото?</h1><img class="sphoto" src="${st.photo}" alt="Ваше фото">
      <p class="sub">Выберите похожее. Размеры, техника и цвет — дальше, цвет можно взять прямо с этой картинки.${inTG ? " Если отправить фото боту в чат, он сам узнает, что где стоит." : ""}</p>${whatTiles()}
      ${bar(`${backBtn}${photoBtn("Другое фото", "btn ghost")}`)}`,
    step: () => {
      const all = steps(), [id, title] = all[st.n] || all[0], last = st.n >= all.length - 1;
      return `<div class="sdots">${all.map(([, t], i) => `<button data-act="sgo" data-n="${i}" class="${i === st.n ? "on" : i < st.n || st.edit ? "done" : ""}">${t}</button>`).join("")}</div>
        ${view("mini")}
        ${trouble()}
        <h1>${{ wall: "Ваша стена", tech: "Ваша техника", color: "Ваш цвет", size: "Ваши размеры", inside: "Что внутри" }[id] || title}</h1>${id === "wall" ? `<p class="sub">Пока считаем прямую кухню — вдоль одной стены. Угловая будет позже.</p>` : ""}
        ${STEPS[id]()}
        ${bar(`${backBtn}<button class="btn" data-act="snext" ${st.err && (last || st.edit) ? "disabled" : ""}>${last || st.edit ? "Готово" : "Далее"}</button>`,
          !st.err && S.r && S.r.ok && S.r.estimate ? `Материалы примерно ${Math.round(S.r.estimate.total).toLocaleString("ru-RU")} грн` : "")}`;
    },
    done: () => {
      const r = S.r, ok = r && r.ok, est = ok && r.estimate, pl = plan(), g = ok ? guide() : {}, h = g.hardware;
      const parts = ok ? r.parts.reduce((a, p) => a + p.qty, 0) : 0, plates = ok ? r.sheets.reduce((a, s) => a + s.sheets, 0) : 0;
      const of = (...ks) => (h ? h.items.filter(x => ks.includes(x.kind)).reduce((a, x) => a + x.n, 0) : 0);
      const hard = [[of("conf"), CONF], [h ? h.screws : 0, SCREW], [of("hinge"), ["петля", "петли", "петель"]], [of("slide"), ["пара направляющих", "пары направляющих", "пар направляющих"]]]
        .filter(x => x[0]).map(x => plural(...x)).join(", ");
      return `<button class="link up" data-act="home">‹ Все проекты</button>
        <h1>${esc(cmText(title()))}</h1>
        ${ok ? view("big") : bannerHTML()}
        ${ok ? viewBar() : ""}
        ${notes()}
        ${pl ? `<h2>Поменять</h2><div class="btns three">${steps().map(([, t], i) => `<button class="btn ghost" data-act="sgo" data-n="${i}">${t}</button>`).join("")}</div>`
          : `<div class="btns"><button class="btn ghost" data-act="sdetail">Изменить размеры и детали</button></div>`}
        ${ok ? `<h2>Что дальше</h2><div class="sec">
          ${next("order", "1", "Заказать детали", `${plural(parts, ["деталь", "детали", "деталей"])}, ${plural(plates, ["лист", "листа", "листов"])} плиты. Распилят и закромят по вашим размерам`)}
          ${next("hard", "2", "Купить крепёж", hard || "Списком, с количеством")}
          ${next("build", "3", "Собрать", g.modules && g.modules.length > 1 ? `${plural(g.modules.length, ["шкаф", "шкафа", "шкафов"])}, каждый по шагам` : "По шагам, с 3D-схемой")}</div>` : ""}
        ${est ? cost(est) : ""}
        <div class="btns"><button class="btn ghost" data-act="sdetail">Подробно: каждая деталь, раскрой, смета</button></div>
        ${tabs()}`;
    },
    order: () => {
      const r = S.r, pl = plan(), chk = (pl && pl.out && pl.out.check) || [], o = S.out, src = (r.price_src || {}).sheets || {};
      const nf = m => ((o && o.files) || []).map((f, i) => (f.material === m ? i + 1 : 0)).filter(Boolean); // номера скачанных файлов этой плиты
      const li = (n, t, d) => `<div class="item"><span class="num1">${n}</span><span class="t"><b>${t}</b><small>${d}</small></span></div>`;
      return `<h1>Заказать детали</h1>
        <p class="sub">Viyar распилит плиту и наклеит кромку по этим файлам. Вам привезут готовые детали.</p>
        <h2>До заказа проверьте</h2><div class="sec"><ul class="todo">
          <li>Ещё раз измерьте место: внизу, посередине и вверху. Берите меньшее число.</li>
          ${chk.map(x => `<li>${esc(cmText(x))}</li>`).join("")}</ul>
          ${chk.length ? `<p class="hint" style="margin:0 0 10px">Размеры техники — в её инструкции, раздел «Встраивание». У разных моделей они отличаются.</p>` : ""}</div>
        ${r.blocked ? `<div class="note error">В мебели есть ошибка, файлы не создаются. ${esc((r.issues.find(i => i.level === "error" && !i.accepted) || {}).message || "")}</div>` : ""}
        <h2>Как заказать</h2><div class="sec">
          ${li(1, "Скачайте файлы", "По одному на каждую плиту.")}
          <button class="btn" style="margin:2px 0 12px" data-act="file" data-k="viyar" ${r.blocked || S.busy ? "disabled" : ""}>Скачать файлы</button>
          ${li(2, "Зайдите на viyar.pro", "Войдите или зарегистрируйтесь, создайте проект «Плитні матеріали».")}
          ${li(3, "Добавьте плиты по коду", r.sheets.map(s => { const x = src[s.material]; return `${x && x.code ? `<b class="code">${esc(x.code)}</b> ` : ""}${esc(s.material)} — ${s.sheets} л.${nf(s.material).length ? ` <b class="code">→ файл ${nf(s.material).join(", ")}</b>` : ""}`; }).join("<br>"))}
          ${li(4, "Загрузите файлы", `«Деталі → Імпорт з текстового файлу»: файл к своей плите${o && o.files ? " — номера в шаге 3" : ""}.`)}
          ${li(5, "Сверьте и оформите", "Число деталей и листов должно совпасть. Про отверстия под петли спросите услугу «Присадка» — так проще, чем сверлить самому.")}</div>
        ${o && o.todo && o.todo.length ? `<h2>Это файл не передаёт — отметьте на сайте руками</h2><div class="sec"><ul class="todo">${o.todo.map(t => `<li>${esc(t)}</li>`).join("")}</ul></div>` : ""}
        <h2>Если пилить не в Viyar</h2><div class="btns two"><button class="btn ghost" data-act="file" data-k="xlsx" ${S.busy ? "disabled" : ""}>Список деталей (Excel)</button>
          <button class="btn ghost" data-act="cutpdf" ${S.busy ? "disabled" : ""}>Схема распила (PDF)</button></div>
        ${tabs()}`;
    },
    hard: () => {
      const g = guide(), h = g.hardware;
      if (!g.ok) return `<h1>Крепёж</h1><div class="note error">${esc(g.error)}</div>${tabs()}`;
      return `<h1>Крепёж</h1>
        <div class="seg modes"><button data-act="stab" data-v="buy" class="${st.tab === "buy" ? "on" : ""}">Что купить</button>
          <button data-act="stab" data-v="where" class="${st.tab === "where" ? "on" : ""}">Куда ставить</button></div>
        ${st.tab === "buy" ? shop(h) : places(h)}
        ${tabs()}`;
    },
    build: () => {
      const g = guide();
      if (!g.ok) return `<h1>Сборка</h1><div class="note error">${esc(g.error)}</div>${tabs()}`;
      const many = g.modules.length > 1, did = Object.fromEntries(Object.entries(S.p.did || {}).filter(([k, v]) => { // детали шага поменяли — отметка снимается
        const [at, t] = [k.slice(0, k.indexOf("/")), k.slice(k.indexOf("/") + 1)], x = stepsAt(g, at).find(y => y.t === t);
        if (x && v === 1) v = S.p.did[k] = stepSig(x); // отметка прежней версии
        return x && v === stepSig(x); }));
      const list = (xs, at) => xs.map((x, i) => { const key = `${at}/${i}`; return `<div class="step1 ${st.row === key ? "on" : ""} ${did[`${at}/${x.t}`] ? "did" : ""}">
        <button class="num1" data-act="sdid" data-id="${esc(`${at}/${x.t}`)}" title="Отметить: сделано" aria-label="Отметить шаг">${did[`${at}/${x.t}`] ? "✓" : i + 1}</button>
        <button class="t" data-act="srow" data-id="${key}" data-at="${esc(at)}" data-pids="${esc(JSON.stringify(x.pids || []))}"><b>${esc(x.t)}</b><span>${esc(cmText(x.d))}</span>${chips(x.need || [], g.hardware)}</button></div>`; }).join("");
      const ready = (xs, at) => { const n = xs.filter(x => did[`${at}/${x.t}`]).length; return n === xs.length ? "готов" : n ? `${n} из ${xs.length}` : plural(xs.length, ["шаг", "шага", "шагов"]); };
      return `<h1>Сборка</h1>${view("mini")}${viewBar(true)}
        <p class="sub">Нажмите на шаг — покажу эти детали на схеме. Номер шага — отметка «сделано».</p>
        <div class="sec">${fold("tools", "Инструмент", "", `<ul class="todo">${g.tools.map(x => `<li>${esc(x)}</li>`).join("")}</ul>`)}</div>
        <h2>Сначала</h2><div class="sec">${list(g.before, "до")}</div>
        <h2>${many ? "Каждый шкаф" : "Сборка"}</h2>
        ${many ? `<div class="sec">${g.modules.map(m => fold(`m:${m.id}`, `<span><b>${esc(modName(m))}</b><small>${esc(cmText(`${m.title} мм`).slice(modName({ title: m.title }).length + 1))}</small></span>`, ready(m.steps, m.id), list(m.steps, m.id), "short")).join("")}</div>`
          : g.modules.length ? `<div class="sec">${list(g.modules[0].steps, "один")}</div>` : `<p class="sub">Это набор деталей — порядок сборки зависит от вашей задумки.</p>`}
        ${g.after.length ? `<h2>На месте</h2><div class="sec">${list(g.after, "после")}</div>` : ""}
        ${tabs()}`;
    },
  };
  // ---------- крепёж: сколько, что это и к какой детали ----------
  const CONF = ["конфирмат", "конфирмата", "конфирматов"], SCREW = ["саморез", "самореза", "саморезов"];
  const plural = (n, f) => { const k = n % 100; return `${n} ${k > 10 && k < 20 ? f[2] : n % 10 === 1 ? f[0] : n % 10 >= 2 && n % 10 <= 4 ? f[1] : f[2]}`; };
  const units = (n, u) => (u === "пар" ? plural(n, ["пара", "пары", "пар"]) : `${n} ${u}`);
  const HW = { // рисунки крепежа 24×24
    conf: "M8 3h8v4H8zM12 7v14M9 10l6 2M9 13.500l6 2M9 17l6 2", screw: "M7 4h10l-5 4zM12 8v13M9.500 11l5 1.500M9.500 14l5 1.500M9.500 17l5 1.500",
    ecc: "M12 4a8 8 0 1 0 0 16a8 8 0 1 0 0-16M8 12h8M12 8v8", dowel: "M9 3h6v18H9zM9 8l6 1M9 15l6 1", pin: "M3 12h10M13 7h6v10h-6z",
    hinge: "M3 5h7v14H3zM10 10h5v4h-5M15 4h6v16h-6z", slide: "M3 7h18v4H3zM7 14h14v4H7z", handle: "M4 17V9h16v8", leg: "M6 4h12v3H6zM10 7v9M14 7v9M7 16h10v4H7z",
    clip: "M5 4v16h4V4zM9 9h5a3 3 0 1 1 0 6H9", bolt: "M8 3h8v5H8zM12 8v13M10 12h4M10 15h4M10 18h4", foot: "M12 3v9M6 12h12l-2 5H8z", hanger: "M4 4h9v14H4zM13 8h4a3 3 0 0 1 3 3v2", corner: "M5 4v15h15M5 4h4v11h11v4", tie: "M3 7h4v10H3zM17 7h4v10h-4zM7 12h10",
    anchor: "M4 8h12l5 4-5 4H4zM8 8v8M12 8v8", rod: "M2 10h20v4H2z", flange: "M12 4a8 8 0 1 0 0 16a8 8 0 1 0 0-16M12 8.500a3.500 3.500 0 1 0 0 7a3.500 3.500 0 1 0 0-7",
    led: "M3 9h18v5H3zM7 17v2M12 17v2M17 17v2", other: "M5 5h14v14H5z",
  };
  const hw = k => `<svg class="hw" viewBox="0 0 24 24" aria-hidden="true"><path d="${HW[k] || HW.other}"/></svg>`;
  const chips = (use, h) => (use.length ? `<span class="hchips">${use.map(([k, n]) => { const w = h.words[k] || ["other", k, k, k]; return `<span>${hw(w[0])}${esc(plural(n, w.slice(1)))}</span>`; }).join("")}</span>` : "");
  const GROUPS = [["Скрутить корпус", ["conf", "ecc", "dowel", "pin", "tie"]], ["Саморезы", ["screw"]], ["Механизмы", ["hinge", "slide"]],
    ["Ручки, ножки, штанги", ["handle", "bolt", "leg", "foot", "clip", "rod", "flange"]], ["К стене", ["hanger", "corner", "anchor"]], ["Свет и остальное", ["led", "other"]]];
  const modName = m => `${m.code ? `${m.code} ` : ""}${String(m.title).replace(/ \d+(?:[.,]\d+)?×\d.*$/, "")}`;
  function guide() { // детали могли поменять в подробном режиме — считаем заново, только когда поменялось
    const P = eff(), key = JSON.stringify(P);
    if (!st.guide || st.gkey !== key) { st.guide = Engine.call("api.guide(json.loads(P), CAT)", { P }); st.gkey = key; }
    return st.guide;
  }
  const stepsAt = (g, at) => (at === "до" ? g.before : at === "после" ? g.after : (g.modules.find(m => m.id === at) || (at === "один" && g.modules[0]) || { steps: [] }).steps);
  const stepSig = x => { // из чего состоит шаг: крепёж и размеры деталей, коротко
    const s = JSON.stringify([x.need, S.r.parts.filter(p => (x.pids || []).includes(p.pid)).map(p => [p.pid, p.length, p.width, p.thick, p.qty])]);
    let n = 7; for (const c of s) n = (n * 31 + c.charCodeAt(0)) >>> 0;
    return n.toString(36);
  };
  const extras = () => ((plan() && plan().out && plan().out.buy) || []).filter(x => !/^(Стяжки межсекционные|Крепёж к стене|Уголки и дюбели)/.test(x)); // эти уже в списке, с количеством
  function shop(h) {
    const est = S.r.estimate, spots = name => [...h.modules.map(m => [m, m.rows]), [null, h.joins]].map(([m, rows]) => {
      const xs = rows.map((r, i) => [r, i]).filter(([r]) => r.use.some(u => u[0] === name));
      if (!xs.length) return "";
      const li = ([r, i]) => { const n = r.use.find(u => u[0] === name)[1], t = `<span class="t">${esc(cmText(r.part))}${r.n > 1 ? ` <small>× ${r.n}</small>` : ""}</span><b>${n}</b>`;
        return r.pids.length ? `<button class="spot" data-act="sspot" data-m="${esc(m ? m.id : "между")}" data-i="${i}">${t}<i></i></button>` : `<div class="spot">${t}<i class="no"></i></div>`; };
      return `${m && h.modules.length > 1 ? `<h4>${esc(modName(m))}</h4>` : m ? "" : `<h4>Между шкафами</h4>`}${xs.map(li).join("")}`;
    }).join("");
    const item = x => { const l = est && est.lines.find(e => e.name === x.name);
      return fold(`h:${x.name}`, `${hw(x.kind)}<span><b>${esc(x.title)}</b>${x.text ? `<small>${esc(x.text)}</small>` : ""}</span>`,
        `<b>${units(x.n, x.unit)}</b>${x.take > x.n ? `<small>купите ${x.take}</small>` : ""}`,
        `${x.manual ? `<p class="hint">Количество поменяли вручную. По деталям выходит ${units(x.calc, x.unit)}.</p>` : ""}${spots(x.name)}${l ? `<p class="hint">Примерно ${money(l.price)} грн за ${x.unit === "пар" ? "пару" : x.unit === "м" ? "метр" : "штуку"}.</p>` : ""}`, "hq"); };
    const buy = extras();
    return `<p class="sub">Посчитано на всю мебель. Нажмите на строку — покажу, к какой детали.</p>
      ${GROUPS.map(([t, ks]) => { const xs = h.items.filter(x => ks.includes(x.kind)); return xs.length ? `<h2>${t}${ks[0] === "screw" ? ` — всего ${h.screws}` : ""}</h2><div class="sec">${xs.map(item).join("")}</div>` : ""; }).join("") || `<div class="note">Крепёж не нужен.</div>`}
      ${buy.length ? `<h2>Ещё понадобится</h2><div class="sec"><ul class="todo">${buy.map(x => `<li>${esc(cmText(x))}</li>`).join("")}</ul></div>` : ""}
      <div class="btns"><button class="btn" data-act="scopy">Скопировать список для магазина</button></div>
      <p class="hint" style="margin:10px 6px">«Купите» — с запасом: мелочь теряется. Саморезы посчитаны под обычную фурнитуру; если в вашей отверстий больше, возьмите ещё. Цены — недорогие позиции Viyar.</p>`;
  }
  function places(h) {
    const many = h.modules.length > 1, sum = m => { const s = {}; m.rows.forEach(r => r.use.forEach(([k, n]) => { const w = h.words[k]; if (w && (w[0] === "conf" && k === "Конфирматы" || w[0] === "screw")) s[w[0]] = (s[w[0]] || 0) + n; }));
      return [s.conf ? plural(s.conf, CONF) : "", s.screw ? plural(s.screw, SCREW) : ""].filter(Boolean).join(", "); };
    const rows = (xs, at) => xs.map((r, i) => { const key = `${at}/${i}`, t = `<b>${esc(cmText(r.part))}${r.n > 1 ? ` <small>× ${r.n}</small>` : ""}</b>${chips(r.use, h)}${r.text ? `<span>${esc(r.text)}</span>` : ""}`;
      return `<div class="step1 ${st.row === key ? "on" : ""}" id="r-${esc(key)}">${r.pids.length ? `<button class="t" data-act="srow" data-id="${esc(key)}" data-at="${esc(at)}" data-pids="${esc(JSON.stringify(r.pids))}">${t}</button>` : `<div class="t">${t}</div>`}</div>`; }).join("");
    return `${view("mini")}
      <p class="sub">${many ? "Выберите шкаф, потом деталь — подсвечу её. " : "Нажмите на деталь — подсвечу её. "}Или нажмите прямо на схему.</p>
      ${many ? `<div class="sec">${h.modules.map(m => fold(`m:${m.id}`, `<span><b>${esc(modName(m))}</b><small>${sum(m)}</small></span>`, "", rows(m.rows, m.id))).join("")}</div>`
        : `<div class="sec">${h.modules.map(m => rows(m.rows, "один")).join("")}</div>`}
      ${h.joins.length ? `<h2>На месте</h2><div class="sec">${rows(h.joins, "между")}</div>` : ""}`;
  }
  const drawersNow = () => { const pl = plan(), o = pl.out || {}; return o.drawers ?? pl.spec.drawers ?? (preset().item.drawers || 0); }; // сколько вышло на деле
  const title = () => (plan() && !isKitchen() ? `${(preset().item.name || (preset().t ?? "")) || "Мебель"} ${["w", "h", "d"].map(k => cm(plan().spec[k])).join("×")} см`
    : S.r && S.r.ok ? (isOrder() ? S.p.title || S.r.title : `${S.p.item.name || S.r.title}`) : S.p.name || "Мебель");
  const TAB = [["done", "Мебель", "M4 4h16v15H4zM12 4v15M9.500 11v2M14.500 11v2M6 19v2M18 19v2"], ["order", "Заказ", "M6 3h12v18H6zM9 8h6M9 12h6M9 16h4"],
    ["hard", "Крепёж", HW.conf], ["build", "Сборка", "M14 6a4 4 0 0 1 5-3l-2.500 2.500 2 2L21 5a4 4 0 0 1-5 5l-8.500 8.500a2 2 0 0 1-3-3L13 7z"]];
  const tabs = () => `<nav class="bar nav"><div class="in">${TAB.map(([v, t, d]) => `<button data-act="${v === "done" && S.master.mode === "master" ? "sdetail" : "spage"}" data-v="${v}" class="${st.page === v ? "on" : ""}">
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="${d}"/></svg>${t}</button>`).join("")}</div></nav>`;
  const next = (v, n, t, d) => `<button class="item" data-act="spage" data-v="${v}"><span class="num1">${n}</span><span class="t"><b>${t}</b><small>${d}</small></span><span class="go">›</span></button>`;

  // 3D: холст ставит render() в #v3
  const drawable = () => { const sc = S.r && S.r.ok && S.r.scene; return !!sc && !sc.error && !V3.failed && (sc.units.length > 0 || !!sc.loose); };
  function view(cls) {
    if (!drawable()) return st.err ? "" : `<div class="note">3D-вид здесь недоступен, на заказ это не влияет.</div>`;
    V3.enter(S.p.id);
    V3.plain(!["build", "hard"].includes(st.page), true);
    const see = st.glass || (st.page === "step" && steps()[st.n][0] === "inside") ? "glass" : "on"; // «Что внутри» — сквозь дверцы
    if (V3.st.fronts !== see) V3.st.fronts = see;
    return `<div id="v3" class="v3 ${cls}${st.err ? " stale" : ""}">${st.photo && cls !== "mini" ? `<button class="thumb" data-act="modal" data-m="sphoto"><img src="${st.photo}" alt="Фото"></button>` : ""}</div>
      <div id="v3info" class="under">${card()}</div>`;
  }
  const viewBar = (asm = false) => (!drawable() ? "" : `<div class="seg sview">${S.r.scene.units.some(u => u.groups.length) ? `<button data-act="v3open" id="v3open">${V3.opened ? "Закрыть всё" : "Открыть всё"}</button>` : ""}
    ${asm ? `<button data-act="v3explode" class="${V3.st.explode ? "on" : ""}">Разобрать</button>` : ""}
    <button data-act="v3dims" class="${V3.st.dims ? "on" : ""}">Размеры</button></div>`);
  function card() { // нажали на шкаф в 3D: у кухни нижний шкаф меняется прямо здесь
    const pid = V3.st.sel, p = typeof pid === "string" && S.r && S.r.ok && S.r.parts.find(x => x.pid === pid);
    if (!p) return "";
    if (st.page === "hard") { // что вкручивается в эту деталь
      const h = guide().hardware, m = h.modules.find(x => !x.id || pid.startsWith(`${x.id}:`)), use = {};
      const rs = [...((m && m.rows) || []), ...h.joins].filter(r => r.pids.includes(pid));
      const mates = [...new Set(rs.flatMap(r => r.pids).map(x => (S.r.parts.find(y => y.pid === x) || p).name))].filter(x => x !== p.name).slice(0, 3); // крепёж строки — на все её детали
      rs.forEach(r => r.use.forEach(([k, n]) => { use[k] = (use[k] || 0) + n; }));
      return `<div class="v3card"><div><b>${esc(p.name)}${p.qty > 1 ? ` × ${p.qty}` : ""}</b>${chips(Object.entries(use), h) || `<small class="hint">Крепёж указан у соседних деталей: к ней прикручивают их.</small>`}${mates.length ? `<small class="hint">Количество — вместе с: ${esc(mates.join(", "))}.</small>` : ""}</div></div>`;
    }
    const mid = isOrder() ? pid.slice(0, pid.indexOf(":")) : "";
    if (st.page === "build") return `<div class="v3card"><div><b>${esc(p.name)}</b><small class="hint">${cm(p.length)}×${cm(p.width)} см · ${p.qty} шт</small></div></div>`;
    const m = mid && S.p.modules.find(x => x.id === mid), it = m ? m.item : S.p.item;
    if (!it || !it.width) return `<div class="v3card"><div><b>${esc(p.name)}</b><small class="hint">${cm(p.length)}×${cm(p.width)} см</small></div></div>`;
    const own = isKitchen() && /^b\d+$/.test(mid);
    const cur = own && (it.drawers ? "drawers" : it.doors ? "doors" : "open");
    return `<div class="v3card" ${own ? 'style="flex-wrap:wrap"' : ""}><div><b>${esc(it.name || "Шкаф")}</b><small class="hint">${cm(it.width)}×${cm(it.height)}×${cm(it.depth)} см</small></div>
      ${own ? `<div class="seg">${[["drawers", "Ящики"], ["doors", "Дверцы"], ["open", "Открытый"]].map(([v, t]) => `<button data-act="sown" data-id="${mid}" data-v="${v}" class="${cur === v ? "on" : ""}">${t}</button>`).join("")}</div>` : ""}</div>`;
  }

  // ---------- замечания, цена ----------
  const fixes = xs => (xs.length ? `<div class="fixes">${xs.map((f, i) => `<button class="btn small" data-act="sfix" data-i="${i}">${esc(f.text)}</button>`).join("")}</div>` : "");
  const trouble = () => (st.err ? `<div class="note error">${esc(st.err.error)}${st.err.fix.length ? "<br>Поместится, если:" : ""}${fixes(st.err.fix)}</div>`
    : S.r && !S.r.ok ? bannerHTML() : "");
  function notes() {
    if (st.err) return trouble();
    const o = (plan() && plan().out) || { notes: [], fix: [] }, r = S.r;
    const eng = r && r.ok ? r.issues.filter(i => i.level !== "info" && !i.accepted) : [];
    const warn = o.notes.filter(n => n.level !== "info");
    return (warn.length ? `<div class="note warn">${warn.map(n => esc(cmText(n.text))).join("<br>")}${o.fix.length ? "<br>Станет удобнее, если:" : ""}${fixes(o.fix)}</div>` : "")
      + eng.slice(0, 4).map(i => `<div class="note ${i.level === "error" ? "error" : "warn"}">${esc(cmText(i.message))}${i.fix ? `<br><span class="hint">${esc(cmText(i.fix))}</span>` : ""}</div>`).join("")
      + (eng.length > 4 ? `<p class="hint" style="margin:0 6px 10px">Ещё замечаний: ${eng.length - 4} — в подробном режиме.</p>` : "")
      + o.notes.filter(n => n.level === "info").map(n => `<div class="note">${esc(cmText(n.text))}</div>`).join("");
  }
  function cost(est) {
    const sum = f => est.lines.filter(f).reduce((a, l) => a + l.sum, 0);
    const plate = l => l.name.endsWith(", листов"), edge = l => l.name.startsWith("Кромка ");
    const line = (t, v) => `<div class="row"><span class="lbl">${t}</span><span class="num">${Math.round(v).toLocaleString("ru-RU")} грн</span></div>`;
    return `<h2>Материалы</h2><div class="sec">${line("Плита", sum(plate))}${line("Кромка", sum(edge))}${line("Фурнитура", sum(l => !plate(l) && !edge(l)))}
      <div class="total"><span>Примерно</span><span class="num">${Math.round(est.total).toLocaleString("ru-RU")} грн</span></div></div>
      <p class="hint" style="margin:-2px 6px 10px">По ценам Viyar на ${esc(Engine.mats.date)}. Распил, поклейку кромки и доставку Viyar посчитает в заказе.${isKitchen() ? " Столешница, мойка и техника — отдельно." : ""}
      ${est.missing.length ? `Без цены: ${est.missing.map(esc).join(", ")}.` : ""}</p>`;
  }

  // ---------- шаги ----------
  const facade = () => { const r = S.r; return !!(r && r.ok && r.parts.some(p => p.role === "door" || p.role === "drawer_front")); };
  const slots = () => (isKitchen() ? [["front", "Фасады внизу"], ["front_up", "Фасады вверху"], ["top", "Столешница"], ["body", "Внутри"]]
    : facade() ? [["front", "Фасады"], ["body", "Корпус"]] : [["body", "Цвет"]]);
  const STEPS = {
    wall: () => { const s = plan().spec; return `<div class="sec">
        ${num("wall", "Длина стены", "Мерьте внизу, посередине и вверху — берите меньшее")}
        ${num("ceiling", "Высота потолка")}</div><div class="sec">
        ${pick1("water", "Трубы для мойки", [["left", "Слева"], ["mid", "Посередине"], ["right", "Справа"], ["", "Не важно"]], s.water || "")}
        ${pick1("uppers", "Верхние шкафы", [["norm", "Обычные"], ["ceil", "До потолка"], ["none", "Не нужны"]], s.uppers || "norm")}
        ${pick1("fronts", "Нижние шкафы", [["drawers", "Ящики"], ["doors", "Дверцы"]], s.fronts || "drawers", "Ящики удобнее, дверцы дешевле")}
        ${pick1("worktop", "Высота столешницы", [[860, "86 см"], [900, "90 см"], [940, "94 см"]], s.worktop, "Ростом до 165 см — 86, выше 180 см — 94")}</div>`; },
    tech: () => { const s = plan().spec, oven = s.oven || "under", fr = s.fridge || "free", dish = s.dish || "built", hood = s.hood || "built";
      const name = (list, v) => (list.find(x => x[0] === v) || ["", ""])[1], low = t => t[0].toLowerCase() + t.slice(1);
      const FR = [["free", "Отдельный"], ["built", "Встроенный"], ["none", "Не здесь"]], SIDE = [["left", "Слева"], ["right", "Справа"], ["", "Не важно"]];
      const OV = [["under", "Под варочной"], ["column", "На уровне глаз"], ["stove", "Обычная плита"], ["none", "Нет"]], DI = [["built", "Встроенная"], ["free", "Отдельная"], ["none", "Нет"]];
      const HOB = [[300, "30 см"], [450, "45 см"], [600, "60 см"], [800, "80 см"]], hob = oven === "stove" ? s.stove_w || 600 : s.hob_w || 600;
      return `<p class="sub">Стоит самое частое. Нажмите на строку, если у вас по-другому.</p><div class="sec">
        ${fold("fridge", "Холодильник", fr === "none" ? "Не здесь" : `${name(FR, fr)}${fr === "free" ? `, ${cm(s.fridge_w)} см` : ""}${s.fridge_side ? `, ${low(name(SIDE, s.fridge_side))}` : ""}`,
          `${opt("fridge", "", FR, fr)}${fr === "free" ? num("fridge_w", "Его ширина") + num("fridge_h", "Высота") + num("fridge_d", "Глубина") : ""}${fr !== "none" ? opt("fridge_side", "Где стоит", SIDE, s.fridge_side || "") : ""}`)}
        ${fold("oven", "Плита и духовка", oven === "stove" ? `Обычная плита, ${cm(hob)} см` : `Варочная ${cm(hob)} см${oven === "none" ? "" : `, духовка ${low(name(OV, oven))}`}`,
          `${opt("oven", "Духовка", OV, oven)}${oven === "stove" ? opt("stove_w", "Ширина плиты", [[500, "50 см"], [600, "60 см"]], hob) : opt("hob_w", "Ширина варочной", HOB, hob)}
          ${opt("gas", "Готовите на", [[false, "Электричестве"], [true, "Газе"]], !!s.gas)}`)}
        ${pick1("hood", "Вытяжка", [["built", "Встроенная"], ["dome", "Купольная"], ["none", "Нет"]], hood)}
        ${fold("dish", "Посудомойка", `${name(DI, dish)}${dish === "none" ? "" : `, ${cm(s.dish_w || 600)} см`}`,
          `${opt("dish", "", DI, dish)}${dish !== "none" ? opt("dish_w", "Её ширина", [[450, "45 см"], [600, "60 см"]], s.dish_w || 600) : ""}`)}
        ${pick1("mw", "Микроволновка", [["none", "Не встраивать"], ["column", "Встроить"]], s.mw || "none")}
        ${pick1("wash", "Стиральная машина", [["free", "Стоит на кухне"], ["none", "Не на кухне"]], s.wash || "none")}</div>`; },
    size: () => { const s = plan().spec, table = group(preset().item) === "table"; return `<div class="sec">
        ${num("w", table ? "Длина" : "Ширина")}${num("h", "Высота")}${num("d", table ? "Ширина" : "Глубина")}
        ${s.h > 2000 ? num("ceiling", "Высота потолка", "Проверю, встанет ли шкаф") : ""}</div>
        <p class="hint" style="margin:0 6px 10px">Мебель между стенами делайте на 1 см уже самого узкого места.</p>`; },
    inside: () => { const s = plan().spec, it = preset().item, ward = it.kind === "шкаф", now = S.r && S.r.ok ? S.r.parts : [];
      const n = now.filter(p => p.role === "drawer_front").reduce((a, p) => a + p.qty, 0), has = now.some(p => p.role === "door");
      return `<div class="sec">
        ${opt("fronts", "Спереди", [["doors", "Дверцы"], ["open", "Открыто"]], s.fronts || (has ? "doors" : "open"))}
        ${ward ? opt("inside", "Внутри", [["shelves", "Полки"], ["rod", "Вешалки"], ["mix", "Полки и вешалки"]], (plan().out || {}).inside || s.inside || "") : ""}
        ${it.kind === "навесной шкаф" ? "" : `<div class="row"><div class="lbl">Ящики${n && drawersNow() && n !== drawersNow() ? `<small>всего ${n}: в каждом шкафу по ${drawersNow()}</small>` : ""}</div><div class="stepper"><button data-act="sdr" data-d="-1">−</button>
          <span class="cnt">${drawersNow()}</span><button data-act="sdr" data-d="1">+</button></div></div>`}</div>`; },
    color: () => { const c = plan().col, all = slots(), slot = all.some(([k]) => k === st.slot) ? st.slot : all[0][0];
      st.slot = slot;
      const cur = c[slot] || c.front, top = slot === "top";
      const sw = x => `<button class="sw1 ${cur === (top ? x.t : x.code) ? "on" : ""}" data-act="scolor" data-v="${esc(top ? x.t : x.code)}"><i style="background:${x.hex}"></i><b>${esc(x.t)}</b>
        ${top ? "" : `<small>${Math.round((sheet(x.code) || {}).price || 0)} грн</small>`}</button>`;
      const near = st.near.length ? `<h2>Похоже на фото</h2><div class="sws">${st.near.map(k => sw(top ? TOPS.find(x => x.t === k) : pal(k))).join("")}</div>` : "";
      const G = [["light", "Светлые"], ["wood", "Под дерево"], ["grey", "Серые"], ["colour", "Цветные"]], tone = st.tone || (pal(cur) || {}).g || "light";
      return `${all.length > 1 ? `<div class="seg" style="margin:0 2px 10px">${all.map(([k, t]) => `<button data-act="sslot" data-v="${k}" class="${k === slot ? "on" : ""}">${t}</button>`).join("")}</div>` : ""}
        ${st.photo ? `<p class="sub">Нажмите на нужное место фото — подберу похожий цвет.</p><img class="sphoto pick" src="${st.photo}" data-act="spick" alt="Ваше фото">${near}` : ""}
        ${top ? `<div class="sws">${TOPS.map(sw).join("")}</div><p class="hint" style="margin:8px 6px">Цвет для вида. Саму столешницу купите готовой: размер будет в списке покупок.</p>`
          : `<div class="tones">${G.map(([g, t]) => `<button data-act="stone" data-v="${g}" class="${g === tone ? "on" : ""}">${t}</button>`).join("")}</div>
            <div class="sws">${PAL.filter(x => x.g === tone).map(sw).join("")}</div>
            <p class="sub" style="margin-top:10px">Выбрано: ${esc(colorName(cur))}</p>
            <div class="btns" style="margin-top:10px"><button class="btn ghost" data-act="sall">Все цвета Viyar</button></div>
            <p class="hint" style="margin:8px 6px">Цена — за лист 18 мм. Экран искажает цвет: до заказа посмотрите образец в магазине.</p>`}`; },
  };

  // ---------- действия ----------
  const plainView = () => { Object.assign(st, { open: "", row: "", glass: false }); V3.mark(null, ""); };
  const go = (page, n) => { st.page = page; if (n != null) st.n = n; Object.assign(st, { near: [], tone: "" }); if (page !== "step") st.edit = false; plainView(); S.screen = "self"; render(); };
  const isFront = pid => { const p = S.r && S.r.ok && S.r.parts.find(x => x.pid === pid); return !!p && (p.role === "door" || p.role === "drawer_front"); };
  function look(pids, only) { // подсветить детали; спрятанные за дверцами — сквозь них
    st.glass = pids.length > 0 && !pids.every(isFront) || (!pids.length && !!only);
    V3.mark(pids, only);
  }
  function stay(sel, fn) { // список перестроился — нажатая строка остаётся под пальцем
    const top = () => { const el = [...document.querySelectorAll("[data-act]")].find(x => x.dataset.act === sel.act && x.dataset.id === sel.id); return el ? el.getBoundingClientRect().top : null; };
    const a = top();
    fn();
    const b = top();
    if (a != null && b != null && Math.abs(a - b) > 1) window.scrollBy(0, b - a);
  }
  const acts = {
    smode: el => { S.master.mode = el.dataset.v; saveMaster(); haptic(); render(); },
    skitchen: () => begin("kitchen"),
    sitem: el => begin("item", el.dataset.id),
    smore: () => { st.from = S.screen === "self" ? st.page : ""; go("more"); },
    squick: () => { st.photo = null; go("what"); },
    sroom: el => { st.room = el.dataset.v; render(); },
    sphoto: async el => {
      const f = el.files && el.files[0];
      if (!f) return;
      try { st.photo = await readPhoto(f); } catch (e) { return toast(e.message); }
      go("photo");
    },
    sset: el => change(pl => { pl.spec[el.dataset.k] = JSON.parse(el.dataset.v); }),
    snum: el => {
      const k = el.dataset.k;
      if (k === "ceiling" && !isKitchen() && !el.value.trim()) return change(pl => { delete pl.spec.ceiling; });
      const v = toMM(el.value, plan().spec[k], ...LIM[k]);
      if (v == null) { toast("Нужно число, например 320."); return; }
      const n = +el.value, was = plan().spec[k], far = x => Math.abs(Math.log(x / was));
      if (v === n * 10 && n >= LIM[k][0] && was && far(n) < far(v)) toast(`Понял как ${el.value.trim()} см. Если это миллиметры — введите ${cm(+el.value)}.`);
      change(pl => { pl.spec[k] = Math.round(v); });
    },
    sdr: el => change(pl => { const cur = drawersNow(); pl.spec.drawers = Math.min(12, Math.max(0, cur + +el.dataset.d)); }),
    sown: el => change(pl => {
      V3.st.sel = `${el.dataset.id}:side`; // дверцы сменились ящиками — шкаф остаётся выбранным
      pl.spec.own = { ...(pl.spec.own || {}), [el.dataset.id]: el.dataset.v };
    }),
    sfix: el => { const xs = (st.err && st.err.fix.length ? st.err.fix : (plan().out || {}).fix) || [], f = xs[+el.dataset.i]; if (f) change(pl => Object.assign(pl.spec, f.patch)); },
    sslot: el => { st.slot = el.dataset.v; st.near = []; st.tone = ""; render(); },
    stone: el => { st.tone = el.dataset.v; render(); },
    sopen: el => {
      const id = el.dataset.id;
      stay({ act: "sopen", id }, () => {
        st.open = st.open === id ? "" : id;
        st.row = "";
        if (["hard", "build"].includes(st.page)) look([], st.open.startsWith("m:") ? `${st.open.slice(2)}:` : "");
        render();
      });
    },
    srow: el => { // деталь крепежа или шаг сборки — показать на схеме
      const { id, at } = el.dataset, on = st.row !== id, only = isOrder() && S.p.modules.some(m => m.id === at) ? `${at}:` : "";
      st.row = on ? id : "";
      look(on ? JSON.parse(el.dataset.pids) : [], only);
      render();
    },
    sspot: el => { // из списка покупок — к месту, где это стоит
      const m = el.dataset.m, i = +el.dataset.i, h = guide().hardware, joint = m === "между"; // между шкафами: цоколь, столешница
      const r = (joint ? h.joins : h.modules.find(x => x.id === m).rows)[i];
      Object.assign(st, { tab: "where", open: m && !joint ? `m:${m}` : "", row: `${m || "один"}/${i}` });
      look(r.pids, m && !joint ? `${m}:` : "");
      render();
      const row = document.getElementById(`r-${st.row}`);
      if (row) row.scrollIntoView({ block: "center" });
    },
    stab: el => { st.tab = el.dataset.v; plainView(); render(); },
    sdid: el => { const k = el.dataset.id, d = { ...(S.p.did || {}) }, x = stepsAt(guide(), k.slice(0, k.indexOf("/"))).find(y => y.t === k.slice(k.indexOf("/") + 1));
      const sig = stepSig(x); if (d[k] === sig) delete d[k]; else d[k] = sig; S.p.did = d; haptic(); save(); render(); },
    scolor: el => change(pl => { pl.col[st.slot] = el.dataset.v; }),
    spick: (el, e) => {
      const b = el.getBoundingClientRect(), c = colorAt(el, (e.clientX - b.left) / b.width, (e.clientY - b.top) / b.height), top = st.slot === "top";
      const near = nearest(c, top ? TOPS : PAL).slice(0, 4).map(x => (top ? x.t : x.code));
      change(pl => { pl.col[st.slot] = near[0]; st.near = near; });
    },
    sall: () => openModal({ type: "matpick", key: "self", q: "", kind: "dsp", t: 18 }),
    snext: () => {
      st.kept = true;
      if (st.n < steps().length - 1 && !st.edit) { if (!st.err) save(); return go("step", st.n + 1); }
      save();
      if (S.master.mode !== "master") return go("done");
      detail();
    },
    sgo: el => {
      if (st.page === "done") st.edit = true;
      else if (+el.dataset.n > st.n) { st.kept = true; if (!st.err) save(); }
      go("step", +el.dataset.n);
    },
    spage: el => go(el.dataset.v),
    sback: () => { if (!back()) ACT.home(); },
    sdetail: () => detail(),
    sdone: () => go("done"),
    scopy: () => copy([...guide().hardware.items.map(x => `${x.title} — ${units(x.take, x.unit)}${x.take > x.n ? ` (нужно ${x.n})` : ""}`), ...extras().map(cmText)].join("\n")),
  };
  function detail(tab) { plainView(); V3.plain(false, false); S.tab = tab || (isOrder() ? "modules" : "checks"); S.screen = "result"; render(); }
  function back() { // true — справились сами
    if (S.modal) return false;
    if (S.screen !== "self") {
      if (S.master.mode !== "master" && S.p && (S.screen === "result" || (S.screen === "wizard" && S.step <= 0)) && S.r && S.r.ok) { go("done"); return true; }
      return false;
    }
    if (st.page === "step" && st.edit && !st.err) { if (st.kept) save(); go("done"); return true; }
    if (st.page === "step" && st.n > 0 && !st.edit) { go("step", st.n - 1); return true; }
    if (st.page === "step" && !st.kept && st.photo) { go("photo"); return true; }
    if (st.page === "step" && st.kept && S.r && S.r.ok && !st.err && S.master.mode !== "master") { go("done"); return true; }
    if (["order", "hard", "build"].includes(st.page)) { S.master.mode === "master" ? detail(S.tab) : go("done"); return true; }
    if (st.page === "more" && st.from) { go(st.from); return true; }
    return false; // домой
  }
  function opened() { // открыли проект из списка
    Object.assign(st, { page: "done", n: 0, err: null, near: [], kept: true, photo: loadPhoto(S.p.id), guide: null, slot: isKitchen() ? "front" : "body", edit: false, tone: "" });
    plainView();
    S.screen = "self";
    render();
  }

  return {
    st, forget, opened, back, fromBot, card, acts,
    ready(pre) { // каталог и готовые изделия загружены
      try { // фото удалённой мебели не копить: место в телефоне одно на всё приложение
        const live = new Set(S.list.map(x => imgKey(x.id)));
        Object.keys(localStorage).filter(k => k.startsWith("frimg_") && !live.has(k)).forEach(k => localStorage.removeItem(k));
      } catch (e) { /* нет доступа к памяти — нечего и убирать */ }
      PAL = pre.palette || []; TOPS = pre.tops || [];
      V3.tint([...PAL.map(x => [(sheet(x.code) || {}).name, x.hex]), ...TOPS.map(x => [x.t, x.hex])].filter(x => x[0]));
    },
    home: () => (S.master.mode === "self" ? home() : S.master.mode === "master" ? null : welcome()),
    masterTop: () => `${modeSeg()}`,
    screen: () => PAGE[st.page](),
    viewKey: () => (S.screen === "self" ? `${st.page}|${st.n}|${st.page === "hard" ? st.tab : ""}` : ""),
    setColor(code) { S.modal = null; change(pl => { pl.col[st.slot] = code; }); },
    modals: { sphoto: () => `<div class="head"><h3>Ваше фото</h3><button class="x" data-act="close">✕</button></div><img class="sphoto" src="${st.photo}" alt="Ваше фото">` },
    // для проверок
    _debug: { toMM, cmText, nearest, build, sig, begin },
  };
})();
