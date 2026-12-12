"use strict";

/* ============================================================
   BASE DE DONNÉES PRÉCHARGÉE (GitHub)
   - Au lancement : charge simulateur-batterie-resultats.txt (même dossier que l'app)
     et le fusionne avec les données locales.
   - Bouton « Actualiser » : recharge ce fichier.
   - Bouton « Télécharger » : exporte la base à déposer à la main dans GitHub.
   - Bouton « Publier » : envoie la base directement dans GitHub (API, jeton requis).
   Règle de fusion : les données importées localement (CSV) priment toujours ;
   les lignes venant de la base (src:"base") sont remplacées par la version la plus récente.
   ============================================================ */

const BASE_FILES = ["simulateur-batterie-resultats.txt", "simulateur-batterie-resultats.json"];
const BASE_META_KEY = "battSim.base.meta.v1";
const BASE_GH_KEY = "battSim.base.github.v1";

function baseRound4(v) { return Math.round((Number(v) || 0) * 10000) / 10000; }

function baseSetStatus(text, cls) {
  const el = document.getElementById("baseStatus");
  if (!el) return;
  el.textContent = text;
  el.className = "file-status" + (cls ? " " + cls : "");
}

/* ---------- Lecture du fichier ---------- */

function baseRowsFromObject(obj) {
  const arr = Array.isArray(obj) ? obj : obj && obj.donnees_horaires_importees;
  if (!Array.isArray(arr)) throw new Error("format non reconnu (donnees_horaires_importees absent)");
  const rows = [];
  for (const r of arr) {
    const t = Date.parse(r.horodatage);
    if (Number.isNaN(t)) continue;
    rows.push({
      t,
      hour: new Date(t).getHours(),
      prod: Number(r.production_kWh) || 0,
      conso: Number(r.consommation_reseau_kWh) || 0,
      retour: Number(r.surplus_exporte_kWh) || 0,
      durH: 1,
      src: "base",
    });
  }
  return rows;
}

function mergeBaseRows(rows) {
  let added = 0, updated = 0, kept = 0;
  for (const row of rows) {
    const cur = masterData.get(row.t);
    if (!cur) {
      masterData.set(row.t, row); added++;
    } else if (cur.src === "base") {
      if (cur.prod !== row.prod || cur.conso !== row.conso || cur.retour !== row.retour) {
        masterData.set(row.t, row); updated++;
      }
    } else {
      kept++; // donnée importée localement : on la garde
    }
  }
  return { added, updated, kept };
}

/** Sur un appareil sans réglages enregistrés, reprend ceux de la base. */
function applyBaseSettingsIfFresh(obj) {
  try {
    if (!obj || !obj.parametres_actuels || localStorage.getItem(SETTINGS_KEY)) return false;
    settings = { ...DEFAULT_SETTINGS, ...obj.parametres_actuels };
    saveSettings(settings);
    fillSettingsForm();
    return true;
  } catch (e) {
    return false;
  }
}

function afterBaseMerge(r) {
  if (r.added || r.updated) {
    persistMasterData();
    updateHistoryStatus();
    runStoredSimulation();
    ensureTempoColors(false);
  }
}

async function fetchBaseFile() {
  let lastErr = null;
  for (const name of BASE_FILES) {
    try {
      const res = await fetch(name + "?v=" + Date.now(), { cache: "no-store" });
      if (res.status === 404) { lastErr = new Error("fichier " + name + " introuvable"); continue; }
      if (!res.ok) throw new Error("HTTP " + res.status);
      return { name, obj: JSON.parse(await res.text()) };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error("aucun fichier de base trouvé");
}

async function loadBase(manual) {
  baseSetStatus("Chargement de la base GitHub…");
  try {
    const { name, obj } = await fetchBaseFile();
    const rows = baseRowsFromObject(obj);
    const settingsApplied = applyBaseSettingsIfFresh(obj);
    const r = mergeBaseRows(rows);
    afterBaseMerge(r);
    localStorage.setItem(BASE_META_KEY, JSON.stringify({ t: Date.now(), file: name, rows: rows.length }));
    baseSetStatus(
      name + " : " + rows.length.toLocaleString("fr-FR") + " points (" +
      r.added.toLocaleString("fr-FR") + " nouveaux, " + r.updated.toLocaleString("fr-FR") + " mis à jour, " +
      r.kept.toLocaleString("fr-FR") + " conservés depuis tes imports locaux)" +
      (settingsApplied ? " · réglages de la base appliqués" : "") + ".",
      "ok"
    );
  } catch (err) {
    const meta = JSON.parse(localStorage.getItem(BASE_META_KEY) || "null");
    baseSetStatus(
      "Base GitHub non chargée : " + err.message + "." +
      (meta ? " Dernière synchro réussie : " + new Date(meta.t).toLocaleString("fr-FR") + "." : ""),
      manual ? "err" : ""
    );
  }
}

/* ---------- Export de la base ---------- */

function buildBaseText() {
  const pts = Array.from(masterData.values()).sort((a, b) => a.t - b.t);
  const head = JSON.stringify({
    genere_le: new Date().toISOString(),
    format: "simulateur-batterie-base-v1",
    periode: {
      debut: new Date(pts[0].t).toISOString(),
      fin: new Date(pts[pts.length - 1].t).toISOString(),
      nb_points: pts.length,
    },
    parametres_actuels: settings,
  });
  const rows = pts.map((p) =>
    JSON.stringify({
      horodatage: new Date(p.t).toISOString(),
      production_kWh: baseRound4(p.prod),
      consommation_reseau_kWh: baseRound4(p.conso),
      surplus_exporte_kWh: baseRound4(p.retour),
    })
  );
  return head.slice(0, -1) + ',"donnees_horaires_importees":[\n' + rows.join(",\n") + "\n]}";
}

function exportBase() {
  if (masterData.size === 0) { baseSetStatus("Aucune donnée à exporter.", "err"); return; }
  downloadTextFile(buildBaseText(), BASE_FILES[0]);
  baseSetStatus(
    "Base exportée (" + masterData.size.toLocaleString("fr-FR") + " points). Dépose le fichier « " + BASE_FILES[0] +
    " » dans ton dépôt GitHub en remplaçant l'ancien.",
    "ok"
  );
}

/* ---------- Publication directe dans GitHub ---------- */

function guessGithub() {
  const m = location.hostname.match(/^([^.]+)\.github\.io$/i);
  if (!m) return {};
  const first = location.pathname.split("/").filter(Boolean)[0];
  return { owner: m[1], repo: first && !/\.(html|js)$/i.test(first) ? first : m[1] + ".github.io" };
}

function loadGh() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(BASE_GH_KEY) || "{}"); } catch (e) {}
  return { owner: "", repo: "", branch: "main", path: BASE_FILES[0], token: "", ...guessGithub(), ...saved };
}

function readGhForm() {
  const v = (id) => document.getElementById(id).value.trim();
  return { owner: v("ghOwner"), repo: v("ghRepo"), branch: v("ghBranch") || "main", path: v("ghPath") || BASE_FILES[0], token: v("ghToken") };
}

function toBase64Utf8(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  return btoa(bin);
}

async function ghError(res) {
  try { const j = await res.json(); return "HTTP " + res.status + " — " + (j.message || ""); }
  catch (e) { return "HTTP " + res.status; }
}

async function publishBase() {
  const cfg = readGhForm();
  if (!cfg.owner || !cfg.repo || !cfg.path || !cfg.token) {
    baseSetStatus("Renseigne propriétaire, dépôt, fichier et jeton GitHub.", "err");
    return;
  }
  localStorage.setItem(BASE_GH_KEY, JSON.stringify(cfg));
  const btn = document.getElementById("basePublishBtn");
  btn.disabled = true;
  try {
    const api = "https://api.github.com/repos/" + encodeURIComponent(cfg.owner) + "/" + encodeURIComponent(cfg.repo) +
      "/contents/" + cfg.path.split("/").map(encodeURIComponent).join("/");
    const ref = "?ref=" + encodeURIComponent(cfg.branch);
    const auth = { Authorization: "Bearer " + cfg.token, "X-GitHub-Api-Version": "2022-11-28" };

    baseSetStatus("Lecture de la version GitHub…");
    let sha = null;
    const meta = await fetch(api + ref, { headers: { ...auth, Accept: "application/vnd.github+json" }, cache: "no-store" });
    if (meta.ok) {
      sha = (await meta.json()).sha;
      // Fusion avec la version distante, pour ne rien perdre venant d'un autre appareil
      const raw = await fetch(api + ref, { headers: { ...auth, Accept: "application/vnd.github.raw+json" }, cache: "no-store" });
      if (raw.ok) {
        try { afterBaseMerge(mergeBaseRows(baseRowsFromObject(JSON.parse(await raw.text())))); } catch (e) { /* fichier distant illisible : on l'écrase */ }
      }
    } else if (meta.status !== 404) {
      throw new Error(await ghError(meta));
    }

    if (masterData.size === 0) throw new Error("aucune donnée à publier");
    baseSetStatus("Envoi vers GitHub…");
    const put = await fetch(api, {
      method: "PUT",
      headers: { ...auth, Accept: "application/vnd.github+json", "Content-Type": "application/json" },
      body: JSON.stringify({
        message: "Mise à jour base de données (" + masterData.size + " points)",
        content: toBase64Utf8(buildBaseText()),
        branch: cfg.branch,
        ...(sha ? { sha } : {}),
      }),
    });
    if (!put.ok) throw new Error(await ghError(put));
    baseSetStatus(
      "Base publiée dans GitHub (" + masterData.size.toLocaleString("fr-FR") +
      " points). Le site peut mettre 1 à 2 minutes à se mettre à jour.",
      "ok"
    );
  } catch (err) {
    baseSetStatus("Publication impossible : " + err.message, "err");
  } finally {
    btn.disabled = false;
  }
}

/* ---------- Interface (carte ajoutée dans Paramètres) ---------- */

function buildBaseCard() {
  const gh = loadGh();
  const card = document.createElement("div");
  card.className = "card card--grid";
  card.style.marginTop = "18px";
  card.innerHTML =
    "<h2>Base de données GitHub</h2>" +
    '<p class="note" style="margin:-6px 0 12px;">Le fichier « ' + BASE_FILES[0] + " » placé à côté de l'app dans GitHub est chargé à chaque ouverture. " +
    "Tes imports CSV locaux priment toujours sur la base.</p>" +
    '<button class="btn btn-secondary" id="baseRefreshBtn">Actualiser depuis GitHub</button>' +
    '<button class="btn btn-secondary" id="baseExportBtn" style="margin-top:10px;">Télécharger la base (dépôt manuel)</button>' +
    '<h2 style="margin-top:16px;">Publier la base depuis l\'app</h2>' +
    '<p class="note" style="margin:-6px 0 12px;">Crée un jeton GitHub « fine-grained » limité à ce seul dépôt, permission Contents : lecture et écriture. Il reste stocké uniquement sur cet appareil.</p>' +
    '<div class="field-row">' +
    '<div class="field"><label for="ghOwner">Propriétaire</label><input type="text" id="ghOwner" autocapitalize="off" autocomplete="off"></div>' +
    '<div class="field"><label for="ghRepo">Dépôt</label><input type="text" id="ghRepo" autocapitalize="off" autocomplete="off"></div>' +
    "</div>" +
    '<div class="field-row">' +
    '<div class="field"><label for="ghBranch">Branche</label><input type="text" id="ghBranch" autocapitalize="off" autocomplete="off"></div>' +
    '<div class="field"><label for="ghPath">Fichier</label><input type="text" id="ghPath" autocapitalize="off" autocomplete="off"></div>' +
    "</div>" +
    '<div class="field"><label for="ghToken">Jeton GitHub</label><input type="password" id="ghToken" autocomplete="off"></div>' +
    '<button class="btn btn-primary" id="basePublishBtn">Publier la base sur GitHub</button>' +
    '<div class="file-status" id="baseStatus"></div>';
  document.getElementById("view-settings").appendChild(card);

  document.getElementById("ghOwner").value = gh.owner;
  document.getElementById("ghRepo").value = gh.repo;
  document.getElementById("ghBranch").value = gh.branch;
  document.getElementById("ghPath").value = gh.path;
  document.getElementById("ghToken").value = gh.token;

  document.getElementById("baseRefreshBtn").addEventListener("click", () => loadBase(true));
  document.getElementById("baseExportBtn").addEventListener("click", exportBase);
  document.getElementById("basePublishBtn").addEventListener("click", publishBase);
}

buildBaseCard();
loadBase(false);
