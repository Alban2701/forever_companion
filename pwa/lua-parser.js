/*
  Forever Companion - lua-parser.js
  Parseur Lua MINIMAL, écrit à la main, pour lire un fichier SavedVariables.

  Un fichier SavedVariables ressemble à ceci :

    ForeverCompanionDB = {
      ["formatVersion"] = 1,
      ["characters"] = {
        ["Grokzug-Sombrelune"] = {
          ["money"] = 13752,
          ["equipment"] = {
            { ["slot"] = "HeadSlot", ... }, -- [1]
          },
        },
      },
    }

  Ce n'est PAS un interpréteur Lua : on ne sait lire que des affectations
  "nom = valeur", où valeur est une table, une chaîne, un nombre, un booléen
  ou nil. C'est exactement ce que le jeu écrit, et rien de plus.

  Fonctionnement en deux étapes classiques :

  1. Analyse lexicale (tokenize) : on découpe le texte en "jetons"
     (tokens). Par exemple   ["money"] = 13752,   devient
     [ "[", chaîne "money", "]", "=", nombre 13752, "," ].
     Les commentaires (-- ... et --[[ ... ]]) et les espaces sont ignorés.

  2. Analyse syntaxique "descente récursive" (parseValue / parseTable) :
     on lit les jetons dans l'ordre. Quand on voit "{", on appelle
     parseTable, qui lit des entrées jusqu'à "}". Chaque entrée peut
     elle-même contenir une table, d'où l'appel récursif.

  Conversion vers JavaScript :
  - table dont les clés sont exactement 1, 2, ..., n  -> tableau JS
  - table vide                                         -> tableau vide []
  - toute autre table                                  -> objet JS
  - nil                                                -> null
  Les champs absents ne posent pas de problème : l'appli vérifie chaque
  champ avant de l'utiliser.
*/

(function (global) {
  "use strict";

  class LuaParseError extends Error {
    constructor(message, line) {
      super(line ? `${message} (ligne ${line})` : message);
      this.name = "LuaParseError";
      this.line = line;
    }
  }

  // TextDecoder transforme des octets UTF-8 en texte. On s'en sert pour les
  // séquences d'échappement \ddd qui représentent des octets bruts.
  const utf8 = new TextDecoder("utf-8");

  /* ------------------------------------------------------------------
     1. Analyse lexicale
     ------------------------------------------------------------------ */

  function tokenize(src) {
    const tokens = [];
    let i = 0;
    let line = 1;
    const n = src.length;

    // Lit un "long bracket" : [[...]], [=[...]=], [==[...]==], etc.
    // Renvoie le contenu, ou null si ce n'est pas un long bracket.
    function readLongBracket() {
      const m = /^\[(=*)\[/.exec(src.slice(i, i + 64));
      if (!m) return null;
      const close = "]" + m[1] + "]";
      const start = i + m[0].length;
      const end = src.indexOf(close, start);
      if (end < 0) throw new LuaParseError("Chaîne longue non fermée", line);
      let content = src.slice(start, end);
      line += (content.match(/\n/g) || []).length;
      i = end + close.length;
      if (content.startsWith("\r\n")) content = content.slice(2);
      else if (content.startsWith("\n")) content = content.slice(1);
      return content;
    }

    function readQuotedString(quote) {
      i++; // guillemet ouvrant
      let out = "";
      let bytes = []; // octets en attente issus de \ddd ou \xhh
      const flushBytes = () => {
        if (bytes.length) { out += utf8.decode(new Uint8Array(bytes)); bytes = []; }
      };
      while (i < n) {
        const ch = src[i];
        if (ch === quote) { i++; flushBytes(); return out; }
        if (ch === "\n") throw new LuaParseError("Chaîne non fermée", line);
        if (ch !== "\\") { flushBytes(); out += ch; i++; continue; }

        // Séquence d'échappement
        const nx = src[i + 1];
        i += 2;
        const simple = { n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", f: "\f", v: "\v",
                         "\\": "\\", '"': '"', "'": "'", "\n": "\n" };
        if (nx in simple) {
          flushBytes();
          out += simple[nx];
          if (nx === "\n") line++;
        } else if (/[0-9]/.test(nx)) {
          // \ddd : jusqu'à 3 chiffres décimaux = un octet
          let digits = nx;
          while (digits.length < 3 && /[0-9]/.test(src[i])) digits += src[i++];
          bytes.push(Number(digits) & 0xff);
        } else if (nx === "x") {
          bytes.push(parseInt(src.slice(i, i + 2), 16) & 0xff);
          i += 2;
        } else if (nx === "z") {
          flushBytes();
          while (i < n && /\s/.test(src[i])) { if (src[i] === "\n") line++; i++; }
        } else if (nx === "u" && src[i] === "{") {
          const end = src.indexOf("}", i);
          flushBytes();
          out += String.fromCodePoint(parseInt(src.slice(i + 1, end), 16));
          i = end + 1;
        } else {
          // Échappement inconnu : on garde le caractère tel quel (tolérance).
          flushBytes();
          out += nx === undefined ? "" : nx;
        }
      }
      throw new LuaParseError("Fin de fichier dans une chaîne", line);
    }

    while (i < n) {
      const ch = src[i];

      // Espaces et retours à la ligne
      if (ch === "\n") { line++; i++; continue; }
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "﻿") { i++; continue; }

      // Commentaires : --[[ long ]] ou -- jusqu'à la fin de la ligne
      if (ch === "-" && src[i + 1] === "-") {
        i += 2;
        if (src[i] === "[" && readLongBracket() !== null) continue;
        while (i < n && src[i] !== "\n") i++;
        continue;
      }

      // Chaînes
      if (ch === '"' || ch === "'") {
        tokens.push({ type: "string", value: readQuotedString(ch), line });
        continue;
      }
      if (ch === "[" && (src[i + 1] === "[" || src[i + 1] === "=")) {
        const startLine = line;
        const s = readLongBracket();
        if (s !== null) { tokens.push({ type: "string", value: s, line: startLine }); continue; }
      }

      // Nombres : 12, -3.5, 1e10, 0x1F, inf/nan écrits par certains clients
      const numMatch = /^-?(?:0[xX][0-9a-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/.exec(src.slice(i, i + 64));
      if (numMatch && (ch !== "-" || /[\d.]/.test(src[i + 1]))) {
        tokens.push({ type: "number", value: Number(numMatch[0]), line });
        i += numMatch[0].length;
        continue;
      }

      // Identifiants et mots-clés (true, false, nil, noms de variables)
      const idMatch = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i, i + 256));
      if (idMatch) {
        tokens.push({ type: "name", value: idMatch[0], line });
        i += idMatch[0].length;
        continue;
      }

      // Ponctuation utile
      if ("{}[]=,;".includes(ch)) {
        tokens.push({ type: ch, line });
        i++;
        continue;
      }

      // Cas rares : "1.#INF" ou "-1.#IND" (anciens clients Windows). On ignore
      // le suffixe "#..." : la valeur lue est approximative mais le fichier reste lisible.
      if (ch === "#") {
        while (i < n && /[#A-Za-z0-9]/.test(src[i])) i++;
        continue;
      }

      throw new LuaParseError(`Caractère inattendu "${ch}"`, line);
    }
    tokens.push({ type: "eof", line });
    return tokens;
  }

  /* ------------------------------------------------------------------
     2. Analyse syntaxique (descente récursive)
     ------------------------------------------------------------------ */

  function parse(src) {
    const tokens = tokenize(String(src));
    let pos = 0;

    const peek = () => tokens[pos];
    const next = () => tokens[pos++];
    function expect(type) {
      const t = next();
      if (t.type !== type) throw new LuaParseError(`"${type}" attendu, trouvé "${t.value ?? t.type}"`, t.line);
      return t;
    }

    function parseValue() {
      const t = next();
      switch (t.type) {
        case "string":
        case "number":
          return t.value;
        case "{":
          return parseTable();
        case "name":
          if (t.value === "true") return true;
          if (t.value === "false") return false;
          if (t.value === "nil") return null;
          if (t.value === "inf") return Infinity;
          if (t.value === "nan") return NaN;
          throw new LuaParseError(`Valeur inattendue "${t.value}"`, t.line);
        default:
          throw new LuaParseError(`Valeur attendue, trouvé "${t.type}"`, t.line);
      }
    }

    // Lit une table après le "{" et jusqu'au "}".
    // On stocke tout dans une Map (clé Lua -> valeur), puis on convertit.
    function parseTable() {
      const entries = new Map();
      let arrayIndex = 1; // index des valeurs sans clé : 1, 2, 3...

      while (peek().type !== "}") {
        const t = peek();
        if (t.type === "eof") throw new LuaParseError("Table non fermée", t.line);

        if (t.type === "[") {
          // [clé] = valeur
          next();
          const key = parseValue();
          expect("]");
          expect("=");
          entries.set(key, parseValue());
        } else if (t.type === "name" && tokens[pos + 1].type === "=") {
          // nom = valeur   (équivaut à ["nom"] = valeur)
          next(); next();
          entries.set(t.value, parseValue());
        } else {
          // valeur seule : élément de liste
          entries.set(arrayIndex++, parseValue());
        }

        // Séparateur optionnel après la dernière entrée
        if (peek().type === "," || peek().type === ";") next();
        else if (peek().type !== "}") {
          throw new LuaParseError(`"," ou "}" attendu`, peek().line);
        }
      }
      next(); // "}"
      return luaTableToJs(entries);
    }

    // Lit le fichier entier : une suite de "Nom = valeur".
    const result = {};
    while (peek().type !== "eof") {
      const name = expect("name").value;
      expect("=");
      result[name] = parseValue();
      if (peek().type === ";") next();
    }
    return result;
  }

  // Table Lua (Map) -> tableau JS ou objet JS.
  function luaTableToJs(entries) {
    const size = entries.size;
    let isArray = true;
    for (let k = 1; k <= size; k++) {
      if (!entries.has(k)) { isArray = false; break; }
    }
    if (isArray) {
      const arr = new Array(size);
      for (let k = 1; k <= size; k++) arr[k - 1] = entries.get(k);
      return arr;
    }
    const obj = {};
    for (const [k, v] of entries) {
      if (v === null) continue; // nil = champ absent en Lua
      /*
        defineProperty plutôt que obj[k] = v : avec une clé "__proto__",
        l'affectation simple changerait le prototype de l'objet au lieu de
        créer un champ. Ici, c'est toujours un champ ordinaire.
      */
      Object.defineProperty(obj, String(k), { value: v, enumerable: true, writable: true, configurable: true });
    }
    return obj;
  }

  const api = { parse, tokenize, LuaParseError };

  // Exposé dans le navigateur (window.LuaParser) et dans Node (require).
  global.LuaParser = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
