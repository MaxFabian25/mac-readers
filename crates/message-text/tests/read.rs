//! From the two columns of a text and its writer to the body an agent sees, or
//! the reason it sees none.

use mac_readers_message_text::{Hidden, Writer, read};

const ASCII: &[u8] = include_bytes!("fixtures/attributed-body/ascii.bin");
const PERSON: Writer = Writer::Other(Some("+12025550101"));
const BANK: Writer = Writer::Other(Some("Example Bank"));

/// What is read of a text whose body is in the `text` column.
fn plain(text: &str, writer: Writer) -> Result<String, Hidden> {
    read(Some(text.as_bytes().to_vec()), None, writer)
}

#[test]
fn the_text_column_comes_first_and_the_archive_fills_in_for_it() {
    let hello = Some(b"Hello".to_vec());
    assert_eq!(read(hello, Some(ASCII), PERSON), Ok("Hello".to_owned()));
    for unusable in [None, Some(Vec::new()), Some(vec![0xff])] {
        assert_eq!(
            read(unusable, Some(ASCII), PERSON),
            Ok("Synthetic fixture text.".to_owned())
        );
    }
}

#[test]
fn a_body_that_cannot_be_decoded_is_unreadable_and_not_empty() {
    for (text, archive) in [
        (Some(vec![0xff]), None),
        (Some(vec![0xff]), Some(&b"not an archive"[..])),
        (None, Some(&b"not an archive"[..])),
        (Some(Vec::new()), Some(&b""[..])),
    ] {
        assert_eq!(read(text, archive, PERSON), Err(Hidden::Unreadable));
    }
    for nothing in [None, Some(Vec::new())] {
        assert_eq!(read(nothing, None, PERSON), Ok(String::new()));
    }
}

#[test]
fn a_body_comes_without_its_attachment_marks_and_is_judged_without_them() {
    assert_eq!(
        plain("\u{fffc}Look at this\u{fffc}", PERSON),
        Ok("Look at this".to_owned())
    );
    assert_eq!(
        plain("Your code is 48\u{fffc}29", PERSON),
        Err(Hidden::Code)
    );
}

#[test]
fn a_code_in_the_archive_is_hidden_too() {
    // The archive of the same length with other letters.
    let at = ASCII
        .windows(9)
        .position(|window| window == b"Synthetic")
        .unwrap_or(0);
    let mut archive = ASCII.to_vec();
    archive[at..at + 9].copy_from_slice(b"code 4829");
    assert_eq!(read(None, Some(&archive), PERSON), Err(Hidden::Code));
}

#[test]
fn a_text_from_an_unknown_address_is_judged_like_a_banks() {
    for writer in [BANK, Writer::Other(None)] {
        assert_eq!(plain("Ref 4829", writer), Err(Hidden::Code));
    }
    assert_eq!(plain("Ref 4829", PERSON), Ok("Ref 4829".to_owned()));
}

#[test]
fn a_text_the_user_sent_is_a_persons_only_when_everyone_it_went_to_is_one() {
    let sent_to = |addresses: &[&str]| {
        let to: Vec<_> = addresses.iter().map(|&one| one.to_owned()).collect();
        plain("Ref 4829", Writer::User { to: &to })
    };
    assert_eq!(
        sent_to(&["+12025550101", "someone@example.invalid"]),
        Ok("Ref 4829".to_owned())
    );
    for others in [
        &["+12025550101", "Example Bank"][..],
        &["Example Bank", "+12025550101"],
        &["1234"],
        &[],
    ] {
        assert_eq!(sent_to(others), Err(Hidden::Code));
    }
}
