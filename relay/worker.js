/*
  Forever Companion - relay/worker.js
  Relais Cloudflare Worker entre la PWA (téléphone) et :
    1. l'API Battle.net Profile (qui exige une clé secrète) ;
    2. le dernier fichier ForeverCompanion.lua envoyé par le PC.

  Pourquoi un relais ? La clé Battle.net (client id + secret) donne accès à
  l'API au nom de son propriétaire. Si on la mettait dans la PWA, n'importe
  qui pourrait la lire dans le code source. Ici elle reste sur Cloudflare,
  dans des "secrets" que personne ne peut relire, pas même nous.

  Routes (exigent l'en-tête  Authorization: Bearer <SYNC_TOKEN>, sauf
  /api/health et /api/character quand PUBLIC_READ est activé) :
    GET  /api/health                  vérifie la configuration (sans rien révéler)
    GET  /api/character/<nom>         données Battle.net simplifiées (cache 10 min)
         ?fresh=1   ignore le cache   ?raw=1   renvoie les réponses brutes (débogage)
    GET  /api/icons?ids=1,2,3         icônes d'objets (item-media), 40 ID maximum (cache 30 jours)
    GET  /api/characters              noms de personnages connus, pour aider la saisie dans la PWA
                                      (sans jeton : seulement ALLOWED_CHARACTERS)
    GET  /api/addon                   dernier ForeverCompanion.lua reçu (texte)
    PUT  /api/addon                   envoie un nouveau ForeverCompanion.lua (script PC)

  Configuration dans le tableau de bord Cloudflare (voir docs/SYNC.md) :
    Secrets   : BNET_CLIENT_ID, BNET_CLIENT_SECRET, SYNC_TOKEN
    Variables : ALLOWED_ORIGINS     adresses autorisées de la PWA, séparées par des virgules
                ALLOWED_CHARACTERS  (facultatif) noms lisibles SANS jeton, séparés par des virgules
                                    (avec le jeton, tous les personnages sont lisibles)
                PUBLIC_READ         (facultatif) "true" : lecture Battle.net SANS jeton,
                                    pour les seuls personnages de ALLOWED_CHARACTERS
                BNET_REGION         (facultatif) "eu" par défaut
                BNET_NAMESPACE      (facultatif) "profile-forever-eu" par défaut
                BNET_LOCALE         (facultatif) "fr_FR" par défaut
                BNET_STATIC_NAMESPACE (facultatif) "static-forever-eu" par défaut (déduit de
                                    BNET_NAMESPACE) : données fixes du jeu, dont les icônes
                CHARACTER_PATH      (facultatif) "/profile/wow/character/{slug}" par défaut
    Liaison KV : ADDON_KV  (un espace de stockage clé/valeur Workers KV)

  Notions utilisées :
  - "export default { fetch }" : format "module" des Workers. Cloudflare
    appelle fetch(request, env, ctx) à chaque requête reçue. "env" contient
    les secrets, variables et liaisons (KV) ; "ctx" permet de lancer du
    travail en arrière-plan (ctx.waitUntil).
  - Request / Response / Headers / URL : les mêmes objets que dans le
    navigateur (standard "Fetch API").
  - async / await : voir les commentaires de pwa/app.js.
  - Promise.allSettled([...]) : lance plusieurs promesses en parallèle et
    attend qu'elles soient TOUTES finies, réussies ou non. Chaque résultat
    vaut { status: "fulfilled", value } ou { status: "rejected", reason }.
*/

const DEFAULTS = {
  BNET_REGION: "eu",
  BNET_NAMESPACE: "profile-forever-eu",
  BNET_LOCALE: "fr_FR",
  CHARACTER_PATH: "/profile/wow/character/{slug}",
};

const CACHE_TTL_SECONDS = 600;        // 10 minutes de cache pour l'API
const MAX_ADDON_BYTES = 5 * 1024 * 1024; // 5 Mo maximum pour ForeverCompanion.lua
const ADDON_KEY = "addon:savedvariables";
const ICON_TTL_SECONDS = 30 * 24 * 3600; // une icône d'objet ne change pour ainsi dire jamais
const MAX_ICON_IDS = 40;                 // limite par appel à /api/icons
const KNOWN_KEY = "known:characters";    // noms des personnages déjà trouvés sur Battle.net
const MAX_KNOWN = 50;

// Sous-ressources demandées à l'API pour un personnage.
// "" = la fiche principale (/profile/wow/character/<slug>).
const SECTIONS = {
  profile: "",
  equipment: "/equipment",
  specializations: "/specializations",
  professions: "/professions",
  reputations: "/reputations",
  quests: "/quests",
  completedQuests: "/quests/completed",
  achievements: "/achievements",
  statistics: "/statistics",
  media: "/character-media",
};

/* ======================================================================
   Petits utilitaires
   ====================================================================== */

// Lit une option de configuration, avec valeur par défaut.
const conf = (env, key) => (env[key] ?? DEFAULTS[key] ?? "").toString().trim();

// Namespace "static" (données du jeu : objets, icônes...). Par défaut, celui
// du profil avec "static-" à la place de "profile-" : profile-forever-eu -> static-forever-eu.
const staticNamespace = (env) => conf(env, "BNET_STATIC_NAMESPACE") || conf(env, "BNET_NAMESPACE").replace(/^profile-/, "static-");

// "a, b ,c" -> ["a", "b", "c"]
const list = (text) => (text || "").split(",").map((s) => s.trim()).filter(Boolean);

/*
  Nom du personnage tel qu'attendu dans l'URL de l'API : minuscules, espaces
  remplacés par des tirets ("Brêle Étendard" -> "brêle-étendard").
  normalize("NFC") unifie les accents (un "ê" peut s'écrire de deux façons
  en Unicode : un seul caractère, ou "e" + accent combinant).
*/
function characterSlug(name) {
  return String(name ?? "").normalize("NFC").trim().toLocaleLowerCase("fr").replace(/\s+/g, "-");
}

/*
  Compare deux chaînes en temps constant : on parcourt toujours toute la
  chaîne, pour qu'un attaquant ne puisse pas deviner le jeton caractère
  par caractère en mesurant le temps de réponse.
*/
function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

/*
  CORS ("Cross-Origin Resource Sharing") : par sécurité, un navigateur
  interdit à une page de lire la réponse d'un autre site, sauf si ce site
  l'autorise avec l'en-tête Access-Control-Allow-Origin. On n'autorise que
  les adresses listées dans ALLOWED_ORIGINS (l'adresse de la PWA).
  Le script PC n'est pas un navigateur : CORS ne le concerne pas, seul le
  jeton le protège.
*/
function corsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  const allowed = list(env.ALLOWED_ORIGINS);
  const headers = {
    "Access-Control-Allow-Methods": "GET, PUT, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Expose-Headers": "X-Uploaded-At, X-Cache",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
  if (origin && (allowed.includes(origin) || allowed.includes("*"))) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...extra },
  });
}

const error = (status, message) => json({ error: message }, status);

/* ======================================================================
   Battle.net : jeton OAuth
   ====================================================================== */

/*
  "Client credentials" : on échange client id + secret contre un jeton
  d'accès valable environ 24 h. On le garde en mémoire (variable globale
  du module) pour ne pas en redemander un à chaque requête. Cette mémoire
  peut être vidée à tout moment par Cloudflare : on en redemande alors un.
*/
const tokenCache = new Map(); // clé : client id, valeur : { token, expiresAt }

async function getAccessToken(env) {
  const id = env.BNET_CLIENT_ID, secret = env.BNET_CLIENT_SECRET;
  if (!id || !secret) throw new HttpError(500, "Secrets BNET_CLIENT_ID / BNET_CLIENT_SECRET manquants sur le relais.");

  const cached = tokenCache.get(id);
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;

  // btoa encode en Base64, format attendu par l'authentification "Basic".
  const response = await fetch("https://oauth.battle.net/token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${btoa(`${id}:${secret}`)}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  if (!response.ok) {
    throw new HttpError(502, `Battle.net refuse la clé (HTTP ${response.status}). Vérifiez BNET_CLIENT_ID et BNET_CLIENT_SECRET.`);
  }
  const data = await response.json();
  tokenCache.set(id, { token: data.access_token, expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000 });
  return data.access_token;
}

// Erreur portant un code HTTP, pour répondre proprement au client.
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/* ======================================================================
   Battle.net : lecture d'un personnage
   ====================================================================== */

function characterBaseUrl(env, slug) {
  const region = conf(env, "BNET_REGION");
  // encodeURIComponent transforme "brêle-étendard" en "br%C3%AAle-%C3%A9tendard",
  // seule forme autorisée dans une URL.
  const path = conf(env, "CHARACTER_PATH").replace("{slug}", encodeURIComponent(slug));
  return `https://${region}.api.blizzard.com${path}`;
}

async function fetchSection(env, token, baseUrl, suffix) {
  const url = new URL(baseUrl + suffix);
  url.searchParams.set("namespace", conf(env, "BNET_NAMESPACE"));
  url.searchParams.set("locale", conf(env, "BNET_LOCALE"));
  const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (response.status === 404) throw new HttpError(404, "introuvable");
  if (!response.ok) throw new HttpError(502, `HTTP ${response.status}`);
  return response.json();
}

/*
  Demande toutes les sections en parallèle. Si la fiche principale est
  introuvable, le personnage n'existe pas (ou est sous le niveau 10, ou
  son nom est mal écrit) : on renvoie 404. Si une autre section échoue,
  on la note dans "errors" et on renvoie quand même le reste.
*/
async function fetchCharacterRaw(env, slug) {
  const token = await getAccessToken(env);
  const baseUrl = characterBaseUrl(env, slug);
  const names = Object.keys(SECTIONS);
  const results = await Promise.allSettled(names.map((n) => fetchSection(env, token, baseUrl, SECTIONS[n])));

  const raw = {}, errors = {};
  results.forEach((r, i) => {
    if (r.status === "fulfilled") raw[names[i]] = r.value;
    else errors[names[i]] = r.reason?.message ?? String(r.reason);
  });
  if (!raw.profile) {
    if (errors.profile === "introuvable") {
      throw new HttpError(404, `Personnage « ${slug} » introuvable. Vérifiez le nom, il doit être niveau 10 ou plus, et attendez 20 à 40 min après sa création.`);
    }
    throw new HttpError(502, `Battle.net indisponible (${errors.profile}).`);
  }
  return { raw, errors, token };
}

/* ======================================================================
   Simplification : on transforme les réponses Battle.net (très verbeuses)
   en un format proche de celui de l'addon, que la PWA sait déjà afficher.
   Les réponses de l'API "Classic" et "Retail" diffèrent un peu : chaque
   fonction accepte les deux formes et ignore ce qu'elle ne reconnaît pas.
   ====================================================================== */

const arr = (v) => (Array.isArray(v) ? v : []);
// Le nom d'une référence Battle.net : { name: "..." } ou parfois directement une chaîne.
const nameOf = (v) => (typeof v === "string" ? v : v?.name ?? null);
// Horodatage Battle.net en millisecondes -> secondes Unix (comme l'addon).
const toSeconds = (ms) => (typeof ms === "number" ? Math.floor(ms / 1000) : null);

const QUALITY = { POOR: 0, COMMON: 1, UNCOMMON: 2, RARE: 3, EPIC: 4, LEGENDARY: 5, ARTIFACT: 6, HEIRLOOM: 7 };

// Types d'emplacement Battle.net -> clés et numéros utilisés par l'addon.
const SLOTS = {
  HEAD: ["HeadSlot", 1], NECK: ["NeckSlot", 2], SHOULDER: ["ShoulderSlot", 3], SHIRT: ["ShirtSlot", 4],
  CHEST: ["ChestSlot", 5], WAIST: ["WaistSlot", 6], LEGS: ["LegsSlot", 7], FEET: ["FeetSlot", 8],
  WRIST: ["WristSlot", 9], HANDS: ["HandsSlot", 10], FINGER_1: ["Finger0Slot", 11], FINGER_2: ["Finger1Slot", 12],
  TRINKET_1: ["Trinket0Slot", 13], TRINKET_2: ["Trinket1Slot", 14], BACK: ["BackSlot", 15],
  MAIN_HAND: ["MainHandSlot", 16], OFF_HAND: ["SecondaryHandSlot", 17], RANGED: ["RangedSlot", 18],
  TABARD: ["TabardSlot", 19],
};

function simplifyProfile(p) {
  return {
    name: p.name,
    level: p.level,
    race: nameOf(p.race),
    class: nameOf(p.character_class),
    gender: nameOf(p.gender),
    faction: nameOf(p.faction),
    realm: nameOf(p.realm),
    guild: p.guild ? { name: nameOf(p.guild) } : null,
    title: p.active_title?.display_string ?? null,
    achievementPoints: p.achievement_points ?? null,
    itemLevel: p.equipped_item_level ?? p.average_item_level ?? null,
    xp: p.experience ?? null,
  };
}

function simplifyEquipment(e) {
  return arr(e?.equipped_items).map((it) => {
    const [slot, slotId] = SLOTS[it.slot?.type] ?? [nameOf(it.slot) ?? it.slot?.type, 99];
    return {
      slot, slotId,
      id: it.item?.id ?? null,
      name: nameOf(it),
      quality: QUALITY[it.quality?.type] ?? 1,
      itemLevel: it.level?.value ?? null,
      enchants: arr(it.enchantments).map((x) => x.display_string).filter(Boolean),
      // Adresse de l'icône (item-media) : ajoutée ensuite par addItemIcons.
      icon: null,
    };
  });
}

/* ======================================================================
   Icônes des objets (API "item-media")
   L'API d'équipement ne donne pas directement l'image : chaque objet porte
   un lien vers /data/wow/media/item/<id>, qui renvoie
   { assets: [{ key: "icon", value: "https://render.worldofwarcraft.com/.../icons/56/xxx.jpg" }] }.
   Une icône ne change pas : on la garde 30 jours dans KV ("icon:<id>")
   pour ne pas refaire 19 appels à chaque synchro.
   ====================================================================== */

// Seuls les serveurs d'API Blizzard reçoivent notre jeton OAuth.
const isBlizzardApi = (url) => /^https:\/\/[a-z]{2}\.api\.blizzard\.com\//.test(url);

function itemMediaUrl(env, id, href) {
  // Le lien fourni par l'API contient déjà le bon namespace : on le préfère.
  if (href && isBlizzardApi(href)) return new URL(href);
  const url = new URL(`https://${conf(env, "BNET_REGION")}.api.blizzard.com/data/wow/media/item/${id}`);
  url.searchParams.set("namespace", staticNamespace(env));
  return url;
}

/*
  Renvoie un objet { id: adresse de l'icône ou null } pour une liste d'ID.
  hrefs (facultatif) : { id: lien item-media donné par l'API d'équipement }.
  Les échecs ne bloquent rien : l'objet s'affiche alors sans icône.
*/
async function fetchItemIcons(env, token, ids, hrefs = {}) {
  const icons = {};
  await Promise.all(ids.map(async (id) => {
    const key = `icon:${id}`;
    const cached = env.ADDON_KV ? await env.ADDON_KV.get(key) : null;
    if (cached != null) { icons[id] = cached || null; return; } // "" = pas d'icône connue
    try {
      const response = await fetch(itemMediaUrl(env, id, hrefs[id]), { headers: { Authorization: `Bearer ${token}` } });
      if (!response.ok) { icons[id] = null; return; } // on ne met pas l'échec en cache : on réessaiera
      const data = await response.json();
      const url = arr(data?.assets).find((a) => a.key === "icon")?.value ?? null;
      icons[id] = url;
      if (env.ADDON_KV) await env.ADDON_KV.put(key, url ?? "", { expirationTtl: ICON_TTL_SECONDS });
    } catch {
      icons[id] = null;
    }
  }));
  return icons;
}

// Ajoute le champ "icon" à chaque objet équipé.
async function addItemIcons(env, token, equipment, rawEquipment) {
  const hrefs = {};
  for (const it of arr(rawEquipment?.equipped_items)) {
    if (it.item?.id && it.media?.key?.href) hrefs[it.item.id] = it.media.key.href;
  }
  const ids = [...new Set(equipment.map((e) => e.id).filter((id) => Number.isInteger(id)))];
  const icons = await fetchItemIcons(env, token, ids, hrefs);
  for (const e of equipment) e.icon = icons[e.id] ?? null;
}

/*
  Talents. Format Classic : specialization_groups[].specializations[] avec
  specialization_name, spent_points et talents[]. Format Retail : on se
  contente du nom de la spécialisation active.
*/
function simplifyTalents(s) {
  const group = arr(s?.specialization_groups).find((g) => g.is_active) ?? arr(s?.specialization_groups)[0];
  const trees = arr(group?.specializations).map((sp) => ({
    name: sp.specialization_name ?? nameOf(sp.specialization) ?? "?",
    points: sp.spent_points ?? 0,
    talents: arr(sp.talents).map((t) => ({
      name: nameOf(t.talent) ?? nameOf(t.spell_tooltip?.spell) ?? "?",
      rank: t.talent_rank ?? 1,
    })),
  }));
  const best = trees.reduce((b, t) => (t.points > (b?.points ?? 0) ? t : b), null);
  return { trees, mainTree: best?.name ?? nameOf(s?.active_specialization) ?? null };
}

/*
  Métiers. Classic : primaries[] avec skill_points / max_skill_points.
  Retail : primaries[].tiers[] (un palier par extension). On prend le
  palier le plus avancé. Les recettes connues vont dans "recipes", rangées
  par métier comme le fait l'addon.
*/
function simplifyProfessions(p) {
  const professions = [], recipes = {};
  const add = (entry, secondary) => {
    const name = nameOf(entry.profession) ?? "?";
    const tiers = arr(entry.tiers);
    const tier = tiers.reduce((b, t) => ((t.skill_points ?? 0) >= (b?.skill_points ?? -1) ? t : b), null);
    professions.push({
      name, secondary,
      rank: entry.skill_points ?? tier?.skill_points ?? 0,
      maxRank: entry.max_skill_points ?? tier?.max_skill_points ?? 0,
    });
    const known = [...arr(entry.known_recipes), ...tiers.flatMap((t) => arr(t.known_recipes))];
    if (known.length) recipes[name] = { recipes: known.map((r) => ({ name: nameOf(r), id: r.id ?? null })) };
  };
  arr(p?.primaries).forEach((e) => add(e, false));
  arr(p?.secondaries).forEach((e) => add(e, true));
  return { professions, recipes };
}

function simplifyReputations(r) {
  return arr(r?.reputations).map((x) => ({
    name: nameOf(x.faction) ?? "?",
    standing: x.standing?.name ?? null,
    value: x.standing?.value ?? 0,
    max: x.standing?.max ?? 0,
    tier: x.standing?.tier ?? null,
  }));
}

function simplifyQuests(q) {
  return arr(q?.in_progress).map((x) => ({ id: x.id, title: nameOf(x) ?? `Quête ${x.id}`, state: "inProgress" }));
}

// Pour la future aide aux quêtes (partie 3) on garde tous les ID terminés.
function simplifyCompleted(q) {
  const ids = arr(q?.quests).map((x) => x.id).filter((id) => typeof id === "number");
  return { count: ids.length, ids };
}

function simplifyAchievements(a) {
  const done = arr(a?.achievements)
    .filter((x) => x.completed_timestamp)
    .sort((x, y) => y.completed_timestamp - x.completed_timestamp);
  return {
    points: a?.total_points ?? null,
    count: a?.total_quantity ?? done.length,
    recent: done.slice(0, 15).map((x) => ({
      id: x.id ?? x.achievement?.id ?? null,
      name: nameOf(x.achievement) ?? "?",
      completedAt: toSeconds(x.completed_timestamp),
    })),
  };
}

/*
  Statistiques : l'API renvoie des valeurs sous plusieurs formes
  ({ effective }, { value }, nombre simple). On garde une liste
  { label, value } prête à afficher, dans un ordre lisible.
*/
const STAT_LABELS = [
  ["health", "Points de vie"], ["power", "Ressource"],
  ["strength", "Force"], ["agility", "Agilité"], ["stamina", "Endurance"],
  ["intellect", "Intelligence"], ["spirit", "Esprit"], ["armor", "Armure"],
  ["attack_power", "Puissance d'attaque"], ["spell_power", "Puissance des sorts"],
  ["melee_crit", "Critique mêlée", "%"], ["ranged_crit", "Critique distance", "%"],
  ["spell_crit", "Critique sorts", "%"], ["dodge", "Esquive", "%"], ["parry", "Parade", "%"],
  ["block", "Blocage", "%"], ["defense", "Défense"],
];
function simplifyStatistics(s) {
  if (!s) return [];
  const out = [];
  for (const [key, label, unit] of STAT_LABELS) {
    const v = s[key];
    let value = typeof v === "number" ? v : v?.effective ?? v?.value ?? null;
    if (typeof value !== "number") continue;
    value = unit === "%" ? `${value.toFixed(2)} %` : String(Math.round(value));
    out.push({ label: key === "power" && s.power_type ? nameOf(s.power_type) ?? label : label, value });
  }
  return out;
}

function simplifyMedia(m) {
  const media = {};
  for (const a of arr(m?.assets)) if (a.key && a.value) media[a.key] = a.value;
  // Ancien format : champs directs avatar_url, render_url...
  if (m?.avatar_url) media.avatar = m.avatar_url;
  if (m?.render_url) media.main = m.render_url;
  return media;
}

// Assemble toutes les sections simplifiées.
function simplifyCharacter(raw, errors = {}) {
  const { professions, recipes } = simplifyProfessions(raw.professions);
  const p = raw.profile ?? {};
  return {
    source: "battlenet",
    formatVersion: 1,
    fetchedAt: Math.floor(Date.now() / 1000),
    // Moment de la dernière déconnexion connue : l'API reflète cet état-là.
    lastLogin: toSeconds(p.last_login_timestamp),
    identity: simplifyProfile(p),
    media: simplifyMedia(raw.media),
    equipment: simplifyEquipment(raw.equipment),
    talents: simplifyTalents(raw.specializations),
    professions,
    recipes,
    quests: simplifyQuests(raw.quests),
    completedQuests: simplifyCompleted(raw.completedQuests),
    reputations: simplifyReputations(raw.reputations),
    achievements: simplifyAchievements(raw.achievements),
    stats: simplifyStatistics(raw.statistics),
    errors,
  };
}

/* ======================================================================
   Routes
   ====================================================================== */

async function handleCharacter(request, env, ctx, name, authenticated) {
  const slug = characterSlug(name);
  if (!slug) throw new HttpError(400, "Nom de personnage manquant.");

  /*
    La liste ALLOWED_CHARACTERS ne limite que la lecture SANS jeton
    (PUBLIC_READ). Avec le jeton, on peut consulter n'importe quel personnage.
  */
  const allowedChars = list(env.ALLOWED_CHARACTERS).map(characterSlug);
  if (!authenticated && !allowedChars.includes(slug)) {
    throw new HttpError(403, `« ${name.trim()} » ne fait pas partie des personnages consultables sans code d'accès (variable ALLOWED_CHARACTERS).`);
  }

  const url = new URL(request.url);
  // Sans jeton (lecture publique), on impose le cache : impossible de
  // forcer des appels répétés à Battle.net avec ?fresh=1 ou ?raw=1.
  if (url.searchParams.get("raw") === "1" && authenticated) {
    const { raw, errors } = await fetchCharacterRaw(env, slug);
    return json({ raw, errors });
  }

  /*
    Cache dans KV : la clé expire toute seule après 10 minutes
    (expirationTtl). On ne l'utilise que si la liaison ADDON_KV existe.
    L'API n'est de toute façon mise à jour que 20 à 40 min après la
    déconnexion, inutile de l'interroger plus souvent.
  */
  const cacheKey = `bnet:${slug}`;
  if (env.ADDON_KV && !(url.searchParams.get("fresh") === "1" && authenticated)) {
    const cached = await env.ADDON_KV.get(cacheKey);
    if (cached) return new Response(cached, { headers: { "Content-Type": "application/json; charset=utf-8", "X-Cache": "HIT", "Cache-Control": "no-store" } });
  }

  const { raw, errors, token } = await fetchCharacterRaw(env, slug);
  const character = simplifyCharacter(raw, errors);
  await addItemIcons(env, token, character.equipment, raw.equipment);
  const body = JSON.stringify(character);
  if (env.ADDON_KV) {
    // ctx.waitUntil : l'écriture continue après l'envoi de la réponse.
    const write = Promise.all([
      env.ADDON_KV.put(cacheKey, body, { expirationTtl: CACHE_TTL_SECONDS }),
      rememberKnown(env, character.identity?.name),
    ]);
    if (ctx?.waitUntil) ctx.waitUntil(write); else await write;
  }
  return new Response(body, { headers: { "Content-Type": "application/json; charset=utf-8", "X-Cache": "MISS", "Cache-Control": "no-store" } });
}

/*
  Icônes d'objets à la demande : sert à la PWA quand l'équipement affiché
  vient de l'addon (plus récent que Battle.net) et contient des objets
  dont elle n'a pas encore l'icône. Mêmes droits que /api/character.
*/
async function handleIcons(request, env) {
  const ids = [...new Set(list(new URL(request.url).searchParams.get("ids"))
    .map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (!ids.length) throw new HttpError(400, "Paramètre ids manquant (ex. ?ids=6378,4316).");
  if (ids.length > MAX_ICON_IDS) throw new HttpError(400, `${MAX_ICON_IDS} objets maximum par appel.`);
  const token = await getAccessToken(env);
  return json({ icons: await fetchItemIcons(env, token, ids) });
}

/*
  Mémorise le nom exact (avec ses accents, tel que Battle.net l'écrit)
  d'un personnage trouvé, pour le proposer ensuite dans la PWA. On
  n'écrit dans KV que si le nom est nouveau (les écritures KV sont
  limitées à 1000 par jour sur l'offre gratuite).
*/
async function rememberKnown(env, name) {
  if (!env.ADDON_KV || !name) return;
  const known = await readKnown(env);
  if (known.some((n) => characterSlug(n) === characterSlug(name))) return;
  await env.ADDON_KV.put(KNOWN_KEY, JSON.stringify([name, ...known].slice(0, MAX_KNOWN)));
}

async function readKnown(env) {
  try {
    const list = JSON.parse((await env.ADDON_KV?.get(KNOWN_KEY)) ?? "[]");
    return Array.isArray(list) ? list.filter((n) => typeof n === "string") : [];
  } catch {
    return [];
  }
}

/*
  Noms des personnages du fichier de l'addon. Dans ForeverCompanion.lua,
  ils sont les clés de la table "characters", sous la forme
  ["Nom-Royaume"] = {, indentées de deux tabulations :
    ForeverCompanionDB = {
    	["characters"] = {
    		["Brêle Étendard-Forever"] = {
  On lit ces lignes avec une expression régulière (plus léger que
  d'analyser tout le fichier Lua).
*/
function addonCharacterNames(text) {
  const start = text.search(/^\t\["characters"\] = \{\s*$/m);
  if (start < 0) return [];
  const block = text.slice(start);
  const end = block.search(/^\t\},?\s*$/m);
  const names = [];
  for (const m of (end > 0 ? block.slice(0, end) : block).matchAll(/^\t\t\["([^"\\]+)"\] = \{\s*$/gm)) {
    names.push(m[1].replace(/-[^-]*$/, "")); // retire "-Royaume"
  }
  return names;
}

/*
  Noms connus du relais, pour aider la saisie dans la PWA (accents !).
  Sans jeton : seulement les noms de ALLOWED_CHARACTERS (déjà publics).
  Avec jeton : ceux-là, plus ceux du fichier de l'addon et ceux déjà trouvés.
*/
async function handleCharacters(env, authenticated) {
  const out = [];
  const seen = new Set();
  const add = (name, source) => {
    const slug = characterSlug(name);
    if (!slug || seen.has(slug)) return;
    seen.add(slug);
    out.push({ name: name.trim(), source });
  };
  if (authenticated) {
    for (const n of await readKnown(env)) add(n, "battlenet");
    const addon = env.ADDON_KV ? await env.ADDON_KV.get(ADDON_KEY) : null;
    if (addon) for (const n of addonCharacterNames(addon)) add(n, "addon");
  }
  for (const n of list(env.ALLOWED_CHARACTERS)) add(n, "allowed");
  return json({ characters: out });
}

async function handleAddonGet(env) {
  if (!env.ADDON_KV) throw new HttpError(500, "Liaison KV ADDON_KV manquante sur le relais.");
  // getWithMetadata renvoie la valeur et les métadonnées stockées avec elle.
  const { value, metadata } = await env.ADDON_KV.getWithMetadata(ADDON_KEY);
  if (value == null) throw new HttpError(404, "Aucun fichier reçu du PC pour l'instant. Lancez le script de synchro sur le PC.");
  return new Response(value, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Uploaded-At": String(metadata?.uploadedAt ?? ""),
    },
  });
}

async function handleAddonPut(request, env) {
  if (!env.ADDON_KV) throw new HttpError(500, "Liaison KV ADDON_KV manquante sur le relais.");
  const text = await request.text();
  if (!text.trim()) throw new HttpError(400, "Fichier vide.");
  if (new TextEncoder().encode(text).length > MAX_ADDON_BYTES) throw new HttpError(413, "Fichier trop gros (5 Mo maximum).");
  // Vérification légère : on ne stocke que des SavedVariables de l'addon.
  if (!/^\s*ForeverCompanionDB\s*=/m.test(text)) {
    throw new HttpError(400, "Ce n'est pas un fichier ForeverCompanion.lua (ForeverCompanionDB absent).");
  }
  const uploadedAt = Math.floor(Date.now() / 1000);
  await env.ADDON_KV.put(ADDON_KEY, text, { metadata: { uploadedAt, size: text.length } });
  return json({ ok: true, uploadedAt, size: text.length });
}

function handleHealth(env, authenticated) {
  // On indique seulement si chaque réglage est présent, jamais sa valeur.
  return json({
    ok: true,
    authenticated,
    publicRead: publicReadEnabled(env),
    battlenet: Boolean(env.BNET_CLIENT_ID && env.BNET_CLIENT_SECRET),
    kv: Boolean(env.ADDON_KV),
    namespace: conf(env, "BNET_NAMESPACE"),
    staticNamespace: staticNamespace(env),
    region: conf(env, "BNET_REGION"),
  });
}

/*
  Lecture publique : les données Battle.net d'un personnage sont déjà
  publiques (comme sur l'Armurerie). Si PUBLIC_READ vaut "true", on les
  sert sans jeton, mais SEULEMENT si ALLOWED_CHARACTERS est rempli (sinon
  n'importe qui pourrait utiliser votre clé pour n'importe quel personnage).
  Le fichier de l'addon (sacs, or) et l'envoi depuis le PC exigent
  toujours le jeton.
*/
function publicReadEnabled(env) {
  return conf(env, "PUBLIC_READ").toLowerCase() === "true" && list(env.ALLOWED_CHARACTERS).length > 0;
}

async function route(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "");

  const auth = request.headers.get("Authorization") ?? "";
  const authenticated = Boolean(env.SYNC_TOKEN) && safeEqual(auth, `Bearer ${env.SYNC_TOKEN}`);
  const requireToken = () => {
    if (authenticated) return;
    if (!env.SYNC_TOKEN) throw new HttpError(500, "Secret SYNC_TOKEN manquant sur le relais.");
    throw new HttpError(401, "Jeton de synchro invalide.");
  };
  // Un jeton envoyé mais faux est toujours refusé, même en lecture publique.
  if (auth) requireToken();
  else if (!publicReadEnabled(env)) requireToken();

  const m = /^\/api\/character\/([^/]+)$/.exec(path);
  if (path === "/api/health" && request.method === "GET") return handleHealth(env, authenticated);
  if (m && request.method === "GET") return handleCharacter(request, env, ctx, decodeURIComponent(m[1]), authenticated);
  if (path === "/api/icons" && request.method === "GET") return handleIcons(request, env);
  if (path === "/api/characters" && request.method === "GET") return handleCharacters(env, authenticated);
  requireToken(); // tout le reste exige le jeton
  if (path === "/api/addon" && request.method === "GET") return handleAddonGet(env);
  if (path === "/api/addon" && request.method === "PUT") return handleAddonPut(request, env);
  throw new HttpError(404, "Route inconnue.");
}

export default {
  async fetch(request, env, ctx) {
    const cors = corsHeaders(request, env);
    // Requête "preflight" : le navigateur demande la permission avant
    // d'envoyer une requête avec l'en-tête Authorization.
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    let response;
    try {
      response = await route(request, env, ctx);
    } catch (err) {
      if (!(err instanceof HttpError)) console.error(err); // visible dans les journaux Cloudflare
      response = error(err.status ?? 500, err instanceof HttpError ? err.message : "Erreur interne du relais.");
    }
    // On ajoute les en-têtes CORS à toutes les réponses, erreurs comprises,
    // sinon la PWA ne pourrait même pas lire le message d'erreur.
    const headers = new Headers(response.headers);
    for (const [k, v] of Object.entries(cors)) headers.set(k, v);
    return new Response(response.body, { status: response.status, headers });
  },
};
