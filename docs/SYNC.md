# Guide du propriétaire : relais, synchro et publication

Ce guide est pour la personne qui **héberge** Forever Companion : le relais
Cloudflare, l'appli sur GitHub Pages et les installateurs. Les joueurs,
eux, n'ont besoin que du [guide du joueur](JOUEUR.md).

Comptez 20 à 30 minutes la première fois. Tout est gratuit.

> Ne collez jamais vos secrets (secret Battle.net, `SYNC_TOKEN`, jeton
> Cloudflare) dans un chat, un ticket ou un commit. Ils vont uniquement
> dans le tableau de bord Cloudflare et dans les secrets GitHub.

## Sommaire

1. [Principe](#1-principe)
2. [Créer le jeton du propriétaire (SYNC_TOKEN)](#2-créer-le-jeton-du-propriétaire-sync_token)
3. [Créer la clé Battle.net](#3-créer-la-clé-battlenet)
4. [Déployer le relais sur Cloudflare](#4-déployer-le-relais-sur-cloudflare) (publication automatique : 4.4)
5. [Publier l'appli et les installateurs](#5-publier-lappli-et-les-installateurs)
6. [Envoi depuis le PC : installateur et script](#6-envoi-depuis-le-pc--installateur-et-script)
7. [Sécurité : mode public, limites et jumelage](#7-sécurité--mode-public-limites-et-jumelage)
8. [En cas de problème](#8-en-cas-de-problème)
9. [Limites à connaître](#9-limites-à-connaître)
10. [Référence du relais](#10-référence-du-relais)

## 1. Principe

```mermaid
flowchart LR
  subgraph PC["PC du joueur (facultatif)"]
    Jeu["WoW Forever<br/>+ addon"] -- "déconnexion ou /reload" --> F["ForeverCompanion.lua<br/>(contient le code de jumelage)"]
    F --> Sync["Synchro en arrière-plan<br/>(installateur ou script Python)"]
  end
  subgraph CF["Cloudflare (gratuit)"]
    W["Worker relais<br/>garde la clé Battle.net"]
    KV[("Workers KV<br/>fichiers jumelés,<br/>noms connus")]
    C[("Cache API<br/>réponses 10 min,<br/>compteurs par IP")]
    W <--> KV
    W <--> C
  end
  BN["API Battle.net<br/>profile-forever-eu<br/>static-forever-eu"]
  GH["GitHub Pages<br/>appli + installateurs"]
  Sync -- "PUT /api/pair" --> W
  W -- "OAuth + profil, guilde, icônes" --> BN
  Tel["Appli (PWA)"] -- "GET /api/character, /api/guild,<br/>/api/icons, /api/characters, /api/pair" --> W
  GH -- "fichiers de l'appli" --> Tel
```

Deux sources se complètent :

| Donnée | Battle.net (via le relais) | Addon (fichier du PC) |
|---|---|---|
| Niveau, race, classe, guilde, titre | oui | oui |
| Équipement avec infobulles complètes et icônes, talents avec icônes | oui | équipement et talents simples |
| Rendu du personnage | oui | non |
| Métiers, recettes | oui | oui (recettes : nombre réalisable en plus) |
| Journal de quêtes | liste seulement | avec niveaux, zones et **objectifs** |
| Quêtes terminées (total) | oui | non |
| Réputations, hauts faits, statistiques | oui | non |
| Guilde et liste des membres | oui | non |
| **Sacs, or, zone actuelle, expérience** | non | oui |
| Fraîcheur | 20 à 40 min après la déconnexion | dès la déconnexion ou le `/reload` |

Pour chaque section présente des deux côtés, l'appli affiche la plus
récente et l'indique en haut de la section (« Source : addon, il y a 5 min »).

## 2. Créer le jeton du propriétaire (SYNC_TOKEN)

Depuis le mode public et le code de jumelage, les joueurs n'en ont plus
besoin. Il reste utile au propriétaire :

- débogage (`?raw=1` sur `/api/guild`, et pas de limite par IP) ;
- mode privé (`PRIVATE` = `true`) : toute lecture l'exige alors ;
- ancien mode d'envoi du fichier (`/api/addon`, un seul fichier pour tout le relais).

Générez-en un long et aléatoire :

```bash
python3 -c "import secrets; print(secrets.token_urlsafe(32))"
```

Gardez-le dans votre gestionnaire de mots de passe. Dans l'appli, il se
range dans Réglages avancés, « Ancien code d'accès du PC ».

## 3. Créer la clé Battle.net

1. Allez sur <https://develop.battle.net> et connectez-vous avec votre compte Battle.net.
2. Menu **API Access**, bouton **Create Client**.
3. Remplissez :
   - *Client Name* : `forever-companion` (ou autre) ;
   - *Redirect URLs* : laissez vide ou mettez `https://localhost` (non utilisé) ;
   - *Service URL* : facultatif ;
   - *Intended Use* : « Application qui affiche des personnages WoW Forever » ;
   - cochez **I do not plan to use this client for any Web Service or app in production** si la case existe.
4. Validez. Notez le **Client ID** et le **Client Secret** (bouton pour l'afficher).

Le secret ne sert qu'au relais. S'il a fuité, régénérez-le sur la même
page puis mettez à jour le secret sur Cloudflare.

## 4. Déployer le relais sur Cloudflare

### 4.1 Créer le Worker

1. Créez un compte gratuit sur <https://dash.cloudflare.com/sign-up> (aucun nom de domaine nécessaire).
2. Menu **Compute (Workers)** puis **Workers & Pages**, bouton **Create**, choisissez **Start with Hello World!**.
3. Nommez-le `forever-relay` (le nom attendu par `relay/wrangler.toml`), puis **Deploy**.
   Son adresse ressemble à `https://forever-relay.<votre-sous-domaine>.workers.dev` : notez-la.
4. Le code sera publié par GitHub Actions (4.4). Sans cela : **Edit code**,
   remplacez tout `worker.js` par le contenu de [`relay/worker.js`](../relay/worker.js), puis **Deploy**.

### 4.2 Créer le stockage KV

1. Menu **Storage & Databases** puis **KV**, bouton **Create**. Nom : `forever-companion`.
2. Si vous publiez à la main (sans 4.4) : Worker `forever-relay`, onglet
   **Settings**, section **Bindings**, **Add binding**, **KV namespace** :
   *Variable name* `ADDON_KV` (exactement), *KV namespace* `forever-companion`.
   Avec la publication automatique, la liaison est faite par `wrangler.toml`.

### 4.3 Secrets et variables

Dans **Settings** du Worker, section **Variables and Secrets**, bouton **Add** :

| Nom | Type | Valeur |
|---|---|---|
| `BNET_CLIENT_ID` | **Secret** | le Client ID Battle.net |
| `BNET_CLIENT_SECRET` | **Secret** | le Client Secret Battle.net |
| `SYNC_TOKEN` | **Secret** | le jeton de l'étape 2 |

Variables (texte). Celles marquées « fichier » sont écrites dans
[`relay/wrangler.toml`](../relay/wrangler.toml) et **remplacent** celles du
tableau de bord à chaque publication automatique : modifiez-les dans ce
fichier. Les autres se règlent dans le tableau de bord et sont gardées
(`keep_vars = true`).

| Nom | Où | Défaut | Rôle |
|---|---|---|---|
| `ALLOWED_ORIGINS` | fichier | `https://alban2701.github.io,http://localhost:8000` | adresses autorisées de l'appli, **sans chemin ni `/` final**, séparées par des virgules |
| `BNET_REGION` | fichier | `eu` | région de l'API |
| `BNET_NAMESPACE` | fichier | `profile-forever-eu` | namespace des profils |
| `BNET_LOCALE` | fichier | `fr_FR` | langue des réponses |
| `CHARACTER_PATH` | fichier | `/profile/wow/character/{slug}` | chemin d'un personnage |
| `BNET_STATIC_NAMESPACE` | tableau de bord | déduit : `static-forever-eu` | données fixes du jeu (icônes d'objets et de sorts) |
| `ALLOWED_CHARACTERS` | tableau de bord | vide | noms proposés dans l'appli, séparés par des virgules (ne limite rien) |
| `PRIVATE` | tableau de bord | vide | `true` : relais privé, toute lecture exige `SYNC_TOKEN` |
| `RATE_LIMIT_PER_MINUTE` | tableau de bord | `60` | requêtes par minute et par IP, sans jeton |
| `BNET_LIMIT_PER_10_MIN` | tableau de bord | `20` | appels réels à Battle.net (hors cache) par IP et par 10 min, sans jeton |
| `PAIR_PUT_PER_10_MIN` | tableau de bord | `30` | envois de fichier jumelé par IP et par 10 min |

Les variables Battle.net permettent de s'adapter sans toucher au code si
Blizzard change l'adresse de l'API Forever. `PUBLIC_READ`, d'une ancienne
version, ne sert plus : vous pouvez la supprimer.

### 4.4 Publication automatique (recommandé)

GitHub republie le relais tout seul à chaque push sur `main` qui touche
`relay/`. Le workflow [`.github/workflows/relay.yml`](../.github/workflows/relay.yml)
vérifie la syntaxe de `worker.js`, retrouve le stockage KV par son nom,
puis publie avec `wrangler`. Les secrets Battle.net et `SYNC_TOKEN`
restent sur Cloudflare et ne sont jamais touchés.

1. **Jeton Cloudflare** : <https://dash.cloudflare.com/profile/api-tokens>,
   **Create Token**, modèle **Edit Cloudflare Workers** (*Use template*).
   *Account Resources* : votre compte ; *Zone Resources* : **All zones**.
   Puis **Continue to summary** et **Create Token**. Copiez le jeton.
2. **Identifiant du compte** : page d'accueil du tableau de bord, menu
   **⋯** à côté du nom du compte, **Copy account ID** (il est aussi dans
   l'adresse : `dash.cloudflare.com/<identifiant>/...`).
3. **Dans GitHub** : dépôt `forever_companion`, **Settings**, **Secrets
   and variables**, **Actions**, **New repository secret**, deux fois :
   - `CLOUDFLARE_API_TOKEN` : le jeton de l'étape 1 ;
   - `CLOUDFLARE_ACCOUNT_ID` : l'identifiant de l'étape 2.
4. **Premier essai** : onglet **Actions**, workflow **Publier le relais**,
   **Run workflow**. Une coche verte : c'est en ligne.

Si le stockage KV ne s'appelle pas `forever-companion`, ajoutez la
**variable** GitHub (onglet *Variables*, pas *Secrets*) `KV_NAMESPACE_TITLE`
avec son nom, ou `KV_NAMESPACE_ID` avec son identifiant.

### 4.5 Vérifier

```bash
curl -s https://forever-relay.VOTRE-SOUS-DOMAINE.workers.dev/api/health
```

Réponse attendue : `{"ok":true,"publicRead":true,"battlenet":true,"kv":true,"pairing":true,...}`.

Puis un personnage :

```bash
curl -s "https://forever-relay.VOTRE-SOUS-DOMAINE.workers.dev/api/character/brêle-étendard" | head -c 1500
```

Données brutes de Battle.net (utile si une section manque), avec le
jeton (`read -s` le demande sans l'afficher ni le garder dans l'historique) :

```bash
read -s -p "Jeton : " FC_SYNC_TOKEN && echo
curl -s -H "Authorization: Bearer $FC_SYNC_TOKEN" "https://forever-relay.VOTRE-SOUS-DOMAINE.workers.dev/api/character/brêle-étendard?raw=1" | head -c 2000
```

Les erreurs internes sont visibles dans Cloudflare : Worker, onglet
**Logs** (activez *Workers Logs*).

## 5. Publier l'appli et les installateurs

Le workflow [`.github/workflows/pages.yml`](../.github/workflows/pages.yml)
tourne à chaque push sur `main` qui touche `pwa/`, `addon/`,
`tools/sync/` ou `tools/installer/` :

1. trois machines (Windows, Ubuntu 22.04, macOS) lancent les tests Python
   puis construisent l'installateur avec PyInstaller (l'addon est embarqué
   dedans) : `ForeverCompanion-Windows.exe`, `ForeverCompanion-Linux.tar.gz`,
   `ForeverCompanion-macOS.zip` ;
2. ils sont rangés dans `pwa/telecharger/`, puis tout `pwa/` est publié sur
   GitHub Pages (les installateurs sont ainsi téléchargeables même si le
   dépôt redevient privé). Si un installateur échoue, l'appli est publiée
   quand même, sans lui : vérifiez l'onglet Actions après chaque push.

À faire une fois : **Settings**, **Pages**, *Source* : **GitHub Actions**.
L'appli est alors sur <https://alban2701.github.io/forever_companion/>.
GitHub Pages est gratuit pour un dépôt public ; pour un dépôt privé il
faut une offre payante.

**Relais par défaut** : son adresse est écrite à deux endroits, à garder
identiques si elle change :

- `pwa/config.js`, `defaultRelayUrl` : un joueur n'a alors qu'à taper le
  nom de son perso. Vide, l'appli demande l'adresse au premier lancement ;
- `tools/sync/push_savedvariables.py`, `DEFAULT_RELAY_URL` (et `APP_URL`) :
  utilisés par l'installateur et le script.

N'oubliez pas l'adresse de l'appli dans `ALLOWED_ORIGINS`.

**Nouvelle version de l'appli** : changez `CACHE_VERSION` dans `pwa/sw.js`,
sinon les appareils garderont les anciens fichiers en cache.

## 6. Envoi depuis le PC : installateur et script

Un addon WoW ne peut pas aller sur Internet : il range ses données dans
`ForeverCompanion.lua`, que le jeu n'écrit qu'à la déconnexion ou après un
`/reload`. Un programme sur le PC surveille ce fichier (toutes les 5 s)
et l'envoie au relais avec le **code de jumelage** que l'addon a rangé
dedans (route `/api/pair`). En cas de coupure réseau, il réessaie de plus
en plus espacé (jusqu'à 5 minutes).

### 6.1 L'installateur (joueurs)

Source : [`tools/installer/installer.py`](../tools/installer/installer.py)
(tkinter), construit par `pages.yml`. Le parcours côté joueur est décrit
dans le [guide du joueur](JOUEUR.md#6-aller-plus-loin--laddon-sacs-or-objectifs-de-quête).
Ce qu'il fait :

1. cherche les dossiers du jeu (ceux dont le chemin contient « forever »
   en premier), ou fait choisir le dossier ;
2. copie l'addon dans `Interface/AddOns/ForeverCompanion` ;
3. se copie dans son dossier, puis se lance en arrière-plan avec `--sync`,
   et se relance à chaque ouverture de session ;
4. attend le fichier de l'addon et affiche le code de jumelage, avec un QR
   code (lien `#fc-setup` vers l'appli).

| Système | Dossier du programme et journal `synchro.log` | Démarrage automatique |
|---|---|---|
| Windows | `%LOCALAPPDATA%\ForeverCompanion` | clé `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` |
| macOS | `~/Library/Application Support/ForeverCompanion` | `~/Library/LaunchAgents/com.forevercompanion.sync.plist` |
| Linux | `~/.local/share/forever-companion` | `~/.config/autostart/forever-companion.desktop` |

Le port local `127.0.0.1:47231` sert de verrou : une seule synchro à la
fois, et une nouvelle installation arrête l'ancienne avant de la remplacer.

Le programme n'est pas signé : SmartScreen (Windows) et Gatekeeper
(macOS) préviennent au premier lancement. Pas encore testé sur un vrai
Windows.

Pour le lancer sans le construire : `python3 tools/installer/installer.py`
(il faut tkinter : paquet `python3-tk` sous Debian).

### 6.2 Le script Python (développeurs)

[`tools/sync/push_savedvariables.py`](../tools/sync/push_savedvariables.py),
bibliothèque standard seulement. Il trouve le fichier tout seul (Windows,
Wine, Lutris, Steam/Proton) et lit le code de jumelage dedans.

```bash
python3 tools/sync/push_savedvariables.py --install    # démarrage automatique (une seule fois)
python3 tools/sync/push_savedvariables.py              # surveille en continu (Ctrl+C pour arrêter)
python3 tools/sync/push_savedvariables.py --once       # envoie une fois et s'arrête
python3 tools/sync/push_savedvariables.py --uninstall  # retire le démarrage automatique
python3 tools/sync/push_savedvariables.py --setup      # réglages manuels
```

`--install` crée sous Linux le service systemd utilisateur
`forever-companion-sync` (voir ses envois :
`journalctl --user -u forever-companion-sync -f`), sous Windows un
lanceur dans le dossier Démarrage, sous macOS un LaunchAgent. Le fichier
[`tools/sync/forever-companion-sync.service`](../tools/sync/forever-companion-sync.service)
est un modèle pour une installation systemd à la main.

`--setup` écrit `~/.config/forever-companion/sync.ini` : autre relais
(`url`), chemin du fichier (`file`), ou ancien mode avec `SYNC_TOKEN`
(`token`, seulement pour un fichier sans code de jumelage). Les variables
d'environnement `FC_RELAY_URL`, `FC_FILE` et `FC_SYNC_TOKEN` priment sur
ce fichier.

## 7. Sécurité : mode public, limites et jumelage

**Mode public (par défaut)**. N'importe qui peut consulter n'importe quel
personnage, sans code d'accès : ces données sont publiques de toute façon
(comme sur l'Armurerie). La clé Battle.net est protégée des abus :

- chaque réponse (personnage, guilde) est gardée 10 minutes dans le Cache
  API de Cloudflare (gratuit, sans limite d'écriture) : 100 visites d'un
  même perso = un seul appel à Battle.net ;
- sans jeton, `?fresh=1` (bouton Mettre à jour) n'est suivi que si la
  copie a plus de 2 minutes ;
- chaque adresse IP est limitée (`RATE_LIMIT_PER_MINUTE`,
  `BNET_LIMIT_PER_10_MIN`) ; au-delà, réponse 429 « Trop de demandes,
  réessayez dans X min » ;
- CORS : seules les adresses de `ALLOWED_ORIGINS` peuvent appeler le
  relais depuis un navigateur.

**Jumelage**. Le code (12 caractères, environ 10^18 combinaisons) est créé
par l'addon. Le relais range chaque fichier sous l'empreinte SHA-256 du
code (`pair:<empreinte>`), jamais sous le code lui-même : plusieurs joueurs
partagent le relais sans voir les sacs des autres. Un envoi n'est accepté
que si le fichier contient lui-même ce code. Un fichier non renvoyé depuis
90 jours est effacé tout seul. Code divulgué : `/fc nouveau-code` en jeu.

**Mode privé**. `PRIVATE` = `true` : toute lecture exige `SYNC_TOKEN`
(comme dans les premières versions).

Un jeton envoyé mais faux est toujours refusé, même en lecture publique.

## 8. En cas de problème

| Message | Cause probable | Solution |
|---|---|---|
| Workflow « Publier le relais » : `Secrets ... manquants` | 4.4 incomplet | ajoutez `CLOUDFLARE_API_TOKEN` et `CLOUDFLARE_ACCOUNT_ID` |
| Workflow : `Stockage KV « ... » introuvable` | nom du stockage différent | variable GitHub `KV_NAMESPACE_TITLE` ou `KV_NAMESPACE_ID` |
| `relais injoignable (... origine non autorisée)` | adresse du relais fausse, ou adresse de l'appli absente de `ALLOWED_ORIGINS` | `ALLOWED_ORIGINS` = `https://xxx.github.io` sans chemin, dans `wrangler.toml` |
| `Battle.net refuse la clé` | Client ID ou Secret faux | recopiez-les dans les secrets du Worker |
| `Personnage « ... » introuvable` | orthographe, perso sous le niveau 10 ou créé il y a moins de 40 min | vérifiez le nom exact avec les accents |
| `Guilde introuvable sur Battle.net` | guilde récente, ou forme du lien de guilde différente sur Forever | réessayez plus tard ; débogage : `/api/guild/<perso>?raw=1` avec le jeton |
| `Trop de demandes depuis votre connexion` | limite par IP atteinte | attendre ; ajustez les limites si besoin |
| `Ce relais est privé` | `PRIVATE` vaut `true` | jeton dans Réglages avancés, ou retirez `PRIVATE` |
| `Rien reçu du PC pour ce code` | le PC n'a encore rien envoyé avec ce code | vérifiez le code (`/fc`), le journal `synchro.log`, puis `/reload` en jeu |
| `Le code de jumelage ne correspond pas à celui du fichier` | code changé en jeu sans `/reload` | `/reload` en jeu |
| `Liaison KV ADDON_KV manquante` | 4.2 incomplet | nom de liaison exactement `ADDON_KV` |
| Installateurs absents (`telecharger/`) | workflow Pages en échec, ou Pages non activé | onglet Actions ; Settings, Pages, Source : GitHub Actions |
| Les appareils gardent l'ancienne appli | `CACHE_VERSION` inchangé | changez-le dans `pwa/sw.js` |

## 9. Limites à connaître

- **Retard Battle.net** : l'API n'est mise à jour que 20 à 40 minutes après
  la déconnexion. Pendant ce temps, l'addon (plus récent) est affiché.
- **Le jeu n'écrit le fichier qu'à la déconnexion ou au `/reload`.**
- **Quotas gratuits Cloudflare** : 100 000 requêtes par jour et 1 000
  écritures KV par jour. Les écritures KV : un envoi du PC, un nouveau nom
  de perso connu ; le cache des réponses, les icônes et les compteurs par
  IP utilisent le Cache API, sans quota d'écriture.
- **50 appels par requête** (offre gratuite) : chaque requête reçue par le
  relais peut faire au plus 50 appels, `fetch()` et Cache API (`match`,
  `put`) comptés ensemble. Au-delà, Cloudflare lève une exception
  (« Erreur interne du relais »). Une fiche en fait au plus 41 : c'est
  pourquoi les icônes sont rangées en deux listes et que 20 nouvelles
  icônes au plus sont demandées par requête (`MAX_ICON_FETCHES` dans
  `relay/worker.js`). Toute nouvelle route doit respecter ce budget.
- **Données non officielles** : le comportement de l'API pour Forever vient
  de retours de développeurs, pas d'une documentation Blizzard. Pas de vrai
  modèle 3D : l'API ne fournit que des images (rendu `character-media`).

## 10. Référence du relais

Lectures libres (avec cache et limite par IP) : `/api/health`,
`/api/character`, `/api/guild`, `/api/icons`, `/api/characters`.
`/api/pair` exige l'en-tête `X-Pair-Code`. `/api/addon` exige toujours
`Authorization: Bearer <SYNC_TOKEN>`. Avec `PRIVATE` = `true`, tout exige le jeton.

| Route | Rôle |
|---|---|
| `GET /api/health` | indique ce qui est configuré (clé Battle.net, KV, jumelage, mode public), jamais les valeurs |
| `GET /api/character/<nom>` | données Battle.net simplifiées, cache 10 min (1 min s'il manque encore des icônes, complétées aux visites suivantes) ; une section au format inattendu est notée dans `errors` ; `?fresh=1` ignore le cache, `?raw=1` renvoie les réponses brutes |
| `GET /api/guild/<nom>` | guilde du perso `<nom>` et ses membres, cache 10 min ; `?raw=1` (avec le jeton) renvoie les réponses brutes |
| `GET /api/characters` | noms connus pour l'autocomplétion (jusqu'à 3 000 persos déjà trouvés, plus `ALLOWED_CHARACTERS` ; avec le jeton, ceux du fichier de `/api/addon`) |
| `GET /api/icons?ids=1,2,3` | icônes d'objets (item-media, namespace static), 40 ID maximum, gardées 30 jours dans le cache ; 20 nouvelles icônes au plus par appel (les autres valent `null`, à redemander) ; les ID hors cache comptent dans la limite Battle.net par IP |
| `GET /api/pair` | fichier de l'addon envoyé avec ce code (en-tête `X-Uploaded-At`) |
| `PUT /api/pair` | envoi du fichier par le PC (2 Mo maximum, le code doit figurer dans le fichier ; 30 envois par 10 min et 300 par jour et par IP) |
| `GET /api/addon` | ancien mode : dernier fichier reçu avec le jeton |
| `PUT /api/addon` | ancien mode : envoi avec le jeton |

Clés de stockage : KV `pair:<sha256>` (fichiers jumelés, 90 jours),
`known:characters` (noms connus), `addon:savedvariables` (ancien mode).
Cache API : `bnet:<slug>` et `guild:<chemin>` et `guildof:<slug>` (10 min),
`icons:item` et `icons:spell` (30 jours : une liste de paires `[id, adresse]` par type, 2 000 icônes au plus),
compteurs `rate:...`.

Format renvoyé par `/api/character` (proche de celui de l'addon, pour que
l'appli réutilise ses affichages) :

```text
source: "battlenet", fetchedAt, lastLogin (secondes Unix)
identity     { name, level, race, class, gender, faction, realm, guild{name}, title, achievementPoints, itemLevel }
media        { avatar, inset, main, main-raw } URL des portraits et du rendu en pied
equipment[]  { slot, slotId, id, name, quality, itemLevel, enchants[], icon, tooltip }   icon = URL item-media (ou null)
             tooltip { binding, unique, slotName, subclass, weapon{damage, speed, dps}, armor, stats[{text, color, negated}],
                       durability, requirements[], spells[{text, color}], set{name, items[], effects[]}, description, sellPrice }
talents      { trees[{ name, points, talents[{ name, rank, spellId, description, cost, range, castTime, cooldown, icon }] }], mainTree }
professions[]{ name, rank, maxRank, secondary }
recipes      { "<métier>": { recipes[{ name, id }] } }
quests[]     { id, title, state: "inProgress" }
completedQuests { count, ids[] }               (servira à l'aide aux quêtes, partie 3)
reputations[]{ name, standing, value, max, tier }
achievements { points, count, recent[{ id, name, completedAt }] }
stats[]      { label, value }
errors       { "<section>": "message" }        sections que Battle.net n'a pas renvoyées
```

Format renvoyé par `/api/guild` :

```text
path, source: "battlenet", fetchedAt
name, faction, realm, memberCount, achievementPoints, createdAt
members[]    { name, slug, level, classId, className, raceId, raceName, rank, rankName }
             triés par rang, puis niveau décroissant, puis nom
errors       { guild?, roster? }
```
