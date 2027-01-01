# Game Chat Resource Tracker

A Chromium Manifest V3 extension that tracks separate inventories for each
player from resource events in Colonist game chat.

## Load the extension

1. Open `chrome://extensions` (or the equivalent page in another Chromium browser).
2. Turn on **Developer mode**.
3. Choose **Load unpacked** and select this project folder.
4. Open or refresh a Colonist game tab, then choose the extension toolbar button
   to show or hide the floating tracker.

## How it works

- `content.js` scans messages already rendered when the page opens, then
  automatically rebuilds from the full indexed chat history once the chat
  scroller is stably scrollable. It tracks new messages afterward, with a
  periodic scan as a fallback if the game does not emit a detectable DOM
  mutation.
- It looks for message containers matching `[class*="feedMessage"]` and icons
  matching `img.lobbyChatTextIcon`.
- Resource names are detected from each icon's `alt` text and image URL.
- Starting-resource messages and “got” messages add resources to that player.
- Completed “gave … and got … from …” trades update both players. Trade offers
  do not change inventory totals; offered resource cards are used as evidence
  for the offering player's minimum holdings.
- Bank exchanges, Year of Plenty bank pickups, and discarded cards are applied
  from their chat events. Year of Plenty credits the resource cards shown in
  the following “took from bank” message.
- Monopoly transfers all of the named resource from the other players to the
  player who used the card, using the exact amount reported in chat.
- A robbery with a known resource icon transfers that exact resource. An
  unknown “Resource Card” robbery records the stolen card as unknown and
  reduces each possible resource's guaranteed count by one. The five resource
  columns show guaranteed counts only; possible extra cards are marked with
  `*`. The Unknown column shows unassigned cards and expands to list their
  possible resource types as resource icons. Inventory constraints can later
  identify an unknown theft when the participants' totals make its resource
  certain.
- Initial road and settlement placements before the first dice roll are free.
  After the first roll, placed or built pieces deduct their costs, except for
  the two free placements from Road Building. Costs are road (1 brick,
  1 lumber), settlement (1 wool, 1 brick, 1 lumber, 1 grain), city (3 ore,
  2 grain), and development card (1 wool, 1 ore, 1 grain). Counts are clamped
  at zero.
- The grid columns are ordered Lumber, Brick, Wool, Grain, Ore, Unknown, Total.
- The **Rob chances** toggle is off by default. When enabled, each resource cell
  shows the chance of drawing that resource from the player's hand. Exact hands
  use their known counts; uncertain hands average across feasible resource-count
  combinations with equal weighting, and the displayed percentages sum to
  100.0% (or 0.0% for an empty hand).
- Unknown cards are increased when needed to account for the game's visible
  resource-card count. The Total column shows the tracker's own count; it is
  compared with the game's count and highlighted red only when the tracker
  still accounts for too many cards.
- Possible resource counts are constrained by each player's exact game total.
  Shared resource counts are used as constraints only when their combined
  count agrees with the visible player totals. Conflicting totals are reported
  rather than widening unrelated resource counts.
- Trade offers phrased as “wants to give” count the offered resource cards as
  evidence for that player's minimum holdings, which can resolve an existing
  robbery range.
- Player rows follow the order shown in the game's player information; players
  not currently listed there appear after them.
- The tracker is capped at four players; unmatched chat names are assigned to
  the closest player name instead of creating extra rows. Player names and
  resource counts use the avatar color class in the game's player-information
  panel, not colors from chat messages.
- Resource columns use the supplied card images and show a small exact count of
  that resource held across all tracked players. Player-to-player thefts,
  trades, and Monopoly transfers do not change this shared count.
- The tracker compares its totals with the game's visible resource-card count;
  unresolved mismatches are highlighted red.
- When `#player-card-inventory` is present, the local player's resource cells
  use the exact visible card counts from that inventory. The game does not
  expose opponents' hidden hands there, so their guaranteed counts and possible
  extra cards continue to be inferred from chat and totals.
- Total cells show the tracker's count rather than copying the game's count.
- Chat events are retained in memory during the game. If a red total stays
  mismatched, the tracker replays its stored chat history plus currently
  rendered chat messages without scrolling, then reports whether totals
  reconciled.
- If an indexed chat message changes or older indexed messages are loaded after
  it was first read, the tracker rebuilds from stored history instead of
  applying events out of order or on top of their previous state.
- The floating grid shows net counts inferred from the initial chat and new
  messages. Reloading the game rebuilds counts from the chat loaded at startup.
- Click **Rescan chat** to scan the full indexed chat history and rebuild all
  inventories. The chat's scroll position is restored when the scan finishes,
  and live tracking resumes afterward. The scan orders entries by their
  `data-index`, ignores HR-only turn separators when checking gaps, retries
  gaps at finer scroll intervals, reports how many indexed lines it rebuilt,
  and lists any `data-index` ranges that remain missing.
- Drag the tracker by its title bar.
- Resize the tracker from the lower-right corner, marked by a diagonal grip.
- Click the extension toolbar button to hide or reopen the floating tracker.
- The tracker opens automatically whenever the game URL contains a `#`
  fragment, including when the fragment appears after the page loads. Closing
  it suppresses automatic opening for that URL until the URL changes; the
  extension button can still reopen it.
- After changing the extension files, reload it from `chrome://extensions` and
  refresh the game tab.

Game-site class names can change. If the chat is not detected, inspect the
message and icon elements in DevTools and update `MESSAGE_SELECTOR` or
`RESOURCE_ICON_SELECTOR` in `content.js`. If the game changes its event wording,
adapt the event patterns in `processMessage`.
