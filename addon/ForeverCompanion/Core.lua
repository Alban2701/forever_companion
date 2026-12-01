--[[
  Forever Companion - Core.lua

  Rôle : écouter les événements du jeu, construire l'instantané du personnage
  (grâce à Collectors.lua) et le ranger dans la variable globale
  ForeverCompanionDB, déclarée dans le .toc comme SavedVariables.

  IMPORTANT - quand le fichier est-il écrit ?
  Le jeu n'écrit ForeverCompanionDB sur le disque (fichier
  WTF\Account\<COMPTE>\SavedVariables\ForeverCompanion.lua) qu'à la
  déconnexion, en quittant le jeu, ou lors d'un /reload tapé par le joueur.
  Mettre à jour la table en mémoire ne suffit donc pas : il faut se
  déconnecter ou taper /reload pour que la PWA voie les nouvelles données.
  L'addon ne déclenche jamais de /reload lui-même (bloqué dans Forever).

  Ce que l'addon NE fait PAS : aucune action de jeu automatisée, aucune
  lecture de mémoire ou d'écran. Il ne lit que l'API officielle.

  Structure de ForeverCompanionDB (formatVersion = 1) :
  ForeverCompanionDB = {
    formatVersion = 1,
    addonVersion  = "0.2.0",
    pairCode = "K7QM-3XZD-P9HW",           -- code de jumelage (voir plus bas)
    characters = {
      ["Nom-Royaume"] = {
        exportedAt = 1764495198,            -- horodatage Unix (secondes)
        exportedAtText = "2026-11-30 10:33:18",
        identity = { name, realm, level, race, class, zone = {...}, ... },
        money = 123456,                     -- en cuivre
        talents = { mainTree, distribution = {0,7,0}, trees = {...} },
        equipment = { { slot, slotId, link, id, name, quality }, ... },
        bags = { bags = {...}, items = { { id, name, count, link, quality }, ... } },
        skills = { ... }, professions = { ... },
        recipes = { ["Alchimie"] = { rank, maxRank, scannedAt, recipes = {...} } },
        quests = { { id, title, level, zone, state, objectives = {...} }, ... },
      },
    },
  }
]]

local ADDON_NAME, ns = ...
local C = ns.Collectors
local api, safe = ns.api, ns.safe

local FORMAT_VERSION = 1
local ADDON_VERSION = "0.2.0"
local THROTTLE_SECONDS = 5 -- délai minimal entre deux exports automatiques

local PREFIX = "|cff9ad94a[Forever Companion]|r "
local function say(msg)
  if DEFAULT_CHAT_FRAME then DEFAULT_CHAT_FRAME:AddMessage(PREFIX .. msg) end
end

---------------------------------------------------------------------------
-- Base de données
---------------------------------------------------------------------------

local function charKey()
  local name, realm = safe(api("UnitName"), "player")
  realm = realm or safe(api("GetRealmName")) or "?"
  if not name or name == "" or name == UNKNOWNOBJECT then return nil end
  return name .. "-" .. realm
end

---------------------------------------------------------------------------
-- Code de jumelage
-- Un addon ne peut pas parler à Internet. C'est le petit programme du PC
-- (tools/sync) qui lit ForeverCompanion.lua et l'envoie au relais. Pour
-- savoir à qui appartient le fichier, il utilise ce code, rangé dans le
-- fichier lui-même : rien à copier côté PC. Sur le téléphone, on tape le
-- même code (affiché par /fc) et l'appli retrouve les données.
-- 12 caractères parmi 31 (sans 0/O ni 1/I/L, faciles à confondre) :
-- environ 10^18 combinaisons, impossible à deviner.
---------------------------------------------------------------------------

local CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"

local function newPairCode()
  local parts = {}
  for g = 1, 3 do
    local chunk = ""
    for _ = 1, 4 do
      local i = math.random(1, #CODE_ALPHABET)
      chunk = chunk .. CODE_ALPHABET:sub(i, i)
    end
    parts[g] = chunk
  end
  return table.concat(parts, "-")
end

local function validPairCode(code)
  return type(code) == "string" and code:match("^%w%w%w%w%-%w%w%w%w%-%w%w%w%w$") ~= nil
end

local function initDB()
  if type(ForeverCompanionDB) ~= "table" then ForeverCompanionDB = {} end
  local db = ForeverCompanionDB
  -- Migration future : si formatVersion change, adapter les données ici.
  db.formatVersion = FORMAT_VERSION
  db.addonVersion = ADDON_VERSION
  if type(db.characters) ~= "table" then db.characters = {} end
  if not validPairCode(db.pairCode) then
    db.pairCode = newPairCode()
    ns.newPairCode = true -- premier lancement : on l'annoncera dans le chat
  end
  return db
end

-- Lance un collecteur sans risque : s'il plante, on garde l'ancienne valeur.
local function collect(fn, previous)
  local ok, a, b = pcall(fn)
  if ok then return a, b end
  ns.lastError = tostring(a)
  return previous
end

---------------------------------------------------------------------------
-- Export
---------------------------------------------------------------------------

local lastExport = 0
local pendingAfterCombat = false

local function inCombat()
  local f = api("InCombatLockdown")
  return f and f() or false
end

-- Construit l'instantané complet et le range dans la base.
-- Renvoie true si l'export a eu lieu.
local function exportNow(reason)
  local key = charKey()
  if not key then return false end

  -- Forever restreint les addons en combat : on attend la fin du combat.
  -- Exception : à la déconnexion on exporte quand même (dernière chance).
  if inCombat() and reason ~= "logout" then
    pendingAfterCombat = true
    return false
  end

  local db = initDB()
  local old = db.characters[key] or {}
  local entry = {}

  entry.identity = collect(C.Identity, old.identity)
  entry.money = collect(C.Money, old.money)
  entry.talents = collect(C.Talents, old.talents)
  entry.equipment = collect(C.Equipment, old.equipment)
  entry.bags = collect(C.Bags, old.bags)
  local skills, professions = collect(C.Skills, old.skills)
  entry.skills = skills or old.skills
  entry.professions = professions or old.professions
  entry.quests = collect(C.Quests, old.quests)
  entry.recipes = old.recipes or {} -- rempli seulement quand une fenêtre de métier est ouverte

  local now = time()
  entry.exportedAt = now
  entry.exportedAtText = date("%Y-%m-%d %H:%M:%S", now)
  entry.serverTime = safe(api("GetServerTime"))
  entry.exportReason = reason

  db.characters[key] = entry
  db.lastCharacter = key
  lastExport = GetTime and GetTime() or now
  pendingAfterCombat = false
  return true
end

---------------------------------------------------------------------------
-- Limitation de fréquence (throttle)
-- Beaucoup d'événements arrivent en rafale (BAG_UPDATE peut se déclencher
-- des dizaines de fois quand on loot). On ne fait donc qu'un seul export,
-- au plus tard THROTTLE_SECONDS après le premier événement.
---------------------------------------------------------------------------

local scheduled = false
local timerFrame -- utilisé seulement si C_Timer n'existe pas

local function runScheduled()
  scheduled = false
  exportNow("auto")
end

local function scheduleExport()
  if scheduled then return end
  scheduled = true
  local now = GetTime and GetTime() or 0
  local delay = math.max(1, THROTTLE_SECONDS - (now - lastExport))
  local after = api("C_Timer", "After")
  if after then
    after(delay, runScheduled)
  else
    -- Repli : un petit cadre OnUpdate qui compte le temps écoulé.
    timerFrame = timerFrame or CreateFrame("Frame")
    local elapsed = 0
    timerFrame:SetScript("OnUpdate", function(self, dt)
      elapsed = elapsed + dt
      if elapsed >= delay then
        self:SetScript("OnUpdate", nil)
        runScheduled()
      end
    end)
  end
end

---------------------------------------------------------------------------
-- Recettes (fenêtre de métier ouverte)
---------------------------------------------------------------------------

local function scanRecipes()
  if inCombat() then return end
  local key = charKey()
  if not key then return end
  local ok, profName, data = pcall(C.TradeSkillRecipes)
  if not ok or not profName or not data then return end
  local db = initDB()
  local entry = db.characters[key]
  if not entry then
    exportNow("recipes")
    entry = db.characters[key]
    if not entry then return end
  end
  entry.recipes = entry.recipes or {}
  data.scannedAt = time()
  entry.recipes[profName] = data
end

---------------------------------------------------------------------------
-- Événements
---------------------------------------------------------------------------

local frame = CreateFrame("Frame")

-- Événements qui déclenchent un export différé (throttlé).
local AUTO_EVENTS = {
  "PLAYER_ENTERING_WORLD", "BAG_UPDATE_DELAYED", "BAG_UPDATE", "PLAYER_EQUIPMENT_CHANGED",
  "QUEST_LOG_UPDATE", "PLAYER_MONEY", "PLAYER_LEVEL_UP", "SKILL_LINES_CHANGED",
  "CHARACTER_POINTS_CHANGED", "ZONE_CHANGED_NEW_AREA", "PLAYER_XP_UPDATE",
}

-- RegisterEvent protégé : si un événement n'existe pas dans Forever,
-- l'enregistrement échoue sans faire planter l'addon.
local function tryRegister(event)
  local ok = pcall(frame.RegisterEvent, frame, event)
  if not ok then ns.missingEvents = (ns.missingEvents or 0) + 1 end
end

for _, e in ipairs(AUTO_EVENTS) do tryRegister(e) end
tryRegister("ADDON_LOADED")
tryRegister("PLAYER_LOGIN")
tryRegister("PLAYER_LOGOUT")
tryRegister("PLAYER_REGEN_ENABLED") -- fin de combat
tryRegister("TRADE_SKILL_SHOW")
tryRegister("TRADE_SKILL_UPDATE")

frame:SetScript("OnEvent", function(_, event, arg1)
  if event == "ADDON_LOADED" then
    if arg1 == ADDON_NAME then initDB() end
  elseif event == "PLAYER_LOGIN" then
    local db = initDB()
    scheduleExport()
    if ns.newPairCode then
      ns.newPairCode = false
      say("Code de jumelage : |cffffd100" .. db.pairCode .. "|r")
      say("Tapez /reload une fois, puis entrez ce code dans l'appli (Réglages, Addon WoW). /fc pour le revoir.")
    end
  elseif event == "PLAYER_LOGOUT" then
    -- Dernier export, synchrone : les timers ne tourneront plus après.
    -- C'est juste après cet événement que le jeu écrit le fichier.
    exportNow("logout")
  elseif event == "PLAYER_REGEN_ENABLED" then
    if pendingAfterCombat then scheduleExport() end
  elseif event == "TRADE_SKILL_SHOW" or event == "TRADE_SKILL_UPDATE" then
    scanRecipes()
  else
    scheduleExport()
  end
end)

---------------------------------------------------------------------------
-- Commandes /fc et /fcompanion
---------------------------------------------------------------------------

local function countKeys(t)
  local n = 0
  if type(t) == "table" then for _ in pairs(t) do n = n + 1 end end
  return n
end

local function showPairCode()
  local db = initDB()
  say("Code de jumelage : |cffffd100" .. db.pairCode .. "|r")
  say("Sur le téléphone : Réglages, Addon WoW, entrez ce code. Le programme du PC l'utilise tout seul.")
end

SLASH_FCOMPANION1 = "/fc"
SLASH_FCOMPANION2 = "/fcompanion"
SlashCmdList["FCOMPANION"] = function(msg)
  msg = (msg or ""):lower():match("^%s*(.-)%s*$")
  if msg == "help" or msg == "aide" then
    say("/fc : exporte maintenant et affiche le code de jumelage.")
    say("/fc code : affiche seulement le code de jumelage.")
    say("/fc nouveau-code : remplace le code (l'ancien ne marchera plus).")
    say("/fc status : affiche l'état de la base.")
    return
  end
  if msg == "code" then
    showPairCode()
    return
  end
  if msg == "nouveau-code" or msg == "nouveau code" then
    local db = initDB()
    db.pairCode = newPairCode()
    showPairCode()
    say("Tapez /reload pour que le PC prenne le nouveau code, puis entrez-le sur le téléphone.")
    return
  end
  if msg == "status" then
    local db = initDB()
    local entry = db.characters[charKey() or ""]
    say(("Format v%d, %d personnage(s) enregistré(s)."):format(db.formatVersion, countKeys(db.characters)))
    if entry then
      say(("Dernier export : %s. Recettes enregistrées pour %d métier(s).")
        :format(entry.exportedAtText or "?", countKeys(entry.recipes)))
    end
    if ns.lastError then say("Dernière erreur interne : " .. ns.lastError) end
    return
  end

  if exportNow("manual") then
    local entry = ForeverCompanionDB.characters[charKey()]
    local bags = entry.bags and entry.bags.items and #entry.bags.items or 0
    local quests = entry.quests and #entry.quests or 0
    say(("Export effectué (%d objets distincts, %d quêtes)."):format(bags, quests))
    say("Le fichier sera écrit sur le disque à la déconnexion ou après un /reload.")
  elseif inCombat() then
    say("En combat : l'export sera fait à la fin du combat.")
  else
    say("Export impossible pour le moment (personnage pas encore chargé ?).")
  end
  showPairCode()
end
