//! What a text in the Messages database says, and whether an agent may see it.
//!
//! [`read`] is the one way from a row of the database to a body. It has no
//! dependencies and reaches no data of its own, so another reader of the same
//! database can use the same rule.

mod codes;
mod typedstream;

use codes::Sender;

/// Messages marks each attachment's place in the body with this character.
const ATTACHMENT_MARK: char = '\u{fffc}';

/// Who wrote a text, which decides how strict the rule for codes is. A text
/// between people is judged less strictly, so naming the wrong writer can show
/// a code.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Writer<'a> {
    /// The user, to the other participants of the conversation. `to` holds all
    /// of them, because one that is no person makes the rule strict.
    User { to: &'a [String] },
    /// Someone else, with the address that Messages has for them.
    Other(Option<&'a str>),
}

/// Why a body is not given.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Hidden {
    /// It looks like it holds a sign-in or payment code.
    Code,
    /// It could not be decoded.
    Unreadable,
}

/// The body of a text without its attachment marks. `text` and
/// `attributed_body` are the columns of those names in `message`, as stored:
/// the second is read when the first is empty or not UTF-8.
///
/// # Errors
///
/// Returns [`Hidden`] with the reason when the body must not be shown.
pub fn read(
    text: Option<Vec<u8>>,
    attributed_body: Option<&[u8]>,
    writer: Writer<'_>,
) -> Result<String, Hidden> {
    let body: String = stored(text, attributed_body)
        .ok_or(Hidden::Unreadable)?
        .chars()
        .filter(|c| *c != ATTACHMENT_MARK)
        .collect();
    if codes::holds_code(&body, rule_for(writer)) {
        Err(Hidden::Code)
    } else {
        Ok(body)
    }
}

fn stored(text: Option<Vec<u8>>, attributed_body: Option<&[u8]>) -> Option<String> {
    match (text, attributed_body) {
        (Some(text), _) if !text.is_empty() => String::from_utf8(text)
            .ok()
            .or_else(|| attributed_body.and_then(typedstream::decode)),
        (_, Some(body)) => typedstream::decode(body),
        (_, None) => Some(String::new()),
    }
}

/// A text that the user sent is judged as a person's only when everyone it
/// went to is a person.
fn rule_for(writer: Writer<'_>) -> Sender {
    let is_person = |address: &str| codes::sender_of(address) == Sender::Person;
    let person = match writer {
        Writer::User { to } => !to.is_empty() && to.iter().all(|address| is_person(address)),
        Writer::Other(address) => address.is_some_and(is_person),
    };
    if person {
        Sender::Person
    } else {
        Sender::Other
    }
}
