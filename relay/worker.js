/*
  Forever Companion - relay/worker.js
  Relais Cloudflare Worker entre la PWA (téléphone) et :
    1. l'API Battle.net Profile (qui exige une clé secrète) ;
    2. le dernier fichier ForeverCompanion.lua envoyé par le PC.

  Pourquoi un relais ? La clé Battle.net (client id + secret) donne accès à
  l'API au nom de son propriétaire. Si on la mettait dans la PWA, n'importe
  qui pourrait la lire dans le code source. Ici elle reste sur Cloudflare,
  dans des "secrets" que personne ne peut relire, pas même nous.

  Mode public (par défaut) : comme une appli publique, n'importe qui peut
  consulter n'importe quel personnage SANS code d'accès. Les données
  Battle.net d'un personnage sont de toute façon publiques (Armurerie).
  Pour éviter les abus de votre clé Battle.net :
    - les réponses sont gardées 10 min en cache (un même perso consulté
      100 fois = 1 seul appel à Battle.net) ;
    - chaque adresse IP est limitée (voir RATE_LIMIT_PER_MINUTE et
      BNET_LIMIT_PER_10_MIN plus bas) ; au-delà, réponse 429.
  Le code d'accès (SYNC_TOKEN) ne sert plus qu'au fichier de l'addon
  (sacs, or), envoyé par le PC : lui reste privé.

  Jumelage (recommandé, sans SYNC_TOKEN) : l'addon crée un code de
  jumelage (/fc en jeu) rangé dans ForeverCompanion.lua. Le script du PC
  l'y lit et envoie le fichier avec ce code ; le téléphone le récupère
  avec le même code. Chaque code a son propre emplacement : plusieurs
  joueurs peuvent utiliser le même relais sans voir les sacs des autres.
  Le relais ne garde qu'une empreinte SHA-256 du code, jamais le code.

  Routes (lecture libre, sauf /api/addon qui exige toujours l'en-tête
  Authorization: Bearer <SYNC_TOKEN> ; avec PRIVATE="true", tout l'exige) :
    GET  /api/health                  vérifie la configuration (sans rien révéler)
    GET  /api/character/<nom>         données Battle.net simplifiées (cache 10 min)
         ?fresh=1   ignore le cache   ?raw=1   renvoie les réponses brutes (débogage)
    GET  /api/icons?ids=1,2,3         icônes d'objets (item-media), 40 ID maximum (cache 30 jours,
                                      20 nouvelles icônes au plus par appel, les autres = null)
    GET  /api/characters              noms de personnages connus, pour aider la saisie dans la PWA
                                      (sans jeton : ceux déjà trouvés et ALLOWED_CHARACTERS)
    GET  /api/guild/<nom>             guilde du personnage <nom> et liste de ses membres (cache 10 min)
         ?raw=1   renvoie les réponses brutes (débogage, avec le jeton seulement)
    GET  /api/addon                   dernier ForeverCompanion.lua reçu (texte)
    PUT  /api/addon                   envoie un nouveau ForeverCompanion.lua (script PC)
    GET  /api/pair                    fichier de l'addon envoyé avec ce code de jumelage
    PUT  /api/pair                    envoi du fichier par le script PC (code lu dans le fichier)
         Ces deux routes exigent l'en-tête X-Pair-Code: <code>, pas de jeton.

  Configuration dans le tableau de bord Cloudflare (voir docs/SYNC.md) :
    Secrets   : BNET_CLIENT_ID, BNET_CLIENT_SECRET, SYNC_TOKEN
    Variables : ALLOWED_ORIGINS     adresses autorisées de la PWA, séparées par des virgules
                ALLOWED_CHARACTERS  (facultatif) noms proposés dans l'appli, séparés par des virgules
                                    (ne limite plus rien : tous les personnages sont lisibles)
                PRIVATE             (facultatif) "true" : relais privé, tout exige le jeton
                RATE_LIMIT_PER_MINUTE (facultatif) requêtes par minute et par IP sans jeton, 60 par défaut
                BNET_LIMIT_PER_10_MIN (facultatif) appels réels à Battle.net (hors cache) par IP
                                    et par tranche de 10 min, sans jeton, 20 par défaut
                PAIR_PUT_PER_10_MIN / PAIR_PUT_PER_DAY (facultatif) envois de fichier jumelé
                                    par IP : 30 par 10 min et 300 par jour par défaut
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
const MAX_ADDON_BYTES = 2 * 1024 * 1024; // 2 Mo maximum pour ForeverCompanion.lua (un vrai fichier fait quelques centaines de Ko)
const ADDON_KEY = "addon:savedvariables";
const ICON_TTL_SECONDS = 30 * 24 * 3600; // une icône d'objet ne change pour ainsi dire jamais
const MAX_ICON_IDS = 40;                 // limite par appel à /api/icons
/*
  Appels par requête : l'offre gratuite de Cloudflare n'autorise que 50
  "sous-requêtes" par requête reçue, et chaque appel au cache (match / put)
  compte autant qu'un fetch(). Au-delà, Cloudflare lève une exception :
  c'était l'« erreur interne du relais » sur les persos de haut niveau
  (19 objets + une trentaine de talents = plus de 100 appels).
  Budget d'une fiche : 4 (limites par IP) + 1 (cache) + 1 (jeton) + 10
  (sections) + 2 (listes d'icônes) + MAX_ICON_FETCHES + 2 (listes) + 1 = 41.
*/
const MAX_ICON_FETCHES = 20;             // icônes demandées à Battle.net par requête, au plus
const MAX_ICON_MAP = 2000;               // icônes gardées par liste (les plus récentes)
const INCOMPLETE_CACHE_TTL = 60;         // fiche à laquelle il manque des icônes : gardée 1 min seulement
const KNOWN_KEY = "known:characters";    // noms des personnages déjà trouvés sur Battle.net
const MAX_KNOWN = 3000; // noms proposés par l'autocomplétion de la PWA
const PUBLIC_FRESH_MIN_AGE = 120;        // sans jeton, ?fresh=1 n'est suivi que si le cache a plus de 2 min
const PAIR_TTL_SECONDS = 90 * 24 * 3600; // un fichier jumelé non renvoyé depuis 90 jours est effacé
const PAIR_PUT_PER_10_MIN = 30;          // envois par IP et par tranche de 10 min (un /reload = 1 envoi)
const PAIR_PUT_PER_DAY = 300;            // envois par IP et par jour : protège les 1000 écritures KV quotidiennes gratuites
const MAX_NAME_LENGTH = 48;              // un nom de personnage Forever (prénom + nom) est bien plus court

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
  Slug demandé par un visiteur : lettres (accents compris), chiffres,
  tirets et apostrophes seulement, et pas trop long. Sans ce contrôle, un
  nom comme ".." remonterait d'un dossier dans l'adresse de l'API
  Battle.net (/profile/wow/character/.. devient /profile/wow/), et un nom
  géant remplirait le cache pour rien.
*/
function requireSlug(name) {
  const slug = characterSlug(name);
  if (!slug) throw new HttpError(400, "Nom de personnage manquant.");
  if (slug.length > MAX_NAME_LENGTH || !/^[\p{L}\p{N}'-]+$/u.test(slug) || !/[\p{L}\p{N}]/u.test(slug)) {
    throw new HttpError(400, "Nom de personnage invalide (lettres, espaces, tirets et apostrophes seulement).");
  }
  return slug;
}

/*
  Nom complet du personnage. Sur Forever, un nom peut contenir une
  espace (« Maelok Sorciédok »), mais Battle.net ne renvoie parfois que
  le premier mot dans identity.name (« Maelok »). Enregistrer ce nom
  court ferait chercher ensuite « maelok », qui n'existe pas.
  - asked   : nom demandé (celui qui a permis de trouver le perso) ;
  - apiName : nom renvoyé par Battle.net.
  Si les deux désignent le même perso (même slug), on garde celui de
  Battle.net (vraies majuscules). Sinon, on complète le nom de
  Battle.net avec les mots manquants du nom demandé.
*/
function fullCharacterName(asked, apiName) {
  const words = String(asked ?? "").normalize("NFC").trim().split(/[\s-]+/).filter(Boolean);
  const capital = (w) => w.charAt(0).toLocaleUpperCase("fr") + w.slice(1);
  const api = String(apiName ?? "").normalize("NFC").trim();
  if (!api) return words.map(capital).join(" ");
  if (characterSlug(api) === characterSlug(words.join(" "))) return api;
  const apiWords = api.split(/\s+/);
  if (characterSlug(words.slice(0, apiWords.length).join(" ")) === characterSlug(api)) {
    return [api, ...words.slice(apiWords.length).map(capital)].join(" ");
  }
  return words.map(capital).join(" ");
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
    "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Pair-Code",
    "Access-Control-Expose-Headers": "X-Uploaded-At, X-Cache, Retry-After",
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
    // path : adresse de la guilde dans l'API (voir guildPath), pour /api/guild.
    guild: p.guild ? { name: nameOf(p.guild), path: guildPath(p.guild, p.realm) } : null,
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
      tooltip: itemTooltip(it),
    };
  });
}

/*
  Infobulle d'un objet, comme dans le jeu. L'API d'équipement donne déjà
  tout le texte, traduit dans la langue demandée (BNET_LOCALE) : on garde
  seulement les chaînes à afficher, dans l'ordre de l'infobulle du jeu.
  Les couleurs { r, g, b, a } deviennent du texte CSS "#rrggbb".
*/
const hex = (c) => (c && typeof c.r === "number"
  ? "#" + [c.r, c.g, c.b].map((v) => Math.max(0, Math.min(255, v)).toString(16).padStart(2, "0")).join("")
  : null);
const text = (v) => (typeof v === "string" ? v : v?.display_string ?? null);

function itemTooltip(it) {
  const req = it.requirements ?? {};
  const set = it.set;
  const weapon = it.weapon;
  const tip = {
    nameDescription: text(it.name_description),
    binding: nameOf(it.binding),
    unique: it.unique_equipped ? (typeof it.unique_equipped === "string" ? it.unique_equipped : "Unique - Équipé") : null,
    slotName: nameOf(it.inventory_type),
    subclass: it.is_subclass_hidden ? null : nameOf(it.item_subclass),
    weapon: weapon ? {
      damage: text(weapon.damage),
      speed: text(weapon.attack_speed),
      dps: text(weapon.dps),
    } : null,
    armor: text(it.armor) ?? text(it.armor?.display),
    // Stats de base (blanc) et bonus d'équipement (vert) : la couleur vient de l'API.
    stats: arr(it.stats).map((st) => ({
      text: text(st.display) ?? (st.value != null ? `+${st.value} ${nameOf(st.type) ?? ""}`.trim() : null),
      color: hex(st.display?.color),
      negated: Boolean(st.is_negated),
    })).filter((st) => st.text),
    durability: text(it.durability),
    requirements: [
      text(req.level), text(req.playable_classes), text(req.playable_races),
      text(req.skill), text(req.reputation), text(req.ability),
    ].filter(Boolean),
    spells: arr(it.spells).map((sp) => ({ text: sp.description ?? nameOf(sp.spell), color: hex(sp.display_color) })).filter((sp) => sp.text),
    set: set ? {
      name: text(set) ?? nameOf(set.item_set),
      items: arr(set.items).map((x) => ({ name: nameOf(x.item), equipped: Boolean(x.is_equipped) })),
      effects: arr(set.effects).map((x) => ({ text: x.display_string, active: Boolean(x.is_active) })).filter((x) => x.text),
    } : null,
    description: typeof it.description === "string" ? it.description : null,
    sellPrice: it.sell_price?.value ?? null, // en pièces de cuivre
  };
  // On retire les champs vides pour garder la réponse légère.
  return Object.fromEntries(Object.entries(tip).filter(([, v]) => v != null && !(Array.isArray(v) && !v.length)));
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

function mediaUrl(env, kind, id, href) {
  // Le lien fourni par l'API contient déjà le bon namespace : on le préfère.
  if (href && isBlizzardApi(href)) return new URL(href);
  const url = new URL(`https://${conf(env, "BNET_REGION")}.api.blizzard.com/data/wow/media/${kind}/${id}`);
  url.searchParams.set("namespace", staticNamespace(env));
  return url;
}

/*
  Renvoie un objet { id: adresse de l'icône ou null } pour une liste d'ID.
  hrefs (facultatif) : { id: lien item-media donné par l'API d'équipement }.
  Les échecs ne bloquent rien : l'objet s'affiche alors sans icône.
*/
async function fetchItemIcons(env, token, ids, hrefs = {}, options = {}) {
  return fetchIcons(env, token, "item", ids, hrefs, options);
}

/*
  Version générale : kind = "item" (objets) ou "spell" (sorts, donc talents).
  Toutes les icônes connues d'un type sont rangées ensemble, dans UNE seule
  entrée du cache Cloudflare ("icons:item" ou "icons:spell", voir
  cacheGet) : lire ou compléter la liste coûte 1 appel, quel que soit le
  nombre d'objets. Avant, chaque icône avait sa propre entrée (2 appels
  par icône), ce qui dépassait la limite de 50 appels par requête.
  La liste est une suite de paires [id, adresse] ("" = pas d'icône), les
  plus récentes à la fin ; on garde les MAX_ICON_MAP dernières.
  Options :
  - loadOnly : aucun appel à Battle.net, seulement les icônes déjà
    connues ; missing reçoit les ID absents de la liste ;
  - budget : { left } partagé entre plusieurs appels, nombre d'icônes
    qu'on peut encore demander à Battle.net dans cette requête ;
  - skipped : reçoit les ID non demandés faute de budget (ils seront
    demandés lors d'une prochaine requête).
  Les échecs ne bloquent rien : l'objet s'affiche alors sans icône.
*/
const ICON_MAP_KEYS = { item: "icons:item", spell: "icons:spell" };

async function readIconMap(env, kind) {
  try {
    const pairs = JSON.parse((await cacheGet(env, ICON_MAP_KEYS[kind])) ?? "[]");
    // new Map(paires) : garde l'ordre d'ajout (contrairement à un objet,
    // qui range les clés numériques dans l'ordre croissant).
    return new Map(arr(pairs).filter((x) => Array.isArray(x) && Number.isInteger(x[0]) && typeof x[1] === "string"));
  } catch {
    return new Map(); // liste illisible : on repart de zéro
  }
}

async function fetchIcons(env, token, kind, ids, hrefs = {}, { loadOnly = false, missing = [], budget = null, skipped = [] } = {}) {
  const icons = {};
  const known = await readIconMap(env, kind);
  const todo = [];
  for (const id of ids) {
    if (known.has(id)) icons[id] = known.get(id) || null;
    else if (loadOnly) missing.push(id);
    else todo.push(id);
  }
  if (!todo.length) return icons;

  // On prend dans le budget tout de suite (avant tout await), pour que deux
  // appels lancés en parallèle ne dépensent pas les mêmes unités.
  const room = budget ? Math.max(0, budget.left) : MAX_ICON_FETCHES;
  const batch = todo.slice(0, room);
  if (budget) budget.left -= batch.length;
  for (const id of todo.slice(batch.length)) { icons[id] = null; skipped.push(id); }

  let added = 0;
  await Promise.all(batch.map(async (id) => {
    icons[id] = null;
    try {
      const response = await fetch(mediaUrl(env, kind, id, hrefs[id]), { headers: { Authorization: `Bearer ${token}` } });
      if (!response.ok) return; // on ne retient pas l'échec : on réessaiera
      const data = await response.json();
      const url = arr(data?.assets).find((a) => a.key === "icon")?.value ?? null;
      icons[id] = url;
      known.delete(id); // la remettre à la fin (la plus récente)
      known.set(id, url ?? "");
      added++;
    } catch {
      /* icône absente cette fois-ci */
    }
  }));
  if (added) {
    const pairs = [...known].slice(-MAX_ICON_MAP);
    await cachePut(env, ICON_MAP_KEYS[kind], JSON.stringify(pairs), ICON_TTL_SECONDS);
  }
  return icons;
}

// Ajoute le champ "icon" à chaque talent (icône du sort lié, API spell-media).
// Renvoie le nombre d'icônes laissées pour plus tard (budget épuisé).
async function addTalentIcons(env, token, talents, budget) {
  const all = arr(talents?.trees).flatMap((tr) => arr(tr.talents));
  const ids = [...new Set(all.map((t) => t.spellId).filter((id) => Number.isInteger(id)))];
  if (!ids.length) return 0;
  const skipped = [];
  const icons = await fetchIcons(env, token, "spell", ids, {}, { budget, skipped });
  for (const t of all) t.icon = icons[t.spellId] ?? null;
  return skipped.length;
}

// Ajoute le champ "icon" à chaque objet équipé.
// Renvoie le nombre d'icônes laissées pour plus tard (budget épuisé).
async function addItemIcons(env, token, equipment, rawEquipment, budget) {
  const hrefs = {};
  for (const it of arr(rawEquipment?.equipped_items)) {
    if (it.item?.id && it.media?.key?.href) hrefs[it.item.id] = it.media.key.href;
  }
  const ids = [...new Set(equipment.map((e) => e.id).filter((id) => Number.isInteger(id)))];
  const skipped = [];
  const icons = await fetchItemIcons(env, token, ids, hrefs, { budget, skipped });
  for (const e of equipment) e.icon = icons[e.id] ?? null;
  return skipped.length;
}

/*
  Talents. Format Classic : specialization_groups[].specializations[] avec
  specialization_name, spent_points et talents[]. Chaque talent porte un
  "spell_tooltip" : le sort lié (son ID sert à trouver l'icône) et le texte
  de l'infobulle du jeu (description, coût, portée, incantation, recharge).
  Format Retail : on se contente du nom de la spécialisation active.
*/
function simplifyTalent(t) {
  const tt = t.spell_tooltip ?? {};
  const talent = {
    name: nameOf(t.talent) ?? nameOf(tt.spell) ?? "?",
    rank: t.talent_rank ?? 1,
    spellId: tt.spell?.id ?? null,
    description: tt.description ?? null,
    cost: text(tt.power_cost),
    range: text(tt.range),
    castTime: text(tt.cast_time),
    cooldown: text(tt.cooldown),
    icon: null, // ajoutée ensuite par addTalentIcons
  };
  return Object.fromEntries(Object.entries(talent).filter(([k, v]) => v != null || k === "icon"));
}

function simplifyTalents(s) {
  const group = arr(s?.specialization_groups).find((g) => g.is_active) ?? arr(s?.specialization_groups)[0];
  const trees = arr(group?.specializations).map((sp) => ({
    name: sp.specialization_name ?? nameOf(sp.specialization) ?? "?",
    points: sp.spent_points ?? 0,
    talents: arr(sp.talents).map(simplifyTalent),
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

// Toutes les quêtes terminées : leurs ID, et leur nom quand Battle.net le
// donne (names[id] = "Titre"), pour l'onglet Quêtes de l'appli.
function simplifyCompleted(q) {
  const list = arr(q?.quests).filter((x) => typeof x?.id === "number");
  const names = {};
  for (const x of list) {
    const name = nameOf(x);
    if (name) names[x.id] = name;
  }
  return { count: list.length, ids: list.map((x) => x.id), names };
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
  /*
    safe(section, fn, vide) : si Battle.net renvoie une forme inattendue
    pour une section, on note l'erreur dans "errors" et on met une valeur
    vide, au lieu de faire échouer toute la fiche (erreur 500).
  */
  const safe = (section, fn, empty) => {
    try {
      return fn();
    } catch (err) {
      console.error(`section ${section} :`, err);
      errors[section] = `format inattendu (${err?.message ?? err})`;
      return empty;
    }
  };
  const { professions, recipes } = safe("professions", () => simplifyProfessions(raw.professions), { professions: [], recipes: {} });
  const p = raw.profile ?? {};
  return {
    source: "battlenet",
    formatVersion: 1,
    fetchedAt: Math.floor(Date.now() / 1000),
    // Moment de la dernière déconnexion connue : l'API reflète cet état-là.
    lastLogin: toSeconds(p.last_login_timestamp),
    identity: simplifyProfile(p),
    media: safe("media", () => simplifyMedia(raw.media), {}),
    equipment: safe("equipment", () => simplifyEquipment(raw.equipment), []),
    talents: safe("specializations", () => simplifyTalents(raw.specializations), { trees: [], mainTree: null }),
    professions,
    recipes,
    quests: safe("quests", () => simplifyQuests(raw.quests), []),
    completedQuests: safe("completedQuests", () => simplifyCompleted(raw.completedQuests), { count: 0, ids: [], names: {} }),
    reputations: safe("reputations", () => simplifyReputations(raw.reputations), []),
    achievements: safe("achievements", () => simplifyAchievements(raw.achievements), { points: null, count: 0, recent: [] }),
    stats: safe("statistics", () => simplifyStatistics(raw.statistics), []),
    errors,
  };
}

/* ======================================================================
   Guilde (API "guild" et "guild roster")
   La fiche d'un perso contient une référence à sa guilde :
     guild: { name, id, key: { href: "https://eu.api.blizzard.com/data/wow/guild/<royaume>/<guilde>?namespace=..." } }
   On en garde le chemin après /data/wow/guild/ ("<royaume>/<guilde>").
   Forever n'a pas vraiment de royaumes (voir CHARACTER_PATH) : plutôt que
   de deviner la forme de l'adresse, on suit celle que donne Battle.net.
   ====================================================================== */

const GUILD_PREFIX = "/data/wow/guild/";
// Un morceau de chemin acceptable : lettres (accents compris), chiffres, tiret, apostrophe.
const SAFE_SEGMENT = /^[\p{L}\p{N}'-]+$/u;

/*
  Chemin de la guilde ("forever/tasty-skulls") à partir de la référence
  donnée par la fiche du perso. Sans lien exploitable, on le fabrique avec
  le royaume et le nom de la guilde. Renvoie null si rien ne convient.
*/
function guildPath(ref, characterRealm) {
  const href = ref?.key?.href;
  if (href && isBlizzardApi(href)) {
    const path = new URL(href).pathname;
    if (path.startsWith(GUILD_PREFIX)) {
      const segments = path.slice(GUILD_PREFIX.length).split("/").filter(Boolean).map((x) => decodeURIComponent(x));
      if (segments.length && segments.length <= 2 && segments.every((x) => SAFE_SEGMENT.test(x))) return segments.join("/");
    }
  }
  const realm = ref?.realm?.slug ?? characterRealm?.slug ?? null;
  const name = characterSlug(nameOf(ref));
  if (!name) return null;
  const segments = realm ? [realm, name] : [name];
  return segments.every((x) => SAFE_SEGMENT.test(x)) ? segments.join("/") : null;
}

// Noms de rang : l'API ne donne que leur numéro (0 = maître de guilde).
const rankName = (rank) => (rank === 0 ? "Maître de guilde" : typeof rank === "number" ? `Rang ${rank}` : null);

/*
  Nom d'un membre. Comme pour la fiche (voir fullCharacterName), le nom
  renvoyé peut être tronqué au premier mot. Le lien vers sa fiche, lui,
  contient le nom complet ("/profile/wow/character/maelok-sorciédok") :
  on s'en sert pour retrouver les mots manquants.
*/
function memberSlug(character) {
  const href = character?.key?.href;
  if (href && isBlizzardApi(href)) {
    const last = new URL(href).pathname.split("/").filter(Boolean).pop();
    if (last) return characterSlug(decodeURIComponent(last));
  }
  return characterSlug(character?.name);
}

function simplifyGuild(guild, roster, errors = {}) {
  const members = arr(roster?.members).map((m) => {
    const ch = m.character ?? {};
    const slug = memberSlug(ch);
    return {
      name: fullCharacterName(slug, ch.name),
      slug,
      level: ch.level ?? null,
      classId: ch.playable_class?.id ?? null,
      // Le roster ne donne souvent que l'ID de la classe et de la race : la PWA les traduit.
      className: nameOf(ch.playable_class) ?? null,
      raceId: ch.playable_race?.id ?? null,
      raceName: nameOf(ch.playable_race) ?? null,
      rank: typeof m.rank === "number" ? m.rank : null,
      rankName: rankName(m.rank),
    };
  }).filter((m) => m.slug);
  // Tri : rang (0 en premier), puis niveau décroissant, puis nom.
  members.sort((a, b) => (a.rank ?? 99) - (b.rank ?? 99) || (b.level ?? 0) - (a.level ?? 0) || a.name.localeCompare(b.name, "fr"));
  return {
    source: "battlenet",
    fetchedAt: Math.floor(Date.now() / 1000),
    name: guild?.name ?? nameOf(roster?.guild) ?? null,
    faction: nameOf(guild?.faction) ?? nameOf(roster?.guild?.faction) ?? null,
    realm: nameOf(guild?.realm) ?? nameOf(roster?.guild?.realm) ?? null,
    memberCount: guild?.member_count ?? members.length,
    achievementPoints: guild?.achievement_points ?? null,
    createdAt: toSeconds(guild?.created_timestamp),
    members,
    errors,
  };
}

/*
  Chemin de la guilde d'un perso. Ordre de recherche, du moins coûteux au
  plus coûteux :
    1. sa fiche déjà en cache (bnet:<slug>) ;
    2. le chemin déjà trouvé (guildof:<slug>) ;
    3. sinon, un seul appel à Battle.net : la fiche principale du perso.
  "" = le perso n'a pas de guilde (gardé en cache aussi).
*/
async function guildPathOf(request, env, slug, authenticated) {
  const cachedChar = await cacheGet(env, `bnet:${slug}`);
  if (cachedChar) {
    try {
      const c = JSON.parse(cachedChar);
      if (!c.identity?.guild) return "";
      if (c.identity.guild.path) return c.identity.guild.path;
    } catch { /* copie illisible : on passe à la suite */ }
  }
  const known = await cacheGet(env, `guildof:${slug}`);
  if (known != null) return known;

  if (!authenticated) await rateLimit(request, env, "bnet", num(env, "BNET_LIMIT_PER_10_MIN", 20), 600);
  const token = await getAccessToken(env);
  let profile;
  try {
    profile = await fetchSection(env, token, characterBaseUrl(env, slug), "");
  } catch (err) {
    if (err.status === 404) throw new HttpError(404, `Personnage « ${slug} » introuvable.`);
    throw new HttpError(502, `Battle.net indisponible (${err.message}).`);
  }
  const path = profile.guild ? guildPath(profile.guild, profile.realm) ?? "" : "";
  await cachePut(env, `guildof:${slug}`, path, CACHE_TTL_SECONDS);
  return path;
}

async function handleGuild(request, env, ctx, name, authenticated) {
  const slug = requireSlug(name);
  const path = await guildPathOf(request, env, slug, authenticated);
  if (!path) throw new HttpError(404, "Ce personnage n'a pas de guilde.");

  const url = new URL(request.url);
  const wantsRaw = url.searchParams.get("raw") === "1" && authenticated;
  const cacheKey = `guild:${path}`;
  if (!wantsRaw) {
    const cached = await cacheGet(env, cacheKey);
    if (cached) return new Response(cached, { headers: { "Content-Type": "application/json; charset=utf-8", "X-Cache": "HIT", "Cache-Control": "no-store" } });
  }

  // Deux appels à Battle.net (guilde + membres), comptés comme un seul pour la limite par IP.
  if (!authenticated) await rateLimit(request, env, "bnet", num(env, "BNET_LIMIT_PER_10_MIN", 20), 600);
  const token = await getAccessToken(env);
  const base = `https://${conf(env, "BNET_REGION")}.api.blizzard.com${GUILD_PREFIX}${path.split("/").map(encodeURIComponent).join("/")}`;
  const [guild, roster] = await Promise.allSettled([fetchSection(env, token, base, ""), fetchSection(env, token, base, "/roster")]);
  if (wantsRaw) {
    return json({ path, guild: guild.value ?? guild.reason?.message, roster: roster.value ?? roster.reason?.message });
  }
  // Sans la guilde NI ses membres, il n'y a rien à montrer.
  if (guild.status === "rejected" && roster.status === "rejected") {
    if (guild.reason?.status === 404) throw new HttpError(404, "Guilde introuvable sur Battle.net (elle peut mettre un moment à apparaître).");
    throw new HttpError(502, `Battle.net indisponible (${guild.reason?.message}).`);
  }
  const errors = {};
  if (guild.status === "rejected") errors.guild = guild.reason?.message ?? "erreur";
  if (roster.status === "rejected") errors.roster = roster.reason?.message ?? "erreur";
  const body = JSON.stringify({ path, ...simplifyGuild(guild.value, roster.value, errors) });
  const write = cachePut(env, cacheKey, body, CACHE_TTL_SECONDS);
  if (ctx?.waitUntil) ctx.waitUntil(write); else await write;
  return new Response(body, { headers: { "Content-Type": "application/json; charset=utf-8", "X-Cache": "MISS", "Cache-Control": "no-store" } });
}

/* ======================================================================
   Routes
   ====================================================================== */

/* ======================================================================
   Cache et limite de requêtes
   ====================================================================== */

// Nombre entier lu dans la configuration, avec valeur par défaut.
const num = (env, key, def) => {
  const n = Number.parseInt(env[key], 10);
  return Number.isFinite(n) && n > 0 ? n : def;
};

/*
  Cache des réponses Battle.net. Sur Cloudflare, on utilise la "Cache API"
  (caches.default) : gratuite et sans limite d'écritures, contrairement à
  KV (1000 écritures par jour sur l'offre gratuite), ce qui compte quand
  tout le monde peut consulter n'importe quel perso. Ce cache est propre
  à chaque centre de données Cloudflare, ce qui suffit ici. Hors
  Cloudflare (tests), on se rabat sur KV.
  La Cache API range des Response sous une adresse : on en fabrique une
  fictive à partir de la clé.
*/
const cacheUrl = (key) => `https://forever-relay.cache/${encodeURIComponent(key)}`;

// Le cache n'est qu'une aide : s'il échoue (panne, limite d'appels
// atteinte...), on fait comme s'il était vide au lieu de tout faire échouer.
async function cacheGet(env, key) {
  try {
    const cache = globalThis.caches?.default;
    if (cache) {
      const hit = await cache.match(cacheUrl(key));
      return hit ? await hit.text() : null;
    }
    return env.ADDON_KV ? await env.ADDON_KV.get(key) : null;
  } catch (err) {
    console.warn(`cache illisible (${key}) :`, err?.message ?? err);
    return null;
  }
}

async function cachePut(env, key, body, ttl) {
  try {
    const cache = globalThis.caches?.default;
    if (cache) {
      await cache.put(cacheUrl(key), new Response(body, { headers: { "Cache-Control": `max-age=${ttl}` } }));
    } else if (env.ADDON_KV) {
      await env.ADDON_KV.put(key, body, { expirationTtl: ttl });
    }
  } catch (err) {
    console.warn(`cache non écrit (${key}) :`, err?.message ?? err);
  }
}

/*
  Limite de requêtes par adresse IP ("fenêtre fixe") : on compte les
  requêtes de chaque IP par tranche de "windowSeconds" secondes. Au-delà
  de "max", on répond 429 (Too Many Requests) avec l'en-tête Retry-After.
  Cloudflare donne l'IP du visiteur dans l'en-tête CF-Connecting-IP.
  Le compteur est rangé dans la Cache API : ce n'est pas parfaitement
  exact (deux requêtes simultanées peuvent lire la même valeur), mais
  cela suffit à freiner un abus, sans rien payer.
  Hors Cloudflare (tests), le compteur est gardé en mémoire, à part pour
  chaque "env" (WeakMap : une table dont les clés sont des objets).
*/
const memoryCounters = new WeakMap();

async function rateLimit(request, env, bucket, max, windowSeconds) {
  const ip = request.headers.get("CF-Connecting-IP") ?? "inconnue";
  const now = Math.floor(Date.now() / 1000);
  const windowId = Math.floor(now / windowSeconds);
  const key = `${bucket}:${ip}:${windowId}`;
  const retryAfter = (windowId + 1) * windowSeconds - now;
  let count;
  const cache = globalThis.caches?.default;
  if (cache) {
    try {
      const old = await cache.match(cacheUrl(`rate:${key}`));
      count = (old ? Number(await old.text()) || 0 : 0) + 1;
      await cache.put(cacheUrl(`rate:${key}`), new Response(String(count), { headers: { "Cache-Control": `max-age=${retryAfter + 1}` } }));
    } catch {
      count = 1; // compteur indisponible : on laisse passer plutôt que de tout bloquer
    }
  } else {
    if (!memoryCounters.has(env)) memoryCounters.set(env, new Map());
    const counters = memoryCounters.get(env);
    count = (counters.get(key) ?? 0) + 1;
    counters.set(key, count);
  }
  if (count > max) {
    const err = new HttpError(429, `Trop de demandes depuis votre connexion. Réessayez dans ${Math.ceil(retryAfter / 60)} min.`);
    err.retryAfter = retryAfter;
    throw err;
  }
}

async function handleCharacter(request, env, ctx, name, authenticated) {
  const slug = requireSlug(name);

  const url = new URL(request.url);
  // ?raw=1 (débogage) : réservé au propriétaire du relais.
  if (url.searchParams.get("raw") === "1" && authenticated) {
    const { raw, errors } = await fetchCharacterRaw(env, slug);
    return json({ raw, errors });
  }

  /*
    Cache de 10 minutes (voir cacheGet). L'API n'est de toute façon mise
    à jour que 20 à 40 min après la déconnexion, inutile de l'interroger
    plus souvent. ?fresh=1 ignore le cache : toujours avec le jeton, et
    sans jeton seulement si la copie a plus de 2 minutes (sinon, on
    pourrait forcer des appels répétés à Battle.net).
  */
  const cacheKey = `bnet:${slug}`;
  const cached = await cacheGet(env, cacheKey);
  if (cached) {
    let age = Infinity;
    try { age = Date.now() / 1000 - (JSON.parse(cached).fetchedAt ?? 0); } catch { /* copie illisible : on la remplace */ }
    const wantsFresh = url.searchParams.get("fresh") === "1" && (authenticated || age > PUBLIC_FRESH_MIN_AGE);
    if (!wantsFresh) return new Response(cached, { headers: { "Content-Type": "application/json; charset=utf-8", "X-Cache": "HIT", "Cache-Control": "no-store" } });
  }

  // Appel réel à Battle.net : limité par IP pour les visiteurs sans jeton.
  if (!authenticated) await rateLimit(request, env, "bnet", num(env, "BNET_LIMIT_PER_10_MIN", 20), 600);

  const { raw, errors, token } = await fetchCharacterRaw(env, slug);
  const character = simplifyCharacter(raw, errors);
  // Nom complet (Battle.net peut ne renvoyer que le premier mot, voir fullCharacterName).
  if (character.identity) character.identity.name = fullCharacterName(slug, character.identity.name);
  /*
    Icônes : MAX_ICON_FETCHES au plus par requête (voir cette constante).
    Un perso de haut niveau vu pour la première fois peut en demander
    davantage : les autres arrivent à la consultation suivante. Dans ce
    cas, la fiche n'est gardée qu'une minute en cache, pour que la
    prochaine visite complète les icônes. Une erreur ici ne doit jamais
    empêcher d'afficher la fiche.
  */
  let iconsMissing = 0;
  try {
    const budget = { left: MAX_ICON_FETCHES };
    const counts = await Promise.all([
      addItemIcons(env, token, character.equipment, raw.equipment, budget),
      addTalentIcons(env, token, character.talents, budget),
    ]);
    iconsMissing = counts[0] + counts[1];
  } catch (err) {
    console.error("icônes :", err);
    iconsMissing = 1;
  }
  const body = JSON.stringify(character);
  const ttl = iconsMissing ? INCOMPLETE_CACHE_TTL : CACHE_TTL_SECONDS;
  // ctx.waitUntil : l'écriture continue après l'envoi de la réponse.
  const write = Promise.all([cachePut(env, cacheKey, body, ttl), rememberKnown(env, character.identity?.name)]);
  if (ctx?.waitUntil) ctx.waitUntil(write); else await write;
  return new Response(body, { headers: { "Content-Type": "application/json; charset=utf-8", "X-Cache": "MISS", "Cache-Control": "no-store" } });
}

/*
  Icônes d'objets à la demande : sert à la PWA quand l'équipement affiché
  vient de l'addon (plus récent que Battle.net) et contient des objets
  dont elle n'a pas encore l'icône. Mêmes droits que /api/character.
*/
async function handleIcons(request, env, authenticated) {
  const ids = [...new Set(list(new URL(request.url).searchParams.get("ids"))
    .map(Number).filter((n) => Number.isInteger(n) && n > 0 && n < 10_000_000))];
  if (!ids.length) throw new HttpError(400, "Paramètre ids manquant (ex. ?ids=6378,4316).");
  if (ids.length > MAX_ICON_IDS) throw new HttpError(400, `${MAX_ICON_IDS} objets maximum par appel.`);
  /*
    Icônes déjà en cache : réponse immédiate, sans Battle.net. S'il en
    manque, l'appel compte comme un appel Battle.net pour la limite par IP
    (sinon, 60 demandes par minute de 40 objets inconnus feraient 2400
    appels à Battle.net par minute avec votre clé).
  */
  const missing = [];
  const icons = await fetchIcons(env, null, "item", ids, {}, { loadOnly: true, missing });
  if (missing.length) {
    if (!authenticated) await rateLimit(request, env, "bnet", num(env, "BNET_LIMIT_PER_10_MIN", 20), 600);
    const token = await getAccessToken(env);
    Object.assign(icons, await fetchItemIcons(env, token, missing));
  }
  return json({ icons });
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
  /*
    Les anciennes versions mémorisaient parfois le prénom seul
    (« Maelok » pour « Maelok Sorciédok ») : on retire ces noms tronqués,
    qui ne mènent à aucun perso.
  */
  const kept = known.filter((n) => !characterSlug(name).startsWith(characterSlug(n) + "-"));
  await env.ADDON_KV.put(KNOWN_KEY, JSON.stringify([name, ...kept].slice(0, MAX_KNOWN)));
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
  Pour tous : ceux déjà trouvés sur Battle.net (publics) et ALLOWED_CHARACTERS.
  Avec jeton : en plus, ceux du fichier de l'addon (privé).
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
  for (const n of await readKnown(env)) add(n, "battlenet");
  if (authenticated) {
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
  if (new TextEncoder().encode(text).length > MAX_ADDON_BYTES) throw new HttpError(413, "Fichier trop gros (2 Mo maximum).");
  // Vérification légère : on ne stocke que des SavedVariables de l'addon.
  if (!/^\s*ForeverCompanionDB\s*=/m.test(text)) {
    throw new HttpError(400, "Ce n'est pas un fichier ForeverCompanion.lua (ForeverCompanionDB absent).");
  }
  const uploadedAt = Math.floor(Date.now() / 1000);
  await env.ADDON_KV.put(ADDON_KEY, text, { metadata: { uploadedAt, size: text.length } });
  return json({ ok: true, uploadedAt, size: text.length });
}

/*
  Code de jumelage : "k7qm 3xzd-p9hw" et "K7QM-3XZD-P9HW" sont le même
  code. On garde lettres et chiffres, en majuscules ; il en faut 12.
*/
function normalizePairCode(text) {
  const code = String(text ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  return code.length === 12 ? code : null;
}

/*
  Clé KV d'un code : son empreinte SHA-256 (crypto.subtle, standard du
  Web). Même si quelqu'un lisait le stockage KV, il ne pourrait pas en
  déduire les codes. Les octets sont écrits en hexadécimal ("0f3a...").
*/
async function pairKey(code) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`forever-companion:${code}`));
  return "pair:" + [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function requirePairCode(request) {
  const code = normalizePairCode(request.headers.get("X-Pair-Code"));
  if (!code) throw new HttpError(400, "Code de jumelage manquant ou mal formé (12 lettres et chiffres, comme K7QM-3XZD-P9HW).");
  return code;
}

async function handlePairGet(request, env) {
  if (!env.ADDON_KV) throw new HttpError(500, "Liaison KV ADDON_KV manquante sur le relais.");
  const key = await pairKey(requirePairCode(request));
  const { value, metadata } = await env.ADDON_KV.getWithMetadata(key);
  if (value == null) {
    throw new HttpError(404, "Rien reçu du PC pour ce code. Vérifiez le code (/fc en jeu), que le programme du PC tourne, puis faites /reload en jeu.");
  }
  return new Response(value, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Uploaded-At": String(metadata?.uploadedAt ?? ""),
    },
  });
}

async function handlePairPut(request, env) {
  if (!env.ADDON_KV) throw new HttpError(500, "Liaison KV ADDON_KV manquante sur le relais.");
  const code = requirePairCode(request);
  await rateLimit(request, env, "pair", num(env, "PAIR_PUT_PER_10_MIN", PAIR_PUT_PER_10_MIN), 600);
  await rateLimit(request, env, "pairday", num(env, "PAIR_PUT_PER_DAY", PAIR_PUT_PER_DAY), 86400);
  const text = await request.text();
  if (!text.trim()) throw new HttpError(400, "Fichier vide.");
  if (new TextEncoder().encode(text).length > MAX_ADDON_BYTES) throw new HttpError(413, "Fichier trop gros (2 Mo maximum).");
  if (!/^\s*ForeverCompanionDB\s*=/m.test(text)) {
    throw new HttpError(400, "Ce n'est pas un fichier ForeverCompanion.lua (ForeverCompanionDB absent).");
  }
  /*
    Le code doit aussi figurer DANS le fichier : on ne peut envoyer que
    le fichier qui porte ce code (évite qu'un code connu serve à ranger
    n'importe quoi).
  */
  const inFile = /\["pairCode"\]\s*=\s*"([^"]*)"/.exec(text);
  if (!inFile || normalizePairCode(inFile[1]) !== code) {
    throw new HttpError(400, "Le code de jumelage ne correspond pas à celui du fichier.");
  }
  const key = await pairKey(code);
  const uploadedAt = Math.floor(Date.now() / 1000);
  // expirationTtl : KV efface tout seul la valeur si elle n'est pas renvoyée avant 90 jours.
  await env.ADDON_KV.put(key, text, { expirationTtl: PAIR_TTL_SECONDS, metadata: { uploadedAt, size: text.length } });
  return json({ ok: true, uploadedAt, size: text.length });
}

function handleHealth(env, authenticated) {
  // On indique seulement si chaque réglage est présent, jamais sa valeur.
  return json({
    ok: true,
    authenticated,
    publicRead: !isPrivate(env),
    battlenet: Boolean(env.BNET_CLIENT_ID && env.BNET_CLIENT_SECRET),
    kv: Boolean(env.ADDON_KV),
    pairing: Boolean(env.ADDON_KV), // routes /api/pair disponibles
    namespace: conf(env, "BNET_NAMESPACE"),
    staticNamespace: staticNamespace(env),
    region: conf(env, "BNET_REGION"),
  });
}

// Relais privé (PRIVATE="true") : toute lecture exige le jeton, comme avant.
const isPrivate = (env) => conf(env, "PRIVATE").toLowerCase() === "true";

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
  if (auth || isPrivate(env)) requireToken();

  const m = /^\/api\/character\/([^/]+)$/.exec(path);
  const g = /^\/api\/guild\/([^/]+)$/.exec(path);
  if (path === "/api/health" && request.method === "GET") return handleHealth(env, authenticated);
  // Lectures publiques : limite générale par IP (le cache rend la plupart très légères).
  const isRead = request.method === "GET" && (m || g || path === "/api/icons" || path === "/api/characters");
  if (isRead && !authenticated) await rateLimit(request, env, "req", num(env, "RATE_LIMIT_PER_MINUTE", 60), 60);
  if (m && request.method === "GET") return handleCharacter(request, env, ctx, decodeURIComponent(m[1]), authenticated);
  if (g && request.method === "GET") return handleGuild(request, env, ctx, decodeURIComponent(g[1]), authenticated);
  if (path === "/api/icons" && request.method === "GET") return handleIcons(request, env, authenticated);
  if (path === "/api/characters" && request.method === "GET") return handleCharacters(env, authenticated);
  // Jumelage : protégé par le code de jumelage lui-même, pas par le jeton.
  if (path === "/api/pair" && request.method === "GET") {
    if (!authenticated) await rateLimit(request, env, "req", num(env, "RATE_LIMIT_PER_MINUTE", 60), 60);
    return handlePairGet(request, env);
  }
  if (path === "/api/pair" && request.method === "PUT") return handlePairPut(request, env);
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
    let err429 = null;
    try {
      response = await route(request, env, ctx);
    } catch (err) {
      if (!(err instanceof HttpError)) console.error(err); // visible dans les journaux Cloudflare
      err429 = err.retryAfter ?? null;
      response = error(err.status ?? 500, err instanceof HttpError ? err.message : "Erreur interne du relais.");
    }
    // On ajoute les en-têtes CORS à toutes les réponses, erreurs comprises,
    // sinon la PWA ne pourrait même pas lire le message d'erreur.
    const headers = new Headers(response.headers);
    for (const [k, v] of Object.entries(cors)) headers.set(k, v);
    // Le navigateur ne doit jamais "deviner" un autre type que celui annoncé
    // (un fichier de l'addon renvoyé en text/plain ne sera jamais lu comme du HTML).
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Referrer-Policy", "no-referrer");
    // Trop de demandes : on indique dans combien de secondes réessayer.
    if (response.status === 429 && typeof err429 === "number") headers.set("Retry-After", String(err429));
    return new Response(response.body, { status: response.status, headers });
  },
};
