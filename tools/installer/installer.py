#!/usr/bin/env python3
"""
Forever Companion - installateur en un double-clic.

Ce fichier devient, grâce à PyInstaller (voir .github/workflows/pages.yml),
un programme autonome : ForeverCompanion-Windows.exe, ForeverCompanion
pour Linux, ForeverCompanion.app pour macOS. Python n'a pas besoin d'être
installé chez le joueur : PyInstaller embarque Python et l'addon dedans.

Double-clic (sans argument) : petite fenêtre qui
  1. trouve le dossier de WoW (ou le fait choisir) ;
  2. copie l'addon dans Interface/AddOns ;
  3. se copie dans un dossier à elle et se lance en arrière-plan avec
     --sync, et se relance à chaque démarrage de l'ordinateur ;
  4. attend le fichier de l'addon et affiche le code de jumelage avec un
     QR code à scanner par le téléphone.

Avec --sync : pas de fenêtre, surveille ForeverCompanion.lua et l'envoie
au relais (même travail que tools/sync/push_savedvariables.py, qu'il
réutilise).

Pour le lancer sans le construire : python3 tools/installer/installer.py
(il faut alors tkinter : paquet python3-tk sous Debian).
"""

import os
import shutil
import socket
import subprocess
import sys
import threading
import time
import webbrowser
from pathlib import Path

# push_savedvariables.py est à côté (tools/sync) : on l'importe.
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "sync"))
import push_savedvariables as sync  # noqa: E402

APP_NAME = "ForeverCompanion"
ADDON_NAME = "ForeverCompanion"
# Port local qui sert de "verrou" : une seule synchro à la fois, et
# l'installateur peut demander à l'ancienne de s'arrêter (mise à jour).
CONTROL_PORT = 47231
CONTROL_HELLO = b"forever-companion"
IS_WINDOWS = os.name == "nt"
IS_MAC = sys.platform == "darwin"
FROZEN = getattr(sys, "frozen", False)  # vrai dans le programme construit par PyInstaller


# ---------------------------------------------------------------------------
# Emplacements
# ---------------------------------------------------------------------------

def app_dir():
    """Dossier où l'installateur range sa copie de lui-même et son journal."""
    if IS_WINDOWS:
        return Path(os.environ.get("LOCALAPPDATA", Path.home() / "AppData" / "Local")) / APP_NAME
    if IS_MAC:
        return Path.home() / "Library" / "Application Support" / APP_NAME
    return Path(os.environ.get("XDG_DATA_HOME", Path.home() / ".local" / "share")) / "forever-companion"


def installed_exe():
    return app_dir() / ("ForeverCompanionSync.exe" if IS_WINDOWS else "ForeverCompanionSync")


def log_path():
    return app_dir() / "synchro.log"


def bundled_addon_dir():
    """L'addon embarqué : dans le programme construit, PyInstaller le décompresse dans sys._MEIPASS."""
    if FROZEN:
        return Path(sys._MEIPASS) / ADDON_NAME
    return Path(__file__).resolve().parent.parent.parent / "addon" / ADDON_NAME


def sync_command(exe=None):
    """Commande qui lance la synchro en arrière-plan."""
    if FROZEN:
        return [str(exe or installed_exe()), "--sync"]
    return [sys.executable, str(Path(__file__).resolve()), "--sync"]


# ---------------------------------------------------------------------------
# Recherche du dossier de WoW
# ---------------------------------------------------------------------------

def looks_like_game_dir(path):
    """
    Un dossier "version du jeu" (ex. World of Warcraft/_classic_era_) :
    il contient l'exécutable Wow*.exe, ou les dossiers WTF / Interface.
    """
    try:
        names = os.listdir(path)
    except OSError:
        return False
    lower = {n.lower() for n in names}
    has_exe = any(n.startswith("wow") and (n.endswith(".exe") or n.endswith(".app")) for n in lower)
    return has_exe or ("wtf" in lower and ("interface" in lower or "cache" in lower))


def find_game_dirs(roots=None, max_depth=7):
    """Dossiers du jeu trouvés, ceux dont le nom évoque Forever en premier."""
    found = []
    for root in roots if roots is not None else sync.search_roots():
        base = len(Path(root).parts)
        for dirpath, dirs, _ in os.walk(root, onerror=lambda e: None):
            if looks_like_game_dir(dirpath):
                found.append(Path(dirpath))
                dirs[:] = []  # inutile de descendre dans le jeu lui-même
                continue
            depth = len(Path(dirpath).parts) - base
            dirs[:] = [] if depth >= max_depth else [d for d in dirs if d not in sync.SKIP_DIRS]
    unique = list(dict.fromkeys(found))
    return sorted(unique, key=lambda p: (0 if "forever" in str(p).lower() else 1, str(p).lower()))


def resolve_choice(path):
    """
    Dossier choisi à la main : le dossier du jeu lui-même, ou "World of
    Warcraft" qui en contient un ou plusieurs. Renvoie la liste des
    dossiers du jeu possibles.
    """
    path = Path(path)
    if looks_like_game_dir(path):
        return [path]
    try:
        subs = [path / n for n in sorted(os.listdir(path)) if (path / n).is_dir()]
    except OSError:
        return []
    return [p for p in subs if looks_like_game_dir(p)]


# ---------------------------------------------------------------------------
# Installation
# ---------------------------------------------------------------------------

def install_addon(game_dir):
    """Copie l'addon dans <jeu>/Interface/AddOns/ForeverCompanion (remplace l'ancienne version)."""
    dest = Path(game_dir) / "Interface" / "AddOns" / ADDON_NAME
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.exists():
        shutil.rmtree(dest)
    shutil.copytree(bundled_addon_dir(), dest)
    return dest


def ask_running(message, timeout=2):
    """Envoie un message à la synchro déjà lancée. Renvoie sa réponse, ou None si aucune ne tourne."""
    try:
        with socket.create_connection(("127.0.0.1", CONTROL_PORT), timeout=timeout) as s:
            s.sendall(message)
            return s.recv(64)
    except OSError:
        return None


def stop_running():
    """Arrête la synchro en cours (avant de remplacer le programme). Vrai si elle s'est arrêtée."""
    if ask_running(b"stop") != CONTROL_HELLO:
        return True
    for _ in range(50):
        if ask_running(b"ping", timeout=0.2) is None:
            return True
        time.sleep(0.1)
    return False


def copy_self():
    """Copie le programme dans son dossier (le fichier téléchargé peut ensuite être supprimé)."""
    target = installed_exe()
    target.parent.mkdir(parents=True, exist_ok=True)
    if not FROZEN:  # lancé avec python3 : rien à copier
        return None
    if IS_MAC:
        # macOS : le programme est un paquet .app (tout un dossier), on le
        # laisse où il est. Rangez-le dans Applications avant de l'ouvrir.
        return Path(sys.executable)
    src = Path(sys.executable)
    if src.resolve() == target.resolve():
        return target  # on est déjà la copie installée
    tmp = target.with_name(target.name + ".new")
    shutil.copy2(src, tmp)
    for _ in range(20):  # sous Windows, l'ancien fichier peut rester bloqué un instant
        try:
            os.replace(tmp, target)
            break
        except PermissionError:
            time.sleep(0.25)
    else:
        raise PermissionError(f"Impossible de remplacer {target} (le programme tourne encore ?)")
    if not IS_WINDOWS:
        target.chmod(0o755)
    return target


def enable_autostart(command):
    """Relance la synchro à chaque ouverture de session."""
    if IS_WINDOWS:
        import winreg
        line = " ".join(f'"{c}"' if " " in c else c for c in command)
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Run", 0, winreg.KEY_SET_VALUE) as key:
            winreg.SetValueEx(key, APP_NAME, 0, winreg.REG_SZ, line)
        return "démarrage de Windows"
    if IS_MAC:
        agents = Path.home() / "Library" / "LaunchAgents"
        agents.mkdir(parents=True, exist_ok=True)
        args = "".join(f"<string>{c}</string>" for c in command)
        (agents / "com.forevercompanion.sync.plist").write_text(f"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.forevercompanion.sync</string>
  <key>ProgramArguments</key><array>{args}</array>
  <key>RunAtLoad</key><true/>
</dict></plist>
""", encoding="utf-8")
        return "ouverture de session"
    # Linux : fichier .desktop de démarrage automatique (GNOME, KDE, Xfce, Cinnamon...).
    autostart = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config")) / "autostart"
    autostart.mkdir(parents=True, exist_ok=True)
    exec_line = " ".join(f'"{c}"' for c in command)
    (autostart / "forever-companion.desktop").write_text(f"""[Desktop Entry]
Type=Application
Name=Forever Companion (synchro)
Comment=Envoie les données de l'addon WoW vers votre téléphone
Exec={exec_line}
Terminal=false
X-GNOME-Autostart-enabled=true
""", encoding="utf-8")
    return "ouverture de session"


def disable_autostart():
    if IS_WINDOWS:
        import winreg
        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Run", 0, winreg.KEY_SET_VALUE) as key:
                winreg.DeleteValue(key, APP_NAME)
        except OSError:
            pass
    elif IS_MAC:
        (Path.home() / "Library" / "LaunchAgents" / "com.forevercompanion.sync.plist").unlink(missing_ok=True)
    else:
        autostart = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config")) / "autostart"
        (autostart / "forever-companion.desktop").unlink(missing_ok=True)


def start_background(command):
    """Lance la synchro, détachée de la fenêtre (elle continue après sa fermeture)."""
    kwargs = {"stdin": subprocess.DEVNULL, "stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL}
    if IS_WINDOWS:
        kwargs["creationflags"] = 0x00000008 | 0x00000200  # DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
    else:
        kwargs["start_new_session"] = True
    subprocess.Popen(command, **kwargs)


def install_sync():
    """Copie le programme, active le démarrage automatique et lance la synchro. Renvoie un texte."""
    stop_running()
    exe = copy_self()
    command = sync_command(exe)
    when = enable_autostart(command)
    start_background(command)
    return when


def uninstall(game_dirs=()):
    stop_running()
    disable_autostart()
    for g in game_dirs:
        shutil.rmtree(Path(g) / "Interface" / "AddOns" / ADDON_NAME, ignore_errors=True)
    # Le programme installé ne peut pas toujours s'effacer lui-même (Windows) : on essaie.
    shutil.rmtree(app_dir(), ignore_errors=True)


def pair_codes(game_dirs):
    """Codes de jumelage trouvés dans les fichiers de l'addon de ces dossiers du jeu."""
    codes = []
    for g in game_dirs:
        for f in sync.find_savedvariables([Path(g) / "WTF"], max_depth=4):
            try:
                code = sync.pair_code_of(f.read_bytes())
            except OSError:
                code = None
            if code and code not in codes:
                codes.append(code)
    return codes


# ---------------------------------------------------------------------------
# Mode --sync (arrière-plan, sans fenêtre)
# ---------------------------------------------------------------------------

def control_server():
    """
    Verrou + télécommande : on écoute sur 127.0.0.1 seulement (rien n'est
    ouvert sur le réseau). "stop" arrête ce programme. Renvoie False si
    une autre synchro tourne déjà.
    """
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    if IS_WINDOWS:
        # Windows : personne d'autre ne peut prendre le port tant qu'on l'a.
        srv.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
    else:
        # Linux/macOS : sans cela, le port reste bloqué ~1 min après l'arrêt
        # d'une ancienne synchro (connexions en attente "TIME_WAIT").
        srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    for _ in range(10):
        try:
            srv.bind(("127.0.0.1", CONTROL_PORT))
            break
        except OSError:
            # Port pris par une autre synchro : on s'arrête.
            if ask_running(b"ping") == CONTROL_HELLO:
                srv.close()
                return False
            time.sleep(0.5)  # l'ancienne est peut-être en train de s'arrêter
    else:
        srv.close()
        return True  # port pris par un autre programme : on continue sans verrou
    srv.listen(4)

    def serve():
        while True:
            conn, _ = srv.accept()
            with conn:
                try:
                    msg = conn.recv(16)
                    conn.sendall(CONTROL_HELLO)
                except OSError:
                    continue
            if msg == b"stop":
                os._exit(0)

    threading.Thread(target=serve, daemon=True).start()
    return True


def run_sync():
    # Sans console (programme fenêtré), print() n'a nulle part où écrire : on écrit dans un journal.
    app_dir().mkdir(parents=True, exist_ok=True)
    lp = log_path()
    if lp.exists() and lp.stat().st_size > 1_000_000:
        lp.unlink()
    sys.stdout = sys.stderr = open(lp, "a", encoding="utf-8", buffering=1)
    if not control_server():
        sync.log("Une synchro tourne déjà : arrêt de celle-ci.")
        return
    cfg = sync.load_config()
    try:
        sync.watch(cfg)
    except Exception as err:  # noqa: BLE001 - on note tout dans le journal
        sync.log(f"Erreur : {err!r}")
        raise


# ---------------------------------------------------------------------------
# Fenêtre (tkinter, fourni avec Python et embarqué par PyInstaller)
# ---------------------------------------------------------------------------

def qr_matrix(text):
    """Grille du QR code (bibliothèque "qrcode", embarquée dans le programme). None si absente."""
    try:
        import qrcode
    except ImportError:
        return None
    qr = qrcode.QRCode(border=2, error_correction=qrcode.constants.ERROR_CORRECT_M)
    qr.add_data(text)
    qr.make(fit=True)
    return qr.get_matrix()


def gui():
    import tkinter as tk
    from tkinter import filedialog, messagebox, ttk

    root = tk.Tk()
    root.title("Forever Companion - Installation")
    root.minsize(520, 0)
    BG, FG, GOLD, MUTED, OK = "#14110c", "#efe6d2", "#e2bf6b", "#a89a80", "#9ad94a"
    root.configure(bg=BG, padx=22, pady=18)
    font = ("Segoe UI", 11) if IS_WINDOWS else ("Helvetica", 11)

    def label(parent, text="", size=11, color=FG, bold=False, **kw):
        return tk.Label(parent, text=text, bg=BG, fg=color, justify="left", anchor="w", wraplength=500,
                        font=(font[0], size, "bold" if bold else "normal"), **kw)

    label(root, "Forever Companion", 18, GOLD, True).pack(fill="x")
    label(root, "Installe l'addon dans WoW et le programme qui envoie ses données à votre téléphone.", color=MUTED).pack(fill="x", pady=(2, 14))

    # --- Choix du dossier du jeu
    label(root, "Dossier de WoW Forever", bold=True).pack(fill="x")
    choice = tk.StringVar()
    row = tk.Frame(root, bg=BG)
    row.pack(fill="x", pady=(4, 2))
    combo = ttk.Combobox(row, textvariable=choice, state="readonly", width=58)
    combo.pack(side="left", fill="x", expand=True)
    hint = label(root, "Recherche du jeu…", 9, MUTED)
    hint.pack(fill="x")

    def set_candidates(dirs, message):
        combo["values"] = [str(d) for d in dirs]
        if dirs:
            choice.set(str(dirs[0]))
        hint.configure(text=message)
        install_btn.configure(state="normal" if dirs else "disabled")

    def browse():
        path = filedialog.askdirectory(title="Choisissez le dossier de WoW Forever (celui qui contient Wow.exe)")
        if not path:
            return
        dirs = resolve_choice(path)
        if not dirs:
            if not messagebox.askyesno("Forever Companion", "Ce dossier ne ressemble pas à un dossier de WoW (pas de Wow.exe ni de WTF). L'utiliser quand même ?"):
                return
            dirs = [Path(path)]
        set_candidates(dirs, "Dossier choisi." if len(dirs) == 1 else "Plusieurs versions du jeu : choisissez celle de Forever dans la liste.")

    tk.Button(row, text="Choisir…", command=browse).pack(side="left", padx=(8, 0))

    # --- Installation
    install_btn = tk.Button(root, text="Installer", state="disabled", font=(font[0], 12, "bold"),
                            bg=GOLD, fg="#1a1208", activebackground="#a7782d", relief="flat", padx=18, pady=8)
    install_btn.pack(anchor="w", pady=(16, 8))
    status = tk.Frame(root, bg=BG)
    status.pack(fill="x")

    # --- Code de jumelage
    code_box = tk.Frame(root, bg=BG)
    code_box.pack(fill="x", pady=(10, 0))
    code_title = label(code_box, "", bold=True)
    code_value = label(code_box, "", 22, GOLD, True)
    code_help = label(code_box, "", 10, MUTED)
    qr_canvas = tk.Canvas(code_box, bg="white", highlightthickness=0)
    buttons = tk.Frame(code_box, bg=BG)
    for w in (code_title, code_value, code_help):
        w.pack(fill="x")

    def add_status(text, color=OK):
        label(status, text, 10, color).pack(fill="x")

    def show_code(code):
        cfg = sync.load_config()
        link = sync.setup_link(cfg, code)
        code_title.configure(text="Votre code de jumelage")
        code_value.configure(text=code)
        code_help.configure(text="Scannez ce QR code avec l'appareil photo du téléphone : l'appli s'ouvre déjà reliée. "
                                 "Ou entrez le code dans l'appli : Réglages, Addon WoW.")
        matrix = qr_matrix(link)
        if matrix:
            cell = 5
            size = len(matrix) * cell
            qr_canvas.configure(width=size, height=size)
            qr_canvas.delete("all")
            for y, line in enumerate(matrix):
                for x, dark in enumerate(line):
                    if dark:
                        qr_canvas.create_rectangle(x * cell, y * cell, (x + 1) * cell, (y + 1) * cell, fill="black", width=0)
            qr_canvas.pack(anchor="w", pady=8)
        for w in buttons.winfo_children():
            w.destroy()
        tk.Button(buttons, text="Copier le code", command=lambda: (root.clipboard_clear(), root.clipboard_append(code))).pack(side="left")
        tk.Button(buttons, text="Ouvrir l'appli sur ce PC", command=lambda: webbrowser.open(link)).pack(side="left", padx=8)
        buttons.pack(anchor="w")

    def wait_for_code(game_dirs):
        codes = pair_codes(game_dirs)
        if codes:
            show_code(codes[0])
            return
        code_title.configure(text="Dernière étape, dans le jeu")
        code_help.configure(text="Lancez WoW Forever, vérifiez que l'addon Forever Companion est coché dans la liste des AddOns, "
                                 "puis tapez /reload une fois connecté. Votre code de jumelage s'affichera ici "
                                 "(en jeu, /fc l'affiche aussi). Vous pouvez fermer cette fenêtre : la synchro continue.")
        root.after(3000, lambda: wait_for_code(game_dirs))

    def do_install():
        game = Path(choice.get())
        install_btn.configure(state="disabled", text="Installation…")
        root.update_idletasks()
        try:
            dest = install_addon(game)
            add_status(f"✓ Addon installé dans {dest}")
            when = install_sync()
            add_status(f"✓ Synchro lancée en arrière-plan. Elle redémarrera toute seule à chaque {when}.")
        except Exception as err:  # noqa: BLE001 - on montre l'erreur au joueur
            add_status(f"✗ {err}", "#e06c5a")
            install_btn.configure(state="normal", text="Réessayer")
            return
        install_btn.configure(text="Installé")
        wait_for_code([game])

    install_btn.configure(command=do_install)

    def do_uninstall():
        if not messagebox.askyesno("Forever Companion", "Retirer l'addon et arrêter la synchro ?"):
            return
        uninstall([choice.get()] if choice.get() else [])
        messagebox.showinfo("Forever Companion", "Désinstallé. Vos données sur le téléphone restent jusqu'à ce que vous les effaciez dans l'appli.")
        root.destroy()

    footer = tk.Frame(root, bg=BG)
    footer.pack(fill="x", pady=(18, 0))
    tk.Button(footer, text="Désinstaller", command=do_uninstall, relief="flat", bg=BG, fg=MUTED,
              activebackground=BG, borderwidth=0).pack(side="right")

    # Recherche du jeu en tâche de fond (le disque peut être lent). tkinter ne
    # doit être touché que par le fil principal : le fil de recherche range
    # seulement son résultat, et la fenêtre vient le relever toutes les 200 ms.
    found = {}

    def search():
        found["dirs"] = find_game_dirs()
        found["running"] = ask_running(b"ping") == CONTROL_HELLO

    def poll_search():
        if "dirs" not in found:
            root.after(200, poll_search)
            return
        dirs = found["dirs"]
        set_candidates(
            dirs,
            "Jeu trouvé." if len(dirs) == 1 else
            f"{len(dirs)} dossiers trouvés : choisissez celui de Forever." if dirs else
            "Jeu introuvable automatiquement : cliquez sur « Choisir… » et indiquez le dossier de WoW Forever.")
        # Déjà installé (programme relancé) : on montre directement le code.
        if dirs and found["running"]:
            add_status("✓ La synchro tourne déjà sur ce PC.")
            wait_for_code(dirs)

    threading.Thread(target=search, daemon=True).start()
    poll_search()
    root.mainloop()


def main():
    if "--sync" in sys.argv:
        run_sync()
        return
    if sys.stdout is None:  # programme fenêtré sous Windows : pas de console
        sys.stdout = sys.stderr = open(os.devnull, "w")
    gui()


if __name__ == "__main__":
    main()
