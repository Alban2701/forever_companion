# Architecture et conception

Document pour les développeurs. Pour l'utilisation : [guide du joueur](JOUEUR.md) ;
pour l'hébergement : [guide du propriétaire](SYNC.md).

## 1. Vue d'ensemble

Quatre pièces, chacune utilisable sans les suivantes :

```mermaid
flowchart LR
  subgraph Jeu["Client WoW Forever (PC)"]
    API["API officielle<br/>(UnitName, GetMoney,<br/>C_Container, GetQuestLogTitle...)"]
    Addon["Addon ForeverCompanion<br/>Collectors.lua + Core.lua"]
    Mem[("ForeverCompanionDB<br/>(table Lua en mémoire)")]
    API -- lecture seule --> Addon --> Mem
  end
  Mem -- "écrit à la déconnexion<br/>ou au /reload" --> File["SavedVariables/<br/>ForeverCompanion.lua"]
  File --> PCSync["Synchro PC<br/>installer.py --sync<br/>ou push_savedvariables.py"]
  PCSync -- "PUT /api/pair" --> Relay["Relais<br/>Cloudflare Worker"]
  Relay <--> BN["API Battle.net"]
  Relay -- "JSON simplifié<br/>+ fichier de l'addon" --> PWA
  File -. "ouvert ou glissé<br/>à la main" .-> PWA
  subgraph PWA["PWA (navigateur PC ou téléphone)"]
    Parser["lua-parser.js"] --> Merge["sync.js<br/>mergeCharacter"] --> Render["app.js + guild.js + guides.js<br/>(rendu)"]
    Render <--> LS[("localStorage")]
    SW["sw.js<br/>(cache hors ligne)"]
  end
```

1. **Addon** : lit l'API du jeu, range un instantané par personnage dans les SavedVariables.
2. **Synchro PC** (facultative) : envoie ce fichier au relais, identifié par le code de jumelage.
3. **Relais** : garde la clé Battle.net, simplifie les réponses, met en cache, limite les abus, stocke les fichiers jumelés.
4. **PWA** : affiche le tout, hors ligne compris. Sans relais, elle lit directement un fichier choisi à la main.

## 2. Addon : cycle de vie d'un export

```mermaid
sequenceDiagram
  participant Jeu
  participant Core as Core.lua
  participant Col as Collectors.lua
  participant DB as ForeverCompanionDB
  Jeu->>Core: ADDON_LOADED (initDB, création du code de jumelage si absent)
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
- **Code de jumelage** : 3 groupes de 4 caractères parmi 31 (sans 0/O ni
  1/I/L), créé une fois par compte et rangé dans `db.pairCode`.

## 3. Format de données (formatVersion = 1)

```mermaid
classDiagram
  class ForeverCompanionDB {
    formatVersion: 1
    addonVersion: "0.3.0"
    pairCode: "K7QM-3XZD-P9HW"
    questBook: map questID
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
    completedQuests: count, ids[]
    questTimes: map questID
  }
  class BookEntry { title; level; zone; factions; start; finish }
  class Item { id; name; link; quality; count / slot }
  class Quest { id; title; level; zone; state; objectives[] }
  ForeverCompanionDB "1" --> "*" Character
  Character --> Item
  Character --> Quest
  ForeverCompanionDB "1" --> "*" BookEntry
```

**Carnet de quêtes** (`questBook`, commun aux persos du compte) : rempli
par `Core.lua` aux événements `QUEST_DETAIL` / `QUEST_ACCEPTED` (donneur)
et `QUEST_COMPLETE` / `QUEST_TURNED_IN` (PNJ de rendu). `start` et
`finish` valent `{ npc, npcId, npcKind, zone, subZone, mapId, x, y }`
(coordonnées en %, absentes en donjon). `questTimes[id]` garde, par perso,
`accepted` et `turnedIn` (Unix). `completedQuests` vient de
`C_QuestLog.GetAllCompletedQuestIDs` ou `GetQuestsCompleted` ; la PWA en
fait l'union avec la liste Battle.net (`Sync.mergeCompleted`), puis
`Sync.questProgress` range tout par zone.

`state` d'une quête vaut `inProgress`, `complete` ou `failed`.
Les quantités d'inventaire sont regroupées par ID d'objet (3 piles de
Feuillargent donnent une seule ligne de 27). Détail des champs : [README](../README.md#format-des-données).

## 4. Relais (relay/worker.js)

```mermaid
sequenceDiagram
  participant PC as Synchro PC
  participant W as Relais (Worker)
  participant KV as Workers KV
  participant C as Cache API
  participant BN as API Battle.net
  participant P as PWA
  PC->>W: PUT /api/pair (X-Pair-Code, ForeverCompanion.lua)
  W->>KV: put("pair:" + sha256(code), texte, 90 jours)
  P->>W: GET /api/pair (X-Pair-Code)
  W-->>P: texte + X-Uploaded-At
  P->>W: GET /api/character/brêle-étendard
  alt en cache (10 min)
    W->>C: match("bnet:brêle-étendard")
  else
    W->>W: limite par IP (Battle.net)
    W->>BN: POST oauth.battle.net/token (secret)
    W->>BN: 10 sections en parallèle (namespace profile-forever-eu)
    W->>C: match("icons:item"), match("icons:spell")
    W->>BN: icônes manquantes, 20 au plus (static-forever-eu)
    W->>W: simplifyCharacter (format proche de l'addon, infobulles)
    W->>C: put(cache, 600 s)
    W->>KV: rememberKnown(nom) pour l'autocomplétion
  end
  W-->>P: JSON simplifié
  P->>P: mergeCharacter : section par section, la source la plus récente
```

- **Guilde** : `/api/guild/<perso>` retrouve le chemin de la guilde à
  partir de la fiche du perso (`guild.key.href`, déjà en cache le plus
  souvent), puis demande la guilde et ses membres (`/roster`) en parallèle.
- **Noms complets** : Battle.net renvoie parfois seulement le premier mot
  d'un nom en deux mots (« Maelok » pour « Maelok Sorciédok ») ;
  `fullCharacterName` garde le nom demandé quand les deux désignent le même slug.
- **Limites** : compteurs par IP et par fenêtre de temps dans le Cache API
  (`rateLimit`), sans quota d'écriture.
- **50 appels par requête** (offre gratuite Cloudflare, `fetch()` et Cache
  API comptés ensemble) : une fiche en fait au plus 41. Les icônes sont
  donc gardées en deux listes (`icons:item`, `icons:spell`, 1 appel pour
  lire, 1 pour écrire) et 20 nouvelles au plus sont demandées par requête
  (`MAX_ICON_FETCHES`) ; s'il en manque, la fiche n'est gardée qu'une
  minute en cache. Un échec du cache ou d'une section ne fait pas
  échouer la fiche.

## 5. PWA : organisation et flux

| Fichier | Rôle |
|---|---|
| `index.html` | squelette : accueil guidé, onglets, réglages, dialogues |
| `config.js` | `FOREVER_CONFIG.defaultRelayUrl`, relais commun à tous |
| `lua-parser.js` | parseur Lua minimal (SavedVariables vers objet JS) |
| `sync.js` | réglages, appels au relais, lien de configuration `#fc-setup`, fusion addon + Battle.net (fonctions pures, testées) |
| `guild.js` | onglet Guilde, consultation en lecture seule d'un membre |
| `guides.js` | onglet Guides : liens vers Wowhead Forever et warcraft.wiki.gg (aucun texte copié), liens des titres de quêtes |
| `app.js` | état, rendu des onglets, mannequin et infobulles, accueil, réglages, swipe |
| `sw.js` | service worker : cache de l'appli et des images Blizzard |
| `vendor/qrcode.js` | génération des QR codes (bibliothèque MIT copiée telle quelle) |

Tous sont des scripts classiques (pas de modules) chargés dans cet ordre :
`config.js`, `lua-parser.js`, `qrcode.js`, `sync.js`, `guild.js`, `guides.js`, `app.js`.
`guild.js` utilise des noms définis par `app.js` : c'est possible car ils
ne sont lus qu'à l'exécution, une fois tout chargé.

```mermaid
flowchart TD
  Start([Ouverture]) --> Link{"#fc-setup<br/>dans l'adresse ?"}
  Link -- oui --> Confirm[confirmation, puis réglages enregistrés]
  Link -- non --> Restore
  Confirm --> Restore{réglages ou données<br/>mémorisés ?}
  Restore -- non --> Welcome["Accueil : « Quel est le nom<br/>de votre personnage ? »<br/>(autocomplétion /api/characters)"]
  Welcome --> Check[nom vérifié sur Battle.net] --> Sync
  Restore -- oui --> Render
  Sync["syncNow : /api/character par perso suivi,<br/>/api/pair si code de jumelage"] --> Merge[mergeCharacter] --> Save[localStorage] --> Render
  Render["render : barre des persos, onglets<br/>Fiche, Inventaire, Métiers, Quêtes,<br/>Réputations, Hauts faits, Guilde"]
  Render -- "ouverture, retour au premier plan<br/>(au plus toutes les 5 min)" --> Sync
```

Points notables :

- **Plusieurs persos** : réglage `characters: []`, données Battle.net dans
  `state.apiByChar` (une entrée par slug). Un ancien réglage à un seul
  perso (`character`) est converti au chargement.
- **Fusion** : par section, la plus récente gagne ; à moins d'une minute
  d'écart, l'addon (plus détaillé) est préféré.
- **Mannequin** : rendu `character-media` au centre, 8 emplacements de
  chaque côté et les armes en bas. `frameRender` lit une fois les pixels du
  rendu (requête CORS) pour trouver la place réelle du personnage dans
  l'image, puis le centre en unités de conteneur (`cqw`/`cqh`).
- **Infobulles** : construites par `createElement` depuis
  `equipment[].tooltip` et `talents...` (jamais d'`innerHTML`), couleurs
  filtrées par `safeColor`.
- **Onglets** : sur téléphone (classe `.paged`), une carte à la fois et
  glissement horizontal (`setupSwipeTabs`) ; sur PC, cartes en grille.
  L'onglet Inventaire est masqué sans données de l'addon.
- **Guilde** : chargée seulement quand la carte devient visible
  (`IntersectionObserver`), gardée 10 min ; un membre touché s'ouvre en
  consultation (`visit`, jamais mémorisée), avec `history.pushState` pour
  que le bouton Retour revienne à la liste.

Stockage local : `foreverCompanion:v1` (données), `foreverCompanion:settings`
(réglages), `foreverCompanion:guilds` (dernières guildes),
`foreverCompanion:swiped` (astuce de glissement déjà vue).

Le parseur Lua fonctionne en deux temps : découpage en jetons (chaînes,
nombres, noms, ponctuation, commentaires ignorés), puis descente récursive
(`parseValue` appelle `parseTable` qui rappelle `parseValue`). Une table
dont les clés sont exactement 1..n devient un tableau JS, sinon un objet.

## 6. Installateur (tools/installer/installer.py)

```mermaid
flowchart LR
  Dbl["Double-clic"] --> Find["cherche le jeu<br/>(ou dossier choisi)"] --> Copy["copie l'addon<br/>dans Interface/AddOns"]
  Copy --> Self["se copie dans son dossier<br/>+ démarrage automatique"] --> Bg["lance --sync<br/>en arrière-plan"]
  Bg --> Wait["attend ForeverCompanion.lua<br/>(après /reload)"] --> QR["affiche le code<br/>et le QR code"]
```

Le mode `--sync` réutilise `push_savedvariables.py` (importé). Un serveur
local sur `127.0.0.1:47231` sert de verrou (une seule synchro) et permet à
une nouvelle installation d'arrêter l'ancienne. PyInstaller construit un
programme par système dans `pages.yml` ; l'addon est embarqué
(`--add-data`) et décompressé dans `sys._MEIPASS` à l'exécution.

## 7. Choix techniques

| Sujet | Choix | Raison |
|---|---|---|
| Stockage addon | SavedVariables par compte | Un seul fichier pour tous les personnages |
| Découpage addon | `Collectors.lua` (lecture) / `Core.lua` (événements) | Les collecteurs se testent hors jeu avec une fausse API |
| Compatibilité API | recherche dynamique + `pcall` + double chemin (ancienne API / `C_*`) | L'API exacte de Forever 1.60.1 n'est pas entièrement documentée |
| Parseur | écrit à la main, environ 300 lignes | Pas de dépendance, pas de build, format SavedVariables très limité |
| Rendu | `document.createElement` + `textContent` | Pas de framework, pas d'injection HTML possible |
| Hors ligne | service worker « cache d'abord » pour l'appli, « cache puis réseau » pour les images Blizzard (300 maximum) | Simple et suffisant pour une appli statique |
| Relais | Cloudflare Worker publié par GitHub Actions (`wrangler`) | Gratuit, HTTPS, secrets chiffrés, aucune manipulation à chaque modification |
| Accès | lecture publique + cache 10 min + limite par IP ; code de jumelage pour les sacs ; `SYNC_TOKEN` pour le propriétaire | Comme une appli publique, sans exposer la clé Battle.net ni les sacs d'un joueur |
| Stockage relais | Cache API (réponses, compteurs, icônes) + Workers KV (fichiers jumelés, noms connus) | Le Cache API n'a pas de quota d'écriture ; KV pour ce qui doit durer |
| Format API | simplifié côté relais vers le format de l'addon | La PWA réutilise ses affichages, réponse plus légère pour le mobile |
| Envoi depuis le PC | installateur PyInstaller (joueurs), script Python bibliothèque standard (développeurs) | Ni terminal ni Python pour les joueurs |
| Distribution | installateurs publiés avec l'appli sur GitHub Pages | Téléchargeables même depuis un dépôt privé |
| Tests | `node --test`, `lua5.1` avec fausse API, `unittest`, pages HTML de test | Aucun `npm install` nécessaire |
