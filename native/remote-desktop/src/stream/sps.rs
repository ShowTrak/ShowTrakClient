//! The part of an H.264 stream that says what it is (the SPS), rewritten.
//!
//! Encoders leave out things the decoder at the other end then has to guess: which
//! colours the numbers mean, and that no frame ever waits for a later one. Without
//! the second a decoder may hold frames back to be safe, which is delay for
//! nothing. So the optional part at the end (the VUI) is always written here.

struct Reader<'a> {
    data: &'a [u8],
    at: usize,
}

impl Reader<'_> {
    fn bit(&mut self) -> Option<u32> {
        let byte = *self.data.get(self.at / 8)?;
        let bit = byte >> (7 - self.at % 8) & 1;
        self.at += 1;
        Some(u32::from(bit))
    }

    fn bits(&mut self, count: u32) -> Option<u32> {
        (0..count).try_fold(0, |value, _| Some(value << 1 | self.bit()?))
    }

    /// Exponential Golomb, unsigned.
    fn ue(&mut self) -> Option<u32> {
        let mut zeros = 0;
        while self.bit()? == 0 {
            zeros += 1;
            if zeros > 31 {
                return None;
            }
        }
        Some((1u32 << zeros) - 1 + self.bits(zeros)?)
    }

    fn se(&mut self) -> Option<i32> {
        let value = self.ue()? as i32;
        Some(if value % 2 == 0 {
            -(value / 2)
        } else {
            value / 2 + 1
        })
    }
}

#[derive(Default)]
struct Writer {
    data: Vec<u8>,
    at: usize,
}

impl Writer {
    fn bit(&mut self, bit: u32) {
        if self.at.is_multiple_of(8) {
            self.data.push(0);
        }
        if bit != 0 {
            self.data[self.at / 8] |= 0x80 >> (self.at % 8);
        }
        self.at += 1;
    }

    fn bits(&mut self, value: u32, count: u32) {
        for shift in (0..count).rev() {
            self.bit(value >> shift & 1);
        }
    }

    fn ue(&mut self, value: u32) {
        let length = (value + 1).ilog2();
        self.bits(0, length);
        self.bits(value + 1, length + 1);
    }
}

/// Take out the bytes that keep a start code from appearing inside.
fn unescape(nal: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(nal.len());
    let mut zeros = 0;
    for byte in nal {
        if zeros >= 2 && *byte == 3 {
            zeros = 0;
            continue;
        }
        zeros = if *byte == 0 { zeros + 1 } else { 0 };
        out.push(*byte);
    }
    out
}

fn escape(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len() + 4);
    let mut zeros = 0;
    for byte in data {
        if zeros >= 2 && *byte <= 3 {
            out.push(3);
            zeros = 0;
        }
        zeros = if *byte == 0 { zeros + 1 } else { 0 };
        out.push(*byte);
    }
    out
}

fn skip_scaling_list(reader: &mut Reader, size: u32) -> Option<()> {
    let (mut last, mut next) = (8i32, 8i32);
    for _ in 0..size {
        if next != 0 {
            next = (last + reader.se()? + 256) % 256;
        }
        last = if next == 0 { last } else { next };
    }
    Some(())
}

/// Read up to where the VUI starts. Answers how many reference frames there are.
fn read_to_vui(reader: &mut Reader) -> Option<u32> {
    let profile = reader.bits(8)?;
    reader.bits(16)?;
    reader.ue()?;
    if [100, 110, 122, 244, 44, 83, 86, 118, 128].contains(&profile) {
        let chroma = reader.ue()?;
        if chroma == 3 {
            reader.bit()?;
        }
        reader.ue()?;
        reader.ue()?;
        reader.bit()?;
        if reader.bit()? == 1 {
            for list in 0..if chroma == 3 { 12 } else { 8 } {
                if reader.bit()? == 1 {
                    skip_scaling_list(reader, if list < 6 { 16 } else { 64 })?;
                }
            }
        }
    }
    reader.ue()?;
    match reader.ue()? {
        0 => {
            reader.ue()?;
        }
        1 => {
            reader.bit()?;
            reader.se()?;
            reader.se()?;
            for _ in 0..reader.ue()?.min(255) {
                reader.se()?;
            }
        }
        _ => {}
    }
    let references = reader.ue()?;
    reader.bit()?;
    reader.ue()?;
    reader.ue()?;
    if reader.bit()? == 0 {
        reader.bit()?;
    }
    reader.bit()?;
    if reader.bit()? == 1 {
        for _ in 0..4 {
            reader.ue()?;
        }
    }
    Some(references)
}

/// An SPS (without its start code) with our own VUI, or `None` when it cannot be
/// read: then it is better sent as it is.
pub fn rewrite(nal: &[u8]) -> Option<Vec<u8>> {
    let data = unescape(nal);
    let (header, body) = data.split_first()?;
    let mut reader = Reader { data: body, at: 0 };
    let references = read_to_vui(&mut reader)?;
    // The flag itself has to be there.
    let end = reader.at;
    reader.bit()?;

    let mut writer = Writer::default();
    let mut copy = Reader { data: body, at: 0 };
    for _ in 0..end {
        writer.bit(copy.bit()?);
    }
    writer.bit(1); // vui_parameters_present_flag
    writer.bit(0); // aspect_ratio_info_present_flag
    writer.bit(0); // overscan_info_present_flag
    writer.bit(1); // video_signal_type_present_flag
    writer.bits(5, 3); // video_format: unspecified
    writer.bit(0); // video_full_range_flag
    writer.bit(1); // colour_description_present_flag
    writer.bits(1, 8); // colour_primaries: BT.709
    writer.bits(1, 8); // transfer_characteristics
    writer.bits(1, 8); // matrix_coefficients
    writer.bit(0); // chroma_loc_info_present_flag
    writer.bit(0); // timing_info_present_flag
    writer.bit(0); // nal_hrd_parameters_present_flag
    writer.bit(0); // vcl_hrd_parameters_present_flag
    writer.bit(0); // pic_struct_present_flag
    writer.bit(1); // bitstream_restriction_flag
    writer.bit(1); // motion_vectors_over_pic_boundaries_flag
    writer.ue(0); // max_bytes_per_pic_denom
    writer.ue(0); // max_bits_per_mb_denom
    writer.ue(16); // log2_max_mv_length_horizontal
    writer.ue(16); // log2_max_mv_length_vertical
    writer.ue(0); // max_num_reorder_frames
    writer.ue(references.max(1)); // max_dec_frame_buffering
    writer.bit(1); // rbsp_stop_one_bit

    let mut out = vec![*header];
    out.extend(escape(&writer.data));
    Some(out)
}

/// The codec string WebCodecs wants, such as `avc1.640028`.
pub fn codec(nal: &[u8]) -> Option<String> {
    let bytes = nal.get(1..4)?;
    Some(format!(
        "avc1.{:02x}{:02x}{:02x}",
        bytes[0], bytes[1], bytes[2]
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// From x264: High, 1280x720, with a VUI of its own.
    const HIGH: &[u8] = &[
        0x67, 0x64, 0x00, 0x1f, 0xac, 0xd9, 0x40, 0x50, 0x05, 0xbb, 0x01, 0x10, 0x00, 0x00, 0x03,
        0x00, 0x10, 0x00, 0x00, 0x03, 0x03, 0xc0, 0xf1, 0x83, 0x19, 0x60,
    ];

    #[test]
    fn golomb_numbers_survive() {
        let mut writer = Writer::default();
        let values = [0, 1, 2, 7, 16, 255, 65_535];
        for value in values {
            writer.ue(value);
        }
        let mut reader = Reader {
            data: &writer.data,
            at: 0,
        };
        for value in values {
            assert_eq!(reader.ue(), Some(value));
        }
    }

    #[test]
    fn escaping_goes_both_ways() {
        let data = [0, 0, 0, 0, 0, 1, 0, 0, 3, 5, 0, 0];
        let escaped = escape(&data);
        assert!(
            !escaped
                .windows(3)
                .any(|w| w[0] == 0 && w[1] == 0 && w[2] < 3)
        );
        assert_eq!(unescape(&escaped), data);
    }

    #[test]
    fn says_the_colours_and_that_nothing_waits() {
        let out = rewrite(HIGH).unwrap();
        assert_eq!(out[..4], HIGH[..4]);
        let data = unescape(&out);
        let mut reader = Reader {
            data: &data[1..],
            at: 0,
        };
        let references = read_to_vui(&mut reader).unwrap();
        assert_eq!(reader.bit(), Some(1));
        assert_eq!(reader.bits(2), Some(0));
        assert_eq!(reader.bits(5), Some(0b11010));
        assert_eq!(reader.bit(), Some(1));
        assert_eq!(reader.bits(24), Some(0x010101));
        assert_eq!(reader.bits(5), Some(0));
        assert_eq!(reader.bits(2), Some(3));
        assert_eq!([0; 4].map(|_| reader.ue().unwrap()), [0, 0, 16, 16]);
        assert_eq!(reader.ue(), Some(0));
        assert_eq!(reader.ue(), Some(references));
        // Doing it again changes nothing.
        assert_eq!(rewrite(&out).unwrap(), out);
    }

    #[test]
    fn what_cannot_be_read_is_left_alone() {
        assert!(rewrite(&[]).is_none());
        assert!(rewrite(&[0x67, 0x64]).is_none());
        assert!(rewrite(&[0x67, 0x64, 0, 0x1f, 0, 0, 0, 0, 0, 0, 0, 0]).is_none());
    }

    #[test]
    fn names_the_codec() {
        assert_eq!(codec(HIGH).unwrap(), "avc1.64001f");
        assert!(codec(&[0x67]).is_none());
    }
}
