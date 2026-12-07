import { Directory, File, Paths } from "expo-file-system";
import type { Attachment } from "@send-thing/contracts";
import type { HostClient } from "@send-thing/client-runtime/client";
import { appDatabase } from "./storage.ts";

// Original photos stay on disk so a process restart does not download them again.
// One gibibyte keeps a long photo thread without filling the phone.
const byteLimit = 1024 * 1024 * 1024;
const root = new Directory(Paths.document, "image-cache");
const inflight = new Map<string, Promise<string | null>>();
let active = 0;
const waiters: (() => void)[] = [];

function directory(hostId: string) {
  return new Directory(root, hostId);
}

function releaseSlot() {
  const next = waiters.shift();
  if (next) next();
  else active -= 1;
}

async function withSlot<T>(run: () => Promise<T>) {
  if (active >= 3) await new Promise<void>((resolve) => waiters.push(resolve));
  else active += 1;
  try {
    return await run();
  } finally {
    releaseSlot();
  }
}

export function touchCachedImage(hostId: string, fileId: string) {
  appDatabase().runSync(
    "UPDATE cached_images SET touched = ? WHERE host_id = ? AND file_id = ?",
    Date.now(),
    hostId,
    fileId,
  );
}

export function cachedImageUri(
  hostId: string,
  fileId: string,
  size: number,
): string | null {
  const row = appDatabase().getFirstSync<{ name: string; bytes: number }>(
    "SELECT name, bytes FROM cached_images WHERE host_id = ? AND file_id = ?",
    hostId,
    fileId,
  );
  if (!row || row.bytes !== size) return null;
  const file = new File(directory(hostId), row.name);
  if (!file.exists || file.size !== size) return null;
  return file.uri;
}

export function ensureCachedImage(client: HostClient, file: Attachment) {
  const hostId = client.connection.hostId;
  const existing = cachedImageUri(hostId, file.id, file.size);
  if (existing) return Promise.resolve(existing);
  const key = `${hostId}/${file.id}`;
  const pending = inflight.get(key);
  if (pending) return pending;
  const task = withSlot(() => download(client, file)).finally(() => {
    inflight.delete(key);
  });
  inflight.set(key, task);
  return task;
}

async function download(client: HostClient, file: Attachment) {
  const hostId = client.connection.hostId;
  const existing = cachedImageUri(hostId, file.id, file.size);
  if (existing) return existing;
  const folder = directory(hostId);
  folder.create({ intermediates: true, idempotent: true });
  const partial = new File(folder, `${file.id}.partial`);
  if (partial.exists) partial.delete();
  try {
    const downloaded = await File.downloadFileAsync(
      client.fileUrl(file.id),
      partial,
      { headers: client.fileHeaders() },
    );
    if (downloaded.size !== file.size) {
      if (downloaded.exists) downloaded.delete();
      return null;
    }
    const destination = new File(folder, file.id);
    if (destination.exists) destination.delete();
    downloaded.moveSync(destination);
    const db = appDatabase();
    db.runSync(
      `INSERT INTO cached_images (host_id, file_id, name, bytes, touched)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(host_id, file_id) DO UPDATE SET
         name = excluded.name,
         bytes = excluded.bytes,
         touched = excluded.touched`,
      hostId,
      file.id,
      file.id,
      file.size,
      Date.now(),
    );
    evict();
    return destination.uri;
  } catch (error) {
    if (partial.exists) partial.delete();
    console.warn("Could not cache image", error);
    return null;
  }
}

function evict() {
  const db = appDatabase();
  const total = db.getFirstSync<{ bytes: number }>(
    "SELECT COALESCE(SUM(bytes), 0) AS bytes FROM cached_images",
  );
  let used = total?.bytes ?? 0;
  if (used <= byteLimit) return;
  const rows = db.getAllSync<{
    host_id: string;
    file_id: string;
    name: string;
    bytes: number;
  }>(
    "SELECT host_id, file_id, name, bytes FROM cached_images ORDER BY touched",
  );
  for (const row of rows) {
    if (used <= byteLimit) break;
    removeFile(row.host_id, row.name);
    db.runSync(
      "DELETE FROM cached_images WHERE host_id = ? AND file_id = ?",
      row.host_id,
      row.file_id,
    );
    used -= row.bytes;
  }
}

export function forgetCachedImage(hostId: string, fileId: string) {
  const row = appDatabase().getFirstSync<{ name: string }>(
    "SELECT name FROM cached_images WHERE host_id = ? AND file_id = ?",
    hostId,
    fileId,
  );
  if (row) removeFile(hostId, row.name);
  const partial = new File(directory(hostId), `${fileId}.partial`);
  if (partial.exists) partial.delete();
  appDatabase().runSync(
    "DELETE FROM cached_images WHERE host_id = ? AND file_id = ?",
    hostId,
    fileId,
  );
}

function removeFile(hostId: string, name: string) {
  const file = new File(directory(hostId), name);
  if (file.exists) file.delete();
}
