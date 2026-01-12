const map = new maplibregl.Map({
  container: "map",
  style: "https://basemaps.cartocdn.com/gl/dark-matter-nolabels-gl-style/style.json",
  center: [-73.567, 45.5017],
  zoom: 11
});

let streetsData = null;
let nameIndex = null;

// Anti-doublons + score
let foundKeys = new Set();

// --- Arrondissements mode ---
let activeBoroughName = null;          // ex: "Le Plateau-Mont-Royal"
let activeBoroughNorm = null;          // version normalisée pour comparer
let boroughFeaturesByNorm = new Map(); // normName -> feature (utile pour zoom plus tard)
let boroughsData = null; // contiendra boroughs.geojson
let inBoroughMode = false;



// Pour afficher la liste dans l’ordre où tu les trouves
let foundPrettyNames = [];

// --- Helpers UI ---
let feedbackTimer = null;

let boroughTotalStreets = 0;

function setFeedback(text, type = "ok") {
  const el = document.getElementById("feedback");
  if (!el) return;

  // Reset classes
  el.classList.remove("ok", "warn", "bad", "show");

  // Apply color class
  el.classList.add(type);

  // Set text
  el.textContent = text;

  // Trigger fade-in
  // (force reflow so transitions always fire)
  void el.offsetWidth;
  el.classList.add("show");

  // Reset timer if already running
  if (feedbackTimer) clearTimeout(feedbackTimer);

  // Fade out after 3 seconds
  feedbackTimer = setTimeout(() => {
    el.classList.remove("show");
    feedbackTimer = null;
  }, 3000);
}

function computeTotalStreetsForActiveBorough() {
  if (!activeBoroughNorm || !streetsData || !nameIndex) {
    boroughTotalStreets = 0;
    return;
  }

  let count = 0;

  for (const [key, entry] of nameIndex.entries()) {
    const hasStreetInBorough = entry.idxs.some(i =>
      streetIsInActiveBorough(streetsData.features[i])
    );
    if (hasStreetInBorough) count++;
  }

  boroughTotalStreets = count;
}
function updateBoroughCounter() {
  const el = document.getElementById("boroughCounter");
  if (!el) return;

  if (!activeBoroughNorm) {
    el.style.display = "none";
    return;
  }

  el.style.display = "block";
  const x = getFoundCountForActiveBorough();
el.textContent = `${x} / ${boroughTotalStreets}`;
}


function updateScore() {
  const el = document.getElementById("score");
  if (el) el.textContent = `Score: ${foundKeys.size}`;
}

function updateFoundList() {
  const box = document.getElementById("foundList");
  if (!box) return;

  const itemsHtml = foundPrettyNames
    .slice()
    .reverse()
    .map(n => `<div class="item">${escapeHtml(n)}</div>`)
    .join("");

  box.innerHTML = `
    <div class="title">Trouvées (${foundPrettyNames.length})</div>
    ${itemsHtml || `<div class="item" style="opacity:.8">Aucune pour l’instant</div>`}
  `;
}

// Avoid HTML injection
function escapeHtml(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

// --- Normalization for matching ---
function normalizeName(s) {
  return (s || "")
    .toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[-’'`]/g, " ")
    .replace(/[^\w\s]/g, " ")
    .replace(/\b(rue|avenue|av|boulevard|boul|bd|chemin|ch|route|rte|autoroute|allee|all|place|pl|pont|cote|côte)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
function normalizeBorough(s) {
  return (s || "")
    .toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[–—]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

function streetIsInActiveBorough(streetFeature) {
  if (!activeBoroughNorm) return true; // pas en mode arrondissement
  const p = streetFeature && streetFeature.properties ? streetFeature.properties : {};
  const g = normalizeBorough(p.ARR_GCH || "");
  const d = normalizeBorough(p.ARR_DRT || "");
  return (g && g === activeBoroughNorm) || (d && d === activeBoroughNorm);
}

function foundKeyForMode(baseKey) {
  // évite les conflits entre mode normal et mode arrondissement
  return activeBoroughNorm ? `${activeBoroughNorm}|${baseKey}` : baseKey;
}

function baseNameFromGeobaseProps(props) {
  if (!props) return "";

  // GeoBase: souvent le vrai nom est dans NOM_VOIE
  const nom = props.NOM_VOIE ?? props.NOM ?? "";
  if (String(nom).trim()) return String(nom).trim();

  // Sinon: on part de ODONYME (ex: "Rue Oxford") et on enlève le type
  const od = props.ODONYME ? String(props.ODONYME).trim() : "";
  if (!od) return "";

  // Enlève les mots-type au début (rue/avenue/boul/etc) et les directions
  return od
    .replace(/^(rue|avenue|av\.?|boulevard|boul\.?|bd|chemin|ch\.?|route|rte|autoroute|allee|all\.?|place|pl)\s+/i, "")
    .replace(/\s+\b(est|ouest|nord|sud)\b$/i, "")
    .trim();
}

function baseKeyFromInput(input) {
  // normalise puis enlève aussi les mots-type si l’utilisateur les tape
  const normalized = normalizeName(input);
  return normalized
    .replace(/\b(rue|avenue|av|boulevard|boul|bd|chemin|ch|route|rte|autoroute|allee|all|place|pl|pont|cote|côte)\b/g, " ")
    .replace(/\b(est|ouest|nord|sud|e|w|n|s)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}


// GeoBase Montreal: try ODONYME first, else rebuild from parts
function getGeobaseStreetName(props) {
  if (!props) return "";

  if (props.ODONYME && String(props.ODONYME).trim()) {
    return String(props.ODONYME).trim();
  }

  const typ = props.TYP_VOIE ?? props.TYPE_VOIE ?? props.TYPE ?? "";
  const lie = props.LIE_VOIE ?? props.LIAISON ?? props.LIEU ?? "";
  const nom = props.NOM_VOIE ?? props.NOM ?? props.VOIE ?? "";
  const dir = props.DIR_VOIE ?? props.DIRECTION ?? props.DIR ?? "";

  const parts = [typ, lie, nom, dir]
    .map(v => String(v || "").trim())
    .filter(Boolean);

  return parts.join(" ").trim();
}
// Tooltip (popup) on hover
const hoverPopup = new maplibregl.Popup({
  closeButton: false,
  closeOnClick: false,
  offset: 10
});


// Build index: normalizedName -> { idxs: [...], pretty: "..." }
function buildIndex(features) {
  const idx = new Map();

  for (let i = 0; i < features.length; i++) {
    const f = features[i];

    const basePretty = baseNameFromGeobaseProps(f.properties); // ex: "Oxford"
    const key = normalizeName(basePretty);                     // ex: "oxford"
    if (!key) continue;

    if (!idx.has(key)) {
      idx.set(key, { idxs: [], pretty: basePretty || key });
    }
    idx.get(key).idxs.push(i);

    // garde un joli nom à afficher
    if (basePretty && idx.get(key).pretty.length < basePretty.length) {
      idx.get(key).pretty = basePretty;
    }
  }

  return idx;
}


map.on("load", async () => {
  const res = await fetch("streets.json");
  streetsData = await res.json();

  if (!streetsData || streetsData.type !== "FeatureCollection" || !Array.isArray(streetsData.features)) {
    console.error("streets.json is not a valid GeoJSON FeatureCollection.");
    setFeedback("❌ Erreur: streets.json n’est pas un GeoJSON valide.");
    return;
  }

  streetsData.features.forEach((f, i) => {
    if (!f.properties) f.properties = {};
    if (f.id === undefined || f.id === null) f.id = i;
    if (f.properties.found === undefined) f.properties.found = false;
  });

  nameIndex = buildIndex(streetsData.features);

  map.addSource("streets", {
    type: "geojson",
    data: streetsData
  });

  map.addLayer({
    id: "streets-layer",
    type: "line",
    source: "streets",
    paint: {
      "line-color": "#555",
      "line-width": 1
    }
  });

  map.addLayer({
    id: "streets-found",
    type: "line",
    source: "streets",
    filter: ["==", ["get", "found"], true],
    paint: {
      "line-color": "#00ff00",
      "line-width": 3
    }
    
  });

    // Show street name when hovering a green (found) street
  map.on("mousemove", "streets-found", (e) => {
    map.getCanvas().style.cursor = "pointer";

    const feature = e.features && e.features[0];
    if (!feature) return;

    const name = getGeobaseStreetName(feature.properties) || "Rue (sans nom)";

    hoverPopup
      .setLngLat(e.lngLat)
      .setHTML(escapeHtml(name))
      .addTo(map);
  });

  map.on("mouseleave", "streets-found", () => {
    map.getCanvas().style.cursor = "";
    hoverPopup.remove();
  });


  updateScore();
  updateFoundList();
  updateBoroughCounter();
  setFeedback("Entrez une rue pour commencer");
});

document.getElementById("streetInput").addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;

  const input = e.target.value.trim();
  e.target.value = "";
  if (!input) return;

  if (!streetsData || !nameIndex) return;

  const baseKey = baseKeyFromInput(input);
const modeKey = foundKeyForMode(baseKey);

// Déjà trouvé (dans le mode actuel)
if (foundKeys.has(modeKey)) {
  setFeedback("Déjà trouvée", "warn");
  return;
}

const entry = nameIndex.get(baseKey);
if (!entry) {
  setFeedback("Introuvable", "bad");
  return;
}

// Si on est en mode arrondissement, on garde seulement les segments dans l'arrondissement
const eligibleIdxs = activeBoroughNorm
  ? entry.idxs.filter(i => streetIsInActiveBorough(streetsData.features[i]))
  : entry.idxs;

if (!eligibleIdxs.length) {
  setFeedback("Cette rue n'est pas dans l'arrondissement sélectionné", "bad");
  return;
}

// Mark segments as found (seulement ceux dans l'arrondissement si mode actif)
for (const idx of eligibleIdxs) {
  streetsData.features[idx].properties.found = true;
}

// Update score + list
foundKeys.add(modeKey);
foundPrettyNames.push(entry.pretty);


  updateScore();
  updateFoundList();
  setFeedback(`Rue trouvée: ${entry.pretty}`, "ok");
updateBoroughCounter();


  // Redraw
  map.getSource("streets").setData(streetsData);
});

// ---- Menu wiring (safe) ----
const menu = document.getElementById("menu");
const menuBtn = document.getElementById("menuBtn");
const closeMenu = document.getElementById("closeMenu");
const resetBtn = document.getElementById("resetGame");

function resetGame() {
  // If data or source not ready, don't crash
  const src = map.getSource && map.getSource("streets");
  if (!streetsData || !src) return;

  // Reset all features to not found
  streetsData.features.forEach(f => {
    if (f.properties) f.properties.found = false;
  });

  // Reset score + lists
  foundKeys.clear();
  foundPrettyNames = [];

  updateScore();
  updateFoundList();

  // Hide feedback immediately (fade-out)
  const fb = document.getElementById("feedback");
  if (fb) fb.classList.remove("show");

  // Redraw
  src.setData(streetsData);
}
function resetGameForBoroughChange() {
  if (!streetsData) return;

  const src = map.getSource && map.getSource("streets");
  if (!src) return;

  // remettre toutes les rues à "non trouvées"
  streetsData.features.forEach(f => {
    if (f.properties) f.properties.found = false;
  });

  // reset score + listes
  foundKeys.clear();
  foundPrettyNames = [];

  updateScore();
  updateFoundList();

  // masquer feedback
  const fb = document.getElementById("feedback");
  if (fb) fb.classList.remove("show");

  // redraw
  src.setData(streetsData);
}

// Toggle menu
if (menuBtn && menu) {
  menuBtn.addEventListener("click", () => {
    menu.classList.toggle("show");
  });
}

// Close menu
if (closeMenu && menu) {
  closeMenu.addEventListener("click", () => {
    menu.classList.remove("show");
  });
}

// Reset button
if (resetBtn) {
  resetBtn.addEventListener("click", () => {
    resetGame();
    if (menu) menu.classList.remove("show");
  });
}

function resetGame() {
  if (!streetsData) return;
  const src = map.getSource && map.getSource("streets");
  if (!src) return;

  // Reset all features
  streetsData.features.forEach(f => {
    if (f.properties) f.properties.found = false;
  });

  // Reset score + lists
  foundKeys.clear();
  foundPrettyNames = [];

  updateScore();
  updateFoundList();

  // Hide feedback
  const fb = document.getElementById("feedback");
  if (fb) fb.classList.remove("show");

  src.setData(streetsData);
}



// ---- Timed mode wiring (safe) ----
let timedMode = false;
let timerSeconds = 300; // 5 min
let timerInterval = null;

function formatTime(sec) {
  const m = String(Math.floor(sec / 60)).padStart(2, "0");
  const s = String(sec % 60).padStart(2, "0");
  return `${m}:${s}`;
}

function updateTimerUI() {
  const timerEl = document.getElementById("timer");
  if (timerEl) timerEl.textContent = formatTime(timerSeconds);
}

function showEndOverlay() {
  const endOverlay = document.getElementById("endOverlay");
  const endScoreValue = document.getElementById("endScoreValue");
  if (!endOverlay || !endScoreValue) return;



  endScoreValue.textContent = String(foundKeys.size);
  endOverlay.classList.add("show");

  const input = document.getElementById("streetInput");
  if (input) input.disabled = true;
}

function hideEndOverlay() {
  const endOverlay = document.getElementById("endOverlay");
  if (endOverlay) endOverlay.classList.remove("show");

  const input = document.getElementById("streetInput");
  if (input) input.disabled = false;
}

function startTimedMode() {
  timedMode = true;

  // reset game + start timer
  resetGame();

  timerSeconds = 300;
  const timerEl = document.getElementById("timer");
  if (timerEl) {
    timerEl.style.display = "block";
    updateTimerUI();
  }

  if (timerInterval) clearInterval(timerInterval);
  timerInterval = setInterval(() => {
    timerSeconds -= 1;
    if (timerSeconds < 0) timerSeconds = 0;

    updateTimerUI();

    if (timerSeconds === 0) {
      clearInterval(timerInterval);
      timerInterval = null;
      showEndOverlay();
    }
  }, 1000);
}

function stopTimedModeToFreePlay() {
  timedMode = false;

  if (timerInterval) {
    clearInterval(timerInterval);
    timerInterval = null;
  }

  const timerEl = document.getElementById("timer");
  if (timerEl) timerEl.style.display = "none";

  // 🔴 ICI on quitte le mode arrondissement
  activeBoroughNorm = null;
  updateBoroughCounter();   // cache le X / Y
  showRegularScore();       // réaffiche "Score: X"

  hideEndOverlay();
  resetGame();

  if (timedModeBtn) timedModeBtn.textContent = "Mode chrono";
}


// Button hookups
const timedModeBtn = document.getElementById("timedModeBtn");
if (timedModeBtn) {
  timedModeBtn.addEventListener("click", () => {
    if (!timedMode) {
      // ➜ passer en mode chrono
      startTimedMode();
      timedModeBtn.textContent = "Mode régulier";
    } else {
      // ➜ revenir au mode normal
      stopTimedModeToFreePlay();
      timedModeBtn.textContent = "Mode chrono";
    }

    const menu = document.getElementById("menu");
    if (menu) menu.classList.remove("show");
  });
}


const replayBtn = document.getElementById("replayBtn");
if (replayBtn) {
  replayBtn.addEventListener("click", () => {
    hideEndOverlay();
    startTimedMode();
  });
}

const endClose = document.getElementById("endClose");
if (endClose) {
  endClose.addEventListener("click", () => {
    stopTimedModeToFreePlay();
  });
}
async function loadBoroughsFromGeoJSON() {
  const res = await fetch("boroughs.geojson");
  boroughsData = await res.json();

  const features = boroughsData.features || [];

  const nameSet = new Set();

  for (const f of features) {
    if (!f.properties) continue;

    // champs les plus fréquents
    const name =
      f.properties.NOM ||
      f.properties.NOM_OFFICIEL ||
      f.properties.NOM_MUN ||
      f.properties.NAME ||
      null;

    if (typeof name === "string" && name.trim()) {
      nameSet.add(name.trim());
    }
  }

  const names = Array.from(nameSet).sort((a, b) =>
    a.localeCompare(b, "fr", { sensitivity: "base" })
  );

  // construire la liste HTML
  boroughList.innerHTML = names
    .map(n => `<div class="boroughItem">${n}</div>`)
    .join("");

  console.log("Arrondissements / municipalités chargés :", names.length);
}

// ---- Arrondissements menu (UI only for now) ----
const boroughsBtn = document.getElementById("boroughsBtn");
const boroughOverlay = document.getElementById("boroughOverlay");
const closeBoroughs = document.getElementById("closeBoroughs");
const boroughList = document.getElementById("boroughList");



if (boroughsBtn) {
  boroughsBtn.addEventListener("click", async () => {

    // 🔁 si on est DÉJÀ en mode arrondissement → retour mode normal
    if (inBoroughMode) {
      switchToRegularMode();
      return;
    }

    // ➜ sinon, ouvrir le menu des arrondissements
    await loadBoroughsFromGeoJSON();
    boroughOverlay.classList.add("show");

    const menu = document.getElementById("menu");
    if (menu) menu.classList.remove("show");
  });
}


// Clic sur un arrondissement
boroughList.addEventListener("click", (e) => {
  const item = e.target.closest(".boroughItem");
  if (!item) return;

  const nomArrondissement = item.textContent.trim();
  const newNorm = normalizeBorough(nomArrondissement);

  // 🔁 si on change vraiment d'arrondissement → reset
  if (activeBoroughNorm !== newNorm) {
    resetGameForBoroughChange();
  }

  activeBoroughNorm = newNorm;
  computeTotalStreetsForActiveBorough();
updateBoroughCounter();
hideRegularScore();
switchToBoroughMode();



  console.log("Arrondissement actif :", activeBoroughNorm);

  boroughOverlay.classList.remove("show");

  setFeedback(`Arrondissement sélectionné : ${nomArrondissement}`, "ok");
});


// Fermer
if (closeBoroughs) {
  closeBoroughs.addEventListener("click", () => {
    boroughOverlay.classList.remove("show");
  });
}

function getFoundCountForActiveBorough() {
  if (!activeBoroughNorm) return 0;

  let count = 0;
  const prefix = `${activeBoroughNorm}|`;

  for (const key of foundKeys) {
    if (key.startsWith(prefix)) count++;
  }

  return count;
}

function hideRegularScore() {
  const el = document.getElementById("score");
  if (el) el.style.display = "none";
}

function showRegularScore() {
  const el = document.getElementById("score");
  if (el) el.style.display = "block";
}

function switchToBoroughMode() {
  inBoroughMode = true;

  boroughsBtn.textContent = "Mode régulier";
}

function switchToRegularMode() {
  inBoroughMode = false;

  activeBoroughNorm = null;
  updateBoroughCounter();
  showRegularScore();

  resetGame();

  boroughsBtn.textContent = "Arrondissements";
}
