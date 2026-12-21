//! The code rule on made-up texts: what it removes, from
//! whom, and what it lets through.

use mac_readers_message_text::{Hidden, Writer, read};

const PERSON: Writer = Writer::Other(Some("+12025550101"));
const BANK: Writer = Writer::Other(Some("Example Bank"));

fn holds_code(text: &str, writer: Writer) -> bool {
    match read(Some(text.as_bytes().to_vec()), None, writer) {
        Ok(shown) => {
            assert_eq!(shown, text);
            false
        }
        Err(hidden) => hidden == Hidden::Code,
    }
}

#[test]
fn people_are_long_numbers_and_email_addresses() {
    let digits_alone_are_enough =
        |address| holds_code("See you at 1430", Writer::Other(Some(address)));
    for person in ["+12025550101", "12345678", "someone@example.invalid"] {
        assert!(!digits_alone_are_enough(person), "{person}");
    }
    for other in [
        "1234",
        "+4512",
        "1272",
        "12345",
        "123456",
        "1234567",
        "+12345",
        "+123456",
        "+1234567",
        "Example Bank",
        "MitID",
        "@example",
        "someone@localhost",
        "",
    ] {
        assert!(digits_alone_are_enough(other), "{other}");
    }
}

#[test]
fn short_codes_and_named_senders_lose_any_run_of_four_to_eight_digits() {
    for text in [
        "482913 er din kode",
        "Engangskode: 482 913",
        "Use 48291366 to sign in",
        "G-482913",
        "Ref 4829",
        "Din MitID er klar",
        "MITID",
        "mItId",
        "Kode 123-456",
        "123-456",
        "Kode 482913 123,56 kr",
        "Kode 482913 11-12-2026",
        "Kode 482913 1234,56 kr",
        "Kode 4829 11-12-2026",
        "Kode 48291366 1234,56 kr",
        "Kode 48291366 12,50 kr",
        "+1 123 456 789 012 345",
    ] {
        assert!(holds_code(text, BANK), "{text}");
    }
    for text in [
        "Your parcel is on its way",
        "Ref 482",
        "Order 482913661",
        "+45 12 34 56 78",
        "+123 456 789 012 345",
    ] {
        assert!(!holds_code(text, BANK), "{text}");
    }
}

/// Other dashes and spaces, letters among the digits, a text that is only a
/// code, and the words "sign in".
#[test]
fn codes_in_other_shapes_are_found_beside_a_code_word() {
    for text in [
        "Use 482913 to sign in to Example.",
        "Signing in? 482913",
        "Log in with 482913",
        "Brug 482913 for at logge ind",
        "Your code is 482.913",
        "Your code is 482\u{2013}913",
        "Your code is 482\u{2011}913",
        "Your code is 482\u{a0}913",
        "Your code is 482\u{202f}913",
        "Your code is A7K-93Q",
        "Your code is A7K\u{2013}93Q",
        "Your code is A7K93Q.",
        "Your code is A7K9Q",
        "482913",
        " 482913\n",
        "482-913",
        "482\u{a0}913",
    ] {
        for writer in [PERSON, BANK] {
            assert!(holds_code(text, writer), "{text}");
        }
    }
    for text in [
        "Gate A12, order code to follow",
        "The code is 4.50 a page",
        "4829131",
        "1430",
        "Meet me at 48-29-13",
        "Room A7K93Q",
        "The code is for B12A",
    ] {
        assert!(!holds_code(text, PERSON), "{text}");
    }
    let link = "Sign in: https://example.invalid/t/abcdef";
    assert!(holds_code(link, BANK));
    assert!(!holds_code(link, PERSON));
    assert!(!holds_code(
        "Your parcel: https://example.invalid/t/abcdef",
        BANK
    ));
}

/// What the README's known limits say still gets through. When one of these
/// starts to fail, the filter got better and the README must change.
#[test]
fn the_documented_gaps_are_still_the_gaps() {
    for text in ["Ihre TAN: 482913", "Tu clave es 482913", "48291366"] {
        assert!(!holds_code(text, PERSON), "{text}");
    }
    assert!(!holds_code("A7K93Q", BANK));
    for text in [
        "Your code is 482913661",
        "Your code is a7k93q",
        "Your code is ABCDEF",
    ] {
        assert!(!holds_code(text, PERSON), "{text}");
        assert!(!holds_code(text, BANK), "{text}");
    }
}

#[test]
fn a_neighbouring_number_does_not_hide_a_split_code() {
    for text in [
        "Kode 482-913 123,56 kr",
        "Kode +482 913 123,56 kr",
        "Kode +123 482-913",
        "Kode 482 913 123,56 kr",
        "Kode 482 913 11-12-26",
        "Koden er 482-913 123,56 kr",
        "Kode 12 34 11-12-26",
        "Kode 11-12-26 48 29 13 66",
        "Kode 482913661 48-29",
    ] {
        assert!(holds_code(text, BANK), "{text}");
        assert!(holds_code(text, PERSON), "{text}");
    }
    for text in ["482 913 123,56 kr", "123 482-913", "482-913 123-456"] {
        assert!(holds_code(text, BANK), "{text}");
        assert!(!holds_code(text, PERSON), "{text}");
    }
    for text in ["Ref 12  34", "Ref 12.34", "Ref 12\n34", "9 482913661 123"] {
        assert!(!holds_code(text, BANK), "{text}");
    }
}

#[test]
fn a_person_loses_digits_only_beside_a_code_word() {
    for text in [
        "Your code is 4829-13",
        "Koden er 4829",
        "Engangskode 482913",
        "bekræftelseskode: 1234 5678",
        "OTP 123456",
        "My PIN is 4321",
        "password 98765",
        "Login with 22334455",
        "verification 556677",
        "Passcode 556677",
        "Verify with 556677",
        "Din sikkerhedskode: 556677",
        "2FA: 556677",
        "One-time number 556677",
        "adgangskode 1111",
        "Brug MitID",
        "MITID",
        "Koden er 482913 11-12-2026",
    ] {
        assert!(holds_code(text, PERSON), "{text}");
    }
    for text in [
        "See you at 1430",
        "Shopping 2026",
        "Call me on +45 12 34 56 78",
        "Your code is ABC-DEF",
        "The code is 482913661",
        "Encoded 1234",
    ] {
        assert!(!holds_code(text, PERSON), "{text}");
    }
}
