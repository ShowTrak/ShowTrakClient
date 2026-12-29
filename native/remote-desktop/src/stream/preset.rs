//! The presets of docs/remote-desktop.md: how large, how often, how much.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Preset {
    pub name: &'static str,
    /// The box the picture fits in.
    width: u32,
    height: u32,
    pub fps: u32,
    /// Bits per second, at most.
    pub bitrate: u32,
}

const PRESETS: [Preset; 4] = [
    preset("sharp", 2560, 1440, 30, 8_000_000),
    preset("balanced", 1920, 1080, 20, 3_000_000),
    preset("low", 1280, 720, 10, 800_000),
    preset("minimal", 960, 540, 4, 300_000),
];

const fn preset(name: &'static str, width: u32, height: u32, fps: u32, bitrate: u32) -> Preset {
    Preset {
        name,
        width,
        height,
        fps,
        bitrate,
    }
}

impl Preset {
    pub fn find(name: &str) -> Option<Preset> {
        PRESETS.into_iter().find(|preset| preset.name == name)
    }

    /// The size a monitor is sent at: its own shape, never enlarged, even both ways.
    pub fn fit(&self, width: u32, height: u32) -> (u32, u32) {
        let (across, down) = if height > width {
            (self.height, self.width)
        } else {
            (self.width, self.height)
        };
        let (width, height) = (width.max(2), height.max(2));
        let scale = (f64::from(across) / f64::from(width))
            .min(f64::from(down) / f64::from(height))
            .min(1.0);
        let even = |size: u32| (((f64::from(size) * scale) / 2.0 + 1e-6).floor() as u32 * 2).max(2);
        (even(width), even(height))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fit(name: &str, width: u32, height: u32) -> (u32, u32) {
        Preset::find(name).unwrap().fit(width, height)
    }

    #[test]
    fn fits_the_box_and_keeps_the_shape() {
        assert_eq!(fit("balanced", 3840, 2160), (1920, 1080));
        assert_eq!(fit("sharp", 3840, 2160), (2560, 1440));
        assert_eq!(fit("balanced", 1920, 1200), (1728, 1080));
        assert_eq!(fit("minimal", 1920, 1080), (960, 540));
        assert_eq!(fit("balanced", 3440, 1440), (1920, 802));
    }

    #[test]
    fn never_enlarges_and_is_always_even() {
        assert_eq!(fit("sharp", 1280, 800), (1280, 800));
        assert_eq!(fit("sharp", 1367, 769), (1366, 768));
        assert_eq!(fit("low", 1, 1), (2, 2));
    }

    #[test]
    fn a_portrait_monitor_turns_the_box() {
        assert_eq!(fit("balanced", 1080, 1920), (1080, 1920));
        assert_eq!(fit("low", 1080, 1920), (720, 1280));
    }

    #[test]
    fn knows_only_its_own_names() {
        assert!(Preset::find("auto").is_none());
        assert_eq!(Preset::find("low").unwrap().fps, 10);
    }
}
