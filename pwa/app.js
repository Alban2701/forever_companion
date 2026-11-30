/*
  Forever Companion - app.js
  Logique de la PWA : chargement du fichier, mémorisation, affichage.

  Notions JavaScript utilisées (rappel rapide) :
  - const / let : variables (const = ne sera pas réaffectée).
  - Fonctions fléchées : (a) => a * 2  équivaut à  function (a) { return a * 2; }
  - a?.b : "chaînage optionnel". Si a est null/undefined, renvoie undefined
    au lieu de lever une erreur. Très pratique pour les champs manquants.
  - a ?? b : renvoie b seulement si a est null ou undefined.
  - Promise / async / await : voir readFileAsText() plus bas.
*/

"use strict";

const STORAGE_KEY = "foreverCompanion:v1";
const SUPPORTED_FORMAT = 1;

// Libellés français des emplacements d'équipement (clés écrites par l'addon).
const SLOT_LABELS = {
  HeadSlot: "Tête", NeckSlot: "Cou", ShoulderSlot: "Épaules", ShirtSlot: "Chemise",
  ChestSlot: "Torse", WaistSlot: "Taille", LegsSlot: "Jambes", FeetSlot: "Pieds",
  WristSlot: "Poignets", HandsSlot: "Mains", Finger0Slot: "Doigt 1", Finger1Slot: "Doigt 2",
  Trinket0Slot: "Bijou 1", Trinket1Slot: "Bijou 2", BackSlot: "Dos",
  MainHandSlot: "Main droite", SecondaryHandSlot: "Main gauche", RangedSlot: "À distance",
  TabardSlot: "Tabard",
};

// État de l'application (une seule source de vérité).
const state = {
  db: null,          // contenu de ForeverCompanionDB (objet JS)
  fileName: null,
  loadedAt: null,
  selected: null,    // clé "Nom-Royaume" du personnage affiché
};

// Raccourci pour document.getElementById
const $ = (id) => document.getElementById(id);

/* ======================================================================
   Petits utilitaires
   ====================================================================== */

// Crée un élément HTML. On utilise textContent (et jamais innerHTML avec
// des données du fichier) : un nom d'objet ne peut donc pas injecter de HTML.
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null) continue;
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else node.setAttribute(k, v);
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    node.append(child instanceof Node ? child : String(child));
  }
  return node;
}

// Garantit un tableau, même si le champ est absent ou d'un autre type.
// (Une table Lua vide ou à clés non continues devient un objet en JS.)
const asArray = (v) => (Array.isArray(v) ? v : v && typeof v === "object" ? Object.values(v) : []);
const num = (v, d = 0) => (typeof v === "number" && Number.isFinite(v) ? v : d);

// Qualité d'un objet : champ "quality", sinon déduite de la couleur du lien.
const LINK_COLORS = { "9d9d9d": 0, ffffff: 1, "1eff00": 2, "0070dd": 3, a335ee: 4, ff8000: 5 };
function qualityOf(item) {
  if (typeof item?.quality === "number") return item.quality;
  const m = /\|cff([0-9a-f]{6})/i.exec(item?.link ?? "");
  return m ? LINK_COLORS[m[1].toLowerCase()] ?? 1 : 1;
}
// Nom d'un objet : champ "name", sinon extrait du lien "[Nom]".
function nameOf(item) {
  if (item?.name) return item.name;
  const m = /\|h\[(.*?)\]\|h/.exec(item?.link ?? "");
  return m ? m[1] : "Objet inconnu";
}

function formatMoney(copper) {
  const c = Math.max(0, Math.floor(num(copper)));
  const g = Math.floor(c / 10000), s = Math.floor((c % 10000) / 100), cu = c % 100;
  const part = (v, cls) => [String(v), el("span", { class: `coin ${cls}`, title: cls })];
  return el("span", { class: "money" },
    g ? part(g, "g") : null, g || s ? part(s, "s") : null, part(cu, "c"));
}

function formatDate(entry) {
  if (typeof entry?.exportedAt === "number") {
    return new Date(entry.exportedAt * 1000).toLocaleString("fr-FR", { dateStyle: "medium", timeStyle: "short" });
  }
  return entry?.exportedAtText ?? "date inconnue";
}

function showMessage(text, isError = false) {
  const m = $("message");
  m.textContent = text;
  m.classList.toggle("error", isError);
  m.hidden = !text;
}

/* ======================================================================
   Lecture du fichier
   ====================================================================== */

/*
  FileReader lit un fichier choisi par l'utilisateur. Il fonctionne avec des
  "événements" (onload, onerror) : la lecture prend du temps et le résultat
  arrive plus tard.

  On l'emballe dans une Promise : un objet qui représente "un résultat qui
  arrivera plus tard". resolve(x) signale la réussite, reject(err) l'échec.
  Grâce à cela, on peut écrire   const text = await readFileAsText(file);
  dans une fonction "async" : "await" met cette fonction en pause jusqu'à
  ce que la Promise soit résolue, sans bloquer le reste de la page.
*/
function readFileAsText(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsText(file, "utf-8"); // le jeu écrit en UTF-8
  });
}

// Analyse le texte Lua et vérifie qu'on y trouve bien ForeverCompanionDB.
function parseSavedVariables(text) {
  const vars = window.LuaParser.parse(text);
  const db = vars.ForeverCompanionDB;
  if (!db || typeof db !== "object") {
    throw new Error("Ce fichier ne contient pas ForeverCompanionDB. Choisissez ForeverCompanion.lua (et non ForeverCompanion.lua.bak).");
  }
  if (!db.characters || typeof db.characters !== "object" || Object.keys(db.characters).length === 0) {
    throw new Error("Aucun personnage dans le fichier. Connectez-vous en jeu, tapez /fcompanion puis /reload.");
  }
  if (num(db.formatVersion) > SUPPORTED_FORMAT) {
    showMessage(`Format de données v${db.formatVersion} plus récent que l'appli (v${SUPPORTED_FORMAT}). Certaines infos peuvent manquer.`);
  }
  return db;
}

// "async" : cette fonction peut utiliser "await" et renvoie une Promise.
async function loadFile(file) {
  if (!file) return;
  try {
    const text = await readFileAsText(file);
    loadText(text, file.name);
  } catch (err) {
    console.error(err);
    showMessage(`Impossible de lire le fichier : ${err.message}`, true);
  }
}

function loadText(text, fileName) {
  showMessage("");
  const db = parseSavedVariables(text); // peut lever une erreur, gérée par l'appelant
  state.db = db;
  state.fileName = fileName;
  state.loadedAt = Date.now();
  // Par défaut : le dernier personnage exporté par l'addon, sinon le premier.
  const keys = Object.keys(db.characters);
  state.selected = keys.includes(state.selected) ? state.selected
    : keys.includes(db.lastCharacter) ? db.lastCharacter : keys[0];
  save();
  render();
  showMessage(`Fichier « ${fileName} » chargé (${keys.length} personnage${keys.length > 1 ? "s" : ""}).`);
}

/*
  fetch(url) télécharge une ressource et renvoie une Promise.
  Ici on charge le fichier d'exemple livré avec l'appli. Grâce au service
  worker, cela fonctionne aussi hors ligne.
*/
async function loadDemo() {
  try {
    const response = await fetch("demo/ForeverCompanion.lua");
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    loadText(await response.text(), "exemple (données fictives)");
  } catch (err) {
    showMessage(`Exemple indisponible : ${err.message}`, true);
  }
}

/* ======================================================================
   Mémorisation (localStorage)
   localStorage garde des chaînes de caractères dans le navigateur, même
   après fermeture. On y stocke l'objet en JSON. Il peut être plein ou
   désactivé (navigation privée) : on protège donc chaque accès.
   ====================================================================== */

function save() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      db: state.db, fileName: state.fileName, loadedAt: state.loadedAt, selected: state.selected,
    }));
  } catch (err) {
    console.warn("Sauvegarde locale impossible", err);
  }
}

function restore() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
    if (saved?.db?.characters) Object.assign(state, saved);
  } catch (err) {
    console.warn("Données mémorisées illisibles, ignorées", err);
  }
}

function clearSaved() {
  try { localStorage.removeItem(STORAGE_KEY); } catch { /* rien à faire */ }
  Object.assign(state, { db: null, fileName: null, loadedAt: null, selected: null });
  render();
  showMessage("Données mémorisées effacées.");
}

/* ======================================================================
   Affichage
   ====================================================================== */

function render() {
  const hasData = Boolean(state.db);
  $("content").hidden = !hasData;
  $("dropzone").classList.toggle("compact", hasData);
  if (!hasData) return;

  const chars = state.db.characters;
  const keys = Object.keys(chars).sort();
  const select = $("char-select");
  select.replaceChildren(...keys.map((k) => el("option", { value: k, text: k })));
  select.value = state.selected;
  $("char-picker").hidden = keys.length < 2;

  const c = chars[state.selected] ?? {};
  $("meta").textContent = `Export du ${formatDate(c)} · ${state.fileName ?? ""}`;

  renderSheet(c);
  renderEquipment(c);
  renderInventory(c);
  renderProfessions(c);
  renderQuests(c);
}

// Remplace le contenu d'une section
function fill(sectionId, ...nodes) {
  $(sectionId).querySelector(".card-body").replaceChildren(...nodes.flat());
}

function renderSheet(c) {
  const id = c.identity ?? {};
  const zone = id.zone ?? {};
  const t = c.talents ?? {};
  const trees = asArray(t.trees);
  const xp = num(id.xp), xpMax = num(id.xpMax);

  const stats = el("dl", { class: "stats" },
    el("dt", { text: "Or" }), el("dd", {}, formatMoney(c.money)),
    el("dt", { text: "Zone" }), el("dd", { text: [zone.zone ?? zone.mapName, zone.subZone].filter(Boolean).join(", ") || "inconnue" }),
    el("dt", { text: "Faction" }), el("dd", { text: id.faction ?? "?" }),
    id.guild?.name ? [el("dt", { text: "Guilde" }), el("dd", { text: `${id.guild.name} (${id.guild.rank ?? ""})` })] : null,
    el("dt", { text: "Talents" }), el("dd", {
      text: trees.length
        ? `${trees.map((tr) => num(tr.points)).join(" / ")}${t.mainTree ? ` (${t.mainTree})` : ""}`
        : "aucune donnée",
    }),
  );

  const xpBlock = xpMax > 0 ? el("div", {},
    el("p", { class: "muted small", text: `Expérience : ${xp} / ${xpMax}${id.restedXp ? ` (+${id.restedXp} reposé)` : ""}` }),
    el("div", { class: "bar fel" }, el("span", { style: `width:${Math.min(100, (xp / xpMax) * 100).toFixed(1)}%` })),
  ) : null;

  const treeDetails = trees.filter((tr) => asArray(tr.talents).length).map((tr) =>
    el("details", {},
      el("summary", { text: `${tr.name ?? "Arbre"} (${num(tr.points)} pts)` }),
      el("ul", { class: "list" }, asArray(tr.talents).map((ta) =>
        el("li", {}, el("span", { text: ta.name ?? "?" }), el("span", { class: "qty", text: `${num(ta.rank)}/${num(ta.maxRank)}` })))),
    ));

  fill("sheet",
    el("p", { class: "hero-name", text: id.name ?? "Personnage" }),
    el("p", { class: "hero-sub", text: `Niveau ${id.level ?? "?"} · ${id.race ?? "?"} · ${id.class ?? "?"}${id.realm ? ` · ${id.realm}` : ""}` }),
    stats, xpBlock, treeDetails,
  );
}

function itemNode(item) {
  return el("span", {},
    el("span", { class: `q${qualityOf(item)}`, text: nameOf(item) }),
    item?.id ? el("span", { class: "id", text: ` #${item.id}` }) : null);
}

function renderEquipment(c) {
  const items = asArray(c.equipment);
  if (!items.length) return fill("equipment", el("p", { class: "empty", text: "Aucun équipement exporté." }));
  items.sort((a, b) => num(a.slotId) - num(b.slotId));
  fill("equipment", el("ul", { class: "list" }, items.map((it) =>
    el("li", {}, el("span", { class: "label", text: SLOT_LABELS[it.slot] ?? it.slot ?? "?" }), el("span", { class: "value" }, itemNode(it))))));
}

function renderInventory(c) {
  const filter = $("inv-search").value.trim().toLowerCase();
  const all = asArray(c.bags?.items);
  const bags = asArray(c.bags?.bags);
  const used = bags.reduce((s, b) => s + num(b.used), 0);
  const total = bags.reduce((s, b) => s + num(b.slots), 0);

  // localeCompare trie correctement les accents (É avec les E).
  const items = all
    .filter((it) => !filter || nameOf(it).toLowerCase().includes(filter) || String(it.id ?? "").includes(filter))
    .sort((a, b) => nameOf(a).localeCompare(nameOf(b), "fr"));

  fill("inventory",
    total ? el("p", { class: "muted small", text: `Sacs : ${used} / ${total} emplacements utilisés · ${all.length} objets différents` }) : null,
    items.length
      ? el("ul", { class: "list" }, items.map((it) =>
          el("li", {}, el("span", {}, itemNode(it)), el("span", { class: "qty", text: `× ${num(it.count, 1)}` }))))
      : el("p", { class: "empty", text: all.length ? "Aucun objet ne correspond au filtre." : "Sacs vides ou non exportés." }),
  );
}

function renderProfessions(c) {
  const profs = asArray(c.professions);
  const recipes = c.recipes && typeof c.recipes === "object" ? c.recipes : {};
  const nodes = [];

  if (!profs.length) nodes.push(el("p", { class: "empty", text: "Aucun métier exporté." }));
  for (const p of profs) {
    const rank = num(p.rank), max = num(p.maxRank);
    nodes.push(el("div", { style: "margin-bottom:10px" },
      el("div", { class: "quest-head" },
        el("span", { class: "quest-title", text: p.name ?? "?" }),
        p.secondary ? el("span", { class: "badge progress", text: "secondaire" }) : null,
        el("span", { class: "qty", text: `${rank} / ${max || "?"}` })),
      max ? el("div", { class: "bar" }, el("span", { style: `width:${Math.min(100, (rank / max) * 100).toFixed(1)}%` })) : null,
    ));
  }

  for (const [name, data] of Object.entries(recipes)) {
    const list = asArray(data?.recipes);
    nodes.push(el("details", {},
      el("summary", { text: `Recettes : ${name} (${list.length})` }),
      list.length ? el("ul", { class: "list" }, list.map((r) =>
        el("li", {},
          el("span", {}, el("span", { text: r.name ?? "?" }), r.itemId ? el("span", { class: "id", text: ` #${r.itemId}` }) : null),
          num(r.craftable) > 0 ? el("span", { class: "qty", text: `réalisable × ${r.craftable}` }) : null)))
        : el("p", { class: "empty", text: "Aucune recette." })));
  }
  if (profs.length && !Object.keys(recipes).length) {
    nodes.push(el("p", { class: "muted small", text: "Recettes : ouvrez une fois la fenêtre du métier en jeu (ex. Alchimie) pour les enregistrer." }));
  }

  const others = asArray(c.skills).filter((s) => !profs.some((p) => p.name === s.name));
  if (others.length) {
    nodes.push(el("details", {},
      el("summary", { text: `Autres compétences (${others.length})` }),
      el("ul", { class: "list" }, others.map((s) =>
        el("li", {}, el("span", { text: s.name ?? "?" }), el("span", { class: "qty", text: `${num(s.rank)} / ${num(s.maxRank)}` }))))));
  }
  fill("professions", nodes);
}

// Couleur de difficulté approximative, selon l'écart de niveau.
function levelClass(questLevel, playerLevel) {
  const d = num(questLevel) - num(playerLevel);
  if (d >= 5) return "red";
  if (d >= 3) return "orange";
  if (d >= -2) return "yellow";
  if (d >= -8) return "green";
  return "grey";
}

function renderQuests(c) {
  const quests = asArray(c.quests);
  if (!quests.length) return fill("quests", el("p", { class: "empty", text: "Journal de quêtes vide ou non exporté." }));
  const playerLevel = c.identity?.level;

  // Regroupe les quêtes par zone (en-tête du journal).
  const groups = new Map();
  for (const q of quests) {
    const zone = q.zone ?? "Divers";
    if (!groups.has(zone)) groups.set(zone, []);
    groups.get(zone).push(q);
  }

  const badge = (s) => s === "complete" ? el("span", { class: "badge done", text: "terminée" })
    : s === "failed" ? el("span", { class: "badge failed", text: "échouée" })
    : el("span", { class: "badge progress", text: "en cours" });

  const nodes = [];
  for (const [zone, list] of groups) {
    nodes.push(el("h3", { text: zone }));
    for (const q of list) {
      const objectives = asArray(q.objectives);
      nodes.push(el("div", { class: "quest" },
        el("div", { class: "quest-head" },
          el("span", { class: `lvl ${levelClass(q.level, playerLevel)}`, text: `[${q.level ?? "?"}]` }),
          el("span", { class: "quest-title", text: q.title ?? "Quête" }),
          badge(q.state)),
        objectives.length ? el("ul", { class: "objectives" }, objectives.map((o) =>
          el("li", { class: o.done ? "ok" : null, text: o.text ?? "" }))) : null,
      ));
    }
  }
  fill("quests", nodes);
}

/* ======================================================================
   Événements de l'interface
   ====================================================================== */

function setupUi() {
  $("file-input").addEventListener("change", (e) => {
    loadFile(e.target.files[0]);
    e.target.value = ""; // permet de recharger le même fichier
  });

  // Glisser-déposer : on empêche le navigateur d'ouvrir le fichier lui-même.
  const dz = $("dropzone");
  ["dragenter", "dragover"].forEach((type) => dz.addEventListener(type, (e) => {
    e.preventDefault();
    dz.classList.add("is-over");
  }));
  ["dragleave", "drop"].forEach((type) => dz.addEventListener(type, () => dz.classList.remove("is-over")));
  dz.addEventListener("drop", (e) => {
    e.preventDefault();
    loadFile(e.dataTransfer.files[0]);
  });
  // Clavier / clic sur la zone = ouvrir le sélecteur de fichier
  dz.addEventListener("click", (e) => { if (e.target === dz || e.target.closest(".dropzone-title")) $("file-input").click(); });
  dz.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); $("file-input").click(); } });

  $("demo-btn").addEventListener("click", loadDemo);
  $("clear-btn").addEventListener("click", clearSaved);
  $("char-select").addEventListener("change", (e) => { state.selected = e.target.value; save(); render(); });
  $("inv-search").addEventListener("input", () => renderInventory(state.db?.characters?.[state.selected] ?? {}));

  // Bouton "Installer" (Chrome, Edge, Android). Sur iPhone : Partager > Sur l'écran d'accueil.
  let installPrompt = null;
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    installPrompt = e;
    $("install-btn").hidden = false;
  });
  $("install-btn").addEventListener("click", async () => {
    if (!installPrompt) return;
    installPrompt.prompt();
    await installPrompt.userChoice;
    installPrompt = null;
    $("install-btn").hidden = true;
  });
}

/*
  Service worker : un script qui tourne en arrière-plan, séparé de la page,
  et qui intercepte les requêtes réseau de l'appli. Le nôtre (sw.js) garde
  une copie des fichiers de l'appli pour qu'elle s'ouvre hors ligne.
  Il ne fonctionne qu'en HTTPS ou sur http://localhost.
*/
function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("sw.js").catch((err) => console.warn("Service worker non enregistré", err));
  });
}

/* ======================================================================
   Démarrage
   ====================================================================== */

setupUi();
restore();
try {
  render();
} catch (err) {
  // Données mémorisées corrompues : on repart de zéro plutôt que de planter.
  console.error(err);
  clearSaved();
}
registerServiceWorker();
