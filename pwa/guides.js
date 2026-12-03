/*
  Forever Companion - guides.js
  Onglet « Guides » : des liens rangés vers le lore et les guides.

  Choix fait : l'appli ne contient PAS de textes de guide ou d'histoire.
  Elle renvoie vers les sites qui les tiennent à jour :
  - Wowhead, section Forever (www.wowhead.com/forever/...) : quêtes,
    donjons, objets, calculateur de talents, guides de la communauté ;
  - warcraft.wiki.gg : le wiki du lore de Warcraft (en anglais).
  Copier leurs textes poserait un problème de droits, et ils seraient
  vite périmés. Ici, on ne garde que des liens et quelques repères
  (nom et niveaux des donjons de Forever).

  L'onglet a trois parties :
  1. « Pour ce perso » : liens construits d'après le perso affiché
     (histoire de sa race, de sa classe, sa zone, les donjons de son
     niveau). Ces liens changent quand on change de perso.
  2. Les donjons de Forever, avec leurs niveaux.
  3. Des liens fixes : nouveautés de Forever et grands repères du lore.

  Les titres des quêtes de l'onglet Quêtes deviennent aussi des liens
  (voir questLink, utilisé par app.js).

  Comme guild.js, ce fichier est chargé AVANT app.js et utilise ses noms
  (el, fill...) seulement quand ses fonctions s'exécutent.

  Notion utilisée :
  - String.prototype.normalize("NFD") : sépare une lettre de son accent
    (« é » devient « e » + accent). On retire ensuite les accents avec
    une expression régulière, pour comparer « Démoniste » et « demoniste ».
  - encodeURIComponent : rend un texte sûr dans une adresse web
    (espaces, accents, apostrophes...).
*/

"use strict";

const WOWHEAD = "https://www.wowhead.com/forever";
// Wowhead en français : pour chercher un nom vu dans le jeu en français (quête, zone).
const WOWHEAD_FR = "https://fr.wowhead.com/forever";
const WIKI = "https://warcraft.wiki.gg/wiki";

/*
  Donjons ajoutés par Forever (phase 1, patch 1.60.1), d'après l'aperçu
  de Wowhead (relevé le 3 décembre 2026). Noms en anglais : ce sont ceux
  sous lesquels les sites les connaissent.
*/
const FOREVER_DUNGEONS = [
  { name: "Hall of Thanes", min: 13, max: 18 },
  { name: "Ruins of Lordaeron", min: 15, max: 20 },
  { name: "Excavation Site", min: 24, max: 29 },
  { name: "City of Dalaran", min: 28, max: 33 },
  { name: "The Drowned City", min: 35, max: 40 },
  { name: "Krol'dok Stronghold", min: 40, max: 45 },
  { name: "Alcaz Island Prison", min: 48, max: 53 },
  { name: "Blackmaw Hold", min: 55, max: 60 },
  { name: "Shaper's Terrace", min: 58, max: 60 },
];

// Zones nouvelles ou refaites par Forever.
const FOREVER_ZONES = [
  { name: "Zephras Isle", note: "zone de départ" },
  { name: "Riverglades", note: "niveaux 36 à 44" },
  { name: "Shen'dralas", note: "par la Désolace" },
  { name: "Mount Hyjal", note: "fin de jeu, raid Barrows Deeps" },
];

// Liens fixes : nouveautés de Forever.
const FOREVER_LINKS = [
  ["Aperçu de la phase 1 (donjons, zones, raid)", `${WOWHEAD}/guide/phase-one-overview-features-rewards`],
  ["Tous les changements par rapport à Classic", `${WOWHEAD}/changes`],
  ["Guides de la communauté", `${WOWHEAD}/guides`],
  ["Toutes les quêtes", `${WOWHEAD}/quests`],
  ["Quêtes de donjon", `${WOWHEAD}/quests/dungeons`],
  ["Calculateur de talents", `${WOWHEAD}/talent-calc`],
  ["Actualités Forever", `${WOWHEAD}/news`],
  ["Forever sur le wiki Warcraft", `${WIKI}/World_of_Warcraft:_Forever`],
];

// Liens fixes : grands repères du lore (wiki en anglais).
const LORE_LINKS = [
  ["La Horde", `${WIKI}/Horde`],
  ["L'Alliance", `${WIKI}/Alliance`],
  ["La Légion ardente", `${WIKI}/Burning_Legion`],
  ["Le Fléau", `${WIKI}/Scourge`],
  ["Kalimdor", `${WIKI}/Kalimdor`],
  ["Les Royaumes de l'Est", `${WIKI}/Eastern_Kingdoms`],
  ["La chronologie de Warcraft", `${WIKI}/Timeline`],
];

// Texte en minuscules sans accents, pour comparer des noms.
function plain(s) {
  return String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();
}

/*
  Page du wiki pour une race ou une classe. Le jeu (et Battle.net en
  français) donne le nom en français, parfois au féminin ; le wiki est en
  anglais. classFile/raceFile (addon) donnent directement le nom anglais.
*/
const RACE_PAGES = {
  humain: "Human", humaine: "Human", human: "Human",
  nain: "Dwarf", naine: "Dwarf", dwarf: "Dwarf",
  "elfe de la nuit": "Night_elf", "night elf": "Night_elf", nightelf: "Night_elf",
  gnome: "Gnome",
  orc: "Orc", orque: "Orc",
  "mort-vivant": "Forsaken", "morte-vivante": "Forsaken", undead: "Forsaken", scourge: "Forsaken", reprouve: "Forsaken", reprouvee: "Forsaken",
  tauren: "Tauren", taurene: "Tauren",
  troll: "Troll", trollesse: "Troll",
  "elfe de sang": "Blood_elf", bloodelf: "Blood_elf", "blood elf": "Blood_elf",
  draenei: "Draenei", draeneie: "Draenei",
  gobelin: "Goblin", gobeline: "Goblin", goblin: "Goblin",
};
const CLASS_PAGES = {
  guerrier: "Warrior", guerriere: "Warrior", warrior: "Warrior",
  paladin: "Paladin",
  chasseur: "Hunter", chasseresse: "Hunter", hunter: "Hunter",
  voleur: "Rogue", voleuse: "Rogue", rogue: "Rogue",
  pretre: "Priest", pretresse: "Priest", priest: "Priest",
  chaman: "Shaman", chamane: "Shaman", shaman: "Shaman",
  mage: "Mage",
  demoniste: "Warlock", warlock: "Warlock",
  druide: "Druid", druidesse: "Druid", druid: "Druid",
};

function wikiPage(table, ...names) {
  for (const n of names) {
    const page = table[plain(n)];
    if (page) return `${WIKI}/${page}`;
  }
  return null;
}

// Recherche Wowhead Forever (en français pour un nom vu dans le jeu).
function wowheadSearch(text, fr = false) {
  return `${fr ? WOWHEAD_FR : WOWHEAD}/search?q=${encodeURIComponent(text)}`;
}

// Lien qui s'ouvre dans un nouvel onglet. noopener : la page ouverte ne
// peut pas agir sur l'appli (bonne pratique pour tout lien externe).
function extLink(text, href, extra = {}) {
  return el("a", { href, target: "_blank", rel: "noopener noreferrer", class: "ext", ...extra }, text);
}

// Titre de quête cliquable (onglet Quêtes) : recherche sur Wowhead Forever.
function questLink(title) {
  if (!title) return el("span", { class: "quest-title", text: "Quête" });
  return extLink(title, wowheadSearch(title, true), { class: "quest-title ext", title: "Voir cette quête sur Wowhead" });
}

// Donjons dont la tranche de niveaux touche celle du perso (± 2 niveaux).
function dungeonsForLevel(level) {
  if (typeof level !== "number") return [];
  return FOREVER_DUNGEONS.filter((d) => level >= d.min - 2 && level <= d.max + 2);
}

function linkList(links) {
  return el("ul", { class: "list link-list" }, links.map(([text, href]) => el("li", {}, extLink(text, href))));
}

function renderGuides(c) {
  const id = c?.identity ?? {};
  const level = typeof id.level === "number" ? id.level : null;
  const nodes = [];

  // 1. Pour ce perso
  const mine = [];
  const racePage = wikiPage(RACE_PAGES, id.raceFile, id.race);
  if (racePage) mine.push([`Sa race${id.race ? ` : ${id.race}` : ""}`, racePage]);
  const classPage = wikiPage(CLASS_PAGES, id.classFile, id.class);
  if (classPage) mine.push([`Sa classe${id.class ? ` : ${id.class}` : ""}`, classPage]);
  const zoneName = id.zone?.zone ?? id.zone?.mapName;
  if (zoneName) mine.push([`Sa zone : ${zoneName}`, wowheadSearch(zoneName, true)]);
  const near = dungeonsForLevel(level);
  if (mine.length || near.length) {
    nodes.push(el("h3", { text: "Pour ce perso" }));
    if (mine.length) nodes.push(linkList(mine));
    if (near.length) {
      nodes.push(el("p", { class: "muted small", text: `Donjons de Forever autour du niveau ${level} :` }),
        linkList(near.map((d) => [`${d.name} (${d.min}-${d.max})`, wowheadSearch(d.name)])));
    }
  }

  // 2. Donjons de Forever, le niveau du perso mis en avant
  nodes.push(el("h3", { text: "Donjons de Forever" }),
    el("ul", { class: "list link-list" }, FOREVER_DUNGEONS.map((d) => {
      const here = near.includes(d);
      return el("li", { class: here ? "here" : null },
        extLink(d.name, wowheadSearch(d.name)),
        el("span", { class: `lvl ${levelClass(Math.round((d.min + d.max) / 2), level)}`, text: `${d.min}-${d.max}` }));
    })),
    el("h3", { text: "Zones de Forever" }),
    el("ul", { class: "list link-list" }, FOREVER_ZONES.map((z) =>
      el("li", {}, extLink(z.name, wowheadSearch(z.name)), el("span", { class: "muted small", text: z.note })))));

  // 3. Liens fixes
  nodes.push(el("h3", { text: "Nouveautés et guides" }), linkList(FOREVER_LINKS),
    el("h3", { text: "Lore de Warcraft" }), linkList(LORE_LINKS),
    el("p", { class: "muted small", text: "Liens vers Wowhead et le wiki Warcraft (en anglais), qui tiennent ces pages à jour. Ils s'ouvrent dans un nouvel onglet et demandent une connexion." }));

  fill("guides", nodes);
}
