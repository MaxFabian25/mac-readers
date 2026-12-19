//! Embeds `Info.plist` in the binary's `__TEXT,__info_plist` section. It names
//! the one permission the reader asks for and the sentence macOS shows with it.

fn main() {
    println!("cargo::rerun-if-changed=Info.plist");
    let folder = std::env::var("CARGO_MANIFEST_DIR").unwrap_or_default();
    println!("cargo::rustc-link-arg-bins=-Wl,-sectcreate,__TEXT,__info_plist,{folder}/Info.plist");
}
