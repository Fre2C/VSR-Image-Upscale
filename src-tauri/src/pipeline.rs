// Pure image plumbing: decode, size math, nearest-neighbour compare frame and
// encoding. No GPU, no Tauri, no global state - everything here is a plain
// function so it stays easy to reason about.

use base64::{engine::general_purpose::STANDARD, Engine};
use image::{
    codecs::jpeg::JpegEncoder, codecs::png::PngEncoder, DynamicImage, ExtendedColorType,
    ImageEncoder, RgbaImage,
};
use std::path::{Path, PathBuf};

/// Hard ceiling for a single texture. Both the D3D12 resource and VSR itself
/// get unhappy past this, so we scale back proportionally instead of failing.
pub const MAX_OUTPUT_SIDE: u32 = 8192;

/// Where the pixels come from: a file on disk, or a pasted data URI.
#[derive(serde::Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Source {
    Path { path: String },
    Data { data: String },
}

impl Source {
    pub fn decode(&self) -> Result<RgbaImage, String> {
        match self {
            Source::Path { path } => Ok(image::open(path)
                .map_err(|e| format!("无法读取图片: {e}"))?
                .to_rgba8()),
            Source::Data { data } => {
                let encoded = data.split_once(',').ok_or("无效图片数据")?.1;
                let bytes = STANDARD
                    .decode(encoded.trim())
                    .map_err(|e| format!("剪贴板数据解码失败: {e}"))?;
                Ok(image::load_from_memory(&bytes)
                    .map_err(|e| format!("无法解析剪贴板图片: {e}"))?
                    .to_rgba8())
            }
        }
    }
}

/// Target size for a given multiplier, clamped to `MAX_OUTPUT_SIDE`.
/// The clamp keeps aspect ratio - we never stretch to fit the ceiling.
pub fn output_size(width: u32, height: u32, scale: u32) -> (u32, u32) {
    let scale = scale.max(1);
    let (mut tw, mut th) = (width.saturating_mul(scale), height.saturating_mul(scale));
    let longest = tw.max(th);
    if longest > MAX_OUTPUT_SIDE {
        let factor = f64::from(MAX_OUTPUT_SIDE) / f64::from(longest);
        tw = ((f64::from(tw) * factor).round() as u32).max(1);
        th = ((f64::from(th) * factor).round() as u32).max(1);
    }
    (tw, th)
}

/// The "original" side of the compare view.
///
/// Deliberately nearest-neighbour: it shows the source pixels enlarged with no
/// information invented, so anything sharper on the VSR side is genuinely
/// produced by the network rather than by a nicer interpolation filter.
pub fn compare_original(image: &RgbaImage, width: u32, height: u32) -> RgbaImage {
    image::imageops::resize(image, width, height, image::imageops::FilterType::Nearest)
}

pub fn encode_png(image: &RgbaImage) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    PngEncoder::new(&mut out)
        .write_image(
            image.as_raw(),
            image.width(),
            image.height(),
            ExtendedColorType::Rgba8,
        )
        .map_err(|e| format!("PNG 编码失败: {e}"))?;
    Ok(out)
}

pub fn encode_jpeg(image: &RgbaImage, quality: u8) -> Result<Vec<u8>, String> {
    // JPEG has no alpha channel, so we flatten onto opaque RGB first.
    let rgb = DynamicImage::ImageRgba8(image.clone()).to_rgb8();
    let mut out = Vec::new();
    JpegEncoder::new_with_quality(&mut out, quality)
        .write_image(
            rgb.as_raw(),
            rgb.width(),
            rgb.height(),
            ExtendedColorType::Rgb8,
        )
        .map_err(|e| format!("JPEG 编码失败: {e}"))?;
    Ok(out)
}

/// Strips characters Windows will not accept in a file name.
fn sanitize_suffix(suffix: &str) -> String {
    suffix
        .chars()
        .filter(|c| !matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        .collect()
}

/// `<dir>/<stem><suffix>.<ext>` next to the source image.
pub fn output_path(source: &Path, suffix: &str, ext: &str) -> PathBuf {
    let stem = source
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("image");
    let name = format!("{}{}", stem, sanitize_suffix(suffix));
    source.with_file_name(name).with_extension(ext)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scale_is_clamped_without_changing_aspect() {
        assert_eq!(output_size(100, 50, 2), (200, 100));
        // 5000 * 4 = 20000 -> clamped to 8192 long side, ratio preserved
        let (w, h) = output_size(5000, 2500, 4);
        assert_eq!(w, 8192);
        assert_eq!(h, 4096);
    }

    #[test]
    fn suffix_lands_next_to_the_source() {
        let p = Path::new(r"C:\img\photo.jpg");
        assert_eq!(
            output_path(p, "_vsr_x2", "png"),
            PathBuf::from(r"C:\img\photo_vsr_x2.png")
        );
        assert_eq!(
            output_path(p, "_vsr_x4", "jpg"),
            PathBuf::from(r"C:\img\photo_vsr_x4.jpg")
        );
    }

    #[test]
    fn suffix_is_sanitized() {
        let p = Path::new(r"C:\img\a.png");
        assert_eq!(
            output_path(p, "_vsr/x2:*?", "png"),
            PathBuf::from(r"C:\img\a_vsrx2.png")
        );
    }
}
