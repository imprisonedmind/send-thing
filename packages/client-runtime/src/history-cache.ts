import type { History, Message } from "@send-thing/contracts";

// Messages stay in SQLite across launches. A latest page replaces the tail it
// covers; older pages extend the head. Sequence numbers are global, so a gap
// is "this page starts after the newest message we already stored."
export function mergeHistoryPage(
  stored: readonly Message[],
  storedHasMore: boolean,
  page: History,
  edge: "latest" | "older",
): { messages: Message[]; hasMore: boolean } {
  if (edge === "latest" && page.messages.length === 0)
    return { messages: [], hasMore: false };
  if (edge === "older" && page.messages.length === 0)
    return { messages: sortMessages(stored), hasMore: false };
  const pageIds = new Set(page.messages.map((message) => message.id));
  let pageMin = Number.POSITIVE_INFINITY;
  let pageMax = 0;
  for (const message of page.messages) {
    if (message.sequence < pageMin) pageMin = message.sequence;
    if (message.sequence > pageMax) pageMax = message.sequence;
  }
  const kept = stored.filter((message) => {
    if (pageIds.has(message.id)) return false;
    if (message.sequence >= pageMin && message.sequence <= pageMax)
      return false;
    if (edge === "latest" && message.sequence > pageMax) return false;
    // The latest page reached the start, so anything older is gone from the host.
    if (edge === "latest" && !page.hasMore && message.sequence < pageMin)
      return false;
    return true;
  });
  const messages = sortMessages([...kept, ...page.messages]);
  const older = messages.some((message) => message.sequence < pageMin);
  return { messages, hasMore: older ? storedHasMore : page.hasMore };
}

export function upsertHistoryMessages(
  stored: readonly Message[],
  storedHasMore: boolean,
  incoming: readonly Message[],
): { messages: Message[]; hasMore: boolean } {
  if (!incoming.length)
    return { messages: sortMessages(stored), hasMore: storedHasMore };
  return mergeHistoryPage(
    stored,
    storedHasMore,
    { messages: [...incoming], hasMore: storedHasMore },
    "older",
  );
}

export function newestSequence(messages: readonly Message[]): number | null {
  let newest: number | null = null;
  for (const message of messages)
    if (newest === null || message.sequence > newest) newest = message.sequence;
  return newest;
}

export function oldestSequence(messages: readonly Message[]): number | null {
  let oldest: number | null = null;
  for (const message of messages)
    if (oldest === null || message.sequence < oldest) oldest = message.sequence;
  return oldest;
}

// A bridge is the unfinished walk from a newer page back to cached messages.
// `to` is the newest cached sequence the walk must reach. `before` is the next
// history cursor.
export interface HistoryBridge {
  to: number;
  before: number;
}

export function bridgeAfterLatest(
  previousNewest: number | null,
  page: History,
  bridge: HistoryBridge | null,
): HistoryBridge | null {
  const pageMin = oldestSequence(page.messages);
  if (pageMin === null || !page.hasMore) return null;
  if (previousNewest === null || pageMin <= previousNewest) {
    if (!bridge || pageMin <= bridge.to) return null;
    const before = Math.min(bridge.before, pageMin);
    return before <= bridge.to ? null : { to: bridge.to, before };
  }
  const to = bridge ? Math.min(bridge.to, previousNewest) : previousNewest;
  return { to, before: pageMin };
}

export function bridgeAfterOlder(
  bridge: HistoryBridge,
  page: History,
): HistoryBridge | null {
  if (page.messages.length === 0 || !page.hasMore) return null;
  const pageMin = oldestSequence(page.messages);
  if (pageMin === null || pageMin <= bridge.to) return null;
  return { to: bridge.to, before: pageMin };
}

function sortMessages(messages: readonly Message[]) {
  return [...messages].sort(
    (a, b) => a.sequence - b.sequence || a.id.localeCompare(b.id),
  );
}
