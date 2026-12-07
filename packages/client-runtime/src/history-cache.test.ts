import assert from "node:assert/strict";
import test from "node:test";
import type { Message } from "@send-thing/contracts";
import {
  bridgeAfterLatest,
  bridgeAfterOlder,
  mergeHistoryPage,
  newestSequence,
  upsertHistoryMessages,
} from "./history-cache.ts";

const groupId = "group-id-12345678";
const sender = {
  id: "device-id-1234567",
  name: "Ada",
  kind: "phone" as const,
  avatar: null,
};

function message(sequence: number, id = `message-id-${sequence}`): Message {
  return {
    id,
    sequence,
    groupId,
    sender,
    text: String(sequence),
    attachments: [],
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

test("a latest page keeps older cached messages and drops a stale tail", () => {
  const merged = mergeHistoryPage(
    [message(1), message(2), message(99, "message-id-stale")],
    true,
    { messages: [message(2), message(3), message(4)], hasMore: true },
    "latest",
  );
  assert.deepEqual(
    merged.messages.map((item) => item.sequence),
    [1, 2, 3, 4],
  );
  assert.equal(merged.hasMore, true);
});

test("a latest page that reaches the start clears hasMore", () => {
  const merged = mergeHistoryPage(
    [message(8), message(9)],
    true,
    { messages: [message(8), message(9), message(10)], hasMore: false },
    "latest",
  );
  assert.deepEqual(
    merged.messages.map((item) => item.sequence),
    [8, 9, 10],
  );
  assert.equal(merged.hasMore, false);
});

test("a latest page at the start drops cached messages the host no longer has", () => {
  const merged = mergeHistoryPage(
    [message(1), message(2)],
    true,
    { messages: [message(8), message(9)], hasMore: false },
    "latest",
  );
  assert.deepEqual(
    merged.messages.map((item) => item.sequence),
    [8, 9],
  );
  assert.equal(merged.hasMore, false);
});

test("an empty latest page clears the group", () => {
  const merged = mergeHistoryPage(
    [message(1)],
    true,
    { messages: [], hasMore: false },
    "latest",
  );
  assert.deepEqual(merged.messages, []);
  assert.equal(merged.hasMore, false);
});

test("an older page extends the head and can finish history", () => {
  const more = mergeHistoryPage(
    [message(100)],
    true,
    { messages: [message(40), message(50)], hasMore: true },
    "older",
  );
  assert.deepEqual(
    more.messages.map((item) => item.sequence),
    [40, 50, 100],
  );
  assert.equal(more.hasMore, true);
  const done = mergeHistoryPage(
    more.messages,
    more.hasMore,
    { messages: [message(1)], hasMore: false },
    "older",
  );
  assert.equal(done.hasMore, false);
  assert.equal(done.messages[0]?.sequence, 1);
});

test("an empty older page means the start is already loaded", () => {
  const merged = mergeHistoryPage(
    [message(4)],
    true,
    { messages: [], hasMore: false },
    "older",
  );
  assert.equal(merged.messages.length, 1);
  assert.equal(merged.hasMore, false);
});

test("a sent message is inserted without dropping cached history", () => {
  const merged = upsertHistoryMessages([message(1), message(2)], true, [
    message(5),
  ]);
  assert.deepEqual(
    merged.messages.map((item) => item.sequence),
    [1, 2, 5],
  );
  assert.equal(merged.hasMore, true);
  assert.equal(newestSequence(merged.messages), 5);
});

test("a gap keeps a resume cursor and the next launch continues it", () => {
  const latest = { messages: [message(40), message(41)], hasMore: true };
  const started = bridgeAfterLatest(12, latest, null);
  assert.deepEqual(started, { to: 12, before: 40 });
  const resumed = bridgeAfterOlder(started!, {
    messages: [message(20), message(30)],
    hasMore: true,
  });
  assert.deepEqual(resumed, { to: 12, before: 20 });
  assert.deepEqual(bridgeAfterLatest(41, latest, resumed), {
    to: 12,
    before: 20,
  });
  assert.equal(
    bridgeAfterOlder(resumed!, {
      messages: [message(11), message(18)],
      hasMore: true,
    }),
    null,
  );
});

test("a page that jumps past an unfinished walk restarts at the new tip", () => {
  const bridge = bridgeAfterLatest(
    80,
    { messages: [message(200), message(220)], hasMore: true },
    { to: 12, before: 40 },
  );
  assert.deepEqual(bridge, { to: 12, before: 200 });
});

test("the first page of an empty cache does not open a bridge", () => {
  assert.equal(
    bridgeAfterLatest(
      null,
      { messages: [message(4), message(5)], hasMore: true },
      null,
    ),
    null,
  );
});
