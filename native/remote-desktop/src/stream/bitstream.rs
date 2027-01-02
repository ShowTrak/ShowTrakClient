//! What an encoder hands over, made into what the contract asks for: Annex B, and
//! on every key frame everything a decoder needs to start there.

use super::sps;

const SPS: u8 = 7;
const PPS: u8 = 8;
const IDR: u8 = 5;

/// One frame, ready to send.
#[derive(Debug, PartialEq)]
pub struct Unit {
    pub key: bool,
    pub data: Vec<u8>,
}

/// Remembers the parameter sets of one encoder.
#[derive(Default)]
pub struct Assembler {
    sps: Vec<u8>,
    pps: Vec<Vec<u8>>,
    codec: Option<String>,
}

impl Assembler {
    /// The parameter sets an encoder announces apart from its frames.
    pub fn header(&mut self, data: &[u8]) {
        let mut pps = Vec::new();
        for nal in nals(data) {
            self.remember(nal, &mut pps);
        }
        if !pps.is_empty() {
            self.pps = pps;
        }
    }

    /// Known from the first key frame on.
    pub fn codec(&self) -> Option<&str> {
        self.codec.as_deref()
    }

    fn remember(&mut self, nal: &[u8], pps: &mut Vec<Vec<u8>>) {
        match nal[0] & 0x1f {
            SPS => {
                self.codec = sps::codec(nal);
                self.sps = sps::rewrite(nal).unwrap_or_else(|| nal.to_vec());
            }
            PPS => pps.push(nal.to_vec()),
            _ => {}
        }
    }

    pub fn unit(&mut self, data: &[u8]) -> Unit {
        let mut pps = Vec::new();
        let mut rest = Vec::new();
        let mut key = false;
        for nal in nals(data) {
            match nal[0] & 0x1f {
                SPS | PPS => self.remember(nal, &mut pps),
                kind => {
                    key |= kind == IDR;
                    rest.push(nal);
                }
            }
        }
        if !pps.is_empty() {
            self.pps = pps;
        }
        let mut out = Vec::with_capacity(data.len() + 64);
        let mut put = |nal: &[u8]| {
            out.extend_from_slice(&[0, 0, 0, 1]);
            out.extend_from_slice(nal);
        };
        // An access unit delimiter has to stay in front of everything else.
        let delimiter = rest.first().is_some_and(|nal| nal[0] & 0x1f == 9);
        let (first, rest) = rest.split_at(usize::from(delimiter));
        first.iter().for_each(|nal| put(nal));
        if key {
            put(&self.sps);
            self.pps.iter().for_each(|nal| put(nal));
        }
        rest.iter().for_each(|nal| put(nal));
        Unit { key, data: out }
    }
}

/// The same units with start codes in front instead of their length, which is how
/// VideoToolbox writes it: in so many bytes, the largest first. `None` when it is cut
/// short.
#[cfg(any(target_os = "macos", test))]
pub fn from_lengths(mut data: &[u8], prefix: usize) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(data.len() + 16);
    while !data.is_empty() {
        let (length, rest) = data.split_at_checked(prefix)?;
        let length = length
            .iter()
            .fold(0, |length, byte| length << 8 | usize::from(*byte));
        let (nal, rest) = rest.split_at_checked(length)?;
        out.extend_from_slice(&[0, 0, 0, 1]);
        out.extend_from_slice(nal);
        data = if prefix == 0 { &[] } else { rest };
    }
    Some(out)
}

/// The units between the start codes. None of them is empty.
fn nals(data: &[u8]) -> impl Iterator<Item = &[u8]> {
    let mut rest = after_start_code(data);
    std::iter::from_fn(move || {
        loop {
            let current = rest?;
            let end = find_start_code(current);
            rest = end.and_then(|at| after_start_code(&current[at..]));
            // Zeros before the next start code belong to it, not to the unit.
            let mut nal = &current[..end.unwrap_or(current.len())];
            while let [head @ .., 0] = nal {
                nal = head;
            }
            if !nal.is_empty() {
                return Some(nal);
            }
        }
    })
}

fn find_start_code(data: &[u8]) -> Option<usize> {
    let mut at = 0;
    while at + 2 < data.len() {
        // Most bytes rule out three positions at once.
        match data[at + 2] {
            1 if data[at] == 0 && data[at + 1] == 0 => return Some(at),
            0 => at += 1,
            _ => at += 3,
        }
    }
    None
}

fn after_start_code(data: &[u8]) -> Option<&[u8]> {
    find_start_code(data).map(|at| &data[at + 3..])
}

#[cfg(test)]
mod tests {
    use super::*;

    const SPS_NAL: &[u8] = &[0x67, 0x64];
    const PPS_NAL: &[u8] = &[0x68, 0xee];
    const IDR_NAL: &[u8] = &[0x65, 1, 2, 3];
    const DELTA_NAL: &[u8] = &[0x41, 9, 9];
    const AUD_NAL: &[u8] = &[0x09, 0xf0];

    fn stream(nals: &[&[u8]]) -> Vec<u8> {
        nals.iter()
            .flat_map(|nal| [&[0, 0, 0, 1], *nal].concat())
            .collect()
    }

    #[test]
    fn splits_at_start_codes_of_both_lengths() {
        let data = [
            0, 0, 1, 0x67, 5, 0, 0, 0, 1, 0x68, 0, 3, 0, 0, 1, 0, 0, 1, 0x65, 1, 0, 0,
        ];
        let found: Vec<&[u8]> = nals(&data).collect();
        assert_eq!(found, [&[0x67, 5][..], &[0x68, 0, 3], &[0x65, 1]]);
        assert_eq!(nals(&[]).count(), 0);
        assert_eq!(nals(&[0, 0, 1]).count(), 0);
        assert_eq!(nals(&[1, 2, 3, 4]).count(), 0);
    }

    #[test]
    fn lengths_become_start_codes() {
        let data = [&[0, 0, 0, 2][..], PPS_NAL, &[0, 0, 0, 4], IDR_NAL].concat();
        let units = stream(&[PPS_NAL, IDR_NAL]);
        assert_eq!(from_lengths(&data, 4), Some(units));
        assert_eq!(from_lengths(&[2, 0x68, 0xee], 1), Some(stream(&[PPS_NAL])));
        assert_eq!(from_lengths(&[], 4), Some(Vec::new()));
        for short in [&data[..3], &data[..5], &data[..data.len() - 1]] {
            assert_eq!(from_lengths(short, 4), None);
        }
    }

    #[test]
    fn a_key_frame_without_parameter_sets_gets_them() {
        let mut assembler = Assembler::default();
        assembler.header(&stream(&[SPS_NAL, PPS_NAL]));
        let unit = assembler.unit(&stream(&[AUD_NAL, IDR_NAL]));
        assert!(unit.key);
        assert_eq!(unit.data, stream(&[AUD_NAL, SPS_NAL, PPS_NAL, IDR_NAL]));
    }

    #[test]
    fn parameter_sets_are_sent_once_per_key_frame() {
        let mut assembler = Assembler::default();
        let whole = stream(&[SPS_NAL, PPS_NAL, IDR_NAL]);
        assert_eq!(
            assembler.unit(&whole),
            Unit {
                key: true,
                data: whole.clone()
            }
        );
        assert_eq!(assembler.unit(&whole).data, whole);
        let unit = assembler.unit(&stream(&[DELTA_NAL]));
        assert_eq!(
            unit,
            Unit {
                key: false,
                data: stream(&[DELTA_NAL])
            }
        );
    }

    #[test]
    fn the_codec_comes_from_the_stream() {
        let mut assembler = Assembler::default();
        assert!(assembler.codec().is_none());
        assembler.unit(&stream(&[&[0x67, 0x64, 0, 0x28, 1], PPS_NAL, IDR_NAL]));
        assert_eq!(assembler.codec(), Some("avc1.640028"));
    }
}
