//! Keys and buttons that could not be let go of: Windows drops the release of a key,
//! like anything else that is replayed, while a program with more rights is in front or
//! the lock screen is up. Task Manager is the usual one, and Ctrl+Shift+Esc the usual
//! way there. Forgotten, they would stay down for whoever sits at the machine.

/// By virtual key code, a button of the mouse too.
#[derive(Default)]
pub struct Owed(Vec<u16>);

impl Owed {
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn codes(&self) -> &[u16] {
        &self.0
    }

    /// These were let go of and it may not have arrived.
    pub fn keep(&mut self, released: impl Iterator<Item = u16>) {
        for code in released {
            if !self.0.contains(&code) {
                self.0.push(code);
            }
        }
    }

    /// What there is to let go of now that it arrives again. Not what is up already:
    /// Windows lets go of everything itself when the desktop changes, and somebody at
    /// the machine may have pressed the key since.
    pub fn settle(&mut self, is_down: impl Fn(u16) -> bool) -> Vec<u16> {
        let mut owed = std::mem::take(&mut self.0);
        owed.retain(|code| is_down(*code));
        owed
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_did_not_arrive_is_let_go_of_once_and_only_if_it_is_still_down() {
        let mut owed = Owed::default();
        assert!(owed.is_empty());
        owed.keep([0xa0, 0xa2].into_iter());
        owed.keep([0xa2, 0x01].into_iter());
        assert_eq!(owed.codes(), [0xa0, 0xa2, 0x01]);
        assert_eq!(owed.settle(|code| code != 0xa0), [0xa2, 0x01]);
        assert!(owed.is_empty());
        assert!(owed.settle(|_| true).is_empty());
    }
}
