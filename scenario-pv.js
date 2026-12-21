"use strict";
/* Scénario « ajout de panneaux » : page, calcul et graphiques. Réutilise les fonctions de app.js. */

const PVX_KEY = "battSim.pvAjout.v1";
const PVX_DEFAULT = { kwc: 2, az: 180, tilt: 30, prix: 1200, azRef: 180, tiltRef: 30 };
const PVX_DIRS = [[180, "Plein sud"], [135, "Sud-est"], [225, "Sud-ouest"], [90, "Est"], [270, "Ouest"], [45, "Nord-est"], [315, "Nord-ouest"], [0, "Nord"]];
let pvx = { ...PVX_DEFAULT };
try { pvx = { ...PVX_DEFAULT, ...JSON.parse(localStorage.getItem(PVX_KEY) || "{}") }; } catch (e) {}
let pvxSeries = [];
let pvxDays = new Map();
let pvxCum = new Map();

/** Irradiance relative reçue par un plan (modèle ciel clair simplifié, 45 % de diffus). */
function pvxPoa(tMs, az, tilt) {
  const R = Math.PI / 180, d = new Date(tMs);
  const n = Math.floor((tMs - Date.UTC(d.getUTCFullYear(), 0, 0)) / 86400000);
  const dec = 23.45 * R * Math.sin(2 * Math.PI * (284 + n) / 365);
  const b = 2 * Math.PI * (n - 81) / 364;
  const eot = 9.87 * Math.sin(2 * b) - 7.53 * Math.cos(b) - 1.5 * Math.sin(b); // minutes
  const solar = d.getUTCHours() + d.getUTCMinutes() / 60 + 3.148 / 15 + eot / 60;
  const h = 15 * R * (solar - 12), lat = 45.817 * R;
  const up = Math.sin(lat) * Math.sin(dec) + Math.cos(lat) * Math.cos(dec) * Math.cos(h);
  if (up <= 0.02) return 0;
  const east = -Math.cos(dec) * Math.sin(h);
  const north = Math.cos(lat) * Math.sin(dec) - Math.sin(lat) * Math.cos(dec) * Math.cos(h);
  const s = Math.sin(tilt * R), c = Math.cos(tilt * R);
  const cosi = Math.max(0, east * s * Math.sin(az * R) + north * s * Math.cos(az * R) + up * c);
  const ghi = 1098 * up * Math.exp(-0.059 / up);
  return (0.55 * ghi / Math.max(up, 0.1)) * cosi + 0.45 * ghi * (1 + c) / 2 + 0.2 * ghi * (1 - c) / 2;
}

/**
 * Production ajoutée heure par heure, avec le décalage horaire propre à son exposition.
 * La météo du jour (k = mesuré / théorique actuel) est appliquée au profil solaire du nouveau plan :
 * l'ajout peut donc produire quand les panneaux actuels produisent peu ou pas.
 */
function pvxExtra(points) {
  const sun = points.map((p) => {
    const mid = p.t + (p.durH || 1) * 1800000;
    return { key: dayKeyOf(new Date(p.t)), ref: pvxPoa(mid, pvx.azRef, pvx.tiltRef), neu: pvxPoa(mid, pvx.az, pvx.tilt) };
  });
  const days = new Map();
  points.forEach((p, i) => {
    const d = days.get(sun[i].key) || { prod: 0, ref: 0 };
    d.prod += p.prod;
    d.ref += sun[i].ref * (p.durH || 1);
    days.set(sun[i].key, d);
  });
  const puissance = pvx.kwc / Math.max(0.1, settings.puissanceKwc);
  return points.map((p, i) => {
    const { key, ref, neu } = sun[i];
    if (neu <= 0) return 0;
    const d = days.get(key);
    const jour = d.ref > 0 ? (d.prod / d.ref) * neu * (p.durH || 1) : 0; // météo moyenne du jour
    // Quand les deux plans voient le soleil pareil, on garde la mesure de l'heure (nuages réels).
    const w = Math.min(1, ref / neu) ** 2;
    const heure = ref > 0 ? p.prod * (neu / ref) : 0;
    return puissance * (w * heure + (1 - w) * jour);
  });
}

function pvxSimulate() {
  const points = Array.from(masterData.values()).sort((a, b) => a.t - b.t);
  const extras = pvxExtra(points);
  return points.map((p, i) => {
    const extra = extras[i];
    const autoPlus = Math.min(p.conso, extra);
    const auto = Math.max(0, p.prod - p.retour);
    return { t: new Date(p.t), prod: p.prod, extra, auto, autoPlus, surplus: p.retour + extra - autoPlus,
      conso: p.conso + auto, gain: autoPlus * unitPrice(p.t, p.hour, settings) };
  });
}

function pvxSet(id, v) { document.getElementById(id).textContent = v; }

function renderPvScenario() {
  const has = masterData.size > 0;
  document.getElementById("pvxEmpty").style.display = has ? "none" : "block";
  document.getElementById("pvxResults").style.display = has ? "block" : "none";
  if (!has) return;
  pvxSeries = pvxSimulate();
  pvxDays = new Map();
  pvxCum = new Map();
  const tot = { prod: 0, extra: 0, auto: 0, autoPlus: 0, surplus: 0, gain: 0 };
  for (const p of pvxSeries) {
    const key = dayKeyOf(p.t);
    if (!pvxDays.has(key)) pvxDays.set(key, { key, prod: 0, extra: 0, auto: 0, autoPlus: 0, surplus: 0 });
    const d = pvxDays.get(key);
    for (const k in tot) { tot[k] += p[k]; if (k !== "gain") d[k] += p[k]; }
    pvxCum.set(key, tot.gain);
  }
  const an = 365 / Math.max(1, pvxDays.size);
  const gainAn = tot.gain * an;
  const roi = (prix, g) => fmtAnnees(g > 0 ? prix / g : null);
  const prodTot = tot.prod + tot.extra;
  const gainActuelAn = rentaDays.length ? rentaDays[rentaDays.length - 1].pv * an : 0;
  pvxSet("pvxProd", fmtKwh(tot.extra));
  pvxSet("pvxProdTot", fmtKwh(prodTot));
  pvxSet("pvxAuto", fmtKwh(tot.autoPlus));
  pvxSet("pvxPct", fmtPct(prodTot > 0 ? (tot.auto + tot.autoPlus) / prodTot * 100 : 0));
  pvxSet("pvxSurplus", fmtKwh(tot.surplus));
  pvxSet("pvxGain", fmtEuro(tot.gain));
  pvxSet("pvxGainAn", fmtEuro(gainAn));
  pvxSet("pvxRoi", roi(pvx.prix, gainAn));
  pvxSet("pvxRoiBornes", roi(pvx.prix, gainAn * 1.1) + " / " + roi(pvx.prix, gainAn * 0.8));
  pvxSet("pvxRoiTot", roi(settings.prixPanneaux + pvx.prix, gainActuelAn + gainAn));
  pvxSet("pvxNote", "Calculé sur " + pvxDays.size + " jour(s) d'historique, extrapolés à 365 jours." +
    (pvxDays.size < 330 ? " Moins d'un an de données : la rentabilité dépend fortement des saisons couvertes." : ""));
  renderPvWeekly();
  renderPvDaily();
  renderPvRenta();
}

function renderPvWeekly() {
  const keys = weekWindowKeys();
  if (!keys.length || !pvxDays.size) return;
  applyWeekNav("pvx", keys);
  const days = keys.map((k) => pvxDays.get(k) || { key: k, prod: 0, extra: 0, auto: 0, autoPlus: 0, surplus: 0 });
  const maxVal = Math.max(0.1, ...days.map((d) => Math.max(d.prod + d.extra, d.surplus))) * 1.15;
  document.getElementById("pvxWeekly").innerHTML = buildWeeklyBarsSVG(days, {
    maxVal,
    drawDay: (d, cx, g) => {
      const stack = (i, a, b, c1, c2) => g.bar(g.slot(cx, i), g.yAt(a), g.baseY, c1) +
        g.bar(g.slot(cx, i), g.yAt(a + b), g.yAt(a), c2) + g.label(g.slot(cx, i), g.yAt(a + b), (a + b).toFixed(1));
      return stack(0, d.prod, d.extra, "#f0a94e", "#5bb8e8") + stack(1, d.auto, d.autoPlus, "#7c93c9", "#4fc9a0") +
        stack(2, d.surplus, 0, "#e2665a", "#e2665a");
    },
  });
}

function renderPvDaily() {
  const pts = pvxSeries.filter((p) => dayKeyOf(p.t) === sharedDayKey);
  if (!pts.length) return;
  const i = allDayKeys.indexOf(sharedDayKey);
  pvxSet("pvxDayLabel", sharedDayKey.split("-").reverse().join("/"));
  document.getElementById("pvxDayPrev").disabled = i <= 0;
  document.getElementById("pvxDayNext").disabled = i >= allDayKeys.length - 1;
  const W = 700, H = 280, L = 42, R = 16, T = 14, B = 28;
  const max = Math.max(0.1, ...pts.map((p) => Math.max(p.conso, p.prod + p.extra))) * 1.15;
  const x = (j) => L + (pts.length > 1 ? j * (W - L - R) / (pts.length - 1) : 0);
  const y = (v) => T + (H - T - B) * (1 - v / max);
  let svg = "";
  [0, 0.25, 0.5, 0.75, 1].forEach((f) => {
    svg += `<line x1="${L}" y1="${y(f * max)}" x2="${W - R}" y2="${y(f * max)}" stroke="#2a333f"/>` +
      `<text x="${L - 6}" y="${y(f * max) + 3}" fill="#93a1b0" font-size="10" text-anchor="end">${(f * max).toFixed(1)}</text>`;
  });
  const step = Math.max(1, Math.ceil(pts.length / 8));
  pts.forEach((p, j) => { if (j % step === 0) svg += `<text x="${x(j)}" y="${H - 8}" fill="#93a1b0" font-size="10" text-anchor="middle">${p.t.getHours()}h</text>`; });
  [["#7c93c9", (p) => p.conso], ["#f0a94e", (p) => p.prod], ["#5bb8e8", (p) => p.prod + p.extra], ["#c97bda", (p) => p.extra], ["#e2665a", (p) => p.surplus]].forEach(([c, f]) => {
    svg += `<polyline fill="none" stroke="${c}" stroke-width="2" points="${pts.map((p, j) => x(j).toFixed(1) + "," + y(f(p)).toFixed(1)).join(" ")}"/>`;
  });
  document.getElementById("pvxDaily").innerHTML = `<svg viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg">${svg}</svg>`;
}

/** Mêmes courbes cumulées que la Vue d'ensemble, avec l'ajout de panneaux en plus. */
function renderPvRenta() {
  if (!rentaDays.length || rentaEndKey === null || !pvxCum.size) return;
  const win = rentaWindowRows(), b = rentaBounds();
  const sets = [
    ["Panneaux actuels", "#f0a94e", settings.prixPanneaux, (r) => r.pv],
    ["Ajout de panneaux", "#5bb8e8", pvx.prix, (r) => pvxCum.get(r.key) || 0],
    ["Batterie", "#4fc9a0", settings.prixBatterie, (r) => r.batt],
    ["Ballon", "#c97bda", settings.ballonPrix, (r) => r.ballon],
  ];
  const label = fmtJourMois(win.startKey) + " → " + fmtJourMois(win.endKey) + "/" + win.endKey.slice(0, 4);
  ["pvxPctR", "pvxEurR"].forEach((id) => {
    pvxSet(id + "Label", label);
    document.getElementById(id + "Prev").disabled = rentaEndKey <= b.minEnd;
    document.getElementById(id + "Next").disabled = rentaEndKey >= b.last;
  });
  document.getElementById("pvxPctRChart").innerHTML = buildRentaLinesSVG(win,
    sets.map(([, color, prix, f]) => ({ color, vals: win.rows.map((r) => (prix > 0 ? f(r) / prix * 100 : null)) })),
    { fmtTick: (v) => Math.round(v) + " %", refLine: 100, refLabel: "investissement remboursé" });
  document.getElementById("pvxEurRChart").innerHTML = buildRentaLinesSVG(win,
    sets.map(([, color, , f]) => ({ color, vals: win.rows.map(f) })),
    { fmtTick: (v) => Math.round(v) + " €" });
}

function buildPvPage() {
  const kpi = (id, label) => `<div class="kpi accent-solar"><div class="label">${label}</div><div class="value" id="${id}">–</div></div>`;
  const nav = (p, l) => `<div class="day-nav"><button id="${p}Prev" class="day-nav-btn" aria-label="Précédent">‹</button><span id="${l}" class="day-label" style="min-width:150px;">–</span><button id="${p}Next" class="day-nav-btn" aria-label="Suivant">›</button></div>`;
  const legend = (items) => `<div class="legend-row" style="flex-wrap:wrap;">${items.map(([c, t]) => `<span class="legend-item"><span class="swatch" style="background:${c}"></span>${t}</span>`).join("")}</div>`;
  const chart = (title, body) => `<div class="chart-wrap"><h2>${title}</h2>${body}</div>`;
  const dirs = PVX_DIRS.map(([v, t]) => `<option value="${v}">${t}</option>`).join("");
  const num = (id, label, step) => `<div class="field"><label for="pvx_${id}">${label}</label><input type="number" id="pvx_${id}" step="${step}" min="0"></div>`;
  const sel = (id, label) => `<div class="field"><label for="pvx_${id}">${label}</label><select id="pvx_${id}">${dirs}</select></div>`;
  const lines = [["#f0a94e", "Panneaux actuels"], ["#5bb8e8", "Ajout"], ["#4fc9a0", "Batterie"], ["#c97bda", "Ballon"]];

  const section = document.createElement("section");
  section.className = "view";
  section.id = "view-pvajout";
  section.innerHTML = `
  <div class="card card--solar"><h2>Ajouter des panneaux</h2>
    <div class="field-row">${num("kwc", "Puissance ajoutée (kWc)", 0.1)}${sel("az", "Exposition de l'ajout")}</div>
    <div class="field-row">${num("tilt", "Inclinaison de l'ajout (°)", 5)}${num("prix", "Prix de l'ajout (€, à vérifier)", 50)}</div>
    <div class="field-row">${sel("azRef", "Exposition actuelle")}${num("tiltRef", "Inclinaison actuelle (°)", 5)}</div>
  </div>
  <div id="pvxEmpty" class="empty-state"><p>Importe ton historique Shelly dans Vue d'ensemble pour simuler l'ajout.</p></div>
  <div id="pvxResults">
    <div class="kpi-grid">${kpi("pvxProd", "Production ajoutée (période)")}${kpi("pvxProdTot", "Production totale")}${kpi("pvxAuto", "Autoconsommé en plus")}${kpi("pvxPct", "% autoconso. total")}${kpi("pvxSurplus", "Surplus exporté total")}${kpi("pvxGain", "Économie de l'ajout (période)")}${kpi("pvxGainAn", "Économie annuelle de l'ajout")}${kpi("pvxRoi", "Rentabilité de l'ajout")}${kpi("pvxRoiBornes", "Optimiste / pessimiste")}${kpi("pvxRoiTot", "Rentabilité installation totale")}</div>
    <p class="note" id="pvxNote"></p>
    <p class="note">Estimation : production mesurée, mise à l'échelle par la puissance et l'exposition. Sans revente du surplus, ombrage ni écrêtage de l'onduleur. Optimiste : économie +10 % ; pessimiste : −20 % (marges choisies, non mesurées).</p>
    ${chart("Bilan par jour", nav("pvxWeek", "pvxWeekLabel") + legend([["#f0a94e", "Production actuelle"], ["#5bb8e8", "Production ajoutée"], ["#7c93c9", "Autoconso. actuelle"], ["#4fc9a0", "Autoconso. en plus"], ["#e2665a", "Surplus"]]) + '<div id="pvxWeekly" class="svg-chart"></div>')}
    ${chart("Vue journalière (kWh)", nav("pvxDay", "pvxDayLabel") + legend([["#7c93c9", "Consommation"], ["#f0a94e", "Production actuelle"], ["#5bb8e8", "Production avec ajout"], ["#c97bda", "Ajout seul"], ["#e2665a", "Surplus"]]) + '<div id="pvxDaily" class="svg-chart"></div>')}
    ${chart("Part de l'investissement amorti", nav("pvxPctR", "pvxPctRLabel") + legend(lines) + '<div id="pvxPctRChart" class="svg-chart"></div>')}
    ${chart("Argent économisé (cumulé)", nav("pvxEurR", "pvxEurRLabel") + legend(lines) + '<div id="pvxEurRChart" class="svg-chart"></div>')}
  </div>`;
  document.querySelector("main").appendChild(section);

  // applyWeekNav attend les identifiants <préfixe>WeekPrevBtn / NextBtn
  const on = (id, fn) => document.getElementById(id).addEventListener("click", fn);
  document.getElementById("pvxWeekPrev").id = "pvxWeekPrevBtn";
  document.getElementById("pvxWeekNext").id = "pvxWeekNextBtn";
  on("pvxWeekPrevBtn", () => shiftWeek(-1)); on("pvxWeekNextBtn", () => shiftWeek(1));
  on("pvxDayPrev", () => shiftDay(-1)); on("pvxDayNext", () => shiftDay(1));
  ["pvxPctR", "pvxEurR"].forEach((p) => { on(p + "Prev", () => shiftRenta(-1)); on(p + "Next", () => shiftRenta(1)); });

  for (const key of Object.keys(PVX_DEFAULT)) {
    const el = document.getElementById("pvx_" + key);
    el.value = pvx[key];
    el.addEventListener("change", () => {
      const v = parseFloat(el.value);
      pvx[key] = Number.isFinite(v) && v >= 0 ? v : PVX_DEFAULT[key];
      el.value = pvx[key];
      try { localStorage.setItem(PVX_KEY, JSON.stringify(pvx)); } catch (e) {}
      renderPvScenario();
    });
  }

  const tab = document.createElement("button");
  tab.dataset.view = "pvajout";
  tab.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 15l3-10h12l3 10zM12 5v10M5 10h14M12 15v5M9 20h6"/></svg>+ Panneaux';
  tab.addEventListener("click", () => switchView("pvajout"));
  const bar = document.querySelector("nav.tabbar");
  bar.insertBefore(tab, bar.lastElementChild);
  document.getElementById("clearDataBtn").addEventListener("click", renderPvScenario);
}

buildPvPage();
renderPvScenario();
