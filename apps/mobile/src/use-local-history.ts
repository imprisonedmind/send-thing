import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { HostClient } from "@send-thing/client-runtime/client";
import { errorText } from "@send-thing/client-runtime/client";
import {
  loadOlderHistory,
  readCachedSession,
  readHistory,
  readOutbox,
  subscribeLocalStore,
  syncGroupHistory,
} from "./history-db.ts";

const emptyHistory = { messages: [], hasMore: false };
const noOutbox: ReturnType<typeof readOutbox> = [];

export function useCachedSession(hostId: string | undefined) {
  return useSyncExternalStore(subscribeLocalStore, () =>
    hostId ? readCachedSession(hostId) : null,
  );
}

export function useOutbox(
  hostId: string | undefined,
  groupId: string | undefined,
) {
  return useSyncExternalStore(subscribeLocalStore, () =>
    hostId && groupId ? readOutbox(hostId, groupId) : noOutbox,
  );
}

export function useLocalHistory(
  client: HostClient | null,
  groupId: string | undefined,
  revision: number,
  online: boolean,
) {
  const hostId = client?.connection.hostId;
  const history = useSyncExternalStore(subscribeLocalStore, () =>
    hostId && groupId ? readHistory(hostId, groupId) : emptyHistory,
  );
  const [error, setError] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const generation = useRef(0);
  useEffect(() => {
    if (!online || !client || !hostId || !groupId) return;
    const token = generation.current + 1;
    generation.current = token;
    setSyncing(true);
    void syncGroupHistory(client, hostId, groupId).then(
      () => {
        if (generation.current === token) {
          setError(null);
          setSyncing(false);
        }
      },
      (reason: unknown) => {
        if (generation.current === token) {
          setError(errorText(reason));
          setSyncing(false);
        }
      },
    );
  }, [online, client, hostId, groupId, revision]);
  const loadMore = async () => {
    if (!client || !hostId || !groupId || loadingMore || !history.hasMore)
      return;
    if (!online) {
      setError("Connect to load earlier messages.");
      return;
    }
    setLoadingMore(true);
    try {
      await loadOlderHistory(client, hostId, groupId);
      setError(null);
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setLoadingMore(false);
    }
  };
  return { ...history, error, syncing, loadingMore, loadMore };
}
