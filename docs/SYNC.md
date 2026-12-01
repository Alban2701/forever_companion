# Synchronisation automatique vers le téléphone (partie 2)

Ce guide met en place la synchro, pas à pas. Comptez 20 à 30 minutes la
première fois. Tout est gratuit.

> Ne collez jamais vos secrets (secret Battle.net, jeton de synchro) dans
> un chat, un ticket ou un commit. Ils vont uniquement dans le tableau de
> bord Cloudflare, dans le fichier de configuration du PC et dans les
> réglages de la PWA.

## Sommaire

1. [Principe](#1-principe)
2. [Créer le jeton de synchro](#2-créer-le-jeton-de-synchro)
3. [Créer la clé Battle.net](#3-créer-la-clé-battlenet)
4. [Déployer le relais sur Cloudflare](#4-déployer-le-relais-sur-cloudflare) (publication automatique : 4.4)
5. [Lancer l'envoi automatique sur le PC](#5-lancer-lenvoi-automatique-sur-le-pc)
6. [Configurer la PWA sur le téléphone](#6-configurer-la-pwa-sur-le-téléphone)
7. [En cas de problème](#7-en-cas-de-problème)
8. [Limites à connaître](#8-limites-à-connaître)
9. [Référence du relais](#9-référence-du-relais)

## 1. Principe

```mermaid
flowchart LR
  subgraph PC
    Jeu["WoW Forever<br/>+ addon"] -- "déconnexion ou /reload" --> F["ForeverCompanion.lua"]
    F --> Py["push_savedvariables.py<br/>(surveille le fichier)"]
  end
  subgraph CF["Cloudflare (gratuit)"]
    W["Worker relais<br/>garde la clé Battle.net"]
    KV[("Workers KV<br/>dernier fichier + cache")]
    W <--> KV
  end
  BN["API Battle.net<br/>profile-forever-eu"]
  Py -- "PUT /api/pair<br/>(code de jumelage)" --> W
  W -- "OAuth + lecture du profil" --> BN
  Tel["PWA sur le téléphone"] -- "GET /api/pair<br/>GET /api/character/nom" --> W
```

Deux sources se complètent :

| Donnée | Battle.net (API) | Addon (fichier du PC) |
|---|---|---|
| Niveau, race, classe, guilde, titre | oui | oui |
| Équipement, talents, métiers, recettes | oui | oui (recettes : nombre réalisable en plus) |
| Journal de quêtes | liste seulement | avec niveaux, zones et **objectifs** |
| Quêtes terminées (total) | oui | non |
| Réputations, hauts faits, statistiques, portrait | oui | non |
| **Sacs, or, zone actuelle, expérience** | non | oui |
| Fraîcheur | 20 à 40 min après la déconnexion | dès la déconnexion ou le `/reload` |

Pour chaque section présente des deux côtés, la PWA affiche la plus
récente et l'indique en haut de la section (« Source : addon, il y a 5 min »).

## 2. Créer le jeton de synchro

Le jeton de synchro est un mot de passe que vous inventez : le relais
refuse toute requête qui ne le présente pas. Générez-en un long et
aléatoire dans un terminal :

```bash
python3 -c "import secrets; print(secrets.token_urlsafe(32))"
```

Gardez-le dans votre gestionnaire de mots de passe : il servira trois fois
(Cloudflare, PC, téléphone).

## 3. Créer la clé Battle.net

1. Allez sur <https://develop.battle.net> et connectez-vous avec votre compte Battle.net.
2. Menu **API Access**, bouton **Create Client**.
3. Remplissez :
   - *Client Name* : `forever-companion` (ou autre) ;
   - *Redirect URLs* : laissez vide ou mettez `https://localhost` (non utilisé) ;
   - *Service URL* : facultatif ;
   - *Intended Use* : « Application personnelle qui affiche mon personnage » ;
   - cochez **I do not plan to use this client for any Web Service or app in production** si la case existe.
4. Validez. Notez le **Client ID** et le **Client Secret** (bouton pour l'afficher).

Le secret ne sert qu'au relais. Si vous pensez qu'il a fuité, régénérez-le
sur la même page puis mettez à jour le secret sur Cloudflare.

## 4. Déployer le relais sur Cloudflare

Aucune installation : tout se fait dans le navigateur.

### 4.1 Créer le Worker

1. Créez un compte gratuit sur <https://dash.cloudflare.com/sign-up> (aucun nom de domaine nécessaire).
2. Menu **Compute (Workers)** puis **Workers & Pages**, bouton **Create**, choisissez **Start with Hello World!**.
3. Nommez-le `forever-relay`, puis **Deploy**. Son adresse ressemble à
   `https://forever-relay.<votre-sous-domaine>.workers.dev` : notez-la.
4. Bouton **Edit code**. Effacez tout le contenu de `worker.js`, collez à
   la place le contenu de [`relay/worker.js`](../relay/worker.js), puis **Deploy**.

### 4.2 Créer le stockage KV

1. Menu **Storage & Databases** puis **KV**, bouton **Create** (ou *Create a namespace*).
   Nom : `forever-companion`.
2. Revenez sur le Worker `forever-relay`, onglet **Settings**, section **Bindings**, **Add binding** puis **KV namespace**.
   - *Variable name* : `ADDON_KV` (exactement)
   - *KV namespace* : `forever-companion`
3. **Deploy** / **Save**.

### 4.3 Ajouter les secrets et variables

Toujours dans **Settings** du Worker, section **Variables and Secrets**, bouton **Add** :

| Nom | Type | Valeur |
|---|---|---|
| `BNET_CLIENT_ID` | **Secret** | le Client ID Battle.net |
| `BNET_CLIENT_SECRET` | **Secret** | le Client Secret Battle.net |
| `SYNC_TOKEN` | **Secret** | le jeton de l'étape 2 |
| `ALLOWED_ORIGINS` | Text | l'adresse de votre PWA, **sans chemin ni `/` final**, ex. `https://alban2701.github.io`. Plusieurs adresses : séparez-les par des virgules (ajoutez `http://localhost:8000` pour vos essais sur PC). |
| `ALLOWED_CHARACTERS` | Text | facultatif : noms proposés dans l'appli (ex. `Brêle Étendard`), séparés par des virgules. Ne limite plus rien. |
| `PRIVATE` | Text | facultatif : `true` pour un relais privé où toute lecture exige le jeton |
| `RATE_LIMIT_PER_MINUTE` | Text | facultatif (`60`) : requêtes par minute et par adresse IP, sans jeton |
| `BNET_LIMIT_PER_10_MIN` | Text | facultatif (`20`) : appels réels à Battle.net (hors cache) par IP et par 10 min, sans jeton |

### 4.4 Publication automatique (recommandé)

Une fois le relais créé (4.1 à 4.3), GitHub peut le republier tout seul
à chaque modification de `relay/` : plus besoin de recoller `worker.js`.
Le workflow [`.github/workflows/relay.yml`](../.github/workflows/relay.yml)
utilise [`relay/wrangler.toml`](../relay/wrangler.toml). Les secrets
Battle.net et `SYNC_TOKEN` restent sur Cloudflare et ne sont jamais touchés.

1. **Jeton Cloudflare** : <https://dash.cloudflare.com/profile/api-tokens>,
   bouton **Create Token**, modèle **Edit Cloudflare Workers** (*Use template*).
   Dans *Account Resources*, choisissez votre compte ; dans *Zone Resources*,
   **All zones**. Puis **Continue to summary** et **Create Token**.
   Copiez le jeton (il ne sera plus affiché).
2. **Identifiant du compte** : page d'accueil du tableau de bord Cloudflare,
   menu **⋯** à côté du nom du compte puis **Copy account ID** (il est aussi
   dans l'adresse : `dash.cloudflare.com/<identifiant>/...`).
3. **Dans GitHub** : dépôt `forever_companion`, **Settings** puis
   **Secrets and variables** puis **Actions**, bouton **New repository secret**,
   deux fois :
   - `CLOUDFLARE_API_TOKEN` : le jeton de l'étape 1 ;
   - `CLOUDFLARE_ACCOUNT_ID` : l'identifiant de l'étape 2.
4. **Premier essai** : onglet **Actions**, workflow **Publier le relais**,
   bouton **Run workflow**. Une coche verte : c'est en ligne.

Les variables de `[vars]` dans `relay/wrangler.toml` (dont
`ALLOWED_ORIGINS`) remplacent celles du tableau de bord : modifiez-les dans
ce fichier. Les autres variables du tableau de bord (`ALLOWED_CHARACTERS`,
`PRIVATE`, limites) sont gardées (`keep_vars`). Le stockage KV
`forever-companion` est retrouvé par son nom ; s'il porte un autre nom,
ajoutez la variable GitHub `KV_NAMESPACE_TITLE` (ou `KV_NAMESPACE_ID`).

**Mode public (par défaut)**. Comme une appli publique, n'importe qui
peut consulter n'importe quel personnage avec l'appli, sans code d'accès :
les données Battle.net d'un personnage sont publiques de toute façon
(comme sur l'Armurerie). Votre clé Battle.net est protégée des abus :

- chaque réponse est gardée 10 minutes en cache (Cache API de Cloudflare,
  gratuite et sans limite d'écriture) : 100 visites d'un même perso = un
  seul appel à Battle.net ;
- sans jeton, `?fresh=1` n'est suivi que si la copie a plus de 2 minutes ;
- chaque adresse IP est limitée (voir les deux variables ci-dessus) ; au
  delà, le relais répond « Trop de demandes, réessayez dans X min ».

Le **jeton** (`SYNC_TOKEN`) ne sert plus qu'au fichier de l'addon (sacs,
or), envoyé par le script PC : lui reste privé. Dans l'appli, il est
rangé dans **Réglages avancés**, sous le nom « Code d'accès du PC ».
La variable `PUBLIC_READ` ne sert plus (vous pouvez la
supprimer).

Variables facultatives (valeurs par défaut entre parenthèses) :
`BNET_REGION` (`eu`), `BNET_NAMESPACE` (`profile-forever-eu`),
`BNET_LOCALE` (`fr_FR`), `CHARACTER_PATH` (`/profile/wow/character/{slug}`).
Elles permettent de s'adapter sans toucher au code si Blizzard change
l'adresse de l'API Forever.

Cliquez sur **Deploy** pour appliquer.

### 4.4 Vérifier

Dans un terminal (la commande `read -s` demande le jeton sans l'afficher
ni le garder dans l'historique) :

```bash
read -s -p "Jeton : " FC_SYNC_TOKEN && echo && export FC_SYNC_TOKEN
```

```bash
curl -s -H "Authorization: Bearer $FC_SYNC_TOKEN" https://forever-relay.VOTRE-SOUS-DOMAINE.workers.dev/api/health
```

Réponse attendue : `{"ok":true,"battlenet":true,"kv":true,...}`.

Puis le personnage (les données brutes de Battle.net, utile si une section manque) :

```bash
curl -s -H "Authorization: Bearer $FC_SYNC_TOKEN" "https://forever-relay.VOTRE-SOUS-DOMAINE.workers.dev/api/character/brêle-étendard?raw=1" | head -c 2000
```

## 5. Lancer l'envoi automatique sur le PC

**Le plus simple : l'installateur.** Dans l'appli, Réglages, Addon WoW,
téléchargez l'installateur de votre système (Windows, Linux ou macOS) et
ouvrez-le sur le PC où WoW est installé. Il trouve le jeu, y copie
l'addon, lance l'envoi automatique (il redémarre tout seul avec
l'ordinateur) et affiche votre code de jumelage avec un QR code à
scanner par le téléphone. Rien à taper, Python inutile.

Les installateurs sont construits par GitHub Actions
(`.github/workflows/pages.yml`, outil PyInstaller) et publiés avec
l'appli, dans `telecharger/`. Code source : `tools/installer/installer.py`.

Limites à connaître :

- **Windows** : le programme n'est pas signé (un certificat coûte
  plusieurs centaines d'euros par an). SmartScreen affiche « Windows a
  protégé votre ordinateur » : cliquez sur « Informations
  complémentaires » puis « Exécuter quand même ». Un antivirus peut aussi
  s'en méfier les premiers jours (cas courant des programmes PyInstaller).
- **macOS** : même chose avec Gatekeeper. Rangez l'appli dans
  Applications, puis clic droit, Ouvrir, Ouvrir.
- **Linux** : décompressez l'archive. Selon le gestionnaire de fichiers,
  il faut parfois un clic droit, « Exécuter comme un programme ».
- Le journal de l'envoi automatique est dans `synchro.log`
  (`%LOCALAPPDATA%\ForeverCompanion` sous Windows,
  `~/.local/share/forever-companion` sous Linux).

**Sans l'installateur** (développeurs), avec Python 3 :

Un addon WoW ne peut pas aller sur Internet : il range ses données dans
`ForeverCompanion.lua`, que le jeu n'écrit qu'à la déconnexion ou après un
`/reload`. Le petit programme
[`tools/sync/push_savedvariables.py`](../tools/sync/push_savedvariables.py)
(Python 3 seulement, déjà présent sur Debian) fait le lien. Il n'y a plus
rien à configurer :

- il **trouve tout seul** le fichier (Windows, Wine, Lutris, Steam/Proton) ;
- il **lit le code de jumelage** que l'addon range dans le fichier, et
  envoie le fichier au relais avec ce code (route `/api/pair`). Plus besoin
  du jeton de synchro (SYNC_TOKEN) pour l'addon.

1. Installation, **une seule fois** (démarrage automatique à chaque ouverture de session) :

   ```bash
   python3 tools/sync/push_savedvariables.py --install
   ```

   Sous Linux, cela crée et lance le service systemd utilisateur
   `forever-companion-sync` (sous Windows : un raccourci dans Démarrage).
   Pour voir ce qu'il fait : `journalctl --user -u forever-companion-sync -f`.
   Pour l'enlever : `--uninstall`.

2. En jeu, tapez `/fc` : l'addon affiche le **code de jumelage**
   (ex. `K7QM-3XZD-P9HW`). Tapez `/reload` une fois pour que le fichier
   soit écrit avec ce code. Le programme l'envoie dans les secondes qui
   suivent, et affiche aussi le code et un lien tout prêt pour le téléphone.

3. Sur le téléphone : **Réglages, Addon WoW**, entrez le code, Enregistrer.
   Ou ouvrez le lien affiché par le programme.

Le programme vérifie le fichier toutes les 5 secondes. En cas de coupure
réseau, il réessaie de plus en plus espacé (jusqu'à 5 minutes). Code
divulgué ? `/fc nouveau-code` en jeu, `/reload`, puis entrez le nouveau
code sur le téléphone.

Cas particuliers : dossier de WoW inhabituel, autre relais, ou ancien mode
avec SYNC_TOKEN : `python3 tools/sync/push_savedvariables.py --setup`.
Envoi unique pour tester : `--once`.

## 6. Configurer la PWA (PC puis téléphone)

La PWA doit être servie en HTTPS (GitHub Pages :
<https://alban2701.github.io/forever_companion/>) et son adresse doit
figurer dans `ALLOWED_ORIGINS` (`https://alban2701.github.io`).

> Le **secret Battle.net** ne se saisit jamais dans la PWA, ni sur PC ni
> sur téléphone : il reste uniquement dans Cloudflare. La PWA ne connaît
> que l'adresse du relais, le nom du personnage et, seulement si vous
> utilisez le script PC, le jeton de synchro.

**Relais par défaut (`pwa/config.js`)**. Inscrivez l'adresse de votre
relais dans `defaultRelayUrl`, puis publiez. Un nouvel utilisateur n'a
alors plus rien à régler : il touche **« Voir mes personnages »**, tape le
nom de son perso, et c'est tout.

**Premier lancement** : l'appli affiche un accueil guidé. Avec un relais
par défaut, le premier choix est **« Voir mes personnages »** (directement
le nom du perso). Les autres choix :

- **« On m'a donné un lien ou un QR code »** : collez le lien, c'est tout.
- **« Je règle moi-même »** (ou « J'utilise mon propre relais ») : étape 1,
  l'adresse du relais (`https://` peut être omis). « Vérifier et
  continuer » affiche le résultat ligne par ligne (relais joignable, clé
  Battle.net présente, relais public).
  Étape 2, les personnages : touchez un nom proposé (« Persos connus ») ou
  tapez-le. Chaque nom est vérifié auprès de Battle.net avant d'être
  ajouté, et c'est le nom exact renvoyé par Battle.net (avec ses accents)
  qui est enregistré.
- **« J'ai WoW et l'addon sur cet ordinateur »** : ouvre le fichier
  `ForeverCompanion.lua`, sans relais.

**Accents** : pour Battle.net, `Brêle` (ê) et `Brële` (ë) sont deux noms
différents. Des boutons d'accents sont proposés sous le champ et, si le
nom est introuvable, l'appli propose les noms proches qu'elle connaît
(« Vouliez-vous dire : Brêle Étendard »). Les majuscules n'ont pas
d'importance.

**Plusieurs personnages** : la barre en haut de la fiche liste les persos
suivis (et ceux du fichier de l'addon). Un toucher pour changer de perso,
**+ Ajouter** pour en suivre un autre. Un perso introuvable reste dans la
barre avec « à vérifier » et un bouton **Corriger le nom**.

**Réglages (⚙)** : persos suivis, connexion au relais (avec « Vérifier la
connexion »), mise à jour automatique, QR code pour un autre appareil,
ouverture d'un fichier de l'addon, et effacement des données.

**Configurer le téléphone sans rien taper** :

1. Sur le PC : **⚙** puis **Configurer un autre appareil (QR code)**.
2. Scannez le QR code avec l'appareil photo du téléphone et ouvrez le lien.
3. Confirmez « Régler l'appli avec le relais ... ? ». C'est tout.

Par défaut, le QR code ne contient pas le code d'accès du PC : vous
pouvez le partager avec un ami. Cochez **Inclure le code d'accès du PC**
uniquement pour vos propres appareils (sacs et or).

Le lien contient les réglages après le `#` de l'adresse : cette partie
n'est jamais envoyée à GitHub, et la PWA l'efface de l'adresse dès
qu'elle l'a lue. À défaut de QR code, « Copier le lien » permet de se
l'envoyer (dans une note à soi-même par exemple), puis de le coller dans
la partie « J'ai un lien de configuration » des réglages.

**iPhone** : l'appli installée sur l'écran d'accueil a sa propre mémoire,
séparée de Safari. Scannez donc le QR code **avant** d'installer l'appli
(Partager puis « Sur l'écran d'accueil » depuis la page déjà configurée),
ou collez le lien dans les réglages de l'appli installée. Sur Android
(Chrome), l'appli installée et le navigateur partagent les réglages.

Ensuite :

- la synchro se fait toute seule à l'ouverture de l'appli et quand elle
  revient au premier plan (au plus une fois toutes les 5 minutes) ;
- le bouton **Mettre à jour** force une synchro immédiate (en ignorant le
  cache de 10 minutes du relais) ;
- hors ligne, l'appli affiche les dernières données reçues.

Le jeton est gardé dans le navigateur du téléphone uniquement. Si vous
perdez le téléphone, ou si quelqu'un a vu le QR code, changez
`SYNC_TOKEN` sur Cloudflare puis sur le PC (`--setup`) et dans la PWA.

## 7. En cas de problème

| Message | Cause probable | Solution |
|---|---|---|
| `Code d'accès refusé` | jeton différent entre l'appareil et Cloudflare | recopiez-le, attention aux espaces |
| `relais injoignable (... origine non autorisée)` | adresse du relais fausse, hors ligne, ou adresse de la PWA absente de `ALLOWED_ORIGINS` | vérifiez l'adresse ; `ALLOWED_ORIGINS` = `https://xxx.github.io` sans chemin |
| `Battle.net refuse la clé` | Client ID ou Secret faux | recopiez-les dans les secrets du Worker |
| `Personnage « ... » introuvable` | nom mal écrit, personnage sous le niveau 10, ou créé il y a moins de 40 min | vérifiez l'orthographe exacte avec les accents |
| `Trop de demandes depuis votre connexion` | limite par IP atteinte | attendre ; ajustez `RATE_LIMIT_PER_MINUTE` ou `BNET_LIMIT_PER_10_MIN` si besoin |
| `Ce relais est privé` | `PRIVATE` vaut `true` | indiquez le code d'accès dans les réglages avancés, ou retirez `PRIVATE` |
| `Aucun fichier reçu du PC` | le script PC n'a encore rien envoyé | `python3 tools/sync/push_savedvariables.py --once` |
| `Liaison KV ADDON_KV manquante` | étape 4.2 incomplète | nom de variable exactement `ADDON_KV` |
| Inventaire vide, « c'est normal » | pas de script PC (ou pas de WoW sur le PC) | normal : seules les infos Battle.net arrivent |

Les erreurs internes du relais sont visibles dans Cloudflare : Worker,
onglet **Logs** (activez *Workers Logs*).

## 8. Limites à connaître

- **Retard Battle.net** : l'API n'est mise à jour que 20 à 40 minutes après
  la déconnexion. Pendant ce temps, l'addon (plus récent) est affiché.
- **Le jeu n'écrit le fichier qu'à la déconnexion ou au `/reload`** : en
  pleine partie, le téléphone montre l'état du dernier `/reload`.
- **Quotas gratuits Cloudflare** : 100 000 requêtes par jour et 1 000
  écritures KV par jour, très au-dessus d'un usage personnel (une écriture
  par envoi du PC, une par synchro Battle.net hors cache).
- **Données non officielles** : le comportement de l'API pour Forever vient
  de retours de développeurs, pas d'une documentation Blizzard. Si
  l'adresse change, adaptez `BNET_NAMESPACE` ou `CHARACTER_PATH`.

## 9. Référence du relais

Les lectures (`/api/health`, `/api/character`, `/api/icons`, `/api/characters`) sont libres, avec cache et limite par IP. `/api/addon` exige toujours `Authorization: Bearer <SYNC_TOKEN>`. Avec `PRIVATE` = `true`, tout l'exige.

| Route | Rôle |
|---|---|
| `GET /api/health` | indique si la clé Battle.net et KV sont configurés (jamais leur valeur) |
| `GET /api/character/<nom>` | données Battle.net simplifiées, cache 10 min ; `?fresh=1` ignore le cache, `?raw=1` renvoie les réponses brutes |
| `GET /api/characters` | noms de persos connus, pour aider la saisie : ceux déjà trouvés sur Battle.net (mémorisés dans KV) et ceux de `ALLOWED_CHARACTERS` ; avec le jeton, aussi ceux du fichier de l'addon |
| `GET /api/icons?ids=1,2,3` | icônes d'objets (API item-media, namespace `static-forever-eu`), 40 ID maximum, gardées 30 jours dans KV ; mêmes droits que `/api/character` |
| `GET /api/addon` | dernier `ForeverCompanion.lua` reçu (en-tête `X-Uploaded-At`) |
| `PUT /api/addon` | envoie un nouveau `ForeverCompanion.lua` (5 Mo maximum) |

Format renvoyé par `/api/character` (proche de celui de l'addon, pour que
la PWA réutilise ses affichages) :

```text
source: "battlenet", fetchedAt, lastLogin (secondes Unix)
identity     { name, level, race, class, gender, faction, realm, guild{name}, title, achievementPoints, itemLevel }
media        { avatar, inset, main, main-raw } URL des portraits et du rendu en pied
equipment[]  { slot, slotId, id, name, quality, itemLevel, enchants[], icon, tooltip }   icon = URL item-media (ou null)
             tooltip { binding, unique, slotName, subclass, weapon{damage, speed, dps}, armor, stats[{text, color, negated}],
                       durability, requirements[], spells[{text, color}], set{name, items[], effects[]}, description, sellPrice }
talents      { trees[{ name, points, talents[{ name, rank, spellId, description, cost, range, castTime, cooldown, icon }] }], mainTree }
             icon = URL spell-media, gardée 30 jours dans le cache Cloudflare
professions[]{ name, rank, maxRank, secondary }
recipes      { "<métier>": { recipes[{ name, id }] } }
quests[]     { id, title, state: "inProgress" }
completedQuests { count, ids[] }               (servira à l'aide aux quêtes, partie 3)
reputations[]{ name, standing, value, max, tier }
achievements { points, count, recent[{ id, name, completedAt }] }
stats[]      { label, value }
errors       { "<section>": "message" }        sections que Battle.net n'a pas renvoyées
```
