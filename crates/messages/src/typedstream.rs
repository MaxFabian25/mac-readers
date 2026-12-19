//! Decodes the text in the `attributedBody` column, an `NSAttributedString`
//! that `NSArchiver` wrote in Apple's `typedstream` format, in safe Rust.
//!
//! The archive starts with `04 0b "streamtyped"` and the version `81 e8 03`.
//! The string's text is the first C string in it: the type descriptor
//! `84 01 2b`, a length, and that many UTF-8 bytes. A length byte below
//! `0x81` is the length; `0x81` is followed by a little-endian `u16`, and
//! `0x82` by a little-endian `u32`. Any other shape gives `None`: the decoder
//! never guesses at a text.

const HEADER: &[u8] = b"\x04\x0bstreamtyped\x81\xe8\x03";
const C_STRING: [u8; 3] = [0x84, 0x01, 0x2b];

/// The text in `blob`, or `None` when `blob` is not an archive of the shape
/// above or its text is not UTF-8.
#[must_use]
pub fn decode(blob: &[u8]) -> Option<String> {
    let archive = blob.strip_prefix(HEADER)?;
    let start = archive
        .windows(C_STRING.len())
        .position(|window| window == C_STRING)?;
    let (length, rest) = length(archive.get(start + C_STRING.len()..)?)?;
    let text = rest.get(..length)?;
    String::from_utf8(text.to_vec()).ok()
}

/// Reads a length and returns it with the bytes after it.
fn length(bytes: &[u8]) -> Option<(usize, &[u8])> {
    let (&first, rest) = bytes.split_first()?;
    match first {
        0x81 => {
            let raw: [u8; 2] = rest.get(..2)?.try_into().ok()?;
            Some((usize::from(u16::from_le_bytes(raw)), rest.get(2..)?))
        }
        0x82 => {
            let raw: [u8; 4] = rest.get(..4)?.try_into().ok()?;
            Some((
                usize::try_from(u32::from_le_bytes(raw)).ok()?,
                rest.get(4..)?,
            ))
        }
        small if small < 0x81 => Some((usize::from(small), rest)),
        _ => None,
    }
}
