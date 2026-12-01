# Forever Companion

Application compagnon personnelle pour **World of Warcraft: Forever** (version 1.60.1, interface `16001`).

- **Addon Lua** `ForeverCompanion` : lit les informations du personnage via l'API officielle du jeu et les range dans un fichier SavedVariables.
- **PWA** (HTML/CSS/JS vanilla, sans build) : charge ce fichier, l'affiche joliment sur PC ou téléphone, fonctionne hors ligne et s'installe comme une application.
- **Synchro** (partie 2) : un relais Cloudflare Worker gratuit combine l'API Battle.net (réputations, hauts faits, stats...) et le fichier de l'addon envoyé automatiquement par le PC (sacs, or, objectifs de quête). Guide complet : [docs/SYNC.md](docs/SYNC.md).

> Projet non officiel, sans lien avec Blizzard Entertainment. Aucun logo ni élément graphique du jeu n'est utilisé.
> L'addon n'automatise aucune action, ne lit ni la mémoire ni l'écran, et ne contourne aucune restriction (combat, rechargement de l'interface).

Parties 1 et 2 sur 3. L'aide aux quêtes (partie 3) n'est pas encore faite.

## Sommaire

1. [Arborescence](#1-arborescence)
2. [Architecture](#2-architecture)
3. [Installer l'addon](#3-installer-laddon)
4. [Trouver le fichier SavedVariables](#4-trouver-le-fichier-savedvariables)
5. [Lancer la PWA](#5-lancer-la-pwa)
6. [Tests automatiques (sans le jeu)](#6-tests-automatiques-sans-le-jeu)
7. [Checklist de test pas à pas](#7-checklist-de-test-pas-à-pas)
8. [Points d'API Forever à vérifier en jeu](#8-points-dapi-forever-à-vérifier-en-jeu)
9. [Publier sur GitHub](#9-publier-sur-github)

## 1. Arborescence

```
forever-companion/
├── README.md                      ce fichier
├── .gitignore
├── .github/workflows/pages.yml    publication optionnelle de la PWA sur GitHub Pages
├── docs/
│   └── ARCHITECTURE.md            schémas (Mermaid) et choix techniques détaillés
├── addon/
│   └── ForeverCompanion/          dossier à copier dans Interface\AddOns\
│       ├── ForeverCompanion.toc   métadonnées, déclaration des SavedVariables
│       ├── Collectors.lua         fonctions de lecture de l'API (une par type de donnée)
│       └── Core.lua               événements, throttle, base de données, code de jumelage, /fc
├── pwa/                           racine du site web (à servir telle quelle)
│   ├── index.html
│   ├── style.css
│   ├── app.js                     logique de l'appli (chargement, mémorisation, rendu)
│   ├── lua-parser.js              parseur Lua minimal (SavedVariables vers objet JS)
│   ├── sync.js                    synchro avec le relais et fusion addon + Battle.net
│   ├── vendor/qrcode.js           bibliothèque QR code (MIT, copiée telle quelle)
│   ├── manifest.json              rend l'appli installable
│   ├── sw.js                      service worker : cache hors ligne
│   ├── demo/ForeverCompanion.lua  fichier d'exemple (données fictives)
│   └── icons/                     icônes SVG originales + PNG générés
├── relay/
│   ├── worker.js                  relais Cloudflare Worker (clé Battle.net + stockage du fichier)
│   └── wrangler.toml              réglages de publication (workflow .github/workflows/relay.yml)
├── tests/
│   ├── lua-parser.test.js         tests du parseur (node --test)
│   ├── relay.test.html            tests du relais avec un faux Battle.net (navigateur)
│   ├── sync.test.html             tests de la fusion addon + Battle.net (navigateur)
│   ├── harness.js                 mini outil de test pour les pages ci-dessus
│   └── test_push_savedvariables.py tests du script PC (python3 -m unittest)
│   └── test_installer.py       tests de l'installateur (sans fenêtre)
└── tools/
    ├── sync/push_savedvariables.py   envoie ForeverCompanion.lua au relais (PC)
    ├── sync/forever-companion-sync.service  service systemd pour le lancer au démarrage
    ├── installer/installer.py   installateur en un double-clic (Windows, Linux, macOS), construit par GitHub Actions
    ├── mock/run-addon-mock.lua    exécute l'addon hors jeu avec une fausse API
    └── icons/make-png.html        régénère les PNG à partir des SVG, dans le navigateur
```

## 2. Architecture

```mermaid
flowchart LR
  API["API du jeu<br/>(lecture seule)"] --> Addon["Addon<br/>Collectors + Core"] --> DB[("ForeverCompanionDB<br/>en mémoire")]
  DB -- "déconnexion ou /reload" --> F["SavedVariables/<br/>ForeverCompanion.lua"]
  F -- "fichier choisi ou glissé" --> P["PWA : FileReader, lua-parser.js, app.js"]
  P <--> LS[("localStorage")]
```

**Choix techniques, en bref**

- **Addon en deux fichiers** : `Collectors.lua` ne fait que lire l'API et renvoyer des tables simples ; `Core.lua` gère les événements, le throttle (5 s minimum entre deux exports), le report hors combat et la commande `/fc` (alias `/fcompanion`). Cette séparation permet de tester les collecteurs hors du jeu.
- **API défensive** : chaque fonction est cherchée dynamiquement puis appelée dans un `pcall`. Pour les sacs et les quêtes, deux chemins existent (ancienne API Classic et espaces de noms `C_*`). Les « valeurs secrètes » introduites avec Midnight sont neutralisées via `issecretvalue` quand cette fonction existe.
- **Une base par compte**, indexée par `"Nom-Royaume"`, avec `formatVersion = 1` pour pouvoir faire évoluer le format.
- **PWA sans framework ni build** : trois scripts classiques, rendu par `createElement` + `textContent` (aucune injection HTML possible), mémorisation dans `localStorage`, service worker « cache d'abord ».
- **Parseur Lua écrit à la main** : analyse lexicale puis descente récursive, expliqué en tête de `pwa/lua-parser.js`.

Schémas détaillés (séquence d'export, modèle de données, flux de la PWA) : [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

### Format des données

```lua
ForeverCompanionDB = {
  formatVersion = 1,
  addonVersion = "0.1.0",
  lastCharacter = "Grokzug-Sombrelune",
  characters = {
    ["Grokzug-Sombrelune"] = {
      exportedAt = 1764495198,                -- horodatage Unix
      exportedAtText = "2026-11-30 10:33:18",
      identity = { name, realm, level, race, class, classFile, faction, guild, xp, xpMax,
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

Un exemple complet généré par l'addon se trouve dans [pwa/demo/ForeverCompanion.lua](pwa/demo/ForeverCompanion.lua).

## 3. Installer l'addon

1. Repérez le dossier d'installation du jeu. Avec le Battle.net par défaut sous Windows :
   `C:\Program Files (x86)\World of Warcraft\`
   Chaque version du jeu a son sous-dossier (`_retail_`, `_classic_era_`, ...). Pour Forever, il s'agit probablement de `_forever_` (**à vérifier**, voir section 8).
2. Copiez le dossier `addon/ForeverCompanion` dans :
   ```
   World of Warcraft\_forever_\Interface\AddOns\ForeverCompanion\
   ```
   Le nom du dossier doit être exactement `ForeverCompanion` (identique au nom du `.toc`). Créez `Interface\AddOns` s'il n'existe pas.
   Résultat attendu : `...\Interface\AddOns\ForeverCompanion\ForeverCompanion.toc`.
3. Lancez le jeu. À l'écran de sélection des personnages, cliquez sur **AddOns** (en bas à gauche), cochez **Forever Companion**. S'il est marqué « Obsolète », cochez « Charger les addons obsolètes » (ou mettez à jour la ligne `## Interface:` du `.toc`).
4. En jeu, tapez `/fc help`.

### Commandes

| Commande | Effet |
|---|---|
| `/fc` (ou `/fcompanion`) | Exporte immédiatement (hors combat) et affiche le code de jumelage |
| `/fc code` | Affiche le code de jumelage, à entrer dans l'appli (Réglages, Addon WoW) |
| `/fc nouveau-code` | Remplace le code de jumelage (l'ancien ne marche plus) |
| `/fc status` | Nombre de personnages, date du dernier export, métiers dont les recettes sont connues |
| `/fc help` | Aide |

**Important : le fichier n'est écrit sur le disque qu'à la déconnexion, en quittant le jeu ou après un `/reload` tapé par vous.** L'addon met à jour la table en mémoire en continu, mais le jeu ne l'enregistre qu'à ces moments-là. En cas de plantage du jeu, les modifications de la session sont perdues. L'addon ne déclenche jamais de `/reload` lui-même.

**Recettes** : le jeu ne fournit la liste des recettes que lorsque la fenêtre du métier est ouverte. Ouvrez une fois la fenêtre **Alchimie** (l'herboristerie n'a pas de recettes) pour qu'elles soient enregistrées ; elles sont conservées ensuite.

## 4. Trouver le fichier SavedVariables

```
World of Warcraft\_forever_\WTF\Account\<NOM_DU_COMPTE>\SavedVariables\ForeverCompanion.lua
```

- `<NOM_DU_COMPTE>` est un dossier en MAJUSCULES, souvent un numéro du type `12345678#1`. S'il y en a plusieurs, prenez celui qui contient `ForeverCompanion.lua`.
- Ignorez `ForeverCompanion.lua.bak` : c'est la version précédente.
- Sur macOS : `/Applications/World of Warcraft/_forever_/WTF/Account/<NOM_DU_COMPTE>/SavedVariables/`.

## 5. Lancer la PWA

### Sur PC (le plus simple)

Python est inclus sur macOS/Linux et s'installe en un clic sur Windows.

```bash
cd pwa
python -m http.server 8000      # ou "python3 -m http.server 8000"
```

Ouvrez <http://localhost:8000>, choisissez **J'ai WoW et l'addon sur cet ordinateur** (ou glissez le fichier n'importe où sur la page), ou **Juste voir un exemple** pour tester sans le jeu.

Pourquoi un serveur et pas un double-clic sur `index.html` ? Le service worker et le manifeste ne fonctionnent qu'en `http://localhost` ou en HTTPS, jamais en `file://`.

### Sur téléphone

- **Pour un essai rapide** : lancez le serveur avec `python -m http.server 8000 --bind 0.0.0.0` et ouvrez `http://<IP-du-PC>:8000` depuis le téléphone (même Wi-Fi). L'affichage fonctionne, mais **pas** l'installation ni le mode hors ligne, car ce n'est pas du HTTPS.
- **Pour l'installer vraiment** : publiez la PWA en HTTPS. Le dépôt contient un workflow GitHub Pages prêt à l'emploi (voir section 9). Ensuite :
  - Android (Chrome) : menu ⋮ > **Installer l'application** (ou bouton « Installer » dans l'appli).
  - iPhone (Safari) : bouton Partager > **Sur l'écran d'accueil**.
- Sans synchro, copiez le fichier `.lua` sur le téléphone vous-même (câble, cloud...). Avec la synchro (bouton ⚙, voir [docs/SYNC.md](docs/SYNC.md)), tout arrive tout seul.

## 6. Tests automatiques (sans le jeu)

Aucune installation de paquet n'est nécessaire.

```bash
# Parseur Lua (Node.js 18 ou plus)
node --test tests/lua-parser.test.js

# Addon exécuté hors jeu avec une fausse API (Lua 5.1, comme dans WoW).
# Régénère pwa/demo/ForeverCompanion.lua et vérifie le throttle.
lua5.1 tools/mock/run-addon-mock.lua

# Script PC de synchro (Python 3, avec un faux relais local)
python3 -m unittest discover -s tests -p "test_*.py" -v
```

Le relais et la fusion se testent dans un navigateur (pas besoin de Node).
Depuis la racine du dépôt :

```bash
python3 -m http.server 8000
```

Puis ouvrez <http://localhost:8000/tests/relay.test.html> et
<http://localhost:8000/tests/sync.test.html> : chaque test s'affiche en
vert (OK) ou en rouge (ÉCHEC).

## 7. Checklist de test pas à pas

**A. Addon en jeu**

- [ ] Le dossier est bien `Interface\AddOns\ForeverCompanion\ForeverCompanion.toc`.
- [ ] L'addon apparaît dans la liste AddOns de l'écran des personnages et est coché.
- [ ] Connexion sans message d'erreur Lua (activez au besoin l'affichage des erreurs : `/console scriptErrors 1`).
- [ ] `/fc help` affiche l'aide.
- [ ] `/fc` affiche « Export effectué (X objets distincts, Y quêtes) ». Vérifiez X et Y à l'œil.
- [ ] Engagez un combat puis tapez `/fc` : message « l'export sera fait à la fin du combat ».
- [ ] Ouvrez la fenêtre Alchimie, refermez-la, puis `/fc status` : « Recettes enregistrées pour 1 métier(s) ».
- [ ] Ramassez quelques herbes, changez une pièce d'équipement, acceptez une quête : aucune erreur, aucun ralentissement.
- [ ] Tapez `/reload` (ou déconnectez-vous).

**B. Fichier SavedVariables**

- [ ] `WTF\Account\<COMPTE>\SavedVariables\ForeverCompanion.lua` existe et sa date de modification correspond au `/reload`.
- [ ] Ouvert dans un éditeur de texte, il commence par `ForeverCompanionDB = {` et contient `["formatVersion"] = 1`.
- [ ] Votre personnage apparaît sous `["characters"]` avec la bonne date dans `exportedAtText`.
- [ ] Vérifiez les champs marqués « à vérifier » en section 8 (talents, métiers, quêtes en particulier).

**C. PWA sur PC**

- [ ] `python -m http.server 8000` dans `pwa/`, puis <http://localhost:8000>.
- [ ] « Voir un exemple » affiche le personnage fictif.
- [ ] Glissez votre vrai fichier sur la page : message « Fichier chargé ».
- [ ] Fiche : nom, niveau 16, Orc, Démoniste, zone, or, répartition des talents.
- [ ] Fiche : mannequin façon fenêtre Personnage (8 emplacements à gauche, 8 à droite, armes en bas), bordure à la couleur de la qualité ; toucher (ou survoler) un emplacement affiche l'infobulle de l'objet.
- [ ] Après une synchro Battle.net : rendu du personnage au centre et icônes des objets (API officielle). Sans synchro : silhouette et noms d'emplacements.
- [ ] Inventaire : quantités regroupées, le filtre « herbe » ou un ID fonctionne.
- [ ] Métiers : Herboristerie et Alchimie avec leur niveau ; recettes si la fenêtre a été ouverte.
- [ ] Quêtes : groupées par zone, état « en cours » / « terminée », objectifs.
- [ ] Rechargez la page (F5) : les données réapparaissent sans recharger le fichier (localStorage).
- [ ] Avec un 2e personnage exporté : le sélecteur « Personnage » apparaît et change l'affichage.
- [ ] Chargez un fichier quelconque (ex. un autre `.lua`) : message d'erreur clair, pas de page blanche.
- [ ] « Effacer les données mémorisées » vide l'affichage.

**D. PWA installable / hors ligne**

- [ ] Outils de développement (F12) > Application > Manifest : aucune erreur, icônes visibles.
- [ ] Application > Service workers : `sw.js` « activated and is running ».
- [ ] Coupez le serveur Python, rechargez : l'appli s'ouvre toujours (hors ligne).
- [ ] Le bouton « Installer » apparaît dans Chrome/Edge ; l'appli installée s'ouvre dans sa propre fenêtre.
- [ ] Sur téléphone (via GitHub Pages) : installation sur l'écran d'accueil, affichage lisible sans défilement horizontal.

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

## 9. Publier sur GitHub

Le dépôt est déjà initialisé avec un premier commit sur la branche `main`. Il reste à :

1. Créer un dépôt **vide** sur GitHub (sans README ni licence), par exemple `forever-companion`.
2. Dans le dossier du projet :
   ```bash
   git remote add origin https://github.com/<votre-login>/forever-companion.git
   git push -u origin main
   ```
3. (Optionnel) Publier la PWA en HTTPS : sur GitHub, **Settings > Pages > Source : GitHub Actions**. Le workflow `.github/workflows/pages.yml` publie alors `pwa/` à chaque push. L'adresse sera `https://<votre-login>.github.io/forever-companion/`. GitHub Pages est gratuit pour un dépôt public ; pour un dépôt privé il faut une offre payante.

Pensez à ne **jamais** committer votre vrai fichier SavedVariables (le `.gitignore` l'exclut à la racine) et à choisir une licence avant de rendre le dépôt public (MIT par exemple).
