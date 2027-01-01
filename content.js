const MESSAGE_SELECTOR = '[class*="feedMessage"]';
const HISTORY_ITEM_SELECTOR = '[data-index][class*="scrollItemContainer"]';
const RESOURCE_ICON_SELECTOR = "img.lobbyChatTextIcon";
const LIVE_SCAN_POLL_MS = 500;
const MAX_PLAYERS = 4;
const RESOURCE_NAMES = ["lumber", "brick", "wool", "grain", "ore"];
const RESOURCE_IMAGES = {
  lumber: "assets/lumber.png",
  brick: "assets/brick.png",
  wool: "assets/wool.png",
  grain: "assets/grain.png",
  ore: "assets/ore.png"
};
const PLAYER_COLORS = {
  bronze: "#B87333",
  silver: "#92999E",
  gold: "#B8860B",
  black: "#292929",
  white: "#F5F5F5",
  purple: "#9932CC",
  mysticblue: "#2596D8",
  pink: "#D94F91",
  blue: "#2878D0",
  red: "#D93025",
  green: "#188038",
  orange: "#D56A12",
  yellow: "#9A7900",
  gray: "#666666",
  grey: "#666666",
  teal: "#168C8C",
  cyan: "#008FA8",
  brown: "#7A4A21"
};
const RESOURCE_BY_CARD_ENUM = {
  1: "lumber",
  2: "brick",
  3: "wool",
  4: "grain",
  5: "ore"
};
const RESOURCE_PATTERN = `(${RESOURCE_NAMES.join("|")})`;
const BUILD_COSTS = {
  road: { lumber: 1, brick: 1 },
  settlement: { wool: 1, brick: 1, lumber: 1, grain: 1 },
  city: { grain: 2, ore: 3 },
  developmentCard: { grain: 1, wool: 1, ore: 1 }
};

const players = new Map();
const resourcePoolTotals = Object.fromEntries(RESOURCE_NAMES.map((resource) => [resource, 0]));
const inventoryVersions = new Map();
const robChanceCache = new WeakMap();
const robberyHistory = [];
const chatHistory = new Map();
let processedMessages = new WeakMap();
let scanTimer;
let mismatchRecoveryTimer;
let panelHost;
let panelRoot;
let panelStatus;
let showRobChances = false;
let renderedPlayerOrder = [];
let liveCursor;
let lastRobberMoverName;
let liveIndex;
let knownHistoryMessages;
let isCatchingUp = false;
let isRecovering = false;
let recoveryAttempted = false;
let lastObservedHref;
let urlRevision = 0;
let suppressedUrlRevision = -1;
let catchUpPromise;
let hasRolledDice = false;
let freeRoadBuilder;
let freeRoadsRemaining = 0;
let initialCatchUpStarted = false;
let nextInitialCatchUpAttempt = 0;

function getResourceName(image) {
  const identifier = `${image.alt} ${image.src}`.toLowerCase();
  return RESOURCE_NAMES.find((name) =>
    new RegExp(`(?:^|[^a-z])${name}(?:[^a-z]|$)`).test(identifier)
  );
}

function getMessageData(messageElement) {
  const parts = [];
  const resources = [];

  function visit(node) {
    if (node.nodeType === Node.TEXT_NODE) {
      parts.push(node.nodeValue);
      return;
    }

    if (node instanceof HTMLImageElement && node.matches(RESOURCE_ICON_SELECTOR)) {
      const resource = getResourceName(node);
      if (resource) {
        resources.push(resource);
        parts.push(` ${resource} `);
      }
      return;
    }

    for (const child of node.childNodes) {
      visit(child);
    }
  }

  visit(messageElement);
  return {
    text: parts.join("").replace(/\s+/g, " ").trim(),
    resources
  };
}

function getPlayerKey(name) {
  return name.trim().replace(/[.!?]+$/, "").toLocaleLowerCase();
}

function getNameDistance(left, right) {
  const leftName = getPlayerKey(left);
  const rightName = getPlayerKey(right);
  let previous = Array.from({ length: rightName.length + 1 }, (_, index) => index);

  for (let leftIndex = 1; leftIndex <= leftName.length; leftIndex += 1) {
    const current = [leftIndex];
    for (let rightIndex = 1; rightIndex <= rightName.length; rightIndex += 1) {
      current[rightIndex] = Math.min(
        current[rightIndex - 1] + 1,
        previous[rightIndex] + 1,
        previous[rightIndex - 1]
          + (leftName[leftIndex - 1] === rightName[rightIndex - 1] ? 0 : 1)
      );
    }
    previous = current;
  }

  return previous[rightName.length];
}

function findClosestName(name, candidates) {
  let closestName;
  let closestDistance = Infinity;
  for (const candidate of candidates) {
    const distance = getNameDistance(name, candidate);
    if (distance < closestDistance) {
      closestName = candidate;
      closestDistance = distance;
    }
  }
  return closestName === undefined
    ? undefined
    : { name: closestName, distance: closestDistance };
}

function resolvePlayerName(name, gameNames = getGamePlayerNames()) {
  const displayName = name.trim().replace(/[.!?]+$/, "");
  if (!displayName) {
    return "";
  }

  const exactMatch = gameNames.find(
    (gameName) => getPlayerKey(gameName) === getPlayerKey(displayName)
  );
  if (exactMatch) {
    return exactMatch;
  }

  if (gameNames.length === MAX_PLAYERS || players.size >= MAX_PLAYERS) {
    const candidates = gameNames.length > 0
      ? gameNames
      : Array.from(players.values(), (player) => player.name);
    const closest = findClosestName(displayName, candidates);
    if (closest) {
      return closest.name;
    }
  }

  return displayName;
}

function getClosestPlayerEntry(name, predicate = () => true) {
  let closestEntry;
  let closestDistance = Infinity;
  for (const entry of players.entries()) {
    if (!predicate(entry[1])) {
      continue;
    }
    const distance = getNameDistance(name, entry[1].name);
    if (distance < closestDistance) {
      closestEntry = entry;
      closestDistance = distance;
    }
  }
  return closestEntry;
}

function renamePlayer(oldKey, name) {
  const player = players.get(oldKey);
  const newKey = getPlayerKey(name);
  if (!player || players.has(newKey)) {
    return players.get(newKey);
  }

  players.delete(oldKey);
  player.name = name;
  players.set(newKey, player);

  if (inventoryVersions.has(oldKey)) {
    inventoryVersions.set(newKey, inventoryVersions.get(oldKey));
    inventoryVersions.delete(oldKey);
  }
  for (const robbery of robberyHistory) {
    if (robbery.thiefKey === oldKey) {
      robbery.thiefKey = newKey;
    }
    if (robbery.victimKey === oldKey) {
      robbery.victimKey = newKey;
    }
  }
  return player;
}

function getOrCreatePlayer(name) {
  const rawName = name.trim().replace(/[.!?]+$/, "");
  const gameNames = getGamePlayerNames();
  const displayName = resolvePlayerName(rawName, gameNames);
  if (!displayName) {
    return undefined;
  }

  const key = getPlayerKey(displayName);
  let player = players.get(key);
  if (player) {
    return player;
  }

  const closestEntry = getClosestPlayerEntry(displayName);
  const closestAliasEntry = gameNames.length === MAX_PLAYERS
    ? getClosestPlayerEntry(displayName, (candidate) =>
      !gameNames.some((gameName) => getPlayerKey(gameName) === getPlayerKey(candidate.name))
    )
    : undefined;
  const rosterHasName = gameNames.some(
    (gameName) => getPlayerKey(gameName) === key
  );
  if (closestAliasEntry) {
    const maxLength = Math.max(displayName.length, closestAliasEntry[1].name.length);
    const aliasDistanceLimit = Math.max(1, Math.floor(maxLength * 0.25));
    if (getNameDistance(displayName, closestAliasEntry[1].name) <= aliasDistanceLimit) {
      return renamePlayer(closestAliasEntry[0], displayName);
    }
  }

  if (players.size >= MAX_PLAYERS) {
    if (closestEntry && rosterHasName) {
      const closestAlias = closestAliasEntry || closestEntry;
      return renamePlayer(closestAlias[0], displayName);
    }
    return closestEntry && closestEntry[1];
  }

  player = {
    name: displayName,
    resources: Object.fromEntries(
      RESOURCE_NAMES.map((item) => [item, { min: 0, max: 0 }])
    ),
    total: { min: 0, max: 0 }
  };
  players.set(key, player);
  return player;
}

function updatePlayer(name, resource, amount, affectsPool = true) {
  const player = getOrCreatePlayer(name);
  if (!player) {
    return;
  }

  const range = player.resources[resource];
  range.min = Math.max(0, range.min + amount);
  range.max = Math.max(range.min, range.max + amount);
  player.total.min = Math.max(0, player.total.min + amount);
  player.total.max = Math.max(player.total.min, player.total.max + amount);
  const key = getPlayerKey(player.name);
  inventoryVersions.set(key, (inventoryVersions.get(key) || 0) + 1);
  if (affectsPool) {
    resourcePoolTotals[resource] = Math.max(0, resourcePoolTotals[resource] + amount);
  }
}

function getGuaranteedResourceCount(player, resource) {
  return player.gameResources
    ? player.gameResources[resource]
    : player.resources[resource].min;
}

function getPossibleResourceCount(player, resource) {
  if (player.gameResources) {
    return player.gameResources[resource];
  }

  const guaranteedTotal = RESOURCE_NAMES.reduce(
    (sum, item) => sum + player.resources[item].min,
    0
  );
  const inferredUnknown = Math.max(0, player.total.min - guaranteedTotal);
  const unknownCount = getUnknownCardCount(player);
  const additionalUnknown = Math.max(0, unknownCount - inferredUnknown);
  const otherGuaranteed = guaranteedTotal - player.resources[resource].min;
  const totalUpperBound = getTrackedTotal(player) - otherGuaranteed;
  return Math.min(
    totalUpperBound,
    player.resources[resource].max + additionalUnknown
  );
}

function getUnknownCardCount(player) {
  const guaranteedTotal = RESOURCE_NAMES.reduce(
    (sum, resource) => sum + getGuaranteedResourceCount(player, resource),
    0
  );
  const inferredUnknown = Math.max(0, player.total.min - guaranteedTotal);
  const missingFromVisibleTotal = player.gameTotal === undefined
    ? 0
    : Math.max(0, player.gameTotal - guaranteedTotal);
  return Math.max(inferredUnknown, missingFromVisibleTotal);
}

function getTrackedTotal(player) {
  const guaranteedTotal = RESOURCE_NAMES.reduce(
    (sum, resource) => sum + getGuaranteedResourceCount(player, resource),
    0
  );
  return guaranteedTotal + getUnknownCardCount(player);
}

function getAverageProbabilitiesAcrossHands(minCounts, maxCounts, minimumTotal, maximumTotal) {
  if (minCounts.length === 0
    || minCounts.length !== maxCounts.length
    || !Number.isInteger(minimumTotal)
    || !Number.isInteger(maximumTotal)
    || minimumTotal < 0
    || maximumTotal < minimumTotal
    || minCounts.some((count, index) =>
      !Number.isInteger(count)
      || !Number.isInteger(maxCounts[index])
      || count < 0
      || maxCounts[index] < count
    )) {
    return undefined;
  }

  const probabilitySums = Array(minCounts.length).fill(0);
  let possibleHandCount = 0;
  let emptyHandExists = false;
  const memo = new Map();
  function countHands(resourceIndex, remaining) {
    if (resourceIndex === minCounts.length) {
      return {
        count: remaining === 0 ? 1 : 0,
        sums: Array(minCounts.length).fill(0)
      };
    }

    const key = `${resourceIndex}:${remaining}`;
    if (memo.has(key)) {
      return memo.get(key);
    }

    const result = {
      count: 0,
      sums: Array(minCounts.length).fill(0)
    };
    const lastCount = Math.min(maxCounts[resourceIndex], remaining);
    for (let count = minCounts[resourceIndex]; count <= lastCount; count += 1) {
      const next = countHands(resourceIndex + 1, remaining - count);
      result.count += next.count;
      for (let index = 0; index < minCounts.length; index += 1) {
        result.sums[index] += next.sums[index];
      }
      result.sums[resourceIndex] += count * next.count;
    }
    memo.set(key, result);
    return result;
  }

  for (let total = minimumTotal; total <= maximumTotal; total += 1) {
    const hands = countHands(0, total);
    if (hands.count === 0) {
      continue;
    }
    if (total === 0) {
      emptyHandExists = true;
      continue;
    }

    possibleHandCount += hands.count;
    for (let index = 0; index < minCounts.length; index += 1) {
      probabilitySums[index] += hands.sums[index] / total;
    }
  }

  if (possibleHandCount === 0) {
    return emptyHandExists
      ? { probabilities: minCounts.map(() => 0), possibleHandCount: 1 }
      : undefined;
  }

  return {
    probabilities: probabilitySums.map((sum) => sum / possibleHandCount),
    possibleHandCount
  };
}

function getRobChanceDistribution(player) {
  if (player.gameResources) {
    const counts = RESOURCE_NAMES.map((resource) => player.gameResources[resource]);
    const signature = `exact:${counts.join(",")}`;
    const cached = robChanceCache.get(player);
    if (cached && cached.signature === signature) {
      return cached.distribution;
    }

    const total = counts.reduce((sum, count) => sum + count, 0);
    const distribution = {
      probabilities: total === 0
        ? counts.map(() => 0)
        : counts.map((count) => count / total),
      possibleHandCount: 1,
      exact: true
    };
    robChanceCache.set(player, { signature, distribution });
    return distribution;
  }

  const minCounts = RESOURCE_NAMES.map((resource) =>
    getGuaranteedResourceCount(player, resource)
  );
  const maxCounts = RESOURCE_NAMES.map((resource, index) =>
    Math.max(minCounts[index], getPossibleResourceCount(player, resource))
  );
  const minimumTotal = player.gameTotal === undefined
    ? Math.max(
      player.total.min,
      minCounts.reduce((sum, count) => sum + count, 0)
    )
    : player.gameTotal;
  const maximumTotal = player.gameTotal === undefined
    ? Math.min(
      player.total.max,
      maxCounts.reduce((sum, count) => sum + count, 0)
    )
    : player.gameTotal;
  const signature = `inferred:${JSON.stringify([
    minCounts,
    maxCounts,
    minimumTotal,
    maximumTotal
  ])}`;
  const cached = robChanceCache.get(player);
  if (cached && cached.signature === signature) {
    return cached.distribution;
  }

  const distribution = getAverageProbabilitiesAcrossHands(
    minCounts,
    maxCounts,
    minimumTotal,
    maximumTotal
  );
  if (!distribution) {
    robChanceCache.set(player, { signature, distribution: undefined });
    return undefined;
  }

  const result = {
    ...distribution,
    exact: minCounts.every((count, index) => count === maxCounts[index])
      && minimumTotal === maximumTotal
  };
  robChanceCache.set(player, { signature, distribution: result });
  return result;
}

function getRoundedRobChanceTenths(probabilities) {
  const probabilityTotal = probabilities.reduce((sum, probability) => sum + probability, 0);
  if (probabilityTotal === 0) {
    return probabilities.map(() => 0);
  }

  const exactTenths = probabilities.map(
    (probability) => probability / probabilityTotal * 1000
  );
  const tenths = exactTenths.map(Math.floor);
  let remainingTenths = 1000 - tenths.reduce((sum, value) => sum + value, 0);
  const order = exactTenths
    .map((value, index) => ({ index, fraction: value - tenths[index] }))
    .sort((left, right) => right.fraction - left.fraction);
  for (let index = 0; index < remainingTenths; index += 1) {
    tenths[order[index % order.length].index] += 1;
  }
  return tenths;
}

function getGameResourceTotals() {
  const totals = new Map();
  for (const playerInfo of document.querySelectorAll('[class*="playerInformation"]')) {
    const nameElement = playerInfo.querySelector(
      '[class*="usernameLarge"], [class*="username-"]'
    );
    const resourceCard = playerInfo.querySelector('[data-resource-card="true"]');
    const countElement = resourceCard && resourceCard.querySelector('div[class^="count-"]');
    if (!nameElement || !countElement) {
      continue;
    }

    const count = Number(countElement.textContent.trim());
    if (Number.isInteger(count) && count >= 0) {
      totals.set(getPlayerKey(nameElement.textContent), count);
    }
  }
  return totals;
}

function getLocalPlayerName() {
  for (const playerInfo of document.querySelectorAll('[class*="playerInformation"]')) {
    const nameElement = playerInfo.querySelector('[class*="usernameLarge"]');
    const name = nameElement && nameElement.textContent.trim();
    if (name) {
      return name;
    }
  }
  return undefined;
}

function getGamePlayerResourceInventories() {
  const inventories = new Map();
  const inventory = document.getElementById("player-card-inventory");
  const playerName = getLocalPlayerName();
  if (!inventory || !playerName) {
    return inventories;
  }

  const resources = Object.fromEntries(
    RESOURCE_NAMES.map((resource) => [resource, 0])
  );
  for (const card of inventory.querySelectorAll("[data-card-enum]")) {
    const resource = RESOURCE_BY_CARD_ENUM[card.getAttribute("data-card-enum")];
    if (resource) {
      resources[resource] += 1;
    }
  }

  inventories.set(getPlayerKey(playerName), resources);
  return inventories;
}

function getPlayerNameColor(playerInfo) {
  const avatarImage = playerInfo.querySelector('img[alt="Player avatar"]');
  let colorContainer = avatarImage && avatarImage.parentElement;
  while (colorContainer && colorContainer !== playerInfo) {
    for (const className of colorContainer.classList) {
      const colorName = className.split("-")[0].toLocaleLowerCase();
      if (Object.prototype.hasOwnProperty.call(PLAYER_COLORS, colorName)) {
        return PLAYER_COLORS[colorName];
      }
    }
    colorContainer = colorContainer.parentElement;
  }
  return undefined;
}

function getGamePlayerColors() {
  const colors = new Map();
  const gameNames = getGamePlayerNames();
  for (const playerInfo of document.querySelectorAll('[class*="playerInformation"]')) {
    const nameElement = playerInfo.querySelector(
      '[class*="usernameLarge"], [class*="username-"]'
    );
    if (!nameElement) {
      continue;
    }

    const color = getPlayerNameColor(playerInfo);
    if (color) {
      colors.set(getPlayerKey(nameElement.textContent), color);
    }
  }

  for (const [key, player] of players) {
    if (colors.has(key)) {
      continue;
    }
    const closest = findClosestName(player.name, gameNames);
    const color = closest && colors.get(getPlayerKey(closest.name));
    if (color) {
      colors.set(key, color);
    }
  }

  return colors;
}

function setPlayerColor(element, color) {
  element.style.color = color || "";
  element.style.textShadow = color === PLAYER_COLORS.white
    ? "-1px 0 #536576, 1px 0 #536576, 0 -1px #536576, 0 1px #536576"
    : "";
}

function updatePlayerNameColors() {
  if (!panelRoot) {
    return;
  }

  const colors = getGamePlayerColors();
  for (const nameCell of panelRoot.querySelectorAll("tbody th[data-player]")) {
    setPlayerColor(nameCell, colors.get(nameCell.dataset.player));
  }
  for (const value of panelRoot.querySelectorAll(".resource-count")) {
    setPlayerColor(value, colors.get(value.dataset.player));
  }
}

function getGamePlayerNames() {
  const names = [];
  const seen = new Set();
  for (const playerInfo of document.querySelectorAll('[class*="playerInformation"]')) {
    const nameElement = playerInfo.querySelector(
      '[class*="usernameLarge"], [class*="username-"]'
    );
    if (!nameElement) {
      continue;
    }

    const name = nameElement.textContent.trim();
    const key = getPlayerKey(name);
    if (key && !seen.has(key) && names.length < MAX_PLAYERS) {
      seen.add(key);
      names.push(name);
    }
  }
  return names;
}

function getGamePlayerOrder() {
  const order = new Map();
  for (const name of getGamePlayerNames()) {
    order.set(getPlayerKey(name), order.size);
  }
  return order;
}

function getOrderedPlayerEntries() {
  const order = getGamePlayerOrder();
  return Array.from(players.entries()).sort((left, right) => {
    const leftOrder = order.get(left[0]);
    const rightOrder = order.get(right[0]);
    if (leftOrder === undefined && rightOrder === undefined) {
      return 0;
    }
    if (leftOrder === undefined) {
      return 1;
    }
    if (rightOrder === undefined) {
      return -1;
    }
    return leftOrder - rightOrder;
  });
}

function hasPlayerOrderChanged() {
  if (!panelRoot) {
    return false;
  }

  const order = getOrderedPlayerEntries().map(([key]) => key);
  return order.length !== renderedPlayerOrder.length
    || order.some((key, index) => key !== renderedPlayerOrder[index]);
}

function updateTotalValidation() {
  if (!panelRoot) {
    return;
  }

  const gameTotals = getGameResourceTotals();
  const gameInventories = getGamePlayerResourceInventories();
  const robChanceDistributions = new Map();
  for (const [key, player] of players) {
    player.gameTotal = gameTotals.get(key);
    player.gameResources = gameInventories.get(key);
  }
  propagateInventoryConstraints();
  if (showRobChances) {
    for (const [key, player] of players) {
      robChanceDistributions.set(key, getRobChanceDistribution(player));
    }
  }
  for (const value of panelRoot.querySelectorAll(".resource-count")) {
    const player = players.get(value.dataset.player);
    if (player && player.resources[value.dataset.resource]) {
      value.textContent = String(
        getGuaranteedResourceCount(player, value.dataset.resource)
      );
      value.title = player.gameResources
        ? "Exact count from the game inventory"
        : "Guaranteed count";
    }
  }
  for (const chance of panelRoot.querySelectorAll(".rob-chance")) {
    chance.hidden = !showRobChances;
    if (!showRobChances) {
      continue;
    }

    const distribution = robChanceDistributions.get(chance.dataset.player);
    if (!distribution) {
      chance.textContent = "N/A";
      chance.title = "Chance unavailable because the tracked hand bounds conflict";
      chance.setAttribute("aria-label", chance.title);
      continue;
    }

    const tenths = getRoundedRobChanceTenths(distribution.probabilities);
    const resourceIndex = RESOURCE_NAMES.indexOf(chance.dataset.resource);
    chance.textContent = `${(tenths[resourceIndex] / 10).toFixed(1)}%`;
    chance.title = distribution.exact
      ? "Chance from exact card counts"
      : `Average across ${distribution.possibleHandCount} feasible hand(s), weighted equally`;
    chance.setAttribute(
      "aria-label",
      `${chance.textContent} chance of stealing ${chance.dataset.resource} from this player`
    );
  }
  for (const indicator of panelRoot.querySelectorAll(".resource-uncertainty")) {
    const player = players.get(indicator.dataset.player);
    if (player) {
      const resource = indicator.dataset.resource;
      const possible = getPossibleResourceCount(player, resource);
      const guaranteed = getGuaranteedResourceCount(player, resource);
      indicator.hidden = possible <= guaranteed;
      indicator.title = `Could have up to ${possible} ${resource}; see Unknown column`;
    }
  }
  for (const count of panelRoot.querySelectorAll(".unknown-count")) {
    const player = players.get(count.dataset.player);
    if (player) {
      const unknownCount = getUnknownCardCount(player);
      count.textContent = String(unknownCount);
      count.hidden = unknownCount > 0;
    }
  }
  for (const details of panelRoot.querySelectorAll(".unknown-details")) {
    const player = players.get(details.dataset.player);
    if (!player) {
      continue;
    }
    const unknownCount = getUnknownCardCount(player);
    details.hidden = unknownCount === 0;
    details.querySelector("summary").textContent = `${unknownCount} ?`;
    const possibilities = details.querySelector(".unknown-possibilities");
    possibilities.replaceChildren();
    for (const resource of RESOURCE_NAMES) {
      const possible = getPossibleResourceCount(player, resource);
      const guaranteed = getGuaranteedResourceCount(player, resource);
      if (possible <= guaranteed) {
        continue;
      }
      const icon = document.createElement("img");
      icon.src = chrome.runtime.getURL(RESOURCE_IMAGES[resource]);
      icon.alt = resource;
      icon.title = resource;
      possibilities.append(icon);
    }
  }

  const mismatchedPlayers = new Set();
  for (const cell of panelRoot.querySelectorAll("td.total")) {
    const player = players.get(cell.dataset.player);
    const gameTotal = gameTotals.get(cell.dataset.player);
    if (player) {
      const trackedTotal = getTrackedTotal(player);
      cell.textContent = String(trackedTotal);
      const mismatched = gameTotal !== undefined && trackedTotal !== gameTotal;
      if (mismatched) {
        mismatchedPlayers.add(cell.dataset.player);
      }
      cell.classList.toggle("mismatch", mismatched);
      cell.title = mismatched
        ? `Tracker counts ${trackedTotal}; game shows ${gameTotal}`
        : "Tracker total, including unknown cards";
      continue;
    }
    cell.classList.remove("mismatch");
    cell.title = "";
  }

  if (mismatchedPlayers.size === 0) {
    clearTimeout(mismatchRecoveryTimer);
    mismatchRecoveryTimer = undefined;
    recoveryAttempted = false;
  } else if (!isCatchingUp && !isRecovering && !recoveryAttempted && !mismatchRecoveryTimer) {
    mismatchRecoveryTimer = setTimeout(() => {
      mismatchRecoveryTimer = undefined;
      if (getMismatchedPlayerKeys().size > 0) {
        recoveryAttempted = true;
        recheckChatHistory();
      }
    }, 1200);
  }
}

function getMismatchedPlayerKeys() {
  const gameTotals = getGameResourceTotals();
  const mismatchedPlayers = new Set();
  for (const [key, player] of players) {
    const gameTotal = gameTotals.get(key);
    if (gameTotal !== undefined && getTrackedTotal(player) !== gameTotal) {
      mismatchedPlayers.add(key);
    }
  }
  return mismatchedPlayers;
}

function updateResourcePoolTotals() {
  if (!panelRoot) {
    return;
  }

  for (const counter of panelRoot.querySelectorAll(".resource-pool-total")) {
    const resource = counter.dataset.resource;
    const total = resourcePoolTotals[resource];
    counter.textContent = String(total);
    const heading = counter.closest("th");
    heading.title = `${total} ${resource} held across tracked players`;
    heading.setAttribute("aria-label", `${resource}: ${total} held across tracked players`);
  }
}

function intersectRange(target, constraint) {
  const min = Math.max(target.min, constraint.min);
  const max = Math.min(target.max, constraint.max);
  if (min > max) {
    return false;
  }

  const changed = min !== target.min || max !== target.max;
  target.min = min;
  target.max = max;
  return changed;
}

function getRobberyOutcome(robbery, resource) {
  const victim = {};
  const thief = {};
  for (const item of RESOURCE_NAMES) {
    const victimBefore = robbery.victimBefore[item];
    const thiefBefore = robbery.thiefBefore[item];
    victim[item] = item === resource
      ? { min: Math.max(0, victimBefore.min - 1), max: Math.max(0, victimBefore.max - 1) }
      : { ...victimBefore };
    thief[item] = item === resource
      ? { min: thiefBefore.min + 1, max: thiefBefore.max + 1 }
      : { ...thiefBefore };
  }
  return { victim, thief };
}

function areResourcePoolTotalsConsistent() {
  const playerList = Array.from(players.values());
  if (playerList.length === 0 || playerList.some((player) => player.gameTotal === undefined)) {
    return false;
  }

  const gameTotal = playerList.reduce((sum, player) => sum + player.gameTotal, 0);
  const poolTotal = RESOURCE_NAMES.reduce(
    (sum, resource) => sum + resourcePoolTotals[resource],
    0
  );
  return gameTotal === poolTotal;
}

function propagateInventoryConstraints() {
  const useResourcePoolTotals = areResourcePoolTotalsConsistent();
  let anyChanged = false;
  let changed;
  do {
    changed = false;
    for (const player of players.values()) {
      const total = player.gameTotal === undefined
        ? player.total
        : { min: player.gameTotal, max: player.gameTotal };
      for (const resource of RESOURCE_NAMES) {
        const range = player.resources[resource];
        const otherResources = RESOURCE_NAMES.filter((item) => item !== resource);
        const otherMin = otherResources.reduce(
          (sum, item) => sum + player.resources[item].min,
          0
        );
        const otherMax = otherResources.reduce(
          (sum, item) => sum + player.resources[item].max,
          0
        );
        const narrowed = {
          min: Math.max(range.min, total.min - otherMax, 0),
          max: Math.min(range.max, total.max - otherMin)
        };
        if (narrowed.min <= narrowed.max && intersectRange(range, narrowed)) {
          changed = true;
          anyChanged = true;
        }
      }
    }

    if (useResourcePoolTotals) {
      const playerList = Array.from(players.values());
      for (const resource of RESOURCE_NAMES) {
        const poolTotal = resourcePoolTotals[resource];
        const totalMin = playerList.reduce(
          (sum, player) => sum + player.resources[resource].min,
          0
        );
        const totalMax = playerList.reduce(
          (sum, player) => sum + player.resources[resource].max,
          0
        );
        for (const player of playerList) {
          const range = player.resources[resource];
          const otherMin = totalMin - range.min;
          const otherMax = totalMax - range.max;
          const narrowed = {
            min: Math.max(range.min, poolTotal - otherMax, 0),
            max: Math.min(range.max, poolTotal - otherMin)
          };
          if (narrowed.min <= narrowed.max && intersectRange(range, narrowed)) {
            changed = true;
            anyChanged = true;
          }
        }
      }
    }

    for (const robbery of robberyHistory) {
      if (robbery.resolved
        || inventoryVersions.get(robbery.thiefKey) !== robbery.thiefVersion
        || inventoryVersions.get(robbery.victimKey) !== robbery.victimVersion) {
        continue;
      }

      const victim = players.get(robbery.victimKey);
      const thief = players.get(robbery.thiefKey);
      if (!victim || !thief
        || victim.gameTotal === undefined
        || thief.gameTotal === undefined) {
        continue;
      }

      const outcomes = robbery.candidates
        .map((resource) => ({ resource, ...getRobberyOutcome(robbery, resource) }))
        .filter(({ victim: victimOutcome, thief: thiefOutcome }) =>
          RESOURCE_NAMES.every((resource) =>
            victimOutcome[resource].max >= victim.resources[resource].min
            && victimOutcome[resource].min <= victim.resources[resource].max
            && thiefOutcome[resource].max >= thief.resources[resource].min
            && thiefOutcome[resource].min <= thief.resources[resource].max
          )
        );
      robbery.candidates = outcomes.map(({ resource }) => resource);
      if (outcomes.length !== 1) {
        continue;
      }

      const outcome = outcomes[0];
      for (const resource of RESOURCE_NAMES) {
        intersectRange(victim.resources[resource], outcome.victim[resource]);
        intersectRange(thief.resources[resource], outcome.thief[resource]);
      }
      robbery.resolved = outcome.resource;
      changed = true;
      anyChanged = true;
    }
  } while (changed);

  return anyChanged;
}

function applyRobbery(thiefName, victimName) {
  const thief = getOrCreatePlayer(thiefName);
  const victim = getOrCreatePlayer(victimName);
  if (!thief || !victim || getPlayerKey(thief.name) === getPlayerKey(victim.name)) {
    return;
  }

  const victimBefore = Object.fromEntries(
    RESOURCE_NAMES.map((resource) => [resource, { ...victim.resources[resource] }])
  );
  const thiefBefore = Object.fromEntries(
    RESOURCE_NAMES.map((resource) => [resource, { ...thief.resources[resource] }])
  );
  const candidates = RESOURCE_NAMES.filter((resource) => victimBefore[resource].max > 0);
  if (candidates.length === 0) {
    candidates.push(...RESOURCE_NAMES);
  }

  for (const resource of RESOURCE_NAMES) {
    const victimRange = victim.resources[resource];
    if (victimRange.max > 0) {
      victimRange.min = Math.max(0, victimRange.min - 1);
    }
    if (candidates.includes(resource)) {
      thief.resources[resource].max += 1;
    }
  }

  victim.total.min = Math.max(0, victim.total.min - 1);
  victim.total.max = Math.max(victim.total.min, victim.total.max - 1);
  thief.total.min += 1;
  thief.total.max += 1;
  const victimKey = getPlayerKey(victim.name);
  const thiefKey = getPlayerKey(thief.name);
  inventoryVersions.set(victimKey, (inventoryVersions.get(victimKey) || 0) + 1);
  inventoryVersions.set(thiefKey, (inventoryVersions.get(thiefKey) || 0) + 1);
  robberyHistory.push({
    thiefKey,
    victimKey,
    thiefBefore,
    victimBefore,
    candidates,
    thiefVersion: inventoryVersions.get(thiefKey),
    victimVersion: inventoryVersions.get(victimKey),
    resolved: undefined
  });
  propagateInventoryConstraints();
}

function spendResources(name, cost) {
  for (const [resource, amount] of Object.entries(cost)) {
    updatePlayer(name, resource, -amount);
  }
}

function getResourceNames(text) {
  const matches = text.match(new RegExp(`\\b(?:${RESOURCE_NAMES.join("|")})\\b`, "gi")) || [];
  return matches.map((resource) => resource.toLowerCase());
}

function applyTradeOffer(playerName, offeredText) {
  const player = getOrCreatePlayer(playerName);
  if (!player) {
    return;
  }

  const offeredCounts = Object.fromEntries(
    RESOURCE_NAMES.map((resource) => [resource, 0])
  );
  for (const resource of getResourceNames(offeredText)) {
    offeredCounts[resource] += 1;
  }

  for (const [resource, count] of Object.entries(offeredCounts)) {
    if (count === 0) {
      continue;
    }

    const range = player.resources[resource];
    range.min = Math.max(range.min, count);
    range.max = Math.max(range.max, range.min);
  }
}

function applyMonopoly(thiefName, resource, amount) {
  const thief = getOrCreatePlayer(thiefName);
  if (!thief) {
    return;
  }
  const thiefKey = getPlayerKey(thief.name);
  for (const [key, player] of players) {
    if (key === thiefKey) {
      continue;
    }

    const range = player.resources[resource];
    player.total.min = Math.max(0, player.total.min - range.max);
    player.total.max = Math.max(player.total.min, player.total.max - range.min);
    range.min = 0;
    range.max = 0;
    inventoryVersions.set(key, (inventoryVersions.get(key) || 0) + 1);
  }
  updatePlayer(thief.name, resource, amount, false);
}

function renderInventory() {
  if (!panelRoot) {
    return;
  }

  updateResourcePoolTotals();
  const body = panelRoot.querySelector("tbody");
  const entries = getOrderedPlayerEntries();
  const playerColors = getGamePlayerColors();
  renderedPlayerOrder = entries.map(([key]) => key);
  if (entries.length === 0) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = RESOURCE_NAMES.length + 3;
    cell.className = "empty";
    cell.textContent = "Waiting for resource events in chat...";
    row.append(cell);
    body.replaceChildren(row);
    updateTotalValidation();
    return;
  }

  body.replaceChildren(...entries.map(([key, player]) => {
    const row = document.createElement("tr");
    const nameCell = document.createElement("th");
    nameCell.scope = "row";
    nameCell.dataset.player = key;
    setPlayerColor(nameCell, playerColors.get(key));
    nameCell.textContent = player.name;
    row.append(nameCell);

    for (const resource of RESOURCE_NAMES) {
      const cell = document.createElement("td");
      const values = document.createElement("div");
      values.className = "resource-values";

      const value = document.createElement("span");
      value.className = "resource-count";
      value.dataset.player = key;
      value.dataset.resource = resource;
      value.textContent = String(player.resources[resource].min);
      setPlayerColor(value, playerColors.get(key));

      const uncertainty = document.createElement("small");
      uncertainty.className = "resource-uncertainty";
      uncertainty.dataset.player = key;
      uncertainty.dataset.resource = resource;
      uncertainty.textContent = "*";
      uncertainty.hidden = player.resources[resource].max <= player.resources[resource].min;
      uncertainty.title = `Could have more ${resource}; see Unknown column`;
      uncertainty.setAttribute("aria-label", `May have more ${resource}; see Unknown column`);

      const robChance = document.createElement("small");
      robChance.className = "rob-chance";
      robChance.dataset.player = key;
      robChance.dataset.resource = resource;
      robChance.textContent = "0.0%";
      robChance.hidden = !showRobChances;

      values.append(value, uncertainty);
      cell.append(values, robChance);
      row.append(cell);
    }

    const unknownCell = document.createElement("td");
    const unknownCount = document.createElement("span");
    unknownCount.className = "unknown-count";
    unknownCount.dataset.player = key;
    const playerUnknownCount = getUnknownCardCount(player);
    unknownCount.textContent = String(playerUnknownCount);
    unknownCount.hidden = playerUnknownCount > 0;
    const unknownDetails = document.createElement("details");
    unknownDetails.className = "unknown-details";
    unknownDetails.dataset.player = key;
    unknownDetails.hidden = playerUnknownCount === 0;
    const unknownSummary = document.createElement("summary");
    unknownSummary.textContent = `${playerUnknownCount} ?`;
    unknownSummary.title = "Show possible resource types for unknown cards";
    const possibilities = document.createElement("div");
    possibilities.className = "unknown-possibilities";
    unknownDetails.append(unknownSummary, possibilities);
    unknownCell.append(unknownCount, unknownDetails);
    row.append(unknownCell);

    const totalCell = document.createElement("td");
    totalCell.className = "total";
    totalCell.dataset.player = key;
    totalCell.textContent = String(getTrackedTotal(player));
    row.append(totalCell);
    return row;
  }));
  updateTotalValidation();
}

function configureResizablePanel(panel) {
  panel.style.position = "fixed";
  panel.style.top = "10px";
  panel.style.left = "10px";
  panel.style.right = "auto";
  panel.style.zIndex = "2147483647";
  panel.style.width = "min(560px, calc(100vw - 20px))";
  panel.style.height = "min(260px, calc(100vh - 20px))";
  panel.style.minWidth = "min(560px, calc(100vw - 20px))";
  panel.style.minHeight = "min(260px, calc(100vh - 20px))";
  panel.style.maxWidth = "calc(100vw - 20px)";
  panel.style.maxHeight = "calc(100vh - 20px)";
  panel.style.resize = "both";
  panel.style.overflow = "hidden";
}

function createPanel() {
  panelHost = document.createElement("div");
  panelHost.id = "game-resource-tracker";
  configureResizablePanel(panelHost);

  const shadow = panelHost.attachShadow({ mode: "open" });
  const stylesheet = document.createElement("link");
  stylesheet.rel = "stylesheet";
  stylesheet.href = chrome.runtime.getURL("panel.css");
  shadow.append(stylesheet);

  const panel = document.createElement("section");
  panel.className = "panel";
  const header = document.createElement("header");
  header.className = "drag-handle";
  const title = document.createElement("strong");
  title.textContent = "Player resources";
  const titleControls = document.createElement("div");
  titleControls.className = "title-controls";
  const robChancesButton = document.createElement("button");
  robChancesButton.type = "button";
  robChancesButton.className = "rob-chances-toggle";
  robChancesButton.textContent = "Rob chances";
  robChancesButton.title = "Show or hide resource-card stealing chances";
  robChancesButton.setAttribute("aria-pressed", "false");
  robChancesButton.addEventListener("click", () => {
    showRobChances = !showRobChances;
    robChancesButton.setAttribute("aria-pressed", String(showRobChances));
    renderInventory();
  });
  titleControls.append(title, robChancesButton);
  const actions = document.createElement("div");
  actions.className = "actions";

  const rescanButton = document.createElement("button");
  rescanButton.type = "button";
  rescanButton.textContent = "Rescan chat";
  rescanButton.addEventListener("click", () => {
    runCatchUp(rescanButton);
  });

  const closeButton = document.createElement("button");
  closeButton.type = "button";
  closeButton.className = "close";
  closeButton.textContent = "×";
  closeButton.title = "Hide resource tracker";
  closeButton.setAttribute("aria-label", closeButton.title);
  closeButton.addEventListener("click", closePanel);

  actions.append(rescanButton, closeButton);
  header.append(titleControls, actions);

  panelStatus = document.createElement("p");
  panelStatus.className = "panel-status";
  panelStatus.setAttribute("role", "status");
  panelStatus.textContent = "Tracking new chat events.";

  const gridWrap = document.createElement("div");
  gridWrap.className = "grid-wrap";
  const table = document.createElement("table");
  table.setAttribute("aria-label", "Player resource inventory");
  const head = document.createElement("thead");
  const headingRow = document.createElement("tr");
  for (const label of ["Player", ...RESOURCE_NAMES, "Unknown", "Total"]) {
    const cell = document.createElement("th");
    cell.scope = "col";
    if (RESOURCE_NAMES.includes(label)) {
      const heading = document.createElement("div");
      heading.className = "resource-heading";
      const icon = document.createElement("img");
      icon.src = chrome.runtime.getURL(RESOURCE_IMAGES[label]);
      icon.alt = label;
      const counter = document.createElement("small");
      counter.className = "resource-pool-total";
      counter.dataset.resource = label;
      counter.textContent = String(resourcePoolTotals[label]);
      heading.append(icon, counter);
      cell.append(heading);
      cell.title = `${label} held across tracked players`;
      cell.setAttribute("aria-label", `${label}: ${resourcePoolTotals[label]} held across tracked players`);
    } else {
      cell.textContent = label;
    }
    headingRow.append(cell);
  }
  head.append(headingRow);
  const body = document.createElement("tbody");
  table.append(head, body);
  gridWrap.append(table);
  panel.append(header, panelStatus, gridWrap);
  shadow.append(panel);
  document.body.append(panelHost);

  let dragOffsetX = 0;
  let dragOffsetY = 0;
  header.addEventListener("pointerdown", (event) => {
    if (event.target.closest("button")) {
      return;
    }
    const bounds = panelHost.getBoundingClientRect();
    panelHost.style.left = `${bounds.left}px`;
    panelHost.style.top = `${bounds.top}px`;
    panelHost.style.right = "auto";
    dragOffsetX = event.clientX - bounds.left;
    dragOffsetY = event.clientY - bounds.top;
    header.setPointerCapture(event.pointerId);
  });
  header.addEventListener("pointermove", (event) => {
    if (!header.hasPointerCapture(event.pointerId)) {
      return;
    }
    const maxLeft = Math.max(0, window.innerWidth - panelHost.offsetWidth);
    const maxTop = Math.max(0, window.innerHeight - panelHost.offsetHeight);
    const left = Math.min(maxLeft, Math.max(0, event.clientX - dragOffsetX));
    const top = Math.min(maxTop, Math.max(0, event.clientY - dragOffsetY));
    panelHost.style.left = `${left}px`;
    panelHost.style.top = `${top}px`;
  });
  header.addEventListener("pointerup", (event) => {
    if (header.hasPointerCapture(event.pointerId)) {
      header.releasePointerCapture(event.pointerId);
    }
  });

  panelRoot = shadow;
  renderInventory();
}

function togglePanel() {
  observeUrlChange();
  if (!panelHost) {
    suppressedUrlRevision = -1;
    createPanel();
    return;
  }
  if (panelHost.hidden) {
    suppressedUrlRevision = -1;
    panelHost.hidden = false;
    renderInventory();
  } else {
    panelHost.hidden = true;
    suppressedUrlRevision = urlRevision;
  }
}

function observeUrlChange() {
  const href = window.location.href;
  if (lastObservedHref === undefined) {
    lastObservedHref = href;
  } else if (href !== lastObservedHref) {
    lastObservedHref = href;
    urlRevision += 1;
  }
  return href;
}

function closePanel() {
  observeUrlChange();
  panelHost.hidden = true;
  suppressedUrlRevision = urlRevision;
}

function openPanelForHash() {
  const href = observeUrlChange();
  if (!href.includes("#") || suppressedUrlRevision === urlRevision) {
    return;
  }

  if (!panelHost) {
    createPanel();
  } else if (panelHost.hidden) {
    panelHost.hidden = false;
    renderInventory();
  }
}

function processMessageDataRaw({ text, resources }) {
  const roll = text.match(/^(.+?) rolled\b/i);
  if (roll) {
    hasRolledDice = true;
    freeRoadBuilder = undefined;
    freeRoadsRemaining = 0;
    return false;
  }

  const robberMove = text.match(/^(.+?) moved Robber\b/i);
  if (robberMove) {
    lastRobberMoverName = robberMove[1];
    return false;
  }

  const roadBuilding = text.match(/^(.+?) used Road Building\b/i);
  if (roadBuilding) {
    freeRoadBuilder = roadBuilding[1];
    freeRoadsRemaining = 2;
    return false;
  }

  const tradeOffer = text.match(/^(.+?) wants to give (.+?) for (.+?)$/i);
  if (tradeOffer) {
    applyTradeOffer(tradeOffer[1], tradeOffer[2]);
    return true;
  }

  const theft = text.match(
    new RegExp(
      `^(.+?) stole(?:\\s+(?:a\\s+)?(?:resource\\s+card|resource|card|${RESOURCE_NAMES.join("|")}))?\\s+from\\s+(.+?)$`,
      "i"
    )
  );
  if (theft) {
    const thiefName = /^you$/i.test(theft[1]) ? lastRobberMoverName : theft[1];
    const victimName = /^you$/i.test(theft[2]) ? getLocalPlayerName() : theft[2];
    lastRobberMoverName = undefined;
    if (!thiefName) {
      console.warn("Could not attribute a theft because no preceding robber move was found.");
      return true;
    }
    if (!victimName) {
      console.warn("Could not attribute a theft from you because the local player name was not found.");
      return true;
    }

    if (resources.length === 1) {
      const thief = getOrCreatePlayer(thiefName);
      const victim = getOrCreatePlayer(victimName);
      if (thief && victim && getPlayerKey(thief.name) !== getPlayerKey(victim.name)) {
        updatePlayer(thief.name, resources[0], 1, false);
        updatePlayer(victim.name, resources[0], -1, false);
        robberyHistory.push({
          thiefKey: getPlayerKey(thief.name),
          victimKey: getPlayerKey(victim.name),
          candidates: [],
          resolved: resources[0]
        });
      }
    } else {
      applyRobbery(thiefName, victimName);
    }
    return true;
  }

  const monopoly = text.match(
    new RegExp(`^(.+?) stole (\\d+) (${RESOURCE_NAMES.join("|")})$`, "i")
  );
  if (monopoly) {
    applyMonopoly(monopoly[1], monopoly[3].toLowerCase(), Number(monopoly[2]));
    return true;
  }

  const bankTrade = text.match(/^(.+?) gave bank (.+?) and took (.+?)$/i);
  if (bankTrade) {
    for (const resource of getResourceNames(bankTrade[2])) {
      updatePlayer(bankTrade[1], resource, -1);
    }
    for (const resource of getResourceNames(bankTrade[3])) {
      updatePlayer(bankTrade[1], resource, 1);
    }
    return true;
  }

  const bankTake = text.match(/^(.+?) took from bank\b/i);
  if (bankTake && resources.length > 0) {
    for (const resource of resources) {
      updatePlayer(bankTake[1], resource, 1);
    }
    return true;
  }

  const discard = text.match(/^(.+?) discarded\b/i);
  if (discard && resources.length > 0) {
    for (const resource of resources) {
      updatePlayer(discard[1], resource, -1);
    }
    return true;
  }

  const placement = text.match(/^(.+?) placed a (Road|Settlement|City)\b/i);
  if (placement) {
    const [, playerName, piece] = placement;
    const isFreeRoadBuilding = piece.toLowerCase() === "road"
      && freeRoadsRemaining > 0
      && getPlayerKey(resolvePlayerName(playerName))
        === getPlayerKey(resolvePlayerName(freeRoadBuilder));
    let changed = false;
    if (isFreeRoadBuilding) {
      freeRoadsRemaining -= 1;
      if (freeRoadsRemaining === 0) {
        freeRoadBuilder = undefined;
      }
    } else if (hasRolledDice) {
      spendResources(playerName, BUILD_COSTS[piece.toLowerCase()]);
      changed = true;
    }
    return changed;
  }

  const build = text.match(/^(.+?) built a (Road|Settlement|City)\b/i);
  if (build) {
    const [, playerName, piece] = build;
    spendResources(playerName, BUILD_COSTS[piece.toLowerCase()]);
    return true;
  }

  const developmentCardPurchase = text.match(
    /^(.+?) bought(?:\s+a)?(?:\s+development card)?$/i
  );
  if (developmentCardPurchase) {
    spendResources(developmentCardPurchase[1], BUILD_COSTS.developmentCard);
    return true;
  }

  const trade = text.match(
    /^(.+?) gave (.+?) and got (.+?) from (.+?)$/i
  );
  if (trade) {
    const [, giver, givenText, receivedText, recipient] = trade;
    for (const resource of getResourceNames(givenText)) {
      updatePlayer(giver, resource, -1, false);
      updatePlayer(recipient, resource, 1, false);
    }
    for (const resource of getResourceNames(receivedText)) {
      updatePlayer(giver, resource, 1, false);
      updatePlayer(recipient, resource, -1, false);
    }
    return true;
  }

  if (resources.length === 0) {
    return false;
  }

  const starting = text.match(/^(.+?) received starting resources\b/i);
  const gain = text.match(new RegExp(`^(.+?) got(?: ${RESOURCE_PATTERN})+$`, "i"));
  const playerName = starting && starting[1];
  const gainingPlayerName = !playerName && gain && gain[1];
  const targetPlayer = playerName || gainingPlayerName;

  if (!targetPlayer) {
    return;
  }

  for (const resource of resources) {
    updatePlayer(targetPlayer, resource, 1);
  }

  return true;
}

function processMessageData(data) {
  const result = processMessageDataRaw(data);
  propagateInventoryConstraints();
  return result;
}

function getMessageSignature(data, index) {
  return JSON.stringify([index, data.text, data.resources]);
}

function processMessage(messageElement, data = getMessageData(messageElement), force = false) {
  const index = getMessageIndex(messageElement);
  const signature = getMessageSignature(data, index);
  if (!force && processedMessages.get(messageElement) === signature) {
    return false;
  }

  const result = processMessageData(data);
  if (result !== undefined) {
    processedMessages.set(messageElement, signature);
  }
  return result === true;
}

function getMessages() {
  return Array.from(document.querySelectorAll(MESSAGE_SELECTOR));
}

function getMessageIndex(message) {
  const historyItem = message.closest(HISTORY_ITEM_SELECTOR);
  if (!historyItem) {
    return undefined;
  }

  const index = Number(historyItem.getAttribute("data-index"));
  return Number.isInteger(index) ? index : undefined;
}

function rememberVisibleChatHistory() {
  document.querySelectorAll(HISTORY_ITEM_SELECTOR).forEach((item) => {
    const index = Number(item.getAttribute("data-index"));
    if (!Number.isInteger(index)) {
      return;
    }

    const message = item.matches(MESSAGE_SELECTOR)
      ? item
      : item.querySelector(MESSAGE_SELECTOR);
    if (!message) {
      return;
    }

    const data = getMessageData(message);
    if (data.text) {
      chatHistory.set(index, data);
    }
  });
}

function resetTrackedInventory() {
  players.clear();
  inventoryVersions.clear();
  robberyHistory.length = 0;
  for (const resource of RESOURCE_NAMES) {
    resourcePoolTotals[resource] = 0;
  }
  lastRobberMoverName = undefined;
  hasRolledDice = false;
  freeRoadBuilder = undefined;
  freeRoadsRemaining = 0;
}

function replayChatHistory(history) {
  resetTrackedInventory();
  for (const [, data] of history) {
    processMessageData(data);
  }
}

async function recheckChatHistory() {
  if (isRecovering || isCatchingUp) {
    return;
  }

  isRecovering = true;
  try {
    rememberVisibleChatHistory();
    const history = Array.from(chatHistory.entries())
      .sort((left, right) => left[0] - right[0]);
    if (history.length === 0) {
      panelStatus.textContent = "Could not recheck totals: no chat history is stored.";
      return;
    }

    panelStatus.textContent = `Rechecking ${history.length} stored chat messages...`;
    replayChatHistory(history);
    renderInventory();
    const mismatches = getMismatchedPlayerKeys();
    panelStatus.textContent = mismatches.size === 0
      ? `Rechecked ${history.length} messages; totals reconciled.`
      : `Rechecked ${history.length} messages; ${mismatches.size} total mismatch(es) remain.`;
  } catch (error) {
    panelStatus.textContent = `History recheck failed: ${error.message}`;
    console.error("Could not recheck inventory from stored chat history.", error);
  } finally {
    isRecovering = false;
  }
}

function scanLiveMessages() {
  if (isCatchingUp) {
    return false;
  }

  rememberVisibleChatHistory();
  const messages = getMessages();
  if (messages.length === 0) {
    return false;
  }

  if (knownHistoryMessages) {
    const historyChanged = messages.some((message) => {
      const index = getMessageIndex(message);
      if (index === undefined) {
        return false;
      }

      const data = getMessageData(message);
      const knownSignature = knownHistoryMessages.get(index);
      return knownSignature === undefined
        ? liveIndex !== undefined && index <= liveIndex
        : knownSignature !== getMessageSignature(data, index);
    });
    if (historyChanged) {
      const history = Array.from(chatHistory.entries())
        .sort((left, right) => left[0] - right[0]);
      replayChatHistory(history);
      knownHistoryMessages = new Map(
        history.map(([index, data]) => [index, getMessageSignature(data, index)])
      );
      if (history.length > 0) {
        const latestHistoryIndex = history[history.length - 1][0];
        liveIndex = liveIndex === undefined
          ? latestHistoryIndex
          : Math.max(liveIndex, latestHistoryIndex);
      }
      processedMessages = new WeakMap();
      for (const message of messages) {
        const index = getMessageIndex(message);
        if (index === undefined) {
          continue;
        }

        const data = getMessageData(message);
        const signature = getMessageSignature(data, index);
        if (knownHistoryMessages.get(index) === signature) {
          processedMessages.set(message, signature);
        }
      }
      liveCursor = messages[messages.length - 1];
      return true;
    }

    let changed = false;
    for (const message of messages) {
      const index = getMessageIndex(message);
      if (index === undefined) {
        continue;
      }

      const data = getMessageData(message);
      const signature = getMessageSignature(data, index);
      const knownSignature = knownHistoryMessages.get(index);
      if (knownSignature === signature && index <= liveIndex) {
        processedMessages.set(message, signature);
        continue;
      }

      changed = processMessage(message, data) || changed;
      if (processedMessages.get(message) === signature) {
        knownHistoryMessages.set(index, signature);
        liveIndex = liveIndex === undefined ? index : Math.max(liveIndex, index);
      }
    }
    liveCursor = messages[messages.length - 1];
    return changed;
  }

  if (liveIndex !== undefined) {
    let changed = false;
    let highestIndex = liveIndex;
    for (const message of messages) {
      const index = getMessageIndex(message);
      if (index === undefined) {
        continue;
      }
      if (index >= liveIndex) {
        changed = processMessage(message) || changed;
      }
      highestIndex = Math.max(highestIndex, index);
    }
    liveIndex = highestIndex;
    liveCursor = messages[messages.length - 1];
    return changed;
  }

  if (!liveCursor) {
    let changed = false;
    for (const message of messages) {
      changed = processMessage(message) || changed;
    }
    liveCursor = messages[messages.length - 1];
    return changed;
  }

  const cursorIndex = messages.indexOf(liveCursor);
  if (cursorIndex === -1) {
    liveCursor = messages[messages.length - 1];
    return false;
  }

  let changed = false;
  for (let index = cursorIndex; index < messages.length; index += 1) {
    changed = processMessage(messages[index]) || changed;
  }
  liveCursor = messages[messages.length - 1];
  return changed;
}

function scanAndRender() {
  maybeStartInitialCatchUp();
  if (scanLiveMessages() || hasPlayerOrderChanged()) {
    renderInventory();
  } else {
    updatePlayerNameColors();
    updateTotalValidation();
  }
}

function scheduleScan() {
  clearTimeout(scanTimer);
  scanTimer = setTimeout(scanAndRender, 75);
}

function wait(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function getScrollableHistoryContainer() {
  const virtualScroller = document.querySelector('[class*="virtualScroller"]');
  if (!virtualScroller) {
    return undefined;
  }

  let container = virtualScroller;
  while (container && container !== document.body) {
    const overflowY = window.getComputedStyle(container).overflowY;
    if (["auto", "scroll", "overlay"].includes(overflowY)
      && container.clientHeight > 0
      && container.scrollHeight > container.clientHeight + 10) {
      return container;
    }
    container = container.parentElement;
  }

  return undefined;
}

function hasScrollableChatHistory() {
  return Boolean(getScrollableHistoryContainer());
}

function maybeStartInitialCatchUp() {
  if (initialCatchUpStarted || isCatchingUp
    || !getMessages().some((message) => getMessageIndex(message) !== undefined)
    || !hasScrollableChatHistory()
    || Date.now() < nextInitialCatchUpAttempt) {
    return;
  }

  nextInitialCatchUpAttempt = Date.now() + 5000;
  runCatchUp().then((succeeded) => {
    if (succeeded) {
      initialCatchUpStarted = true;
    } else {
      nextInitialCatchUpAttempt = Date.now() + 5000;
    }
  });
}

async function waitForStableHistoryScroller(timeout = 15000) {
  const deadline = Date.now() + timeout;
  let previousContainer;
  let previousState;
  let stableChecks = 0;
  while (Date.now() < deadline) {
    const container = getScrollableHistoryContainer();
    if (container) {
      const state = `${container.clientHeight}:${container.scrollHeight}:${document.querySelectorAll(HISTORY_ITEM_SELECTOR).length}`;
      if (container === previousContainer && state === previousState) {
        stableChecks += 1;
        if (stableChecks >= 2) {
          return container;
        }
      } else {
        previousContainer = container;
        previousState = state;
        stableChecks = 0;
      }
    } else {
      previousContainer = undefined;
      previousState = undefined;
      stableChecks = 0;
    }
    await wait(250);
  }

  throw new Error("Chat history did not become stably scrollable.");
}

function isHrOnlyTurnSeparator(element) {
  if (element.textContent.trim() !== "") {
    return false;
  }

  const spans = element.matches("span")
    ? [element]
    : Array.from(element.querySelectorAll("span"));
  return spans.some((span) =>
    span.textContent.trim() === ""
    && span.childElementCount === 1
    && span.firstElementChild.tagName === "HR"
  );
}

function getMissingHistoryIndexRanges(
  history,
  minimumIndex,
  maximumIndex,
  nonMessageIndices = new Set()
) {
  if (minimumIndex === undefined || maximumIndex === undefined) {
    return [];
  }

  const presentIndices = new Set(nonMessageIndices);
  for (const [index] of history) {
    presentIndices.add(index);
  }
  const missingRanges = [];
  let nextExpectedIndex = minimumIndex;
  for (const index of Array.from(presentIndices)
    .filter((value) => value >= minimumIndex && value <= maximumIndex)
    .sort((left, right) => left - right)) {
    if (index > nextExpectedIndex) {
      missingRanges.push([nextExpectedIndex, index - 1]);
    }
    nextExpectedIndex = Math.max(nextExpectedIndex, index + 1);
  }
  if (nextExpectedIndex <= maximumIndex) {
    missingRanges.push([nextExpectedIndex, maximumIndex]);
  }
  return missingRanges;
}

async function collectChatHistory() {
  const container = await waitForStableHistoryScroller();
  const originalScrollTop = container.scrollTop;
  const history = new Map();
  const nonMessageIndices = new Set();
  const indexedIndices = new Set();
  let minimumIndex;
  let maximumIndex;
  const includeIndex = (index) => {
    if (!Number.isInteger(index)) {
      return;
    }
    indexedIndices.add(index);
    minimumIndex = minimumIndex === undefined
      ? index
      : Math.min(minimumIndex, index);
    maximumIndex = maximumIndex === undefined
      ? index
      : Math.max(maximumIndex, index);
  };
  const collectMessages = () => {
    document.querySelectorAll(HISTORY_ITEM_SELECTOR).forEach((item) => {
      const index = Number(item.getAttribute("data-index"));
      if (!Number.isInteger(index)) {
        return;
      }
      includeIndex(index);

      const message = item.matches(MESSAGE_SELECTOR)
        ? item
        : item.querySelector(MESSAGE_SELECTOR);
      if (!message) {
        if (isHrOnlyTurnSeparator(item)) {
          nonMessageIndices.add(index);
        }
        return;
      }

      const data = getMessageData(message);
      if (data.text) {
        history.set(index, data);
      } else if (isHrOnlyTurnSeparator(item)) {
        nonMessageIndices.add(index);
      }
    });

    document.querySelectorAll("span[data-index]").forEach((separator) => {
      if (!isHrOnlyTurnSeparator(separator)) {
        return;
      }
      const index = Number(separator.getAttribute("data-index"));
      includeIndex(index);
      if (Number.isInteger(index)) {
        nonMessageIndices.add(index);
      }
    });
  };

  try {
    let missingRanges = [];
    for (const stepFraction of [0.6, 0.3, 0.2]) {
      container.scrollTop = 0;
      await wait(500);

      let previousHeight = -1;
      let position = 0;
      let reachedEnd = false;
      for (let attempt = 0; attempt < 500; attempt += 1) {
        collectMessages();
        position += Math.max(100, container.clientHeight * stepFraction);
        container.scrollTop = position;
        await wait(200);

        if (container.scrollTop + container.clientHeight >= container.scrollHeight - 5) {
          await wait(500);
          collectMessages();
          if (container.scrollHeight === previousHeight) {
            reachedEnd = true;
            break;
          }
        }
        previousHeight = container.scrollHeight;
      }

      if (!reachedEnd) {
        throw new Error("History scan reached its safety limit before reaching the end.");
      }

      missingRanges = getMissingHistoryIndexRanges(
        Array.from(history.entries()).sort((left, right) => left[0] - right[0]),
        minimumIndex,
        maximumIndex,
        nonMessageIndices
      );
      if (missingRanges.length === 0) {
        break;
      }
    }
  } finally {
    container.scrollTop = originalScrollTop;
    await wait(100);
  }

  const orderedHistory = Array.from(history.entries())
    .sort((left, right) => left[0] - right[0]);
  return {
    history: orderedHistory,
    indexedLineCount: indexedIndices.size,
    missingRanges: getMissingHistoryIndexRanges(
      orderedHistory,
      minimumIndex,
      maximumIndex,
      nonMessageIndices
    )
  };
}

async function runCatchUp(button) {
  if (catchUpPromise) {
    return catchUpPromise;
  }

  isCatchingUp = true;
  clearTimeout(scanTimer);
  clearTimeout(mismatchRecoveryTimer);
  mismatchRecoveryTimer = undefined;
  if (button) {
    button.disabled = true;
  }
  if (panelStatus) {
    panelStatus.textContent = "Rescanning chat history...";
  }
  catchUpPromise = (async () => {
    let succeeded = false;
    try {
      const { history, indexedLineCount, missingRanges } = await collectChatHistory();
      if (history.length === 0) {
        throw new Error("No indexed chat messages were found.");
      }

      chatHistory.clear();
      for (const [index, data] of history) {
        chatHistory.set(index, data);
      }
      replayChatHistory(history);
      recoveryAttempted = false;

      liveIndex = history[history.length - 1][0];
      knownHistoryMessages = new Map(
        history.map(([index, data]) => [index, getMessageSignature(data, index)])
      );
      processedMessages = new WeakMap();
      const messages = getMessages();
      let lastKnownMessage;
      for (const message of messages) {
        const index = getMessageIndex(message);
        if (index !== undefined) {
          const data = getMessageData(message);
          const signature = getMessageSignature(data, index);
          if (knownHistoryMessages.get(index) === signature) {
            processedMessages.set(message, signature);
            lastKnownMessage = message;
          }
        }
      }
      liveCursor = lastKnownMessage || messages[messages.length - 1];
      if (panelStatus) {
        if (missingRanges.length === 0) {
          panelStatus.textContent = `Rebuilt ${indexedLineCount} data-index lines.`;
          panelStatus.removeAttribute("title");
        } else {
          const missingCount = missingRanges.reduce(
            (sum, [start, end]) => sum + end - start + 1,
            0
          );
          const shownRanges = missingRanges.slice(0, 5).map(([start, end]) =>
            start === end ? String(start) : `${start}-${end}`
          );
          const omittedRangeCount = missingRanges.length - shownRanges.length;
          const suffix = omittedRangeCount > 0
            ? `, and ${omittedRangeCount} more range(s)`
            : "";
          panelStatus.textContent = `Rebuilt ${indexedLineCount} data-index lines; ${missingCount} missing line(s) at data-index ${shownRanges.join(", ")}${suffix}.`;
          panelStatus.title = `Missing data-index ranges: ${missingRanges
            .map(([start, end]) => start === end ? start : `${start}-${end}`)
            .join(", ")}`;
        }
      }
      renderInventory();
      succeeded = true;
      initialCatchUpStarted = true;
    } catch (error) {
      if (panelStatus) {
        panelStatus.textContent = `Rescan failed: ${error.message}`;
      }
      console.error("Could not rebuild inventory from chat history.", error);
    } finally {
      isCatchingUp = false;
      if (button) {
        button.disabled = false;
      }
      catchUpPromise = undefined;
      scanLiveMessages();
      renderInventory();
      scheduleScan();
    }
    return succeeded;
  })();
  return catchUpPromise;
}

function scanInitialHistory() {
  rememberVisibleChatHistory();
  const messages = getMessages();
  let changed = false;
  for (const message of messages) {
    changed = processMessage(message) || changed;
  }
  liveCursor = messages[messages.length - 1];
  const indices = messages
    .map(getMessageIndex)
    .filter((index) => index !== undefined);
  liveIndex = indices.length > 0 ? Math.max(...indices) : undefined;
  knownHistoryMessages = new Map(
    Array.from(chatHistory.entries(), ([index, data]) => [
      index,
      getMessageSignature(data, index)
    ])
  );
  if (changed) {
    renderInventory();
  }
  maybeStartInitialCatchUp();
}

chrome.runtime.onMessage.addListener((message) => {
  if (message.type === "TOGGLE_PANEL") {
    togglePanel();
  }
});

new MutationObserver(scheduleScan).observe(document.documentElement, {
  childList: true,
  subtree: true,
  characterData: true,
  attributes: true,
  attributeFilter: ["data-index"]
});

window.addEventListener("hashchange", openPanelForHash);
window.addEventListener("popstate", openPanelForHash);
setInterval(() => {
  openPanelForHash();
  scanAndRender();
}, LIVE_SCAN_POLL_MS);

openPanelForHash();
scanInitialHistory();
