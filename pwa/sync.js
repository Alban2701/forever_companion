/*
  Forever Companion - sync.js
  Synchronisation avec le relais (Cloudflare Worker) et fusion des deux
  sources de données :
    - "addon"     : ForeverCompanion.lua, envoyé par le PC (sacs, or, objectifs...) ;
    - "battlenet" : API Battle.net via le relais (réputations, hauts faits...).

  Comme lua-parser.js, ce fichier n'utilise pas de "module" : il range ses
  fonctions dans un objet global window.ForeverSync. Il doit être chargé
  avant app.js.

  Les fonctions de fusion sont "pures" (elles ne lisent que leurs
  paramètres et ne modifient rien) : c'est ce qui permet de les tester
  facilement dans tests/sync.test.html.
*/

"use strict";

(function () {
  // Une fonction "auto-appelée" : ses variables restent privées, seul ce
  // qu'on range dans window.ForeverSync est visible depuis app.js.

  const SETTINGS_KEY = "foreverCompanion:settings";
  /*
    Relais par défaut (pwa/config.js) : utilisé quand l'utilisateur n'en a
    pas indiqué d'autre. On ne l'enregistre pas dans les réglages : si
    l'adresse change dans config.js, tout le monde suit automatiquement.
  */
  const defaultRelayUrl = () => normalizeRelayUrl(window.FOREVER_CONFIG?.defaultRelayUrl ?? "");
  // Un écart de moins d'une minute entre les deux sources est considéré
  // comme "la même session" : l'addon, plus détaillé, est alors préféré.
  const SAME_SESSION_SECONDS = 60;

  /* ------------------------------------------------------------------
     Réglages : adresse du relais, code d'accès (jeton), personnages suivis.
     Le jeton est gardé dans le localStorage de CET appareil uniquement.
     Avant, un seul personnage était enregistré (champ "character") :
     loadSettings le convertit en liste "characters".
     ------------------------------------------------------------------ */

  // Nettoie une liste de noms : espaces en trop retirés, doublons supprimés
  // (deux noms qui donnent la même adresse Battle.net sont des doublons).
  function cleanNames(names) {
    const seen = new Set();
    const out = [];
    for (const raw of Array.isArray(names) ? names : []) {
      const name = String(raw ?? "").normalize("NFC").trim().replace(/\s+/g, " ");
      const slug = characterSlug(name);
      if (!slug || seen.has(slug)) continue;
      seen.add(slug);
      out.push(name);
    }
    return out;
  }

  function loadSettings() {
    try {
      const s = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}");
      const characters = cleanNames(Array.isArray(s.characters) ? s.characters : [s.character]);
      return { relayUrl: s.relayUrl || defaultRelayUrl(), token: s.token ?? "", pairCode: formatPairCode(s.pairCode) ?? "", characters, auto: s.auto !== false };
    } catch {
      return { relayUrl: defaultRelayUrl(), token: "", pairCode: "", characters: [], auto: true };
    }
  }

  function saveSettings(s) {
    // On retire les "/" finaux : "https://x.dev/" devient "https://x.dev".
    const relayUrl = normalizeRelayUrl(s.relayUrl);
    const clean = {
      // Le relais par défaut n'est pas enregistré (voir defaultRelayUrl).
      relayUrl: relayUrl === defaultRelayUrl() ? "" : relayUrl,
      token: String(s.token ?? "").trim(),
      pairCode: formatPairCode(s.pairCode) ?? "",
      characters: cleanNames(s.characters ?? (s.character ? [s.character] : [])),
      auto: s.auto !== false,
    };
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(clean));
    return { ...clean, relayUrl: clean.relayUrl || defaultRelayUrl() };
  }

  /*
    Code de jumelage (affiché par /fc en jeu) : 12 lettres et chiffres.
    On accepte les minuscules, les espaces ou l'absence de tirets, et on
    le range toujours sous la forme "K7QM-3XZD-P9HW". null s'il n'a pas
    12 caractères.
  */
  function formatPairCode(text) {
    const code = String(text ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    return code.length === 12 ? code.match(/.{4}/g).join("-") : null;
  }

  // Vrai si cet appareil peut récupérer le fichier de l'addon (sacs, or...).
  const hasAddonLink = (s) => Boolean(s.pairCode || s.token);

  /*
    Adresse du relais tapée à la main : on tolère l'oubli de "https://"
    et les "/" en trop. "forever-relay.moi.workers.dev/" devient
    "https://forever-relay.moi.workers.dev".
  */
  function normalizeRelayUrl(text) {
    let url = String(text ?? "").trim().replace(/\/+$/, "");
    if (url && !/^https?:\/\//i.test(url)) url = `https://${url}`;
    return url;
  }

  /*
    Configuré = on connaît le relais, et soit le jeton (accès complet),
    soit au moins un personnage (lecture Battle.net seule, ouverte à tous
    sauf si le relais est privé avec PRIVATE="true", voir docs/SYNC.md).
  */
  const isConfigured = (s) => Boolean(s.relayUrl && (s.token || s.characters?.length));

  /* ------------------------------------------------------------------
     Lien de configuration (QR code)
     Les réglages sont placés après le "#" de l'adresse : cette partie
     (le "fragment") reste dans le navigateur et n'est JAMAIS envoyée au
     serveur qui héberge la PWA. Exemple :
       https://x.github.io/forever_companion/#fc-setup?relay=...&character=A&character=B&token=...
     ------------------------------------------------------------------ */

  const SETUP_PREFIX = "#fc-setup?";

  function buildSetupLink(pageUrl, settings, { withToken = true } = {}) {
    const url = new URL(pageUrl);
    // URLSearchParams encode les caractères spéciaux (accents, espaces, "&"...).
    const params = new URLSearchParams({ relay: settings.relayUrl });
    for (const name of settings.characters ?? []) params.append("character", name);
    if (withToken && settings.token) params.set("token", settings.token);
    if (withToken && settings.pairCode) params.set("pair", settings.pairCode);
    url.hash = SETUP_PREFIX.slice(1) + params.toString();
    return url.href;
  }

  // Accepte une adresse complète ou juste "#fc-setup?...". Renvoie null si ce n'en est pas une.
  function parseSetupLink(text) {
    const raw = String(text ?? "").trim();
    const i = raw.indexOf(SETUP_PREFIX);
    if (i < 0) return null;
    const params = new URLSearchParams(raw.slice(i + SETUP_PREFIX.length));
    const relayUrl = (params.get("relay") ?? "").trim().replace(/\/+$/, "");
    // Sécurité : uniquement une adresse https (ou localhost pour les essais).
    if (!/^https:\/\/[^\s/]+/.test(relayUrl) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(relayUrl)) return null;
    // getAll : le paramètre "character" peut apparaître plusieurs fois (un par personnage).
    return {
      relayUrl, characters: cleanNames(params.getAll("character")), token: (params.get("token") ?? "").trim(),
      pairCode: formatPairCode(params.get("pair")) ?? "",
    };
  }

  // Même règle que le relais : "Brêle Étendard" -> "brêle-étendard".
  function characterSlug(name) {
    return String(name ?? "").normalize("NFC").trim().toLocaleLowerCase("fr").replace(/\s+/g, "-");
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

  /* ------------------------------------------------------------------
     Noms avec accents
     Pour Battle.net, "Brêle" (ê circonflexe) et "Brële" (ë tréma) sont deux
     personnages différents. Pour aider, on compare les noms "sans accents" :
     normalize("NFD") sépare chaque lettre de son accent ("ê" devient
     "e" + "^"), puis on supprime les accents (\p{M} = "marque", une
     expression régulière Unicode, d'où le drapeau "u").
     ------------------------------------------------------------------ */

  const foldName = (name) => characterSlug(name).normalize("NFD").replace(/\p{M}/gu, "");

  /*
    Distance de Levenshtein : nombre minimal de lettres à ajouter, retirer
    ou changer pour passer d'un mot à l'autre ("brele" -> "breles" = 1).
    Sert à proposer un nom proche en cas de faute de frappe.
  */
  function editDistance(a, b) {
    let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
      const cur = [i];
      for (let j = 1; j <= b.length; j++) {
        cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      }
      prev = cur;
    }
    return prev[b.length];
  }

  /*
    Noms connus qui ressemblent au nom tapé : même nom sans les accents,
    début identique, ou à une ou deux lettres près. Le nom exact (mêmes
    accents) n'est pas proposé, puisqu'il est déjà juste.
  */
  function suggestNames(input, known) {
    const wanted = foldName(input);
    if (!wanted) return [];
    const scored = [];
    for (const name of cleanNames(known)) {
      if (characterSlug(name) === characterSlug(input)) continue;
      const f = foldName(name);
      const score = f === wanted ? 0 : f.startsWith(wanted) || wanted.startsWith(f) ? 1
        : editDistance(f, wanted) <= Math.max(1, Math.floor(wanted.length / 5)) ? 2 : -1;
      if (score >= 0) scored.push([score, name]);
    }
    return scored.sort((a, b) => a[0] - b[0]).map(([, name]) => name).slice(0, 4);
  }

  /*
    Autocomplétion : les noms connus qui correspondent au début de la
    saisie, sans tenir compte des accents ni des majuscules ("brele" trouve
    "Brêle Étendard"). Classement :
      0 = le nom commence par la saisie ;
      1 = un des mots du nom commence par la saisie ("eten" -> "Brêle Étendard") ;
      2 = la saisie est contenue ailleurs dans le nom ;
      3 = faute de frappe légère sur le début du nom.
    À score égal, ordre alphabétique. On renvoie les "limit" premiers.
  */
  function matchNames(input, known, limit = 5) {
    const wanted = foldName(input);
    if (!wanted) return [];
    const scored = [];
    for (const name of cleanNames(known)) {
      const f = foldName(name);
      let score = -1;
      if (f.startsWith(wanted)) score = 0;
      else if (f.split(/[\s-]+/).some((w) => w.startsWith(wanted))) score = 1;
      else if (f.includes(wanted)) score = 2;
      else if (wanted.length >= 4 && editDistance(f.slice(0, wanted.length), wanted) <= 1) score = 3;
      if (score >= 0) scored.push([score, name]);
    }
    return scored
      .sort((a, b) => a[0] - b[0] || a[1].localeCompare(b[1], "fr"))
      .map(([, name]) => name)
      .slice(0, limit);
  }

  /* ------------------------------------------------------------------
     Appels au relais
     ------------------------------------------------------------------ */

  /*
    Transforme une erreur technique en phrase compréhensible. err.status
    est le code HTTP renvoyé par le relais (401, 403, 404...).
  */
  function explainError(err, { hasToken = false } = {}) {
    if (err?.status === 401) {
      return hasToken
        ? "Ancien code d'accès du PC refusé par le relais. Videz-le dans Réglages, Réglages avancés : il est inutile avec le code de jumelage."
        : "Ce relais est privé : il demande le code d'accès (Réglages, Réglages avancés).";
    }
    if (err?.status === 429) return err.message; // trop de demandes : le relais dit quand réessayer
    return err?.message ?? String(err);
  }

  /*
    AbortController permet d'annuler un fetch : on l'utilise comme délai
    maximal (sinon, sur un mauvais réseau, la requête pourrait attendre
    plusieurs minutes).
  */
  async function relayFetch(settings, path, extraHeaders = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const response = await fetch(settings.relayUrl + path, {
        // Sans jeton, on n'envoie pas d'en-tête Authorization (lecture seule).
        headers: { ...(settings.token ? { Authorization: `Bearer ${settings.token}` } : {}), ...extraHeaders },
        signal: controller.signal,
        cache: "no-store",
      });
      if (!response.ok) {
        // Le relais répond {"error": "..."} : on remonte ce message.
        let message = `HTTP ${response.status}`;
        try { message = (await response.json()).error ?? message; } catch { /* réponse non JSON */ }
        const err = new Error(message);
        err.status = response.status;
        err.message = explainError(err, { hasToken: Boolean(settings.token) });
        throw err;
      }
      return response;
    } catch (err) {
      if (err.name === "AbortError") throw new Error("Le relais ne répond pas (délai dépassé). Réessayez plus tard.");
      if (err instanceof TypeError) {
        throw new Error("Relais injoignable : vérifiez votre connexion Internet, puis réessayez. Si cela continue, prévenez la personne qui gère le relais (adresse de l'appli à ajouter dans ALLOWED_ORIGINS).");
      }
      throw err;
    } finally {
      clearTimeout(timer); // "finally" s'exécute dans tous les cas
    }
  }

  // Vérifie le relais (route /api/health) : renvoie ce qu'il sait faire.
  async function checkRelay(settings) {
    return (await relayFetch(settings, "/api/health")).json();
  }

  /*
    Noms de personnages que le relais connaît (route /api/characters) :
    ceux autorisés sans code, ceux du fichier de l'addon et ceux déjà
    consultés. Un relais plus ancien n'a pas cette route : liste vide.
  */
  async function fetchKnownCharacters(settings) {
    try {
      const data = await (await relayFetch(settings, "/api/characters")).json();
      return Array.isArray(data.characters) ? data.characters.map((c) => c?.name ?? c).filter(Boolean) : [];
    } catch {
      return [];
    }
  }

  /*
    Fichier de l'addon : avec le code de jumelage (route /api/pair), sinon
    avec l'ancien code d'accès du propriétaire du relais (route /api/addon).
  */
  async function fetchAddon(settings) {
    const response = settings.pairCode
      ? await relayFetch(settings, "/api/pair", { "X-Pair-Code": settings.pairCode })
      : await relayFetch(settings, "/api/addon");
    const uploadedAt = Number(response.headers.get("X-Uploaded-At")) || null;
    return { text: await response.text(), uploadedAt };
  }

  async function fetchCharacter(settings, name, { fresh = false } = {}) {
    if (!characterSlug(name)) throw new Error("Nom de personnage vide.");
    const path = `/api/character/${encodeURIComponent(characterSlug(name))}${fresh ? "?fresh=1" : ""}`;
    const data = await (await relayFetch(settings, path)).json();
    // Nom complet, même si Battle.net (ou un ancien relais) n'a donné que le prénom.
    if (data?.identity) data.identity.name = fullCharacterName(name, data.identity.name);
    return data;
  }

  /*
    Guilde d'un personnage et liste de ses membres (route /api/guild du
    relais, voir handleGuild dans relay/worker.js). Un seul appel, même
    pour une grande guilde : les fiches des membres ne sont demandées
    qu'au toucher, une par une.
  */
  async function fetchGuild(settings, name) {
    if (!characterSlug(name)) throw new Error("Nom de personnage vide.");
    const data = await (await relayFetch(settings, `/api/guild/${encodeURIComponent(characterSlug(name))}`)).json();
    return { ...data, members: Array.isArray(data?.members) ? data.members : [] };
  }

  /*
    Icônes d'objets (item-media) pour une liste d'ID, via le relais.
    Renvoie { "6378": "https://render.worldofwarcraft.com/...jpg" | null, ... }.
  */
  async function fetchIcons(settings, ids) {
    if (!ids.length) return {};
    const response = await relayFetch(settings, `/api/icons?ids=${ids.slice(0, 40).join(",")}`);
    return (await response.json()).icons ?? {};
  }

  /*
    Lance tous les téléchargements en parallèle : le fichier de l'addon et
    un appel Battle.net par personnage. Promise.allSettled attend tout,
    même si certains échouent : on garde ainsi ce qui a marché.
    "names" permet de ne mettre à jour que certains personnages.
  */
  async function syncAll(settings, { fresh = false, names = settings.characters, withAddon = true } = {}) {
    const wantAddon = withAddon && hasAddonLink(settings);
    const [addon, ...apis] = await Promise.allSettled([
      // Sans code de jumelage ni jeton, le fichier de l'addon (sacs, or) n'est pas accessible : on ne le demande pas.
      wantAddon ? fetchAddon(settings) : Promise.resolve(null),
      ...names.map((n) => fetchCharacter(settings, n, { fresh })),
    ]);
    const api = {}, apiErrors = {};
    names.forEach((n, i) => {
      if (apis[i].status === "fulfilled") api[characterSlug(n)] = apis[i].value;
      else apiErrors[characterSlug(n)] = apis[i].reason;
    });
    return {
      addon: addon.status === "fulfilled" ? addon.value : null,
      addonSkipped: !wantAddon,
      addonError: addon.status === "rejected" ? addon.reason : null,
      api, apiErrors,
    };
  }

  /* ------------------------------------------------------------------
     Fusion
     ------------------------------------------------------------------ */

  const sameName = (a, b) => Boolean(a && b) && characterSlug(a) === characterSlug(b);

  // Trouve, dans les personnages de l'addon, celui qui correspond à l'API.
  function findAddonKey(db, apiData, wantedName) {
    const chars = db?.characters ?? {};
    const name = apiData?.identity?.name ?? wantedName;
    return Object.keys(chars).find((k) => sameName(chars[k]?.identity?.name, name)
      || sameName(k.split("-")[0], name)) ?? null;
  }

  // Moment représenté par les données Battle.net (dernière déconnexion).
  const apiTime = (api) => api?.lastLogin ?? api?.fetchedAt ?? 0;

  /*
    Fusionne un personnage de l'addon (peut être null) et les données
    Battle.net (peuvent être null). Pour chaque section présente des deux
    côtés, on garde la plus récente. Renvoie { character, sources } où
    sources indique, pour chaque section, d'où vient l'affichage :
    { from: "addon" | "battlenet", at: secondes Unix }.
  */
  function mergeCharacter(addonChar, api) {
    const sources = {};
    if (!api) {
      const at = addonChar?.exportedAt ?? null;
      for (const s of ["identity", "equipment", "talents", "professions", "quests", "inventory", "money"]) sources[s] = { from: "addon", at };
      return { character: addonChar ?? {}, sources };
    }
    const aTime = addonChar?.exportedAt ?? 0;
    const bTime = apiTime(api);
    const apiWins = !addonChar || bTime > aTime + SAME_SESSION_SECONDS;
    const pick = (section, hasApi) => {
      const useApi = hasApi && (apiWins || !addonChar?.[section]);
      sources[section] = useApi ? { from: "battlenet", at: bTime } : { from: "addon", at: aTime || null };
      return useApi;
    };

    // On part d'une copie de l'addon (sacs, or, zone...) et on remplace
    // les sections pour lesquelles Battle.net est plus récent.
    // {...objet} crée une copie superficielle : l'original n'est pas modifié.
    const c = { ...(addonChar ?? {}) };

    if (pick("identity", Boolean(api.identity))) {
      const old = addonChar?.identity ?? {};
      // On garde de l'addon ce que l'API ne fournit pas (zone, XP...).
      c.identity = { ...old, ...withoutNulls(api.identity), zone: old.zone, xp: old.xp, xpMax: old.xpMax, restedXp: old.restedXp };
      if (old.guild?.rank && c.identity.guild) c.identity.guild = { ...c.identity.guild, rank: old.guild.rank };
    }
    if (pick("equipment", Array.isArray(api.equipment) && api.equipment.length > 0)) c.equipment = api.equipment;
    if (pick("talents", (api.talents?.trees ?? []).length > 0)) c.talents = api.talents;
    if (pick("professions", Array.isArray(api.professions) && api.professions.length > 0)) {
      c.professions = api.professions;
      // Recettes : on complète celles de l'addon (qui savent combien on peut en fabriquer).
      c.recipes = { ...(api.recipes ?? {}), ...(addonChar?.recipes ?? {}) };
    }
    if (pick("quests", Array.isArray(api.quests))) c.quests = mergeQuests(addonChar?.quests, api.quests);

    sources.inventory = { from: "addon", at: addonChar?.bags ? aTime : null };
    sources.money = { from: "addon", at: addonChar?.money != null ? aTime : null };

    // Sections fournies uniquement par Battle.net.
    c.reputations = api.reputations ?? [];
    c.achievements = api.achievements ?? null;
    c.completedQuests = mergeCompleted(addonChar?.completedQuests, api.completedQuests);
    c.stats = api.stats ?? [];
    c.media = api.media ?? {};
    for (const s of ["reputations", "achievements", "stats"]) sources[s] = { from: "battlenet", at: bTime };
    c.exportedAt = Math.max(aTime, bTime) || undefined;
    return { character: c, sources };
  }

  // Retire les champs null/undefined, pour ne pas écraser une valeur de l'addon.
  function withoutNulls(obj) {
    return Object.fromEntries(Object.entries(obj ?? {}).filter(([, v]) => v != null));
  }

  /*
    Quêtes terminées : l'addon (à jour dès la dernière partie, même avant
    le niveau 10) et Battle.net (à jour sans lancer le jeu) donnent chacun
    une liste d'ID. Une quête rendue le reste pour toujours : on garde donc
    l'union des deux. new Set(...) supprime les doublons.
  */
  function mergeCompleted(fromAddon, fromApi) {
    const ids = [...(fromAddon?.ids ?? []), ...(fromApi?.ids ?? [])].filter((id) => typeof id === "number");
    if (!fromAddon && !fromApi) return null;
    const unique = [...new Set(ids)].sort((a, b) => a - b);
    // Ancien relais sans liste d'ID : on garde au moins le plus grand total connu.
    return {
      count: Math.max(unique.length, fromAddon?.count ?? 0, fromApi?.count ?? 0),
      ids: unique,
      names: { ...(fromApi?.names ?? {}) }, // titres donnés par Battle.net (l'addon n'en a pas)
    };
  }

  /*
    Progression par zone, pour l'onglet Quêtes.
    - character : le perso fusionné (completedQuests, quests, questTimes, identity)
    - book      : ForeverCompanionDB.questBook, le carnet commun aux persos
                  ({ "870": { title, zone, start, finish, factions } })
    Renvoie une liste de zones :
      { zone, done: [{ id, title, turnedIn }], todo: [{ id, title, level, start }] }
    "todo" = quêtes repérées dans cette zone (par ce perso ou un autre de la
    même faction) mais ni terminées, ni dans le journal actuel.
    La zone actuelle du perso vient en premier, "Zone inconnue" en dernier.
  */
  const UNKNOWN_ZONE = "Zone inconnue";

  function questProgress(character, book) {
    const entries = book && typeof book === "object" ? book : {};
    const info = (id) => entries[id] ?? entries[String(id)] ?? null;
    const zoneOf = (e) => e?.zone ?? e?.start?.zone ?? e?.finish?.zone ?? UNKNOWN_ZONE;
    // Une table Lua peut arriver en objet JS : Object.values la remet en liste.
    const list = (v) => (Array.isArray(v) ? v : v && typeof v === "object" ? Object.values(v) : []);
    const doneIds = new Set(list(character?.completedQuests?.ids));
    const names = character?.completedQuests?.names ?? {};
    const times = character?.questTimes ?? {};
    const inLog = new Set(list(character?.quests).map((q) => q?.id));
    const faction = character?.identity?.faction;

    const zones = new Map();
    const zone = (name) => {
      if (!zones.has(name)) zones.set(name, { zone: name, done: [], todo: [] });
      return zones.get(name);
    };

    for (const id of doneIds) {
      const e = info(id);
      zone(zoneOf(e)).done.push({
        id,
        title: e?.title ?? names[id] ?? `Quête ${id}`,
        turnedIn: (times[id] ?? times[String(id)])?.turnedIn ?? null,
      });
    }
    for (const [key, e] of Object.entries(entries)) {
      const id = Number(key);
      if (doneIds.has(id) || inLog.has(id) || !e?.start) continue;
      // Quête vue seulement par l'autre faction : pas pour ce perso.
      if (faction && e.factions && Object.keys(e.factions).length && !e.factions[faction]) continue;
      zone(zoneOf(e)).todo.push({ id, title: e.title ?? `Quête ${id}`, level: e.level ?? null, start: e.start });
    }

    // Tri : rendues les plus récentes d'abord (sans date : par titre),
    // à faire par niveau croissant.
    for (const z of zones.values()) {
      z.done.sort((a, b) => (b.turnedIn ?? 0) - (a.turnedIn ?? 0) || a.title.localeCompare(b.title, "fr"));
      z.todo.sort((a, b) => (a.level ?? 0) - (b.level ?? 0) || a.title.localeCompare(b.title, "fr"));
    }
    const here = character?.identity?.zone?.zone;
    const rank = (z) => (z.zone === here ? 0 : z.zone === UNKNOWN_ZONE ? 2 : 1);
    return [...zones.values()].sort((a, b) =>
      rank(a) - rank(b) || (b.done.length + b.todo.length) - (a.done.length + a.todo.length) || a.zone.localeCompare(b.zone, "fr"));
  }

  // Les dernières quêtes rendues, toutes zones confondues.
  function recentTurnIns(progress, max = 5) {
    return progress.flatMap((z) => z.done.filter((q) => q.turnedIn).map((q) => ({ ...q, zone: z.zone })))
      .sort((a, b) => b.turnedIn - a.turnedIn).slice(0, max);
  }

  /*
    Quêtes : la liste vient de Battle.net (plus récente), mais l'API ne
    donne ni niveau, ni zone, ni objectifs. On les reprend de l'addon pour
    les quêtes qu'il connaît aussi (même ID). Ces objectifs peuvent donc
    dater un peu : on le signale avec "stale: true".
  */
  function mergeQuests(addonQuests, apiQuests) {
    const byId = new Map();
    for (const q of Array.isArray(addonQuests) ? addonQuests : Object.values(addonQuests ?? {})) {
      if (q?.id != null) byId.set(q.id, q);
    }
    return apiQuests.map((q) => {
      const old = byId.get(q.id);
      return old ? { ...old, title: q.title ?? old.title, stale: true } : { ...q, zone: q.zone ?? "Autres quêtes (Battle.net)" };
    });
  }

  /* ------------------------------------------------------------------
     Affichage des durées
     ------------------------------------------------------------------ */

  // 1764495198 -> "il y a 12 min". Intl.RelativeTimeFormat traduit en français.
  function timeAgo(seconds, now = Date.now() / 1000) {
    if (!seconds) return "date inconnue";
    const rtf = new Intl.RelativeTimeFormat("fr", { numeric: "auto" });
    const diff = Math.round(seconds - now); // négatif = dans le passé
    const abs = Math.abs(diff);
    if (abs < 60) return "à l'instant";
    if (abs < 3600) return rtf.format(Math.round(diff / 60), "minute");
    if (abs < 86400) return rtf.format(Math.round(diff / 3600), "hour");
    return rtf.format(Math.round(diff / 86400), "day");
  }

  window.ForeverSync = {
    loadSettings, saveSettings, isConfigured, defaultRelayUrl, formatPairCode, hasAddonLink, normalizeRelayUrl, characterSlug, fullCharacterName, foldName, suggestNames, matchNames,
    buildSetupLink, parseSetupLink, explainError,
    checkRelay, fetchKnownCharacters, fetchAddon, fetchCharacter, fetchGuild, fetchIcons, syncAll,
    findAddonKey, mergeCharacter, mergeQuests, mergeCompleted, questProgress, recentTurnIns, UNKNOWN_ZONE, timeAgo,
  };
})();
