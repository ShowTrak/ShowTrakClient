//! Linux on X11: what has been drawn, as the X server's DAMAGE extension knows it.

use x11rb::connection::Connection;
use x11rb::errors::ReplyError;
use x11rb::protocol::damage::{ConnectionExt as _, ReportLevel};
use x11rb::protocol::xfixes::ConnectionExt as _;
use x11rb::protocol::xproto::Rectangle;
use x11rb::rust_connection::RustConnection;

use crate::input::Bounds;

pub fn gone(error: impl std::fmt::Display) -> String {
    format!("the X server is gone: {error}")
}

/// For an extension that is asked for and not there.
pub fn missing<E>(name: &str) -> impl FnOnce(E) -> String + use<'_, E> {
    move |_| format!("this X server has no {name} extension")
}

/// Everything that is drawn on the screen, whichever window it is drawn in. Says so
/// with one event, and then nothing until it has been subtracted.
pub struct Damage {
    pub id: u32,
    /// What has been drawn, while it is looked at.
    drawn: u32,
}

impl Damage {
    pub fn open(connection: &RustConnection, root: u32) -> Result<Damage, String> {
        connection
            .xfixes_query_version(5, 0)
            .map_err(gone)?
            .reply()
            .map_err(missing("XFIXES"))?;
        connection
            .damage_query_version(1, 1)
            .map_err(gone)?
            .reply()
            .map_err(missing("DAMAGE"))?;
        let id = connection.generate_id().map_err(gone)?;
        connection
            .damage_create(id, root, ReportLevel::NON_EMPTY)
            .map_err(gone)?
            .check()
            .map_err(|error| format!("cannot watch the screen: {error}"))?;
        let drawn = connection.generate_id().map_err(gone)?;
        connection.xfixes_create_region(drawn, &[]).map_err(gone)?;
        Ok(Damage { id, drawn })
    }

    /// Whether any of what has been drawn since the last time is on the monitor.
    pub fn drawn_on(
        &self,
        connection: &RustConnection,
        bounds: &Bounds,
    ) -> Result<bool, ReplyError> {
        connection.damage_subtract(self.id, 0u32, self.drawn)?;
        let drawn = connection.xfixes_fetch_region(self.drawn)?.reply()?;
        Ok(drawn.rectangles.iter().any(|part| on(bounds, part)))
    }
}

fn on(bounds: &Bounds, part: &Rectangle) -> bool {
    touches(
        bounds,
        f64::from(part.x),
        f64::from(part.y),
        f64::from(part.width),
        f64::from(part.height),
    )
}

pub fn touches(bounds: &Bounds, x: f64, y: f64, width: f64, height: f64) -> bool {
    x < bounds.x + bounds.width
        && y < bounds.y + bounds.height
        && x + width > bounds.x
        && y + height > bounds.y
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn only_what_is_on_the_monitor_counts() {
        let second =
            Bounds::parse(&json!({ "x": 1920, "y": 0, "width": 1280, "height": 720 })).unwrap();
        let part = |x, y, width, height| Rectangle {
            x,
            y,
            width,
            height,
        };
        assert!(!on(&second, &part(0, 0, 1920, 1080)));
        assert!(on(&second, &part(0, 0, 1921, 1080)));
        assert!(!on(&second, &part(1920, 720, 100, 100)));
        assert!(on(&second, &part(3199, 719, 100, 100)));
    }
}
