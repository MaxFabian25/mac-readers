//! Embeds `Info.plist` in the binary's `__TEXT,__info_plist` section, so the
//! binary carries its own identifier. It asks for no permission: macOS has no
//! prompt for Full Disk Access.

fn main() {
    println!("cargo::rerun-if-changed=Info.plist");
    let folder = std::env::var("CARGO_MANIFEST_DIR").unwrap_or_default();
    println!("cargo::rustc-link-arg-bins=-Wl,-sectcreate,__TEXT,__info_plist,{folder}/Info.plist");
}
