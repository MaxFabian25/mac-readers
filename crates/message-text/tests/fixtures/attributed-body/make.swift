// Writes the attributedBody fixtures that crates/message-text/tests/typedstream.rs
// decodes: NSArchiver archives of NSAttributedStrings with synthetic text, the
// format Messages stores in message.attributedBody. It reads no Messages data.
// Run on a Mac from the repository root:
//   swift crates/message-text/tests/fixtures/attributed-body/make.swift crates/message-text/tests/fixtures/attributed-body
import Foundation

let folder = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
let texts: [(String, String)] = [
    ("ascii", "Synthetic fixture text."),
    ("danish", "Blåbærgrød på Ærø"),
    ("emoji", "Synthetic 👋🏽 fixture 🎉"),
    ("attachment", "Before \u{FFFC} after"),
    ("empty", ""),
    ("bytes-600", String(repeating: "abcdefghij", count: 60)),
    ("bytes-40000", String(repeating: "abcdefghij", count: 4_000)),
]
for (name, text) in texts {
    let data = NSArchiver.archivedData(withRootObject: NSAttributedString(string: text))
    try data.write(to: folder.appendingPathComponent("\(name).bin"))
}
