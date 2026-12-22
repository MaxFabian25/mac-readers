// Every statement the reader runs. Each is a constant, and `store.ts` runs
// nothing else, so no request can put words into one.
//
// A text is a `message` row with `item_type` 0 and no
// `associated_message_type`, so reactions and group events are left out, and
// so is everything in Recently Deleted. `at` is a text's time in nanoseconds
// since 2001-01-01 UTC. Rows written before macOS 10.13 hold seconds, told
// apart at 1,000,000,000,000.

/** What each connection is told before it reads: refuse every write, and keep
 * temporary tables in memory so that no text reaches a temporary file. */
export const SETTINGS = [
  "PRAGMA query_only = 1",
  "PRAGMA temp_store = MEMORY",
] as const;

/** Whether `query_only` is on. */
export const QUERY_ONLY = "PRAGMA query_only";

/** How the database stores a text. */
export const ENCODING = "PRAGMA encoding";

/** Whether the database opens and its `message` table reads. */
export const PROBE = "SELECT 1 FROM message LIMIT 1";

/** A column as the bytes it is stored in, because a text may not be UTF-8.
 * Null for a number. */
const bytes = (column: string, name: string) =>
  `CASE WHEN typeof(${column}) IN ('text', 'blob') THEN CAST(${column} AS BLOB) END AS ${name}`;

/** One page of conversations, newest text first. `?1` is the earliest `at` to
 * include, `?2` and `?3` the cursor's `at` and id, `?4` the row count, and `?5`
 * whether to include the conversations that Messages keeps out of the main
 * list, and blocked ones. */
export const CONVERSATIONS = `WITH texts AS (
    SELECT j.chat_id AS chat_id, m.ROWID AS id,
        MAX(0, CASE WHEN m.date >= 1000000000000 THEN m.date ELSE m.date * 1000000000 END) AS at,
        m.service AS service, m.is_from_me AS from_me, m.is_read AS is_read
    FROM chat_message_join AS j JOIN message AS m ON m.ROWID = j.message_id
    WHERE m.item_type = 0 AND COALESCE(m.associated_message_type, 0) = 0
        AND NOT EXISTS (
            SELECT 1 FROM chat_recoverable_message_join AS d
            WHERE d.chat_id = j.chat_id AND d.message_id = j.message_id
        )
),
newest AS (
    SELECT chat_id, at, service,
        ROW_NUMBER() OVER (PARTITION BY chat_id ORDER BY at DESC, id DESC) AS place
    FROM texts
),
unread AS (
    SELECT chat_id, COUNT(*) AS count
    FROM texts
    WHERE from_me = 0 AND is_read = 0
    GROUP BY chat_id
),
people AS (
    SELECT chat_id, COUNT(*) AS count
    FROM chat_handle_join
    GROUP BY chat_id
)
SELECT c.ROWID AS id, ${bytes("c.display_name", "groupName")},
    c.is_filtered AS list, c.is_blackholed AS blocked,
    COALESCE(people.count, 0) AS people, newest.at AS at,
    ${bytes("newest.service", "service")},
    COALESCE(unread.count, 0) AS unread
FROM chat AS c
JOIN newest ON newest.chat_id = c.ROWID AND newest.place = 1
LEFT JOIN unread ON unread.chat_id = c.ROWID
LEFT JOIN people ON people.chat_id = c.ROWID
WHERE (?1 IS NULL OR newest.at >= ?1)
    AND (?2 IS NULL OR newest.at < ?2 OR (newest.at = ?2 AND c.ROWID < ?3))
    AND (?5 OR (COALESCE(c.is_filtered, 0) = 0 AND COALESCE(c.is_blackholed, 0) = 0))
ORDER BY newest.at DESC, c.ROWID DESC
LIMIT ?4`;

/** The other participants' addresses in conversation `?1`. */
export const PARTICIPANTS = `SELECT ${bytes("h.id", "address")}
FROM chat_handle_join AS j
JOIN handle AS h ON h.ROWID = j.handle_id
WHERE j.chat_id = ?1
ORDER BY h.ROWID`;

/** Whether conversation `?1` is filtered or blocked; no row if there is none. */
export const CONVERSATION = `SELECT COALESCE(is_filtered, 0) <> 0 OR COALESCE(is_blackholed, 0) <> 0 AS filtered
FROM chat WHERE ROWID = ?1`;

/** One page of conversation `?1`'s texts, newest first. `?2` is the earliest
 * `at` to include, `?3` and `?4` the cursor's `at` and id, `?5` the row
 * count. */
export const TEXTS = `WITH texts AS (
    SELECT m.ROWID AS id,
        MAX(0, CASE WHEN m.date >= 1000000000000 THEN m.date ELSE m.date * 1000000000 END) AS at,
        m.is_from_me AS from_me, m.handle_id AS handle_id, m.service AS service,
        m.is_read AS is_read
    FROM chat_message_join AS j JOIN message AS m ON m.ROWID = j.message_id
    WHERE j.chat_id = ?1 AND m.item_type = 0 AND COALESCE(m.associated_message_type, 0) = 0
        AND NOT EXISTS (
            SELECT 1 FROM chat_recoverable_message_join AS d
            WHERE d.chat_id = ?1 AND d.message_id = j.message_id
        )
),
page AS (
    SELECT * FROM texts
    WHERE (?2 IS NULL OR at >= ?2)
        AND (?3 IS NULL OR at < ?3 OR (at = ?3 AND id < ?4))
    ORDER BY at DESC, id DESC
    LIMIT ?5
)
SELECT page.id AS id, page.at AS at, page.from_me AS fromMe,
    ${bytes("h.id", "sender")}, ${bytes("page.service", "service")},
    page.is_read AS isRead, ${bytes("m.text", "text")},
    ${bytes("m.attributedBody", "body")}
FROM page
JOIN message AS m ON m.ROWID = page.id
LEFT JOIN handle AS h ON h.ROWID = page.handle_id
ORDER BY page.at DESC, page.id DESC`;

/** The name and type of each attachment of text `?1`. */
export const ATTACHMENTS = `SELECT ${bytes("a.transfer_name", "name")},
    ${bytes("a.mime_type", "mime")}, ${bytes("a.uti", "uti")}
FROM message_attachment_join AS j
JOIN attachment AS a ON a.ROWID = j.attachment_id
WHERE j.message_id = ?1
ORDER BY a.ROWID`;

/** The statements that read data, prepared at each open to check the schema. */
export const READS = [
  PROBE,
  CONVERSATIONS,
  PARTICIPANTS,
  CONVERSATION,
  TEXTS,
  ATTACHMENTS,
] as const;
