#!/usr/bin/env python3
"""
Forever Companion - envoi automatique de ForeverCompanion.lua vers le relais.

Le jeu n'écrit le fichier SavedVariables qu'à la déconnexion ou après un
/reload. Ce script surveille la date de modification du fichier et, dès
qu'elle change, l'envoie au relais Cloudflare (PUT /api/addon). Le
téléphone le récupère ensuite en appuyant sur « Synchroniser ».

Uniquement la bibliothèque standard de Python : rien à installer.

Configuration (au choix) :
  - fichier ~/.config/forever-companion/sync.ini  (créé par --setup) :
        [sync]
        url = https://forever-relay.<compte>.workers.dev
        file = /chemin/vers/WTF/Account/COMPTE/SavedVariables/ForeverCompanion.lua
        token = <votre jeton de synchro>
  - ou variables d'environnement FC_RELAY_URL, FC_FILE, FC_SYNC_TOKEN
    (elles priment sur le fichier).

Utilisation :
  python3 push_savedvariables.py --setup   crée le fichier de configuration
  python3 push_savedvariables.py --once    envoie une fois et s'arrête
  python3 push_savedvariables.py           surveille en continu (Ctrl+C pour arrêter)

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
import stat
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

CONFIG_PATH = Path.home() / ".config" / "forever-companion" / "sync.ini"
STATE_PATH = Path.home() / ".config" / "forever-companion" / "last-sent.json"
POLL_SECONDS = 5          # fréquence de vérification du fichier
STABLE_SECONDS = 2        # le fichier doit rester identique 2 s (écriture terminée)
USER_AGENT = "ForeverCompanionSync/1.0"


def log(msg):
    print(time.strftime("[%H:%M:%S] ") + msg, flush=True)


def load_config():
    """Lit sync.ini puis applique les variables d'environnement par-dessus."""
    cfg = {"url": "", "file": "", "token": ""}
    if CONFIG_PATH.exists():
        parser = configparser.ConfigParser()
        parser.read(CONFIG_PATH, encoding="utf-8")
        if parser.has_section("sync"):
            for key in cfg:
                cfg[key] = parser.get("sync", key, fallback="").strip()
    cfg["url"] = os.environ.get("FC_RELAY_URL", cfg["url"]).rstrip("/")
    cfg["file"] = os.path.expanduser(os.environ.get("FC_FILE", cfg["file"]))
    cfg["token"] = os.environ.get("FC_SYNC_TOKEN", cfg["token"])
    return cfg


def setup():
    """Pose les questions et écrit sync.ini, lisible par vous seul (droits 600)."""
    cfg = load_config()
    print("Configuration de la synchro Forever Companion")
    url = input(f"Adresse du relais [{cfg['url']}] : ").strip() or cfg["url"]
    path = input(f"Chemin de ForeverCompanion.lua [{cfg['file']}] : ").strip() or cfg["file"]
    # getpass masque la saisie, comme un mot de passe.
    token = getpass.getpass("Jeton de synchro (rien ne s'affiche, Entrée pour garder l'actuel) : ").strip() or cfg["token"]

    CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
    parser = configparser.ConfigParser()
    parser["sync"] = {"url": url.rstrip("/"), "file": os.path.expanduser(path), "token": token}
    with open(CONFIG_PATH, "w", encoding="utf-8") as f:
        parser.write(f)
    os.chmod(CONFIG_PATH, stat.S_IRUSR | stat.S_IWUSR)
    print(f"Configuration enregistrée dans {CONFIG_PATH}")
    if not Path(parser["sync"]["file"]).exists():
        print("Attention : le fichier n'existe pas encore. Il apparaîtra après une déconnexion ou un /reload en jeu.")


def check_config(cfg):
    missing = [k for k in ("url", "file", "token") if not cfg[k]]
    if missing:
        sys.exit(f"Configuration incomplète ({', '.join(missing)}). Lancez d'abord : python3 {sys.argv[0]} --setup")
    if not cfg["url"].startswith("https://") and not cfg["url"].startswith("http://localhost") \
            and not cfg["url"].startswith("http://127.0.0.1"):
        sys.exit("L'adresse du relais doit commencer par https:// (le jeton ne doit pas circuler en clair).")


def push(cfg, data):
    """Envoie le contenu au relais. Renvoie True si le relais a accepté."""
    request = urllib.request.Request(
        cfg["url"] + "/api/addon",
        data=data,
        method="PUT",
        headers={
            "Authorization": "Bearer " + cfg["token"],
            "Content-Type": "text/plain; charset=utf-8",
            "User-Agent": USER_AGENT,
        },
    )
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
    try:
        return json.loads(STATE_PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def write_state(mtime):
    try:
        STATE_PATH.parent.mkdir(parents=True, exist_ok=True)
        STATE_PATH.write_text(json.dumps({"mtime": mtime}), encoding="utf-8")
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


def send_if_changed(cfg, force=False):
    """Envoie le fichier s'il a changé depuis le dernier envoi réussi.
    Renvoie True (envoyé ou rien à faire), False (à réessayer) ou None (erreur définitive)."""
    path = Path(cfg["file"])
    if not path.exists():
        return True
    mtime = path.stat().st_mtime
    if not force and read_state().get("mtime") == mtime:
        return True
    mtime, data = read_when_stable(path)
    result = push(cfg, data)
    if result:
        write_state(mtime)
    elif result is None:
        write_state(mtime)  # on ne renvoie pas ce contenu en boucle
    return result


def watch(cfg):
    log(f"Surveillance de {cfg['file']} (Ctrl+C pour arrêter).")
    if not Path(cfg["file"]).exists():
        log("Le fichier n'existe pas encore : il sera envoyé dès que le jeu l'écrira.")
    delay = POLL_SECONDS
    while True:
        try:
            ok = send_if_changed(cfg)
        except OSError as err:
            log(f"Lecture impossible : {err}")
            ok = False
        # En cas d'échec réseau, on espace les essais (5 s, 10 s, ... jusqu'à 5 min).
        delay = POLL_SECONDS if ok is not False else min(delay * 2, 300)
        time.sleep(delay)


def main():
    parser = argparse.ArgumentParser(description="Envoie ForeverCompanion.lua au relais Forever Companion.")
    parser.add_argument("--setup", action="store_true", help="crée ou modifie la configuration")
    parser.add_argument("--once", action="store_true", help="envoie une fois (même sans changement) puis s'arrête")
    args = parser.parse_args()

    if args.setup:
        setup()
        return
    cfg = load_config()
    check_config(cfg)
    if args.once:
        if not Path(cfg["file"]).exists():
            sys.exit(f"Fichier introuvable : {cfg['file']}")
        sys.exit(0 if send_if_changed(cfg, force=True) else 1)
    try:
        watch(cfg)
    except KeyboardInterrupt:
        log("Arrêt.")


if __name__ == "__main__":
    main()
