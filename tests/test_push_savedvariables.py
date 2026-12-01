"""
Tests du script PC tools/sync/push_savedvariables.py, avec un faux relais
local (aucun accès Internet).

Lancer depuis la racine du dépôt :
    python3 -m unittest discover -s tests -p "test_*.py" -v
"""

import http.server
import importlib.util
import json
import tempfile
import threading
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("push", ROOT / "tools" / "sync" / "push_savedvariables.py")
push = importlib.util.module_from_spec(spec)
spec.loader.exec_module(push)

LUA = 'ForeverCompanionDB = {\n\t["formatVersion"] = 1,\n}\n'
PAIRED = 'ForeverCompanionDB = {\n\t["formatVersion"] = 1,\n\t["pairCode"] = "K7QM-3XZD-P9HW",\n}\n'


class FakeRelay(http.server.BaseHTTPRequestHandler):
    """Faux relais : garde les requêtes reçues, répond selon FakeRelay.status."""
    received = []
    status = 200

    def do_PUT(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        FakeRelay.received.append({"path": self.path, "auth": self.headers["Authorization"],
                                   "pair": self.headers["X-Pair-Code"], "body": body})
        self.send_response(FakeRelay.status)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        payload = {"ok": True, "uploadedAt": 1} if FakeRelay.status == 200 else {"error": "Jeton de synchro invalide."}
        self.wfile.write(json.dumps(payload).encode())

    def log_message(self, *args):
        pass  # pas de bruit dans la sortie des tests


class PushTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = http.server.HTTPServer(("127.0.0.1", 0), FakeRelay)
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()

    def setUp(self):
        FakeRelay.received = []
        FakeRelay.status = 200
        self.tmp = tempfile.TemporaryDirectory()
        tmp = Path(self.tmp.name)
        push.STATE_PATH = tmp / "state.json"
        push.STABLE_SECONDS = 0.01
        self.file = tmp / "ForeverCompanion.lua"
        # write_bytes : sous Windows, write_text changerait les "\n" en "\r\n".
        self.file.write_bytes(LUA.encode("utf-8"))
        self.cfg = {"url": f"http://127.0.0.1:{self.server.server_port}", "file": str(self.file), "token": "jeton"}

    def tearDown(self):
        self.tmp.cleanup()

    def test_envoie_le_fichier_avec_le_jeton(self):
        self.assertTrue(push.send_if_changed(self.cfg))
        self.assertEqual(len(FakeRelay.received), 1)
        r = FakeRelay.received[0]
        self.assertEqual(r["path"], "/api/addon")
        self.assertEqual(r["auth"], "Bearer jeton")
        self.assertEqual(r["body"].decode("utf-8"), LUA)

    def test_ne_renvoie_pas_un_fichier_inchange(self):
        push.send_if_changed(self.cfg)
        push.send_if_changed(self.cfg)
        self.assertEqual(len(FakeRelay.received), 1)

    def test_renvoie_apres_modification(self):
        push.send_if_changed(self.cfg)
        import os
        st = self.file.stat()
        self.file.write_text(LUA + "-- modifié\n", encoding="utf-8")
        os.utime(self.file, (st.st_atime, st.st_mtime + 10))
        push.send_if_changed(self.cfg)
        self.assertEqual(len(FakeRelay.received), 2)

    def test_jeton_refuse_erreur_definitive(self):
        FakeRelay.status = 401
        self.assertIsNone(push.send_if_changed(self.cfg))
        # pas de nouvel essai en boucle avec le même contenu
        push.send_if_changed(self.cfg)
        self.assertEqual(len(FakeRelay.received), 1)

    def test_relais_injoignable_a_reessayer(self):
        cfg = dict(self.cfg, url="http://127.0.0.1:9")  # port fermé
        self.assertFalse(push.send_if_changed(cfg))
        self.assertFalse(push.STATE_PATH.exists())

    def test_code_de_jumelage_lu_dans_le_fichier(self):
        self.file.write_text(PAIRED, encoding="utf-8")
        cfg = dict(self.cfg, token="")  # plus besoin de jeton
        self.assertTrue(push.send_if_changed(cfg))
        r = FakeRelay.received[0]
        self.assertEqual(r["path"], "/api/pair")
        self.assertEqual(r["pair"], "K7QM-3XZD-P9HW")
        self.assertIsNone(r["auth"])

    def test_sans_code_ni_jeton_rien_n_est_envoye(self):
        cfg = dict(self.cfg, token="")
        self.assertTrue(push.send_if_changed(cfg))
        self.assertEqual(FakeRelay.received, [])

    def test_recherche_automatique_du_fichier(self):
        root = Path(self.tmp.name) / "Games"
        wanted = root / "battlenet" / "drive_c" / "Program Files (x86)" / "World of Warcraft" / "_forever_" \
            / "WTF" / "Account" / "COMPTE" / "SavedVariables"
        wanted.mkdir(parents=True)
        (wanted / "ForeverCompanion.lua").write_text(PAIRED, encoding="utf-8")
        # Copie de secours du jeu et fichier hors WTF : ignorés.
        (wanted / "ForeverCompanion.lua.bak").write_text(PAIRED, encoding="utf-8")
        other = root / "ailleurs" / "SavedVariables"
        other.mkdir(parents=True)
        (other / "ForeverCompanion.lua").write_text(PAIRED, encoding="utf-8")
        self.assertEqual(push.find_savedvariables([root]), [wanted / "ForeverCompanion.lua"])

    def test_lien_de_configuration(self):
        link = push.setup_link({"url": "https://relais.example"}, "K7QM-3XZD-P9HW")
        self.assertTrue(link.startswith(push.APP_URL + "#fc-setup?"))
        self.assertIn("pair=K7QM-3XZD-P9HW", link)
        self.assertIn("relay=https%3A%2F%2Frelais.example", link)

    def test_fichier_absent(self):
        self.file.unlink()
        self.assertTrue(push.send_if_changed(self.cfg))
        self.assertEqual(FakeRelay.received, [])


if __name__ == "__main__":
    unittest.main()
