// Local transcript search. The host has no message search route, so this
// matches the text, sender, and file names already stored on the phone.
export type SearchableMessage = {
  text: string;
  sender: { name: string };
  attachments: readonly { name: string }[];
};

export function messageMatches(
  message: SearchableMessage,
  query: string,
): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  if (message.text.toLowerCase().includes(needle)) return true;
  if (message.sender.name.toLowerCase().includes(needle)) return true;
  return message.attachments.some((file) =>
    file.name.toLowerCase().includes(needle),
  );
}
