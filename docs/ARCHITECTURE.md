# Architecture et conception

## 1. Vue d'ensemble

Deux programmes indépendants, reliés par un simple fichier texte :

```mermaid
flowchart LR
  subgraph Jeu["Client WoW Forever"]
    API["API officielle<br/>(UnitName, GetMoney,<br/>C_Container, GetQuestLogTitle...)"]
    Addon["Addon ForeverCompanion<br/>Collectors.lua + Core.lua"]
    Mem[("ForeverCompanionDB<br/>(table Lua en mémoire)")]
    API -- lecture seule --> Addon --> Mem
  end
  Mem -- "écrit à la déconnexion<br/>ou au /reload" --> File["WTF/Account/COMPTE/<br/>SavedVariables/<br/>ForeverCompanion.lua"]
  File -- "choisi ou glissé<br/>par l'utilisateur" --> PWA
  subgraph PWA["PWA (navigateur PC ou téléphone)"]
    Reader["FileReader"] --> Parser["lua-parser.js<br/>(Lua vers objet JS)"] --> Render["app.js<br/>(rendu des sections)"]
    Render <--> LS[("localStorage<br/>dernière donnée")]
    SW["sw.js<br/>(cache hors ligne)"]
  end
```

Sans synchro, aucun serveur ni réseau entre les deux. La partie 2 se
branche sur la flèche "fichier" : voir la section 6 ci-dessous et
[SYNC.md](SYNC.md).

## 2. Addon : cycle de vie d'un export

```mermaid
sequenceDiagram
  participant Jeu
  participant Core as Core.lua
  participant Col as Collectors.lua
  participant DB as ForeverCompanionDB
  Jeu->>Core: ADDON_LOADED (initDB)
  Jeu->>Core: PLAYER_LOGIN
  Core->>Core: scheduleExport() (throttle 5 s)
  Jeu->>Core: BAG_UPDATE x20, QUEST_LOG_UPDATE...
  Note over Core: déjà programmé : ignoré
  Core->>Core: timer écoulé, hors combat ?
  Core->>Col: Identity, Money, Talents, Equipment, Bags, Skills, Quests
  Col-->>Core: tables simples (pcall partout)
  Core->>DB: characters["Nom-Royaume"] = instantané
  Jeu->>Core: TRADE_SKILL_SHOW (fenêtre Alchimie ouverte)
  Core->>DB: recipes["Alchimie"] = liste
  Jeu->>Core: PLAYER_LOGOUT
  Core->>DB: export final synchrone
  Jeu->>Jeu: écriture du fichier SavedVariables
```

Règles :

- **Throttle** : un seul export au plus toutes les 5 secondes, quel que
  soit le nombre d'événements reçus.
- **Combat** : si `InCombatLockdown()` est vrai, l'export est reporté à
  `PLAYER_REGEN_ENABLED`. Seul l'export de déconnexion passe outre.
- **Robustesse** : chaque fonction d'API est cherchée dynamiquement
  (`api("Nom")`) puis appelée dans un `pcall` (`safe(...)`). Si un
  collecteur entier échoue, l'ancienne valeur est conservée.
- **Valeurs secrètes** (héritées de Midnight) : `issecretvalue(v)` est
  testé si la fonction existe, la valeur est alors remplacée par `nil`.

## 3. Format de données (formatVersion = 1)

```mermaid
classDiagram
  class ForeverCompanionDB {
    formatVersion: 1
    addonVersion: "0.1.0"
    lastCharacter: "Nom-Royaume"
    characters: map
  }
  class Character {
    exportedAt: nombre (Unix)
    exportedAtText: "AAAA-MM-JJ HH:MM:SS"
    money: cuivre
    identity
    talents
    equipment[]
    bags
    skills[]
    professions[]
    recipes: map métier
    quests[]
  }
  class Item { id; name; link; quality; count / slot }
  class Quest { id; title; level; zone; state; objectives[] }
  ForeverCompanionDB "1" --> "*" Character
  Character --> Item
  Character --> Quest
```

`state` d'une quête vaut `inProgress`, `complete` ou `failed`.
Les quantités d'inventaire sont regroupées par ID d'objet (3 piles de
Feuillargent donnent une seule ligne de 27).

## 4. PWA : flux de données

```mermaid
flowchart TD
  Start([Ouverture]) --> Restore{localStorage<br/>contient des données ?}
  Restore -- oui --> Render
  Restore -- non --> Drop[Zone de dépôt]
  Drop -- fichier --> Read[FileReader.readAsText]
  Read --> Parse[LuaParser.parse]
  Parse -- erreur --> Msg[Message d'erreur avec n° de ligne]
  Parse --> Validate[ForeverCompanionDB présent ?<br/>personnages ?]
  Validate --> Save[localStorage.setItem] --> Render[render : Fiche, Équipement,<br/>Inventaire, Métiers, Quêtes]
```

Le parseur Lua (`pwa/lua-parser.js`) fonctionne en deux temps :
découpage en jetons (chaînes, nombres, noms, ponctuation, commentaires
ignorés), puis descente récursive (`parseValue` appelle `parseTable` qui
rappelle `parseValue`). Une table dont les clés sont exactement 1..n
devient un tableau JS, sinon un objet.

## 5. Choix techniques

| Sujet | Choix | Raison |
|---|---|---|
| Stockage addon | SavedVariables par compte | Un seul fichier pour tous les personnages |
| Découpage addon | `Collectors.lua` (lecture) / `Core.lua` (événements) | Les collecteurs se testent hors jeu avec une fausse API |
| Compatibilité API | recherche dynamique + `pcall` + double chemin (ancienne API / `C_*`) | L'API exacte de Forever 1.60.1 n'est pas entièrement documentée |
| Parseur | écrit à la main, environ 250 lignes | Pas de dépendance, pas de build, format SavedVariables très limité |
| Rendu | `document.createElement` + `textContent` | Pas de framework, pas d'injection HTML possible |
| Hors ligne | service worker "cache d'abord" | Simple et suffisant pour une appli statique |
| Tests | `node --test` (intégré à Node) + `lua5.1` avec fausse API | Aucun `npm install` nécessaire |
| Déploiement HTTPS | GitHub Pages via GitHub Actions (optionnel) | Le service worker exige HTTPS sur téléphone |

## 6. Synchronisation (partie 2)

```mermaid
sequenceDiagram
  participant PC as Script PC
  participant W as Relais (Worker)
  participant KV as Workers KV
  participant BN as API Battle.net
  participant P as PWA (téléphone)
  PC->>W: PUT /api/addon (ForeverCompanion.lua)
  W->>KV: put("addon:savedvariables", texte, {uploadedAt})
  P->>W: GET /api/addon
  W-->>P: texte + X-Uploaded-At
  P->>W: GET /api/character/brêle-étendard
  alt en cache (10 min)
    W->>KV: get("bnet:brêle-étendard")
  else
    W->>BN: POST oauth.battle.net/token (secret)
    W->>BN: 10 sections en parallèle (namespace profile-forever-eu)
    W->>W: simplifyCharacter (format proche de l'addon)
    W->>KV: put(cache, TTL 600 s)
  end
  W-->>P: JSON simplifié
  P->>P: mergeCharacter : section par section, la source la plus récente
```

| Sujet | Choix | Raison |
|---|---|---|
| Relais | Cloudflare Worker, code collé dans le tableau de bord | Gratuit, HTTPS, secrets chiffrés, aucun npm ni wrangler |
| Stockage | Workers KV (dernier fichier + cache API 10 min) | Gratuit, une seule valeur à garder |
| Authentification | jeton partagé `SYNC_TOKEN` + CORS limité à l'adresse de la PWA | Simple, suffisant pour un usage personnel |
| Envoi depuis le PC | script Python (bibliothèque standard), vérification toutes les 5 s | Python est présent sur Debian, Node ne l'est pas ; fonctionne avec tous les navigateurs |
| Fusion | par section, la plus récente gagne ; égalité à 1 min près : l'addon (plus détaillé) | L'API a 20 à 40 min de retard, l'addon est à jour dès la déconnexion |
| Format API | simplifié côté relais vers le format de l'addon | La PWA réutilise ses affichages, réponse plus légère pour le mobile |
| Tests | pages HTML + module ES, `fetch` remplacé par un faux Battle.net | Testable sans Node et sans clé Battle.net |

