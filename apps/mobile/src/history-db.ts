import * as Schema from "effect/Schema";
import { File } from "expo-file-system";
import { fetch as expoFetch } from "expo/fetch";
import {
  Device,
  Group,
  Message,
  Session,
  type History as HistoryValue,
  type Message as MessageValue,
} from "@send-thing/contracts";
import {
  ProtocolError,
  RequestError,
  errorText,
  type HostClient,
} from "@send-thing/client-runtime/client";
import {
  bridgeAfterLatest,
  bridgeAfterOlder,
  mergeHistoryPage,
  newestSequence,
  upsertHistoryMessages,
  type HistoryBridge,
} from "@send-thing/client-runtime/history-cache";
import { forgetCachedImage } from "./image-cache.ts";
import { pruneOrphanPreviews } from "./preview-cache.ts";
import {
  PendingFile,
  appDatabase,
  removePendingFiles,
  type PendingFile as PendingFileValue,
} from "./storage.ts";

const CachedSession = Schema.Struct({
  device: Device,
  groups: Schema.Array(Group),
});
export type CachedSession = typeof CachedSession.Type;
const OutboxBody = Schema.Struct({
  text: Schema.String,
  files: Schema.Array(PendingFile),
});
export interface OutboxItem {
  hostId: string;
  groupId: string;
  id: string;
  text: string;
  files: readonly PendingFileValue[];
  createdAt: string;
  error: string | null;
}

const emptyHistory: HistoryValue = { messages: [], hasMore: false };
let version = 0;
const listeners = new Set<() => void>();
const historyCache = new Map<
  string,
  { version: number; value: HistoryValue }
>();
const sessionCache = new Map<
  string,
  { version: number; value: CachedSession | null }
>();
const outboxCache = new Map<string, { version: number; value: OutboxItem[] }>();
const jobs = new Map<string, Promise<void>>();

export function subscribeLocalStore(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function publish() {
  version += 1;
  for (const listener of listeners) listener();
}

function historyKey(hostId: string, groupId: string) {
  return `${hostId}\n${groupId}`;
}

export function readHistory(hostId: string, groupId: string): HistoryValue {
  const key = historyKey(hostId, groupId);
  const hit = historyCache.get(key);
  if (hit && hit.version === version) return hit.value;
  const db = appDatabase();
  const rows = db.getAllSync<{ json: string }>(
    "SELECT json FROM cached_messages WHERE host_id = ? AND group_id = ? ORDER BY sequence, message_id",
    hostId,
    groupId,
  );
  const messages: MessageValue[] = [];
  for (const row of rows) {
    try {
      messages.push(Schema.decodeUnknownSync(Message)(JSON.parse(row.json)));
    } catch {
      // Skip a row written by a newer app rather than hiding the rest.
    }
  }
  const state = db.getFirstSync<{ has_more: number }>(
    "SELECT has_more FROM history_state WHERE host_id = ? AND group_id = ?",
    hostId,
    groupId,
  );
  const value = {
    messages,
    hasMore: state ? state.has_more === 1 : false,
  };
  historyCache.set(key, { version, value });
  return value;
}

export function readCachedSession(hostId: string): CachedSession | null {
  const hit = sessionCache.get(hostId);
  if (hit && hit.version === version) return hit.value;
  const row = appDatabase().getFirstSync<{ json: string }>(
    "SELECT json FROM cached_sessions WHERE host_id = ?",
    hostId,
  );
  let value: CachedSession | null = null;
  if (row) {
    try {
      value = Schema.decodeUnknownSync(CachedSession)(JSON.parse(row.json));
    } catch {
      value = null;
    }
  }
  sessionCache.set(hostId, { version, value });
  return value;
}

export function rememberSession(hostId: string, session: Session) {
  const next: CachedSession = {
    device: session.device,
    groups: [...session.groups],
  };
  const previous = readCachedSession(hostId);
  if (JSON.stringify(previous) === JSON.stringify(next)) return;
  appDatabase().withTransactionSync(() => {
    appDatabase().runSync(
      "INSERT INTO cached_sessions VALUES (?, ?) ON CONFLICT(host_id) DO UPDATE SET json = excluded.json",
      hostId,
      JSON.stringify(next),
    );
    const keep = new Set(next.groups.map((group) => group.id));
    const removed = (previous?.groups ?? []).filter(
      (group) => !keep.has(group.id),
    );
    for (const group of removed) deleteGroup(hostId, group.id);
  });
  publish();
}

function deleteGroup(hostId: string, groupId: string) {
  const db = appDatabase();
  const queued = readOutbox(hostId, groupId);
  const rows = db.getAllSync<{ json: string }>(
    "SELECT json FROM cached_messages WHERE host_id = ? AND group_id = ?",
    hostId,
    groupId,
  );
  for (const row of rows) {
    try {
      const message = Schema.decodeUnknownSync(Message)(JSON.parse(row.json));
      for (const file of message.attachments)
        forgetCachedImage(hostId, file.id);
    } catch {
      // A corrupt row still leaves the image for the size limit to drop.
    }
  }
  db.runSync(
    "DELETE FROM cached_messages WHERE host_id = ? AND group_id = ?",
    hostId,
    groupId,
  );
  pruneOrphanPreviews(hostId);
  db.runSync(
    "DELETE FROM history_state WHERE host_id = ? AND group_id = ?",
    hostId,
    groupId,
  );
  db.runSync(
    "DELETE FROM outbox WHERE host_id = ? AND group_id = ?",
    hostId,
    groupId,
  );
  removePendingFiles(queued.flatMap((item) => item.files));
}

function writeHistory(hostId: string, groupId: string, history: HistoryValue) {
  const current = readHistory(hostId, groupId);
  if (
    current.hasMore === history.hasMore &&
    current.messages.length === history.messages.length &&
    current.messages.every((message, index) => {
      const other = history.messages[index];
      return (
        other !== undefined &&
        message.id === other.id &&
        message.sequence === other.sequence &&
        message.text === other.text &&
        message.attachments.length === other.attachments.length
      );
    })
  )
    return;
  const db = appDatabase();
  db.withTransactionSync(() => {
    db.runSync(
      "DELETE FROM cached_messages WHERE host_id = ? AND group_id = ?",
      hostId,
      groupId,
    );
    for (const message of history.messages) {
      db.runSync(
        "INSERT INTO cached_messages (host_id, group_id, message_id, sequence, json) VALUES (?, ?, ?, ?, ?)",
        hostId,
        groupId,
        message.id,
        message.sequence,
        JSON.stringify(message),
      );
    }
    db.runSync(
      "INSERT INTO history_state (host_id, group_id, has_more) VALUES (?, ?, ?) ON CONFLICT(host_id, group_id) DO UPDATE SET has_more = excluded.has_more",
      hostId,
      groupId,
      history.hasMore ? 1 : 0,
    );
    pruneOrphanPreviews(hostId);
  });
  publish();
}

function applyPage(
  hostId: string,
  groupId: string,
  page: HistoryValue,
  edge: "latest" | "older",
) {
  const current = readHistory(hostId, groupId);
  writeHistory(
    hostId,
    groupId,
    mergeHistoryPage(current.messages, current.hasMore, page, edge),
  );
}

function enqueueJob(hostId: string, groupId: string, job: () => Promise<void>) {
  const key = historyKey(hostId, groupId);
  const previous = jobs.get(key) ?? Promise.resolve();
  const run = previous.catch(() => {}).then(job);
  jobs.set(key, run);
  return run;
}

function readBridge(hostId: string, groupId: string): HistoryBridge | null {
  const row = appDatabase().getFirstSync<{
    bridge_to: number | null;
    bridge_before: number | null;
  }>(
    "SELECT bridge_to, bridge_before FROM history_state WHERE host_id = ? AND group_id = ?",
    hostId,
    groupId,
  );
  if (!row || row.bridge_to === null || row.bridge_before === null) return null;
  return { to: row.bridge_to, before: row.bridge_before };
}

function writeBridge(
  hostId: string,
  groupId: string,
  bridge: HistoryBridge | null,
) {
  const db = appDatabase();
  const existing = db.getFirstSync<{ has_more: number }>(
    "SELECT has_more FROM history_state WHERE host_id = ? AND group_id = ?",
    hostId,
    groupId,
  );
  db.runSync(
    "INSERT INTO history_state (host_id, group_id, has_more, bridge_to, bridge_before) VALUES (?, ?, ?, ?, ?) ON CONFLICT(host_id, group_id) DO UPDATE SET bridge_to = excluded.bridge_to, bridge_before = excluded.bridge_before",
    hostId,
    groupId,
    existing?.has_more ?? 0,
    bridge?.to ?? null,
    bridge?.before ?? null,
  );
}

export function syncGroupHistory(
  client: HostClient,
  hostId: string,
  groupId: string,
) {
  return enqueueJob(hostId, groupId, async () => {
    const previousNewest = newestSequence(
      readHistory(hostId, groupId).messages,
    );
    const existingBridge = readBridge(hostId, groupId);
    const page = await client.history(groupId);
    applyPage(hostId, groupId, page, "latest");
    let bridge = bridgeAfterLatest(previousNewest, page, existingBridge);
    writeBridge(hostId, groupId, bridge);
    for (let pageNumber = 0; bridge && pageNumber < 40; pageNumber += 1) {
      const older = await client.history(groupId, bridge.before);
      applyPage(hostId, groupId, older, "older");
      bridge = bridgeAfterOlder(bridge, older);
      writeBridge(hostId, groupId, bridge);
    }
  });
}

export function loadOlderHistory(
  client: HostClient,
  hostId: string,
  groupId: string,
) {
  return enqueueJob(hostId, groupId, async () => {
    const current = readHistory(hostId, groupId);
    const oldest = current.messages[0];
    if (!oldest || !current.hasMore) return;
    const page = await client.history(groupId, oldest.sequence);
    applyPage(hostId, groupId, page, "older");
  });
}

export function rememberMessages(
  hostId: string,
  groupId: string,
  messages: readonly MessageValue[],
) {
  const current = readHistory(hostId, groupId);
  writeHistory(
    hostId,
    groupId,
    upsertHistoryMessages(current.messages, current.hasMore, messages),
  );
}

export function readOutbox(hostId: string, groupId: string): OutboxItem[] {
  const key = historyKey(hostId, groupId);
  const hit = outboxCache.get(key);
  if (hit && hit.version === version) return hit.value;
  const rows = appDatabase().getAllSync<{
    group_id: string;
    message_id: string;
    created_at: string;
    json: string;
    error: string | null;
  }>(
    "SELECT group_id, message_id, created_at, json, error FROM outbox WHERE host_id = ? AND group_id = ? ORDER BY created_at, message_id",
    hostId,
    groupId,
  );
  const value: OutboxItem[] = [];
  for (const row of rows) {
    const item = outboxItem(hostId, row);
    if (item) value.push(item);
  }
  outboxCache.set(key, { version, value });
  return value;
}

export function enqueueOutbox(item: OutboxItem) {
  appDatabase().runSync(
    "INSERT INTO outbox (host_id, group_id, message_id, created_at, json, error) VALUES (?, ?, ?, ?, ?, NULL) ON CONFLICT(host_id, message_id) DO UPDATE SET group_id = excluded.group_id, created_at = excluded.created_at, json = excluded.json, error = NULL",
    item.hostId,
    item.groupId,
    item.id,
    item.createdAt,
    JSON.stringify({ text: item.text, files: item.files }),
  );
  publish();
}

function queuedForHost(hostId: string): OutboxItem[] {
  const rows = appDatabase().getAllSync<{
    group_id: string;
    message_id: string;
    created_at: string;
    json: string;
  }>(
    "SELECT group_id, message_id, created_at, json FROM outbox WHERE host_id = ? AND error IS NULL ORDER BY created_at, message_id",
    hostId,
  );
  const value: OutboxItem[] = [];
  for (const row of rows) {
    const item = outboxItem(hostId, row);
    if (item) value.push(item);
  }
  return value;
}

function outboxItem(
  hostId: string,
  row: {
    group_id: string;
    message_id: string;
    created_at: string;
    json: string;
    error?: string | null;
  },
): OutboxItem | null {
  try {
    const body = Schema.decodeUnknownSync(OutboxBody)(JSON.parse(row.json));
    return {
      hostId,
      groupId: row.group_id,
      id: row.message_id,
      text: body.text,
      files: body.files,
      createdAt: row.created_at,
      error: row.error ?? null,
    };
  } catch {
    return null;
  }
}

function deleteOutbox(item: OutboxItem) {
  appDatabase().runSync(
    "DELETE FROM outbox WHERE host_id = ? AND message_id = ?",
    item.hostId,
    item.id,
  );
  publish();
}

function failOutbox(item: OutboxItem, message: string) {
  appDatabase().runSync(
    "UPDATE outbox SET error = ? WHERE host_id = ? AND message_id = ?",
    message,
    item.hostId,
    item.id,
  );
  publish();
}

export function discardFailed(hostId: string, groupId: string) {
  const failed = readOutbox(hostId, groupId).filter((item) => item.error);
  const db = appDatabase();
  db.withTransactionSync(() => {
    for (const item of failed)
      db.runSync(
        "DELETE FROM outbox WHERE host_id = ? AND message_id = ?",
        hostId,
        item.id,
      );
  });
  removePendingFiles(failed.flatMap((item) => item.files));
  publish();
}

export function requeueFailed(hostId: string, groupId: string) {
  appDatabase().runSync(
    "UPDATE outbox SET error = NULL WHERE host_id = ? AND group_id = ? AND error IS NOT NULL",
    hostId,
    groupId,
  );
  publish();
}

export function outboxFailure(error: unknown): "retry" | "fail" {
  if (error instanceof ProtocolError) return "fail";
  if (error instanceof RequestError) {
    if (error.status === 408 || error.status === 429 || error.status >= 500)
      return "retry";
    if (error.status === 409 && !error.message.includes("already in use"))
      return "retry";
    return "fail";
  }
  if (
    error instanceof Error &&
    error.message.includes("no longer on this phone")
  )
    return "fail";
  return "retry";
}

let flushing: Promise<void> | null = null;
let flushAgain = false;
export function flushOutbox(client: HostClient) {
  flushAgain = true;
  if (flushing) return flushing;
  flushing = (async () => {
    while (flushAgain) {
      flushAgain = false;
      await flushHost(client);
    }
  })().finally(() => {
    flushing = null;
  });
  return flushing;
}

async function flushHost(client: HostClient) {
  const hostId = client.connection.hostId;
  for (const item of queuedForHost(hostId)) {
    try {
      for (const file of item.files) {
        const local = new File(file.uri);
        if (!local.exists)
          throw new Error(`${file.metadata.name} is no longer on this phone.`);
        await client.upload(
          item.groupId,
          file.metadata,
          local,
          expoFetch as typeof fetch,
        );
      }
      const message = await client.send(item.groupId, {
        id: item.id,
        text: item.text,
        attachmentIds: item.files.map((file) => file.metadata.id),
      });
      rememberMessages(item.hostId, item.groupId, [message]);
      deleteOutbox(item);
      removePendingFiles(item.files);
    } catch (error) {
      if (outboxFailure(error) === "retry") return;
      failOutbox(item, errorText(error));
    }
  }
}
