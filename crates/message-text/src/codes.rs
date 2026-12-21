//! Keeps one-time codes away from the agent. A text that looks like it holds a
//! sign-in or payment code is served without its body. The README's known
//! limits say which codes can still get through.

/// Words that mark a code in a person's text, in English and Danish. A word
/// counts where it starts a word, so `verif` also matches `verification` and
/// `code` matches `codes`.
pub const CODE_WORDS: [&str; 21] = [
    "2fa",
    "adgangskode",
    "bekræft",
    "code",
    "engangskode",
    "kode",
    "log in",
    "log-in",
    "logge ind",
    "logging in",
    "login",
    "one-time",
    "otp",
    "passcode",
    "password",
    "pin",
    "sign in",
    "sign-in",
    "signin",
    "sikkerhedskode",
    "verif",
];

/// Who a text is from, for the code rule.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sender {
    /// A phone number with at least 8 digits, or an email address.
    Person,
    /// A short code, a named sender such as a bank's, or no address.
    Other,
}

/// Whether `address` is a person's: an email address, or a phone number of
/// at least 8 digits with an optional leading `+`.
#[must_use]
pub fn sender_of(address: &str) -> Sender {
    let is_email = address
        .split_once('@')
        .is_some_and(|(user, domain)| !user.is_empty() && domain.contains('.'));
    let number = address.strip_prefix('+').unwrap_or(address);
    let is_phone = number.len() >= 8 && number.bytes().all(|byte| byte.is_ascii_digit());
    if is_email || is_phone {
        Sender::Person
    } else {
        Sender::Other
    }
}

/// True when `text` from `sender` must be served as `codeRemoved`. Any digits
/// in the shape of a code are enough from a short number or a named sender, and
/// so is a link beside a code word. A person's text also needs a code word,
/// unless it is nothing but six digits. `MitID` is Denmark's national sign-in.
#[must_use]
pub fn holds_code(text: &str, sender: Sender) -> bool {
    let text: String = text.chars().map(plain).collect();
    let lower = text.to_lowercase();
    if lower.contains("mitid") || is_six_digits(text.trim().as_bytes()) {
        return true;
    }
    let code_word = has_code_word(&lower);
    let from_other = sender == Sender::Other;
    (from_other || code_word) && has_digit_run(&text, code_word)
        || code_word && (has_mixed_code(&text) || from_other && lower.contains("://"))
}

/// Every kind of dash as `-`, and a space that does not break as a plain one.
fn plain(c: char) -> char {
    match c {
        '\u{2010}'..='\u{2015}' | '\u{2212}' => '-',
        c if c.is_whitespace() && !c.is_ascii() => ' ',
        c => c,
    }
}

/// `482913`, or `482-913` with any one character between the halves.
fn is_six_digits(text: &[u8]) -> bool {
    let digits = text.iter().filter(|byte| byte.is_ascii_digit()).count();
    digits == 6 && (text.len() == 6 || text.len() == 7 && !text[3].is_ascii_digit())
}

/// True when `text` holds five to ten capital letters and digits together, with
/// some of each, such as `A7K93Q` or `A7K-93Q`.
fn has_mixed_code(text: &str) -> bool {
    text.split(|c: char| !c.is_ascii_alphanumeric() && c != '-')
        .map(|group| group.replace('-', ""))
        .any(|group| {
            (5..=10).contains(&group.len())
                && !group.bytes().any(|byte| byte.is_ascii_lowercase())
                && group.bytes().any(|byte| byte.is_ascii_uppercase())
                && group.bytes().any(|byte| byte.is_ascii_digit())
        })
}

/// Whole groups only: never take the first eight digits of a longer number.
fn has_digit_run(text: &str, code_word: bool) -> bool {
    let mut joined = 0;
    let mut possible_phone = false;
    let parts: Vec<_> = text
        .as_bytes()
        .chunk_by(|a, b| a.is_ascii_digit() == b.is_ascii_digit())
        .collect();
    for (at, part) in parts.iter().enumerate() {
        match *part {
            b" " | b"-" => continue,
            // 482.913, and not a price such as 12.50.
            b"." if at > 0
                && parts[at - 1].len() == 3
                && parts.get(at + 1).is_some_and(|next| next.len() == 3) =>
            {
                continue;
            }
            [b'0'..=b'9', ..] if (4..=8).contains(&part.len()) => return true,
            [b'0'..=b'9', ..] if part.len() < 4 => {
                joined += part.len();
                continue;
            }
            _ => {}
        }
        if has_split_code(joined, possible_phone) {
            return true;
        }
        joined = 0;
        possible_phone = !code_word && part.ends_with(b"+");
    }
    has_split_code(joined, possible_phone)
}

/// Joining groups of at most three digits reaches four to six digits first.
/// Further groups (e.g. an amount) cannot undo that match. Without a code
/// word, allow a longer international number such as `+45 12 34 56 78`.
fn has_split_code(digits: usize, possible_phone: bool) -> bool {
    digits >= 4 && !(possible_phone && (9..=15).contains(&digits))
}

/// True when a word of `lower` starts with one of [`CODE_WORDS`].
fn has_code_word(lower: &str) -> bool {
    CODE_WORDS.iter().any(|word| {
        lower.match_indices(word).any(|(at, _)| {
            lower[..at]
                .chars()
                .next_back()
                .is_none_or(|before| !before.is_alphanumeric())
        })
    })
}
