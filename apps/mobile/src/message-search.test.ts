import assert from "node:assert/strict";
import test from "node:test";
import { messageMatches, type SearchableMessage } from "./message-search.ts";

const message: SearchableMessage = {
  text: "Hello from the cabin",
  sender: { name: "Ada" },
  attachments: [{ name: "Map.pdf" }],
};

test("a blank query keeps every message", () => {
  assert.equal(messageMatches(message, "  "), true);
});

test("message text matches regardless of case", () => {
  assert.equal(messageMatches(message, "CABIN"), true);
  assert.equal(messageMatches(message, "missing"), false);
});

test("the sender name matches", () => {
  assert.equal(messageMatches(message, "ada"), true);
});

test("an attachment name matches", () => {
  assert.equal(messageMatches(message, "map.pdf"), true);
});
