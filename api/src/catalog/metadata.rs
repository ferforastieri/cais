use chrono::{DateTime, NaiveDateTime, Utc};
use exif::{In, Tag, Value as Exif};
use serde_json::{Value, json};
use std::{
    fs::File,
    io::{BufReader, Read},
    time::SystemTime,
};

pub fn date(raw: &str) -> Option<String> {
    let part = raw.get(..19)?;
    [
        "%Y:%m:%d %H:%M:%S",
        "%Y-%m-%dT%H:%M:%S",
        "%Y-%m-%d %H:%M:%S",
    ]
    .iter()
    .find_map(|fmt| NaiveDateTime::parse_from_str(part, fmt).ok())
    .map(|d| d.format("%Y-%m-%dT%H:%M:%S").to_string())
}
fn coordinate(data: &exif::Exif, tag: Tag, sign: Tag) -> Option<f64> {
    let Exif::Rational(v) = &data.get_field(tag, In::PRIMARY)?.value else {
        return None;
    };
    let value = v.first()?.to_f64() + v.get(1)?.to_f64() / 60. + v.get(2)?.to_f64() / 3600.;
    let dir = text(data, sign)?;
    Some(if matches!(dir.as_str(), "S" | "W") {
        -value
    } else {
        value
    })
}
fn text(data: &exif::Exif, tag: Tag) -> Option<String> {
    let Exif::Ascii(v) = &data.get_field(tag, In::PRIMARY)?.value else {
        return None;
    };
    Some(
        String::from_utf8_lossy(v.first()?)
            .trim()
            .chars()
            .take(1024)
            .collect(),
    )
}
fn gps(raw: &str) -> Option<f64> {
    let mut parts = raw.trim_end_matches(['N', 'S', 'E', 'W']).split(',');
    let degrees = parts.next()?.parse::<f64>().ok()?;
    let value = degrees + parts.next().unwrap_or("0").parse::<f64>().ok()? / 60.;
    Some(if raw.ends_with(['W', 'S']) {
        -value
    } else {
        value
    })
}
fn xmp(meta: &mut Value, xml: &str) {
    let options = roxmltree::ParsingOptions {
        nodes_limit: 8192,
        ..Default::default()
    };
    let Ok(doc) = roxmltree::Document::parse_with_options(xml, options) else {
        return;
    };
    for node in doc.descendants().filter(|n| n.is_element()) {
        let fields = node
            .attributes()
            .map(|a| (a.name(), a.value()))
            .chain(node.text().map(|t| (node.tag_name().name(), t)));
        for (key, value) in fields {
            let value = value.trim();
            if value.is_empty() || value.len() > 2048 {
                continue;
            }
            match key {
                "DateTimeOriginal" | "CreateDate" | "DateCreated" => {
                    if let Some(t) = date(value) {
                        meta["taken"] = json!(t);
                        if let Some(offset) = value.get(19..).filter(|v| !v.is_empty()) {
                            meta["timeZone"] = json!(offset);
                        }
                    }
                }
                "GPSLatitude" => meta["latitude"] = json!(gps(value)),
                "GPSLongitude" => meta["longitude"] = json!(gps(value)),
                "City" => meta["city"] = json!(value),
                "Country" => meta["country"] = json!(value),
                "description" | "Description" => meta["description"] = json!(value),
                "li" if node
                    .ancestors()
                    .any(|n| n.tag_name().name() == "description") =>
                {
                    meta["description"] = json!(value)
                }
                _ => {}
            }
        }
    }
}
pub fn read(file: File, side: Option<File>, mtime: SystemTime, video: bool) -> Value {
    let fallback = DateTime::<Utc>::from(mtime)
        .format("%Y-%m-%dT%H:%M:%S")
        .to_string();
    let mut meta = json!({"taken":fallback,"timeZone":"UTC","dateSource":"mtime"});
    if !video {
        let mut bytes = Vec::new();
        if file.take(512 * 1024).read_to_end(&mut bytes).is_ok()
            && let Ok(data) = exif::Reader::new()
                .read_from_container(&mut BufReader::new(std::io::Cursor::new(bytes)))
        {
            if let Some(t) = text(&data, Tag::DateTimeOriginal)
                .or_else(|| text(&data, Tag::DateTime))
                .and_then(|s| date(&s))
            {
                meta["taken"] = json!(t);
                meta["timeZone"] = json!(text(&data, Tag::OffsetTimeOriginal));
                meta["dateSource"] = json!("EXIF");
            }
            meta["latitude"] = json!(coordinate(&data, Tag::GPSLatitude, Tag::GPSLatitudeRef));
            meta["longitude"] = json!(coordinate(&data, Tag::GPSLongitude, Tag::GPSLongitudeRef));
            meta["description"] = json!(text(&data, Tag::ImageDescription));
            meta["model"] = json!(text(&data, Tag::Model));
        }
    }
    if let Some(side) = side {
        let mut xml = String::new();
        if side.take(256 * 1024).read_to_string(&mut xml).is_ok() {
            let old = meta["taken"].clone();
            xmp(&mut meta, &xml);
            if meta["taken"] != old {
                meta["dateSource"] = json!("XMP");
            }
        }
    }
    meta
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exif_time_and_xmp_location() {
        use std::io::Write;
        let mut photo = tempfile::tempfile().unwrap();
        // JPEG APP1, TIFF little-endian com uma entrada DateTime.
        let mut bytes=b"\xff\xd8\xff\xe1\x00\x36Exif\0\0II\x2a\0\x08\0\0\0\x01\0\x32\x01\x02\0\x14\0\0\0\x1a\0\0\0\0\0\0\0".to_vec();
        bytes.extend(b"2026:01:02 03:04:05\0\xff\xd9");
        photo.write_all(&bytes).unwrap();
        use std::io::Seek;
        photo.rewind().unwrap();
        let mut side = tempfile::tempfile().unwrap();
        side.write_all(br#"<x GPSLatitude="23,30S" GPSLongitude="46,30W"/>"#)
            .unwrap();
        side.rewind().unwrap();
        let meta = read(photo, Some(side), SystemTime::UNIX_EPOCH, false);
        assert_eq!(meta["dateSource"], "EXIF");
        assert_eq!(meta["taken"], "2026-01-02T03:04:05");
        assert_eq!(meta["longitude"], -46.5);
    }
}
