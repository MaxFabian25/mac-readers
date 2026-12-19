//! Every statement the reader runs. [`crate::store::open`] prepares each one
//! under an authorizer that lets a statement only read.
//!
//! A text is a `message` row with `item_type` 0 and no
//! `associated_message_type`, so reactions and group events are left out, and
//! so is everything in Recently Deleted. `at` is a text's time in nanoseconds
//! since 2001-01-01 UTC. Rows written before macOS 10.13 hold seconds, told
//! apart at 1,000,000,000,000.

/// Whether the database opens and its `message` table reads.
pub const PROBE: &str = "SELECT 1 FROM message LIMIT 1";

/// One page of conversations, newest text first. `?1` is the earliest `at` to
/// include, `?2` and `?3` the cursor's `at` and id, `?4` the row count, and
/// `?5` whether to include the conversations that Messages keeps out of the
/// main list, and blocked ones.
pub const CONVERSATIONS: &str = r"WITH texts AS (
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
SELECT c.ROWID AS id, c.display_name, c.is_filtered, c.is_blackholed,
    COALESCE(people.count, 0), newest.at AS at, newest.service,
    COALESCE(unread.count, 0)
FROM chat AS c
JOIN newest ON newest.chat_id = c.ROWID AND newest.place = 1
LEFT JOIN unread ON unread.chat_id = c.ROWID
LEFT JOIN people ON people.chat_id = c.ROWID
WHERE (?1 IS NULL OR at >= ?1)
    AND (?2 IS NULL OR at < ?2 OR (at = ?2 AND c.ROWID < ?3))
    AND (?5 OR (COALESCE(c.is_filtered, 0) = 0 AND COALESCE(c.is_blackholed, 0) = 0))
ORDER BY at DESC, id DESC
LIMIT ?4";

/// The other participants' addresses in conversation `?1`.
pub const PARTICIPANTS: &str = r"SELECT h.id
FROM chat_handle_join AS j
JOIN handle AS h ON h.ROWID = j.handle_id
WHERE j.chat_id = ?1
ORDER BY h.ROWID";

/// Whether conversation `?1` is filtered or blocked; no row if there is none.
pub const CONVERSATION: &str = r"SELECT COALESCE(is_filtered, 0) <> 0 OR COALESCE(is_blackholed, 0) <> 0
FROM chat WHERE ROWID = ?1";

/// One page of conversation `?1`'s texts, newest first. `?2` is the earliest
/// `at` to include, `?3` and `?4` the cursor's `at` and id, `?5` the row count.
pub const TEXTS: &str = r"WITH texts AS (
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
SELECT page.id, page.at, page.from_me, h.id, page.service, page.is_read,
    m.text, m.attributedBody
FROM page
JOIN message AS m ON m.ROWID = page.id
LEFT JOIN handle AS h ON h.ROWID = page.handle_id
ORDER BY page.at DESC, page.id DESC";

/// The name and type of each attachment of text `?1`.
pub const ATTACHMENTS: &str = r"SELECT a.transfer_name, a.mime_type, a.uti
FROM message_attachment_join AS j
JOIN attachment AS a ON a.ROWID = j.attachment_id
WHERE j.message_id = ?1
ORDER BY a.ROWID";

/// Every statement, prepared at each open to check the schema.
pub const ALL: [&str; 6] = [
    PROBE,
    CONVERSATIONS,
    PARTICIPANTS,
    CONVERSATION,
    TEXTS,
    ATTACHMENTS,
];
