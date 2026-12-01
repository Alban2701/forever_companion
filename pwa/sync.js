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
  // Un écart de moins d'une minute entre les deux sources est considéré
  // comme "la même session" : l'addon, plus détaillé, est alors préféré.
  const SAME_SESSION_SECONDS = 60;

  /* ------------------------------------------------------------------
     Réglages (adresse du relais, personnage, jeton)
     Le jeton est gardé dans le localStorage de CET appareil uniquement.
     ------------------------------------------------------------------ */

  function loadSettings() {
    try {
      const s = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}");
      return { relayUrl: s.relayUrl ?? "", character: s.character ?? "", token: s.token ?? "", auto: s.auto !== false };
    } catch {
      return { relayUrl: "", character: "", token: "", auto: true };
    }
  }

  function saveSettings(s) {
    const clean = {
      // On retire les "/" finaux : "https://x.dev/" devient "https://x.dev".
      relayUrl: String(s.relayUrl ?? "").trim().replace(/\/+$/, ""),
      character: String(s.character ?? "").trim(),
      token: String(s.token ?? "").trim(),
      auto: s.auto !== false,
    };
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(clean));
    return clean;
  }

  /*
    Configuré = on connaît le relais, et soit le jeton (accès complet),
    soit au moins le personnage (lecture Battle.net seule, si le relais
    l'autorise avec PUBLIC_READ, voir docs/SYNC.md).
  */
  const isConfigured = (s) => Boolean(s.relayUrl && (s.token || s.character));

  /* ------------------------------------------------------------------
     Lien de configuration (QR code)
     Les réglages sont placés après le "#" de l'adresse : cette partie
     (le "fragment") reste dans le navigateur et n'est JAMAIS envoyée au
     serveur qui héberge la PWA. Exemple :
       https://x.github.io/forever_companion/#fc-setup?relay=...&character=...&token=...
     ------------------------------------------------------------------ */

  const SETUP_PREFIX = "#fc-setup?";

  function buildSetupLink(pageUrl, settings) {
    const url = new URL(pageUrl);
    // URLSearchParams encode les caractères spéciaux (accents, espaces, "&"...).
    const params = new URLSearchParams({ relay: settings.relayUrl, character: settings.character ?? "" });
    if (settings.token) params.set("token", settings.token);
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
    return { relayUrl, character: (params.get("character") ?? "").trim(), token: (params.get("token") ?? "").trim() };
  }

  // Même règle que le relais : "Brêle Étendard" -> "brêle-étendard".
  function characterSlug(name) {
    return String(name ?? "").normalize("NFC").trim().toLocaleLowerCase("fr").replace(/\s+/g, "-");
  }

  /* ------------------------------------------------------------------
     Appels au relais
     ------------------------------------------------------------------ */

  /*
    AbortController permet d'annuler un fetch : on l'utilise comme délai
    maximal (sinon, sur un mauvais réseau, la requête pourrait attendre
    plusieurs minutes).
  */
  async function relayFetch(settings, path) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const response = await fetch(settings.relayUrl + path, {
        // Sans jeton, on n'envoie pas d'en-tête Authorization (lecture seule).
        headers: settings.token ? { Authorization: `Bearer ${settings.token}` } : {},
        signal: controller.signal,
        cache: "no-store",
      });
      if (!response.ok) {
        // Le relais répond {"error": "..."} : on remonte ce message.
        let message = `HTTP ${response.status}`;
        try { message = (await response.json()).error ?? message; } catch { /* réponse non JSON */ }
        const err = new Error(message);
        err.status = response.status;
        throw err;
      }
      return response;
    } catch (err) {
      if (err.name === "AbortError") throw new Error("le relais ne répond pas (délai dépassé)");
      if (err instanceof TypeError) throw new Error("relais injoignable (hors ligne, mauvaise adresse ou origine non autorisée)");
      throw err;
    } finally {
      clearTimeout(timer); // "finally" s'exécute dans tous les cas
    }
  }

  async function fetchAddon(settings) {
    const response = await relayFetch(settings, "/api/addon");
    const uploadedAt = Number(response.headers.get("X-Uploaded-At")) || null;
    return { text: await response.text(), uploadedAt };
  }

  async function fetchCharacter(settings, { fresh = false } = {}) {
    if (!settings.character) throw new Error("aucun personnage indiqué dans les réglages");
    const path = `/api/character/${encodeURIComponent(characterSlug(settings.character))}${fresh ? "?fresh=1" : ""}`;
    return (await relayFetch(settings, path)).json();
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
    Lance les deux téléchargements en parallèle. Promise.allSettled attend
    les deux, même si l'un échoue : on garde ainsi ce qui a marché.
  */
  async function syncAll(settings, options) {
    const [addon, api] = await Promise.allSettled([
      // Sans jeton, le fichier de l'addon (sacs, or) n'est pas accessible : on ne le demande pas.
      settings.token ? fetchAddon(settings) : Promise.resolve(null),
      settings.character ? fetchCharacter(settings, options) : Promise.reject(new Error("aucun personnage indiqué")),
    ]);
    return {
      addon: addon.status === "fulfilled" ? addon.value : null,
      addonSkipped: !settings.token,
      addonError: addon.status === "rejected" ? addon.reason : null,
      api: api.status === "fulfilled" ? api.value : null,
      apiError: api.status === "rejected" ? api.reason : null,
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
    c.completedQuests = api.completedQuests ?? null;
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
    loadSettings, saveSettings, isConfigured, characterSlug, buildSetupLink, parseSetupLink,
    fetchAddon, fetchCharacter, fetchIcons, syncAll,
    findAddonKey, mergeCharacter, mergeQuests, timeAgo,
  };
})();
