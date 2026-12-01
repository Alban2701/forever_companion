/*
  Forever Companion - guild.js
  Onglet « Guilde » et consultation de la fiche d'un membre.

  - L'onglet Guilde affiche la guilde du perso affiché et ses membres
    (route /api/guild du relais). La liste n'est demandée que lorsque la
    carte devient visible, puis gardée 10 min (le relais la garde aussi
    10 min de son côté).
  - Toucher un membre ouvre sa fiche Battle.net EN LECTURE SEULE : il
    n'est pas ajouté à vos persos suivis (réglages inchangés, rien n'est
    mémorisé). Un bouton « Suivre » permet de l'ajouter si on le veut.

  Ce fichier est chargé AVANT app.js : il ne fait que déclarer des
  fonctions. Celles-ci utilisent des noms définis dans app.js (state, el,
  $, render, roster, findEntry, showTab...) : c'est possible parce que
  les deux fichiers sont des scripts classiques (pas des modules), qui
  partagent la même portée globale, et que ces noms ne sont lus qu'au
  moment où les fonctions s'exécutent, une fois app.js chargé.

  Notion utilisée :
  - IntersectionObserver : prévient quand un élément entre dans l'écran
    (ou en sort). Sert à ne charger la guilde que si on la regarde.
  - history.pushState : ajoute une étape à l'historique du navigateur
    sans changer de page. Le bouton « Retour » du téléphone revient alors
    de la fiche du membre à la guilde (événement "popstate").
*/

"use strict";

const GUILD_STORAGE_KEY = "foreverCompanion:guilds";
const GUILD_TTL = 10 * 60 * 1000;        // une guilde est redemandée au plus toutes les 10 min
const GUILD_RETRY_AFTER = 60 * 1000;     // après un échec, pas de nouvel essai automatique avant 1 min
const GUILD_PAGE = 40;                   // membres affichés d'un coup (« Afficher plus » pour la suite)
const GUILD_KEEP = 6;                    // guildes gardées sur l'appareil (pour l'affichage hors ligne)

// Classes : nom français et couleur officielle du jeu, par ID Battle.net.
const CLASSES = {
  1: ["Guerrier", "#c69b6d"], 2: ["Paladin", "#f48cba"], 3: ["Chasseur", "#aad372"], 4: ["Voleur", "#fff468"],
  5: ["Prêtre", "#ffffff"], 6: ["Chevalier de la mort", "#c41e3a"], 7: ["Chaman", "#2e8fff"], 8: ["Mage", "#3fc7eb"],
  9: ["Démoniste", "#8788ee"], 10: ["Moine", "#00ff98"], 11: ["Druide", "#ff7c0a"], 12: ["Chasseur de démons", "#a330c9"],
  13: ["Évocateur", "#33937f"],
};

/*
  guilds : { cléDeGuilde: { data, at } | { error, at } }. La clé est le
  nom de la guilde en minuscules : deux membres d'une même guilde
  partagent donc la même liste, sans nouvel appel.
*/
const guildState = {
  guilds: {},
  loading: new Set(),     // clés en cours de chargement
  inView: false,          // la carte Guilde est-elle à l'écran ?
  filter: "",
  shown: GUILD_PAGE,
  shownFor: null,         // clé de la guilde dont on affiche la liste (le filtre repart de zéro en changeant)
};

/*
  Consultation d'un membre (null si on regarde un de ses persos).
  { name, slug, data, error, loading }
  Les fiches consultées restent en mémoire le temps de la visite de
  l'appli (visitCache), jamais dans le stockage de l'appareil.
*/
let visit = null;
const visitCache = new Map(); // slug -> { data, at }

const guildKey = (name) => Sync.characterSlug(name ?? "");

function loadGuildCache() {
  try {
    const saved = JSON.parse(localStorage.getItem(GUILD_STORAGE_KEY) ?? "{}");
    if (saved && typeof saved === "object") {
      for (const [k, v] of Object.entries(saved)) if (v?.data) guildState.guilds[k] = v;
    }
  } catch { /* stockage indisponible ou illisible : on s'en passe */ }
}

// Garde sur l'appareil les GUILD_KEEP guildes les plus récentes (les erreurs, non).
function saveGuildCache() {
  try {
    const ok = Object.entries(guildState.guilds).filter(([, v]) => v.data).sort((a, b) => b[1].at - a[1].at).slice(0, GUILD_KEEP);
    localStorage.setItem(GUILD_STORAGE_KEY, JSON.stringify(Object.fromEntries(ok)));
  } catch { /* stockage plein ou indisponible */ }
}

/* ======================================================================
   Consultation d'un membre
   ====================================================================== */

// Entrée « virtuelle » pour render() (même forme que celles de roster()).
function visitEntry() {
  if (!visit) return null;
  return { key: `visit:${visit.slug}`, name: visit.name, slug: visit.slug, addonKey: null, api: visit.data, visit: true };
}

const isFollowed = (slug) => Sync.loadSettings().characters.some((n) => Sync.characterSlug(n) === slug);

async function openVisit(name, slug = Sync.characterSlug(name)) {
  // Un perso déjà suivi : on l'affiche simplement, comme depuis la barre des persos.
  if (isFollowed(slug)) {
    closeVisit();
    const entry = roster().find((e) => e.slug === slug);
    if (entry) state.selected = entry.key;
    save();
    render();
    showTab("sheet");
    window.scrollTo({ top: 0 });
    return;
  }
  const cached = visitCache.get(slug);
  visit = { name, slug, data: cached?.data ?? null, error: null, loading: false };
  // Une étape dans l'historique : le bouton « Retour » du téléphone revient à la guilde.
  if (history.state?.fcVisit) history.replaceState({ fcVisit: slug }, "");
  else history.pushState({ fcVisit: slug }, "");
  render();
  showTab("sheet");
  window.scrollTo({ top: 0 });
  if (cached && Date.now() - cached.at < GUILD_TTL) return;
  await loadVisit();
}

async function loadVisit() {
  const v = visit;
  if (!v) return;
  v.loading = true;
  v.error = null;
  render();
  try {
    const data = await Sync.fetchCharacter(Sync.loadSettings(), v.name);
    visitCache.set(v.slug, { data, at: Date.now() });
    v.data = data;
    if (data?.identity?.name) v.name = data.identity.name;
  } catch (err) {
    v.error = err.message;
  } finally {
    v.loading = false;
  }
  // Si l'on a changé de membre entre-temps, on n'affiche pas l'ancien.
  if (visit === v) render();
}

/*
  Montre une carte : sur téléphone, on ouvre son onglet ; sur ordinateur
  (toutes les cartes sont affichées), on fait défiler jusqu'à elle.
*/
function goToCard(id) {
  showTab(id, PHONE.matches ? 1 : 0);
  if (!PHONE.matches) $(id).scrollIntoView({ behavior: reducedMotion() ? "auto" : "smooth" });
}

// Quitte la consultation. tab : carte à montrer ensuite (null = ne rien changer).
function closeVisit({ tab = null } = {}) {
  if (!visit) return;
  visit = null;
  render();
  if (tab) goToCard(tab);
}

// Bouton « Retour à la guilde » : on passe par l'historique s'il contient la consultation.
function backFromVisit() {
  if (history.state?.fcVisit) history.back(); // déclenche "popstate", voir setupGuild
  else closeVisit({ tab: "guild" });
}

// « Suivre ce perso » : il rejoint la barre des persos, comme avec « + Ajouter ».
function followVisited() {
  if (!visit) return;
  const { name, slug, data } = visit;
  const s = Sync.loadSettings();
  Sync.saveSettings({ ...s, characters: [...s.characters, name] });
  if (data) state.apiByChar[slug] = data;
  state.selected = API_KEY_PREFIX + slug;
  visit = null;
  if (history.state?.fcVisit) history.replaceState(null, "");
  save();
  render();
  showMessage(`${name} ajouté à vos persos.`);
  if (!data) syncNow({ names: [name] });
}

// Bandeau au-dessus de la fiche pendant une consultation.
function renderVisitBar() {
  const bar = $("visit-bar");
  if (!visit) { bar.hidden = true; bar.replaceChildren(); return; }
  bar.hidden = false;
  bar.replaceChildren(
    el("p", { class: "visit-text" },
      el("strong", { text: visit.name }),
      el("span", { class: "muted small", text: "Consultation seule : ce perso n'est pas dans vos persos suivis." })),
    el("div", { class: "visit-actions" },
      el("button", { type: "button", class: "btn btn-ghost", "data-visit-back": "", text: "← Retour à la guilde" }),
      el("button", { type: "button", class: "btn btn-ghost", "data-visit-follow": "", text: "Suivre ce perso" })),
  );
}

// Fiche d'un membre pas encore chargée (ou en erreur).
function renderVisitPending(entry) {
  $("meta").textContent = "";
  fill("sheet", el("div", { class: "pending" },
    el("p", { class: "hero-name", text: entry.name }),
    visit.error ? el("p", { class: "message error", text: visit.error })
      : el("p", { class: "muted", text: "Chargement de sa fiche Battle.net…" }),
    visit.error ? el("div", { class: "row-actions" },
      el("button", { type: "button", class: "btn btn-primary", "data-visit-retry": "", text: "Réessayer" })) : null));
}

/* ======================================================================
   Onglet Guilde
   ====================================================================== */

// Lien « Guilde » de la fiche : ouvre l'onglet Guilde.
function guildLink(guild) {
  const text = guild.rank ? `${guild.name} (${guild.rank})` : guild.name;
  return el("button", { type: "button", class: "link guild-link", "data-open-guild": "", text });
}

/*
  Remplit la carte Guilde pour le perso "entry" (fusionné dans "c").
  N'appelle pas le relais directement : maybeLoadGuild s'en charge, et
  seulement si la carte est à l'écran.
*/
function renderGuild(entry, c) {
  const name = c?.identity?.guild?.name;
  const key = guildKey(name);
  const card = $("guild");
  card.dataset.guildKey = key;
  card.dataset.charName = entry?.name ?? "";
  if (!name) return fill("guild", el("p", { class: "muted", text: "Ce personnage n'est dans aucune guilde." }));
  if (!Sync.loadSettings().relayUrl) {
    return fill("guild", el("p", { class: "muted", text: `Guilde : ${name}. Pour voir ses membres, il faut le relais (Réglages).` }));
  }
  if (guildState.shownFor !== key) Object.assign(guildState, { shownFor: key, filter: "", shown: GUILD_PAGE });

  const entryState = guildState.guilds[key];
  const g = entryState?.data;
  const loading = guildState.loading.has(key);
  if (!g) {
    fill("guild",
      el("p", { class: "guild-name", text: name }),
      entryState?.error ? [el("p", { class: "message error", text: entryState.error }),
        el("button", { type: "button", class: "btn btn-ghost", "data-guild-retry": "", text: "Réessayer" })]
        : el("p", { class: "muted", text: loading ? "Chargement des membres…" : "Les membres s'afficheront ici." }));
  } else {
    fill("guild", guildHeader(g, entryState.at), guildMembers(g, entry));
  }
  maybeLoadGuild();
}

function guildHeader(g, at) {
  const facts = [
    g.faction,
    g.memberCount != null ? `${g.memberCount} membre${g.memberCount > 1 ? "s" : ""}` : null,
    g.achievementPoints != null ? `${g.achievementPoints} points de HF` : null,
    g.createdAt ? `créée le ${new Date(g.createdAt * 1000).toLocaleDateString("fr-FR", { dateStyle: "medium" })}` : null,
  ].filter(Boolean);
  return el("div", { class: "guild-head" },
    el("p", { class: "source battlenet", text: `Source : Battle.net, ${Sync.timeAgo(at / 1000)}` }),
    el("p", { class: "guild-name", text: g.name ?? "Guilde" }),
    facts.length ? el("p", { class: "muted small", text: facts.join(" · ") }) : null,
    g.errors?.roster ? el("p", { class: "message error small", text: "Liste des membres indisponible pour l'instant." }) : null);
}

/*
  Liste des membres : champ de recherche puis GUILD_PAGE membres, et un
  bouton pour afficher la suite. Une grande guilde (des centaines de
  membres) reste ainsi légère à afficher.
*/
function guildMembers(g, entry) {
  const search = el("input", {
    class: "search", type: "search", placeholder: "Chercher un membre…", "aria-label": "Chercher un membre",
    autocomplete: "off", spellcheck: "false",
  });
  search.value = guildState.filter;
  const list = el("ul", { class: "member-list" });
  const more = el("button", { type: "button", class: "btn btn-ghost guild-more" });
  const count = el("p", { class: "muted small member-count" });

  const draw = () => {
    // foldName (sync.js) ignore majuscules et accents : « etendard » trouve « Étendard ».
    const q = Sync.foldName(guildState.filter.trim());
    const all = g.members.filter((m) => !q || Sync.foldName(m.name).includes(q));
    const visible = all.slice(0, guildState.shown);
    list.replaceChildren(...visible.map((m) => memberRow(m, entry)));
    count.textContent = all.length
      ? (visible.length < all.length ? `${visible.length} membres affichés sur ${all.length}` : `${all.length} membre${all.length > 1 ? "s" : ""}`)
      : "Aucun membre ne correspond.";
    more.hidden = visible.length >= all.length;
    more.textContent = `Afficher ${Math.min(GUILD_PAGE, all.length - visible.length)} de plus`;
  };
  search.addEventListener("input", () => {
    guildState.filter = search.value;
    guildState.shown = GUILD_PAGE;
    draw();
  });
  more.addEventListener("click", () => {
    guildState.shown += GUILD_PAGE;
    draw();
  });
  draw();
  return [g.members.length > 8 ? search : null, count, list, more];
}

function memberRow(m, entry) {
  const [className, color] = CLASSES[m.classId] ?? [m.className ?? null, null];
  const current = m.slug === entry?.slug;
  const followed = isFollowed(m.slug);
  const sub = [m.level != null ? `Niv. ${m.level}` : null, className ?? m.className, m.rankName].filter(Boolean).join(" · ");
  return el("li", {},
    el("button", {
      type: "button", class: `member${current ? " is-current" : ""}`,
      "data-member": m.name, "data-member-slug": m.slug,
      "aria-label": `${m.name}, ${sub}${current ? ", fiche affichée" : ""}`,
      disabled: current ? "" : null,
    },
      el("span", { class: "member-text" },
        el("span", { class: "member-name", text: m.name, style: color ? `color:${color}` : null }),
        el("span", { class: "member-sub", text: sub })),
      current ? el("span", { class: "tag", text: "affiché" })
        : followed ? el("span", { class: "tag tag-followed", text: "suivi" })
          : el("span", { class: "member-go", "aria-hidden": "true", text: "›" })));
}

/*
  Charge la guilde si la carte est à l'écran et que la copie gardée est
  absente ou a plus de 10 min (ou si un échec date de plus d'une minute).
*/
function maybeLoadGuild({ force = false } = {}) {
  const card = $("guild");
  const key = card.dataset.guildKey;
  const name = card.dataset.charName;
  if (!key || !name || guildState.loading.has(key) || !Sync.loadSettings().relayUrl) return;
  if (!force && !guildState.inView) return;
  const cur = guildState.guilds[key];
  const age = cur ? Date.now() - cur.at : Infinity;
  if (!force && cur?.data && age < GUILD_TTL) return;
  if (!force && cur?.error && age < GUILD_RETRY_AFTER) return;
  if (!navigator.onLine) return;
  loadGuild(key, name);
}

async function loadGuild(key, charName) {
  guildState.loading.add(key);
  refreshGuildCard();
  try {
    const data = await Sync.fetchGuild(Sync.loadSettings(), charName);
    guildState.guilds[key] = { data, at: Date.now() };
    saveGuildCache();
  } catch (err) {
    // On garde l'ancienne liste si on en avait une : l'erreur ne s'affiche qu'à défaut.
    const old = guildState.guilds[key];
    guildState.guilds[key] = old?.data ? { ...old, at: Date.now() - GUILD_TTL + GUILD_RETRY_AFTER } : { error: err.message, at: Date.now() };
  } finally {
    guildState.loading.delete(key);
  }
  refreshGuildCard();
}

// Redessine seulement la carte Guilde (pas toute la fiche : le rendu du perso ne clignote pas).
function refreshGuildCard() {
  const entry = visitEntry() ?? findEntry(roster(), state.selected);
  if (!entry || $("content").dataset.view !== "full") return;
  renderGuild(entry, currentCharacter(entry).character);
}

function setupGuild() {
  loadGuildCache();

  // La carte Guilde entre dans l'écran (onglet ouvert sur téléphone, défilement sur PC).
  if ("IntersectionObserver" in window) {
    new IntersectionObserver((items) => {
      guildState.inView = items.some((i) => i.isIntersecting);
      maybeLoadGuild();
    }, { rootMargin: "200px" }).observe($("guild"));
  } else {
    guildState.inView = true;
  }

  // Toucher un membre, ou réessayer.
  $("guild").addEventListener("click", (e) => {
    if (e.target.closest("[data-guild-retry]")) return maybeLoadGuild({ force: true });
    const b = e.target.closest("[data-member]");
    if (b && !b.disabled) openVisit(b.dataset.member, b.dataset.memberSlug);
  });
  // Lien « Guilde » de la fiche.
  $("sheet").addEventListener("click", (e) => {
    if (e.target.closest("[data-open-guild]")) goToCard("guild");
    else if (e.target.closest("[data-visit-retry]")) loadVisit();
  });
  // Bandeau de consultation.
  $("visit-bar").addEventListener("click", (e) => {
    if (e.target.closest("[data-visit-back]")) backFromVisit();
    else if (e.target.closest("[data-visit-follow]")) followVisited();
  });
  // Bouton « Retour » du téléphone ou du navigateur.
  window.addEventListener("popstate", (e) => {
    if (visit && !e.state?.fcVisit) closeVisit({ tab: "guild" });
  });
}
