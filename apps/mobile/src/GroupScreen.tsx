import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useFocusEffect, usePreventRemove } from "@react-navigation/native";
import { FlatList, View } from "react-native";
import { createChatFollow } from "@send-thing/client-runtime/chat-follow";
import { ConnectionStatus } from "./components/ConnectionStatus.tsx";
import {
  KeyboardStickyView,
  useKeyboardState,
} from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Crypto from "expo-crypto";
import { File } from "expo-file-system";
import { fetch as expoFetch } from "expo/fetch";
import { type Device, type Message } from "@send-thing/contracts";
import { errorText, type HostClient } from "@send-thing/client-runtime/client";
import { useApp } from "./app-context.ts";
import {
  discardFailed,
  enqueueOutbox,
  flushOutbox,
  outboxFailure,
  rememberMessages,
  requeueFailed,
  type OutboxItem,
} from "./history-db.ts";
import {
  useCachedSession,
  useLocalHistory,
  useOutbox,
} from "./use-local-history.ts";
import { AppText, Button, ErrorNotice, useTheme } from "./ui.tsx";
import { Composer } from "./components/Composer.tsx";
import { MessageRow } from "./components/MessageRow.tsx";
import { messageMatches } from "./message-search.ts";
import { pickAttachments, type AttachmentSource } from "./attachments.ts";
import {
  emptyDraft,
  loadDraft,
  removeDraft,
  removePendingFiles,
  saveDraft,
  type Draft,
} from "./storage.ts";

export function GroupChat({
  groupId,
  incoming,
  header,
  query,
}: {
  groupId: string;
  incoming: boolean;
  header: ReactNode;
  query: string;
}) {
  const { host, setIncoming, setSending } = useApp();
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const keyboardHeight = useKeyboardState((state) => state.height);
  const [composerHeight, setComposerHeight] = useState(0);
  const bottomSpace =
    composerHeight + Math.max(0, keyboardHeight - insets.bottom);
  const cached = useCachedSession(host.client?.connection.hostId);
  const group =
    host.session?.groups.find((g) => g.id === groupId) ??
    cached?.groups.find((g) => g.id === groupId);
  const key = incoming
    ? "incoming"
    : `${host.client?.connection.hostId}_${groupId}`;
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);
  const history = useLocalHistory(
    host.client,
    group?.id,
    host.revision,
    host.status === "online",
  );
  const outbox = useOutbox(host.client?.connection.hostId, group?.id);
  const sender = selfDevice(
    host.session?.device ?? cached?.device,
    host.client,
  );
  const rows = transcriptRows(history.messages, outbox, sender);
  const queryRef = useRef(query);
  queryRef.current = query;
  const searching = query.trim().length > 0;
  const visible = searching
    ? rows.filter((row) => messageMatches(row, query))
    : rows;
  // Newest first, so an inverted list opens on the latest message. Chasing
  // scrollToEnd walks every cell while its height is still being measured.
  const displayed = visible.slice().reverse();
  const showConnectionPill = rows.length > 0 && host.status !== "online";
  const list = useRef<FlatList<TranscriptRow>>(null);
  const [follow] = useState(createChatFollow);
  const scrollGesture = useRef(false);
  const scrollFrame = useRef<number | null>(null);
  const scrollToLatest = useCallback(() => {
    if (queryRef.current.trim()) return;
    if (scrollFrame.current !== null) return;
    scrollFrame.current = requestAnimationFrame(() => {
      scrollFrame.current = null;
      if (queryRef.current.trim() || !follow.active) return;
      list.current?.scrollToOffset({ offset: 0, animated: false });
    });
  }, [follow]);
  useEffect(() => {
    if (query.trim()) {
      follow.pause();
      list.current?.scrollToOffset({ offset: 0, animated: false });
      return;
    }
    follow.resume();
    scrollToLatest();
  }, [query, follow, scrollToLatest]);
  useEffect(
    () => () => {
      if (scrollFrame.current !== null)
        cancelAnimationFrame(scrollFrame.current);
    },
    [],
  );
  useEffect(scrollToLatest, [rows.at(-1)?.id, bottomSpace, scrollToLatest]);
  const [headerHeight, setHeaderHeight] = useState(54);
  usePreventRemove(busy || picking, () =>
    setError("Finish attaching or sending before leaving the group."),
  );
  useFocusEffect(
    useCallback(() => {
      setLoaded(false);
      try {
        let current = loadDraft(key);
        const destination = `${host.client?.connection.hostId}_${groupId}`;
        if (current.destination !== destination) {
          current = {
            ...current,
            destination,
            id: Crypto.randomUUID(),
            files: current.files.map((file) => ({
              ...file,
              metadata: { ...file.metadata, id: Crypto.randomUUID() },
            })),
          };
          saveDraft(key, current);
        }
        setDraft(current);
        setLoaded(true);
      } catch (e) {
        setError(errorText(e));
      }
    }, [key, host.client, groupId]),
  );

  function update(next: Draft) {
    try {
      saveDraft(key, next);
      setDraft(next);
      if (incoming) setIncoming(next);
      return true;
    } catch (error) {
      setError(errorText(error));
      return false;
    }
  }
  async function attach(source: AttachmentSource) {
    if (busy || picking || !loaded) return;
    setPicking(true);
    setSending(true);
    setError(null);
    try {
      const files = await pickAttachments(source, 16 - draft.files.length);
      if (!files.length) return;
      const saved = update({
        ...draft,
        id: Crypto.randomUUID(),
        files: [...draft.files, ...files],
      });
      if (!saved) removePendingFiles(files);
    } catch (error) {
      setError(errorText(error));
    } finally {
      setPicking(false);
      setSending(false);
    }
  }
  function queueSend() {
    if (!host.client || !group) return;
    const item: OutboxItem = {
      hostId: host.client.connection.hostId,
      groupId: group.id,
      id: draft.id,
      text: draft.text,
      files: draft.files,
      createdAt: new Date().toISOString(),
      error: null,
    };
    enqueueOutbox(item);
    removeDraft(key);
    setDraft({
      ...emptyDraft(),
      destination: `${host.client.connection.hostId}_${group.id}`,
    });
    follow.resume();
    scrollToLatest();
    if (incoming) setIncoming(null);
    if (host.status === "online") void flushOutbox(host.client);
  }
  async function send() {
    if (
      !host.client ||
      !group ||
      busy ||
      picking ||
      !loaded ||
      (!draft.text.trim() && !draft.files.length)
    )
      return;
    if (host.status !== "online") {
      try {
        queueSend();
      } catch (reason) {
        setError(errorText(reason));
      }
      return;
    }
    setBusy(true);
    setSending(true);
    setError(null);
    try {
      for (const file of draft.files) {
        setProgress(`Uploading ${file.metadata.name}…`);
        await host.client.upload(
          group.id,
          file.metadata,
          new File(file.uri),
          expoFetch as typeof fetch,
        );
      }
      setProgress("Sending…");
      const message = await host.client.send(group.id, {
        id: draft.id,
        text: draft.text,
        attachmentIds: draft.files.map((file) => file.metadata.id),
      });
      rememberMessages(host.client.connection.hostId, group.id, [message]);
      removeDraft(key);
      const completedFiles = draft.files;
      setDraft({
        ...emptyDraft(),
        destination: `${host.client.connection.hostId}_${group.id}`,
      });
      follow.resume();
      scrollToLatest();
      removePendingFiles(completedFiles);
      if (incoming) setIncoming(null);
    } catch (reason) {
      if (outboxFailure(reason) === "retry") {
        try {
          queueSend();
          setError(null);
        } catch (queueError) {
          setError(errorText(queueError));
        }
      } else setError(errorText(reason));
    } finally {
      setBusy(false);
      setSending(false);
      setProgress(null);
    }
  }
  if (!host.client || !group)
    return (
      <View style={{ padding: 20 }}>
        <AppText>This group is no longer available on this host.</AppText>
      </View>
    );
  return (
    <View
      style={{ flex: 1, overflow: "hidden", backgroundColor: theme.header }}
    >
      <View
        style={{
          position: "absolute",
          top: insets.top + headerHeight,
          bottom: 0,
          left: 0,
          right: 0,
          borderTopLeftRadius: 28,
          borderTopRightRadius: 28,
          overflow: "hidden",
          backgroundColor: theme.canvas,
        }}
      >
        <FlatList
          ref={list}
          inverted={displayed.length > 0}
          style={{ flex: 1 }}
          data={displayed}
          keyExtractor={(message) => message.id}
          contentContainerStyle={
            displayed.length > 0
              ? {
                  paddingHorizontal: 10,
                  // The inverted content start is the visual bottom, above the composer.
                  paddingTop: bottomSpace + 12,
                  paddingBottom: 4,
                  flexGrow: 1,
                }
              : {
                  paddingHorizontal: 10,
                  paddingBottom: bottomSpace + 12,
                  paddingTop: 4,
                  flexGrow: 1,
                }
          }
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          scrollIndicatorInsets={{ top: insets.top, bottom: bottomSpace }}
          onScrollBeginDrag={() => {
            scrollGesture.current = true;
            follow.pause();
          }}
          onScrollEndDrag={() => {
            scrollGesture.current = false;
          }}
          onMomentumScrollBegin={() => {
            scrollGesture.current = true;
          }}
          onMomentumScrollEnd={() => {
            scrollGesture.current = false;
          }}
          onScroll={(event) => {
            if (queryRef.current.trim()) return;
            const { contentOffset, contentSize, layoutMeasurement } =
              event.nativeEvent;
            const max = Math.max(
              0,
              contentSize.height - layoutMeasurement.height,
            );
            follow.onScroll(
              max - contentOffset.y,
              contentSize.height,
              layoutMeasurement.height,
              scrollGesture.current,
            );
          }}
          scrollEventThrottle={16}
          ListFooterComponent={
            history.hasMore ? (
              <Button
                label="Earlier messages"
                busy={history.loadingMore}
                onPress={() => {
                  follow.pause();
                  void history.loadMore();
                }}
              />
            ) : undefined
          }
          ListEmptyComponent={
            searching && (rows.length > 0 || host.status === "online") ? (
              <AppText
                style={{
                  color: theme.muted,
                  textAlign: "center",
                  marginTop: 30,
                }}
              >
                {rows.length === 0 && history.syncing
                  ? "Loading messages…"
                  : history.hasMore
                    ? "No messages on this phone match."
                    : "No messages match."}
              </AppText>
            ) : host.status !== "online" ? (
              <ConnectionStatus
                host={host}
                label={host.client.connection.label}
                onRetry={() => host.client?.reconnect()}
              />
            ) : (
              <AppText
                style={{
                  color: theme.muted,
                  textAlign: "center",
                  marginTop: 30,
                }}
              >
                {history.syncing
                  ? "Loading messages…"
                  : "Send a message or attach a file."}
              </AppText>
            )
          }
          renderItem={({ item, index }) => (
            <MessageRow
              message={item}
              previous={displayed[index + 1]}
              own={item.pending || item.sender.id === sender?.id}
              client={host.client!}
              localUris={item.localUris}
              pendingLabel={item.pendingLabel}
            />
          )}
        />
        {showConnectionPill && (
          <View
            pointerEvents="box-none"
            style={{
              position: "absolute",
              top: 10,
              left: 16,
              right: 16,
              alignItems: "center",
            }}
          >
            <ConnectionStatus
              compact
              host={host}
              label={host.client.connection.label}
              onRetry={() => host.client?.reconnect()}
            />
          </View>
        )}
      </View>
      <View
        style={{
          position: "absolute",
          top: insets.top,
          left: 0,
          right: 0,
          zIndex: 2,
          height: headerHeight,
          overflow: "hidden",
        }}
      >
        <View
          onLayout={(event) => setHeaderHeight(event.nativeEvent.layout.height)}
        >
          {header}
        </View>
      </View>
      <KeyboardStickyView
        pointerEvents="box-none"
        offset={{ closed: 0, opened: insets.bottom }}
        style={{ position: "absolute", bottom: 0, left: 0, right: 0 }}
      >
        <View
          onLayout={(event) =>
            setComposerHeight(event.nativeEvent.layout.height)
          }
          style={{
            backgroundColor: theme.canvas,
            paddingHorizontal: 12,
            paddingBottom: 8,
            paddingTop: 4,
            gap: 8,
          }}
        >
          <ErrorNotice error={error ?? history.error} />
          {outbox.some((item) => item.error) && host.client && group && (
            <View style={{ flexDirection: "row", gap: 8 }}>
              <Button
                label="Retry unsent"
                disabled={busy}
                onPress={() => {
                  requeueFailed(host.client!.connection.hostId, group.id);
                  if (host.status === "online") void flushOutbox(host.client!);
                }}
              />
              <Button
                label="Discard unsent"
                disabled={busy}
                onPress={() => {
                  discardFailed(host.client!.connection.hostId, group.id);
                }}
              />
            </View>
          )}
          {incoming && (
            <Button
              label="Discard incoming share"
              disabled={busy || picking}
              onPress={() => {
                try {
                  removeDraft("incoming");
                  removePendingFiles(draft.files);
                  setIncoming(null);
                } catch (e) {
                  setError(errorText(e));
                }
              }}
            />
          )}
          {progress && (
            <AppText
              accessibilityLiveRegion="polite"
              style={{ fontSize: 12, color: theme.muted }}
            >
              {progress}
            </AppText>
          )}
          <Composer
            text={draft.text}
            files={draft.files}
            disabled={busy || picking || !loaded}
            sending={busy}
            canSend={Boolean(draft.text.trim() || draft.files.length)}
            onChangeText={(text) =>
              update({ ...draft, id: Crypto.randomUUID(), text })
            }
            onPick={(source) => void attach(source)}
            onSend={() => void send()}
            onRemove={(file) => {
              if (
                update({
                  ...draft,
                  id: Crypto.randomUUID(),
                  files: draft.files.filter((f) => f !== file),
                })
              ) {
                try {
                  removePendingFiles([file]);
                } catch (error) {
                  setError(errorText(error));
                }
              }
            }}
          />
        </View>
      </KeyboardStickyView>
    </View>
  );
}

type TranscriptRow = Message & {
  pending?: boolean;
  pendingLabel?: string;
  localUris?: Record<string, string>;
};

function selfDevice(
  device: Device | undefined,
  client: HostClient | null,
): Device | null {
  if (device) return device;
  if (!client) return null;
  return {
    id: client.connection.deviceId ?? "local-device-sender",
    name: "This phone",
    kind: "phone",
    avatar: null,
  };
}

function transcriptRows(
  messages: readonly Message[],
  outbox: readonly OutboxItem[],
  sender: Device | null,
): TranscriptRow[] {
  const known = new Set(messages.map((message) => message.id));
  const pending: TranscriptRow[] = [];
  for (const item of outbox) {
    if (known.has(item.id) || !sender) continue;
    pending.push({
      id: item.id,
      sequence: 0,
      groupId: item.groupId,
      sender,
      text: item.text,
      attachments: item.files.map((file) => file.metadata),
      createdAt: item.createdAt,
      pending: true,
      pendingLabel: item.error ?? "Waiting to send",
      localUris: Object.fromEntries(
        item.files.map((file) => [file.metadata.id, file.uri]),
      ),
    });
  }
  return [...messages, ...pending];
}
