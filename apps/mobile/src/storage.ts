import * as SecureStore from "expo-secure-store";
import { Directory, File, Paths } from "expo-file-system";
import * as Crypto from "expo-crypto";
import * as Schema from "effect/Schema";
import { openDatabaseSync, type SQLiteDatabase } from "expo-sqlite";
import {
  Attachment,
  Connections,
  type Connection,
  MAX_FILE_BYTES,
  safeFilename,
  Id,
  type ProfileInput,
} from "@send-thing/contracts";

const connectionKey = "send-thing.connections.v1";
export async function loadConnections(): Promise<Connection[]> {
  const json = await SecureStore.getItemAsync(connectionKey);
  return json
    ? [...Schema.decodeUnknownSync(Connections)(JSON.parse(json))]
    : [];
}
let connectionWrite = Promise.resolve();
export function saveConnections(connections: Connection[]) {
  const encoded = JSON.stringify(connections);
  const next = connectionWrite
    .catch(() => {})
    .then(() => SecureStore.setItemAsync(connectionKey, encoded));
  connectionWrite = next;
  return next;
}

const Selection = Schema.Struct({ hostId: Id, groupId: Schema.NullOr(Id) });
export type Selection = typeof Selection.Type;
export async function loadSelection(): Promise<Selection | null> {
  const json = await SecureStore.getItemAsync("send-thing.selection.v1");
  return json ? Schema.decodeUnknownSync(Selection)(JSON.parse(json)) : null;
}
let selectionWrite = Promise.resolve();
export function saveSelection(selection: Selection) {
  const next = selectionWrite
    .catch(() => {})
    .then(() =>
      SecureStore.setItemAsync(
        "send-thing.selection.v1",
        JSON.stringify(selection),
      ),
    );
  selectionWrite = next;
  return next;
}

export const PendingFile = Schema.Struct({
  metadata: Attachment,
  uri: Schema.String,
});
const Draft = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  files: Schema.Array(PendingFile),
  destination: Schema.NullOr(Schema.String),
  sourceFingerprint: Schema.NullOr(Schema.String),
});
export type Draft = typeof Draft.Type;
export type PendingFile = typeof PendingFile.Type;
const pending = new Directory(Paths.document, "pending-files");
let database: SQLiteDatabase | undefined;
export function appDatabase() {
  if (!database) {
    database = openDatabaseSync("send-thing.sqlite");
    database.execSync(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS drafts (key TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS preferences (key TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS cached_sessions (host_id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS cached_messages (
        host_id TEXT NOT NULL,
        group_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        json TEXT NOT NULL,
        PRIMARY KEY (host_id, message_id)
      );
      CREATE INDEX IF NOT EXISTS cached_messages_seq
        ON cached_messages (host_id, group_id, sequence);
      CREATE TABLE IF NOT EXISTS history_state (
        host_id TEXT NOT NULL,
        group_id TEXT NOT NULL,
        has_more INTEGER NOT NULL,
        bridge_to INTEGER,
        bridge_before INTEGER,
        PRIMARY KEY (host_id, group_id)
      );
      CREATE TABLE IF NOT EXISTS outbox (
        host_id TEXT NOT NULL,
        group_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        json TEXT NOT NULL,
        error TEXT,
        PRIMARY KEY (host_id, message_id)
      );
      CREATE TABLE IF NOT EXISTS cached_previews (
        host_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        link TEXT NOT NULL,
        json TEXT NOT NULL,
        PRIMARY KEY (host_id, message_id)
      );
      CREATE TABLE IF NOT EXISTS cached_images (
        host_id TEXT NOT NULL,
        file_id TEXT NOT NULL,
        name TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        touched INTEGER NOT NULL,
        PRIMARY KEY (host_id, file_id)
      );
    `);
    const historyColumns = database.getAllSync<{ name: string }>(
      "PRAGMA table_info(history_state)",
    );
    if (!historyColumns.some((column) => column.name === "bridge_to")) {
      database.execSync(
        "ALTER TABLE history_state ADD COLUMN bridge_to INTEGER",
      );
      database.execSync(
        "ALTER TABLE history_state ADD COLUMN bridge_before INTEGER",
      );
    }
  }
  return database;
}
function draftsDatabase() {
  return appDatabase();
}

export const profileStorage = {
  read: async (): Promise<unknown | null> => {
    const row = draftsDatabase().getFirstSync<{ json: string }>(
      "SELECT json FROM preferences WHERE key = ?",
      "device-profile",
    );
    return row ? JSON.parse(row.json) : null;
  },
  write: async (profile: ProfileInput) => {
    draftsDatabase().runSync(
      "INSERT INTO preferences VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json",
      "device-profile",
      JSON.stringify(profile),
    );
  },
};

export function emptyDraft(): Draft {
  return {
    id: Crypto.randomUUID(),
    text: "",
    files: [],
    destination: null,
    sourceFingerprint: null,
  };
}
export function loadDraft(key: string): Draft {
  const row = draftsDatabase().getFirstSync<{ json: string }>(
    "SELECT json FROM drafts WHERE key = ?",
    key,
  );
  return row
    ? Schema.decodeUnknownSync(Draft)(JSON.parse(row.json))
    : emptyDraft();
}
export function saveDraft(key: string, draft: Draft) {
  draftsDatabase().runSync(
    "INSERT INTO drafts VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json",
    key,
    JSON.stringify(draft),
  );
}
export function removeDraft(key: string) {
  draftsDatabase().runSync("DELETE FROM drafts WHERE key = ?", key);
}

export async function persistFile(
  uri: string,
  name: string,
  mime: string,
): Promise<PendingFile> {
  const original = new File(uri);
  if (!original.exists)
    throw new Error(`Cannot read ${name}. Share it again from the source app.`);
  if (original.size > MAX_FILE_BYTES)
    throw new Error(`${name} exceeds the 256 MB file limit.`);
  pending.create({ intermediates: true, idempotent: true });
  const id = Crypto.randomUUID();
  const folder = new Directory(pending, id);
  folder.create();
  const file = new File(folder, safeFilename(name));
  await original.copy(file);
  return { metadata: { id, name, mime, size: file.size }, uri: file.uri };
}
export function removePendingFiles(files: readonly PendingFile[]) {
  for (const file of files) {
    if (
      !file.uri.startsWith(
        pending.uri.endsWith("/") ? pending.uri : pending.uri + "/",
      )
    )
      continue;
    const owned = new File(file.uri);
    if (owned.exists) owned.delete();
  }
}
