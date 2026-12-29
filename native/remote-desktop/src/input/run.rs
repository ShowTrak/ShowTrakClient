//! `showtrak-desktop input` (macOS, Linux): replays what is written to its standard
//! input until that ends. It waits for the next line and does nothing else, so it
//! costs nothing while nobody moves the mouse.

use std::io::BufRead;

use serde_json::Value;

use super::{Backend, Bounds, Replayer};
use crate::lines;

pub fn run<B: Backend>(open: impl FnOnce(Bounds) -> Result<B, String>) -> Result<(), String> {
    let mut input = std::io::stdin().lock();
    let bounds = match lines::next(&mut input) {
        Some(first) if first["t"] == "init" => {
            Bounds::parse(&first["bounds"]).ok_or("the monitor's bounds make no sense")?
        }
        Some(_) => return Err("the first line has to be init".into()),
        None => return Ok(()),
    };
    let mut replayer = Replayer::new(open(bounds)?);
    replay(&mut input, &mut replayer);
    // The caller is gone or finished: nothing may stay held down.
    replayer.release();
    Ok(())
}

fn replay<B: Backend>(input: &mut impl BufRead, replayer: &mut Replayer<B>) {
    while let Some(line) = lines::next(input) {
        match line.get("t").and_then(Value::as_str) {
            Some("input") => replayer.apply(&line["events"]),
            Some("release") => replayer.release(),
            _ => {}
        }
    }
}
