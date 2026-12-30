//! JSON lines: how this program talks to whatever started it.

use std::io::{BufRead, Read, Write};

use serde_json::Value;

/// Longer than any line that means something: a pasted text is the longest.
const MAX_LINE: u64 = 1024 * 1024;

/// The next line that is JSON, or `None` at the end. Other lines are skipped.
pub fn next(input: &mut impl BufRead) -> Option<Value> {
    let mut line = Vec::new();
    loop {
        line.clear();
        match input.by_ref().take(MAX_LINE).read_until(b'\n', &mut line) {
            Ok(0) | Err(_) => return None,
            // Too long to be ours. There is no telling where the next one starts.
            Ok(_) if line.len() as u64 == MAX_LINE && line.last() != Some(&b'\n') => return None,
            Ok(_) => {}
        }
        if let Ok(value) = serde_json::from_slice(&line) {
            return Some(value);
        }
    }
}

/// Write one line to standard output. A caller that is gone is not an error: the
/// end of standard input says the same.
#[cfg_attr(target_os = "macos", allow(dead_code))]
pub fn say(value: &Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{value}").and_then(|()| out.flush());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_json_and_skips_the_rest() {
        let mut input = "{\"t\":\"a\"}\nnonsense\n\n{\"t\":\"b\"}".as_bytes();
        assert_eq!(next(&mut input).unwrap()["t"], "a");
        assert_eq!(next(&mut input).unwrap()["t"], "b");
        assert!(next(&mut input).is_none());
    }

    #[test]
    fn a_line_without_end_is_the_end() {
        let mut input = std::io::BufReader::new(std::io::repeat(b'x'));
        assert!(next(&mut input).is_none());
    }
}
