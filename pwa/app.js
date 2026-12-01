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

  Sources de données (partie 2) :
  - state.db  : ForeverCompanionDB, venu d'un fichier choisi à la main ou
                du relais (envoyé par le PC) ;
  - state.api : données Battle.net renvoyées par le relais.
  Les deux sont fusionnées par ForeverSync.mergeCharacter (sync.js).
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
  addonUploadedAt: null, // date d'envoi par le PC, si le fichier vient du relais
  api: null,         // données Battle.net (voir relay/worker.js, simplifyCharacter)
  lastSync: null,    // date (ms) de la dernière synchro réussie
  selected: null,    // clé "Nom-Royaume" du personnage affiché
  icons: {},         // { idObjet: adresse de l'icône } : mémorisé pour les objets venus de l'addon
  renderBoxes: {},   // { adresseDuRendu: rectangle occupé par le personnage } (voir frameRender)
};

const Sync = window.ForeverSync;
// Clé utilisée quand le personnage Battle.net n'existe pas dans le fichier de l'addon.
const API_ONLY_SUFFIX = " (Battle.net)";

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

/*
  Les messages de réussite disparaissent seuls après 6 s (sur téléphone,
  ils prennent beaucoup de place) ; les erreurs restent affichées.
  clearTimeout annule le minuteur du message précédent.
*/
let messageTimer = null;
function showMessage(text, isError = false) {
  const m = $("message");
  m.textContent = text;
  m.classList.toggle("error", isError);
  m.hidden = !text;
  clearTimeout(messageTimer);
  if (text && !isError) messageTimer = setTimeout(() => { m.hidden = true; }, 6000);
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

function loadText(text, fileName, { quiet = false, uploadedAt = null } = {}) {
  if (!quiet) showMessage("");
  const db = parseSavedVariables(text); // peut lever une erreur, gérée par l'appelant
  state.db = db;
  state.fileName = fileName;
  state.loadedAt = Date.now();
  state.addonUploadedAt = uploadedAt;
  // Par défaut : le dernier personnage exporté par l'addon, sinon le premier.
  const keys = Object.keys(db.characters);
  state.selected = keys.includes(state.selected) ? state.selected
    : keys.includes(db.lastCharacter) ? db.lastCharacter : keys[0];
  save();
  render();
  if (!quiet) showMessage(`Fichier « ${fileName} » chargé (${keys.length} personnage${keys.length > 1 ? "s" : ""}).`);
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
      addonUploadedAt: state.addonUploadedAt, api: state.api, lastSync: state.lastSync, icons: state.icons,
      renderBoxes: state.renderBoxes,
    }));
  } catch (err) {
    console.warn("Sauvegarde locale impossible", err);
  }
}

function restore() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
    if (saved?.db?.characters || saved?.api) Object.assign(state, saved);
    if (!state.icons || typeof state.icons !== "object") state.icons = {};
  } catch (err) {
    console.warn("Données mémorisées illisibles, ignorées", err);
  }
}

function clearSaved() {
  try { localStorage.removeItem(STORAGE_KEY); } catch { /* rien à faire */ }
  Object.assign(state, { db: null, fileName: null, loadedAt: null, selected: null, addonUploadedAt: null, api: null, lastSync: null, icons: {}, renderBoxes: {} });
  render();
  showMessage("Données mémorisées effacées.");
}

/* ======================================================================
   Affichage
   ====================================================================== */

/*
  Liste des personnages affichables : ceux de l'addon, plus le personnage
  Battle.net s'il n'a pas d'équivalent dans le fichier. Renvoie aussi la
  clé de l'addon à laquelle les données Battle.net sont rattachées.
*/
function characterKeys() {
  const keys = Object.keys(state.db?.characters ?? {});
  let apiKey = null;
  if (state.api) {
    apiKey = Sync.findAddonKey(state.db, state.api, Sync.loadSettings().character);
    if (!apiKey) {
      apiKey = (state.api.identity?.name ?? "Personnage") + API_ONLY_SUFFIX;
      keys.push(apiKey);
    }
  }
  return { keys: keys.sort(), apiKey };
}

// Le personnage affiché, fusionné avec Battle.net s'il s'agit du même.
function currentCharacter() {
  const { apiKey } = characterKeys();
  const addonChar = state.db?.characters?.[state.selected] ?? null;
  const api = state.selected === apiKey ? state.api : null;
  return Sync.mergeCharacter(addonChar, api);
}

let currentSources = {};

function render() {
  const hasData = Boolean(state.db || state.api);
  $("content").hidden = !hasData;
  $("dropzone").classList.toggle("compact", hasData);
  renderSyncStatus();
  if (!hasData) return;

  const { keys, apiKey } = characterKeys();
  if (!keys.includes(state.selected)) state.selected = apiKey ?? keys[0];
  const select = $("char-select");
  select.replaceChildren(...keys.map((k) => el("option", { value: k, text: k })));
  select.value = state.selected;
  $("char-picker").hidden = keys.length < 2;

  const { character: c, sources } = currentCharacter();
  currentSources = sources;
  const parts = [];
  if (state.db?.characters?.[state.selected]) {
    parts.push(`Addon : export du ${formatDate(state.db.characters[state.selected])}`
      + (state.addonUploadedAt ? ` (relais)` : state.fileName ? ` (${state.fileName})` : ""));
  }
  if (state.selected === apiKey && state.api) {
    parts.push(`Battle.net : ${Sync.timeAgo(state.api.lastLogin ?? state.api.fetchedAt)}`);
  }
  $("meta").textContent = parts.join(" · ");

  renderSheet(c);
  renderInventory(c);
  renderProfessions(c);
  renderQuests(c);
  renderReputations(c);
  renderAchievements(c);
}

// Remplace le contenu d'une section
function fill(sectionId, ...nodes) {
  // filter retire null/false (éléments facultatifs), sinon ils s'afficheraient en texte "null".
  $(sectionId).querySelector(".card-body").replaceChildren(...nodes.flat().filter((n) => n != null && n !== false));
}

// Petite ligne "Source : addon, il y a 2 h" en haut d'une section.
function sourceLine(key) {
  const s = currentSources[key];
  if (!s?.at) return null;
  const label = s.from === "battlenet" ? "Battle.net" : "addon";
  return el("p", { class: `source ${s.from}`, text: `Source : ${label}, ${Sync.timeAgo(s.at)}` });
}

function renderSheet(c) {
  const id = c.identity ?? {};
  const zone = id.zone ?? {};
  const t = c.talents ?? {};
  const trees = asArray(t.trees);
  const xp = num(id.xp), xpMax = num(id.xpMax);

  const stats = el("dl", { class: "stats" },
    c.money != null ? [el("dt", { text: "Or" }), el("dd", {}, formatMoney(c.money))] : null,
    zone.zone || zone.mapName ? [el("dt", { text: "Zone" }), el("dd", { text: [zone.zone ?? zone.mapName, zone.subZone].filter(Boolean).join(", ") })] : null,
    el("dt", { text: "Faction" }), el("dd", { text: id.faction ?? "?" }),
    id.guild?.name ? [el("dt", { text: "Guilde" }), el("dd", { text: id.guild.rank ? `${id.guild.name} (${id.guild.rank})` : id.guild.name })] : null,
    id.itemLevel ? [el("dt", { text: "Niveau d'objet" }), el("dd", { text: String(id.itemLevel) })] : null,
    id.achievementPoints != null ? [el("dt", { text: "Points de HF" }), el("dd", { text: String(id.achievementPoints) })] : null,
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
        el("li", {}, el("span", { text: ta.name ?? "?" }), el("span", { class: "qty", text: ta.maxRank ? `${num(ta.rank)}/${num(ta.maxRank)}` : `rang ${num(ta.rank)}` })))),
    ));

  // Statistiques de combat (Battle.net uniquement).
  const combatStats = asArray(c.stats).length ? el("details", {},
    el("summary", { text: "Statistiques" }),
    el("ul", { class: "list" }, asArray(c.stats).map((s) =>
      el("li", {}, el("span", { class: "label", text: s.label ?? "?" }), el("span", { class: "qty", text: s.value ?? "" }))))) : null;

  /*
    Portrait : image hébergée par Blizzard. referrerpolicy="no-referrer"
    évite d'envoyer l'adresse de la PWA ; onerror cache l'image si elle
    ne se charge pas (hors ligne par exemple).
  */
  const avatarUrl = c.media?.avatar ?? c.media?.inset;
  const avatar = avatarUrl ? el("img", { class: "avatar", src: avatarUrl, alt: "", width: 56, height: 56, referrerpolicy: "no-referrer", loading: "lazy" }) : null;
  // L'image reste invisible tant qu'elle n'est pas chargée (pas de cercle vide).
  if (avatar) {
    avatar.addEventListener("load", () => avatar.classList.add("loaded"));
    avatar.addEventListener("error", () => avatar.remove());
  }

  /*
    Mise en page : le mannequin (rendu + équipement) puis les infos.
    Sur un écran large, le CSS les place côte à côte (voir .sheet-layout).
  */
  fill("sheet",
    sourceLine("identity"),
    el("div", { class: "hero" }, avatar, el("div", {},
      el("p", { class: "hero-name", text: id.name ?? "Personnage" }),
      id.title ? el("p", { class: "hero-title", text: id.title }) : null,
      el("p", { class: "hero-sub", text: `Niveau ${id.level ?? "?"} · ${id.race ?? "?"} · ${id.class ?? "?"}${id.realm ? ` · ${id.realm}` : ""}` }))),
    el("div", { class: "sheet-layout" },
      el("div", { class: "sheet-doll" }, renderPaperdoll(c),
        // Source de l'équipement, seulement si elle diffère de celle de la fiche.
        currentSources.equipment?.from !== currentSources.identity?.from ? sourceLine("equipment") : null,
        equipmentList(c)),
      el("div", { class: "sheet-info" }, stats, xpBlock, treeDetails, combatStats)),
  );
  ensureIcons(c);
}

/* ======================================================================
   Mannequin : rendu du personnage entouré de son équipement,
   disposé comme la fenêtre Personnage du jeu :
     colonne gauche : tête, cou, épaules, dos, torse, chemise, tabard, poignets
     colonne droite : mains, taille, jambes, pieds, 2 anneaux, 2 bijoux
     en bas         : main droite, main gauche, distance
   Images : uniquement celles de l'API officielle Blizzard (character-media
   pour le personnage, item-media pour les icônes), rien d'autre.
   ====================================================================== */

const DOLL_LAYOUT = {
  left: ["HeadSlot", "NeckSlot", "ShoulderSlot", "BackSlot", "ChestSlot", "ShirtSlot", "TabardSlot", "WristSlot"],
  right: ["HandsSlot", "WaistSlot", "LegsSlot", "FeetSlot", "Finger0Slot", "Finger1Slot", "Trinket0Slot", "Trinket1Slot"],
  bottom: ["MainHandSlot", "SecondaryHandSlot", "RangedSlot"],
};
// Texte court affiché dans un emplacement vide (le jeu y dessine une silhouette grise).
const SLOT_SHORT = {
  HeadSlot: "Tête", NeckSlot: "Cou", ShoulderSlot: "Ép.", BackSlot: "Dos", ChestSlot: "Torse",
  ShirtSlot: "Chem.", TabardSlot: "Tab.", WristSlot: "Poig.", HandsSlot: "Mains", WaistSlot: "Taille",
  LegsSlot: "Jamb.", FeetSlot: "Pieds", Finger0Slot: "Doigt", Finger1Slot: "Doigt", Trinket0Slot: "Bijou",
  Trinket1Slot: "Bijou", MainHandSlot: "M. dr.", SecondaryHandSlot: "M. g.", RangedSlot: "Dist.",
};
const QUALITY_NAMES = ["Médiocre", "Commun", "Peu commun", "Rare", "Épique", "Légendaire"];

// Icône d'un objet : fournie par Battle.net, sinon mémorisée lors d'une synchro précédente.
const iconFor = (item) => item?.icon ?? (item?.id != null ? state.icons[item.id] : null) ?? null;

/*
  Image distante (Blizzard) : invisible tant qu'elle n'est pas chargée,
  remplacée par "fallback" si elle échoue (hors ligne par exemple).
*/
function remoteImg(src, props, fallback = null) {
  const img = el("img", { src, alt: "", referrerpolicy: "no-referrer", decoding: "async", ...props });
  img.addEventListener("load", () => img.classList.add("loaded"));
  img.addEventListener("error", () => (fallback ? img.replaceWith(fallback()) : img.remove()));
  return img;
}

// Silhouette dessinée à la main (aucun fichier du jeu), affichée sans rendu Battle.net.
function silhouette() {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 100 200");
  svg.setAttribute("class", "pd-silhouette");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(NS, "path");
  path.setAttribute("d", "M50 18a14 14 0 1 1 0 28a14 14 0 1 1 0-28zM30 52h40l10 6 6 52-9 2-7-40v46l4 66h-13l-5-56h-12l-5 56H31l4-66V72l-7 40-9-2 6-52z");
  svg.append(path);
  return svg;
}

/*
  Rendu du personnage (API character-media). Selon la version de l'API,
  on reçoit "main-raw" (personnage seul, fond transparent), "main" (avec
  décor), "inset" (buste) ou seulement "avatar" (petit portrait).
  On prend le plus grand disponible.
*/
function modelNode(c) {
  const m = c.media ?? {};
  const pick = [["main-raw", "raw"], ["main", "main"], ["inset", "inset"]].find(([k]) => m[k]);
  const placeholder = (text) => () => el("div", { class: "pd-placeholder" }, silhouette(), el("p", { class: "muted small", text }));
  const ilvl = c.identity?.itemLevel ? el("p", { class: "pd-ilvl", text: `Niveau d'objet ${c.identity.itemLevel}` }) : null;
  if (!pick) {
    const text = state.api ? "Battle.net n'a pas fourni de rendu pour ce personnage." : "Le rendu du personnage arrive avec la synchro Battle.net.";
    return el("div", { class: "pd-model" }, placeholder(text)(), ilvl);
  }
  const url = m[pick[0]];
  const img = remoteImg(url, { class: `pd-render ${pick[1]}`, alt: `Rendu de ${c.identity?.name ?? "personnage"}` },
    placeholder("Image du personnage non chargée (hors ligne ou serveur Blizzard injoignable)."));
  const box = el("div", { class: "pd-model" }, img, ilvl);
  if (pick[1] === "raw") frameRender(box, img, url);
  return box;
}

/*
  Recadrage du rendu "main-raw" : Blizzard livre une grande image
  transparente où le personnage n'occupe qu'une petite partie (beaucoup de
  vide autour). On cherche le rectangle réellement occupé par le personnage
  (pixels non transparents) puis on agrandit l'image pour que ce rectangle
  remplisse le cadre.

  - Lire les pixels d'une image d'un autre site n'est permis que si ce site
    l'autorise (CORS). On essaie avec fetch(..., { mode: "cors" }) ; en cas
    de refus, on utilise un cadrage moyen (FALLBACK_BOX) qui convient aux
    rendus Blizzard habituels.
  - Le rectangle trouvé est mémorisé (state.renderBoxes) : pas de nouveau
    calcul, et le recadrage marche aussi hors ligne.
  - ResizeObserver prévient quand la taille du cadre change (rotation du
    téléphone, fenêtre redimensionnée) : on recalcule alors le placement.
*/
const FALLBACK_BOX = { x0: 0.38, y0: 0.42, x1: 0.62, y1: 0.9 }; // fractions de la largeur / hauteur

async function findCharacterBox(url) {
  const response = await fetch(url, { mode: "cors", cache: "force-cache" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  // createImageBitmap décode l'image ; on la dessine en petit (200 px) dans un canvas pour aller vite.
  const bitmap = await createImageBitmap(await response.blob());
  const scale = Math.min(1, 200 / Math.max(bitmap.width, bitmap.height));
  const w = Math.max(1, Math.round(bitmap.width * scale)), h = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bitmap, 0, 0, w, h);
  // data = [r, g, b, a, r, g, b, a, ...] : on ne regarde que a (l'opacité), un pixel sur 4 valeurs.
  const data = ctx.getImageData(0, 0, w, h).data;
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (data[(y * w + x) * 4 + 3] > 24) {
        if (x < x0) x0 = x; if (x > x1) x1 = x;
        if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) throw new Error("image vide");
  return { x0: x0 / w, y0: y0 / h, x1: (x1 + 1) / w, y1: (y1 + 1) / h };
}

function placeRender(box, img, r) {
  const W = box.clientWidth, H = box.clientHeight;
  const nw = img.naturalWidth, nh = img.naturalHeight;
  if (!W || !H || !nw || !nh) return;
  // Taille du personnage dans l'image d'origine, puis zoom pour qu'il remplisse
  // 88 % de la hauteur (ou 90 % de la largeur) en laissant la place du niveau d'objet en bas.
  const bw = (r.x1 - r.x0) * nw, bh = (r.y1 - r.y0) * nh;
  const zoom = Math.min((W * 0.9) / bw, (H * 0.84) / bh);
  const cx = ((r.x0 + r.x1) / 2) * nw * zoom, cy = ((r.y0 + r.y1) / 2) * nh * zoom;
  Object.assign(img.style, {
    inset: "auto", objectFit: "fill",
    width: `${nw * zoom}px`, height: `${nh * zoom}px`,
    left: `${W / 2 - cx}px`, top: `${H * 0.46 - cy}px`,
  });
}

function frameRender(box, img, url) {
  let rect = state.renderBoxes?.[url] ?? null;
  const update = () => placeRender(box, img, rect ?? FALLBACK_BOX);
  img.addEventListener("load", () => {
    update();
    if (rect) return;
    findCharacterBox(url).then((found) => {
      rect = found;
      state.renderBoxes = { [url]: found }; // seul le rendu actuel nous intéresse
      save();
      update();
    }).catch(() => { /* CORS refusé ou hors ligne : on garde le cadrage moyen */ });
  });
  if ("ResizeObserver" in window) new ResizeObserver(update).observe(box);
}

function slotNode(slot, side, item) {
  const label = SLOT_LABELS[slot] ?? slot;
  const icon = iconFor(item);
  const short = () => el("span", { class: "pd-short", text: SLOT_SHORT[slot] ?? "?" });
  return el("button", {
    type: "button",
    class: `pd-slot ${item ? `filled q${qualityOf(item)}` : "empty"}`,
    "data-slot": slot, "data-side": side,
    "aria-label": item ? `${label} : ${nameOf(item)}` : `${label} : vide`,
  }, icon ? remoteImg(icon, { class: "pd-icon", width: 56, height: 56 }, short) : short());
}

function renderPaperdoll(c) {
  // Map : un dictionnaire clé -> valeur, ici emplacement -> objet porté.
  const bySlot = new Map(asArray(c.equipment).map((it) => [it.slot, it]));
  const column = (side) => el("div", { class: `pd-col pd-${side}` }, DOLL_LAYOUT[side].map((s) => slotNode(s, side, bySlot.get(s))));
  const doll = el("div", { class: "paperdoll" },
    column("left"), modelNode(c), column("right"), column("bottom"),
    el("div", { class: "pd-tip", role: "tooltip", hidden: "" }));
  // "dataset" lit les attributs data-* : ici on retrouve l'objet d'un emplacement.
  doll.itemFor = (btn) => bySlot.get(btn.dataset.slot);
  setupPaperdoll(doll);
  return doll;
}

// Contenu de l'infobulle, dans le style de celle du jeu.
function tipContent(slot, item) {
  if (!item) return [el("p", { class: "tip-name", text: SLOT_LABELS[slot] ?? slot }), el("p", { class: "muted small", text: "Emplacement vide" })];
  const q = qualityOf(item);
  return [
    el("p", { class: `tip-name q${q}`, text: nameOf(item) }),
    el("p", { class: "tip-row" }, el("span", { text: SLOT_LABELS[slot] ?? slot }), el("span", { class: "muted", text: QUALITY_NAMES[q] ?? "" })),
    item.itemLevel ? el("p", { class: "tip-ilvl", text: `Niveau d'objet ${item.itemLevel}` }) : null,
    ...asArray(item.enchants).map((e) => el("p", { class: "tip-enchant", text: e })),
    item.id ? el("p", { class: "id", text: `#${item.id}` }) : null,
  ];
}

/*
  Infobulle : survol à la souris (ordinateur), toucher ou clavier (téléphone).
  Un toucher "épingle" l'infobulle ; toucher le même emplacement ou ailleurs
  la referme. Les écouteurs sont posés sur le mannequin entier ("délégation
  d'événements") : closest(".pd-slot") retrouve l'emplacement visé.
*/
let openDoll = null; // mannequin dont l'infobulle est ouverte (pour la fermer de l'extérieur)

function setupPaperdoll(doll) {
  const tip = doll.querySelector(".pd-tip");
  let pinned = null;

  const show = (btn) => {
    tip.replaceChildren(...tipContent(btn.dataset.slot, doll.itemFor(btn)).filter(Boolean));
    tip.hidden = false;
    doll.querySelectorAll(".pd-slot.active").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    // Position : à droite des emplacements de gauche, à gauche de ceux de
    // droite, au-dessus de ceux du bas ; toujours à l'intérieur du mannequin.
    const d = doll.getBoundingClientRect(), r = btn.getBoundingClientRect();
    const w = tip.offsetWidth, h = tip.offsetHeight, gap = 6;
    let x, y;
    if (btn.dataset.side === "left") { x = r.right - d.left + gap; y = r.top - d.top; }
    else if (btn.dataset.side === "right") { x = r.left - d.left - gap - w; y = r.top - d.top; }
    else { x = r.left - d.left + r.width / 2 - w / 2; y = r.top - d.top - gap - h; }
    tip.style.left = `${Math.max(0, Math.min(x, d.width - w))}px`;
    tip.style.top = `${Math.max(0, Math.min(y, d.height - h))}px`;
    openDoll = doll;
  };
  const hide = () => {
    tip.hidden = true;
    pinned = null;
    doll.querySelectorAll(".pd-slot.active").forEach((b) => b.classList.remove("active"));
  };
  doll.hideTip = hide;

  doll.addEventListener("click", (e) => {
    const btn = e.target.closest(".pd-slot");
    if (!btn) return hide();
    if (pinned === btn) return hide();
    show(btn);
    pinned = btn;
  });
  // pointerType vaut "mouse", "touch" ou "pen" : le survol ne concerne que la souris.
  doll.addEventListener("pointerover", (e) => {
    const btn = e.target.closest(".pd-slot");
    if (btn && e.pointerType === "mouse" && !pinned) show(btn);
  });
  doll.addEventListener("pointerout", (e) => {
    const btn = e.target.closest(".pd-slot");
    // relatedTarget = l'élément vers lequel la souris part.
    if (btn && e.pointerType === "mouse" && !pinned && !btn.contains(e.relatedTarget)) hide();
  });
  doll.addEventListener("focusin", (e) => {
    const btn = e.target.closest(".pd-slot");
    if (btn && btn.matches(":focus-visible")) show(btn); // clavier seulement
  });
  doll.addEventListener("focusout", (e) => {
    if (!doll.contains(e.relatedTarget)) hide();
  });
}

// Liste détaillée (texte) de l'équipement, repliée sous le mannequin.
function equipmentList(c) {
  const items = asArray(c.equipment);
  if (!items.length) return el("p", { class: "empty", text: "Aucun équipement exporté." });
  const sorted = [...items].sort((a, b) => num(a.slotId) - num(b.slotId));
  return el("details", { class: "equip-details" },
    el("summary", { text: `Liste de l'équipement (${items.length})` }),
    el("ul", { class: "list" }, sorted.map((it) => {
      const icon = iconFor(it);
      return el("li", {},
        el("span", { class: "label" }, SLOT_LABELS[it.slot] ?? it.slot ?? "?"),
        el("span", { class: "value equip-value" },
          icon ? remoteImg(icon, { class: "mini-icon", width: 20, height: 20 }) : null,
          itemNode(it)));
    })));
}

/*
  Icônes manquantes : quand l'équipement affiché vient de l'addon, ses
  objets n'ont pas d'icône. On les demande au relais (une seule fois par
  objet et par session), on les mémorise, puis on redessine la fiche.
*/
const iconRequested = new Set();
let iconsLoading = false;

async function ensureIcons(c) {
  const settings = Sync.loadSettings();
  if (iconsLoading || !Sync.isConfigured(settings) || !navigator.onLine) return;
  const missing = [...new Set(asArray(c.equipment).filter((it) => it?.id && !iconFor(it) && !iconRequested.has(it.id)).map((it) => it.id))];
  if (!missing.length) return;
  missing.forEach((id) => iconRequested.add(id));
  iconsLoading = true;
  try {
    const icons = await Sync.fetchIcons(settings, missing);
    const found = Object.entries(icons).filter(([, url]) => typeof url === "string");
    if (!found.length) return;
    for (const [id, url] of found) state.icons[id] = url;
    save();
    renderSheet(currentCharacter().character);
  } catch (err) {
    console.warn("Icônes indisponibles", err); // pas grave : les emplacements restent sans image
  } finally {
    iconsLoading = false;
  }
}

// Garde les icônes renvoyées par Battle.net, pour les réutiliser avec l'équipement de l'addon.
function rememberIcons(equipment) {
  for (const it of asArray(equipment)) if (it?.id && typeof it.icon === "string") state.icons[it.id] = it.icon;
}

function itemNode(item) {
  return el("span", {},
    el("span", { class: `q${qualityOf(item)}`, text: nameOf(item) }),
    item?.itemLevel ? el("span", { class: "id", text: ` niv. ${item.itemLevel}` }) : null,
    item?.id ? el("span", { class: "id", text: ` #${item.id}` }) : null);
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
    sourceLine("inventory"),
    !c.bags ? el("p", { class: "empty", text: "Les sacs viennent uniquement de l'addon (Battle.net ne les fournit pas)." }) : null,
    total ? el("p", { class: "muted small", text: `Sacs : ${used} / ${total} emplacements utilisés · ${all.length} objets différents` }) : null,
    items.length
      ? el("ul", { class: "list" }, items.map((it) =>
          el("li", {}, el("span", {}, itemNode(it)), el("span", { class: "qty", text: `× ${num(it.count, 1)}` }))))
      : c.bags ? el("p", { class: "empty", text: all.length ? "Aucun objet ne correspond au filtre." : "Sacs vides ou non exportés." }) : null,
  );
}

function renderProfessions(c) {
  const profs = asArray(c.professions);
  const recipes = c.recipes && typeof c.recipes === "object" ? c.recipes : {};
  const nodes = [sourceLine("professions")];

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
  if (profs.length && !Object.keys(recipes).length && currentSources.professions?.from !== "battlenet") {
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
  const done = c.completedQuests?.count
    ? el("p", { class: "muted small", text: `Quêtes terminées depuis le début : ${c.completedQuests.count}` }) : null;
  if (!quests.length) return fill("quests", sourceLine("quests"), el("p", { class: "empty", text: "Journal de quêtes vide ou non exporté." }), done);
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

  const nodes = [sourceLine("quests"), done];
  if (quests.some((q) => q.stale)) {
    nodes.push(el("p", { class: "muted small", text: "Liste à jour (Battle.net). Les objectifs viennent du dernier export de l'addon et peuvent dater un peu." }));
  }
  for (const [zone, list] of groups) {
    nodes.push(el("h3", { text: zone }));
    for (const q of list) {
      const objectives = asArray(q.objectives);
      nodes.push(el("div", { class: "quest" },
        el("div", { class: "quest-head" },
          q.level != null ? el("span", { class: `lvl ${levelClass(q.level, playerLevel)}`, text: `[${q.level}]` }) : null,
          el("span", { class: "quest-title", text: q.title ?? "Quête" }),
          badge(q.state)),
        objectives.length ? el("ul", { class: "objectives" }, objectives.map((o) =>
          el("li", { class: o.done ? "ok" : null, text: o.text ?? "" }))) : null,
      ));
    }
  }
  fill("quests", nodes);
}

// Réputations (Battle.net uniquement), de la plus avancée à la moins avancée.
function renderReputations(c) {
  const reps = asArray(c.reputations);
  if (!reps.length) {
    return fill("reputations", el("p", { class: "empty", text: state.api ? "Aucune réputation renvoyée par Battle.net." : "Disponible après une synchro Battle.net (bouton « Synchroniser »)." }));
  }
  const sorted = [...reps].sort((a, b) => num(b.tier, -1) - num(a.tier, -1) || num(b.value) - num(a.value));
  fill("reputations", sourceLine("reputations"), el("ul", { class: "list rep-list" }, sorted.map((r) =>
    el("li", {},
      el("div", { class: "rep" },
        el("div", { class: "quest-head" },
          el("span", { text: r.name ?? "?" }),
          el("span", { class: "qty", text: `${r.standing ?? ""}${r.max ? ` ${num(r.value)}/${num(r.max)}` : ""}` })),
        r.max ? el("div", { class: "bar" }, el("span", { style: `width:${Math.min(100, (num(r.value) / num(r.max)) * 100).toFixed(1)}%` })) : null)))));
}

// Hauts faits (Battle.net uniquement) : total et derniers obtenus.
function renderAchievements(c) {
  const a = c.achievements;
  if (!a) {
    return fill("achievements", el("p", { class: "empty", text: state.api ? "Aucun haut fait renvoyé par Battle.net." : "Disponible après une synchro Battle.net (bouton « Synchroniser »)." }));
  }
  const recent = asArray(a.recent);
  fill("achievements", sourceLine("achievements"),
    el("p", {}, el("span", { class: "qty", text: String(a.count ?? 0) }), " hauts faits",
      a.points != null ? [" · ", el("span", { class: "qty", text: String(a.points) }), " points"] : null),
    recent.length ? el("ul", { class: "list" }, recent.map((x) =>
      el("li", {}, el("span", { text: x.name ?? "?" }),
        el("span", { class: "muted small", text: x.completedAt ? new Date(x.completedAt * 1000).toLocaleDateString("fr-FR") : "" }))))
      : null);
}

/* ======================================================================
   Synchronisation (relais)
   ====================================================================== */

const AUTO_SYNC_MIN_INTERVAL = 5 * 60 * 1000; // pas plus d'une synchro auto toutes les 5 min
let syncing = false;
let addonMissing = false; // vrai si le relais n'a encore reçu aucun fichier du PC

function renderSyncStatus() {
  const settings = Sync.loadSettings();
  const btn = $("sync-btn");
  btn.disabled = syncing;
  // On ne change que le texte : l'icône (un <svg>) reste en place et tourne pendant la synchro.
  btn.querySelector(".btn-label").textContent = syncing ? "Synchro…" : "Synchroniser";
  btn.classList.toggle("is-syncing", syncing);
  btn.hidden = !Sync.isConfigured(settings);
  $("sync-status").textContent = [
    state.lastSync ? `Dernière synchro : ${Sync.timeAgo(state.lastSync / 1000)}` : "",
    addonMissing ? "Pas encore de fichier de l'addon (sacs, or, objectifs) : Battle.net seul." : "",
  ].filter(Boolean).join(" · ");
  $("privacy-note").textContent = Sync.isConfigured(settings)
    ? "Données mémorisées dans ce navigateur. La synchro passe uniquement par votre relais."
    : "Données lues localement dans votre navigateur, rien n'est envoyé sur Internet.";
}

/*
  Récupère le fichier de l'addon et les données Battle.net depuis le
  relais, puis met à jour l'affichage. "auto" = synchro déclenchée toute
  seule (ouverture de l'appli) : on reste discret en cas d'échec.
*/
async function syncNow({ auto = false, fresh = false } = {}) {
  const settings = Sync.loadSettings();
  if (!Sync.isConfigured(settings)) {
    if (!auto) openSettings();
    return;
  }
  if (syncing) return;
  if (!navigator.onLine) {
    if (!auto) showMessage("Hors ligne : affichage des dernières données mémorisées.", true);
    return;
  }
  syncing = true;
  renderSyncStatus();
  try {
    const result = await Sync.syncAll(settings, { fresh });
    const notes = [];
    if (result.addon) {
      try {
        loadText(result.addon.text, "relais", { quiet: true, uploadedAt: result.addon.uploadedAt });
        notes.push(`addon envoyé ${Sync.timeAgo(result.addon.uploadedAt)}`);
      } catch (err) {
        notes.push(`addon illisible (${err.message})`);
      }
    } else if (result.addonSkipped || result.addonError?.status === 404) {
      /*
        404 = le PC n'a encore envoyé aucun fichier. C'est normal si on
        n'utilise que l'API Battle.net : ce n'est pas une erreur, on le
        signale seulement discrètement sous la barre d'outils.
      */
      addonMissing = true;
    } else if (result.addonError) {
      notes.push(`addon : ${result.addonError.message}`);
    }
    if (result.addon) addonMissing = false;
    if (result.api) {
      state.api = result.api;
      rememberIcons(result.api.equipment);
      const missing = Object.keys(result.api.errors ?? {});
      notes.push(`Battle.net OK${missing.length ? ` (sections manquantes : ${missing.join(", ")})` : ""}`);
    } else if (result.apiError) {
      notes.push(`Battle.net : ${result.apiError.message}`);
    }
    const ok = Boolean(result.addon || result.api);
    if (ok) state.lastSync = Date.now();
    save();
    render();
    // notes ne peut être vide que si le seul souci est l'absence de fichier de l'addon.
    if ((!auto || !ok) && notes.length) showMessage(`${ok ? "Synchronisé" : "Échec de la synchro"} : ${notes.join(" · ").replace(/\.+$/, "")}.`, !ok);
  } finally {
    syncing = false;
    renderSyncStatus();
  }
}

/*
  <dialog> est un élément HTML natif de fenêtre modale : showModal()
  l'ouvre par-dessus la page, close() le ferme. Un formulaire avec
  method="dialog" ferme la fenêtre à l'envoi, sans recharger la page.
*/
function openSettings() {
  const s = Sync.loadSettings();
  const form = $("settings-form");
  form.relayUrl.value = s.relayUrl;
  form.character.value = s.character;
  form.token.value = s.token;
  form.auto.checked = s.auto;
  form.setupLink.value = "";
  $("settings-test").textContent = "";
  $("share-btn").hidden = !Sync.isConfigured(s);
  $("settings-dialog").showModal();
}

/* ======================================================================
   Configurer un autre appareil (QR code)
   ====================================================================== */

/*
  Dessine le QR code en SVG. La bibliothèque qrcode (pwa/vendor/qrcode.js)
  calcule la grille de carrés noirs et blancs ; on la dessine nous-mêmes
  avec createElementNS (les éléments SVG ont besoin de leur "espace de
  noms", d'où le NS) : un seul <path> qui contient tous les carrés noirs.
*/
function qrSvg(text) {
  const qr = window.qrcode(0, "M"); // 0 = taille choisie automatiquement, M = correction d'erreurs moyenne
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const margin = 4; // marge blanche obligatoire autour d'un QR code
  let d = "";
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if (qr.isDark(y, x)) d += `M${x + margin} ${y + margin}h1v1h-1z`;
    }
  }
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  const size = n + 2 * margin;
  svg.setAttribute("viewBox", `0 0 ${size} ${size}`);
  svg.setAttribute("class", "qr");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "QR code de configuration");
  const bg = document.createElementNS(NS, "rect");
  bg.setAttribute("width", size); bg.setAttribute("height", size); bg.setAttribute("fill", "#fff");
  const path = document.createElementNS(NS, "path");
  path.setAttribute("d", d); path.setAttribute("fill", "#000");
  svg.append(bg, path);
  return svg;
}

// Adresse de la PWA elle-même, sans "#..." ni "?..." (ex. https://x.github.io/forever_companion/).
const pageUrl = () => location.origin + location.pathname.replace(/index\.html$/, "");

function openShare() {
  const settings = Sync.loadSettings();
  const link = Sync.buildSetupLink(pageUrl(), settings);
  $("share-qr").replaceChildren(qrSvg(link));
  $("share-link").value = link;
  $("share-copy").textContent = "Copier le lien";
  $("share-local").hidden = !/^(localhost|127\.0\.0\.1)$/.test(location.hostname);
  $("share-token-note").hidden = !settings.token;
  $("settings-dialog").close();
  $("share-dialog").showModal();
}

async function copyShareLink() {
  try {
    // navigator.clipboard n'existe qu'en HTTPS ou sur localhost.
    await navigator.clipboard.writeText($("share-link").value);
    $("share-copy").textContent = "Copié";
  } catch {
    $("share-link").select(); // à défaut, on sélectionne le texte pour un copier manuel
  }
}

/*
  Au démarrage : si l'adresse contient un lien de configuration
  (#fc-setup?...), on l'efface aussitôt de l'adresse (history.replaceState
  remplace l'adresse sans recharger la page, et sans laisser l'ancienne
  dans l'historique), puis on demande confirmation avant d'enregistrer.
  La confirmation évite qu'un lien piégé redirige l'appli vers un autre relais.
*/
function applySetupLinkFromUrl() {
  const setup = Sync.parseSetupLink(location.hash);
  if (!location.hash.startsWith("#fc-setup")) return false;
  history.replaceState(null, "", location.pathname + location.search);
  if (!setup) {
    showMessage("Lien de configuration invalide (l'adresse du relais doit commencer par https://).", true);
    return false;
  }
  const host = new URL(setup.relayUrl).host;
  const who = setup.character ? ` pour « ${setup.character} »` : "";
  if (!window.confirm(`Configurer la synchro avec le relais ${host}${who} ?`)) return false;
  Sync.saveSettings({ ...Sync.loadSettings(), ...setup, auto: true });
  state.lastSync = null; // force une synchro immédiate
  showMessage("Synchro configurée sur cet appareil.");
  return true;
}

async function testRelay() {
  const form = $("settings-form");
  const out = $("settings-test");
  const relayUrl = form.relayUrl.value.trim().replace(/\/+$/, "");
  out.textContent = "Test en cours…";
  try {
    const token = form.token.value.trim();
    const response = await fetch(`${relayUrl}/api/health`, { headers: token ? { Authorization: `Bearer ${token}` } : {}, cache: "no-store" });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
    out.textContent = `Relais OK · clé Battle.net : ${data.battlenet ? "présente" : "MANQUANTE"} · stockage KV : ${data.kv ? "présent" : "MANQUANT"}`
      + (data.authenticated === false ? " · sans jeton : Battle.net seul (pas de sacs ni d'or)" : "");
  } catch (err) {
    out.textContent = `Échec : ${err instanceof TypeError ? "relais injoignable (adresse, réseau ou ALLOWED_ORIGINS)" : err.message}`;
  }
}

function setupSync() {
  $("sync-btn").addEventListener("click", () => syncNow({ fresh: true }));
  $("settings-btn").addEventListener("click", openSettings);
  $("settings-test-btn").addEventListener("click", testRelay);
  $("settings-cancel").addEventListener("click", () => $("settings-dialog").close());
  $("share-btn").addEventListener("click", openShare);
  $("share-copy").addEventListener("click", copyShareLink);
  $("share-close").addEventListener("click", () => $("share-dialog").close());
  // Coller un lien de configuration remplit les champs tout seul.
  $("settings-form").setupLink.addEventListener("input", (e) => {
    const setup = Sync.parseSetupLink(e.target.value);
    if (!setup) return;
    const form = $("settings-form");
    form.relayUrl.value = setup.relayUrl;
    form.character.value = setup.character;
    form.token.value = setup.token;
    e.target.value = "";
    $("settings-test").textContent = "Lien reconnu : vérifiez puis enregistrez.";
  });
  $("settings-form").addEventListener("submit", () => {
    const form = $("settings-form");
    Sync.saveSettings({
      relayUrl: form.relayUrl.value, character: form.character.value,
      token: form.token.value, auto: form.auto.checked,
    });
    renderSyncStatus();
    if (Sync.isConfigured(Sync.loadSettings())) syncNow();
  });

  /*
    Synchro automatique : à l'ouverture, puis chaque fois que l'appli
    revient au premier plan (événement "visibilitychange"), au plus une
    fois toutes les 5 minutes.
  */
  const autoSync = () => {
    const s = Sync.loadSettings();
    if (!s.auto || !Sync.isConfigured(s) || document.visibilityState !== "visible") return;
    if (state.lastSync && Date.now() - state.lastSync < AUTO_SYNC_MIN_INTERVAL) return;
    syncNow({ auto: true });
  };
  applySetupLinkFromUrl();
  document.addEventListener("visibilitychange", autoSync);
  window.addEventListener("online", autoSync);
  autoSync();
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

  // Toucher ailleurs que sur le mannequin, ou Échap : on ferme l'infobulle d'équipement.
  document.addEventListener("click", (e) => { if (openDoll && !openDoll.contains(e.target)) openDoll.hideTip(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && openDoll) openDoll.hideTip(); });
  // Rotation du téléphone ou fenêtre redimensionnée : l'infobulle serait mal placée.
  window.addEventListener("resize", () => openDoll?.hideTip());
  $("inv-search").addEventListener("input", () => renderInventory(currentCharacter().character));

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
  /*
    Mise à jour de l'appli installée : quand une nouvelle version du service
    worker prend la main (événement "controllerchange"), la page affichée
    utilise encore les anciens fichiers. On la recharge une fois, toute
    seule. Pas lors de la toute première installation (aucun ancien
    service worker) : la page est déjà à jour.
  */
  const hadController = Boolean(navigator.serviceWorker.controller);
  let reloaded = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!hadController || reloaded) return;
    reloaded = true;
    location.reload();
  });
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("sw.js")
      // Au retour au premier plan, on vérifie s'il existe une nouvelle version.
      .then((reg) => document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") reg.update(); }))
      .catch((err) => console.warn("Service worker non enregistré", err));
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
setupSync();
registerServiceWorker();
