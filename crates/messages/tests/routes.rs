//! The HTTP routes of the Messages reader on a made-up database: what each
//! reply holds, what it leaves out, how pages follow each other, and which
//! requests are refused before anything is read.

mod common;

use std::cell::Cell;

use common::{ChatDbFile, Msg, TestResult, get, keys, ns};
use mac_readers_messages::model::{RawConversation, RawThread};
use mac_readers_messages::routes::{MAX_CONVERSATIONS, MAX_TEXTS, MessageSource, Page, route};
use mac_readers_messages::store::StoreError;
use serde_json::Value;

const ASCII_BODY: &[u8] =
    include_bytes!("../../message-text/tests/fixtures/attributed-body/ascii.bin");
const ATTACHMENT_BODY: &[u8] =
    include_bytes!("../../message-text/tests/fixtures/attributed-body/attachment.bin");

/// 2026-12-11T00:00:00Z.
const DAY: i64 = 1_796_947_200;

fn texts(body: &Value) -> Vec<Value> {
    body["texts"].as_array().cloned().unwrap_or_default()
}

fn conversations(body: &Value) -> Vec<Value> {
    body["conversations"]
        .as_array()
        .cloned()
        .unwrap_or_default()
}

fn ids(items: &[Value]) -> Vec<i64> {
    items
        .iter()
        .filter_map(|item| item["id"].as_i64())
        .collect()
}

fn text_by_id(body: &Value, id: i64) -> Result<Value, String> {
    texts(body)
        .into_iter()
        .find(|text| text["id"] == id)
        .ok_or_else(|| format!("text {id} is not served: {body}"))
}

/// A person, a short code and a bank's named sender, each in a direct
/// conversation, and a named group with the person and the short code.
fn people() -> Result<ChatDbFile, Box<dyn std::error::Error>> {
    let file = ChatDbFile::new()?;
    file.handle(1, "+12025550101")?;
    file.handle(2, "1272")?;
    file.handle(3, "Example Bank")?;
    file.handle(4, "someone@example.invalid")?;
    file.chat(1, None, 0, false, &[1])?;
    file.chat(2, None, 1, false, &[2])?;
    file.chat(3, None, 2, false, &[3])?;
    file.chat(4, Some("Made-up group"), 0, false, &[1, 2])?;
    file.chat(5, None, 0, false, &[4])?;
    Ok(file)
}

#[test]
fn health_says_whether_the_database_reads() -> TestResult {
    let file = ChatDbFile::new()?;
    let (status, body) = get(&file.db(), "/v1/health")?;
    assert_eq!(status, 200);
    assert_eq!(
        body,
        serde_json::json!({"version": 1, "reader": "messages", "access": "granted"})
    );
    Ok(())
}

#[test]
fn filtered_and_blocked_conversations_are_served_only_on_request() -> TestResult {
    let file = ChatDbFile::new()?;
    file.handle(1, "+12025550101")?;
    for (id, list, blocked) in [
        (1, 0, false),
        (2, 1, false),
        (3, 2, false),
        (4, 2, true),
        (5, 7, false),
        (6, 0, true),
    ] {
        file.chat(id, None, list, blocked, &[1])?;
        file.add(&Msg::new(id, id, ns(DAY + id)).from(1))?;
    }
    let (_, body) = get(&file.db(), "/v1/conversations")?;
    assert_eq!(ids(&conversations(&body)), [1]);
    let (_, body) = get(&file.db(), "/v1/conversations?filtered=false")?;
    assert_eq!(ids(&conversations(&body)), [1]);
    let (status, body) = get(&file.db(), "/v1/conversations?filtered=true")?;
    assert_eq!(status, 200, "{body}");
    let served: Vec<(i64, String, bool)> = conversations(&body)
        .iter()
        .map(|c| {
            (
                c["id"].as_i64().unwrap_or(0),
                c["list"].as_str().unwrap_or("").to_owned(),
                c["blocked"] == true,
            )
        })
        .collect();
    assert_eq!(
        served,
        [
            (6, "main".to_owned(), true),
            (5, "other".to_owned(), false),
            (4, "junk".to_owned(), true),
            (3, "junk".to_owned(), false),
            (2, "unknownSenders".to_owned(), false),
            (1, "main".to_owned(), false),
        ]
    );
    // Ids count up, so anyone can guess one that the list left out.
    assert_eq!(get(&file.db(), "/v1/texts?conversation=1")?.0, 200);
    for id in 2..=6 {
        for asked in ["", "&filtered=false"] {
            let (status, body) = get(&file.db(), &format!("/v1/texts?conversation={id}{asked}"))?;
            assert_eq!(
                (status, &body["error"]),
                (403, &Value::from("filtered")),
                "{id}{asked}: {body}"
            );
            assert!(!body.to_string().contains("Made-up"), "{body}");
        }
        let (status, body) = get(
            &file.db(),
            &format!("/v1/texts?conversation={id}&filtered=true"),
        )?;
        assert_eq!((status, ids(&texts(&body))), (200, vec![id]), "{body}");
    }
    Ok(())
}

/// An example reply that the tools' tests serve too, so that both sides agree on
/// every field.
macro_rules! example {
    ($name:literal) => {
        serde_json::from_str::<Value>(include_str!(concat!(
            "../../../tests/replies/",
            $name,
            ".json"
        )))
    };
}

#[test]
fn a_conversation_has_exactly_the_planned_fields() -> TestResult {
    let file = people()?;
    file.add(&Msg::new(1, 4, ns(DAY)).from(2).over(Some("SMS")))?;
    file.add(&Msg::new(2, 4, ns(DAY + 60)).from(1).over(Some("rcs")))?;
    file.add(&Msg::new(3, 4, ns(DAY + 120)).mine())?;
    file.add(&Msg::new(4, 1, ns(DAY - 60)).from(1).read())?;
    let (_, body) = get(&file.db(), "/v1/conversations")?;
    assert_eq!(keys(&body), ["conversations", "next", "version"]);
    let all = conversations(&body);
    let group = all.iter().find(|c| c["id"] == 4).ok_or("no group")?;
    assert_eq!(
        keys(group),
        [
            "blocked",
            "groupName",
            "id",
            "isGroup",
            "lastTextAt",
            "list",
            "participants",
            "service",
            "unreadCount"
        ]
    );
    assert_eq!(group["isGroup"], true);
    assert_eq!(group["groupName"], "Made-up group");
    assert_eq!(
        group["participants"],
        serde_json::json!(["+12025550101", "1272"])
    );
    assert_eq!(group["service"], "iMessage");
    assert_eq!(group["lastTextAt"], "2026-12-11T00:02:00.000Z");
    assert_eq!(group["unreadCount"], 2);
    let direct = all.iter().find(|c| c["id"] == 1).ok_or("no direct")?;
    assert_eq!(direct["isGroup"], false);
    assert_eq!(direct["groupName"], Value::Null);
    assert_eq!(direct["unreadCount"], 0);
    assert!(
        !all.iter().any(|c| c["id"] == 5),
        "a conversation without texts was served"
    );
    assert_eq!(body, example!("conversations")?, "{body}");
    Ok(())
}

#[test]
fn a_text_has_exactly_the_planned_fields() -> TestResult {
    let file = people()?;
    file.add(&Msg::new(1, 1, ns(DAY)).from(1).says("Made-up hello"))?;
    file.add(&Msg::new(2, 1, ns(DAY + 1)).mine().read())?;
    file.attach(
        1,
        1,
        "/private/var/made-up/attachment-store/hidden-path.jpg",
        Some("photo.jpg"),
        Some("image/jpeg"),
        Some("public.jpeg"),
    )?;
    file.attach(
        1,
        2,
        "/private/var/made-up/attachment-store/other.heic",
        Some("other.heic"),
        None,
        Some("public.heic"),
    )?;
    let (status, body) = get(&file.db(), "/v1/texts?conversation=1")?;
    assert_eq!((status, &body), (200, &example!("texts")?), "{body}");
    assert_eq!(keys(&body), ["conversation", "next", "texts", "version"]);
    let received = text_by_id(&body, 1)?;
    assert_eq!(
        keys(&received),
        [
            "attachments",
            "fromMe",
            "id",
            "isRead",
            "sender",
            "sentAt",
            "service",
            "text",
            "textStatus",
            "truncated"
        ]
    );
    assert_eq!(received["sender"], "+12025550101");
    assert_eq!(received["isRead"], false);
    assert_eq!(received["text"], "Made-up hello");
    assert_eq!(received["textStatus"], "text");
    assert_eq!(
        received["attachments"],
        serde_json::json!([{"name": "photo.jpg", "type": "image/jpeg"}, {"name": "other.heic", "type": "public.heic"}])
    );
    assert!(
        !body.to_string().contains("attachment-store"),
        "an attachment path was served"
    );
    let sent = text_by_id(&body, 2)?;
    assert_eq!(sent["fromMe"], true);
    assert_eq!(sent["sender"], Value::Null);
    assert_eq!(sent["isRead"], Value::Null);
    Ok(())
}

#[test]
fn services_are_named_as_messages_shows_them() -> TestResult {
    let file = people()?;
    for (id, service) in [
        (1, Some("iMessage")),
        (2, Some("SMS")),
        (3, Some("rcs")),
        (4, Some("iMessageLite")),
        (5, Some("Madrid")),
        (6, None),
    ] {
        file.add(&Msg::new(id, 1, ns(DAY + id)).from(1).over(service))?;
    }
    let (_, body) = get(&file.db(), "/v1/texts?conversation=1")?;
    let served: Vec<String> = texts(&body)
        .iter()
        .rev()
        .map(|t| t["service"].as_str().unwrap_or("").to_owned())
        .collect();
    assert_eq!(
        served,
        ["iMessage", "SMS", "RCS", "satellite", "other", "other"]
    );
    Ok(())
}

#[test]
fn recently_deleted_texts_are_left_out_and_not_counted() -> TestResult {
    let file = people()?;
    file.add(&Msg::new(1, 1, ns(DAY)).from(1))?;
    file.add(&Msg::new(2, 1, ns(DAY + 1)).from(1))?;
    file.add(&Msg::new(3, 1, ns(DAY + 2)).from(1))?;
    file.delete(1, 2)?;
    // Whether Messages always unlinks a deleted text is not documented, so a
    // text that is still linked must stay out as well.
    file.writer.execute(
        "INSERT INTO chat_recoverable_message_join (chat_id, message_id) VALUES (1, 3)",
        [],
    )?;
    let (_, body) = get(&file.db(), "/v1/texts?conversation=1")?;
    assert_eq!(ids(&texts(&body)), [1]);
    let (_, listed) = get(&file.db(), "/v1/conversations")?;
    let conversation = conversations(&listed).first().cloned().ok_or("none")?;
    assert_eq!(conversation["unreadCount"], 1);
    assert_eq!(conversation["lastTextAt"], "2026-12-11T00:00:00.000Z");
    Ok(())
}

#[test]
fn reactions_and_group_events_are_not_texts() -> TestResult {
    let file = people()?;
    file.add(&Msg::new(1, 1, ns(DAY)).from(1).over(Some("SMS")))?;
    let mut reaction = Msg::new(2, 1, ns(DAY + 60)).from(1);
    reaction.associated = Some(2000);
    file.add(&reaction)?;
    let mut event = Msg::new(3, 1, ns(DAY + 120)).from(1);
    event.item_type = 1;
    event.text = None;
    file.add(&event)?;
    let mut no_association = Msg::new(4, 1, ns(DAY - 60)).from(1).read();
    no_association.associated = None;
    file.add(&no_association)?;
    let (_, body) = get(&file.db(), "/v1/texts?conversation=1")?;
    assert_eq!(ids(&texts(&body)), [1, 4]);
    let (_, listed) = get(&file.db(), "/v1/conversations")?;
    let conversation = conversations(&listed)
        .into_iter()
        .find(|c| c["id"] == 1)
        .ok_or("no conversation")?;
    assert_eq!(conversation["unreadCount"], 1);
    assert_eq!(conversation["lastTextAt"], "2026-12-11T00:00:00.000Z");
    assert_eq!(conversation["service"], "SMS");
    Ok(())
}

#[test]
fn times_are_utc_from_2001_in_seconds_or_nanoseconds() -> TestResult {
    let file = people()?;
    file.add(&Msg::new(1, 1, 600_000_000).from(1))?;
    file.add(&Msg::new(2, 1, 600_000_000_000_000_000).from(1))?;
    file.add(&Msg::new(3, 1, ns(DAY) + 123_456_789).from(1))?;
    file.add(&Msg::new(4, 1, 0).from(1))?;
    let (_, body) = get(&file.db(), "/v1/texts?conversation=1")?;
    let served: Vec<(i64, String)> = texts(&body)
        .iter()
        .map(|t| {
            (
                t["id"].as_i64().unwrap_or(0),
                t["sentAt"].as_str().unwrap_or("").to_owned(),
            )
        })
        .collect();
    assert_eq!(
        served,
        [
            (3, "2026-12-11T00:00:00.123Z".to_owned()),
            (2, "2020-01-06T10:40:00.000Z".to_owned()),
            (1, "2020-01-06T10:40:00.000Z".to_owned()),
            (4, "2001-01-01T00:00:00.000Z".to_owned()),
        ]
    );
    Ok(())
}

#[test]
fn conversations_convert_seconds_timestamps_to_nanoseconds() -> TestResult {
    let file = people()?;
    // Chat 1 holds a pre-macOS 10.13 timestamp in seconds (2020-01-06T10:40:00Z).
    file.add(&Msg::new(1, 1, 600_000_000).from(1))?;
    // Chat 2 holds a nanosecond timestamp from 2016 (earlier than Chat 1).
    file.add(&Msg::new(2, 2, 500_000_000_000_000_000).from(2))?;
    let (status, listed) = get(&file.db(), "/v1/conversations?filtered=true")?;
    assert_eq!(status, 200, "{listed}");
    let all = conversations(&listed);
    let ordered: Vec<(i64, Option<String>)> = all
        .iter()
        .take(2)
        .map(|c| {
            (
                c["id"].as_i64().unwrap_or(0),
                c["lastTextAt"].as_str().map(str::to_owned),
            )
        })
        .collect();
    assert_eq!(
        ordered,
        [
            (1, Some("2020-01-06T10:40:00.000Z".to_owned())),
            (2, Some("2016-11-05T00:53:20.000Z".to_owned())),
        ]
    );
    Ok(())
}

#[test]
fn bodies_come_from_text_or_the_archived_attributed_body() -> TestResult {
    let file = people()?;
    let mut archived = Msg::new(1, 1, ns(DAY)).from(1);
    archived.text = None;
    archived.body = Some(ASCII_BODY.to_vec());
    file.add(&archived)?;
    let mut marked = Msg::new(2, 1, ns(DAY + 1)).from(1);
    marked.text = None;
    marked.body = Some(ATTACHMENT_BODY.to_vec());
    file.add(&marked)?;
    let mut broken = Msg::new(3, 1, ns(DAY + 2)).from(1);
    broken.text = None;
    broken.body = Some(ASCII_BODY[..40].to_vec());
    file.add(&broken)?;
    let mut nothing = Msg::new(4, 1, ns(DAY + 3)).from(1);
    nothing.text = None;
    file.add(&nothing)?;
    file.add(
        &Msg::new(5, 1, ns(DAY + 4))
            .from(1)
            .says("Look \u{fffc} here"),
    )?;
    let (_, body) = get(&file.db(), "/v1/texts?conversation=1")?;
    let served =
        |id: i64| text_by_id(&body, id).map(|t| (t["text"].clone(), t["textStatus"].clone()));
    assert_eq!(
        served(1)?,
        (Value::from("Synthetic fixture text."), Value::from("text"))
    );
    assert_eq!(
        served(2)?,
        (Value::from("Before  after"), Value::from("text"))
    );
    assert_eq!(served(3)?, (Value::Null, Value::from("unreadable")));
    assert_eq!(served(4)?, (Value::from(""), Value::from("text")));
    assert_eq!(served(5)?, (Value::from("Look  here"), Value::from("text")));
    Ok(())
}

#[test]
fn archived_attributed_body_passes_through_the_code_filter() -> TestResult {
    let file = people()?;
    let mut blob = ASCII_BODY.to_vec();
    let old = b"Synthetic fixture text.";
    let new = b"Kode 482-913 123,56 kr.";
    assert_eq!(old.len(), new.len());
    let at = blob
        .windows(old.len())
        .position(|window| window == old)
        .ok_or("fixture text not found")?;
    blob[at..at + new.len()].copy_from_slice(new);
    let mut archived = Msg::new(1, 2, ns(DAY)).from(2);
    archived.text = None;
    archived.body = Some(blob);
    file.add(&archived)?;
    let (status, body) = get(&file.db(), "/v1/texts?conversation=2&filtered=true")?;
    assert_eq!(status, 200, "{body}");
    let row = text_by_id(&body, 1)?;
    assert_eq!(row["textStatus"], "codeRemoved");
    assert_eq!(row["text"], Value::Null);
    assert_eq!(row["truncated"], false);
    Ok(())
}

#[test]
fn a_long_text_is_cut_at_4000_characters() -> TestResult {
    let file = people()?;
    file.add(&Msg::new(1, 1, ns(DAY)).from(1).says(&"é".repeat(4_001)))?;
    file.add(&Msg::new(2, 1, ns(DAY + 1)).from(1).says(&"é".repeat(4_000)))?;
    let (_, body) = get(&file.db(), "/v1/texts?conversation=1")?;
    let long = text_by_id(&body, 1)?;
    assert_eq!(
        long["text"].as_str().map(|text| text.chars().count()),
        Some(4_000)
    );
    assert_eq!(long["truncated"], true);
    let exact = text_by_id(&body, 2)?;
    assert_eq!(
        exact["text"].as_str().map(|text| text.chars().count()),
        Some(4_000)
    );
    assert_eq!(exact["truncated"], false);
    Ok(())
}

#[test]
fn codes_are_removed_by_the_senders_rule() -> TestResult {
    let file = people()?;
    file.add(&Msg::new(1, 2, ns(DAY)).from(2).says("482913 er din kode"))?;
    file.add(
        &Msg::new(2, 2, ns(DAY + 1))
            .from(2)
            .says("Use 48291366 to sign in"),
    )?;
    file.add(
        &Msg::new(3, 3, ns(DAY + 2))
            .from(3)
            .says("Engangskode: 482 913"),
    )?;
    file.add(
        &Msg::new(4, 1, ns(DAY + 3))
            .from(1)
            .says("Your code is 4829-13"),
    )?;
    file.add(&Msg::new(5, 1, ns(DAY + 4)).from(1).says("See you at 1430"))?;
    file.add(&Msg::new(6, 1, ns(DAY + 5)).mine().says("My PIN is 4321"))?;
    file.add(&Msg::new(7, 1, ns(DAY + 6)).from(1).says("Brug MitID nu"))?;
    file.add(&Msg::new(8, 4, ns(DAY + 7)).mine().says("See you at 1430"))?;
    file.add(
        &Msg::new(9, 5, ns(DAY + 8))
            .from(4)
            .says("verification 556677"),
    )?;
    file.add(
        &Msg::new(10, 5, ns(DAY + 9))
            .from(4)
            .says("Room 556677 is free"),
    )?;
    file.add(
        &Msg::new(11, 2, ns(DAY + 10))
            .from(2)
            .says("Kode 482-913 123,56 kr"),
    )?;
    file.add(
        &Msg::new(12, 2, ns(DAY + 11))
            .from(2)
            .says("Kode 482913 123,56 kr"),
    )?;
    file.add(
        &Msg::new(13, 3, ns(DAY + 12))
            .from(3)
            .says("+123 456 789 012 345"),
    )?;
    file.add(
        &Msg::new(14, 3, ns(DAY + 13))
            .from(3)
            .says("+1 123 456 789 012 345"),
    )?;
    // To a person, and from a person in a group with a short number.
    file.add(&Msg::new(15, 1, ns(DAY + 14)).mine().says("See you at 1430"))?;
    file.add(
        &Msg::new(16, 4, ns(DAY + 15))
            .from(1)
            .says("See you at 1430"),
    )?;
    let mut removed = Vec::new();
    let mut kept = Vec::new();
    for conversation in 1..=5 {
        let (_, body) = get(
            &file.db(),
            &format!("/v1/texts?conversation={conversation}&filtered=true"),
        )?;
        for text in texts(&body) {
            let id = text["id"].as_i64().unwrap_or(0);
            if text["textStatus"] == "codeRemoved" && text["text"].is_null() {
                removed.push(id);
            } else {
                kept.push(id);
            }
        }
    }
    removed.sort_unstable();
    kept.sort_unstable();
    assert_eq!(removed, [1, 2, 3, 4, 6, 7, 8, 9, 11, 12, 14]);
    assert_eq!(kept, [5, 10, 13, 15, 16]);
    Ok(())
}

#[test]
fn since_keeps_texts_and_conversations_at_or_after_it() -> TestResult {
    let file = people()?;
    file.add(&Msg::new(1, 1, ns(DAY - 3_600)).from(1))?;
    file.add(&Msg::new(2, 1, ns(DAY)).from(1))?;
    file.add(&Msg::new(3, 2, ns(DAY - 3_600)).from(2))?;
    let (_, body) = get(
        &file.db(),
        "/v1/texts?conversation=1&since=2026-12-11T01:00:00%2B01:00",
    )?;
    assert_eq!(ids(&texts(&body)), [2]);
    let (_, listed) = get(&file.db(), "/v1/conversations?since=2026-12-11T00:00:00Z")?;
    assert_eq!(ids(&conversations(&listed)), [1]);
    Ok(())
}

/// Reads every page by following `next` and checks the pages together
/// equal one long read, with ties in time.
#[test]
fn pages_follow_each_other_without_skipping_or_repeating() -> TestResult {
    let file = people()?;
    for id in 1..=23 {
        file.add(&Msg::new(id, 1, ns(DAY + id / 5)).from(1))?;
    }
    for id in 6..=17 {
        file.chat(id, None, 0, false, &[1])?;
        file.add(&Msg::new(100 + id, id, ns(DAY + 1_000 + id / 4)).from(1))?;
    }
    for (first, field, limit) in [
        ("/v1/texts?conversation=1", "texts", 4),
        ("/v1/conversations", "conversations", 5),
    ] {
        let join = if first.contains('?') { '&' } else { '?' };
        let (_, whole) = get(&file.db(), &format!("{first}{join}limit=50"))?;
        let whole = ids(whole[field].as_array().ok_or("no list")?);
        let mut paged = Vec::new();
        let mut url = format!("{first}{join}limit={limit}");
        loop {
            let (status, body) = get(&file.db(), &url)?;
            assert_eq!(status, 200, "{body}");
            let page = ids(body[field].as_array().ok_or("no list")?);
            assert!(page.len() <= limit, "{url}");
            paged.extend(page);
            match body["next"].as_str() {
                Some(next) => url = format!("{first}{join}limit={limit}&cursor={next}"),
                None => break,
            }
        }
        assert_eq!(paged, whole, "{first}");
        assert!(whole.len() > limit * 2, "{first}");
    }
    Ok(())
}

/// iCloud sync can assign higher ROWIDs to older messages; paging must follow
/// `(at, id)` order without skipping or repeating rows.
#[test]
fn pages_follow_date_order_even_when_row_ids_are_out_of_order() -> TestResult {
    let file = people()?;
    for (id, offset) in [
        (1, 300),
        (2, 100),
        (3, 400),
        (4, 200),
        (5, 200),
        (6, 50),
        (7, 500),
    ] {
        file.add(&Msg::new(id, 1, ns(DAY + offset)).from(1))?;
    }
    let (_, whole) = get(&file.db(), "/v1/texts?conversation=1&limit=50")?;
    let whole = ids(&texts(&whole));
    assert_eq!(whole, [7, 3, 1, 5, 4, 2, 6]);
    let mut paged = Vec::new();
    let mut url = "/v1/texts?conversation=1&limit=2".to_owned();
    loop {
        let (status, body) = get(&file.db(), &url)?;
        assert_eq!(status, 200, "{body}");
        paged.extend(ids(&texts(&body)));
        match body["next"].as_str() {
            Some(next) => url = format!("/v1/texts?conversation=1&limit=2&cursor={next}"),
            None => break,
        }
    }
    assert_eq!(paged, whole);
    Ok(())
}

/// A fake that counts reads, to show a refused request reads nothing.
#[derive(Default)]
struct Counting {
    reads: Cell<usize>,
}

impl MessageSource for Counting {
    fn check(&self) -> Result<(), StoreError> {
        self.reads.set(self.reads.get() + 1);
        Ok(())
    }

    fn conversations(
        &self,
        _page: &Page,
        _filtered: bool,
    ) -> Result<Vec<RawConversation>, StoreError> {
        self.reads.set(self.reads.get() + 1);
        Ok(Vec::new())
    }

    fn thread(&self, _conversation: i64, _page: &Page) -> Result<Option<RawThread>, StoreError> {
        self.reads.set(self.reads.get() + 1);
        Ok(None)
    }
}

#[test]
fn bad_queries_are_refused_before_anything_is_read() -> TestResult {
    let source = Counting::default();
    for url in [
        "/v1/conversations?limit=51",
        "/v1/conversations?limit=0",
        "/v1/conversations?limit=-1",
        "/v1/conversations?limit=%2B5",
        "/v1/conversations?limit=1.5",
        "/v1/conversations?limit=abc",
        "/v1/conversations?limit=4294967296",
        "/v1/conversations?since=2026-12-10T00:00:00",
        "/v1/conversations?since=tomorrow",
        "/v1/conversations?cursor=abc",
        "/v1/conversations?cursor=1-",
        "/v1/conversations?cursor=-1-2",
        "/v1/conversations?cursor=123456789012345678901-1",
        "/v1/conversations?cursor=1-12345678901",
        "/v1/conversations?conversation=1",
        "/v1/conversations?limit=5&limit=6",
        "/v1/conversations?query=x",
        "/v1/conversations?filtered=yes",
        "/v1/texts",
        "/v1/texts?conversation=",
        "/v1/texts?conversation=abc",
        "/v1/texts?conversation=-1",
        "/v1/texts?conversation=12345678901",
        "/v1/texts?conversation=1&limit=201",
        "/v1/texts?conversation=1&limit=0",
        "/v1/texts?conversation=1&since=2026-12-10",
        "/v1/texts?conversation=1&cursor=x-y",
        "/v1/texts?conversation=1&conversation=2",
        "/v1/texts?conversation=1&filename=x",
        "/v1/texts?conversation=1&filtered=yes",
    ] {
        let (status, body) = get(&source, url)?;
        assert_eq!(
            (status, body["error"].clone()),
            (400, Value::from("badRequest")),
            "{url}: {body}"
        );
    }
    assert_eq!(source.reads.get(), 0);
    Ok(())
}

#[test]
fn no_reply_holds_more_than_50_conversations_or_200_texts() -> TestResult {
    assert_eq!((MAX_CONVERSATIONS, MAX_TEXTS), (50, 200));
    let file = ChatDbFile::new()?;
    file.writer.execute_batch("BEGIN")?;
    file.handle(1, "+12025550101")?;
    for id in 1..=1_000 {
        file.chat(id, None, 0, false, &[1])?;
        file.add(&Msg::new(id, id, ns(DAY + id)).from(1))?;
    }
    file.chat(2_000, None, 0, false, &[1])?;
    for id in 1_001..=2_000 {
        file.add(&Msg::new(id, 2_000, ns(DAY + id)).from(1))?;
    }
    file.writer.execute_batch("COMMIT")?;
    let db = file.db();
    for (limit, expected) in [
        ("", Some(50)),
        ("?limit=1", Some(1)),
        ("?limit=50", Some(50)),
        ("?limit=51", None),
        ("?limit=1000", None),
        ("?limit=2000", None),
    ] {
        let (status, body) = get(&db, &format!("/v1/conversations{limit}"))?;
        let served = conversations(&body).len();
        assert!(served <= 50, "{limit}: {served} conversations");
        assert_eq!((status == 200).then_some(served), expected, "{limit}");
    }
    for (limit, expected) in [
        ("", Some(100)),
        ("&limit=200", Some(200)),
        ("&limit=201", None),
        ("&limit=1000", None),
        ("&limit=2000", None),
    ] {
        let (status, body) = get(&db, &format!("/v1/texts?conversation=2000{limit}"))?;
        let served = texts(&body).len();
        assert!(served <= 200, "{limit}: {served} texts");
        assert_eq!((status == 200).then_some(served), expected, "{limit}");
    }
    Ok(())
}

#[test]
fn unknown_conversations_routes_methods_and_hosts_are_refused() -> TestResult {
    let file = people()?;
    let db = file.db();
    let (status, body) = get(&db, "/v1/texts?conversation=999")?;
    assert_eq!(
        (status, body["error"].clone()),
        (404, Value::from("notFound"))
    );
    let (status, _) = get(&db, "/v1/contacts")?;
    assert_eq!(status, 404);
    assert_eq!(
        route("POST", Some("localhost"), "/v1/texts?conversation=1", &db).status,
        405
    );
    assert_eq!(
        route("GET", Some("evil.example"), "/v1/health", &db).status,
        403
    );
    assert_eq!(route("GET", None, "/v1/health", &db).status, 403);
    Ok(())
}
