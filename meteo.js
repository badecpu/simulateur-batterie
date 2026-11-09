"use strict";

/* ============================================================
   1. CONFIGURATION & CACHE INDEXEDDB
   ============================================================ */

const METEO_LAT = 45.817;
const METEO_LON = 3.148;
const METEO_TZ = "Europe/Paris";
const PERFORMANCE_RATIO = 0.8; // pertes réelles (onduleur, câblage, température, salissure) — hypothèse standard

const DB_NAME = "battSimMeteo";
const DB_STORE = "weatherCache";

function openMeteoDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(DB_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function dbGet(key) {
  try {
    const db = await openMeteoDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(DB_STORE, "readonly");
      const req = tx.objectStore(DB_STORE).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  } catch (e) {
    return null; // IndexedDB indisponible : on retombera sur un fetch réseau
  }
}

async function dbSet(key, value) {
  try {
    const db = await openMeteoDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(DB_STORE, "readwrite");
      tx.objectStore(DB_STORE).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (e) {
    // Échec silencieux : le cache est un confort, pas une exigence
  }
}

/* ============================================================
   2. APPEL API OPEN-METEO (avec cache)
   ============================================================ */

function isoDate(d) {
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}

/**
 * Récupère les données météo journalières entre deux dates (incluses),
 * en passant par le cache IndexedDB si déjà téléchargées.
 * Retourne un tableau [{date, sunshineH, daylightH, ghiKwhM2, tempMax, tempMin}].
 */
async function fetchWeatherRange(startDate, endDate) {
  const cacheKey = isoDate(startDate) + "_" + isoDate(endDate);
  const cached = await dbGet(cacheKey);
  if (cached) return cached;

  const url =
    "https://archive-api.open-meteo.com/v1/archive" +
    "?latitude=" + METEO_LAT + "&longitude=" + METEO_LON +
    "&start_date=" + isoDate(startDate) + "&end_date=" + isoDate(endDate) +
    "&daily=sunshine_duration,daylight_duration,shortwave_radiation_sum,temperature_2m_max,temperature_2m_min" +
    "&timezone=" + encodeURIComponent(METEO_TZ);

  const response = await fetch(url);
  if (!response.ok) {
    let reason = response.status;
    try { const errJson = await response.json(); if (errJson.reason) reason = errJson.reason; } catch (e) {}
    throw new Error("Erreur API météo (" + reason + ")");
  }
  const json = await response.json();
  if (!json.daily || !json.daily.time) {
    throw new Error("Réponse météo inattendue (pas de données journalières).");
  }

  const days = json.daily.time.map((dateStr, i) => ({
    date: dateStr,
    sunshineH: (json.daily.sunshine_duration[i] || 0) / 3600,
    daylightH: (json.daily.daylight_duration[i] || 0) / 3600,
    ghiKwhM2: (json.daily.shortwave_radiation_sum[i] || 0) / 3.6, // MJ/m² -> kWh/m²
    tempMax: json.daily.temperature_2m_max[i],
    tempMin: json.daily.temperature_2m_min[i],
  })).filter((d) => d.ghiKwhM2 != null && !Number.isNaN(d.ghiKwhM2));

  await dbSet(cacheKey, days);
  return days;
}

/* ============================================================
   3. CLIMATOLOGIE MENSUELLE & PROFILS HORAIRES TYPIQUES
   ============================================================ */

/** Moyenne, par mois calendaire (1-12), du GHI et des heures d'ensoleillement/jour de lumière. */
function computeMonthlyClimatology(weatherDays) {
  const buckets = {}; // month(1-12) -> {ghiSum, sunshineSum, daylightSum, n}
  for (const d of weatherDays) {
    const month = Number(d.date.slice(5, 7));
    if (!buckets[month]) buckets[month] = { ghiSum: 0, sunshineSum: 0, daylightSum: 0, n: 0 };
    buckets[month].ghiSum += d.ghiKwhM2;
    buckets[month].sunshineSum += d.sunshineH;
    buckets[month].daylightSum += d.daylightH;
    buckets[month].n++;
  }
  const climatology = {};
  for (let m = 1; m <= 12; m++) {
    const b = buckets[m];
    climatology[m] = b && b.n > 0
      ? { avgGhi: b.ghiSum / b.n, avgSunshineH: b.sunshineSum / b.n, avgDaylightH: b.daylightSum / b.n }
      : { avgGhi: 0, avgSunshineH: 0, avgDaylightH: 0 };
  }
  return climatology;
}

/**
 * Construit les profils horaires moyens réels de consommation totale (kWh),
 * séparément pour jours de semaine et week-end, à partir de l'historique Shelly importé.
 */
function computeTypicalConsoProfiles() {
  const sums = { weekday: new Array(24).fill(0), weekend: new Array(24).fill(0) };
  const counts = { weekday: new Array(24).fill(0), weekend: new Array(24).fill(0) };

  for (const p of masterData.values()) {
    const date = new Date(p.t);
    const isWeekend = date.getDay() === 0 || date.getDay() === 6;
    const key = isWeekend ? "weekend" : "weekday";
    const consoTotale = p.conso + Math.max(0, p.prod - p.retour);
    sums[key][p.hour] += consoTotale;
    counts[key][p.hour]++;
  }

  const avg = (key) => sums[key].map((s, h) => (counts[key][h] > 0 ? s / counts[key][h] : 0));
  return { weekday: avg("weekday"), weekend: avg("weekend") };
}

/**
 * Dérive un profil "hors saison piscine" en retirant la consommation de la
 * pompe des heures où elle tourne habituellement. Le profil observé (issu de
 * l'historique importé) est supposé être "en saison" par défaut.
 */
function buildOffSeasonProfile(profile, cfg) {
  if (!cfg.poolActive) return profile;
  return profile.map((v, h) => (h >= cfg.poolStartHour && h < cfg.poolEndHour ? Math.max(0, v - cfg.poolPowerKw) : v));
}

function isPoolSeasonMonth(month1to12, cfg) {
  if (!cfg.poolActive) return false;
  return month1to12 >= cfg.poolMonthStart && month1to12 <= cfg.poolMonthEnd;
}

/** Répartit une production journalière moyenne (kWh) sur 24h en courbe solaire (sinus), centrée à 12h30. */
function buildPvHourlyShape(dailyKwh, daylightH) {
  const center = 12.5;
  const half = Math.max(0.5, daylightH / 2);
  const start = center - half, end = center + half;
  const raw = new Array(24).fill(0);
  for (let h = 0; h < 24; h++) {
    const mid = h + 0.5;
    if (mid > start && mid < end) {
      raw[h] = Math.sin(Math.PI * (mid - start) / (end - start));
    }
  }
  const rawSum = raw.reduce((s, v) => s + v, 0);
  if (rawSum <= 0) return raw;
  return raw.map((v) => (v / rawSum) * dailyKwh);
}

/* ============================================================
   3b. DONNÉES RÉELLES ENEDIS (consommation quotidienne, plusieurs années)
   ============================================================ */

let enedisDailyCache = null;

/**
 * Charge enedis-conso.json (export Linky réel, consommation quotidienne en kWh),
 * préparé à l'avance à partir des fichiers fournis par l'utilisateur.
 * Retourne null si le fichier est absent (l'app reste fonctionnelle sans).
 */
async function fetchEnedisData() {
  if (enedisDailyCache) return enedisDailyCache;
  try {
    const response = await fetch("enedis-conso.json", { cache: "no-store" });
    if (!response.ok) return null;
    const data = await response.json();
    enedisDailyCache = Array.isArray(data) ? data : null;
    return enedisDailyCache;
  } catch (e) {
    return null;
  }
}

/** Moyenne, par mois calendaire (1-12), de la consommation quotidienne réelle Enedis (kWh/jour). */
function computeEnedisMonthlyClimatology(enedisDaily) {
  const buckets = {};
  for (const d of enedisDaily) {
    const month = Number(d.date.slice(5, 7));
    if (!buckets[month]) buckets[month] = { sum: 0, n: 0 };
    buckets[month].sum += d.kwh;
    buckets[month].n++;
  }
  const clim = {};
  for (let m = 1; m <= 12; m++) {
    clim[m] = buckets[m] && buckets[m].n > 0 ? buckets[m].sum / buckets[m].n : null;
  }
  return clim;
}

/** Normalise un profil horaire pour qu'il somme à 1 (conserve sa forme, pas son total). */
function normalizeShape(profile) {
  const sum = profile.reduce((s, v) => s + v, 0);
  if (sum <= 0) return profile.map(() => 1 / 24);
  return profile.map((v) => v / sum);
}

/* ============================================================
   3c. TARIFICATION TEMPO — prix moyen attendu d'un kWh futur
   ============================================================ */

// Répartition officielle des jours Tempo sur une saison : 300 bleus, 43 blancs, 22 rouges.
const OFFICIAL_TEMPO_FREQ = { 1: 300 / 365, 2: 43 / 365, 3: 22 / 365 };

/**
 * Prix du kWh d'une heure future. En formule Tempo, la couleur des jours à venir est
 * inconnue : on prend la moyenne des prix pondérée par la fréquence de chaque couleur
 * pour ce mois (tempoFreq), sinon la répartition officielle annuelle.
 */
function projectionUnitPrice(month0, hour, cfg, tempoFreq) {
  const night = isNightHour(hour, cfg.hcStart, cfg.hcEnd);
  if (cfg.tarifMode !== "tempo") return night ? cfg.tarifNuit : cfg.tarifJour;
  const f = (tempoFreq && tempoFreq[month0 + 1]) || OFFICIAL_TEMPO_FREQ;
  let price = 0;
  for (const code of [1, 2, 3]) {
    const [hp, hc] = tempoPricesFor(code, cfg);
    price += f[code] * (night ? hc : hp);
  }
  return price;
}

/** Charge (si besoin) les couleurs des 3 dernières saisons Tempo complètes. */
async function ensureTempoHistory() {
  const now = new Date();
  const currentStart = now.getMonth() >= 8 ? now.getFullYear() : now.getFullYear() - 1;
  const daysBySeason = {};
  for (const key of tempoColors.keys()) {
    const y = Number(key.slice(0, 4)), mo = Number(key.slice(5, 7));
    const s = mo >= 9 ? y : y - 1;
    daysBySeason[s] = (daysBySeason[s] || 0) + 1;
  }
  const toFetch = [currentStart - 1, currentStart - 2, currentStart - 3]
    .filter((s) => (daysBySeason[s] || 0) < 300)
    .map((s) => s + "-" + (s + 1));
  if (toFetch.length) await fetchTempoSeasons(toFetch);
}

/** Fréquence de chaque couleur par mois calendaire, sur les saisons complètes déjà chargées. */
function computeTempoMonthlyFreq() {
  const now = new Date();
  const currentStart = now.getMonth() >= 8 ? now.getFullYear() : now.getFullYear() - 1;
  const counts = {};
  for (let mo = 1; mo <= 12; mo++) counts[mo] = { 1: 0, 2: 0, 3: 0, n: 0 };
  for (const [key, code] of tempoColors) {
    const y = Number(key.slice(0, 4)), mo = Number(key.slice(5, 7));
    const seasonStart = mo >= 9 ? y : y - 1;
    if (seasonStart >= currentStart) continue; // saison en cours : incomplète, on l'ignore
    counts[mo][code]++;
    counts[mo].n++;
  }
  const freq = {};
  let usedHistory = false;
  for (let mo = 1; mo <= 12; mo++) {
    const c = counts[mo];
    if (c.n >= 20) {
      freq[mo] = { 1: c[1] / c.n, 2: c[2] / c.n, 3: c[3] / c.n };
      usedHistory = true;
    } else {
      freq[mo] = OFFICIAL_TEMPO_FREQ;
    }
  }
  return { freq, usedHistory };
}

/* ============================================================
   4. MOTEUR DE PROJECTION SUR 12 MOIS GLISSANTS
   ============================================================ */

/**
 * Simule heure par heure les 12 prochains mois calendaires (continu, la batterie
 * garde son état d'un mois à l'autre) à partir de la climatologie météo et des
 * profils de consommation réels, puis agrège par mois et sur l'année.
 */
function runYearProjection(climatology, consoProfilesInSeason, cfg, enedisMonthlyClim, tempoFreq) {
  const consoProfilesOffSeason = {
    weekday: buildOffSeasonProfile(consoProfilesInSeason.weekday, cfg),
    weekend: buildOffSeasonProfile(consoProfilesInSeason.weekend, cfg),
  };
  const shapesInSeason = { weekday: normalizeShape(consoProfilesInSeason.weekday), weekend: normalizeShape(consoProfilesInSeason.weekend) };
  const shapesOffSeason = { weekday: normalizeShape(consoProfilesOffSeason.weekday), weekend: normalizeShape(consoProfilesOffSeason.weekend) };

  const now = new Date();
  const monthsMeta = [];
  for (let m = 0; m < 12; m++) {
    const d = new Date(now.getFullYear(), now.getMonth() + m, 1);
    monthsMeta.push({ year: d.getFullYear(), month: d.getMonth(), label: d.toLocaleDateString("fr-FR", { month: "short", year: "2-digit" }) });
  }

  const capaciteKwh = cfg.capaciteKwh;
  const socMinKwh = capaciteKwh * (cfg.socMinPct / 100);
  let soc = capaciteKwh * (cfg.socInitialPct / 100);
  const efficacite = cfg.rendementPct / 100;
  const puissanceMaxKw = cfg.puissanceMaxKw > 0 ? cfg.puissanceMaxKw : Infinity;

  const monthlyResults = monthsMeta.map((m) => ({
    ...m, prod: 0, conso: 0, autoconsoDirecte: 0, autoconsoBatt: 0, economieSeul: 0, economieBatt: 0,
  }));

  for (let mi = 0; mi < monthsMeta.length; mi++) {
    const { year, month } = monthsMeta[mi];
    const climMonth = climatology[month + 1]; // climatology est indexée 1-12
    const dailyProdKwh = cfg.puissanceKwc * climMonth.avgGhi * PERFORMANCE_RATIO;
    const pvShape = buildPvHourlyShape(dailyProdKwh, climMonth.avgDaylightH);

    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const enSaison = isPoolSeasonMonth(month + 1, cfg);
    const shapesDuMois = enSaison ? shapesInSeason : shapesOffSeason;
    const profilesDuMois = enSaison ? consoProfilesInSeason : consoProfilesOffSeason;

    // Total journalier calibré sur la vraie moyenne Enedis du mois si disponible,
    // sinon repli sur le total du profil horaire observé (Shelly).
    const enedisAvg = enedisMonthlyClim ? enedisMonthlyClim[month + 1] : null;
    const fallbackDailyKwh = { weekday: profilesDuMois.weekday.reduce((s, v) => s + v, 0), weekend: profilesDuMois.weekend.reduce((s, v) => s + v, 0) };

    for (let day = 1; day <= daysInMonth; day++) {
      const date = new Date(year, month, day);
      const isWeekend = date.getDay() === 0 || date.getDay() === 6;
      const shape = isWeekend ? shapesDuMois.weekend : shapesDuMois.weekday;
      const targetDailyKwh = enedisAvg != null ? enedisAvg : (isWeekend ? fallbackDailyKwh.weekend : fallbackDailyKwh.weekday);

      for (let hour = 0; hour < 24; hour++) {
        const prod = pvShape[hour];
        const conso = shape[hour] * targetDailyKwh;
        const surplus = Math.max(0, prod - conso);
        const deficit = Math.max(0, conso - prod);
        const directAutoconso = Math.min(prod, conso);

        const chargeable = Math.min(surplus, puissanceMaxKw);
        const place = Math.max(0, capaciteKwh - soc);
        const stocke = Math.min(chargeable * efficacite, place);
        soc += stocke;

        const dispo = Math.max(0, soc - socMinKwh);
        const dechargeable = Math.min(deficit, dispo, puissanceMaxKw);
        soc -= dechargeable;

        const tarif = projectionUnitPrice(month, hour, cfg, tempoFreq);

        const r = monthlyResults[mi];
        r.prod += prod;
        r.conso += conso;
        r.autoconsoDirecte += directAutoconso;
        r.autoconsoBatt += directAutoconso + dechargeable;
        r.economieSeul += directAutoconso * tarif;
        r.economieBatt += (directAutoconso + dechargeable) * tarif;
      }
    }
  }

  const totals = monthlyResults.reduce((acc, r) => ({
    prod: acc.prod + r.prod,
    conso: acc.conso + r.conso,
    autoconsoDirecte: acc.autoconsoDirecte + r.autoconsoDirecte,
    autoconsoBatt: acc.autoconsoBatt + r.autoconsoBatt,
    economieSeul: acc.economieSeul + r.economieSeul,
    economieBatt: acc.economieBatt + r.economieBatt,
  }), { prod: 0, conso: 0, autoconsoDirecte: 0, autoconsoBatt: 0, economieSeul: 0, economieBatt: 0 });

  return { monthlyResults, totals };
}

/**
 * Même principe que runYearProjection, mais pour le scénario ballon ECS
 * (mutuellement exclusif avec la batterie) : modèle thermique continu sur
 * les 12 mois, charge solaire plafonnée par la température limite.
 */
function runYearProjectionBallon(climatology, consoProfilesInSeason, cfg, enedisMonthlyClim, tempoFreq) {
  const consoProfilesOffSeason = {
    weekday: buildOffSeasonProfile(consoProfilesInSeason.weekday, cfg),
    weekend: buildOffSeasonProfile(consoProfilesInSeason.weekend, cfg),
  };
  const shapesInSeason = { weekday: normalizeShape(consoProfilesInSeason.weekday), weekend: normalizeShape(consoProfilesInSeason.weekend) };
  const shapesOffSeason = { weekday: normalizeShape(consoProfilesOffSeason.weekday), weekend: normalizeShape(consoProfilesOffSeason.weekend) };

  const now = new Date();
  const monthsMeta = [];
  for (let m = 0; m < 12; m++) {
    const d = new Date(now.getFullYear(), now.getMonth() + m, 1);
    monthsMeta.push({ year: d.getFullYear(), month: d.getMonth(), label: d.toLocaleDateString("fr-FR", { month: "short", year: "2-digit" }) });
  }

  const kwhPerDegC = cfg.ballonVolumeL * 0.001163;
  let T = cfg.ballonTempInitiale;
  const lossPerHour = cfg.ballonPertesDegresJour / 24;
  // Même répartition du besoin ECS que le modèle journalier (pic 19h, grosses douches).
  const drawShape = new Array(24).fill(0);
  drawShape[7] = 0.10;
  drawShape[12] = 0.15;
  drawShape[19] = 0.75;
  const rendementChaudiere = Math.max(0.01, cfg.ballonRendementChaudiere / 100);

  const monthlyResults = monthsMeta.map((m) => ({
    ...m, prod: 0, conso: 0, autoconsoDirecte: 0, autoconsoBallon: 0, economieSeul: 0, economieBallon: 0,
  }));

  for (let mi = 0; mi < monthsMeta.length; mi++) {
    const { year, month } = monthsMeta[mi];
    const climMonth = climatology[month + 1];
    const dailyProdKwh = cfg.puissanceKwc * climMonth.avgGhi * PERFORMANCE_RATIO;
    const pvShape = buildPvHourlyShape(dailyProdKwh, climMonth.avgDaylightH);

    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const enSaison = isPoolSeasonMonth(month + 1, cfg);
    const shapesDuMois = enSaison ? shapesInSeason : shapesOffSeason;
    const profilesDuMois = enSaison ? consoProfilesInSeason : consoProfilesOffSeason;

    const enedisAvg = enedisMonthlyClim ? enedisMonthlyClim[month + 1] : null;
    const fallbackDailyKwh = { weekday: profilesDuMois.weekday.reduce((s, v) => s + v, 0), weekend: profilesDuMois.weekend.reduce((s, v) => s + v, 0) };

    for (let day = 1; day <= daysInMonth; day++) {
      const date = new Date(year, month, day);
      const isWeekend = date.getDay() === 0 || date.getDay() === 6;
      const shape = isWeekend ? shapesDuMois.weekend : shapesDuMois.weekday;
      const targetDailyKwh = enedisAvg != null ? enedisAvg : (isWeekend ? fallbackDailyKwh.weekend : fallbackDailyKwh.weekday);

      for (let hour = 0; hour < 24; hour++) {
        const prod = pvShape[hour];
        const conso = shape[hour] * targetDailyKwh;
        const surplus = Math.max(0, prod - conso);
        const directAutoconso = Math.min(prod, conso);

        // Pertes thermiques puis soutirage ECS de l'heure
        T = Math.max(cfg.ballonTempFroide, T - lossPerHour);
        const drawKwh = drawShape[hour] * cfg.ballonBesoinKwhJour;
        if (drawKwh > 0 && kwhPerDegC > 0) T = Math.max(cfg.ballonTempFroide, T - drawKwh / kwhPerDegC);

        // Charge solaire, plafonnée par la puissance (boucle toujours au pas d'1h,
        // donc pas de conversion kW→kWh supplémentaire ici) et la température limite
        const energieDispo = Math.min(surplus, cfg.ballonPuissanceKw);
        let diverti = 0;
        if (energieDispo > 0 && kwhPerDegC > 0 && T < cfg.ballonTempLimite) {
          const placeKwh = (cfg.ballonTempLimite - T) * kwhPerDegC;
          diverti = Math.min(energieDispo, placeKwh);
          T += diverti / kwhPerDegC;
        }

        const tarif = projectionUnitPrice(month, hour, cfg, tempoFreq);

        const r = monthlyResults[mi];
        r.prod += prod;
        r.conso += conso;
        r.autoconsoDirecte += directAutoconso;
        r.autoconsoBallon += directAutoconso + diverti;
        r.economieSeul += directAutoconso * tarif;
        // Économie = coût du gaz évité (tarif gaz ÷ rendement chaudière), pas le tarif électrique.
        r.economieBallon += (diverti / rendementChaudiere) * cfg.ballonTarifGazKwh;
      }
    }
  }

  const totals = monthlyResults.reduce((acc, r) => ({
    prod: acc.prod + r.prod,
    conso: acc.conso + r.conso,
    autoconsoDirecte: acc.autoconsoDirecte + r.autoconsoDirecte,
    autoconsoBallon: acc.autoconsoBallon + r.autoconsoBallon,
    economieSeul: acc.economieSeul + r.economieSeul,
    economieBallon: acc.economieBallon + r.economieBallon,
  }), { prod: 0, conso: 0, autoconsoDirecte: 0, autoconsoBallon: 0, economieSeul: 0, economieBallon: 0 });

  return { monthlyResults, totals };
}

/* ============================================================
   5. GRAPHIQUES SVG
   ============================================================ */

function buildCorrelationChartSVG(labels, consoKwh, prodKwh, sunshineH) {
  const W = 700, H = 280;
  const padL = 42, padR = 42, padT = 14, padB = 28;
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const n = labels.length;
  const maxKwh = Math.max(0.1, ...consoKwh, ...prodKwh) * 1.15;
  const maxSun = Math.max(0.1, ...sunshineH) * 1.15;

  const xAt = (i) => padL + (n > 1 ? (i * plotW) / (n - 1) : plotW / 2);
  const yKwhAt = (v) => padT + plotH * (1 - v / maxKwh);
  const ySunAt = (v) => padT + plotH * (1 - v / maxSun);
  const pathOf = (values, yFn) => values.map((v, i) => (i === 0 ? "M" : "L") + xAt(i).toFixed(1) + " " + yFn(v).toFixed(1)).join(" ");

  const step = Math.max(1, Math.ceil(n / 8));
  const xLabels = labels.map((lab, i) => {
    if (i % step !== 0 && i !== n - 1) return "";
    return '<text x="' + xAt(i).toFixed(1) + '" y="' + (H - 8) + '" fill="#93a1b0" font-size="10" text-anchor="middle">' + lab + "</text>";
  }).join("");

  const gridLines = [0, 0.25, 0.5, 0.75, 1].map((f) => {
    const yy = (padT + plotH * (1 - f)).toFixed(1);
    return '<line x1="' + padL + '" y1="' + yy + '" x2="' + (W - padR) + '" y2="' + yy + '" stroke="#2a333f" stroke-width="1" />';
  }).join("");

  const yKwhLabels = [0, maxKwh / 2, maxKwh].map((v) => '<text x="' + (padL - 6) + '" y="' + (yKwhAt(v) + 3).toFixed(1) + '" fill="#93a1b0" font-size="10" text-anchor="end">' + v.toFixed(1) + "</text>").join("");
  const ySunLabels = [0, maxSun / 2, maxSun].map((v) => '<text x="' + (W - padR + 6) + '" y="' + (ySunAt(v) + 3).toFixed(1) + '" fill="#93a1b0" font-size="10" text-anchor="start">' + v.toFixed(1) + "</text>").join("");

  return (
    '<svg viewBox="0 0 ' + W + " " + H + '" xmlns="http://www.w3.org/2000/svg">' +
    gridLines + xLabels + yKwhLabels + ySunLabels +
    '<path d="' + pathOf(consoKwh, yKwhAt) + '" fill="none" stroke="#7c93c9" stroke-width="2" />' +
    '<path d="' + pathOf(prodKwh, yKwhAt) + '" fill="none" stroke="#f0a94e" stroke-width="2" />' +
    '<path d="' + pathOf(sunshineH, ySunAt) + '" fill="none" stroke="#e8c468" stroke-width="2" stroke-dasharray="4 3" />' +
    "</svg>"
  );
}

function buildMonthlyBarChartSVG(monthlyResultsBatt, monthlyResultsBallon) {
  const W = 700, H = 320;
  const padL = 42, padR = 10, padT = 14, padB = 34;
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const n = monthlyResultsBatt.length;
  const maxVal = Math.max(0.1, ...monthlyResultsBatt.map((m) => Math.max(m.prod, m.conso))) * 1.15;
  const yAt = (v) => padT + plotH * (1 - v / maxVal);

  const groupW = plotW / n;
  const barW = groupW / 6;

  let bars = "";
  monthlyResultsBatt.forEach((m, i) => {
    const mBallon = monthlyResultsBallon ? monthlyResultsBallon[i] : null;
    const gx = padL + i * groupW + groupW / 2;
    const items = [
      { v: m.prod, color: "#f0a94e", offset: -1.5 },
      { v: m.conso, color: "#7c93c9", offset: -0.5 },
      { v: m.autoconsoBatt, color: "#4fc9a0", offset: 0.5 },
    ];
    if (mBallon) items.push({ v: mBallon.autoconsoBallon, color: "#c97bda", offset: 1.5 });
    for (const b of items) {
      const x = gx + b.offset * barW - barW / 2;
      const y = yAt(b.v);
      const h = padT + plotH - y;
      bars += '<rect x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + Math.max(0, h).toFixed(1) + '" fill="' + b.color + '" rx="1.5" />';
    }
    bars += '<text x="' + gx.toFixed(1) + '" y="' + (H - 12) + '" fill="#93a1b0" font-size="9" text-anchor="middle">' + m.label + "</text>";
  });

  const gridLines = [0, 0.25, 0.5, 0.75, 1].map((f) => {
    const yy = (padT + plotH * (1 - f)).toFixed(1);
    return '<line x1="' + padL + '" y1="' + yy + '" x2="' + (W - padR) + '" y2="' + yy + '" stroke="#2a333f" stroke-width="1" />';
  }).join("");
  const yLabels = [0, maxVal / 2, maxVal].map((v) => '<text x="' + (padL - 6) + '" y="' + (yAt(v) + 3).toFixed(1) + '" fill="#93a1b0" font-size="10" text-anchor="end">' + v.toFixed(0) + "</text>").join("");

  return '<svg viewBox="0 0 ' + W + " " + H + '" xmlns="http://www.w3.org/2000/svg">' + gridLines + yLabels + bars + "</svg>";
}

/* ============================================================
   6. ORCHESTRATION & RENDU
   ============================================================ */

const meteoStatusEl = document.getElementById("meteoStatus");
const loadMeteoBtn = document.getElementById("loadMeteoBtn");

function fmtHeures(v) { return v.toLocaleString("fr-FR", { maximumFractionDigits: 1 }) + " h"; }

async function loadMeteoAndProject() {
  if (masterData.size === 0) {
    meteoStatusEl.textContent = "Importe d'abord ton historique Shelly dans le Tableau de bord.";
    meteoStatusEl.className = "file-status err";
    return;
  }

  loadMeteoBtn.disabled = true;
  meteoStatusEl.textContent = "Chargement des données météo de Gerzat…";
  meteoStatusEl.className = "file-status";

  try {
    const today = new Date();
    const endDate = new Date(today);
    endDate.setDate(endDate.getDate() - 6); // marge de sécurité : délai de publication ERA5 (~5 jours)
    const startDate = new Date(endDate);
    startDate.setDate(startDate.getDate() - 364);

    // S'assurer que la plage couvre aussi le premier jour importé, pour le graphique de corrélation
    const firstImportedMs = Math.min(...masterData.keys());
    const firstImported = new Date(firstImportedMs);
    if (firstImported < startDate) startDate.setTime(firstImported.getTime());

    const weatherDays = await fetchWeatherRange(startDate, endDate);
    if (weatherDays.length === 0) throw new Error("Aucune donnée météo retournée pour cette période.");

    const enedisDaily = await fetchEnedisData();
    const enedisClim = enedisDaily ? computeEnedisMonthlyClimatology(enedisDaily) : null;

    // Formule Tempo : couleurs des jours à venir inconnues -> fréquence historique par mois
    let tempoFreq = null;
    let tempoNote = "";
    if (settings.tarifMode === "tempo") {
      try {
        await ensureTempoHistory();
      } catch (err) {
        tempoNote = " Couleurs Tempo historiques indisponibles (" + tempoErrorMessage(err) + ").";
      }
      const tf = computeTempoMonthlyFreq();
      tempoFreq = tf.freq;
      tempoNote += tf.usedHistory
        ? " Tempo : fréquence des couleurs observée sur les saisons passées."
        : " Tempo : répartition officielle 300 bleus / 43 blancs / 22 rouges (historique insuffisant).";
    }

    const climatology = computeMonthlyClimatology(weatherDays);
    const consoProfiles = computeTypicalConsoProfiles();
    const { monthlyResults, totals } = runYearProjection(climatology, consoProfiles, settings, enedisClim, tempoFreq);
    const { monthlyResults: monthlyResultsBallon, totals: totalsBallon } = runYearProjectionBallon(climatology, consoProfiles, settings, enedisClim, tempoFreq);

    renderMeteoResults(weatherDays, monthlyResults, totals, monthlyResultsBallon, totalsBallon);

    meteoStatusEl.textContent = weatherDays.length.toLocaleString("fr-FR") + " jours météo chargés (Gerzat, Open-Meteo)" +
      (enedisDaily ? " · conso calibrée sur " + enedisDaily.length.toLocaleString("fr-FR") + " jours réels Enedis." : ".") + tempoNote;
    meteoStatusEl.className = "file-status ok";
  } catch (err) {
    console.error(err);
    meteoStatusEl.textContent = "Erreur : " + err.message + " — vérifie ta connexion et réessaie.";
    meteoStatusEl.className = "file-status err";
  } finally {
    loadMeteoBtn.disabled = false;
  }
}

function renderMeteoResults(weatherDays, monthlyResults, totals, monthlyResultsBallon, totalsBallon) {
  document.getElementById("meteoEmpty").style.display = "none";
  document.getElementById("meteoResults").style.display = "block";

  const autoconsoSeulPct = totals.prod > 0 ? (totals.autoconsoDirecte / totals.prod) * 100 : 0;
  const autoconsoBattPct = totals.prod > 0 ? (totals.autoconsoBatt / totals.prod) * 100 : 0;
  const roiSeul = totals.economieSeul > 0 ? settings.prixPanneaux / totals.economieSeul : null;
  const roiBatt = totals.economieBatt > 0 ? (settings.prixPanneaux + settings.prixBatterie) / totals.economieBatt : null;

  // Scénario ballon ECS (exclusif avec la batterie) : système complet panneaux + ballon,
  // même cadrage que « PV + batterie » — économie directe (électricité) + gaz évité.
  const autoconsoBallonPct = totalsBallon.prod > 0 ? (totalsBallon.autoconsoBallon / totalsBallon.prod) * 100 : 0;
  const gainsBallon = totalsBallon.economieSeul + totalsBallon.economieBallon;
  const roiBallon = gainsBallon > 0 ? (settings.prixPanneaux + settings.ballonPrix) / gainsBallon : null;
  document.getElementById("mKpiAutoconsoBallon").textContent = fmtPct(autoconsoBallonPct);
  document.getElementById("mKpiGainsBallon").textContent = fmtEuro(gainsBallon);
  document.getElementById("mKpiRoiBallon").textContent = fmtAnnees(roiBallon);

  document.getElementById("mKpiProdAn").textContent = fmtKwh(totals.prod);
  document.getElementById("mKpiAutoconsoSeul").textContent = fmtPct(autoconsoSeulPct);
  document.getElementById("mKpiAutoconsoBatt").textContent = fmtPct(autoconsoBattPct);
  document.getElementById("mKpiGainsSeul").textContent = fmtEuro(totals.economieSeul);
  document.getElementById("mKpiGainsBatt").textContent = fmtEuro(totals.economieBatt);
  document.getElementById("mKpiRoiSeul").textContent = fmtAnnees(roiSeul);
  document.getElementById("mKpiRoiBatt").textContent = fmtAnnees(roiBatt);

  // --- Graphique de corrélation : conso + production quotidiennes réelles vs ensoleillement ---
  const weatherByDate = new Map(weatherDays.map((d) => [d.date, d]));
  const dayTotals = new Map(); // "YYYY-MM-DD" -> {conso, prod} kWh
  for (const p of masterData.values()) {
    const key = dayKeyOf(new Date(p.t));
    const consoTotale = p.conso + Math.max(0, p.prod - p.retour);
    const entry = dayTotals.get(key) || { conso: 0, prod: 0 };
    entry.conso += consoTotale;
    entry.prod += p.prod;
    dayTotals.set(key, entry);
  }
  // On ne garde que les jours où la météo est réellement disponible (délai de publication ERA5).
  const sortedDays = Array.from(dayTotals.keys()).filter((d) => weatherByDate.has(d)).sort();
  const lastWeatherDate = weatherDays.length ? weatherDays[weatherDays.length - 1].date : null;

  if (sortedDays.length > 0) {
    const corrLabels = sortedDays.map((d) => d.slice(8, 10) + "/" + d.slice(5, 7));
    const corrConso = sortedDays.map((d) => dayTotals.get(d).conso);
    const corrProd = sortedDays.map((d) => dayTotals.get(d).prod);
    const corrSunshine = sortedDays.map((d) => weatherByDate.get(d).sunshineH);
    document.getElementById("correlationChart").innerHTML = buildCorrelationChartSVG(corrLabels, corrConso, corrProd, corrSunshine);
  } else {
    document.getElementById("correlationChart").innerHTML = "";
  }

  const omittedDays = dayTotals.size - sortedDays.length;
  const noteEl = document.getElementById("correlationNote");
  if (noteEl) {
    noteEl.textContent = omittedDays > 0
      ? "Météo disponible jusqu'au " + (lastWeatherDate ? lastWeatherDate.split("-").reverse().join("/") : "?") +
        " (délai de publication ERA5 ~5-6 jours) — " + omittedDays + " jour(s) récent(s) pas encore affiché(s) faute de météo."
      : "";
  }

  // --- Graphique mensuel ---
  document.getElementById("monthlyChart").innerHTML = buildMonthlyBarChartSVG(monthlyResults, monthlyResultsBallon);
}

loadMeteoBtn.addEventListener("click", loadMeteoAndProject);
