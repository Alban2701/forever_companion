# Forever Companion

Application compagnon pour **World of Warcraft: Forever** (version 1.60.1,
interface `16001`) : vos personnages sur le téléphone ou le PC, avec la
fiche et l'équipement façon jeu, les infobulles complètes des objets et
des talents, les métiers, quêtes, réputations, hauts faits et la guilde.

**Ouvrir l'appli : <https://alban2701.github.io/forever_companion/>**

> Projet non officiel, sans lien avec Blizzard Entertainment. Aucun logo ni élément graphique du jeu n'est embarqué (les images affichées viennent de l'API officielle).
> Code, textes et documentation ont été principalement générés par une IA (Claude, d'Anthropic), sous la direction de l'auteur du projet. L'appli le dit aussi dans sa fenêtre « À propos ».
> L'addon n'automatise aucune action, ne lit ni la mémoire ni l'écran, et ne contourne aucune restriction (combat, rechargement de l'interface).

## Quelle documentation lire ?

| Vous êtes... | Lisez |
|---|---|
| **Joueur** : vous voulez voir vos persos, installer l'appli ou l'addon | [Guide du joueur](docs/JOUEUR.md) (sans terminal) |
| **Propriétaire** : vous hébergez le relais, l'appli et les installateurs | [Guide du propriétaire](docs/SYNC.md) |
| **Développeur** : vous modifiez le code | ce README, puis [Architecture](docs/ARCHITECTURE.md) |

## Ce que contient le projet

- **Appli (PWA)** en HTML/CSS/JS vanilla, sans build : installable, hors
  ligne, plusieurs persos, accueil en une question (« nom de votre perso »
  avec autocomplétion), swipe entre onglets sur téléphone.
- **Relais** Cloudflare Worker : garde la clé Battle.net, lecture publique
  avec cache de 10 minutes et limite par adresse IP, publié tout seul par
  GitHub Actions.
- **Addon Lua** `ForeverCompanion` (facultatif) : lit dans le jeu ce que
  Battle.net ne donne pas (sacs, or, zone, objectifs de quête).
- **Installateur** en un double-clic (Windows, Linux, macOS) : installe
  l'addon et envoie ses données au relais, relié au téléphone par un code
  de jumelage (`/fc` en jeu).

Parties 1 (addon + appli) et 2 (synchro) faites. Partie 3 à venir : aide
aux quêtes avec base de données.

## Sommaire (développeurs)

1. [Arborescence](#1-arborescence)
2. [Architecture en bref](#2-architecture-en-bref)
3. [Format des données](#format-des-données)
4. [Lancer l'appli en local](#4-lancer-lappli-en-local)
5. [Tests automatiques (sans le jeu)](#5-tests-automatiques-sans-le-jeu)
6. [Publier une modification](#6-publier-une-modification)
7. [Checklist de test pas à pas](#7-checklist-de-test-pas-à-pas)
8. [Points d'API Forever à vérifier en jeu](#8-points-dapi-forever-à-vérifier-en-jeu)

## 1. Arborescence

```
forever_companion/
├── README.md                       ce fichier
├── .gitignore
├── .github/workflows/
│   ├── pages.yml                   construit les installateurs et publie pwa/ sur GitHub Pages
│   └── relay.yml                   publie relay/ sur Cloudflare
├── docs/
│   ├── JOUEUR.md                   guide du joueur
│   ├── SYNC.md                     guide du propriétaire (relais, publication, synchro PC)
│   └── ARCHITECTURE.md             schémas (Mermaid) et choix techniques
├── addon/
│   └── ForeverCompanion/           dossier copié dans Interface\AddOns\
│       ├── ForeverCompanion.toc    métadonnées, déclaration des SavedVariables
│       ├── Collectors.lua          lecture de l'API du jeu (une fonction par type de donnée)
│       └── Core.lua                événements, throttle, base de données, code de jumelage, /fc
├── pwa/                            racine du site web (servie telle quelle)
│   ├── index.html                  accueil, onglets, réglages, dialogues
│   ├── style.css
│   ├── config.js                   relais par défaut (defaultRelayUrl)
│   ├── app.js                      état, rendu, mannequin, infobulles, accueil, réglages, swipe
│   ├── guild.js                    onglet Guilde et consultation d'un membre
│   ├── guides.js                   onglet Guides (liens lore, donjons, quêtes)
│   ├── sync.js                     appels au relais, lien #fc-setup, fusion addon + Battle.net
│   ├── lua-parser.js               parseur Lua minimal (SavedVariables vers objet JS)
│   ├── vendor/qrcode.js            bibliothèque QR code (MIT, copiée telle quelle)
│   ├── manifest.json               rend l'appli installable
│   ├── sw.js                       service worker : cache hors ligne
│   ├── demo/ForeverCompanion.lua   exemple (données fictives, généré par le mock)
│   └── icons/                      icônes SVG originales + PNG générés
├── relay/
│   ├── worker.js                   relais Cloudflare Worker
│   └── wrangler.toml               réglages de publication et variables publiques
├── tests/
│   ├── lua-parser.test.js          parseur (node --test)
│   ├── relay.test.html             relais avec un faux Battle.net (navigateur)
│   ├── sync.test.html              fusion addon + Battle.net (navigateur)
│   ├── harness.js                  mini outil de test pour les pages ci-dessus
│   ├── test_push_savedvariables.py script PC, avec un faux relais (unittest)
│   └── test_installer.py           installateur, sans fenêtre (unittest)
└── tools/
    ├── installer/installer.py      installateur en un double-clic (construit par pages.yml)
    ├── sync/push_savedvariables.py envoi de ForeverCompanion.lua au relais (script)
    ├── sync/forever-companion-sync.service  modèle de service systemd
    ├── mock/run-addon-mock.lua     exécute l'addon hors jeu avec une fausse API
    └── icons/make-png.html         régénère les PNG à partir des SVG, dans le navigateur
```

## 2. Architecture en bref

```mermaid
flowchart LR
  API["API du jeu"] --> Addon["Addon"] -- "/reload ou déconnexion" --> F["ForeverCompanion.lua"]
  F --> PC["Synchro PC<br/>(installateur)"] -- "code de jumelage" --> R["Relais<br/>Cloudflare"]
  BN["API Battle.net"] <--> R
  R --> P["Appli (PWA)"]
  F -. "fichier ouvert à la main" .-> P
```

- **Addon en deux fichiers** : `Collectors.lua` ne fait que lire l'API ;
  `Core.lua` gère les événements, le throttle (5 s minimum entre deux
  exports), le report hors combat, le code de jumelage et la commande `/fc`.
- **API défensive** : chaque fonction est cherchée dynamiquement puis
  appelée dans un `pcall`, avec deux chemins (ancienne API Classic et
  espaces `C_*`). Les « valeurs secrètes » de Midnight sont neutralisées
  via `issecretvalue`.
- **Relais** : simplifie les réponses Battle.net au format de l'addon,
  ajoute icônes et infobulles, garde 10 min en cache, limite par IP.
- **PWA sans framework ni build** : scripts classiques, rendu par
  `createElement` + `textContent` (aucune injection HTML possible),
  `localStorage`, service worker « cache d'abord ».
- **Fusion** : pour chaque section, la source la plus récente (addon ou
  Battle.net) est affichée.

Détails : [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

### Format des données

```lua
ForeverCompanionDB = {
  formatVersion = 1,
  addonVersion = "0.2.0",
  pairCode = "K7QM-3XZD-P9HW",            -- code de jumelage (créé par l'addon)
  lastCharacter = "Grokzug-Sombrelune",
  characters = {
    ["Grokzug-Sombrelune"] = {
      exportedAt = 1764495198,                -- horodatage Unix
      exportedAtText = "2026-11-30 10:33:18",
      identity = { name, realm, level, race, raceFile, class, classFile, classId, sex, faction,
                   guild = { name, rank }, xp, xpMax, restedXp,
                   zone = { zone, subZone, mapId, mapName } },
      money = 13752,                          -- en cuivre : 1 po 37 pa 52 pc
      talents = { mainTree = "Affliction", distribution = { 5, 2, 0 }, trees = { ... } },
      equipment = { { slot = "HeadSlot", slotId = 1, id, name, link, quality }, ... },
      bags = { bags = { { bag = 0, slots = 16, used = 5 } }, items = { { id, name, count, link, quality } } },
      skills = { ... },                       -- toutes les compétences (armes, etc.)
      professions = { { name = "Herboristerie", rank = 72, maxRank = 150 }, ... },
      recipes = { ["Alchimie"] = { rank, maxRank, scannedAt, recipes = { { name, itemId, difficulty, craftable } } } },
      quests = { { id, title, level, zone, state = "inProgress" | "complete" | "failed",
                   objectives = { { text, type, done } } } },
    },
  },
}
```

Un exemple complet généré par le mock se trouve dans
[pwa/demo/ForeverCompanion.lua](pwa/demo/ForeverCompanion.lua). Le format
des réponses du relais est décrit dans [docs/SYNC.md](docs/SYNC.md#10-référence-du-relais).

## 4. Lancer l'appli en local

```bash
cd pwa
python3 -m http.server 8000
```

Ouvrez <http://localhost:8000>. Le service worker et le manifeste ne
fonctionnent qu'en `http://localhost` ou en HTTPS, jamais en `file://`.
`http://localhost:8000` est déjà dans `ALLOWED_ORIGINS` (`relay/wrangler.toml`) :
l'appli locale parle au vrai relais.

Pour un essai sur téléphone sans publier : `python3 -m http.server 8000 --bind 0.0.0.0`
puis `http://<IP-du-PC>:8000` (même Wi-Fi). L'affichage fonctionne, mais
ni l'installation, ni le hors ligne, ni le relais (adresse non autorisée).

## 5. Tests automatiques (sans le jeu)

Aucune installation de paquet n'est nécessaire.

```bash
# Parseur Lua (Node.js 18 ou plus)
node --test tests/lua-parser.test.js

# Addon exécuté hors jeu avec une fausse API (Lua 5.1, comme dans WoW).
# Régénère pwa/demo/ForeverCompanion.lua et vérifie le throttle.
lua5.1 tools/mock/run-addon-mock.lua

# Script PC et installateur (Python 3, faux relais local, sans fenêtre)
python3 -m unittest discover -s tests -p "test_*.py" -v
```

Le relais et la fusion se testent dans un navigateur, depuis la racine du dépôt :

```bash
python3 -m http.server 8000
```

Puis ouvrez <http://localhost:8000/tests/relay.test.html> et
<http://localhost:8000/tests/sync.test.html> : chaque test s'affiche en
vert (OK) ou en rouge (ÉCHEC). Le résultat est aussi rangé dans
`window.testResults` (`{ passed, failed, failures }`), pratique pour les
lancer avec Playwright.

## 6. Publier une modification

Tout part d'un push sur `main` :

| Dossier modifié | Ce qui se passe |
|---|---|
| `relay/` | `relay.yml` publie le Worker sur Cloudflare |
| `pwa/`, `addon/`, `tools/sync/`, `tools/installer/` | `pages.yml` teste et construit les 3 installateurs, puis publie l'appli |

À ne pas oublier :

- **Appli** : changez `CACHE_VERSION` dans `pwa/sw.js` à chaque version,
  sinon les appareils gardent les anciens fichiers.
- **Addon** : `## Version` dans le `.toc` et `ADDON_VERSION` dans `Core.lua`.
  Gardez `formatVersion` compatible (un format plus récent que celui de
  l'appli affiche un avertissement et des infos peuvent manquer).
- **Adresse du relais** : `pwa/config.js` et `DEFAULT_RELAY_URL` dans
  `tools/sync/push_savedvariables.py` doivent rester identiques.
- Ne committez **jamais** un vrai fichier SavedVariables (le `.gitignore`
  l'exclut) ni un secret.

Mise en place initiale (Cloudflare, Battle.net, secrets GitHub, Pages) :
[docs/SYNC.md](docs/SYNC.md).

## 7. Checklist de test pas à pas

**A. Installateur et addon en jeu**

- [ ] L'installateur trouve le jeu (ou le dossier choisi), copie l'addon : `Interface\AddOns\ForeverCompanion\ForeverCompanion.toc`.
- [ ] L'addon apparaît dans la liste AddOns de l'écran des personnages et est coché.
- [ ] Connexion sans erreur Lua (au besoin : `/console scriptErrors 1`).
- [ ] `/fc aide` affiche l'aide ; `/fc` affiche « Export effectué (X objets distincts, Y quêtes) » et le code de jumelage.
- [ ] En combat, `/fc` : « l'export sera fait à la fin du combat ».
- [ ] Fenêtre Alchimie ouverte puis refermée, `/fc status` : « Recettes enregistrées pour 1 métier(s) ».
- [ ] `/reload` : l'installateur affiche le code et le QR code ; `synchro.log` montre l'envoi.

**B. Fichier SavedVariables**

- [ ] `WTF\Account\<COMPTE>\SavedVariables\ForeverCompanion.lua` existe, daté du `/reload`.
- [ ] Il commence par `ForeverCompanionDB = {` et contient `["formatVersion"] = 1` et `["pairCode"]`.
- [ ] Le personnage apparaît sous `["characters"]` avec la bonne date dans `exportedAtText`.
- [ ] Vérifiez les points de la section 8 (talents, métiers, quêtes en particulier).

**C. Appli**

- [ ] Accueil : « Quel est le nom de votre personnage ? », autocomplétion après quelques lettres.
- [ ] Un nom mal accentué propose « Vouliez-vous dire ».
- [ ] Fiche : rendu du personnage centré, 8 emplacements à gauche, 8 à droite, armes en bas, bordure à la couleur de la qualité.
- [ ] Toucher un objet ou un talent affiche l'infobulle complète avec icône.
- [ ] Code de jumelage saisi (ou QR code scanné) : onglet Inventaire, or et objectifs de quête apparaissent.
- [ ] Sans code de jumelage : pas d'onglet Inventaire.
- [ ] Sur téléphone : glissement entre onglets ; sur PC : cartes côte à côte.
- [ ] Guilde : liste des membres, recherche, toucher un membre ouvre sa fiche en lecture seule, Retour revient à la liste.
- [ ] Plusieurs persos : « + Ajouter », changement de perso dans la barre.
- [ ] Rechargement de la page : les données réapparaissent sans réseau.
- [ ] « Voir un exemple » puis « Retirer l'exemple ».
- [ ] Un fichier quelconque ouvert à la main : message d'erreur clair, pas de page blanche.

**D. Appli installable / hors ligne**

- [ ] Outils de développement (F12), Application, Manifest : aucune erreur, icônes visibles.
- [ ] Application, Service workers : `sw.js` « activated and is running ».
- [ ] Hors ligne, l'appli s'ouvre toujours avec les dernières données.
- [ ] Installation sur l'écran d'accueil du téléphone, affichage sans défilement horizontal.

## 8. Points d'API Forever à vérifier en jeu

Je me suis basé sur l'API Classic Era (1.15.x) et sur les notes publiques du patch 1.60.1 ([warcraft.wiki.gg](https://warcraft.wiki.gg/wiki/Patch_1.60.1/API_changes)), qui confirment l'interface `16001`, le type de jeu `forever` et l'arrivée des valeurs secrètes de Midnight. La liste complète des fonctions ajoutées/supprimées n'a pas pu être lue en entier. Chaque point ci-dessous est protégé dans le code (pas de plantage), mais une donnée peut manquer. Pour tester une fonction en jeu, utilisez `/dump` :

| # | Point incertain | Ce que le code suppose | Vérification en jeu |
|---|---|---|---|
| 1 | Nom du dossier du jeu | `_forever_` | Regardez dans `World of Warcraft\` |
| 2 | Numéro d'interface | `16001` | `/dump select(4, GetBuildInfo())` |
| 3 | Sacs : API moderne ou ancienne | `C_Container.GetContainerItemInfo` (table avec `hyperlink`, `stackCount`, `itemID`), repli sur `GetContainerItemInfo` | `/dump C_Container.GetContainerItemInfo(0, 1)` |
| 4 | Talents : forme de `GetTalentTabInfo` | Classic : `name, icon, pointsSpent, fileName` ; détection auto si la 1re valeur est un nombre (forme moderne) | `/dump GetTalentTabInfo(1)` |
| 5 | Talents : `GetTalentInfo(tab, i)` | `name, icon, tier, column, rank, maxRank` | `/dump GetTalentInfo(1, 1)` |
| 6 | Forever ajoute-t-il des **spécialisations** (Classic+) ? | Non : la « spécialisation » est l'arbre le plus rempli | `/dump C_SpecializationInfo`, `/dump GetSpecialization` |
| 7 | Compétences : `GetNumSkillLines` / `GetSkillLineInfo` | `name, isHeader, isExpanded, rank, temp, modifier, maxRank` | `/dump GetSkillLineInfo(1)` |
| 8 | Nom des en-têtes de métiers en français | `TRADE_SKILLS` / `SECONDARY_SKILLS` (globales), sinon « Métiers » / « Compétences secondaires » | `/dump TRADE_SKILLS, SECONDARY_SKILLS` |
| 9 | En-têtes repliés (Compétences, Journal de quêtes) | Les lignes d'un en-tête replié ne sont **pas** exportées (l'addon ne modifie pas votre interface) | Dépliez tout avant `/fc` |
| 10 | Quêtes : `GetQuestLogTitle(i)` | `title, level, suggestedGroup, isHeader, isCollapsed, isComplete, frequency, questID` ; repli sur `C_QuestLog.GetInfo` | `/dump GetQuestLogTitle(1)` |
| 11 | Objectifs : `GetQuestLogLeaderBoard(j, i)` | `text, type, finished` | `/dump GetQuestLogLeaderBoard(1, 2)` |
| 12 | Recettes : `GetTradeSkillLine`, `GetTradeSkillInfo`, `GetTradeSkillItemLink` | API Classic, fenêtre ouverte uniquement | Fenêtre Alchimie ouverte : `/dump GetTradeSkillInfo(2)` |
| 13 | Valeurs secrètes hors combat | `issecretvalue(v)` existe ; les valeurs lues hors combat ne sont pas secrètes | `/dump issecretvalue` ; vérifiez qu'aucun champ attendu n'est vide |
| 14 | Événements | `BAG_UPDATE_DELAYED`, `SKILL_LINES_CHANGED`, `CHARACTER_POINTS_CHANGED`, `TRADE_SKILL_SHOW/UPDATE` existent (sinon ignorés sans erreur) | Comportement de l'export automatique |
| 15 | Lecture des données pendant `PLAYER_LOGOUT` | Toutes les fonctions répondent encore | Comparez l'export « logout » avec un export manuel |
| 16 | `GetInventorySlotInfo("Finger0Slot")` et noms d'emplacements | Noms Classic ; repli sur les numéros 1 à 19 | `/dump GetInventorySlotInfo("Finger0Slot")` |
| 17 | `## AllowLoadGameType: forever` dans le `.toc` | Laissé en commentaire | À activer si vous voulez réserver l'addon à Forever |
| 18 | Format numérique du fichier (`inf`, `nan`) | Rare, géré approximativement par le parseur | Seulement si un chargement échoue |

Astuce : si une donnée manque, `/fc status` affiche la dernière erreur interne capturée.
