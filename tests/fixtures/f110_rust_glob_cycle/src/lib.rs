// Found on dtolnay/semver: the crate root re-exports a name from a module, and that module imports the same name back
// through the crate root (plus glob imports both ways). Looking the name up must terminate and must not guess.
mod a;
mod b;
mod parse;
pub use crate::parse::Error;
pub use a::*;

pub fn run() -> u32 {
    let _e = Error::new();
    missing_everywhere() + a::from_a()
}
