use std::path::{Path, PathBuf};

use anyhow::{Result, bail, ensure};
use clap::{Args, Parser, Subcommand, ValueEnum};
use serde::Serialize;

pub const MAX_EDGE: u32 = 16_383;
pub const MAX_PIXELS: u32 = 16_777_216;
pub const MAX_OUTPUT: u64 = 64 * 1024 * 1024;

#[derive(Parser)]
#[command(version, about)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Command,
}

#[derive(Subcommand)]
pub enum Command {
    /// Assemble a local PNG contact sheet from JSON on stdin.
    Contact,
    /// Inspect an animated GIF from a file or stdin, without saving.
    InspectGif {
        /// Require at least one visible frame change in provider output.
        #[arg(long)]
        require_motion: bool,
        #[arg(long)]
        input: PathBuf,
        #[command(flatten)]
        preview: Preview,
    },
    /// Sample full-size PNGs from a verified GIF. Use --input - for stdin.
    GifReferences {
        #[arg(long)]
        input: PathBuf,
    },
    /// Detect a regular sprite grid with clear gutters.
    InspectGrid {
        #[arg(long)]
        input: PathBuf,
    },
    /// Assemble an animation, sprite sheet or sequence from JSON on stdin.
    Animate,
    /// Validate an animated GIF from stdin and publish the original bytes.
    SaveGif {
        #[arg(long)]
        out: PathBuf,
        #[command(flatten)]
        preview: Preview,
    },
    /// Validate a complete PNG from stdin and save its original bytes.
    Save {
        #[arg(long)]
        out: PathBuf,
        #[command(flatten)]
        preview: Preview,
    },
    /// Decode one static image. Use --input - for stdin.
    Inspect {
        #[arg(long)]
        input: PathBuf,
        #[command(flatten)]
        preview: Preview,
    },
    /// Convert one static image. Use --input - for stdin.
    Convert {
        #[arg(long)]
        input: PathBuf,
        #[arg(long)]
        out: PathBuf,
        /// Defaults to the file extension.
        #[arg(long)]
        format: Option<Format>,
        #[command(flatten)]
        options: Options,
    },
    /// Convert files sequentially, repeating --input for each file.
    Batch {
        #[arg(long, required = true)]
        input: Vec<PathBuf>,
        #[arg(long)]
        out_dir: PathBuf,
        #[arg(long)]
        format: Format,
        #[command(flatten)]
        options: Options,
    },
}

#[derive(Args, Debug)]
pub struct Preview {
    /// Maximum preview edge in pixels, 0 disables previews.
    #[arg(long, default_value_t = 0, value_parser = clap::value_parser!(u32).range(0..=1024))]
    pub preview: u32,
}

#[derive(Args, Debug)]
pub struct Options {
    /// Remove fully transparent outside rows and columns before resizing.
    #[arg(long, conflicts_with = "center_alpha")]
    pub trim: bool,
    /// Center the alpha bounding rectangle while keeping the canvas.
    #[arg(long)]
    pub center_alpha: bool,
    /// Exact output size, e.g. 1280x720.
    #[arg(long, value_parser = parse_size, conflicts_with = "preset")]
    pub size: Option<(u32, u32)>,
    #[arg(long)]
    pub preset: Option<Preset>,
    /// Crop, pad, or resize without preserving aspect ratio.
    #[arg(long, default_value = "cover")]
    pub fit: Fit,
    /// transparent or #RRGGBB. JPEG defaults to white.
    #[arg(long, value_parser = parse_background)]
    pub background: Option<Background>,
    /// JPEG/WebP quality, or PNG compression effort. Range 1..100.
    #[arg(long, value_parser = clap::value_parser!(u8).range(1..=100))]
    pub quality: Option<u8>,
    /// Maximum encoded bytes per image. Never changes the output size.
    #[arg(long, value_parser = clap::value_parser!(u64).range(1..=MAX_OUTPUT))]
    pub max_bytes: Option<u64>,
    #[command(flatten)]
    pub preview: Preview,
}

#[derive(Copy, Clone, Debug, PartialEq, Eq, Serialize, ValueEnum)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    Png,
    #[value(alias = "jpg")]
    Jpeg,
    Webp,
}

impl Format {
    pub fn from_path(path: &Path) -> Result<Self> {
        check_file_output(path)?;
        match path
            .extension()
            .and_then(|s| s.to_str())
            .map(str::to_ascii_lowercase)
            .as_deref()
        {
            Some("png") => Ok(Self::Png),
            Some("jpeg" | "jpg") => Ok(Self::Jpeg),
            Some("webp") => Ok(Self::Webp),
            _ => bail!("use an output path ending in .png, .jpg, .jpeg or .webp"),
        }
    }

    pub fn extension(self) -> &'static str {
        match self {
            Self::Png => "png",
            Self::Jpeg => "jpg",
            Self::Webp => "webp",
        }
    }
}

pub fn check_file_output(path: &Path) -> Result<()> {
    // Path::extension ignores trailing separators and "." components.
    let raw = path.to_string_lossy();
    let leaf = raw
        .rsplit(std::path::is_separator)
        .next()
        .unwrap_or_default();
    ensure!(
        !matches!(leaf, "" | "." | "..") && !path.is_dir(),
        "output must be a file"
    );
    Ok(())
}

#[derive(Copy, Clone, Debug, ValueEnum)]
pub enum Preset {
    Avatar,
    Thumbnail,
    Wallpaper,
    Phone,
    Poster,
    Square,
    #[value(name = "4k")]
    Uhd,
}

impl Preset {
    pub fn size(self) -> (u32, u32) {
        match self {
            Self::Avatar => (512, 512),
            Self::Thumbnail => (1280, 720),
            Self::Wallpaper => (1920, 1080),
            Self::Phone => (1080, 1920),
            Self::Poster => (1080, 1440),
            Self::Square => (1080, 1080),
            Self::Uhd => (3840, 2160),
        }
    }
}

#[derive(Copy, Clone, Debug, PartialEq, Eq, ValueEnum)]
pub enum Fit {
    Cover,
    Contain,
    Stretch,
}

#[derive(Copy, Clone, Debug)]
pub enum Background {
    Transparent,
    Solid([u8; 3]),
}

fn parse_background(s: &str) -> Result<Background> {
    if s == "transparent" {
        return Ok(Background::Transparent);
    }
    ensure!(
        s.len() == 7 && s.starts_with('#') && s.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit),
        "background must be transparent or #RRGGBB"
    );
    let rgb = u32::from_str_radix(&s[1..], 16)?.to_be_bytes();
    Ok(Background::Solid([rgb[1], rgb[2], rgb[3]]))
}

fn parse_size(s: &str) -> Result<(u32, u32)> {
    let Some((w, h)) = s.split_once(['x', 'X', '×']) else {
        bail!("expected WIDTHxHEIGHT")
    };
    let (w, h) = (w.trim(), h.trim());
    ensure!(
        [w, h]
            .iter()
            .all(|part| !part.is_empty() && part.bytes().all(|c| c.is_ascii_digit())),
        "expected decimal WIDTHxHEIGHT"
    );
    let size = (w.parse()?, h.parse()?);
    check_dimensions(size)?;
    Ok(size)
}

pub fn check_dimensions((w, h): (u32, u32)) -> Result<()> {
    ensure!(
        (1..=MAX_EDGE).contains(&w) && (1..=MAX_EDGE).contains(&h) && w * h <= MAX_PIXELS,
        "invalid size {w}x{h}: limit {MAX_EDGE} per edge and {MAX_PIXELS} total pixels"
    );
    Ok(())
}
