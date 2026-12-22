// The conversations and texts the reader serves, and how a row of the database
// becomes one. Codes are removed from a text before it is cut.
import { read } from "../message-text.ts";
import { isoAt } from "./instant.ts";
import type { RawConversation, RawText } from "./store.ts";

/** The longest text served, in characters. A longer one is cut and marked
 * `truncated`. */
export const MAX_TEXT_CHARACTERS = 4_000;

/** Which list Messages shows a conversation in, from `chat.is_filtered`. */
const listOf = (code: bigint | null) =>
  code === null || code === 0n
    ? "main"
    : code === 1n
      ? "unknownSenders"
      : code === 2n
        ? "junk"
        : "other";

const SERVICES = new Map([
  ["iMessage", "iMessage"],
  ["SMS", "SMS"],
  ["rcs", "RCS"],
  ["RCS", "RCS"],
  ["iMessageLite", "satellite"],
]);

/** The service a text went over. */
const serviceOf = (name: string | null) =>
  SERVICES.get(
    (name ?? "").replace(/^\p{White_Space}+|\p{White_Space}+$/gu, ""),
  ) ?? "other";

export const conversationOf = (raw: RawConversation) => ({
  id: raw.id,
  isGroup: raw.people > 1n,
  list: listOf(raw.list),
  blocked: raw.blocked === 1n,
  groupName: /\P{White_Space}/u.test(raw.groupName ?? "")
    ? raw.groupName
    : null,
  /** The other participants' phone numbers, email addresses or sender names. */
  participants: raw.participants,
  /** The newest text's service and time. */
  service: serviceOf(raw.service),
  lastTextAt: isoAt(raw.at),
  unreadCount: raw.unread,
});

/** What an agent sees of a text's body. Codes are removed by the rule for its
 * sender. `participants` are the conversation's other participants. */
const bodyOf = (raw: RawText, participants: ReadonlyArray<string>) => {
  const body = read(
    raw.text,
    raw.body,
    raw.fromMe
      ? { kind: "user", to: participants }
      : { kind: "other", from: raw.sender },
  );
  switch (body.status) {
    case "unreadable":
      return { text: null, textStatus: "unreadable", truncated: false };
    case "code":
      return { text: null, textStatus: "codeRemoved", truncated: false };
    case "text": {
      // By character, so that the cut never splits one in two.
      const characters = Array.from(body.text);
      const truncated = characters.length > MAX_TEXT_CHARACTERS;
      return {
        text: truncated
          ? characters.slice(0, MAX_TEXT_CHARACTERS).join("")
          : body.text,
        textStatus: "text",
        truncated,
      };
    }
  }
};

export const textOf = (raw: RawText, participants: ReadonlyArray<string>) => ({
  id: raw.id,
  sentAt: isoAt(raw.at),
  fromMe: raw.fromMe,
  /** The sender's address, or null for a text the user sent. */
  sender: raw.fromMe ? null : raw.sender,
  service: serviceOf(raw.service),
  /** Whether the user has read it, or null for a text the user sent. */
  isRead: raw.fromMe ? null : raw.isRead,
  ...bodyOf(raw, participants),
  attachments: raw.attachments,
});
