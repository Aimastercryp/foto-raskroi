"use strict";
/* Простой путь — «Делаю сам»: что хочу → мои размеры → моя техника → мой цвет → готово (заказать, купить, собрать).
   Ни одного слова «модуль», «кромка», «паз»: подгоняет движок (raskroi/kitchen.py, fit.py), здесь только вопросы и показ.
   Проект — обычный: в подробном режиме мастера открывается и правится целиком. Что выбрал человек, лежит в p.plan:
   {what: "kitchen" | "item", preset, spec, col: {front, front_up, body, top}, out: {notes, fix, buy, check}, made}.
   Файл грузится раньше app.js: к его функциям обращаемся только изнутри своих. */

const SELF = (() => {
  // page: home-страницы what | more | photo, шаги step, итог done, дальше order | buy | build
  const st = { page: "done", n: 0, slot: "front", err: null, photo: null, near: [], kept: false, room: "main", guide: null };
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
    Object.assign(st, { page: "step", n: 0, slot: what === "kitchen" ? "front" : "body", err: null, near: [], kept: false });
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
  const opt = (key, label, list, cur, small = "") => `<div class="row col"><div class="lbl">${label}${small ? `<small>${small}</small>` : ""}</div>
    <div class="seg">${list.map(([v, t]) => `<button data-act="sset" data-k="${key}" data-v='${esc(JSON.stringify(v))}' class="${cur === v ? "on" : ""}">${t}</button>`).join("")}</div></div>`;
  const num = (key, label, small = "") => `<div class="row"><div class="lbl">${label}${small ? `<small>${small}</small>` : ""}</div>
    <span class="field"><input class="inp" data-act="snum" data-k="${key}" inputmode="decimal" value="${plan().spec[key] == null ? "" : cm(plan().spec[key])}"><span class="unit">см</span></span></div>`;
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
      return `<div class="sdots">${all.map(([, t], i) => `<span class="${i === st.n ? "on" : i < st.n ? "done" : ""}">${t}</span>`).join("")}</div>
        ${view("mini")}
        ${trouble()}
        <h1>${{ wall: "Ваша стена", tech: "Ваша техника", color: "Ваш цвет", size: "Ваши размеры", inside: "Что внутри" }[id] || title}</h1>${id === "wall" ? `<p class="sub">Пока считаем прямую кухню — вдоль одной стены. Угловая будет позже.</p>` : ""}
        ${STEPS[id]()}
        ${bar(`${backBtn}<button class="btn" data-act="snext" ${st.err && last ? "disabled" : ""}>${last ? "Готово" : "Далее"}</button>`,
          !st.err && S.r && S.r.ok && S.r.estimate ? `Материалы примерно ${Math.round(S.r.estimate.total).toLocaleString("ru-RU")} грн` : "")}`;
    },
    done: () => {
      const r = S.r, ok = r && r.ok, est = ok && r.estimate, pl = plan();
      return `<h1>${esc(cmText(title()))}</h1>
        ${ok ? view("big") : bannerHTML()}
        ${ok ? viewBar() : ""}
        ${notes()}
        ${pl ? `<div class="btns three">${steps().map(([, t], i) => `<button class="btn ghost" data-act="sgo" data-n="${i}">${t}</button>`).join("")}</div>`
          : `<div class="btns"><button class="btn ghost" data-act="sdetail">Изменить размеры и детали</button></div>`}
        ${est ? cost(est) : ""}
        ${ok ? `<h2>Что дальше</h2><div class="sec">
          ${next("order", "1", "Заказать детали", "Файлы для Viyar: распилят и закромят по вашим размерам")}
          ${next("buy", "2", "Купить", "Петли, ручки, направляющие и остальное — списком")}
          ${next("build", "3", "Собрать", "По шагам, с 3D-схемой")}</div>` : ""}
        <div class="btns"><button class="btn ghost" data-act="sdetail">Подробно: каждая деталь, раскрой, смета</button></div>
        ${bar(`<button class="btn ghost" data-act="home">Все проекты</button><button class="btn" data-act="spage" data-v="order" ${ok ? "" : "disabled"}>Заказать детали</button>`)}`;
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
          ${li(1, "Скачайте файлы", "По одному на каждую плиту. Кнопка внизу.")}
          ${li(2, "Зайдите на viyar.pro", "Войдите или зарегистрируйтесь, создайте проект «Плитні матеріали».")}
          ${li(3, "Добавьте плиты по коду", r.sheets.map(s => { const x = src[s.material]; return `${x && x.code ? `<b class="code">${esc(x.code)}</b> ` : ""}${esc(s.material)} — ${s.sheets} л.${nf(s.material).length ? ` <b class="code">→ файл ${nf(s.material).join(", ")}</b>` : ""}`; }).join("<br>"))}
          ${li(4, "Загрузите файлы", `«Деталі → Імпорт з текстового файлу»: файл к своей плите${o && o.files ? " — номера в шаге 3" : ""}.`)}
          ${li(5, "Сверьте и оформите", "Число деталей и листов должно совпасть. Про отверстия под петли спросите услугу «Присадка» — так проще, чем сверлить самому.")}</div>
        ${o && o.todo && o.todo.length ? `<h2>Это файл не передаёт — отметьте на сайте руками</h2><div class="sec"><ul class="todo">${o.todo.map(t => `<li>${esc(t)}</li>`).join("")}</ul></div>` : ""}
        <h2>Если пилить не в Viyar</h2><div class="btns two"><button class="btn ghost" data-act="file" data-k="xlsx" ${S.busy ? "disabled" : ""}>Список деталей (Excel)</button>
          <button class="btn ghost" data-act="cutpdf" ${S.busy ? "disabled" : ""}>Схема распила (PDF)</button></div>
        ${bar(`${backBtn}<button class="btn" data-act="file" data-k="viyar" ${r.blocked || S.busy ? "disabled" : ""}>Скачать файлы</button>`)}`;
    },
    buy: () => {
      const r = S.r, est = r.estimate, buy = (plan() && plan().out && plan().out.buy) || [];
      return `<h1>Купить</h1><p class="sub">Количество посчитано на всю мебель. Цены — недорогие позиции Viyar, для ориентира.</p>
        <h2>Фурнитура</h2><div class="sec">${r.fittings.map(f => {
          const l = est && est.lines.find(x => x.name === f.name);
          return `<div class="item"><span class="t"><b>${esc(f.name.replace(/, пар$/, ""))}</b><small>${l ? `${money(l.price)} грн` : "цены в каталоге нет"}</small></span><span class="r">${count(f)}</span></div>`;
        }).join("") || `<div class="row hint">Фурнитура не нужна.</div>`}</div>
        ${buy.length ? `<h2>Отдельно</h2><div class="sec"><ul class="todo">${buy.map(x => `<li>${esc(cmText(x))}</li>`).join("")}</ul></div>` : ""}
        <div class="btns"><button class="btn ghost" data-act="scopy">Скопировать список</button></div>
        ${bar(`${backBtn}<button class="btn" data-act="spage" data-v="build">Как собрать</button>`)}`;
    },
    build: () => {
      const P = eff(), key = JSON.stringify(P); // детали могли поменять в подробном режиме
      if (!st.guide || st.gkey !== key) { st.guide = Engine.call("api.guide(json.loads(P), CAT)", { P }); st.gkey = key; }
      const g = st.guide;
      if (!g.ok) return `<h1>Собрать</h1><div class="note error">${esc(g.error)}</div>${bar(`${backBtn}<span></span>`)}`;
      const ol = xs => `<ol class="how">${xs.map(x => `<li><b>${esc(x.t)}</b><span>${esc(cmText(x.d))}</span></li>`).join("")}</ol>`;
      const many = g.modules.length > 1;
      return `<h1>Собрать</h1>${view("mini")}${viewBar(true)}
        <h2>Инструмент</h2><p class="sub">${g.tools.map(esc).join(", ")}.</p>
        <h2>Сначала</h2><div class="sec">${ol(g.before)}</div>
        <h2>${many ? "Каждый шкаф" : "Сборка"}</h2>${many ? `<p class="sub">Номера — на схеме выше и в названиях деталей.</p>` : ""}
        ${g.modules.map(m => (many ? `<details class="sec"><summary><b>${esc(m.code)}</b> ${esc(cmText(`${m.title} мм`))}</summary>${ol(m.steps)}</details>` : `<div class="sec">${ol(m.steps)}</div>`)).join("")
          || `<p class="sub">Это набор деталей — порядок сборки зависит от вашей задумки.</p>`}
        ${g.after.length ? `<h2>На месте</h2><div class="sec">${ol(g.after)}</div>` : ""}
        ${bar(`${backBtn}<button class="btn" data-act="spage" data-v="done">К моей мебели</button>`)}`;
    },
  };
  const count = f => `${f.qty} ${/, пар$/.test(f.name) ? "пар" : "шт"}`;
  const drawersNow = () => { const pl = plan(), o = pl.out || {}; return o.drawers ?? pl.spec.drawers ?? (preset().item.drawers || 0); }; // сколько вышло на деле
  const title = () => (plan() && !isKitchen() ? `${(preset().item.name || (preset().t ?? "")) || "Мебель"} ${["w", "h", "d"].map(k => cm(plan().spec[k])).join("×")} см`
    : S.r && S.r.ok ? (isOrder() ? S.p.title || S.r.title : `${S.p.item.name || S.r.title}`) : S.p.name || "Мебель");
  const next = (v, n, t, d) => `<button class="item" data-act="spage" data-v="${v}"><span class="num1">${n}</span><span class="t"><b>${t}</b><small>${d}</small></span><span class="go">›</span></button>`;

  // 3D: холст ставит render() в #v3
  const drawable = () => { const sc = S.r && S.r.ok && S.r.scene; return !!sc && !sc.error && !V3.failed && (sc.units.length > 0 || !!sc.loose); };
  function view(cls) {
    if (!drawable()) return st.err ? "" : `<div class="note">3D-вид здесь недоступен, на заказ это не влияет.</div>`;
    V3.enter(S.p.id);
    V3.plain(st.page !== "build", true);
    const see = st.page === "step" && steps()[st.n][0] === "inside" ? "glass" : "on"; // «Что внутри» — сквозь дверцы
    if (V3.st.fronts !== see) V3.st.fronts = see;
    return `<div id="v3" class="v3 ${cls}${st.err ? " stale" : ""}">${st.photo && cls !== "mini" ? `<button class="thumb" data-act="modal" data-m="sphoto"><img src="${st.photo}" alt="Фото"></button>` : ""}</div>
      <div id="v3info" class="under">${card()}</div>`;
  }
  const viewBar = (asm = false) => (!drawable() ? "" : `<div class="seg sview">${S.r.scene.units.some(u => u.groups.length) ? `<button data-act="v3open" id="v3open">${V3.opened ? "Закрыть всё" : "Открыть всё"}</button>` : ""}
    ${asm ? `<button data-act="v3explode" class="${V3.st.explode ? "on" : ""}">Разобрать</button>` : ""}
    <button data-act="v3dims" class="${V3.st.dims ? "on" : ""}">Размеры</button></div>`);
  function card() { // нажали на шкаф в 3D: у кухни нижний шкаф меняется прямо здесь
    const pid = V3.st.sel, p = pid != null && S.r && S.r.ok && S.r.parts.find(x => x.pid === pid);
    if (!p) return "";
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
        ${opt("water", "Где трубы для мойки", [["left", "Слева"], ["mid", "Посередине"], ["right", "Справа"], ["", "Не важно"]], s.water || "")}
        ${opt("uppers", "Верхние шкафы", [["norm", "Обычные"], ["ceil", "До потолка"], ["none", "Не нужны"]], s.uppers || "norm")}
        ${opt("fronts", "Внизу", [["drawers", "Ящики"], ["doors", "Дверцы"]], s.fronts || "drawers", "Ящики удобнее, дверцы дешевле")}
        ${opt("worktop", "Высота столешницы", [[860, "86 см"], [900, "90 см"], [940, "94 см"]], s.worktop, "Ростом до 165 см — 86, выше 180 см — 94")}</div>`; },
    tech: () => { const s = plan().spec, oven = s.oven || "under", fr = s.fridge || "free", dish = s.dish || "built", hood = s.hood || "built"; return `<div class="sec">
        ${opt("fridge", "Холодильник", [["free", "Отдельный"], ["built", "Встроенный"], ["none", "Не здесь"]], fr)}
        ${fr === "free" ? num("fridge_w", "Его ширина") + num("fridge_h", "Высота") + num("fridge_d", "Глубина") : ""}
        ${fr !== "none" ? opt("fridge_side", "Где стоит", [["left", "Слева"], ["right", "Справа"], ["", "Не важно"]], s.fridge_side || "") : ""}</div><div class="sec">
        ${opt("oven", "Духовка", [["under", "Под варочной"], ["column", "На уровне глаз"], ["stove", "Обычная плита"], ["none", "Нет"]], oven)}
        ${oven === "stove" ? opt("stove_w", "Ширина плиты", [[500, "50 см"], [600, "60 см"]], s.stove_w || 600)
          : opt("hob_w", "Варочная", [[300, "30 см"], [450, "45 см"], [600, "60 см"], [800, "80 см"]], s.hob_w || 600)}
        ${opt("gas", "Готовите на", [[false, "Электричестве"], [true, "Газе"]], !!s.gas)}
        ${opt("hood", "Вытяжка", [["built", "Встроенная"], ["dome", "Купольная"], ["none", "Нет"]], hood)}
        ${opt("mw", "Микроволновка", [["none", "На столешнице или нет"], ["column", "Встроить"]], s.mw || "none")}</div><div class="sec">
        ${opt("dish", "Посудомойка", [["built", "Встроенная"], ["free", "Отдельная"], ["none", "Нет"]], dish)}
        ${dish !== "none" ? opt("dish_w", "Её ширина", [[450, "45 см"], [600, "60 см"]], s.dish_w || 600) : ""}
        ${opt("wash", "Стиральная машина на кухне", [["free", "Да"], ["none", "Нет"]], s.wash || "none")}</div>`; },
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
      const G = [["light", "Светлые"], ["grey", "Серые и чёрный"], ["wood", "Под дерево"], ["colour", "Цветные"]];
      return `${all.length > 1 ? `<div class="seg" style="margin:0 2px 10px">${all.map(([k, t]) => `<button data-act="sslot" data-v="${k}" class="${k === slot ? "on" : ""}">${t}</button>`).join("")}</div>` : ""}
        ${st.photo ? `<p class="sub">Нажмите на нужное место фото — подберу похожий цвет.</p><img class="sphoto pick" src="${st.photo}" data-act="spick" alt="Ваше фото">${near}` : ""}
        ${top ? `<div class="sws">${TOPS.map(sw).join("")}</div><p class="hint" style="margin:8px 6px">Цвет для вида. Саму столешницу купите готовой: размер будет в списке покупок.</p>`
          : G.map(([g, t]) => `<h2>${t}</h2><div class="sws">${PAL.filter(x => x.g === g).map(sw).join("")}</div>`).join("")
            + `${pal(cur) ? "" : `<p class="sub" style="margin-top:10px">Выбрано: ${esc(colorName(cur))}</p>`}
            <div class="btns" style="margin-top:10px"><button class="btn ghost" data-act="sall">Все цвета Viyar</button></div>
            <p class="hint" style="margin:8px 6px">Цена — за лист 18 мм. Экран искажает цвет: до заказа посмотрите образец в магазине.</p>`}`; },
  };

  // ---------- действия ----------
  const go = (page, n) => { st.page = page; if (n != null) st.n = n; st.near = []; V3.st.sel = null; S.screen = "self"; render(); };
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
    sslot: el => { st.slot = el.dataset.v; st.near = []; render(); },
    scolor: el => change(pl => { pl.col[st.slot] = el.dataset.v; }),
    spick: (el, e) => {
      const b = el.getBoundingClientRect(), c = colorAt(el, (e.clientX - b.left) / b.width, (e.clientY - b.top) / b.height), top = st.slot === "top";
      const near = nearest(c, top ? TOPS : PAL).slice(0, 4).map(x => (top ? x.t : x.code));
      change(pl => { pl.col[st.slot] = near[0]; st.near = near; });
    },
    sall: () => openModal({ type: "matpick", key: "self", q: "", kind: "dsp", t: 18 }),
    snext: () => {
      st.kept = true;
      if (st.n < steps().length - 1) { if (!st.err) save(); return go("step", st.n + 1); }
      save();
      if (S.master.mode !== "master") return go("done");
      detail();
    },
    sgo: el => go("step", +el.dataset.n),
    spage: el => go(el.dataset.v),
    sback: () => { if (!back()) ACT.home(); },
    sdetail: () => detail(),
    sdone: () => go("done"),
    scopy: () => copy([...S.r.fittings.map(f => `${f.name.replace(/, пар$/, "")} — ${count(f)}`), ...((plan() && plan().out && plan().out.buy) || []).map(cmText)].join("\n")),
  };
  function detail() { V3.plain(false, false); S.tab = isOrder() ? "modules" : "checks"; S.screen = "result"; render(); }
  function back() { // true — справились сами
    if (S.modal) return false;
    if (S.screen !== "self") {
      if (S.master.mode !== "master" && S.p && (S.screen === "result" || (S.screen === "wizard" && S.step <= 0)) && S.r && S.r.ok) { go("done"); return true; }
      return false;
    }
    if (st.page === "step" && st.n > 0) { go("step", st.n - 1); return true; }
    if (st.page === "step" && !st.kept && st.photo) { go("photo"); return true; }
    if (st.page === "step" && st.kept && S.r && S.r.ok && !st.err && S.master.mode !== "master") { go("done"); return true; }
    if (["order", "buy", "build"].includes(st.page)) { go("done"); return true; }
    if (st.page === "more" && st.from) { go(st.from); return true; }
    return false; // домой
  }
  function opened() { // открыли проект из списка
    Object.assign(st, { page: "done", n: 0, err: null, near: [], kept: true, photo: loadPhoto(S.p.id), guide: null, slot: isKitchen() ? "front" : "body" });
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
    viewKey: () => (S.screen === "self" ? `${st.page}|${st.n}` : ""),
    setColor(code) { S.modal = null; change(pl => { pl.col[st.slot] = code; }); },
    modals: { sphoto: () => `<div class="head"><h3>Ваше фото</h3><button class="x" data-act="close">✕</button></div><img class="sphoto" src="${st.photo}" alt="Ваше фото">` },
    // для проверок
    _debug: { toMM, cmText, nearest, build, sig, begin },
  };
})();
