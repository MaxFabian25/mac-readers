//! The `attributedBody` decoder, on archives that `NSArchiver` wrote on the
//! Mac from made-up strings (`tests/fixtures/attributed-body/make.swift`)
//! and on broken copies of them.

use mac_readers_message_text::{Hidden, Writer, read};

const ASCII: &[u8] = include_bytes!("fixtures/attributed-body/ascii.bin");
const DANISH: &[u8] = include_bytes!("fixtures/attributed-body/danish.bin");
const EMOJI: &[u8] = include_bytes!("fixtures/attributed-body/emoji.bin");
const ATTACHMENT: &[u8] = include_bytes!("fixtures/attributed-body/attachment.bin");
const EMPTY: &[u8] = include_bytes!("fixtures/attributed-body/empty.bin");
const BYTES_600: &[u8] = include_bytes!("fixtures/attributed-body/bytes-600.bin");
const BYTES_40000: &[u8] = include_bytes!("fixtures/attributed-body/bytes-40000.bin");

/// What is read of a person's text whose body is only in the archive.
fn decode(blob: &[u8]) -> Result<String, Hidden> {
    read(None, Some(blob), Writer::Other(Some("+12025550101")))
}

/// Each fixture and the string `make.swift` archived into it.
fn fixtures() -> Vec<(&'static str, &'static [u8], String)> {
    vec![
        ("ascii", ASCII, "Synthetic fixture text.".to_owned()),
        ("danish", DANISH, "Blåbærgrød på Ærø".to_owned()),
        ("emoji", EMOJI, "Synthetic 👋🏽 fixture 🎉".to_owned()),
        ("attachment", ATTACHMENT, "Before \u{fffc} after".to_owned()),
        ("empty", EMPTY, String::new()),
        ("bytes-600", BYTES_600, "abcdefghij".repeat(60)),
        ("bytes-40000", BYTES_40000, "abcdefghij".repeat(4_000)),
    ]
}

#[test]
fn every_fixture_decodes_to_the_string_that_was_archived() {
    for (name, blob, archived) in fixtures() {
        assert_eq!(decode(blob), Ok(archived.replace('\u{fffc}', "")), "{name}");
    }
}

#[test]
fn the_fixtures_cover_one_two_and_four_byte_lengths() {
    let after = |blob: &[u8]| -> Option<Vec<u8>> {
        let at = blob
            .windows(3)
            .position(|window| window == [0x84, 0x01, 0x2b])?;
        blob.get(at + 3..at + 8).map(<[u8]>::to_vec)
    };
    assert_eq!(
        after(ASCII).and_then(|bytes| bytes.first().copied()),
        Some(23)
    );
    assert_eq!(
        after(BYTES_600).and_then(|bytes| bytes.get(..3).map(<[u8]>::to_vec)),
        Some(vec![0x81, 0x58, 0x02])
    );
    assert_eq!(after(BYTES_40000), Some(vec![0x82, 0x40, 0x9c, 0x00, 0x00]));
}

/// A blob cut anywhere before the end of its text is unreadable; cut after
/// it, the text is whole. No cut panics.
#[test]
fn a_cut_blob_is_unreadable_until_its_text_is_whole() {
    for (name, blob, archived) in fixtures() {
        let at = blob
            .windows(archived.len().max(1))
            .position(|window| window == archived.as_bytes())
            .filter(|_| !archived.is_empty())
            .map_or_else(
                || {
                    blob.windows(3)
                        .position(|window| window == [0x84, 0x01, 0x2b])
                        .map_or(blob.len(), |at| at + 4)
                },
                |at| at + archived.len(),
            );
        let whole = Ok(archived.replace('\u{fffc}', ""));
        for cut in 0..=blob.len() {
            let expected = if cut < at {
                &Err(Hidden::Unreadable)
            } else {
                &whole
            };
            assert_eq!(&decode(&blob[..cut]), expected, "{name} cut at {cut}");
        }
    }
}

#[test]
fn any_other_shape_is_unreadable() {
    let mut no_header = ASCII.to_vec();
    no_header[2] = b'S';
    let mut other_version = ASCII.to_vec();
    other_version[14] = 0xe9;
    let mut not_utf8 = DANISH.to_vec();
    let accent = not_utf8.iter().position(|byte| *byte == 0xc3).unwrap_or(0);
    not_utf8[accent] = 0xff;
    let mut wide_tag = BYTES_600.to_vec();
    let length = wide_tag
        .windows(3)
        .position(|window| window == [0x84, 0x01, 0x2b])
        .unwrap_or(0)
        + 3;
    wide_tag[length] = 0x83;
    let mut no_string = ASCII.to_vec();
    let descriptor = no_string
        .windows(3)
        .position(|window| window == [0x84, 0x01, 0x2b])
        .unwrap_or(0);
    no_string[descriptor + 2] = 0x40;
    for (name, blob) in [
        ("empty input", Vec::new()),
        ("plain text", b"Synthetic fixture text.".to_vec()),
        ("no header", no_header),
        ("another version", other_version),
        ("bytes that are not UTF-8", not_utf8),
        ("an unknown length tag", wide_tag),
        ("no C string", no_string),
    ] {
        assert_eq!(decode(&blob), Err(Hidden::Unreadable), "{name}");
    }
}

#[test]
fn no_flipped_byte_panics() {
    for (_, blob, _) in fixtures() {
        if blob.len() > 4_096 {
            continue;
        }
        for at in 0..blob.len() {
            for value in [0x00, 0x7f, 0x80, 0x81, 0x82, 0x83, 0x84, 0xff] {
                let mut flipped = blob.to_vec();
                flipped[at] = value;
                let _ = decode(&flipped);
            }
        }
    }
}
