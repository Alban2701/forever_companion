--[[
  Exécute l'addon HORS du jeu, avec une fausse API WoW, puis écrit un
  fichier SavedVariables d'exemple. Sert à tester l'addon et la PWA sans
  lancer le jeu.

  Usage (depuis la racine du dépôt, avec Lua 5.1 installé) :
    lua5.1 tools/mock/run-addon-mock.lua

  Les données ci-dessous sont fictives (orc démoniste niveau 16,
  herboriste / alchimiste).
]]

local outPath = arg and arg[1] or "pwa/demo/ForeverCompanion.lua"
local ADDON_DIR = "addon/ForeverCompanion/"

---------------------------------------------------------------------------
-- Fausse API
---------------------------------------------------------------------------

local function link(color, id, name)
  return ("|cff%s|Hitem:%d::::::::16:::::::::|h[%s]|h|r"):format(color, id, name)
end
local WHITE, GREEN, GREY = "ffffff", "1eff00", "9d9d9d"

UNKNOWNOBJECT = "Inconnu"
TRADE_SKILLS = "Métiers"
SECONDARY_SKILLS = "Compétences secondaires"
NUM_BAG_SLOTS = 4

function GetRealmName() return "Sombrelune" end
function UnitLevel() return 16 end
function UnitRace() return "Orc", "Orc", 2 end
function UnitClass() return "Démoniste", "WARLOCK", 9 end
function UnitSex() return 2 end
function UnitFactionGroup() return "Horde", "Horde" end
function GetGuildInfo() return nil end
function UnitXP() return 4120 end
function UnitXPMax() return 11000 end
function GetXPExhaustion() return 2200 end
function UnitCharacterPoints() return 0 end
function GetRealZoneText() return "Les Tarides" end
function GetSubZoneText() return "La Croisée" end
function GetMoney() return 1 * 10000 + 37 * 100 + 52 end
function InCombatLockdown() return false end
function GetServerTime() return os.time() end
function GetTime() return os.clock() end
time, date = os.time, os.date -- globales fournies par WoW

C_Map = {
  GetBestMapForUnit = function() return 1413 end,
  GetMapInfo = function() return { name = "Les Tarides" } end,
  -- Objet "Vector2D" : x, y entre 0 et 1.
  GetPlayerMapPosition = function() return { GetXY = function() return 0.5244, 0.3012 end } end,
}

-- PNJ en face du joueur et fenêtre de quête ouverte (modifiés par le scénario).
local talkingTo, dialogQuest = nil, nil
function UnitName(unit)
  if unit == "npc" then return talkingTo and talkingTo.name end
  return "Grokzug", nil
end
function UnitGUID(unit)
  if unit == "npc" and talkingTo then return "Creature-0-4170-1-12-" .. talkingTo.id .. "-0000ABCDEF" end
  return nil
end
function GetQuestID() return dialogQuest and dialogQuest.id or 0 end
function GetTitleText() return dialogQuest and dialogQuest.title end

-- Talents (forme Classic Era : name, icon, pointsSpent, fileName)
local TREES = {
  { "Affliction", 136145, 5, { { "Corruption améliorée", 5, 5 } } },
  { "Démonologie", 136172, 2, { { "Peau de démon améliorée", 2, 2 } } },
  { "Destruction", 136186, 0, {} },
}
function GetNumTalentTabs() return #TREES end
function GetTalentTabInfo(i) local t = TREES[i]; return t[1], t[2], t[3], "Warlock" .. i end
function GetNumTalents(tab) return #TREES[tab][4] end
function GetTalentInfo(tab, i)
  local t = TREES[tab][4][i]
  return t[1], 0, 1, i, t[2], t[3]
end

local EQUIP = {
  [1] = link(GREEN, 6378, "Coiffe de séide"),
  [5] = link(GREEN, 4316, "Robe d'ombre lourde"),
  [7] = link(WHITE, 2585, "Jambières en tissu grossier"),
  [8] = link(WHITE, 4310, "Bottes en lin de chef de guerre"),
  [16] = link(GREEN, 5200, "Bâton du gardien de la tombe"),
  [18] = link(WHITE, 5207, "Baguette d'ombres \"noires\""),
}
local SLOT_IDS = { HeadSlot = 1, NeckSlot = 2, ShoulderSlot = 3, ShirtSlot = 4, ChestSlot = 5,
  WaistSlot = 6, LegsSlot = 7, FeetSlot = 8, WristSlot = 9, HandsSlot = 10, Finger0Slot = 11,
  Finger1Slot = 12, Trinket0Slot = 13, Trinket1Slot = 14, BackSlot = 15, MainHandSlot = 16,
  SecondaryHandSlot = 17, RangedSlot = 18, TabardSlot = 19 }
function GetInventorySlotInfo(name) return SLOT_IDS[name], 0 end
function GetInventoryItemLink(_, slot) return EQUIP[slot] end
function GetInventoryItemQuality(_, slot)
  local l = EQUIP[slot]; if not l then return nil end
  return l:find(GREEN) and 2 or 1
end

local BAGS = {
  [0] = { size = 16, items = {
    { link(WHITE, 2447, "Pacifique"), 12, 1 },
    { link(WHITE, 765, "Feuillargent"), 20, 1 },
    { link(WHITE, 765, "Feuillargent"), 7, 1 },
    { link(WHITE, 2449, "Terrestrine"), 5, 1 },
    { link(WHITE, 118, "Potion de soins mineurs"), 4, 1 },
  } },
  [1] = { size = 6, items = {
    { link(WHITE, 6265, "Fragment d'âme"), 1, 1 },
    { link(WHITE, 6265, "Fragment d'âme"), 1, 1 },
    { link(WHITE, 2589, "Étoffe de lin"), 9, 1 },
    { link(GREY, 4865, "Griffe ruinée"), 3, 0 },
  } },
  [2] = { size = 6, items = { { link(WHITE, 3371, "Fiole vide"), 6, 1 } } },
}
C_Container = {
  GetContainerNumSlots = function(bag) return BAGS[bag] and BAGS[bag].size or 0 end,
  GetContainerItemInfo = function(bag, slot)
    local b = BAGS[bag]; local it = b and b.items[slot]
    if not it then return nil end
    return { hyperlink = it[1], stackCount = it[2], quality = it[3],
             itemID = tonumber(it[1]:match("item:(%d+)")) }
  end,
}

local SKILLS = {
  { "Métiers", true }, { "Herboristerie", false, 72, 150 }, { "Alchimie", false, 61, 75 },
  { "Compétences secondaires", true }, { "Secourisme", false, 30, 75 },
  { "Armes", true }, { "Bâtons", false, 70, 80 }, { "Baguettes", false, 64, 80 },
}
function GetNumSkillLines() return #SKILLS end
function GetSkillLineInfo(i)
  local s = SKILLS[i]
  return s[1], s[2] and 1 or nil, 1, s[3] or 0, 0, 0, s[4] or 0
end

local QUESTS = {
  { "Les Tarides", nil, true },
  { "Plumes de harpie", 15, false, nil, 870, { { "Plume de harpie : 4/8", "item", false } } },
  { "Le chef de la Croisée", 14, false, 1, 871, { { "Parler au chef", "event", true } } },
  { "Durotar", nil, true },
  { "Écailles de scorpide", 12, false, nil, 872, { { "Écaille de scorpide : 3/6", "item", false },
                                                     { "Dard de scorpide : 6/6", "item", true } } },
}
function GetNumQuestLogEntries() return #QUESTS, 3 end
function GetQuestLogTitle(i)
  local q = QUESTS[i]
  return q[1], q[2] or 0, 0, q[3] and 1 or nil, nil, q[4], 0, q[5]
end
-- Quêtes déjà rendues : format Classic, les ID sont les clés.
function GetQuestsCompleted() return { [783] = true, [4641] = true, [790] = true } end
function GetNumQuestLeaderBoards(i) return QUESTS[i][6] and #QUESTS[i][6] or 0 end
function GetQuestLogLeaderBoard(j, i)
  local o = QUESTS[i][6][j]
  return o[1], o[2], o[3] and 1 or nil
end

local RECIPES = {
  { "Potions", "header" },
  { "Potion de soins mineurs", "trivial", 3, link(WHITE, 118, "Potion de soins mineurs") },
  { "Élixir de force du lion", "easy", 0, link(WHITE, 2454, "Élixir de force du lion") },
  { "Potion de mana mineure", "optimal", 1, link(WHITE, 2455, "Potion de mana mineure") },
}
function GetTradeSkillLine() return "Alchimie", 61, 75 end
function GetNumTradeSkills() return #RECIPES end
function GetTradeSkillInfo(i) local r = RECIPES[i]; return r[1], r[2], r[3] end
function GetTradeSkillItemLink(i) return RECIPES[i][4] end

-- Cadres et chat
local chat = {}
DEFAULT_CHAT_FRAME = { AddMessage = function(_, m) table.insert(chat, m) end }
SlashCmdList = {}
local frames = {}
function CreateFrame()
  local f = { events = {}, scripts = {} }
  function f:RegisterEvent(e) self.events[e] = true end
  function f:SetScript(name, fn) self.scripts[name] = fn end
  table.insert(frames, f)
  return f
end
local timers = {}
C_Timer = { After = function(_, fn) table.insert(timers, fn) end }

local function fire(event, ...)
  for _, f in ipairs(frames) do
    if f.events[event] and f.scripts.OnEvent then f.scripts.OnEvent(f, event, ...) end
  end
end
local function runTimers()
  local list = timers; timers = {}
  for _, fn in ipairs(list) do fn() end
end

---------------------------------------------------------------------------
-- Chargement de l'addon (comme le ferait le jeu : ADDON_NAME, ns)
---------------------------------------------------------------------------

local ns = {}
for _, file in ipairs({ "Collectors.lua", "Core.lua" }) do
  local chunk = assert(loadfile(ADDON_DIR .. file))
  chunk("ForeverCompanion", ns)
end

fire("ADDON_LOADED", "ForeverCompanion")
fire("PLAYER_LOGIN")
fire("BAG_UPDATE", 0); fire("BAG_UPDATE", 1); fire("QUEST_LOG_UPDATE")
assert(#timers == 1, "le throttle devrait regrouper les événements en un seul export")
runTimers()
fire("TRADE_SKILL_SHOW")
SlashCmdList.FCOMPANION("")
SlashCmdList.FCOMPANION("status")
-- Code de jumelage : créé au premier chargement, au format XXXX-XXXX-XXXX.
local code = ForeverCompanionDB.pairCode
assert(type(code) == "string" and code:match("^%w%w%w%w%-%w%w%w%w%-%w%w%w%w$"), "code de jumelage absent ou mal formé")
SlashCmdList.FCOMPANION("code")
SlashCmdList.FCOMPANION("nouveau-code")
assert(ForeverCompanionDB.pairCode ~= code, "/fc nouveau-code devrait changer le code")
-- Carnet de quêtes : on prend "Plumes de harpie" auprès d'un PNJ...
talkingTo, dialogQuest = { name = "Grunt Zog", id = 3139 }, { id = 870, title = "Plumes de harpie" }
fire("QUEST_DETAIL")
fire("QUEST_ACCEPTED", 2, 870) -- forme Classic : (index, questID)
-- ...puis on rend une quête qui n'était pas encore dans le carnet.
talkingTo, dialogQuest = { name = "Thrall", id = 4949 }, { id = 4641, title = "Votre place dans le monde" }
fire("QUEST_COMPLETE")
fire("QUEST_TURNED_IN", 4641, 100, 0)
talkingTo, dialogQuest = nil, nil
runTimers()
fire("PLAYER_LOGOUT")

local book = ForeverCompanionDB.questBook
assert(book and book[870] and book[870].start.npc == "Grunt Zog", "donneur absent du carnet")
assert(book[870].start.npcId == 3139 and book[870].start.x == 52.4, "numéro du PNJ ou coordonnées faux")
assert(book[870].zone == "Les Tarides" and book[870].level == 15, "zone ou niveau du journal absents")
assert(book[870].factions and book[870].factions.Horde, "faction absente du carnet")
assert(book[4641].title == "Votre place dans le monde" and book[4641].finish.npc == "Thrall", "rendu absent du carnet")
assert(book[872] and book[872].title == "Écailles de scorpide", "quête déjà dans le journal absente du carnet")
local times = ForeverCompanionDB.characters[ForeverCompanionDB.lastCharacter].questTimes
assert(times[870].accepted and times[4641].turnedIn, "dates de prise ou de rendu absentes")

-- Quêtes terminées : triées, avec leur nombre.
local doneQ = ForeverCompanionDB.characters[ForeverCompanionDB.lastCharacter].completedQuests
assert(doneQ and doneQ.count == 3, "quêtes terminées absentes")
assert(doneQ.ids[1] == 783 and doneQ.ids[2] == 790 and doneQ.ids[3] == 4641, "quêtes terminées mal triées")

for _, m in ipairs(chat) do print((m:gsub("|c%x%x%x%x%x%x%x%x", ""):gsub("|r", ""))) end

---------------------------------------------------------------------------
-- Écriture au format SavedVariables (imitation du format du jeu)
---------------------------------------------------------------------------

local function quote(s)
  return '"' .. s:gsub("\\", "\\\\"):gsub('"', '\\"'):gsub("\n", "\\n") .. '"'
end

local function serialize(v, indent, out)
  local t = type(v)
  if t == "string" then out[#out + 1] = quote(v)
  elseif t == "number" or t == "boolean" then out[#out + 1] = tostring(v)
  elseif t == "table" then
    out[#out + 1] = "{\n"
    local n = #v
    for i = 1, n do
      out[#out + 1] = indent .. "\t"
      serialize(v[i], indent .. "\t", out)
      out[#out + 1] = ", -- [" .. i .. "]\n"
    end
    local keys = {}
    for k in pairs(v) do
      if not (type(k) == "number" and k >= 1 and k <= n and k % 1 == 0) then table.insert(keys, k) end
    end
    table.sort(keys, function(a, b) return tostring(a) < tostring(b) end)
    for _, k in ipairs(keys) do
      local ks = type(k) == "string" and quote(k) or tostring(k)
      out[#out + 1] = indent .. "\t[" .. ks .. "] = "
      serialize(v[k], indent .. "\t", out)
      out[#out + 1] = ",\n"
    end
    out[#out + 1] = indent .. "}"
  else out[#out + 1] = "nil" end
end

local out = { "\n", "ForeverCompanionDB = " }
serialize(ForeverCompanionDB, "", out)
out[#out + 1] = "\n"
local fh = assert(io.open(outPath, "w"))
fh:write(table.concat(out))
fh:close()
print("Fichier écrit : " .. outPath)
