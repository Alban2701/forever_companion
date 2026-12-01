"""
Tests de l'installateur tools/installer/installer.py (sans fenêtre).

Lancer depuis la racine du dépôt :
    python3 -m unittest discover -s tests -p "test_*.py" -v
"""

import importlib.util
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("installer", ROOT / "tools" / "installer" / "installer.py")
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)


def make_game(base, flavor="_forever_"):
    """Faux dossier du jeu : World of Warcraft/<flavor>/Wow.exe + WTF."""
    game = base / "World of Warcraft" / flavor
    (game / "WTF").mkdir(parents=True)
    (game / "Wow.exe").write_bytes(b"")
    return game


class InstallerTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_trouve_le_jeu_forever_en_premier(self):
        classic = make_game(self.base / "Games" / "battlenet" / "drive_c" / "Program Files (x86)", "_classic_era_")
        forever = make_game(self.base / "Games" / "battlenet" / "drive_c" / "Program Files (x86)", "_forever_")
        (self.base / "Games" / "autre").mkdir()
        self.assertEqual(installer.find_game_dirs([self.base / "Games"]), [forever, classic])

    def test_choix_manuel_dossier_world_of_warcraft(self):
        game = make_game(self.base)
        self.assertEqual(installer.resolve_choice(game.parent), [game])
        self.assertEqual(installer.resolve_choice(game), [game])
        self.assertEqual(installer.resolve_choice(self.base / "nulle-part"), [])

    def test_installe_et_remplace_l_addon(self):
        game = make_game(self.base)
        dest = installer.install_addon(game)
        self.assertEqual(dest, game / "Interface" / "AddOns" / "ForeverCompanion")
        self.assertTrue((dest / "ForeverCompanion.toc").exists())
        (dest / "vieux-fichier.lua").write_text("--", encoding="utf-8")
        installer.install_addon(game)
        self.assertFalse((dest / "vieux-fichier.lua").exists(), "l'ancienne version est remplacée")

    def test_code_de_jumelage_lu_dans_le_jeu(self):
        game = make_game(self.base)
        sv = game / "WTF" / "Account" / "COMPTE" / "SavedVariables"
        sv.mkdir(parents=True)
        self.assertEqual(installer.pair_codes([game]), [])
        (sv / "ForeverCompanion.lua").write_text('ForeverCompanionDB = {\n\t["pairCode"] = "K7QM-3XZD-P9HW",\n}\n', encoding="utf-8")
        self.assertEqual(installer.pair_codes([game]), ["K7QM-3XZD-P9HW"])

    @unittest.skipIf(os.name == "nt" or sys.platform == "darwin", "démarrage automatique Linux")
    def test_demarrage_automatique_linux(self):
        with mock.patch.dict(os.environ, {"XDG_CONFIG_HOME": str(self.base)}):
            installer.enable_autostart(["/opt/fc/ForeverCompanionSync", "--sync"])
            desktop = self.base / "autostart" / "forever-companion.desktop"
            self.assertIn('Exec="/opt/fc/ForeverCompanionSync" "--sync"', desktop.read_text(encoding="utf-8"))
            installer.disable_autostart()
            self.assertFalse(desktop.exists())

    def test_copie_du_programme_installe(self):
        exe = self.base / "telechargements" / "ForeverCompanion-Linux"
        exe.parent.mkdir()
        exe.write_bytes(b"programme v2")
        target = self.base / "app" / "ForeverCompanionSync"
        # IS_MAC forcé à faux : sur macOS, le programme (.app) n'est pas copié (voir le test suivant).
        with mock.patch.object(installer, "FROZEN", True), \
                mock.patch.object(installer, "IS_MAC", False), \
                mock.patch.object(installer.sys, "executable", str(exe)), \
                mock.patch.object(installer, "installed_exe", lambda: target):
            target.parent.mkdir()
            target.write_bytes(b"programme v1")
            self.assertEqual(installer.copy_self(), target)
            self.assertEqual(target.read_bytes(), b"programme v2", "l'ancienne version est remplacée")
            self.assertEqual(installer.sync_command(target), [str(target), "--sync"])

    def test_macos_le_programme_reste_en_place(self):
        exe = self.base / "Applications" / "ForeverCompanion.app" / "Contents" / "MacOS" / "ForeverCompanion"
        exe.parent.mkdir(parents=True)
        exe.write_bytes(b"programme")
        target = self.base / "app" / "ForeverCompanionSync"
        with mock.patch.object(installer, "FROZEN", True), \
                mock.patch.object(installer, "IS_MAC", True), \
                mock.patch.object(installer.sys, "executable", str(exe)), \
                mock.patch.object(installer, "installed_exe", lambda: target):
            self.assertEqual(installer.copy_self(), exe, "la synchro est lancée depuis le .app lui-même")
            self.assertFalse(target.exists(), "rien n'est copié")
            self.assertEqual(installer.sync_command(exe), [str(exe), "--sync"])

    def test_une_seule_synchro_et_arret_a_distance(self):
        port = 47000 + os.getpid() % 900
        with mock.patch.object(installer, "CONTROL_PORT", port):
            self.assertIsNone(installer.ask_running(b"ping"))
            # Le serveur de contrôle termine le programme avec os._exit : on le remplace pour le test.
            stopped = []
            with mock.patch.object(installer.os, "_exit", lambda code: stopped.append(code)):
                self.assertTrue(installer.control_server())
                self.assertEqual(installer.ask_running(b"ping"), installer.CONTROL_HELLO)
                self.assertFalse(installer.control_server(), "une deuxième synchro s'arrête")
                installer.ask_running(b"stop")
                for _ in range(20):
                    if stopped:
                        break
                    time.sleep(0.05)
                self.assertEqual(stopped, [0])


if __name__ == "__main__":
    unittest.main()
