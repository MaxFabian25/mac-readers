//! The readers must unwind on a panic: `serve_routes` turns a panic while
//! answering into a `500` and keeps serving. A build with `panic = "abort"`
//! would end the reader instead, so it does not compile.

#[cfg(panic = "abort")]
compile_error!(
    "the readers must unwind on a panic; remove panic = \"abort\" from the Cargo profile, .cargo/config.toml or CARGO_PROFILE_RELEASE_PANIC"
);
