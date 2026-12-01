#!/usr/bin/env python3
"""
Forever Companion - envoi automatique de ForeverCompanion.lua vers le relais.

Un addon WoW ne peut pas parler à Internet, et le jeu n'écrit son fichier
SavedVariables qu'à la déconnexion ou après un /reload. Ce petit programme
fait donc le lien : il surveille le fichier et, dès qu'il change, l'envoie
au relais Cloudflare. Le téléphone le récupère ensuite tout seul.

Rien à configurer dans le cas normal :
  - le fichier est cherché tout seul dans les dossiers habituels de WoW
    (Windows, Wine, Lutris, Steam/Proton) ;
  - le code de jumelage est lu DANS le fichier (l'addon l'y range, /fc en
    jeu pour le voir) : c'est lui qui relie le PC au téléphone.

Utilisation :
  python3 push_savedvariables.py --install   installe et lance le démarrage automatique (une seule fois)
  python3 push_savedvariables.py             surveille en continu (Ctrl+C pour arrêter)
  python3 push_savedvariables.py --once      envoie une fois et s'arrête
  python3 push_savedvariables.py --uninstall retire le démarrage automatique
  python3 push_savedvariables.py --setup     réglages manuels (autre relais, chemin du fichier...)

Réglages facultatifs (fichier ~/.config/forever-companion/sync.ini, créé par --setup) :
    [sync]
    url = https://forever-relay.<compte>.workers.dev   (relais ; celui de l'appli par défaut)
    file = /chemin/vers/.../SavedVariables/ForeverCompanion.lua   (sinon recherche automatique)
    token = <SYNC_TOKEN>   (ancien mode, seulement pour un fichier sans code de jumelage)
Les variables d'environnement FC_RELAY_URL, FC_FILE et FC_SYNC_TOKEN priment sur le fichier.

Uniquement la bibliothèque standard de Python : rien à installer.

Notions Python pour un développeur JS :
  - "def f(x):" équivaut à "function f(x) {", l'indentation remplace les { }.
  - "try / except" équivaut à "try / catch".
  - Un dictionnaire {"a": 1} est l'équivalent d'un objet JS.
"""

import argparse
import configparser
import getpass
import json
import os
import re
import stat
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

# Relais et adresse de l'appli publiés par défaut (les mêmes que pwa/config.js).
DEFAULT_RELAY_URL = "https://forever-relay.albangenta.workers.dev"
APP_URL = "https://alban2701.github.io/forever_companion/"

CONFIG_PATH = Path.home() / ".config" / "forever-companion" / "sync.ini"
STATE_PATH = Path.home() / ".config" / "forever-companion" / "last-sent.json"
POLL_SECONDS = 5          # fréquence de vérification du fichier
STABLE_SECONDS = 2        # le fichier doit rester identique 2 s (écriture terminée)
RESCAN_SECONDS = 60       # sans fichier trouvé, nouvelle recherche toutes les minutes
USER_AGENT = "ForeverCompanionSync/2.0"
SERVICE_NAME = "forever-companion-sync"

# ["pairCode"] = "K7QM-3XZD-P9HW", tel que le jeu l'écrit dans le fichier.
PAIR_RE = re.compile(r'\["pairCode"\]\s*=\s*"([A-Za-z0-9-]{12,20})"')


def log(msg):
    print(time.strftime("[%H:%M:%S] ") + msg, flush=True)


# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------

def load_config():
    """Lit sync.ini (facultatif) puis applique les variables d'environnement par-dessus."""
    cfg = {"url": "", "file": "", "token": ""}
    if CONFIG_PATH.exists():
        parser = configparser.ConfigParser()
        parser.read(CONFIG_PATH, encoding="utf-8")
        if parser.has_section("sync"):
            for key in cfg:
                cfg[key] = parser.get("sync", key, fallback="").strip()
    cfg["url"] = (os.environ.get("FC_RELAY_URL", cfg["url"]) or DEFAULT_RELAY_URL).rstrip("/")
    cfg["file"] = os.path.expanduser(os.environ.get("FC_FILE", cfg["file"]))
    cfg["token"] = os.environ.get("FC_SYNC_TOKEN", cfg["token"])
    return cfg


def setup():
    """Réglages manuels. Tout est facultatif : Entrée garde la valeur proposée."""
    cfg = load_config()
    print("Réglages de la synchro Forever Companion (Entrée = garder la valeur entre crochets)")
    url = input(f"Adresse du relais [{cfg['url']}] : ").strip() or cfg["url"]
    found = find_savedvariables()
    hint = cfg["file"] or (str(found[0]) if found else "recherche automatique")
    path = input(f"Chemin de ForeverCompanion.lua [{hint}] : ").strip() or cfg["file"]
    token = getpass.getpass("Ancien jeton de synchro (inutile avec le code de jumelage, Entrée pour passer) : ").strip() or cfg["token"]

    CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
    parser = configparser.ConfigParser()
    parser["sync"] = {"url": url.rstrip("/"), "file": os.path.expanduser(path), "token": token}
    with open(CONFIG_PATH, "w", encoding="utf-8") as f:
        parser.write(f)
    os.chmod(CONFIG_PATH, stat.S_IRUSR | stat.S_IWUSR)  # lisible par vous seul
    print(f"Réglages enregistrés dans {CONFIG_PATH}")


def check_config(cfg):
    url = cfg["url"]
    if not url.startswith("https://") and not url.startswith("http://localhost") \
            and not url.startswith("http://127.0.0.1"):
        sys.exit("L'adresse du relais doit commencer par https:// (le code ne doit pas circuler en clair).")


# ---------------------------------------------------------------------------
# Recherche automatique du fichier
# ---------------------------------------------------------------------------

def search_roots():
    """Dossiers où WoW est habituellement installé, selon le système."""
    home = Path.home()
    roots = []
    if os.name == "nt":
        # Windows : tous les disques, dossiers Program Files et racine (C:\World of Warcraft...).
        for letter in "CDEFGH":
            drive = Path(f"{letter}:/")
            if drive.exists():
                roots += [drive / "Program Files (x86)", drive / "Program Files", drive / "Games", drive]
    else:
        # Linux : Wine, Lutris, Steam (Proton), Bottles, Heroic...
        roots += [home / "Games", home / ".wine", home / ".local" / "share" / "lutris",
                  home / ".local" / "share" / "Steam" / "steamapps" / "compatdata",
                  home / ".steam" / "steam" / "steamapps" / "compatdata",
                  home / ".var" / "app", home / ".local" / "share" / "bottles", home / "Jeux"]
        if sys.platform == "darwin":
            roots.append(Path("/Applications"))
    return [r for r in roots if r.is_dir()]


# Dossiers inutiles (ou énormes) qu'on ne parcourt pas.
SKIP_DIRS = {"Cache", "Data", "Logs", "Errors", "Interface", "Screenshots", "node_modules", ".git",
             "windows", "Windows", "ProgramData", "$Recycle.Bin", "System Volume Information", "shadercache"}


def find_savedvariables(roots=None, max_depth=9):
    """
    Cherche les fichiers .../WTF/Account/<COMPTE>/SavedVariables/ForeverCompanion.lua.
    os.walk parcourt l'arborescence ; on coupe les branches inutiles en
    modifiant la liste "dirs" sur place (c'est ainsi qu'os.walk s'élague).
    """
    found = []
    seen = set()
    for root in roots if roots is not None else search_roots():
        base_depth = len(Path(root).parts)
        for dirpath, dirs, files in os.walk(root, onerror=lambda e: None, followlinks=False):
            depth = len(Path(dirpath).parts) - base_depth
            dirs[:] = [] if depth >= max_depth else [d for d in dirs if d not in SKIP_DIRS]
            if Path(dirpath).name == "SavedVariables" and "ForeverCompanion.lua" in files:
                path = Path(dirpath) / "ForeverCompanion.lua"
                if "WTF" in path.parts and path.resolve() not in seen:
                    seen.add(path.resolve())
                    found.append(path)
                dirs[:] = []
    return found


def target_files(cfg):
    """Le fichier réglé à la main, sinon ceux trouvés automatiquement (un par compte WoW)."""
    if cfg.get("file"):
        return [Path(cfg["file"])]
    return find_savedvariables()


# ---------------------------------------------------------------------------
# Envoi
# ---------------------------------------------------------------------------

def pair_code_of(data):
    """Code de jumelage rangé par l'addon dans le fichier, ou None (ancien addon, ou jamais /reload)."""
    m = PAIR_RE.search(data.decode("utf-8", errors="replace"))
    return m.group(1).upper() if m else None


def setup_link(cfg, code):
    """Lien qui règle l'appli du téléphone (relais + code), comme le QR code des réglages."""
    params = urllib.parse.urlencode({"relay": cfg["url"], "pair": code})
    return f"{APP_URL}#fc-setup?{params}"


def push(cfg, data, code=None):
    """Envoie le contenu au relais. Renvoie True (accepté), False (à réessayer) ou None (refus définitif)."""
    headers = {"Content-Type": "text/plain; charset=utf-8", "User-Agent": USER_AGENT}
    if code:
        url = cfg["url"] + "/api/pair"
        headers["X-Pair-Code"] = code
    else:
        url = cfg["url"] + "/api/addon"
        headers["Authorization"] = "Bearer " + cfg["token"]
    request = urllib.request.Request(url, data=data, method="PUT", headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            body = json.loads(response.read().decode("utf-8") or "{}")
            log(f"Envoyé ({len(data) // 1024} Ko), reçu par le relais à {body.get('uploadedAt')}.")
            return True
    except urllib.error.HTTPError as err:
        # Le relais renvoie {"error": "..."} : on affiche ce message.
        try:
            detail = json.loads(err.read().decode("utf-8")).get("error", "")
        except Exception:
            detail = ""
        log(f"Refusé par le relais : HTTP {err.code} {detail}")
        if err.code in (400, 401, 403, 413):
            return None  # erreur définitive : inutile de réessayer le même contenu
        return False
    except (urllib.error.URLError, TimeoutError, OSError) as err:
        log(f"Relais injoignable : {err}")
        return False


def read_state():
    """{ chemin du fichier: date de modification du dernier envoi réussi }"""
    try:
        state = json.loads(STATE_PATH.read_text(encoding="utf-8"))
        return state.get("files", {}) if isinstance(state, dict) else {}
    except (OSError, ValueError):
        return {}


def write_state(path, mtime):
    try:
        files = read_state()
        files[str(path)] = mtime
        STATE_PATH.parent.mkdir(parents=True, exist_ok=True)
        STATE_PATH.write_text(json.dumps({"files": files}), encoding="utf-8")
    except OSError as err:
        log(f"Impossible d'enregistrer l'état : {err}")


def read_when_stable(path):
    """Attend que le fichier ne bouge plus (le jeu a fini d'écrire), puis le lit."""
    previous = None
    for _ in range(30):
        st = path.stat()
        current = (st.st_mtime, st.st_size)
        if current == previous:
            return st.st_mtime, path.read_bytes()
        previous = current
        time.sleep(STABLE_SECONDS)
    st = path.stat()
    return st.st_mtime, path.read_bytes()


announced = set()  # codes déjà affichés, pour ne pas les répéter à chaque envoi


def send_file(cfg, path, force=False):
    """Envoie un fichier s'il a changé depuis le dernier envoi réussi.
    Renvoie True (envoyé ou rien à faire), False (à réessayer) ou None (erreur définitive)."""
    path = Path(path)
    if not path.exists():
        return True
    mtime = path.stat().st_mtime
    if not force and read_state().get(str(path)) == mtime:
        return True
    mtime, data = read_when_stable(path)
    code = pair_code_of(data)
    if not code and not cfg.get("token"):
        if str(path) not in announced:
            announced.add(str(path))
            log(f"{path} : pas encore de code de jumelage. Mettez l'addon à jour, puis tapez /reload en jeu.")
        return True
    if code and code not in announced:
        announced.add(code)
        log(f"Code de jumelage : {code}  (à entrer dans l'appli : Réglages, Addon WoW)")
        log(f"Ou ouvrez ce lien sur le téléphone : {setup_link(cfg, code)}")
    result = push(cfg, data, code)
    if result or result is None:
        write_state(path, mtime)  # erreur définitive : on ne renvoie pas ce contenu en boucle
    return result


def send_if_changed(cfg, force=False):
    """Envoie chaque fichier concerné. Renvoie le pire résultat (False > None > True)."""
    results = [send_file(cfg, p, force) for p in target_files(cfg)]
    if False in results:
        return False
    if None in results:
        return None
    return True


def watch(cfg):
    log("Forever Companion : envoi automatique vers le relais (Ctrl+C pour arrêter).")
    files, last_scan, delay, warned = [], 0, POLL_SECONDS, False
    while True:
        # Recherche des fichiers : toutes les minutes tant qu'on n'en a pas,
        # puis toutes les 10 min (un autre compte WoW a pu apparaître).
        if time.time() - last_scan > (RESCAN_SECONDS if not files else 10 * RESCAN_SECONDS):
            found, last_scan = target_files(cfg), time.time()
            for f in found:
                if f not in files:
                    log(f"Surveillance de {f}")
            files = found or files
            if not files and not warned:
                warned = True
                log("ForeverCompanion.lua introuvable pour l'instant. Il apparaîtra après un /reload en jeu "
                    "avec l'addon activé. (Dossier inhabituel ? Indiquez-le avec --setup.)")
        ok = True
        for f in files:
            try:
                r = send_file(cfg, f)
            except OSError as err:
                log(f"Lecture impossible : {err}")
                r = False
            if r is False:
                ok = False
        # En cas d'échec réseau, on espace les essais (5 s, 10 s, ... jusqu'à 5 min).
        delay = POLL_SECONDS if ok else min(delay * 2, 300)
        time.sleep(delay)


# ---------------------------------------------------------------------------
# Démarrage automatique (--install / --uninstall)
# ---------------------------------------------------------------------------

def script_path():
    return Path(__file__).resolve()


def install():
    """Lance le programme à chaque ouverture de session, sans rien à recopier à la main."""
    if os.name == "nt":
        # Windows : un petit fichier dans le dossier Démarrage. pythonw = sans fenêtre noire.
        startup = Path(os.environ["APPDATA"]) / "Microsoft" / "Windows" / "Start Menu" / "Programs" / "Startup"
        pythonw = Path(sys.executable).with_name("pythonw.exe")
        exe = pythonw if pythonw.exists() else Path(sys.executable)
        launcher = startup / "ForeverCompanionSync.cmd"
        launcher.write_text(f'@start "" "{exe}" "{script_path()}"\r\n', encoding="utf-8")
        subprocess.Popen([str(exe), str(script_path())], creationflags=0x00000008)  # DETACHED_PROCESS
        print(f"Installé : {launcher}\nLe programme tourne et se relancera à chaque démarrage de Windows.")
    elif sys.platform == "darwin":
        agents = Path.home() / "Library" / "LaunchAgents"
        agents.mkdir(parents=True, exist_ok=True)
        plist = agents / "com.forevercompanion.sync.plist"
        plist.write_text(f"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.forevercompanion.sync</string>
  <key>ProgramArguments</key><array><string>{sys.executable}</string><string>{script_path()}</string></array>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
</dict></plist>
""", encoding="utf-8")
        subprocess.run(["launchctl", "load", "-w", str(plist)], check=False)
        print(f"Installé : {plist}")
    else:
        # Linux : service systemd "utilisateur" (pas besoin d'être administrateur).
        unit_dir = Path.home() / ".config" / "systemd" / "user"
        unit_dir.mkdir(parents=True, exist_ok=True)
        unit = unit_dir / f"{SERVICE_NAME}.service"
        unit.write_text(f"""# Créé par push_savedvariables.py --install
[Unit]
Description=Forever Companion : envoi de ForeverCompanion.lua vers le relais
After=network-online.target

[Service]
ExecStart={sys.executable} {script_path()}
Restart=on-failure
RestartSec=30

[Install]
WantedBy=default.target
""", encoding="utf-8")
        for args in (["daemon-reload"], ["enable", "--now", SERVICE_NAME], ["restart", SERVICE_NAME]):
            subprocess.run(["systemctl", "--user", *args], check=False)
        print(f"Installé : {unit}")
        print("Il tourne déjà et se relancera à chaque ouverture de session.")
        print(f"Pour voir ce qu'il fait : journalctl --user -u {SERVICE_NAME} -f")
    found = find_savedvariables() if not load_config()["file"] else [Path(load_config()["file"])]
    if found:
        for f in found:
            code = pair_code_of(f.read_bytes()) if f.exists() else None
            print(f"Fichier trouvé : {f}")
            print(f"  Code de jumelage : {code}" if code else "  Pas encore de code : tapez /reload en jeu (addon à jour).")
            if code:
                print(f"  Lien pour le téléphone : {setup_link(load_config(), code)}")
    else:
        print("ForeverCompanion.lua n'existe pas encore : lancez le jeu avec l'addon, tapez /reload, "
              "le programme l'enverra tout seul.")


def uninstall():
    if os.name == "nt":
        launcher = Path(os.environ["APPDATA"]) / "Microsoft" / "Windows" / "Start Menu" / "Programs" / "Startup" / "ForeverCompanionSync.cmd"
        launcher.unlink(missing_ok=True)
        print("Démarrage automatique retiré (le programme en cours s'arrêtera à la fermeture de session).")
    elif sys.platform == "darwin":
        plist = Path.home() / "Library" / "LaunchAgents" / "com.forevercompanion.sync.plist"
        subprocess.run(["launchctl", "unload", "-w", str(plist)], check=False)
        plist.unlink(missing_ok=True)
        print("Démarrage automatique retiré.")
    else:
        subprocess.run(["systemctl", "--user", "disable", "--now", SERVICE_NAME], check=False)
        (Path.home() / ".config" / "systemd" / "user" / f"{SERVICE_NAME}.service").unlink(missing_ok=True)
        subprocess.run(["systemctl", "--user", "daemon-reload"], check=False)
        print("Service arrêté et retiré.")


def main():
    parser = argparse.ArgumentParser(description="Envoie ForeverCompanion.lua au relais Forever Companion.")
    parser.add_argument("--install", action="store_true", help="démarrage automatique à l'ouverture de session")
    parser.add_argument("--uninstall", action="store_true", help="retire le démarrage automatique")
    parser.add_argument("--setup", action="store_true", help="réglages manuels (relais, chemin, ancien jeton)")
    parser.add_argument("--once", action="store_true", help="envoie une fois (même sans changement) puis s'arrête")
    args = parser.parse_args()

    if args.setup:
        setup()
        return
    if args.install:
        install()
        return
    if args.uninstall:
        uninstall()
        return
    cfg = load_config()
    check_config(cfg)
    if args.once:
        files = target_files(cfg)
        if not files:
            sys.exit("ForeverCompanion.lua introuvable. Tapez /reload en jeu, ou indiquez le chemin avec --setup.")
        sys.exit(0 if send_if_changed(cfg, force=True) else 1)
    try:
        watch(cfg)
    except KeyboardInterrupt:
        log("Arrêt.")


if __name__ == "__main__":
    main()
