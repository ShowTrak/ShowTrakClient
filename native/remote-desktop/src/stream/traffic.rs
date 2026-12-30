//! How much the stream connection has carried, for the client that started this: it
//! shows its own traffic, and cannot see a connection that is not its own.

use std::time::{Duration, Instant};

use serde_json::{Value, json};

const EVERY: Duration = Duration::from_secs(1);

/// Totals since the connection was made, without what the encryption adds.
#[derive(Default)]
pub struct Traffic {
    pub received: u64,
    pub sent: u64,
    told: (u64, u64),
    told_at: Option<Instant>,
}

impl Traffic {
    /// What to say now: something once a second, and only while there is something new.
    pub fn line(&mut self, now: Instant) -> Option<Value> {
        if self.told_at.is_some_and(|at| now < at + EVERY) {
            return None;
        }
        let line = self.last()?;
        self.told_at = Some(now);
        Some(line)
    }

    /// When to ask again, once `line` had its say. `None`: when more is carried.
    pub fn due(&self) -> Option<Instant> {
        let news = self.told != (self.received, self.sent);
        self.told_at.filter(|_| news).map(|at| at + EVERY)
    }

    /// What has not been said yet, whenever that was.
    pub fn last(&mut self) -> Option<Value> {
        if self.told == (self.received, self.sent) {
            return None;
        }
        self.told = (self.received, self.sent);
        Some(json!({ "t": "traffic", "received": self.received, "sent": self.sent }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn it_is_said_once_a_second_and_only_when_there_is_more() {
        let mut traffic = Traffic::default();
        let start = Instant::now();
        assert_eq!(traffic.line(start), None);
        assert_eq!(traffic.due(), None, "nothing to wake up for");

        traffic.sent = 500;
        let first = traffic.line(start).unwrap();
        assert_eq!(first, json!({ "t": "traffic", "received": 0, "sent": 500 }));

        traffic.received = 20;
        let half = start + EVERY / 2;
        assert_eq!(traffic.line(half), None);
        assert_eq!(traffic.due(), Some(start + EVERY));
        let second = traffic.line(start + EVERY).unwrap();
        assert_eq!(
            second,
            json!({ "t": "traffic", "received": 20, "sent": 500 })
        );
        assert_eq!(traffic.line(start + EVERY * 5), None);
    }

    #[test]
    fn the_rest_is_said_at_the_end() {
        let mut traffic = Traffic::default();
        let now = Instant::now();
        traffic.sent = 1;
        assert!(traffic.line(now).is_some());
        assert_eq!(traffic.last(), None);
        traffic.sent = 2;
        assert_eq!(traffic.last().unwrap()["sent"], 2);
    }
}
