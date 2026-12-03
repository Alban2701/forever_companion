--[[
  Forever Companion - Collectors.lua

  Ce fichier contient uniquement des fonctions de LECTURE : chacune interroge
  l'API officielle du jeu et renvoie une table Lua simple (chaînes, nombres,
  booléens, sous-tables). Aucune action de jeu n'est déclenchée ici.

  Principe de robustesse :
  - Chaque fonction de l'API est récupérée via api("NomDeFonction") ou
    api("C_Namespace", "Fonction"). Si elle n'existe pas dans le client
    Forever, on obtient nil et on passe à une solution de repli.
  - Chaque appel passe par safe(), qui utilise pcall : une erreur Lua dans
    l'API ne fait jamais planter l'addon, on récupère simplement nil.
  - Forever reprend les "valeurs secrètes" de Midnight : certaines valeurs
    peuvent être opaques (surtout en combat). clean() les remplace par nil.
]]

local _, ns = ...
local C = {}
ns.Collectors = C

---------------------------------------------------------------------------
-- Outils génériques
---------------------------------------------------------------------------

-- Renvoie une fonction de l'API si elle existe, sinon nil.
-- api("GetMoney") ou api("C_Container", "GetContainerNumSlots")
local function api(a, b)
  local root = _G[a]
  if b == nil then
    if type(root) == "function" then return root end
    return nil
  end
  if type(root) == "table" and type(root[b]) == "function" then
    return root[b]
  end
  return nil
end
ns.api = api

-- Neutralise une valeur "secrète" (API Midnight/Forever) : on ne peut pas
-- la lire ni la stocker, on la remplace donc par nil.
local function clean(v)
  local isSecret = _G.issecretvalue
  if type(isSecret) == "function" then
    local ok, secret = pcall(isSecret, v)
    if ok and secret then return nil end
  end
  return v
end

-- Appelle fn(...) dans un pcall et renvoie ses résultats nettoyés.
-- Si fn est nil ou plante, renvoie nil.
local function safe(fn, ...)
  if type(fn) ~= "function" then return nil end
  local results = { pcall(fn, ...) }
  if not results[1] then
    ns.lastError = tostring(results[2])
    return nil
  end
  -- On ne garde que 12 valeurs : largement suffisant pour l'API utilisée.
  for i = 2, 13 do results[i] = clean(results[i]) end
  return unpack(results, 2, 13)
end
ns.safe = safe

-- Extrait l'ID et le nom d'un lien d'objet.
-- Exemple : "|cff1eff00|Hitem:2589::::::::16:::::|h[Étoffe de lin]|h|r"
local function parseItemLink(link)
  if type(link) ~= "string" then return nil, nil end
  local id = tonumber(link:match("item:(%d+)"))
  local name = link:match("|h%[(.-)%]|h")
  return id, name
end
ns.parseItemLink = parseItemLink

local function toBool(v)
  return v == true or v == 1
end

---------------------------------------------------------------------------
-- Identité, or, zone
---------------------------------------------------------------------------

function C.Identity()
  local name, realm = safe(api("UnitName"), "player")
  local raceName, raceFile = safe(api("UnitRace"), "player")
  local className, classFile, classId = safe(api("UnitClass"), "player")
  local faction, factionLocal = safe(api("UnitFactionGroup"), "player")
  local guildName, guildRank = safe(api("GetGuildInfo"), "player")

  local mapId = safe(api("C_Map", "GetBestMapForUnit"), "player")
  local mapName
  if mapId then
    local info = safe(api("C_Map", "GetMapInfo"), mapId)
    if type(info) == "table" then mapName = info.name end
  end

  return {
    name = name,
    realm = realm or safe(api("GetRealmName")),
    level = safe(api("UnitLevel"), "player"),
    race = raceName,
    raceFile = raceFile,
    class = className,
    classFile = classFile,
    classId = classId,
    sex = safe(api("UnitSex"), "player"), -- 1 = inconnu, 2 = masculin, 3 = féminin
    faction = factionLocal or faction,
    guild = guildName and { name = guildName, rank = guildRank } or nil,
    xp = safe(api("UnitXP"), "player"),
    xpMax = safe(api("UnitXPMax"), "player"),
    restedXp = safe(api("GetXPExhaustion")),
    zone = {
      zone = safe(api("GetRealZoneText")) or safe(api("GetZoneText")),
      subZone = safe(api("GetSubZoneText")),
      mapId = mapId,
      mapName = mapName,
    },
  }
end

-- Or possédé, en pièces de cuivre (1 or = 100 argent = 10 000 cuivre).
function C.Money()
  return safe(api("GetMoney")) or 0
end

---------------------------------------------------------------------------
-- Talents (Classic : 3 arbres, points répartis)
---------------------------------------------------------------------------

-- GetTalentTabInfo n'a pas la même signature selon les versions :
--   Classic Era : name, icon, pointsSpent, fileName
--   Versions récentes : id, name, description, icon, pointsSpent, ...
-- On détecte la forme en regardant le type de la première valeur.
local function readTalentTab(tab)
  local r = { safe(api("GetTalentTabInfo"), tab) }
  if r[1] == nil and r[2] == nil then return nil end
  if type(r[1]) == "number" then
    return { id = r[1], name = r[2], points = tonumber(r[5]) or 0 }
  end
  return { name = r[1], points = tonumber(r[3]) or 0 }
end

function C.Talents()
  local result = { trees = {}, unspent = safe(api("UnitCharacterPoints"), "player") }
  local numTabs = safe(api("GetNumTalentTabs")) or 0
  local best
  for tab = 1, numTabs do
    local tree = readTalentTab(tab)
    if tree then
      tree.talents = {}
      local numTalents = safe(api("GetNumTalents"), tab) or 0
      for i = 1, numTalents do
        -- Classic : name, icon, tier, column, rank, maxRank, ...
        local tName, _, tier, column, rank, maxRank = safe(api("GetTalentInfo"), tab, i)
        if tName and (tonumber(rank) or 0) > 0 then
          table.insert(tree.talents, {
            name = tName, tier = tier, column = column, rank = rank, maxRank = maxRank,
          })
        end
      end
      table.insert(result.trees, tree)
      if tree.points > 0 and (not best or tree.points > best.points) then best = tree end
    end
  end
  -- "Spécialisation" au sens Classic : l'arbre qui a le plus de points.
  result.mainTree = best and best.name or nil
  result.distribution = {}
  for i, tree in ipairs(result.trees) do result.distribution[i] = tree.points end
  return result
end

---------------------------------------------------------------------------
-- Équipement porté
---------------------------------------------------------------------------

-- Emplacements d'équipement. Le numéro sert de repli si
-- GetInventorySlotInfo n'existe pas.
local EQUIP_SLOTS = {
  { "HeadSlot", 1 }, { "NeckSlot", 2 }, { "ShoulderSlot", 3 }, { "ShirtSlot", 4 },
  { "ChestSlot", 5 }, { "WaistSlot", 6 }, { "LegsSlot", 7 }, { "FeetSlot", 8 },
  { "WristSlot", 9 }, { "HandsSlot", 10 }, { "Finger0Slot", 11 }, { "Finger1Slot", 12 },
  { "Trinket0Slot", 13 }, { "Trinket1Slot", 14 }, { "BackSlot", 15 },
  { "MainHandSlot", 16 }, { "SecondaryHandSlot", 17 }, { "RangedSlot", 18 },
  { "TabardSlot", 19 },
}

function C.Equipment()
  local items = {}
  for _, def in ipairs(EQUIP_SLOTS) do
    local slotName, fallbackId = def[1], def[2]
    local slotId = safe(api("GetInventorySlotInfo"), slotName) or fallbackId
    local link = safe(api("GetInventoryItemLink"), "player", slotId)
    if link then
      local id, name = parseItemLink(link)
      table.insert(items, {
        slot = slotName,
        slotId = slotId,
        link = link,
        id = id or safe(api("GetInventoryItemID"), "player", slotId),
        name = name,
        quality = safe(api("GetInventoryItemQuality"), "player", slotId),
      })
    end
  end
  return items
end

---------------------------------------------------------------------------
-- Inventaire (sacs 0 à 4)
---------------------------------------------------------------------------

-- Lit un emplacement de sac. Les clients récents utilisent
-- C_Container.GetContainerItemInfo (renvoie une table), les anciens
-- GetContainerItemInfo (renvoie plusieurs valeurs). On gère les deux.
local function readBagSlot(bag, slot)
  local modern = api("C_Container", "GetContainerItemInfo")
  if modern then
    local info = safe(modern, bag, slot)
    if type(info) ~= "table" then return nil end
    return {
      link = info.hyperlink, count = info.stackCount, quality = info.quality,
      id = info.itemID, name = info.itemName,
    }
  end
  local _, count, _, quality, _, _, link, _, _, itemId = safe(api("GetContainerItemInfo"), bag, slot)
  if not link then return nil end
  return { link = link, count = count, quality = quality, id = itemId }
end

function C.Bags()
  local numSlotsFn = api("C_Container", "GetContainerNumSlots") or api("GetContainerNumSlots")
  local lastBag = tonumber(_G.NUM_BAG_SLOTS) or 4
  local bags, byId, order = {}, {}, {}

  for bag = 0, lastBag do
    local numSlots = safe(numSlotsFn, bag) or 0
    local used = 0
    for slot = 1, numSlots do
      local it = readBagSlot(bag, slot)
      if it and it.link then
        used = used + 1
        local id, name = parseItemLink(it.link)
        id = it.id or id
        local key = id or it.link
        -- On regroupe les piles d'un même objet (ex. 3 piles d'herbes).
        local entry = byId[key]
        if not entry then
          entry = { id = id, name = it.name or name, link = it.link, quality = it.quality, count = 0 }
          byId[key] = entry
          table.insert(order, entry)
        end
        entry.count = entry.count + (tonumber(it.count) or 1)
      end
    end
    if numSlots > 0 then
      table.insert(bags, { bag = bag, slots = numSlots, used = used })
    end
  end

  table.sort(order, function(a, b) return (a.name or "") < (b.name or "") end)
  return { bags = bags, items = order }
end

---------------------------------------------------------------------------
-- Compétences et métiers
---------------------------------------------------------------------------

-- En-têtes de la fenêtre "Compétences" qui contiennent les métiers.
-- On utilise les chaînes globales du jeu (localisées) + des valeurs de repli.
local function professionHeaders()
  local set = {}
  for _, h in ipairs({ _G.TRADE_SKILLS, _G.SECONDARY_SKILLS, "Professions", "Secondary Skills",
                       "Métiers", "Compétences secondaires" }) do
    if type(h) == "string" then set[h] = true end
  end
  return set
end

-- Lit la liste des compétences (Classic : GetNumSkillLines / GetSkillLineInfo).
-- Attention : un en-tête replié dans la fenêtre Compétences masque ses lignes.
function C.Skills()
  local profHeaders = professionHeaders()
  local skills, professions = {}, {}
  local header
  local n = safe(api("GetNumSkillLines")) or 0
  for i = 1, n do
    -- name, isHeader, isExpanded, rank, tempPoints, modifier, maxRank, ...
    local name, isHeader, _, rank, _, modifier, maxRank = safe(api("GetSkillLineInfo"), i)
    if name then
      if toBool(isHeader) then
        header = name
      else
        local entry = { name = name, category = header, rank = rank, maxRank = maxRank, modifier = modifier }
        table.insert(skills, entry)
        if header and profHeaders[header] then
          table.insert(professions, { name = name, rank = rank, maxRank = maxRank,
                                      secondary = (header == _G.SECONDARY_SKILLS or header == "Secondary Skills"
                                                   or header == "Compétences secondaires") })
        end
      end
    end
  end
  return skills, professions
end

-- Recettes : l'API ne les donne QUE quand la fenêtre du métier est ouverte
-- (événements TRADE_SKILL_SHOW / TRADE_SKILL_UPDATE). Ouvrez donc une fois
-- la fenêtre Alchimie pour que les recettes soient enregistrées.
-- L'herboristerie n'a pas de recettes.
function C.TradeSkillRecipes()
  local profName, rank, maxRank = safe(api("GetTradeSkillLine"))
  if not profName or profName == "UNKNOWN" then return nil end
  local recipes = {}
  local header
  local n = safe(api("GetNumTradeSkills")) or 0
  for i = 1, n do
    -- name, type ("header", "optimal", "medium", "easy", "trivial"), numAvailable, ...
    local name, kind, numAvailable = safe(api("GetTradeSkillInfo"), i)
    if name then
      if kind == "header" then
        header = name
      else
        local link = safe(api("GetTradeSkillItemLink"), i)
        local id = parseItemLink(link)
        table.insert(recipes, {
          name = name, category = header, difficulty = kind,
          craftable = numAvailable, itemId = id, link = link,
        })
      end
    end
  end
  return profName, { rank = rank, maxRank = maxRank, recipes = recipes }
end

---------------------------------------------------------------------------
-- Journal de quêtes
---------------------------------------------------------------------------

local function questObjectivesLegacy(index)
  local objectives = {}
  local n = safe(api("GetNumQuestLeaderBoards"), index) or 0
  for j = 1, n do
    local text, kind, finished = safe(api("GetQuestLogLeaderBoard"), j, index)
    if text then
      table.insert(objectives, { text = text, type = kind, done = toBool(finished) })
    end
  end
  return objectives
end

-- Méthode Classic : GetQuestLogTitle(i) renvoie
-- title, level, suggestedGroup, isHeader, isCollapsed, isComplete, frequency, questID
-- isComplete vaut 1 (terminée), -1 (échouée) ou nil (en cours).
local function questsLegacy()
  local quests, header = {}, nil
  local numEntries = safe(api("GetNumQuestLogEntries")) or 0
  for i = 1, numEntries do
    local title, level, suggestedGroup, isHeader, _, isComplete, _, questId = safe(api("GetQuestLogTitle"), i)
    if title then
      if toBool(isHeader) then
        header = title
      else
        local state = "inProgress"
        if isComplete == 1 or isComplete == true then state = "complete"
        elseif isComplete == -1 then state = "failed" end
        table.insert(quests, {
          id = questId, title = title, level = level, zone = header,
          group = suggestedGroup, state = state,
          objectives = questObjectivesLegacy(i),
        })
      end
    end
  end
  return quests
end

-- Méthode "moderne" (C_QuestLog), utilisée seulement si l'ancienne API
-- n'existe pas dans le client.
local function questsModern()
  local quests, header = {}, nil
  local n = safe(api("C_QuestLog", "GetNumQuestLogEntries")) or 0
  for i = 1, n do
    local info = safe(api("C_QuestLog", "GetInfo"), i)
    if type(info) == "table" then
      if info.isHeader then
        header = info.title
      elseif info.questID then
        local complete = safe(api("C_QuestLog", "IsComplete"), info.questID)
        local objectives = {}
        local objs = safe(api("C_QuestLog", "GetQuestObjectives"), info.questID)
        if type(objs) == "table" then
          for _, o in ipairs(objs) do
            table.insert(objectives, { text = o.text, type = o.type, done = o.finished and true or false })
          end
        end
        table.insert(quests, {
          id = info.questID, title = info.title, level = info.level, zone = header,
          group = info.suggestedGroup, state = complete and "complete" or "inProgress",
          objectives = objectives,
        })
      end
    end
  end
  return quests
end

function C.Quests()
  if api("GetQuestLogTitle") and api("GetNumQuestLogEntries") then
    return questsLegacy()
  end
  return questsModern()
end

---------------------------------------------------------------------------
-- Quêtes terminées (toutes, depuis la création du personnage)
--
-- Battle.net donne aussi cette liste, mais seulement à partir du niveau 10
-- et après une déconnexion. Le jeu la connaît tout de suite : on la lit ici.
-- Résultat : { count = 123, ids = { 33, 40, 52, ... } } (même forme que
-- la section completedQuests renvoyée par le relais).
---------------------------------------------------------------------------

function C.CompletedQuests()
  local ids = {}
  -- 1) API moderne : renvoie directement un tableau d'ID.
  local list = safe(api("C_QuestLog", "GetAllCompletedQuestIDs"))
  if type(list) == "table" then
    for _, id in ipairs(list) do
      if type(id) == "number" then table.insert(ids, id) end
    end
  else
    -- 2) API Classic : GetQuestsCompleted() renvoie une table
    --    { [questID] = true, ... } (les ID sont les clés, pas les valeurs).
    local set = safe(api("GetQuestsCompleted"))
    if type(set) ~= "table" then return nil end -- aucune des deux API : on garde l'ancien export
    for id, done in pairs(set) do
      if type(id) == "number" and done then table.insert(ids, id) end
    end
  end
  table.sort(ids) -- ordre stable : le fichier ne change que si la liste change
  return { count = #ids, ids = ids }
end

---------------------------------------------------------------------------
-- Carnet de quêtes : lectures utilisées au moment où l'on prend ou rend
-- une quête (les événements sont gérés dans Core.lua).
---------------------------------------------------------------------------

-- Position du joueur : zone, sous-zone, carte et coordonnées en % (comme
-- sur la carte du monde, 0 à 100, une décimale). Les coordonnées sont nil
-- dans les donjons, où le jeu ne les donne pas.
function C.Position()
  local mapId = safe(api("C_Map", "GetBestMapForUnit"), "player")
  local x, y
  if mapId then
    local pos = safe(api("C_Map", "GetPlayerMapPosition"), mapId, "player")
    -- pos est un objet "Vector2D" : sa méthode GetXY renvoie x et y (0 à 1).
    if type(pos) == "table" and type(pos.GetXY) == "function" then
      local ok, px, py = pcall(pos.GetXY, pos)
      if ok and type(px) == "number" and type(py) == "number" and (px > 0 or py > 0) then
        x, y = math.floor(px * 1000 + 0.5) / 10, math.floor(py * 1000 + 0.5) / 10
      end
    end
  end
  return {
    zone = safe(api("GetRealZoneText")) or safe(api("GetZoneText")),
    subZone = safe(api("GetSubZoneText")),
    mapId = mapId, x = x, y = y,
  }
end

-- PNJ (ou objet) avec qui le joueur parle : nom et numéro, tirés du GUID.
-- Un GUID ressemble à "Creature-0-1234-1-56-3139-0000ABCDEF" : le 6e
-- morceau (3139) est le numéro du PNJ, le 1er son genre.
-- Renvoie nil si personne (quête lancée par un objet du sac, par exemple).
function C.Npc(unit)
  local name = safe(api("UnitName"), unit or "npc")
  if not name or name == "" then return nil end
  local guid = safe(api("UnitGUID"), unit or "npc")
  local kind, npcId
  if type(guid) == "string" then
    kind, npcId = guid:match("^(%a+)%-%d+%-%d+%-%d+%-%d+%-(%d+)")
  end
  return { name = name, id = tonumber(npcId), kind = kind }
end

-- Quête affichée dans la fenêtre du PNJ (proposition ou rendu) :
-- son numéro et son titre.
function C.DialogQuest()
  return safe(api("GetQuestID")), safe(api("GetTitleText"))
end
