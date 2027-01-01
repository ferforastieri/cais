//! Miniaturas de exibição para grades e listas.
//!
//! A miniatura é uma redução sem perda (WebP VP8L) guardada em memória por
//! pouco tempo. O arquivo original nunca é alterado nem comprimido: a prévia e
//! o download continuam servindo os bytes originais.

use std::{
    fs::File,
    io::{BufReader, Seek, SeekFrom},
    path::PathBuf,
    sync::{Arc, Mutex, OnceLock},
    time::SystemTime,
};

use image::{ExtendedColorType, ImageEncoder, ImageFormat, ImageReader, codecs::webp::WebPEncoder};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

/// Menor e maior lado aceito para a miniatura.
pub const MIN_EDGE: u32 = 32;
pub const MAX_EDGE: u32 = 640;
/// Acima disso a decodificação completa pesaria demais no servidor.
const MAX_SOURCE_PIXELS: u64 = 40_000_000;
/// Cache curto em memória: poucas miniaturas, teto de bytes explícito.
const CACHE_MAX_BYTES: usize = 8 * 1024 * 1024;
const CACHE_MAX_ITEMS: usize = 128;

/// Limita a decodificação simultânea para conter o pico de memória.
static SEMAPHORE: OnceLock<Arc<Semaphore>> = OnceLock::new();

fn semaphore() -> &'static Arc<Semaphore> {
    SEMAPHORE.get_or_init(|| Arc::new(Semaphore::new(2)))
}

#[derive(Debug)]
pub enum ThumbError {
    Unsupported,
    TooLarge,
    Io,
    Decode,
    Encode,
}

impl From<image::ImageError> for ThumbError {
    fn from(error: image::ImageError) -> Self {
        match error {
            image::ImageError::Unsupported(_) => Self::Unsupported,
            image::ImageError::Limits(_) => Self::TooLarge,
            image::ImageError::IoError(_) => Self::Io,
            _ => Self::Decode,
        }
    }
}

#[derive(Debug, Clone)]
pub struct Thumbnail {
    pub bytes: Arc<Vec<u8>>,
    pub etag: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct CacheKey {
    canonical: PathBuf,
    len: u64,
    modified_ns: u128,
    edge: u32,
}

struct CacheEntry {
    key: CacheKey,
    bytes: Arc<Vec<u8>>,
}

#[derive(Default)]
struct Cache {
    entries: Vec<CacheEntry>,
    total_bytes: usize,
}

static CACHE: OnceLock<Mutex<Cache>> = OnceLock::new();

fn cache() -> &'static Mutex<Cache> {
    CACHE.get_or_init(|| Mutex::new(Cache::default()))
}

pub async fn permit() -> OwnedSemaphorePermit {
    semaphore()
        .clone()
        .acquire_owned()
        .await
        .expect("semáforo de miniaturas não é fechado")
}

fn modified_ns(modified: Option<SystemTime>) -> u128 {
    modified
        .and_then(|value| value.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map(|value| value.as_nanos())
        .unwrap_or(0)
}

pub(crate) fn invalidate_catalog() {
    let mut cache = cache().lock().unwrap_or_else(|error| error.into_inner());
    cache
        .entries
        .retain(|item| !item.key.canonical.starts_with("catalog"));
    cache.total_bytes = cache.entries.iter().map(|item| item.bytes.len()).sum();
}

fn cache_get(key: &CacheKey) -> Option<Arc<Vec<u8>>> {
    let mut cache = cache()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let position = cache.entries.iter().position(|entry| entry.key == *key)?;
    let entry = cache.entries.remove(position);
    let bytes = entry.bytes.clone();
    cache.entries.push(entry);
    Some(bytes)
}

fn cache_store(key: CacheKey, bytes: Arc<Vec<u8>>) {
    let mut cache = cache()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(position) = cache.entries.iter().position(|entry| entry.key == key) {
        let old = cache.entries.remove(position);
        cache.total_bytes = cache.total_bytes.saturating_sub(old.bytes.len());
    }
    while !cache.entries.is_empty()
        && (cache.entries.len() >= CACHE_MAX_ITEMS
            || cache.total_bytes + bytes.len() > CACHE_MAX_BYTES)
    {
        let removed = cache.entries.remove(0);
        cache.total_bytes = cache.total_bytes.saturating_sub(removed.bytes.len());
    }
    cache.total_bytes += bytes.len();
    cache.entries.push(CacheEntry { key, bytes });
}

fn supported_format(format: Option<ImageFormat>) -> bool {
    matches!(
        format,
        Some(
            ImageFormat::Jpeg
                | ImageFormat::Png
                | ImageFormat::WebP
                | ImageFormat::Gif
                | ImageFormat::Bmp
        )
    )
}

/// Gera (ou reutiliza do cache) a miniatura WebP sem perda do arquivo aberto.
pub fn generate(
    file: &mut File,
    canonical: PathBuf,
    len: u64,
    modified: Option<SystemTime>,
    edge: u32,
) -> Result<Thumbnail, ThumbError> {
    if !(MIN_EDGE..=MAX_EDGE).contains(&edge) {
        return Err(ThumbError::Unsupported);
    }
    let mtime = modified_ns(modified);
    let key = CacheKey {
        canonical,
        len,
        modified_ns: mtime,
        edge,
    };
    let etag = format!("\"thumb-{edge}-{len:x}-{mtime:x}\"");
    if let Some(bytes) = cache_get(&key) {
        return Ok(Thumbnail { bytes, etag });
    }

    file.seek(SeekFrom::Start(0)).map_err(|_| ThumbError::Io)?;
    let reader = ImageReader::new(BufReader::new(
        file.try_clone().map_err(|_| ThumbError::Io)?,
    ));
    let reader = reader.with_guessed_format().map_err(|_| ThumbError::Io)?;
    if !supported_format(reader.format()) {
        return Err(ThumbError::Unsupported);
    }
    let (width, height) = reader.into_dimensions()?;
    if width == 0 || height == 0 {
        return Err(ThumbError::Unsupported);
    }
    if u64::from(width).saturating_mul(u64::from(height)) > MAX_SOURCE_PIXELS {
        return Err(ThumbError::TooLarge);
    }

    file.seek(SeekFrom::Start(0)).map_err(|_| ThumbError::Io)?;
    let reader = ImageReader::new(BufReader::new(
        file.try_clone().map_err(|_| ThumbError::Io)?,
    ));
    let reader = reader.with_guessed_format().map_err(|_| ThumbError::Io)?;
    let image = if reader.format() == Some(ImageFormat::Jpeg) && width.max(height) > edge * 2 {
        // Redução durante a IDCT evita materializar o RGB original de fotos grandes.
        let mut decoder = jpeg_decoder::Decoder::new(reader.into_inner());
        decoder.set_max_decoding_buffer_size(32 * 1024 * 1024);
        let (w, h) = decoder
            .scale(edge as u16, edge as u16)
            .map_err(|_| ThumbError::Decode)?;
        let pixels = decoder.decode().map_err(|_| ThumbError::Decode)?;
        let (w, h) = (u32::from(w), u32::from(h));
        match decoder.info().ok_or(ThumbError::Decode)?.pixel_format {
            jpeg_decoder::PixelFormat::RGB24 => {
                image::RgbImage::from_raw(w, h, pixels).map(image::DynamicImage::ImageRgb8)
            }
            jpeg_decoder::PixelFormat::L8 => {
                image::GrayImage::from_raw(w, h, pixels).map(image::DynamicImage::ImageLuma8)
            }
            _ => None,
        }
        .ok_or(ThumbError::Unsupported)?
    } else {
        let mut reader = reader;
        let mut limits = image::Limits::default();
        limits.max_alloc = Some(96 * 1024 * 1024);
        reader.limits(limits);
        reader.decode()?
    };
    let resized = image.thumbnail(edge, edge);
    let has_alpha = resized.color().has_alpha();

    let mut output = Vec::new();
    if has_alpha {
        let pixels = resized.to_rgba8();
        WebPEncoder::new_lossless(&mut output).write_image(
            pixels.as_raw(),
            pixels.width(),
            pixels.height(),
            ExtendedColorType::Rgba8,
        )?;
    } else {
        let pixels = resized.to_rgb8();
        WebPEncoder::new_lossless(&mut output).write_image(
            pixels.as_raw(),
            pixels.width(),
            pixels.height(),
            ExtendedColorType::Rgb8,
        )?;
    }

    let bytes = Arc::new(output);
    cache_store(key, bytes.clone());
    Ok(Thumbnail { bytes, etag })
}

/// Decodifica uma miniatura em memória (usado nos testes para validar formato).
#[cfg(test)]
pub fn decode_dimensions(bytes: &[u8]) -> Result<(u32, u32), ThumbError> {
    let reader = ImageReader::new(std::io::Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|_| ThumbError::Io)?;
    let format = reader.format();
    if format != Some(ImageFormat::WebP) {
        return Err(ThumbError::Unsupported);
    }
    Ok(reader.into_dimensions()?)
}
