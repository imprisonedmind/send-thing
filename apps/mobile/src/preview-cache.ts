import * as Schema from "effect/Schema";
import {
  LinkPreview,
  type LinkPreview as LinkPreviewValue,
} from "@send-thing/contracts";
import { appDatabase } from "./storage.ts";

const unknown = { kind: "unknown" as const };
const none = { kind: "none" as const };
export type PreviewHit =
  typeof unknown | typeof none | { kind: "ready"; preview: LinkPreviewValue };

const listeners = new Set<() => void>();
let version = 0;
const memory = new Map<string, { version: number; hit: PreviewHit }>();

export function subscribePreviews(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function publish() {
  version += 1;
  for (const listener of listeners) listener();
}

function keyFor(hostId: string, messageId: string, link: string) {
  return `${hostId}\n${messageId}\n${link}`;
}

export function readCachedPreview(
  hostId: string,
  messageId: string,
  link: string,
): PreviewHit {
  const key = keyFor(hostId, messageId, link);
  const cached = memory.get(key);
  if (cached && cached.version === version) return cached.hit;
  const row = appDatabase().getFirstSync<{ link: string; json: string }>(
    "SELECT link, json FROM cached_previews WHERE host_id = ? AND message_id = ?",
    hostId,
    messageId,
  );
  let hit: PreviewHit = unknown;
  if (row && row.link === link) {
    try {
      const value = Schema.decodeUnknownSync(Schema.NullOr(LinkPreview))(
        JSON.parse(row.json),
      );
      hit = value ? { kind: "ready", preview: value } : none;
    } catch {
      hit = unknown;
    }
  }
  memory.set(key, { version, hit });
  return hit;
}

export function rememberPreview(
  hostId: string,
  messageId: string,
  link: string,
  value: LinkPreviewValue | null,
) {
  const encoded = value ? Schema.decodeUnknownSync(LinkPreview)(value) : null;
  appDatabase().runSync(
    `INSERT INTO cached_previews (host_id, message_id, link, json)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(host_id, message_id) DO UPDATE SET
       link = excluded.link,
       json = excluded.json`,
    hostId,
    messageId,
    link,
    JSON.stringify(encoded),
  );
  const hit: PreviewHit = encoded ? { kind: "ready", preview: encoded } : none;
  publish();
  memory.set(keyFor(hostId, messageId, link), { version, hit });
}

export function pruneOrphanPreviews(hostId: string) {
  const result = appDatabase().runSync(
    `DELETE FROM cached_previews
     WHERE host_id = ?
     AND message_id NOT IN (
       SELECT message_id FROM cached_messages WHERE host_id = ?
     )`,
    hostId,
    hostId,
  );
  if (result.changes > 0) publish();
}
