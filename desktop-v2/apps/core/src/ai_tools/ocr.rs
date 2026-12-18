//! Offline recognition of explicitly supplied PNG bytes only. No path, image
//! URL or clipboard access is available to this module or the MCP listener.
use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use png::ColorType;
use windows::{
    Graphics::Imaging::{BitmapPixelFormat, SoftwareBitmap},
    Media::Ocr::OcrEngine,
    Storage::Streams::DataWriter,
};

pub(super) fn available() -> bool {
    OcrEngine::AvailableRecognizerLanguages()
        .and_then(|v| v.Size())
        .is_ok_and(|n| n != 0)
}

fn grayscale(input: &str) -> Result<(u32, u32, Vec<u8>)> {
    ensure!(input.len() <= 4 * 1024 * 1024, "PNG 图片大小不能超过 3 MiB");
    let png = STANDARD
        .decode(input)
        .context("请输入 Base64 编码的 PNG 图片")?;
    let mut decoder =
        png::Decoder::new_with_limits(std::io::Cursor::new(&png), png::Limits { bytes: 64 << 20 });
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    let mut reader = decoder.read_info().context("请选择有效的 PNG 图片")?;
    let (w, h) = reader.info().size();
    ensure!(
        w <= 4096 && h <= 4096 && w * h <= 12_000_000 && reader.info().animation_control.is_none(),
        "请使用 4096 边长、1200 万像素以内的静态 PNG"
    );
    let mut pixels = vec![0; reader.output_buffer_size().context("图片尺寸无效")?];
    let frame = reader.next_frame(&mut pixels)?;
    let mut gray = Vec::with_capacity((w * h) as usize);
    for pixel in pixels[..frame.buffer_size()].chunks_exact(frame.color_type.samples()) {
        let (v, a) = match frame.color_type {
            ColorType::Grayscale => (pixel[0] as u32, 255),
            ColorType::GrayscaleAlpha => (pixel[0] as u32, pixel[1] as u32),
            ColorType::Rgb | ColorType::Rgba => {
                let luma = (u32::from(pixel[0]) * 77
                    + u32::from(pixel[1]) * 150
                    + u32::from(pixel[2]) * 29)
                    >> 8;
                (luma, u32::from(*pixel.get(3).unwrap_or(&255)))
            }
            ColorType::Indexed => anyhow::bail!("无法解码图像颜色"),
        };
        gray.push(((v * a + 255 * (255 - a)) / 255) as u8);
    }
    Ok((w, h, gray))
}

pub(super) fn recognize(input: &str) -> Result<String> {
    let (w, h, gray) = grayscale(input)?;
    ensure!(
        w.max(h) <= OcrEngine::MaxImageDimension()?,
        "图片过大，请裁剪后重试"
    );
    let langs = OcrEngine::AvailableRecognizerLanguages()?;
    let mut choices = Vec::new();
    for index in 0..langs.Size()? {
        let lang = langs.GetAt(index)?;
        let tag = lang.LanguageTag()?.to_string().to_ascii_lowercase();
        let priority = if tag.starts_with("zh") {
            0
        } else if tag.starts_with("en") {
            1
        } else {
            2
        };
        choices.push((priority, lang));
    }
    let (_, lang) = choices
        .into_iter()
        .min_by_key(|(priority, _)| *priority)
        .context("请在 Windows 语言选项中安装文字识别功能")?;
    let engine = OcrEngine::TryCreateFromLanguage(&lang)?;
    let writer = DataWriter::new()?;
    writer.WriteBytes(&gray)?;
    let bitmap = SoftwareBitmap::CreateCopyFromBuffer(
        &writer.DetachBuffer()?,
        BitmapPixelFormat::Gray8,
        w as i32,
        h as i32,
    )?;
    let result = engine.RecognizeAsync(&bitmap)?.join()?;
    let lines = result.Lines()?;
    let mut output = Vec::new();
    for i in 0..lines.Size()? {
        output.push(lines.GetAt(i)?.Text()?.to_string());
    }
    let text = output.join("\n");
    ensure!(text.len() <= 256 * 1024, "识别结果过长，请裁剪图片");
    Ok(text)
}

#[cfg(test)]
#[test]
fn synthetic_png_uses_windows_ocr_when_installed() -> Result<()> {
    let mut bytes = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut bytes, 320, 120);
        encoder.set_color(ColorType::Grayscale);
        let mut writer = encoder.write_header()?;
        writer.write_image_data(&vec![255; 320 * 120])?;
    }
    let encoded = STANDARD.encode(bytes);
    let (w, h, pixels) = grayscale(&encoded)?;
    assert_eq!((w, h, pixels.len()), (320, 120, 38400));
    if available() {
        assert_eq!(recognize(&encoded)?, "");
        println!("Windows OCR processed a synthetic image");
    }
    Ok(())
}
