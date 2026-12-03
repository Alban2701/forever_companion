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
  - state.apiByChar : données Battle.net renvoyées par le relais, une
                entrée par personnage suivi (voir roster()).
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
  apiByChar: {},     // données Battle.net par personnage : { "brêle-étendard": {...} } (voir relay/worker.js, simplifyCharacter)
  lastSync: null,    // date (ms) de la dernière synchro réussie
  selected: null,    // clé "Nom-Royaume" du personnage affiché
  icons: {},         // { idObjet: adresse de l'icône } : mémorisé pour les objets venus de l'addon
  renderBoxes: {},   // { adresseDuRendu: rectangle occupé par le personnage } (voir frameRender)
  charErrors: {},    // { slug: message } : dernier échec Battle.net par personnage (non mémorisé)
  demo: false,       // vrai si les données de l'addon sont celles de l'exemple (personnage fictif)
  addonStatus: null, // état du jumelage au dernier essai : { kind: "ok" | "waiting" | "outdated" | "error", text, at }
};

const DEMO_FILE_NAME = "exemple (données fictives)";

const Sync = window.ForeverSync;
// Préfixe des clés des personnages absents du fichier de l'addon : "bn:brêle-étendard".
const API_KEY_PREFIX = "bn:";
// Vrai si au moins un personnage a des données Battle.net.
const anyApi = () => Object.keys(state.apiByChar).length > 0;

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
    throw new Error("Aucun personnage dans le fichier. Connectez-vous en jeu, tapez /fc puis /reload.");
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

function loadText(text, fileName, { quiet = false, uploadedAt = null, demo = false } = {}) {
  if (!quiet) showMessage("");
  const db = parseSavedVariables(text); // peut lever une erreur, gérée par l'appelant
  // De vraies données remplacent l'exemple ; l'exemple, lui, ne remplace pas de vraies données
  // envoyées par le PC (elles reviendraient à la prochaine mise à jour, mais autant les garder).
  if (state.db && !state.demo && demo) state.selected = null;
  state.db = db;
  state.demo = demo;
  state.fileName = fileName;
  state.loadedAt = Date.now();
  state.addonUploadedAt = uploadedAt;
  // Sans personnage choisi : le dernier joué d'après l'addon.
  const keys = Object.keys(db.characters);
  if (!state.selected && keys.includes(db.lastCharacter)) state.selected = db.lastCharacter;
  save();
  render();
  if (!quiet) showMessage(`Fichier chargé : ${keys.length} personnage${keys.length > 1 ? "s" : ""}.`);
}

/*
  fetch(url) télécharge une ressource et renvoie une Promise.
  Ici on charge le fichier d'exemple livré avec l'appli. Grâce au service
  worker, cela fonctionne aussi hors ligne.
  L'exemple prend la place du fichier de l'addon : « Retirer l'exemple »
  l'efface, et la prochaine mise à jour ramène les vraies données.
*/
async function loadDemo() {
  try {
    const response = await fetch("demo/ForeverCompanion.lua");
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    state.selected = null;
    // Pas de message en plus : la bannière au-dessus de la fiche dit déjà ce que c'est.
    loadText(await response.text(), DEMO_FILE_NAME, { quiet: true, demo: true });
  } catch (err) {
    showMessage(`Exemple indisponible : ${err.message}`, true);
  }
}

function removeDemo() {
  if (!state.demo) return;
  Object.assign(state, { db: null, demo: false, fileName: null, loadedAt: null, addonUploadedAt: null, selected: null });
  save();
  render();
  showMessage("Exemple retiré.");
  // Les vraies données de l'addon (code de jumelage) reviennent tout de suite.
  if (Sync.hasAddonLink(Sync.loadSettings())) syncNow({ auto: true });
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
      addonUploadedAt: state.addonUploadedAt, apiByChar: state.apiByChar, lastSync: state.lastSync, icons: state.icons,
      renderBoxes: state.renderBoxes, demo: state.demo,
    }));
  } catch (err) {
    console.warn("Sauvegarde locale impossible", err);
  }
}

function restore() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
    if (saved?.db?.characters || saved?.api || saved?.apiByChar) Object.assign(state, saved);
    /*
      Ancien format (un seul personnage Battle.net, dans "api") : on le
      range sous le nom du personnage enregistré dans les réglages.
    */
    if (state.api) {
      const name = Sync.loadSettings().characters[0] ?? state.api.identity?.name;
      if (name && !state.apiByChar?.[Sync.characterSlug(name)]) state.apiByChar = { ...state.apiByChar, [Sync.characterSlug(name)]: state.api };
      delete state.api;
    }
    if (!state.apiByChar || typeof state.apiByChar !== "object") state.apiByChar = {};
    if (!state.icons || typeof state.icons !== "object") state.icons = {};
    // Exemple chargé par une version précédente (sans le drapeau "demo") : reconnu à son nom.
    state.demo = Boolean(state.demo) || state.fileName === DEMO_FILE_NAME;
    state.charErrors = {};
  } catch (err) {
    console.warn("Données mémorisées illisibles, ignorées", err);
  }
}

function clearSaved({ quiet = false } = {}) {
  try { localStorage.removeItem(STORAGE_KEY); } catch { /* rien à faire */ }
  Object.assign(state, { db: null, demo: false, fileName: null, loadedAt: null, selected: null, addonUploadedAt: null, apiByChar: {}, lastSync: null, icons: {}, renderBoxes: {}, charErrors: {} });
  render();
  if (!quiet) showMessage("Infos mémorisées effacées. Elles reviendront à la prochaine mise à jour.");
}

// Oublie les données Battle.net des personnages qui ne sont plus suivis.
function pruneApi() {
  const keep = new Set(Sync.loadSettings().characters.map(Sync.characterSlug));
  for (const slug of Object.keys(state.apiByChar)) if (!keep.has(slug)) delete state.apiByChar[slug];
}

/* ======================================================================
   Affichage
   ====================================================================== */

/*
  Liste des personnages affichables (la "barre des persos") :
  1. ceux suivis dans les réglages, dans l'ordre où ils ont été ajoutés,
     rattachés au fichier de l'addon s'il les contient ;
  2. puis ceux du fichier de l'addon qui ne sont pas suivis.
  Chaque entrée : { key, name, slug, addonKey, api }.
    key      : identifiant unique (clé de l'addon, sinon "bn:<slug>") ;
    slug     : nom pour Battle.net (null si le perso n'est pas suivi) ;
    addonKey : clé "Nom-Royaume" dans le fichier de l'addon, ou null ;
    api      : données Battle.net, ou null si pas encore chargées.
*/
function roster() {
  const settings = Sync.loadSettings();
  const chars = state.db?.characters ?? {};
  const entries = [];
  for (const name of settings.characters) {
    const slug = Sync.characterSlug(name);
    const api = state.apiByChar[slug] ?? null;
    const addonKey = Sync.findAddonKey(state.db, api, name);
    entries.push({ key: addonKey ?? API_KEY_PREFIX + slug, name: Sync.fullCharacterName(name, api?.identity?.name), slug, addonKey, api });
  }
  for (const k of Object.keys(chars).sort((a, b) => a.localeCompare(b, "fr"))) {
    if (entries.some((e) => e.addonKey === k)) continue;
    entries.push({ key: k, name: chars[k]?.identity?.name ?? k.split("-")[0], slug: null, addonKey: k, api: null });
  }
  return entries;
}

// Retrouve l'entrée choisie, même si sa clé a changé (perso apparu depuis dans le fichier de l'addon).
function findEntry(entries, key) {
  return entries.find((e) => e.key === key)
    ?? (key?.startsWith(API_KEY_PREFIX) ? entries.find((e) => e.slug === key.slice(API_KEY_PREFIX.length)) : null)
    ?? null;
}

// Le personnage affiché, fusion de l'addon et de Battle.net (ou le membre de guilde consulté, voir guild.js).
function currentCharacter(entry = visitEntry() ?? findEntry(roster(), state.selected)) {
  const addonChar = entry?.addonKey ? state.db?.characters?.[entry.addonKey] ?? null : null;
  return Sync.mergeCharacter(addonChar, entry?.api ?? null);
}

let currentSources = {};

function render() {
  const settings = Sync.loadSettings();
  const configured = Sync.isConfigured(settings);
  const entries = roster();
  const hasData = entries.length > 0;
  // Premier lancement : ni réglages ni données, on affiche l'accueil guidé.
  $("welcome").hidden = hasData || configured;
  $("content").hidden = !(hasData || configured);
  renderSyncStatus();

  const followed = findEntry(entries, state.selected) ?? entries[0] ?? null;
  state.selected = followed?.key ?? null;
  // Pendant la consultation d'un membre de guilde, c'est lui qui est affiché (guild.js).
  const entry = visitEntry() ?? followed;
  renderRoster(entries);
  renderVisitBar();
  $("demo-banner").hidden = !state.demo;
  $("demo-remove-2").hidden = !state.demo;
  $("demo-btn-2").hidden = state.demo;
  showAddonParts(Boolean(entry?.addonKey));
  // Sur ordinateur, les persos et les onglets vivent dans la barre du haut (voir placeTopNav) :
  // <body> doit savoir si la zone de contenu est affichée.
  document.body.classList.toggle("has-content", !$("content").hidden);
  if ($("content").hidden) return;
  if (!entry) {
    setView("empty");
    $("meta").textContent = "Aucun personnage pour l'instant : touchez « + Ajouter » pour en suivre un.";
    return;
  }
  if (!entry.addonKey && !entry.api) {
    setView("pending");
    if (entry.visit) renderVisitPending(entry); else renderPending(entry);
    return;
  }
  setView("full");

  const { character: c, sources } = currentCharacter(entry);
  currentSources = sources;
  /*
    Fraîcheur des infos : UNE ligne courte pour tout le perso, avec une
    pastille de couleur par source (bleu = Battle.net, vert = addon). Le
    détail (date exacte, fichier) est dans l'infobulle native (title).
    Les cartes ne répètent la source que si le perso mélange les deux.
  */
  const parts = [];
  if (entry.api) {
    parts.push(el("span", { class: "source battlenet", title: "Battle.net : état à la dernière déconnexion",
      text: `Battle.net, ${Sync.timeAgo(entry.api.lastLogin ?? entry.api.fetchedAt)}` }));
  }
  if (entry.addonKey) {
    const a = state.db.characters[entry.addonKey];
    const how = state.addonUploadedAt ? "envoyé par le PC" : state.fileName ?? "";
    parts.push(el("span", { class: "source addon", title: `Addon : export du ${formatDate(a)}${how ? ` (${how})` : ""}`,
      text: `Addon, ${typeof a?.exportedAt === "number" ? Sync.timeAgo(a.exportedAt) : formatDate(a)}` }));
  }
  // Code de jumelage sans données pour ce perso : on dit où on en est, au lieu de ne rien afficher.
  if (!entry.addonKey && state.addonStatus && state.addonStatus.kind !== "ok") {
    parts.push(el("span", { text: state.addonStatus.kind === "waiting" ? "Addon : en attente du PC" : "Addon : problème (voir Réglages, Addon WoW)" }));
  }
  if (state.lastSync) parts.push(el("span", { text: `vérifié ${Sync.timeAgo(state.lastSync / 1000)}` }));
  $("meta").replaceChildren(...parts.flatMap((p, i) => i ? [" · ", p] : [p]));

  renderSheet(c);
  renderInventory(c);
  renderProfessions(c);
  renderQuests(c);
  renderReputations(c);
  renderAchievements(c);
  renderGuild(entry, c);
  renderGuides(c);
}

/*
  Thème : "auto" (celui du système), "dark" ou "light".
  On pose data-theme sur <html> : le CSS (fin de style.css) redéfinit
  alors ses couleurs. Le choix reste sur cet appareil (localStorage), comme
  un réglage d'affichage : il n'a rien à faire dans les réglages partagés
  par QR code. Le petit script en haut d'index.html le réapplique au
  chargement, avant l'affichage.
  Les deux <meta name="theme-color"> (couleur de la barre du navigateur)
  suivent le système ; si l'on force un thème, on les aligne dessus.
*/
const THEME_KEY = "foreverCompanion:theme";
const THEME_COLORS = { dark: "#121110", light: "#efe8d8" };

function applyTheme(theme) {
  const root = document.documentElement;
  if (theme === "dark" || theme === "light") root.dataset.theme = theme;
  else delete root.dataset.theme;
  for (const meta of document.querySelectorAll('meta[name="theme-color"]')) {
    const own = meta.media.includes("light") ? "light" : "dark";
    meta.content = THEME_COLORS[root.dataset.theme ?? own];
  }
}

function setupThemeSelect() {
  const select = $("theme-select");
  let saved = "auto";
  try { saved = localStorage.getItem(THEME_KEY) ?? "auto"; } catch { /* navigation privée */ }
  select.value = saved;
  applyTheme(saved);
  // Le changement s'applique tout de suite (pas besoin d'« Enregistrer »).
  select.addEventListener("change", () => chooseTheme(select.value));
  setupThemeToggle();
}

// Applique un thème, le mémorise sur cet appareil et met à jour
// les deux commandes (liste des réglages et bouton de la barre du haut).
function chooseTheme(theme) {
  applyTheme(theme);
  $("theme-select").value = theme;
  try {
    if (theme === "auto") localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, theme);
  } catch { /* sans importance : le thème vaut pour cette visite */ }
  updateThemeButton();
}

/*
  Thème réellement affiché : le choix forcé s'il y en a un, sinon celui
  du système. matchMedia pose au navigateur la même question que le
  @media (prefers-color-scheme: light) du CSS.
*/
const systemLight = matchMedia("(prefers-color-scheme: light)");
function shownTheme() {
  return document.documentElement.dataset.theme ?? (systemLight.matches ? "light" : "dark");
}

// Bouton soleil / lune : un clic passe à l'autre thème que celui affiché.
function setupThemeToggle() {
  $("theme-btn").addEventListener("click", () => chooseTheme(shownTheme() === "dark" ? "light" : "dark"));
  // En mode « Comme le système », l'icône suit le système s'il change (passage jour / nuit).
  systemLight.addEventListener("change", updateThemeButton);
  updateThemeButton();
}

function updateThemeButton() {
  const btn = $("theme-btn");
  const dark = shownTheme() === "dark";
  btn.dataset.shows = dark ? "sun" : "moon";
  const label = dark ? "Passer en thème clair" : "Passer en thème sombre";
  btn.setAttribute("aria-label", label);
  btn.title = label;
}

// Vue de la zone de contenu ("empty", "pending", "full"), recopiée sur <body>
// pour la barre du haut (sur ordinateur, les onglets y sont, hors de #content).
function setView(view) {
  $("content").dataset.view = view;
  document.body.dataset.view = view;
}

/*
  Ordinateur (écran d'au moins 1000 px) : la barre des persos et les
  onglets montent dans la barre du haut, sur une seule ligne. On gagne
  toute la hauteur qu'ils prenaient sous la barre. Sur un écran plus
  étroit, ils retournent à leur place d'origine dans #content.
  Déplacer un élément du DOM (append / before) garde ses écouteurs
  d'événements : les clics sur les puces et les onglets marchent toujours.
*/
const WIDE = window.matchMedia("(min-width: 1000px)");
function placeTopNav() {
  const nav = $("topnav");
  const roster = $("roster"), tabs = document.querySelector(".tabs-bar");
  if (WIDE.matches) {
    nav.append(roster, tabs);
  } else {
    $("visit-bar").before(roster);
    document.querySelector(".swipe-hint").before(tabs);
  }
  document.body.classList.toggle("topnav-on", WIDE.matches);
}

/*
  Éléments qui n'existent qu'avec l'addon (sacs et or : Battle.net ne les
  fournit pas). Sans données de l'addon pour le perso affiché, on cache
  l'onglet Inventaire au lieu d'afficher une carte vide. L'or, la zone,
  l'expérience et les objectifs de quête ne s'affichent déjà que s'ils
  existent.
*/
function showAddonParts(hasAddon) {
  $("inventory").hidden = !hasAddon;
  document.querySelector('.tabs a[href="#inventory"]').hidden = !hasAddon;
  if (!hasAddon && currentTab === "inventory") showTab("sheet");
}

/*
  Barre des personnages : un bouton par perso (portrait, nom, niveau),
  puis « + Ajouter ». Elle défile horizontalement sur téléphone.
*/
function renderRoster(entries) {
  const chips = entries.map((e) => {
    const id = e.api?.identity ?? state.db?.characters?.[e.addonKey]?.identity ?? {};
    const active = e.key === state.selected && !visitEntry();
    const failed = Boolean(state.charErrors[e.slug]) && !e.api && !e.addonKey;
    const sub = id.level ? `Niv. ${id.level}${id.class ? ` · ${id.class}` : ""}` : failed ? "à vérifier" : "pas encore chargé";
    const initial = () => el("span", { class: "chip-avatar initial", text: (e.name[0] ?? "?").toUpperCase() });
    const avatar = e.api?.media?.avatar;
    return el("button", { type: "button", class: `chip${active ? " active" : ""}${failed ? " warn" : ""}`, "aria-pressed": String(active), "data-key": e.key },
      avatar ? remoteImg(avatar, { class: "chip-avatar", width: 32, height: 32 }, initial) : initial(),
      el("span", { class: "chip-text" }, el("span", { class: "chip-name", text: e.name }), el("span", { class: "chip-sub", text: sub })));
  });
  $("roster").replaceChildren(...chips,
    el("button", { type: "button", class: "chip chip-add", "data-add": "", "aria-label": "Ajouter un personnage" },
      el("span", { class: "chip-plus", "aria-hidden": "true", text: "+" }), el("span", { class: "chip-name", text: "Ajouter" })));
  /*
    Le perso actif doit être visible dans la barre : on la fait défiler
    horizontalement si besoin (getBoundingClientRect donne la position à
    l'écran). On ne touche pas au défilement vertical de la page.
  */
  const nav = $("roster");
  const active = nav.querySelector(".chip.active");
  if (active && !nav.closest("[hidden]")) {
    const n = nav.getBoundingClientRect(), a = active.getBoundingClientRect();
    if (a.right > n.right) nav.scrollLeft += a.right - n.right + 16;
    else if (a.left < n.left) nav.scrollLeft -= n.left - a.left + 16;
  }
}

/*
  Personnage suivi dont on n'a encore aucune donnée : chargement en cours,
  ou erreur (nom mal écrit, perso non autorisé...) avec de quoi corriger.
*/
function renderPending(entry) {
  const err = state.charErrors[entry.slug];
  $("meta").textContent = "";
  const actions = el("div", { class: "row-actions" });
  if (err) {
    actions.append(
      el("button", { type: "button", class: "btn btn-primary", "data-fix": entry.name, text: "Corriger le nom" }),
      el("button", { type: "button", class: "btn btn-ghost", "data-retry": entry.name, text: "Réessayer" }),
      el("button", { type: "button", class: "btn btn-ghost", "data-remove": entry.name, text: "Ne plus suivre" }));
  } else if (!syncing) {
    actions.append(el("button", { type: "button", class: "btn btn-primary", "data-retry": entry.name, text: "Charger ses infos" }));
  }
  fill("sheet", el("div", { class: "pending" },
    el("p", { class: "hero-name", text: entry.name }),
    err ? el("p", { class: "message error", text: err })
      : el("p", { class: "muted", text: syncing ? "Chargement des infos Battle.net…" : "Infos pas encore chargées." }),
    actions));
}

// Remplace le contenu d'une section
function fill(sectionId, ...nodes) {
  // filter retire null/false (éléments facultatifs), sinon ils s'afficheraient en texte "null".
  $(sectionId).querySelector(".card-body").replaceChildren(...nodes.flat().filter((n) => n != null && n !== false));
}

/*
  Petite pastille "● addon" en haut d'une section. La ligne du haut (meta)
  donne déjà la fraîcheur : on ne répète la source dans une carte que si
  le perso a des infos des DEUX sources (sinon c'est forcément la même).
*/
function sourceLine(key) {
  const s = currentSources[key];
  if (!s?.at) return null;
  const froms = new Set(Object.values(currentSources).map((x) => x?.from).filter(Boolean));
  if (froms.size < 2) return null;
  const label = s.from === "battlenet" ? "Battle.net" : "addon";
  return el("p", { class: `source ${s.from}`, text: label });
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
    id.guild?.name ? [el("dt", { text: "Guilde" }), el("dd", {}, guildLink(id.guild))] : null,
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

  /*
    Talents : petite icône, nom et rang ; la description s'affiche au survol
    (ou au toucher sur téléphone) grâce à addTip, comme pour les objets.
  */
  const treeDetails = trees.filter((tr) => asArray(tr.talents).length).map((tr) =>
    el("details", {},
      el("summary", { text: `${tr.name ?? "Arbre"} (${num(tr.points)} pts)` }),
      el("ul", { class: "list talent-list" }, asArray(tr.talents).map((raw) => {
        const ta = talentWithDetails(raw);
        const li = el("li", { class: "talent", tabindex: "0" },
          el("span", { class: "talent-name" },
            ta.icon ? remoteImg(ta.icon, { class: "talent-icon", width: 22, height: 22 }, () => el("span", { class: "talent-icon empty" }))
              : el("span", { class: "talent-icon empty" }),
            el("span", { text: ta.name ?? "?" })),
          el("span", { class: "qty", text: ta.maxRank ? `${num(ta.rank)}/${num(ta.maxRank)}` : `rang ${num(ta.rank)}` }));
        addTip(li, () => talentTipContent(ta), "below");
        return li;
      })),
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
    /*
      Le nom n'est pas répété ici : il est déjà dans la puce du perso (ou
      dans le bandeau de consultation d'un membre de guilde). On garde ce
      que la puce ne dit pas : titre, race, royaume. Le nom reste lu par
      les lecteurs d'écran (classe sr-only).
    */
    el("div", { class: "hero" }, avatar, el("div", {},
      el("p", { class: "hero-name sr-only", text: id.name ?? "Personnage" }),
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
    const text = anyApi() ? "Battle.net n'a pas fourni de rendu pour ce personnage." : "Le rendu du personnage arrive avec les infos Battle.net.";
    return el("div", { class: "pd-model" }, placeholder(text)(), ilvl);
  }
  const url = m[pick[0]];
  const img = remoteImg(url, { class: `pd-render ${pick[1]}`, alt: `Rendu de ${c.identity?.name ?? "personnage"}` },
    placeholder("Image du personnage non chargée (hors ligne ou serveur Blizzard injoignable)."));
  const box = el("div", { class: "pd-model" }, img, ilvl);
  /*
    Le placement du rendu (placeRender) compte en cqw / cqh, des unités
    relatives au "container" le plus proche. Si ce cadre n'était pas
    déclaré container (style.css pas encore à jour, en cache...), le
    navigateur se rabattait sur la fenêtre entière : le perso se
    centrait sur l'écran et non sur le cadre. On le déclare donc ici,
    directement sur l'élément, sans dépendre de la feuille de style.
  */
  box.style.containerType = "size";
  if (pick[1] === "raw") frameRender(img, url);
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
  - Le placement est exprimé en unités relatives au cadre (voir
    placeRender) : rotation du téléphone ou fenêtre redimensionnée, il
    reste juste sans rien recalculer.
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

/*
  Placement du rendu, en unités CSS relatives au cadre (cqw / cqh = 1 %
  de la largeur / hauteur du cadre .pd-model, déclaré "container" dans le
  CSS). Avant, on calculait des pixels à partir de la taille du cadre :
  si l'image arrivait pendant que le cadre n'avait pas encore de taille
  (appli en arrière-plan, fiche pas encore affichée...), le calcul était
  abandonné et le personnage restait petit jusqu'au rafraîchissement.
  Maintenant, seul le format de l'image est nécessaire ; c'est le
  navigateur qui recalcule tout seul quand le cadre change de taille.

  Le zoom : le personnage doit tenir dans 90 % de la largeur ET 84 % de la
  hauteur du cadre ; on prend la plus petite des deux largeurs d'image.
*/
function placeRender(img, r) {
  const nw = img.naturalWidth, nh = img.naturalHeight;
  if (!nw || !nh) return;
  const ratio = nw / nh;                                   // largeur / hauteur de l'image
  const fw = r.x1 - r.x0, fh = r.y1 - r.y0;                // taille du personnage (fractions de l'image)
  const xc = (r.x0 + r.x1) / 2, yc = (r.y0 + r.y1) / 2;    // centre du personnage
  // --w : largeur de l'image affichée (variable CSS réutilisée ci-dessous).
  img.style.setProperty("--w", `min(90cqw / ${fw.toFixed(4)}, 84cqh * ${(ratio / fh).toFixed(4)})`);
  Object.assign(img.style, {
    inset: "auto", objectFit: "fill",
    width: "var(--w)",
    height: `calc(var(--w) / ${ratio.toFixed(4)})`,
    left: `calc(50cqw - var(--w) * ${xc.toFixed(4)})`,
    top: `calc(46cqh - var(--w) * ${(yc / ratio).toFixed(4)})`,
  });
}

function frameRender(img, url) {
  let rect = state.renderBoxes?.[url] ?? null;
  const update = () => placeRender(img, rect ?? FALLBACK_BOX);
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
    column("left"), modelNode(c), column("right"), column("bottom"));
  // Chaque emplacement reçoit son infobulle ("dataset" lit les attributs data-*).
  for (const btn of doll.querySelectorAll(".pd-slot")) {
    addTip(btn, () => itemTipContent(btn.dataset.slot, bySlot.get(btn.dataset.slot)), btn.dataset.side === "bottom" ? "above" : btn.dataset.side === "left" ? "right" : "left");
  }
  return doll;
}

/* ======================================================================
   Infobulles (objets et talents)
   Une seule bulle pour toute la page, placée en "position: fixed" à côté
   de l'élément visé. Comportement :
   - souris : la bulle suit le survol ;
   - toucher (téléphone) : un toucher sur un objet ou un talent ouvre sa
     bulle ; un toucher n'importe où ailleurs la ferme, y compris sur le
     même élément ; un toucher sur un autre objet ou talent ferme la
     première bulle et ouvre la nouvelle ;
   - clavier : la bulle s'ouvre sur l'élément qui a le focus.
   Les écouteurs sont posés une seule fois sur document ("délégation
   d'événements") : closest(".has-tip") retrouve l'élément visé.
   ====================================================================== */

/*
  WeakMap : une table dont les clés sont des objets (ici des éléments HTML).
  Quand un élément disparaît de la page, son entrée est oubliée toute seule.
  Valeur : { content: fonction qui fabrique le contenu, side: côté préféré }.
*/
const tipTargets = new WeakMap();
let tipEl = null;      // la bulle (créée au premier usage)
let tipPinned = null;  // élément dont la bulle a été ouverte par un toucher ou un clic
let tipShownFor = null;
let tipShownAt = 0;    // moment de l'ouverture (ms)

function addTip(target, content, side = "below") {
  target.classList.add("has-tip");
  tipTargets.set(target, { content, side });
}

function showTip(target) {
  const entry = tipTargets.get(target);
  if (!entry) return;
  if (!tipEl) {
    tipEl = el("div", { class: "fc-tip", role: "tooltip", hidden: "" });
    document.body.append(tipEl);
  }
  tipEl.replaceChildren(...entry.content().flat(Infinity).filter(Boolean));
  tipEl.hidden = false;
  document.querySelectorAll(".has-tip.active").forEach((b) => b.classList.remove("active"));
  target.classList.add("active");
  tipShownFor = target;
  tipShownAt = Date.now();

  // Placement : du côté demandé, sinon de l'autre, et toujours dans l'écran.
  const r = target.getBoundingClientRect();
  const vw = document.documentElement.clientWidth, vh = window.innerHeight;
  const w = tipEl.offsetWidth, h = tipEl.offsetHeight, gap = 8, margin = 8;
  let x, y;
  const side = entry.side;
  if (side === "right" || side === "left") {
    const right = r.right + gap, left = r.left - gap - w;
    const fitsRight = right + w <= vw - margin, fitsLeft = left >= margin;
    if (side === "right" ? fitsRight || !fitsLeft : !fitsLeft && fitsRight) x = right; else x = left;
    y = r.top;
    // Ni à droite ni à gauche (petit écran) : en dessous de l'élément.
    if (!fitsRight && !fitsLeft) { x = r.left + r.width / 2 - w / 2; y = r.bottom + gap; if (y + h > vh - margin) y = r.top - gap - h; }
  } else {
    x = r.left;
    const below = r.bottom + gap, above = r.top - gap - h;
    y = side === "above" ? (above >= margin ? above : below) : (below + h <= vh - margin ? below : above);
  }
  tipEl.style.left = `${Math.round(Math.max(margin, Math.min(x, vw - w - margin)))}px`;
  tipEl.style.top = `${Math.round(Math.max(margin, Math.min(y, vh - h - margin)))}px`;
}

function hideTip() {
  if (tipEl) tipEl.hidden = true;
  tipPinned = null;
  tipShownFor = null;
  document.querySelectorAll(".has-tip.active").forEach((b) => b.classList.remove("active"));
}

function setupTips() {
  document.addEventListener("click", (e) => {
    const target = e.target.closest(".has-tip");
    // Un toucher ouvre ; le toucher suivant ferme, sauf s'il vise un autre élément.
    if (target && target !== tipPinned) {
      showTip(target);
      tipPinned = target;
    } else if (tipPinned || tipShownFor) {
      hideTip();
    }
  });
  // pointerType vaut "mouse", "touch" ou "pen" : le survol ne concerne que la souris.
  document.addEventListener("pointerover", (e) => {
    const target = e.target.closest?.(".has-tip");
    if (target && e.pointerType === "mouse" && !tipPinned && target !== tipShownFor) showTip(target);
  });
  document.addEventListener("pointerout", (e) => {
    const target = e.target.closest?.(".has-tip");
    // relatedTarget = l'élément vers lequel la souris part.
    if (target && e.pointerType === "mouse" && !tipPinned && !target.contains(e.relatedTarget)) hideTip();
  });
  document.addEventListener("focusin", (e) => {
    const target = e.target.closest?.(".has-tip");
    if (target && target.matches(":focus-visible")) showTip(target); // clavier seulement
  });
  document.addEventListener("focusout", (e) => {
    if (!tipPinned && tipShownFor && tipShownFor.contains(e.target)) hideTip();
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") hideTip(); });
  // Défilement, rotation, redimensionnement : la bulle serait mal placée.
  // On ignore les défilements juste après l'ouverture : toucher un élément
  // peut faire défiler la page de quelques pixels (focus), ce qui fermerait
  // aussitôt la bulle.
  window.addEventListener("scroll", () => { if (tipShownFor && Date.now() - tipShownAt > 400) hideTip(); }, { passive: true, capture: true });
  window.addEventListener("resize", hideTip);
}

// Couleur venue de l'API, acceptée seulement si c'est bien "#rrggbb".
const safeColor = (c) => (typeof c === "string" && /^#[0-9a-f]{6}$/i.test(c) ? `color:${c}` : null);
const tipLine = (cls, text, color) => (text ? el("p", { class: cls, text, style: safeColor(color) }) : null);
const tipRow = (left, right, cls = "tip-row") => (left || right ? el("p", { class: cls }, el("span", { text: left ?? "" }), el("span", { text: right ?? "" })) : null);

/*
  Talent enrichi : si la liste vient de l'addon (sans description ni
  icône), on reprend ces détails dans les données Battle.net, par nom.
*/
function talentWithDetails(ta) {
  if (ta?.description && ta?.icon) return ta;
  const fromApi = asArray(state.api?.talents?.trees).flatMap((tr) => asArray(tr.talents))
    .find((x) => x?.name && x.name === ta?.name);
  return fromApi ? { ...fromApi, ...withoutEmpty(ta) } : ta;
}
const withoutEmpty = (o) => Object.fromEntries(Object.entries(o ?? {}).filter(([, v]) => v != null && v !== ""));

function talentTipContent(ta) {
  const rank = ta.maxRank ? `Rang ${num(ta.rank)}/${num(ta.maxRank)}` : `Rang ${num(ta.rank)}`;
  return [
    el("p", { class: "tip-name tip-white", text: ta.name ?? "?" }),
    tipLine("tip-white", rank),
    tipRow(ta.cost, ta.range),
    tipRow(ta.castTime, ta.cooldown),
    ta.description ? el("p", { class: "tip-desc", text: ta.description })
      : el("p", { class: "muted small tip-gap", text: "Description disponible après une synchro Battle.net." }),
  ];
}

// Détails Battle.net d'un objet, même si l'équipement affiché vient de l'addon.
function itemTooltipData(item) {
  if (item?.tooltip && Object.keys(item.tooltip).length) return item.tooltip;
  return asArray(state.api?.equipment).find((x) => x?.id != null && x.id === item?.id)?.tooltip ?? null;
}

// Contenu de l'infobulle d'un objet, dans l'ordre de celle du jeu.
function itemTipContent(slot, item) {
  if (!item) return [el("p", { class: "tip-name", text: SLOT_LABELS[slot] ?? slot }), el("p", { class: "muted small", text: "Emplacement vide" })];
  const q = qualityOf(item);
  const t = itemTooltipData(item);
  if (!t) {
    return [
      el("p", { class: `tip-name q${q}`, text: nameOf(item) }),
      tipRow(SLOT_LABELS[slot] ?? slot, QUALITY_NAMES[q] ?? ""),
      item.itemLevel ? tipLine("tip-ilvl", `Niveau d'objet ${item.itemLevel}`) : null,
      asArray(item.enchants).map((e) => tipLine("tip-green", e)),
      el("p", { class: "muted small tip-gap", text: "Stats et description après une synchro Battle.net." }),
      item.id ? el("p", { class: "id", text: `#${item.id}` }) : null,
    ];
  }
  const set = t.set;
  return [
    el("p", { class: `tip-name q${q}`, text: nameOf(item) }),
    tipLine("tip-green", t.nameDescription),
    tipLine("tip-white", t.binding),
    tipLine("tip-white", t.unique),
    tipRow(t.slotName ?? SLOT_LABELS[slot], t.subclass),
    t.weapon ? tipRow(t.weapon.damage, t.weapon.speed) : null,
    t.weapon ? tipLine("tip-white", t.weapon.dps) : null,
    tipLine("tip-white", t.armor),
    asArray(t.stats).map((st) => el("p", { class: st.negated ? "tip-grey" : "tip-white", text: st.text, style: st.negated ? null : safeColor(st.color) })),
    asArray(item.enchants).map((e) => tipLine("tip-green", e)),
    tipLine("tip-white", t.durability),
    asArray(t.requirements).map((r) => tipLine("tip-white", r)),
    item.itemLevel ? tipLine("tip-ilvl", `Niveau d'objet ${item.itemLevel}`) : null,
    asArray(t.spells).map((sp) => tipLine("tip-green", sp.text, sp.color)),
    set ? [
      el("p", { class: "tip-set tip-gap", text: set.name ?? "Ensemble" }),
      asArray(set.items).map((x) => el("p", { class: x.equipped ? "tip-set-item on" : "tip-set-item", text: x.name ?? "?" })),
      asArray(set.effects).map((x) => el("p", { class: x.active ? "tip-green tip-gap-sm" : "tip-grey tip-gap-sm", text: x.text })),
    ] : null,
    t.description ? el("p", { class: "tip-flavor", text: `« ${t.description} »` }) : null,
    typeof t.sellPrice === "number" && t.sellPrice > 0 ? el("p", { class: "tip-white" }, "Prix de vente : ", formatMoney(t.sellPrice)) : null,
    item.id ? el("p", { class: "id", text: `#${item.id}` }) : null,
  ];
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
    !c.bags ? el("p", { class: "empty", text: "Sacs non exportés par l'addon pour ce personnage." }) : null,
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
  const playerLevel = c.identity?.level;
  const nodes = [sourceLine("quests")];
  if (c.completedQuests?.count) {
    nodes.push(el("p", { class: "muted small", text: `Quêtes terminées depuis le début : ${c.completedQuests.count}` }));
  }

  // 1) Journal actuel, regroupé par zone (en-tête du journal).
  if (!quests.length) nodes.push(el("p", { class: "empty", text: "Journal de quêtes vide ou non exporté." }));
  const groups = new Map();
  for (const q of quests) {
    const zone = q.zone ?? "Divers";
    if (!groups.has(zone)) groups.set(zone, []);
    groups.get(zone).push(q);
  }

  const badge = (s) => s === "complete" ? el("span", { class: "badge done", text: "terminée" })
    : s === "failed" ? el("span", { class: "badge failed", text: "échouée" })
    : el("span", { class: "badge progress", text: "en cours" });
  const lvl = (level) => level != null ? el("span", { class: `lvl ${levelClass(level, playerLevel)}`, text: `[${level}]` }) : null;

  if (quests.some((q) => q.stale)) {
    nodes.push(el("p", { class: "muted small", text: "Liste à jour (Battle.net). Les objectifs viennent du dernier export de l'addon et peuvent dater un peu." }));
  }
  for (const [zone, list] of groups) {
    nodes.push(el("h3", { text: zone }));
    for (const q of list) {
      const objectives = asArray(q.objectives);
      nodes.push(el("div", { class: "quest" },
        el("div", { class: "quest-head" }, lvl(q.level),
          questLink(q.title), // lien vers Wowhead (guides.js)
          badge(q.state)),
        objectives.length ? el("ul", { class: "objectives" }, objectives.map((o) =>
          el("li", { class: o.done ? "ok" : null, text: o.text ?? "" }))) : null,
      ));
    }
  }

  // 2) Progression : quêtes rendues et repérées, zone par zone, grâce au
  //    carnet de quêtes de l'addon (commun à tous les persos du compte).
  nodes.push(...renderQuestProgress(c, lvl));
  fill("quests", nodes);
}

// "Grunt Zog, La Croisée (52.4, 30.1)" : où trouver le donneur d'une quête.
function placeText(p) {
  if (!p) return "";
  const where = [p.subZone || p.zone, p.x != null && p.y != null ? `(${p.x}, ${p.y})` : null].filter(Boolean).join(" ");
  return [p.npc, where].filter(Boolean).join(", ");
}

const MAX_DONE_SHOWN = 40; // au-delà, la liste d'une zone se replie sur "et N autres"

function renderQuestProgress(c, lvl) {
  const book = state.db?.questBook;
  const progress = Sync.questProgress(c, book);
  const nodes = [el("h3", { text: "Progression par zone" })];
  if (!progress.length) {
    nodes.push(el("p", { class: "empty", text: "Rien encore : la liste des quêtes terminées arrive avec l'addon ou Battle.net (niveau 10 et plus)." }));
    return nodes;
  }
  if (!book || !Object.keys(book).length) {
    nodes.push(el("p", { class: "muted small", text: "Le carnet de quêtes se remplit en jeu, avec l'addon : chaque quête prise ou rendue y est notée avec son PNJ et sa zone." }));
  }

  // Les 5 dernières quêtes rendues : "où j'en suis" en un coup d'œil.
  const recent = Sync.recentTurnIns(progress);
  if (recent.length) {
    nodes.push(el("p", { class: "muted small", text: "Dernières quêtes rendues :" }));
    nodes.push(el("ul", { class: "list" }, recent.map((q) =>
      el("li", {}, el("span", { text: `${q.title} (${q.zone})` }), el("span", { class: "qty", text: Sync.timeAgo(q.turnedIn) })))));
  }

  const here = c.identity?.zone?.zone;
  for (const z of progress) {
    const counts = [`${z.done.length} faite${z.done.length > 1 ? "s" : ""}`];
    if (z.todo.length) counts.push(`${z.todo.length} à faire`);
    const body = [];
    if (z.todo.length) {
      body.push(el("p", { class: "muted small", text: "Repérées (par ce perso ou un autre du compte), pas encore faites :" }));
      for (const q of z.todo) {
        body.push(el("div", { class: "quest" },
          el("div", { class: "quest-head" }, lvl(q.level), questLink(q.title)),
          q.start ? el("p", { class: "muted small", text: `Donneur : ${placeText(q.start)}` }) : null));
      }
    }
    if (z.done.length) {
      const shown = z.done.slice(0, MAX_DONE_SHOWN);
      body.push(el("ul", { class: "objectives quest-done" }, shown.map((q) =>
        el("li", { text: q.turnedIn ? `${q.title} (${Sync.timeAgo(q.turnedIn)})` : q.title }))));
      if (z.done.length > shown.length) body.push(el("p", { class: "muted small", text: `et ${z.done.length - shown.length} autres` }));
    }
    // La zone où se trouve le perso est dépliée d'office.
    nodes.push(el("details", z.zone === here ? { open: "" } : {},
      el("summary", { text: `${z.zone} : ${counts.join(", ")}` }), ...body));
  }
  return nodes;
}

// Réputations (Battle.net uniquement), de la plus avancée à la moins avancée.
function renderReputations(c) {
  const reps = asArray(c.reputations);
  if (!reps.length) {
    return fill("reputations", el("p", { class: "empty", text: anyApi() ? "Aucune réputation renvoyée par Battle.net." : "Disponible avec les infos Battle.net (suivez ce perso avec « + Ajouter »)." }));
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
    return fill("achievements", el("p", { class: "empty", text: anyApi() ? "Aucun haut fait renvoyé par Battle.net." : "Disponible avec les infos Battle.net (suivez ce perso avec « + Ajouter »)." }));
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
   Mise à jour des infos (synchronisation avec le relais)
   ====================================================================== */

const AUTO_SYNC_MIN_INTERVAL = 5 * 60 * 1000; // pas plus d'une mise à jour auto toutes les 5 min
let syncing = false;

function renderSyncStatus() {
  const settings = Sync.loadSettings();
  const btn = $("sync-btn");
  btn.disabled = syncing;
  // On ne change que le texte : l'icône (un <svg>) reste en place et tourne pendant la mise à jour.
  btn.querySelector(".btn-label").textContent = syncing ? "Mise à jour…" : "Mettre à jour";
  btn.classList.toggle("is-syncing", syncing);
  btn.hidden = !Sync.isConfigured(settings);
  $("privacy-note").textContent = Sync.isConfigured(settings)
    ? "Infos mémorisées sur cet appareil. Elles passent uniquement par votre relais."
    : "Infos lues sur cet appareil : rien n'est envoyé sur Internet.";
}

// Nom tel qu'enregistré dans les réglages, à partir de son slug.
const nameForSlug = (slug) => Sync.loadSettings().characters.find((n) => Sync.characterSlug(n) === slug) ?? slug;

/*
  Récupère le fichier de l'addon et les données Battle.net de chaque
  personnage suivi, puis met à jour l'affichage.
  - auto  : mise à jour déclenchée toute seule (ouverture de l'appli) :
            on reste discret si tout va bien ;
  - fresh : ignore le cache de 10 min du relais (bouton « Mettre à jour ») ;
  - names : ne met à jour que ces personnages (et pas le fichier de l'addon).
  L'absence de fichier de l'addon (pas de WoW ou pas de script sur le PC)
  est normale : ce n'est jamais présenté comme une erreur.
*/
async function syncNow({ auto = false, fresh = false, names = null, announceAddon = false } = {}) {
  const settings = Sync.loadSettings();
  if (!Sync.isConfigured(settings)) {
    if (!auto) openSettings();
    return;
  }
  if (syncing) return;
  if (!navigator.onLine) {
    if (!auto) showMessage("Hors ligne : affichage des dernières infos mémorisées.", true);
    return;
  }
  syncing = true;
  render();
  let problems = [], ok = false;
  try {
    const result = await Sync.syncAll(settings, { fresh, names: names ?? settings.characters, withAddon: !names });
    if (result.addon) {
      try {
        loadText(result.addon.text, "relais", { quiet: true, uploadedAt: result.addon.uploadedAt });
      } catch (err) {
        problems.push(`Fichier de l'addon illisible : ${err.message}`);
      }
    } else if (result.addonError && result.addonError.status !== 404 && !settings.pairCode) {
      // 404 = le PC n'a encore rien envoyé : normal sans le script PC, on ne dit rien.
      problems.push(`Fichier de l'addon : ${result.addonError.message}`);
    }
    // Avec un code de jumelage, on garde toujours un état visible (barre du haut, réglages).
    if (settings.pairCode && !result.addonSkipped) {
      state.addonStatus = addonStatusFrom(result.addon, result.addonError);
      if (state.addonStatus.kind !== "ok" && state.addonStatus.kind !== "waiting") problems.push(state.addonStatus.text);
    } else if (!Sync.hasAddonLink(settings)) {
      state.addonStatus = null;
    }
    for (const [slug, data] of Object.entries(result.api)) {
      state.apiByChar[slug] = data;
      rememberIcons(data.equipment);
      delete state.charErrors[slug];
    }
    for (const [slug, err] of Object.entries(result.apiErrors)) {
      state.charErrors[slug] = err.message;
      problems.push(`${nameForSlug(slug)} : ${err.message}`);
    }
    ok = Boolean(result.addon) || Object.keys(result.api).length > 0;
    if (ok) state.lastSync = Date.now();
    save();
  } finally {
    syncing = false;
    render();
  }
  if (problems.length && (!auto || !ok)) showMessage(problems.join(" "), true);
  // Code de jumelage tout juste enregistré : on dit toujours ce qu'il en est, même si tout va bien.
  else if (announceAddon && state.addonStatus) showMessage(state.addonStatus.text, state.addonStatus.kind !== "ok" && state.addonStatus.kind !== "waiting");
  else if (!auto && ok) showMessage("Infos à jour.");
}

/* ======================================================================
   Ajout d'un personnage, avec aide pour les accents
   Utilisé à trois endroits : l'accueil, les réglages et le bouton « + ».
   ====================================================================== */

// Lettres accentuées proposées sous le champ (difficiles à taper sur un clavier de PC).
const ACCENTS = ["é", "è", "ê", "ë", "à", "â", "ä", "î", "ï", "ô", "ö", "û", "ü", "ç", "ñ"];

// Insère du texte à la position du curseur dans un champ.
function insertAtCursor(input, text) {
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? input.value.length;
  input.setRangeText(text, start, end, "end");
  input.focus();
}

/*
  Onglets en pages, sur tous les écrans.
  On n'affiche qu'une carte à la fois, sur téléphone comme sur ordinateur :
  plus besoin de faire défiler toute la page pour trouver une section.
  - Toucher ou cliquer un onglet ouvre sa carte.
  - Sur téléphone : glisser le doigt vers la gauche ou la droite passe à
    l'onglet suivant ou précédent.
  - Sur ordinateur : les flèches ‹ › de la bande des onglets, ou les
    touches ← et → du clavier, font la même chose.

  PHONE ("téléphone" = écran étroit ET doigt) ne sert plus qu'à l'indice
  « Glissez... ». matchMedia teste une media query CSS depuis JS.

  On écoute les événements "touch" (doigt) et non "pointer" : la souris
  n'en produit jamais, le glissement ne peut donc pas se déclencher à la
  souris (sur ordinateur, ce sont les flèches et le clavier).
*/
const PHONE = window.matchMedia("(max-width: 719px) and (pointer: coarse)");
let currentTab = "sheet";
// Onglets visibles seulement (Inventaire est caché sans données de l'addon).
const tabLinks = () => [...document.querySelectorAll(".tabs a")].filter((a) => !a.hidden);
const tabIds = () => tabLinks().map((a) => a.hash.slice(1));
const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/*
  Affiche l'onglet "id". direction : +1 si l'on va vers la droite (onglet
  suivant), -1 vers la gauche, 0 sans animation.
*/
function showTab(id, direction = 0) {
  currentTab = id;
  for (const a of tabLinks()) {
    const on = a.hash === `#${id}`;
    a.classList.toggle("is-active", on);
    if (on) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
  }
  for (const tid of tabIds()) $(tid)?.classList.toggle("is-active", tid === id);

  // Flèches ‹ › : grisées au premier et au dernier onglet.
  const ids = tabIds(), i = ids.indexOf(id);
  const prev = $("tab-prev"), next = $("tab-next");
  if (prev) prev.disabled = i <= 0;
  if (next) next.disabled = i === -1 || i >= ids.length - 1;

  // L'onglet actif reste visible dans la bande des onglets (qui défile).
  const active = tabLinks().find((a) => a.hash === `#${id}`);
  const nav = active?.parentElement;
  if (nav && nav.scrollWidth > nav.clientWidth) {
    nav.scrollTo({ left: active.offsetLeft - (nav.clientWidth - active.offsetWidth) / 2, behavior: reducedMotion() ? "auto" : "smooth" });
  }

  // Si l'on était descendu dans la carte précédente, on remonte au début de la nouvelle.
  const card = $(id);
  if (!card) return;
  const bar = document.querySelector(".tabs-bar").getBoundingClientRect().bottom;
  const top = card.getBoundingClientRect().top;
  if (top < bar) window.scrollBy(0, top - bar - 4);

  // Petite entrée glissée depuis le côté d'où l'on vient (Web Animations API).
  if (direction && !reducedMotion()) {
    card.animate([
      { transform: `translateX(${direction * 40}px)`, opacity: 0 },
      { transform: "none", opacity: 1 },
    ], { duration: 180, easing: "ease-out" });
  }
}

// Passe à l'onglet voisin : step = +1 (suivant) ou -1 (précédent).
function stepTab(step) {
  const ids = tabIds(), i = ids.indexOf(currentTab) + step;
  if (i < 0 || i >= ids.length) return false;
  showTab(ids[i], step);
  return true;
}

function setupSwipeTabs() {
  const content = $("content");
  const grid = content.querySelector(".grid");

  /*
    L'indice « Glissez... » disparaît dès le premier glissement réussi.
    localStorage peut être indisponible (navigation privée) : try/catch.
  */
  const SWIPED_KEY = "foreverCompanion:swiped";
  try { if (localStorage.getItem(SWIPED_KEY)) content.classList.add("swiped"); } catch { /* sans importance */ }

  content.classList.add("paged");
  showTab(currentTab);

  // Toucher ou cliquer un onglet : on ouvre la carte au lieu de sauter dans la page.
  document.querySelector(".tabs").addEventListener("click", (e) => {
    const a = e.target.closest("a");
    if (!a) return;
    e.preventDefault();
    const ids = tabIds();
    const to = a.hash.slice(1);
    showTab(to, Math.sign(ids.indexOf(to) - ids.indexOf(currentTab)));
  });

  // Flèches ‹ › autour des onglets (ordinateur surtout).
  $("tab-prev")?.addEventListener("click", () => stepTab(-1));
  $("tab-next")?.addEventListener("click", () => stepTab(1));

  /*
    Clavier : ← et → changent d'onglet. Pas pendant une saisie (le curseur
    doit pouvoir bouger dans le champ), ni quand une fenêtre (réglages...)
    est ouverte, ni avec Ctrl / Alt / Cmd (raccourcis du navigateur).
  */
  document.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
    if (content.hidden || content.dataset.view !== "full") return;
    if (e.target.closest?.("input, textarea, select, [contenteditable]")) return;
    if (document.querySelector("dialog[open]")) return;
    if (stepTab(e.key === "ArrowRight" ? 1 : -1)) e.preventDefault();
  });

  /*
    Glissement du doigt. On suit le doigt (la carte bouge avec lui), puis
    au lâcher : si le doigt a parcouru plus de 25 % de la largeur, ou est
    parti vite, on change d'onglet ; sinon la carte revient en place.
    - Si le doigt part plutôt à la verticale, c'est un défilement normal
      de la page : on ne fait rien (le CSS "touch-action: pan-y" laisse
      ce défilement vertical au navigateur).
    - Un glissement qui commence dans un champ de saisie, ou dans un
      élément qui défile lui-même de côté, lui est laissé.
  */
  let start = null;
  const card = () => $(currentTab);

  const scrollsSideways = (node) => {
    for (let n = node; n && n !== grid; n = n.parentElement) {
      const ox = getComputedStyle(n).overflowX;
      if ((ox === "auto" || ox === "scroll") && n.scrollWidth > n.clientWidth) return true;
    }
    return false;
  };

  grid.addEventListener("touchstart", (e) => {
    start = null;
    if (!content.classList.contains("paged") || e.touches.length !== 1) return;
    if (e.target.closest("input, textarea, select") || scrollsSideways(e.target)) return;
    const t = e.touches[0];
    start = { x: t.clientX, y: t.clientY, time: e.timeStamp, dir: null };
  }, { passive: true });

  grid.addEventListener("touchmove", (e) => {
    if (!start) return;
    const t = e.touches[0];
    const dx = t.clientX - start.x, dy = t.clientY - start.y;
    // On attend 10 px pour savoir si le geste est horizontal ou vertical.
    if (!start.dir) {
      if (Math.hypot(dx, dy) < 10) return;
      start.dir = Math.abs(dx) > Math.abs(dy) * 1.2 ? "x" : "y";
      if (start.dir === "y") { start = null; return; }
    }
    // Au premier ou au dernier onglet, la carte résiste (elle bouge moins).
    const ids = tabIds(), i = ids.indexOf(currentTab);
    const edge = (dx > 0 && i === 0) || (dx < 0 && i === ids.length - 1);
    card().style.transform = `translateX(${edge ? dx / 4 : dx}px)`;
    start.dx = dx;
  }, { passive: true });

  const end = (e) => {
    if (!start?.dir) { start = null; return; }
    const { dx = 0, time } = start;
    start = null;
    const c = card();
    const ids = tabIds(), i = ids.indexOf(currentTab);
    const fast = Math.abs(dx) / Math.max(1, e.timeStamp - time) > 0.5; // px par ms
    const go = Math.abs(dx) > grid.clientWidth * 0.25 || (fast && Math.abs(dx) > 30);
    const next = dx < 0 ? i + 1 : i - 1;
    c.style.transform = "";
    if (!go || next < 0 || next >= ids.length) {
      if (dx && !reducedMotion()) c.animate([{ transform: `translateX(${dx / (go ? 4 : 1)}px)` }, { transform: "none" }], { duration: 180, easing: "ease-out" });
      return;
    }
    showTab(ids[next], dx < 0 ? 1 : -1);
    content.classList.add("swiped");
    try { localStorage.setItem(SWIPED_KEY, "1"); } catch { /* sans importance */ }
  };
  grid.addEventListener("touchend", end);
  grid.addEventListener("touchcancel", end);
}

/*
  Noms que l'on peut proposer : ceux connus du relais (route
  /api/characters), ceux du fichier de l'addon et ceux déjà suivis.
  Le résultat est gardé (cache) pour chaque adresse de relais + jeton.
*/
const knownCache = new Map();
function knownNames(settings) {
  const cacheKey = `${settings.relayUrl}|${settings.token}`;
  if (!knownCache.has(cacheKey)) {
    knownCache.set(cacheKey, settings.relayUrl ? Sync.fetchKnownCharacters(settings) : Promise.resolve([]));
  }
  return knownCache.get(cacheKey).then((fromRelay) => [
    ...fromRelay,
    ...Object.entries(state.db?.characters ?? {}).map(([k, c]) => c?.identity?.name ?? k.split("-")[0]),
  ]);
}

/*
  Crée le bloc "ajouter un personnage".
  - getSettings() : réglages à utiliser (ceux du formulaire en cours d'édition) ;
  - getFollowed() : noms déjà suivis (pour ne pas les reproposer) ;
  - onAdd(nom, données Battle.net ou null) : appelé une fois le perso trouvé.
  Le nom est vérifié auprès de Battle.net avant l'ajout : c'est le nom
  renvoyé par Battle.net (avec ses vrais accents) qui est enregistré.
*/
function characterPicker({ getSettings, getFollowed = () => [], onAdd, initial = "" }) {
  const input = el("input", {
    type: "text", class: "picker-input", placeholder: "Nom du perso, ex. Brêle Étendard",
    autocomplete: "off", autocapitalize: "words", spellcheck: "false", enterkeyhint: "go", "aria-label": "Nom du personnage",
  });
  input.value = initial;
  const addBtn = el("button", { type: "button", class: "btn btn-primary", text: "Ajouter" });
  // Propositions sous le champ : vide tant qu'on n'a rien tapé (voir refresh).
  const known = el("div", { class: "picker-matches", role: "listbox", "aria-label": "Persos correspondants" });
  const status = el("div", { class: "picker-status", role: "status" });
  const accents = el("div", { class: "accent-bar" },
    el("span", { class: "muted small", text: "Accents :" }),
    ACCENTS.map((ch) => el("button", { type: "button", class: "accent", "data-ch": ch, tabindex: "-1", "aria-label": `Insérer ${ch}`, text: ch })));

  // pointerdown + preventDefault : le champ garde le focus, le clavier du téléphone reste ouvert.
  accents.addEventListener("pointerdown", (e) => { if (e.target.closest(".accent")) e.preventDefault(); });
  accents.addEventListener("click", (e) => {
    const b = e.target.closest(".accent");
    if (b) { insertAtCursor(input, b.dataset.ch); refresh(); }
  });

  const isFollowed = (name) => getFollowed().some((n) => Sync.characterSlug(n) === Sync.characterSlug(name));
  const nameChip = (name) => el("button", { type: "button", class: "name-chip", "data-name": name, text: name });

  // Une suggestion ou un nom connu touché : on l'ajoute directement.
  const onChip = (e) => {
    const b = e.target.closest(".name-chip");
    if (b) tryAdd(b.dataset.name);
  };
  known.addEventListener("click", onChip);
  status.addEventListener("click", (e) => {
    onChip(e);
    const force = e.target.closest("[data-force]");
    if (force) finish(force.dataset.force, null);
  });

  function finish(name, data) {
    input.value = "";
    status.replaceChildren(el("p", { class: "ok", text: `Ajouté : ${name}${data?.identity?.level ? `, niveau ${data.identity.level}` : ""}${data?.identity?.class ? ` ${data.identity.class}` : ""}.` }));
    onAdd(name, data);
    refresh();
  }

  async function tryAdd(rawName) {
    const name = String(rawName ?? "").normalize("NFC").trim().replace(/\s+/g, " ");
    const settings = getSettings();
    if (!name) return status.replaceChildren(el("p", { class: "bad", text: "Tapez le nom du personnage." }));
    if (isFollowed(name)) return status.replaceChildren(el("p", { class: "ok", text: `${name} est déjà dans la liste.` }));
    if (!settings.relayUrl) return status.replaceChildren(el("p", { class: "bad", text: "Indiquez d'abord l'adresse du relais." }));
    addBtn.disabled = true;
    status.replaceChildren(el("p", { class: "muted", text: `Recherche de « ${name} » sur Battle.net…` }));
    try {
      const data = await Sync.fetchCharacter(settings, name);
      finish(Sync.fullCharacterName(name, data.identity?.name), data);
    } catch (err) {
      const suggestions = Sync.suggestNames(name, (await knownNames(settings)).filter((n) => !isFollowed(n)));
      const notFound = err.status === 404;
      /*
        replaceChildren() écrit en toutes lettres "null" pour une valeur
        null : on ne garde donc que les éléments réellement créés (filter).
      */
      status.replaceChildren(...[
        el("p", { class: "bad", text: notFound ? `« ${name} » est introuvable sur Battle.net.` : err.message }),
        suggestions.length ? el("p", { class: "suggest" }, el("span", { text: "Vouliez-vous dire : " }), suggestions.map(nameChip)) : null,
        notFound ? el("p", { class: "muted small", text: "Vérifiez les accents : pour Battle.net, ê (circonflexe) et ë (tréma) sont des lettres différentes. Les majuscules, elles, n'ont pas d'importance. Le perso doit aussi être niveau 10 ou plus, et Battle.net ne le connaît que 20 à 40 min après sa première déconnexion." }) : null,
        // Nom sûr mais perso trop récent, ou relais momentanément injoignable : on peut l'ajouter quand même.
        err.status !== 403 && err.status !== 401 ? el("button", { type: "button", class: "link", "data-force": name, text: "Ajouter quand même" }) : null,
      ].filter(Boolean));
    } finally {
      addBtn.disabled = false;
    }
  }

  /*
    Autocomplétion : rien d'affiché d'office ; dès qu'on tape, les 5
    premiers persos connus qui correspondent (Sync.matchNames), un toucher
    suffit pour les ajouter. "Persos connus" = tous ceux que le relais a
    déjà trouvés sur Battle.net (Battle.net ne fournit pas la liste de
    tous les persos d'un royaume), plus ceux du fichier de l'addon.
    "turn" ignore une réponse arrivée après une frappe plus récente.
  */
  let turn = 0;
  async function refresh() {
    const typed = input.value;
    const mine = ++turn;
    if (!typed.trim()) return known.replaceChildren();
    const names = (await knownNames(getSettings())).filter((n) => !isFollowed(n));
    if (mine !== turn) return;
    const matches = Sync.matchNames(typed, names, 5);
    known.replaceChildren(...matches.map((n) => el("button", {
      type: "button", class: "name-chip match", role: "option", "data-name": n, text: n,
    })));
  }
  input.addEventListener("input", refresh);

  addBtn.addEventListener("click", () => tryAdd(input.value));
  input.addEventListener("keydown", (e) => {
    // Entrée ajoute le perso (et n'envoie pas le formulaire des réglages).
    if (e.key === "Enter") { e.preventDefault(); tryAdd(input.value); }
  });
  refresh();
  return {
    node: el("div", { class: "picker" }, el("div", { class: "picker-row" }, input, addBtn), known, accents, status),
    refresh,
    focus: () => input.focus(),
    tryAdd,
  };
}

// Liste des persos suivis, avec un bouton « Retirer » (réglages et accueil).
function renderFollowedList(ul, names, onRemove) {
  ul.replaceChildren(...(names.length ? names.map((n) => el("li", {},
    el("span", { text: n }),
    el("button", { type: "button", class: "link", "data-remove-name": n, "aria-label": `Retirer ${n}`, text: "Retirer" })))
    : [el("li", { class: "empty", text: "Aucun personnage suivi pour l'instant." })]));
  ul.onclick = (e) => {
    const b = e.target.closest("[data-remove-name]");
    if (b) onRemove(b.dataset.removeName);
  };
}

/*
  Vérifie le relais et affiche le résultat en langage clair, ligne par
  ligne (✓ ok, ✗ problème, i information). Renvoie vrai si on peut
  continuer (relais joignable et lecture possible).
*/
async function checkConnection(settings, out) {
  const line = (kind, text) => el("li", { class: kind, text });
  if (!settings.relayUrl) {
    out.replaceChildren(line("bad", "Indiquez l'adresse du relais."));
    return false;
  }
  out.replaceChildren(line("muted", "Vérification…"));
  try {
    const h = await Sync.checkRelay(settings);
    const lines = [line("ok", "Relais joignable")];
    lines.push(h.battlenet ? line("ok", "Clé Battle.net présente sur le relais")
      : line("bad", "Clé Battle.net absente : ajoutez BNET_CLIENT_ID et BNET_CLIENT_SECRET sur Cloudflare"));
    if (h.publicRead) lines.push(line("ok", "Relais public : tous les persos sont consultables"));
    if (h.authenticated) lines.push(line("ok", "Code d'accès du PC accepté : sacs et or envoyés par le PC"));
    else if (settings.token) lines.push(line("bad", "Code d'accès du PC refusé"));
    if (h.authenticated && !h.kv) lines.push(line("info", "Stockage KV absent sur le relais : pas de fichier de l'addon"));
    if (settings.pairCode) lines.push(await checkPairing(settings));
    out.replaceChildren(...lines);
    return Boolean(h.battlenet);
  } catch (err) {
    out.replaceChildren(line("bad", err.message));
    return false;
  }
}

/*
  Vérifie le code de jumelage : le PC a-t-il déjà envoyé quelque chose
  avec ce code ? Renvoie une ligne pour la liste de vérification.
*/
async function checkPairing(settings) {
  let status;
  try {
    const { uploadedAt } = await Sync.fetchAddon(settings);
    status = addonStatusFrom({ uploadedAt }, null);
  } catch (err) {
    status = addonStatusFrom(null, err);
  }
  return statusLine(status);
}

const statusLine = (st) => el("li", { class: { ok: "ok", waiting: "info" }[st.kind] ?? "bad", text: st.text });

/*
  Traduit le résultat d'une demande du fichier de l'addon en phrase claire.
  - reçu      : "ok", avec la date d'envoi par le PC ;
  - 404 "Route inconnue" : le relais n'a pas encore la version avec le jumelage ;
  - autre 404 : le code est bon mais le PC n'a encore rien envoyé avec lui ;
  - le reste  : erreur (réseau, code refusé...).
*/
function addonStatusFrom(addon, err) {
  if (addon) {
    return { kind: "ok", at: addon.uploadedAt, text: `Addon relié : données reçues du PC ${Sync.timeAgo(addon.uploadedAt)}.` };
  }
  if (err?.status === 404 && /route inconnue/i.test(err.message)) {
    return { kind: "outdated", text: "Le relais n'est pas encore à jour : il ne connaît pas le code de jumelage. Poussez les derniers changements sur GitHub (le relais est republié tout seul), puis réessayez." };
  }
  if (err?.status === 404) {
    return { kind: "waiting", text: "Code enregistré, mais rien reçu du PC pour ce code. Vérifiez que le programme du PC tourne (installateur), puis tapez /reload en jeu. Les sacs et l'or apparaîtront ensuite tout seuls." };
  }
  return { kind: "error", text: `Addon : ${err?.message ?? "erreur inconnue"}` };
}

// Bouton « Afficher » à côté d'un code d'accès.
function setupRevealButtons() {
  document.addEventListener("click", (e) => {
    const b = e.target.closest("[data-reveal]");
    if (!b) return;
    const input = $(b.dataset.reveal);
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    b.textContent = show ? "Masquer" : "Afficher";
  });
}

/* ======================================================================
   Accueil guidé (premier lancement)
   ====================================================================== */

const wizard = { relayUrl: "", token: "", characters: [], apis: {}, picker: null };

function showStep(name) {
  // Accueil rapide (relais par défaut) : l'étape des persos sert d'accueil.
  if (name === "start" && Sync.defaultRelayUrl()) {
    wizard.relayUrl = Sync.defaultRelayUrl();
    wizard.token = "";
    name = "chars";
  }
  const quick = name === "chars" && wizard.relayUrl === Sync.defaultRelayUrl() && Boolean(Sync.defaultRelayUrl());
  $("quick-intro").hidden = !quick;
  $("quick-more").hidden = !quick;
  $("chars-intro").hidden = quick;
  $("chars-back").hidden = quick;
  $("welcome-done").textContent = quick ? "Voir mes personnages" : "Terminer";
  $("welcome").querySelector('[data-step="chars"]').classList.toggle("quick", quick);
  for (const step of $("welcome").querySelectorAll("[data-step]")) step.hidden = step.dataset.step !== name;
  const current = $("welcome").querySelector(`[data-step="${name}"]`);
  window.scrollTo(0, 0);
  // Sur ordinateur, on place le curseur dans le premier champ (sur téléphone, cela ouvrirait le clavier tout de suite).
  if (matchMedia("(pointer: fine)").matches) current?.querySelector("input")?.focus();
  if (name === "chars") renderWizardChars();
}

function renderWizardChars() {
  renderFollowedList($("welcome-chars"), wizard.characters, (n) => {
    wizard.characters = wizard.characters.filter((x) => x !== n);
    renderWizardChars();
  });
  $("welcome-done").disabled = !wizard.characters.length;
  if (!wizard.picker) {
    wizard.picker = characterPicker({
      getSettings: () => ({ relayUrl: wizard.relayUrl, token: wizard.token, characters: wizard.characters }),
      getFollowed: () => wizard.characters,
      onAdd: (name, data) => {
        wizard.characters.push(name);
        if (data) wizard.apis[Sync.characterSlug(name)] = data;
        renderWizardChars();
      },
    });
    $("welcome-picker").replaceChildren(wizard.picker.node);
  }
  wizard.picker.refresh();
}

// Enregistre des réglages complets puis lance une première mise à jour.
function applySettings(settings, apis = {}) {
  const saved = Sync.saveSettings(settings);
  Object.assign(state.apiByChar, apis);
  pruneApi();
  if (saved.characters[0]) state.selected = API_KEY_PREFIX + Sync.characterSlug(saved.characters[0]);
  state.lastSync = null;
  save();
  render();
  syncNow({ auto: true });
}

function setupWelcome() {
  /*
    Avec un relais par défaut (config.js), comme une appli publique : un
    seul choix principal, « Voir mes personnages », qui mène droit au nom
    du perso. Le réglage d'un autre relais reste possible.
  */
  const defaultRelay = Sync.defaultRelayUrl();
  $("choice-public").hidden = !defaultRelay;
  if (defaultRelay) {
    $("choice-relay").querySelector("strong").textContent = "J'utilise mon propre relais";
    $("choice-relay").querySelector("span").textContent = "Pour les utilisateurs avancés qui ont déployé leur relais Cloudflare.";
  }
  $("welcome").addEventListener("click", (e) => {
    const go = e.target.closest("[data-go]");
    if (!go) return;
    // « Voir mes personnages » : relais par défaut, pas d'étape 1.
    if (go.id === "choice-public") {
      wizard.relayUrl = defaultRelay;
      wizard.token = "";
    }
    // « Retour » depuis les persos : vers l'accueil, ou vers l'étape du relais.
    if (go.id === "choice-public") $("chars-back").dataset.go = "start";
    if (go.dataset.go === "relay") {
      $("chars-back").dataset.go = "relay";
      wizard.relayUrl = "";
    }
    $("chars-step-count").hidden = go.id === "choice-public" || (go.dataset.go === "chars" && wizard.relayUrl === defaultRelay);
    showStep(go.dataset.go);
  });

  $("welcome-link-ok").addEventListener("click", () => {
    const setup = Sync.parseSetupLink($("welcome-link").value);
    if (!setup) {
      $("welcome-link-status").textContent = "Ce lien n'est pas un lien de configuration. Il doit contenir « #fc-setup? ».";
      $("welcome-link-status").className = "status bad";
      return;
    }
    applySettings({ ...setup, auto: true });
    showMessage("Appli configurée. Chargement de vos persos…");
  });

  $("welcome-relay-ok").addEventListener("click", async () => {
    wizard.relayUrl = Sync.normalizeRelayUrl($("welcome-relay").value);
    wizard.token = "";
    $("welcome-relay").value = wizard.relayUrl;
    const btn = $("welcome-relay-ok");
    btn.disabled = true;
    const ok = await checkConnection(wizard, $("welcome-relay-status"));
    btn.disabled = false;
    if (ok) showStep("chars");
  });

  $("welcome-done").addEventListener("click", () => {
    applySettings({ relayUrl: wizard.relayUrl, token: wizard.token, characters: wizard.characters, auto: true }, wizard.apis);
    showMessage("C'est prêt ! Changez de perso avec la barre du haut, et touchez « + » pour en ajouter.");
  });

  $("demo-btn").addEventListener("click", loadDemo);
  $("quick-demo").addEventListener("click", loadDemo);
  // Avec un relais par défaut, on arrive directement sur le nom du perso.
  if (defaultRelay) showStep("start");
}

/*
  Fenêtre « À propos ». Plusieurs boutons l'ouvrent (barre du haut, accueil,
  bas de la fiche, réglages) : ils portent tous l'attribut data-about, on
  les trouve donc d'un coup avec querySelectorAll("[data-about]").
  Ouverte depuis les réglages, elle s'empile par-dessus : en la fermant,
  on retrouve les réglages tels quels.
*/
function setupAbout() {
  const dialog = $("about-dialog");
  document.querySelectorAll("[data-about]").forEach((btn) =>
    btn.addEventListener("click", () => dialog.showModal()));
  $("about-close").addEventListener("click", () => dialog.close());
}

/* ======================================================================
   Réglages
   <dialog> est un élément HTML natif de fenêtre modale : showModal()
   l'ouvre par-dessus la page, close() le ferme. Un formulaire avec
   method="dialog" ferme la fenêtre à l'envoi, sans recharger la page.
   Les modifications sont faites sur un brouillon ("draft"), appliqué
   seulement avec « Enregistrer ».
   ====================================================================== */

const draft = { characters: [], apis: {}, picker: null };

// Réglages tels qu'ils sont dans le formulaire (pas encore enregistrés).
function formSettings() {
  const form = $("settings-form");
  return {
    relayUrl: Sync.normalizeRelayUrl(form.relayUrl.value) || Sync.defaultRelayUrl(),
    token: form.token.value.trim(),
    pairCode: Sync.formatPairCode(form.pairCode.value) ?? "",
    characters: draft.characters,
    auto: form.auto.checked,
  };
}

function renderDraftChars() {
  renderFollowedList($("settings-chars"), draft.characters, (n) => {
    draft.characters = draft.characters.filter((x) => x !== n);
    renderDraftChars();
  });
}

/*
  Lien de téléchargement de l'installateur adapté à l'ordinateur utilisé.
  Sur un téléphone, on propose Windows (le plus courant) : le fichier est
  à ouvrir sur le PC où WoW est installé.
*/
function setupDownloadLink() {
  const ua = `${navigator.userAgentData?.platform ?? ""} ${navigator.platform ?? ""} ${navigator.userAgent}`;
  const mobile = /Android|iPhone|iPad|iPod/i.test(ua);
  const [label, file] = mobile || /Win/i.test(ua) ? ["Windows", "ForeverCompanion-Windows.exe"]
    : /Mac/i.test(ua) ? ["macOS", "ForeverCompanion-macOS.zip"]
    : /Linux|X11/i.test(ua) ? ["Linux", "ForeverCompanion-Linux.tar.gz"]
    : ["Windows", "ForeverCompanion-Windows.exe"];
  const a = $("dl-main");
  a.href = `telecharger/${file}`;
  a.textContent = `Télécharger l'installateur pour ${label}${mobile ? " (à ouvrir sur le PC)" : ""}`;
}

function openSettings() {
  const s = Sync.loadSettings();
  const form = $("settings-form");
  // Le relais par défaut n'est pas affiché : le champ vide veut dire « celui de l'appli ».
  form.relayUrl.value = s.relayUrl === Sync.defaultRelayUrl() ? "" : s.relayUrl;
  $("relay-default-hint").hidden = !Sync.defaultRelayUrl();
  // Sans relais par défaut, ou avec un code d'accès, les réglages avancés sont utiles : on les ouvre.
  $("advanced").open = !Sync.defaultRelayUrl() || Boolean(s.token) || !s.relayUrl;
  form.token.value = s.token;
  form.token.type = "password";
  form.pairCode.value = s.pairCode;
  setupDownloadLink();
  $("settings-pair-test").replaceChildren();
  // Rappel de l'état du jumelage au dernier essai, s'il est connu.
  if (s.pairCode && state.addonStatus) $("settings-pair-test").replaceChildren(statusLine(state.addonStatus));
  // Replié tant que l'addon n'est pas relié : il reste discret pour qui n'a que Battle.net.
  $("addon-settings").open = Boolean(s.pairCode);
  form.querySelector("[data-reveal]").textContent = "Afficher";
  form.auto.checked = s.auto;
  form.setupLink.value = "";
  $("settings-test").replaceChildren();
  draft.characters = [...s.characters];
  draft.apis = {};
  renderDraftChars();
  if (!draft.picker) {
    draft.picker = characterPicker({
      getSettings: formSettings,
      getFollowed: () => draft.characters,
      onAdd: (name, data) => {
        draft.characters.push(name);
        if (data) draft.apis[Sync.characterSlug(name)] = data;
        renderDraftChars();
      },
    });
    $("settings-picker").replaceChildren(draft.picker.node);
  } else {
    draft.picker.refresh();
  }
  $("settings-dialog").showModal();
}

function saveSettingsForm(e) {
  const before = Sync.loadSettings();
  const next = formSettings();
  // Code de jumelage tapé mais incomplet : on le signale au lieu de l'oublier sans rien dire.
  const typed = $("settings-form").pairCode.value.trim();
  if (typed && !next.pairCode) {
    e?.preventDefault(); // la fenêtre reste ouverte
    $("addon-settings").open = true;
    $("settings-pair-test").replaceChildren(el("li", { class: "bad", text: "Le code de jumelage a 12 lettres et chiffres, comme K7QM-3XZD-P9HW (/fc en jeu)." }));
    return;
  }
  // Addon délié (code effacé) : on oublie le fichier qui venait du relais.
  if (!Sync.hasAddonLink(next) && Sync.hasAddonLink(before) && state.addonUploadedAt && !state.demo) {
    Object.assign(state, { db: null, fileName: null, loadedAt: null, addonUploadedAt: null });
  }
  Sync.saveSettings(next);
  Object.assign(state.apiByChar, draft.apis);
  // Nouveau relais ou nouveau code : les anciennes infos Battle.net ne sont peut-être plus valables.
  if (before.relayUrl !== next.relayUrl || before.token !== next.token || before.pairCode !== next.pairCode) state.charErrors = {};
  pruneApi();
  save();
  render();
  const announceAddon = Boolean(next.pairCode) && next.pairCode !== before.pairCode;
  if (!next.pairCode) state.addonStatus = null;
  if (Sync.isConfigured(Sync.loadSettings())) syncNow({ announceAddon });
  if (announceAddon) showMessage("Code de jumelage enregistré. Vérification auprès du relais…");
}

/* ======================================================================
   Ajout rapide d'un personnage (bouton « + » de la barre des persos)
   ====================================================================== */

function openAdd({ initial = "", replace = null } = {}) {
  const settings = Sync.loadSettings();
  if (!settings.relayUrl) {
    // Sans relais, on ne peut pas interroger Battle.net : on règle d'abord le relais.
    showMessage("Pour suivre un perso, indiquez d'abord l'adresse du relais dans les réglages.", true);
    openSettings();
    return;
  }
  const picker = characterPicker({
    getSettings: Sync.loadSettings,
    getFollowed: () => Sync.loadSettings().characters.filter((n) => n !== replace),
    initial,
    onAdd: (name, data) => {
      const s = Sync.loadSettings();
      // "Corriger le nom" : le nouveau nom prend la place de l'ancien.
      const list = replace ? s.characters.map((n) => (n === replace ? name : n)) : [...s.characters, name];
      Sync.saveSettings({ ...s, characters: replace && !list.includes(name) ? [...list, name] : list });
      const slug = Sync.characterSlug(name);
      if (data) state.apiByChar[slug] = data;
      delete state.charErrors[slug];
      pruneApi();
      state.selected = API_KEY_PREFIX + slug;
      save();
      render();
      $("add-dialog").close();
      showMessage(`${name} ajouté.`);
      if (!data) syncNow({ names: [name] });
    },
  });
  $("add-picker").replaceChildren(picker.node);
  $("add-dialog").showModal();
  // Un nom à corriger : on le vérifie tout de suite pour afficher les suggestions.
  if (initial) picker.tryAdd(initial);
  else if (matchMedia("(pointer: fine)").matches) picker.focus();
}

function removeCharacter(name) {
  const s = Sync.loadSettings();
  Sync.saveSettings({ ...s, characters: s.characters.filter((n) => n !== name) });
  pruneApi();
  state.selected = null;
  save();
  render();
  showMessage(`${name} n'est plus suivi.`);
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

let shareSettings = null;

function drawShare() {
  const withToken = Sync.hasAddonLink(shareSettings) && $("share-with-token").checked;
  const link = Sync.buildSetupLink(pageUrl(), shareSettings, { withToken });
  $("share-qr").replaceChildren(qrSvg(link));
  $("share-link").value = link;
  $("share-copy").textContent = "Copier le lien";
  $("share-token-note").textContent = withToken
    ? "Ce QR code contient votre code de jumelage : ne le montrez qu'à vos propres appareils."
    : "Ce code ne contient que l'adresse du relais et vos persos : vous pouvez le partager avec un ami.";
}

function openShare() {
  shareSettings = formSettings();
  if (!shareSettings.relayUrl) {
    $("settings-test").replaceChildren(el("li", { class: "bad", text: "Indiquez d'abord l'adresse du relais." }));
    return;
  }
  $("share-token-row").hidden = !Sync.hasAddonLink(shareSettings);
  $("share-with-token").checked = false;
  $("share-local").hidden = !/^(localhost|127\.0\.0\.1)$/.test(location.hostname);
  drawShare();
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
  if (!location.hash.startsWith("#fc-setup")) return false;
  const setup = Sync.parseSetupLink(location.hash);
  history.replaceState(null, "", location.pathname + location.search);
  if (!setup) {
    showMessage("Lien de configuration invalide (l'adresse du relais doit commencer par https://).", true);
    return false;
  }
  const host = new URL(setup.relayUrl).host;
  const who = setup.characters.length ? ` pour ${setup.characters.join(", ")}` : "";
  const pair = setup.pairCode ? `, relié à l'addon (code ${setup.pairCode})` : "";
  const current = Sync.loadSettings();
  /*
    Autre relais que celui déjà réglé : on n'y envoie PAS le jeton ni le
    code de jumelage déjà enregistrés sur cet appareil. Sinon, un lien
    piégé (#fc-setup?relay=https://pirate...) accepté par inadvertance
    ferait partir ce code vers le relais pirate, qui pourrait ensuite lire
    vos sacs sur le vrai relais.
  */
  const sameRelay = setup.relayUrl === current.relayUrl;
  const warn = sameRelay || !current.relayUrl ? "" : `\n\nAttention : c'est un AUTRE relais que celui utilisé jusqu'ici (${new URL(current.relayUrl).host}). N'acceptez que si ce lien vient de vous.`;
  if (!window.confirm(`Régler l'appli avec le relais ${host}${who}${pair} ?${warn}`)) return false;
  // Les persos déjà suivis sur cet appareil sont gardés.
  applySettings({
    ...current, relayUrl: setup.relayUrl,
    token: setup.token || (sameRelay ? current.token : ""),
    pairCode: setup.pairCode || (sameRelay ? current.pairCode : ""),
    characters: [...current.characters, ...setup.characters], auto: true,
  });
  showMessage("Appli configurée sur cet appareil.");
  return true;
}

function setupSync() {
  $("sync-btn").addEventListener("click", () => syncNow({ fresh: true }));
  $("settings-btn").addEventListener("click", openSettings);
  $("settings-test-btn").addEventListener("click", () => checkConnection(formSettings(), $("settings-test")));
  // Code de jumelage complet : on vérifie tout de suite s'il a déjà reçu quelque chose du PC.
  $("settings-form").pairCode.addEventListener("change", async () => {
    const s = formSettings();
    const out = $("settings-pair-test");
    if (!s.pairCode) {
      out.replaceChildren($("settings-form").pairCode.value.trim() ? el("li", { class: "bad", text: "Il faut 12 lettres et chiffres, comme K7QM-3XZD-P9HW." }) : "");
      return;
    }
    $("settings-form").pairCode.value = s.pairCode;
    out.replaceChildren(el("li", { class: "muted", text: "Vérification…" }));
    out.replaceChildren(await checkPairing(s));
  });
  $("settings-cancel").addEventListener("click", () => $("settings-dialog").close());
  $("share-btn").addEventListener("click", openShare);
  $("share-with-token").addEventListener("change", drawShare);
  $("share-copy").addEventListener("click", copyShareLink);
  $("share-close").addEventListener("click", () => $("share-dialog").close());
  $("add-close").addEventListener("click", () => $("add-dialog").close());
  // Coller un lien de configuration remplit les champs tout seul.
  $("settings-form").setupLink.addEventListener("input", (e) => {
    const setup = Sync.parseSetupLink(e.target.value);
    if (!setup) return;
    const form = $("settings-form");
    form.relayUrl.value = setup.relayUrl;
    form.token.value = setup.token;
    if (setup.pairCode) form.pairCode.value = setup.pairCode;
    for (const n of setup.characters) if (!draft.characters.includes(n)) draft.characters.push(n);
    renderDraftChars();
    e.target.value = "";
    $("settings-test").replaceChildren(el("li", { class: "ok", text: "Lien reconnu : vérifiez puis enregistrez." }));
  });
  $("settings-form").addEventListener("submit", saveSettingsForm);
  setupThemeSelect();
  // Entrée dans un champ du formulaire n'enregistre pas par surprise (sauf dans le champ du perso, géré à part).
  $("settings-form").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.target.matches("input[name]")) e.preventDefault();
  });

  $("clear-btn").addEventListener("click", () => {
    $("settings-dialog").close();
    clearSaved();
  });
  $("reset-btn").addEventListener("click", () => {
    if (!window.confirm("Effacer les réglages et les infos de cet appareil ?")) return;
    try { localStorage.clear(); } catch { /* rien à faire */ }
    $("settings-dialog").close();
    clearSaved({ quiet: true });
    showStep("start");
  });

  // Barre des persos : choisir un perso, ou « + Ajouter ».
  $("roster").addEventListener("click", (e) => {
    if (e.target.closest("[data-add]")) return openAdd();
    const chip = e.target.closest("[data-key]");
    if (!chip) return;
    closeVisit(); // on quitte la consultation d'un membre de guilde
    state.selected = chip.dataset.key;
    save();
    render();
    const entry = findEntry(roster(), state.selected);
    if (entry && !entry.api && !entry.addonKey && !state.charErrors[entry.slug]) syncNow({ names: [entry.name] });
  });
  // Boutons de la fiche d'un perso pas encore chargé.
  $("sheet").addEventListener("click", (e) => {
    const b = e.target.closest("[data-fix], [data-retry], [data-remove]");
    if (!b) return;
    if (b.dataset.fix) openAdd({ initial: b.dataset.fix, replace: b.dataset.fix });
    else if (b.dataset.retry) syncNow({ names: [b.dataset.retry], fresh: true });
    else if (b.dataset.remove) removeCharacter(b.dataset.remove);
  });

  /*
    Mise à jour automatique : à l'ouverture, puis chaque fois que l'appli
    revient au premier plan (événement "visibilitychange"), au plus une
    fois toutes les 5 minutes.
  */
  const autoSync = () => {
    const s = Sync.loadSettings();
    if (!s.auto || !Sync.isConfigured(s) || document.visibilityState !== "visible") return;
    if (state.lastSync && Date.now() - state.lastSync < AUTO_SYNC_MIN_INTERVAL) return;
    syncNow({ auto: true });
  };
  if (!applySetupLinkFromUrl()) autoSync();
  document.addEventListener("visibilitychange", autoSync);
  window.addEventListener("online", autoSync);
}

/* ======================================================================
   Événements de l'interface
   ====================================================================== */

function setupUi() {
  $("file-input").addEventListener("change", (e) => {
    $("settings-dialog").close();
    loadFile(e.target.files[0]);
    e.target.value = ""; // permet de recharger le même fichier
  });

  /*
    Glisser-déposer du fichier n'importe où dans la page (ordinateur) :
    reste possible pour qui n'utilise pas le programme du PC, sans zone
    dédiée à l'écran.
    On empêche le navigateur d'ouvrir le fichier lui-même.
  */
  ["dragenter", "dragover"].forEach((type) => document.addEventListener(type, (e) => e.preventDefault()));
  document.addEventListener("drop", (e) => {
    e.preventDefault();
    if (e.dataTransfer?.files?.[0]) loadFile(e.dataTransfer.files[0]);
  });

  $("demo-btn-2").addEventListener("click", () => { $("settings-dialog").close(); loadDemo(); });
  $("demo-remove").addEventListener("click", removeDemo);
  $("demo-remove-2").addEventListener("click", () => { $("settings-dialog").close(); removeDemo(); });
  setupRevealButtons();
  setupWelcome();
  setupAbout();

  // Infobulles des objets et des talents (voir setupTips).
  setupTips();
  // Persos et onglets dans la barre du haut sur ordinateur, puis onglets en pages (une carte à la fois).
  placeTopNav();
  WIDE.addEventListener("change", () => { placeTopNav(); showTab(currentTab); });
  setupSwipeTabs();
  // Onglet Guilde et consultation des membres (voir guild.js).
  setupGuild();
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
