/*
  Tests du parseur Lua, sans npm : utilise le module de test intégré à Node 18+.
  Lancer depuis la racine du dépôt :   node --test tests/lua-parser.test.js
*/
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { parse, LuaParseError } = require("../pwa/lua-parser.js");

test("valeurs simples", () => {
  const r = parse('A = 1\nB = "x"\nC = true\nD = false\nE = nil\nF = -2.5e2\nG = 0x10');
  assert.deepEqual(r, { A: 1, B: "x", C: true, D: false, E: null, F: -250, G: 16 });
});

test("tables : tableau, objet, mixte, vide", () => {
  const r = parse('T = { 1, 2, 3, -- [3]\n }\nO = { ["a"] = 1, b = 2 }\nM = { "x", ["k"] = "v" }\nV = {}');
  assert.deepEqual(r.T, [1, 2, 3]);
  assert.deepEqual(r.O, { a: 1, b: 2 });
  assert.deepEqual(r.M, { 1: "x", k: "v" });
  assert.deepEqual(r.V, []);
});

test("échappements et UTF-8", () => {
  const r = parse(String.raw`S = "a\"b\\c\nd" U = "\195\169t\195\169" L = [==[long]]x]==]`);
  assert.equal(r.S, 'a"b\\c\nd');
  assert.equal(r.U, "été");
  assert.equal(r.L, "long]]x");
});

test("commentaires ignorés", () => {
  const r = parse("--[[ bloc\n de commentaire ]]\nX = { -- ligne\n 5, -- [1]\n}");
  assert.deepEqual(r.X, [5]);
});

test("erreur lisible avec numéro de ligne", () => {
  assert.throws(() => parse("X = {\n 1,\n 2 3 }"), (e) => e instanceof LuaParseError && e.line === 3);
});

test("fichier d'exemple généré par l'addon", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "pwa", "demo", "ForeverCompanion.lua"), "utf8");
  const db = parse(src).ForeverCompanionDB;
  assert.equal(db.formatVersion, 1);
  const c = db.characters["Grokzug-Sombrelune"];
  assert.equal(c.identity.level, 16);
  assert.equal(c.identity.classFile, "WARLOCK");
  assert.ok(Array.isArray(c.equipment));
  assert.ok(c.bags.items.some((it) => it.name === "Fragment d'âme" && it.count === 2));
  assert.ok(c.equipment.some((it) => it.name === 'Baguette d\'ombres "noires"'));
  assert.equal(c.recipes["Alchimie"].recipes.length, 3);
});
