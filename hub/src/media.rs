use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use gpt_image_hub::{Job, Plan};
use serde_json::{Value, json};
use std::{
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

pub fn sibling() -> Result<PathBuf> {
    Ok(std::env::current_exe()?
        .with_file_name(format!("gpt-image{}", std::env::consts::EXE_SUFFIX)))
}
fn local_path(path: &Path) -> Result<()> {
    let s = path.to_str().context("Expected a Unicode path.")?;
    ensure!(
        !s.trim().is_empty()
            && !s.starts_with("//")
            && !s.starts_with("\\\\")
            && !s.chars().any(char::is_control)
            && !s.contains("://"),
        "Expected a local path."
    );
    #[cfg(windows)]
    for part in path.components() {
        if let std::path::Component::Normal(v) = part {
            let name = v.to_string_lossy();
            let stem = name
                .split('.')
                .next()
                .unwrap_or("")
                .trim_end()
                .to_ascii_lowercase();
            ensure!(
                !name.contains(':')
                    && !name.ends_with([' ', '.'])
                    && !matches!(
                        stem.as_str(),
                        "con" | "nul" | "prn" | "aux" | "conin$" | "conout$"
                    )
                    && !((stem.starts_with("com") || stem.starts_with("lpt"))
                        && stem.len() == 4
                        && stem.as_bytes()[3].is_ascii_digit()),
                "Unsupported Windows file name."
            );
        }
    }
    Ok(())
}
pub fn validate_paths(job: &Job) -> Result<()> {
    local_path(&job.out)?;
    check_output(&job.out)?;
    for f in job.images.iter().chain(&job.mask) {
        local_path(f)?;
    }
    Ok(())
}
// Check every batch item before dispatch, then recheck when a worker starts.
fn check_output(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(existing) => ensure!(existing.is_file(), "Output is not a regular file."),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e).context("Cannot inspect output path."),
    }
    Ok(())
}
fn command(engine: &Path) -> Command {
    let mut cmd = Command::new(engine);
    cmd.env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    for key in ["SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR"] {
        if let Some(v) = std::env::var_os(key) {
            cmd.env(key, v);
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd
}
pub fn require_engine(engine: &Path) -> Result<()> {
    let output = command(engine)
        .arg("--version")
        .output()
        .context("Install the matching gpt-image engine beside the Hub executable.")?;
    ensure!(
        output.status.success()
            && String::from_utf8_lossy(&output.stdout).trim()
                == concat!("gpt-image ", env!("CARGO_PKG_VERSION")),
        "Unexpected gpt-image engine version."
    );
    Ok(())
}
// Earlier plugin bundles can share our version number without frame verification.
pub fn require_gif_support(engine: &Path) -> Result<()> {
    let output = command(engine).args(["inspect-gif", "--help"]).output()?;
    ensure!(
        output.status.success()
            && String::from_utf8_lossy(&output.stdout).contains("--require-motion"),
        "Install the matching Hub image engine with GIF verification."
    );
    Ok(())
}
pub fn inspect(engine: &Path, bytes: &[u8], gif: bool) -> Result<Value> {
    let mut decoder = command(engine);
    if gif {
        decoder.args(["inspect-gif", "--require-motion"]);
    } else {
        decoder.arg("inspect");
    }
    let mut child = decoder
        .args(["--input", "-"])
        .spawn()
        .context("Cannot start the companion image engine.")?;
    let sent = child.stdin.take().unwrap().write_all(bytes);
    let output = child.wait_with_output()?;
    ensure!(
        sent.is_ok() && output.status.success(),
        "The image did not pass decoding."
    );
    let r: Value = serde_json::from_slice(&output.stdout).context("Invalid engine response.")?;
    ensure!(
        matches!(r["format"].as_str(), Some("png" | "gif" | "jpeg" | "webp"))
            && r["width"].as_u64().is_some()
            && r["height"].as_u64().is_some(),
        "Incomplete image metadata."
    );
    Ok(r)
}
// A reference holds only the inspected image, never a path or a caller-supplied URL.
// Move its single base64 allocation into the selected provider's request.
pub struct Reference(String);

impl Reference {
    pub fn from_bytes(format: &str, bytes: &[u8]) -> Result<Self> {
        ensure!(
            match format {
                "png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
                "jpeg" => bytes.starts_with(b"\xff\xd8\xff"),
                "webp" => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
                _ => false,
            },
            "References must be PNG, JPEG or WebP."
        );
        let mut url = format!("data:image/{format};base64,");
        url.reserve_exact(bytes.len().div_ceil(3) * 4);
        STANDARD.encode_string(bytes, &mut url);
        Ok(Self(url))
    }

    pub fn into_url(self) -> String {
        self.0
    }

    pub fn into_api_image(self) -> Value {
        let mut image = json!({});
        image["image_url"] = Value::String(self.0);
        image
    }
}

pub struct Inputs {
    pub images: Vec<Reference>,
    pub mask: Option<Value>,
}
pub fn prepare(job: &Job, engine: &Path, paid: bool) -> Result<Inputs> {
    let mut images = Vec::with_capacity(job.images.len());
    let mut first_size = None;
    let mut remaining = 24 * 1024 * 1024;
    for (index, f) in job.images.iter().enumerate() {
        let limit = (12 * 1024 * 1024).min(remaining);
        ensure!(f.is_file(), "A reference image is not a local file.");
        let file = File::open(f)?;
        let len = file.metadata()?.len();
        ensure!(
            len <= limit,
            "Reference images exceed 12 MiB per file or 24 MiB in total."
        );
        let mut bytes = Vec::with_capacity(len as usize + 1);
        file.take(len + 1).read_to_end(&mut bytes)?;
        ensure!(bytes.len() as u64 == len, "Image changed during read.");
        remaining -= len;
        let r = inspect(engine, &bytes, false)?;
        let fmt = r["format"].as_str().unwrap();
        if index == 0 {
            first_size = Some((r["width"].clone(), r["height"].clone()));
        }
        images.push(Reference::from_bytes(fmt, &bytes)?);
    }
    let mask = if let Some(f) = &job.mask {
        ensure!(
            paid && f.is_file(),
            "Mask requires a local PNG and an authorized edit."
        );
        let limit = remaining.min(4 * 1024 * 1024);
        let mut bytes = Vec::new();
        File::open(f)?.take(limit + 1).read_to_end(&mut bytes)?;
        ensure!(
            bytes.len() as u64 <= limit,
            "Mask exceeds image input limits."
        );
        let r = inspect(engine, &bytes, false)?;
        ensure!(
            r["format"] == "png"
                && r["transparent"] == true
                && r["diagnostics"]["clearRatio"]
                    .as_f64()
                    .is_some_and(|v| v > 0.0 && v < 1.0),
            "Mask must contain both fully clear and retained pixels."
        );
        ensure!(
            first_size == Some((r["width"].clone(), r["height"].clone())),
            "Mask size must match first image."
        );
        Some(Reference::from_bytes("png", &bytes)?.into_api_image())
    } else {
        None
    };
    Ok(Inputs { mask, images })
}

// Preserve a deliberately narrow, static SVG subset. Never render returned XML.
// Reject all scripting, stylesheets, links, entities, embedded media and CSS escapes.
fn svg(bytes: &[u8]) -> Result<Value> {
    ensure!(bytes.len() <= 4 * 1024 * 1024, "Oversized SVG.");
    let s = std::str::from_utf8(bytes).context("Invalid SVG encoding.")?;
    ensure!(
        !s.contains("<!DOCTYPE"),
        "SVG document type declarations are disabled."
    );
    let doc = roxmltree::Document::parse_with_options(
        s,
        roxmltree::ParsingOptions {
            nodes_limit: 100000,
            ..Default::default()
        },
    )
    .map_err(|_| anyhow::anyhow!("Invalid SVG."))?;
    let root = doc.root_element();
    let ns = "http://www.w3.org/2000/svg";
    ensure!(root.has_tag_name((ns, "svg")), "Missing SVG root.");
    for node in doc.descendants() {
        ensure!(!node.is_pi(), "SVG processing instructions are disabled.");
        if !node.is_element() {
            continue;
        }
        let tag = node.tag_name();
        ensure!(
            tag.namespace() == Some(ns)
                && matches!(
                    tag.name(),
                    "svg"
                        | "g"
                        | "defs"
                        | "title"
                        | "desc"
                        | "path"
                        | "circle"
                        | "ellipse"
                        | "rect"
                        | "line"
                        | "polyline"
                        | "polygon"
                        | "linearGradient"
                        | "radialGradient"
                        | "stop"
                        | "clipPath"
                        | "mask"
                        | "text"
                        | "tspan"
                ),
            "SVG contains unsupported elements."
        );
        for attr in node.attributes() {
            let name = attr.name().to_ascii_lowercase();
            let val = attr.value().trim().to_ascii_lowercase();
            ensure!(
                attr.namespace().is_none()
                    && !name.starts_with("on")
                    && !matches!(name.as_str(), "style" | "href" | "src" | "base")
                    && !val.contains(['\\', '@'])
                    && !val.contains("/*")
                    && !val.contains("javascript:")
                    && !val.contains("data:")
                    && (!val.contains("url")
                        || (val.starts_with("url(#")
                            && val.ends_with(')')
                            && val[5..val.len() - 1]
                                .bytes()
                                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-')))),
                "SVG contains unsafe or unsupported attributes."
            );
        }
    }
    let dimension = |k| {
        root.attribute(k)
            .and_then(|s| s.trim_end_matches("px").parse::<u32>().ok())
    };
    Ok(json!({"format":"svg","width":dimension("width"),"height":dimension("height")}))
}

fn timing_matches(data: &Value, frames: u32, ms: u32) -> bool {
    data["frames"] == frames
        && data["durationMs"] == frames * ms
        && data["frameDelaysMs"]
            .as_array()
            .is_some_and(|v| v.len() == frames as usize && v.iter().all(|d| *d == ms))
}
pub struct Destination {
    path: PathBuf,
}
impl Destination {
    pub fn new(path: &Path) -> Result<Self> {
        let path = std::path::absolute(path)?;
        let parent = path.parent().context("Expected output directory.")?;
        fs::create_dir_all(parent)?;
        check_output(&path)?;
        // Check write access before spending a request. Close the anonymous
        // probe immediately so a killed provider wait leaves no placeholder.
        drop(tempfile::tempfile_in(parent)?);
        Ok(Self { path })
    }
    fn publish(self, bytes: &[u8]) -> Result<PathBuf> {
        // Only stage validated output, on the same filesystem as its destination.
        let parent = self.path.parent().context("Expected output directory.")?;
        let mut tmp = tempfile::Builder::new()
            .prefix(".gih-")
            .tempfile_in(parent)?;
        tmp.write_all(bytes)?;
        tmp.as_file().sync_all()?;
        let stem = self.path.file_stem().context("Missing file name")?;
        for n in 1..=999 {
            let mut dest = self.path.clone();
            if n > 1 {
                let mut name = stem.to_owned();
                name.push(format!("-v{n}."));
                name.push(self.path.extension().unwrap());
                dest.set_file_name(name);
            }
            match tmp.persist_noclobber(&dest) {
                Ok(_) => return Ok(dest),
                Err(e) if e.error.kind() == std::io::ErrorKind::AlreadyExists => tmp = e.file,
                Err(e) => {
                    tmp = e.file;
                    break;
                }
            }
        }
        let (_, saved) = tmp.keep().context("Cannot retain received image.")?;
        bail!(
            "Cannot publish image. Recover the validated original from {}.",
            saved.display()
        )
    }
    pub fn finish(self, engine: &Path, bytes: &[u8], p: &Plan, meta: Value) -> Result<Value> {
        ensure!(
            !bytes.is_empty() && bytes.len() <= 32 * 1024 * 1024,
            "Empty or oversized image."
        );
        let data = if p.format == "svg" {
            svg(bytes)?
        } else {
            inspect(engine, bytes, p.format == "gif")?
        };
        ensure!(
            data["format"] == p.format,
            "Actual file format differs from the request."
        );
        let mut issues = vec![];
        if let Some(size) = p.size.as_ref().or(p.verify_size.as_ref())
            && &format!("{}x{}", data["width"], data["height"]) != size
        {
            issues.push("size");
        }
        if let Some(r) = &p.aspect_ratio {
            let (a, b) = r.split_once(':').context("Invalid planned aspect ratio.")?;
            let expected = a.parse::<f64>()? / b.parse::<f64>()?;
            let actual =
                data["width"].as_f64().unwrap_or(0.) / data["height"].as_f64().unwrap_or(1.);
            if !actual.is_finite() || (actual / expected).ln().abs() > 1.01_f64.ln() {
                issues.push("aspectRatio");
            }
        }
        if let Some(bg) = &p.background
            && data["transparent"].as_bool() != Some(bg == "transparent")
        {
            issues.push("background");
        }
        if let (Some(f), Some(ms)) = (p.frame_count, p.frame_duration_ms)
            && !timing_matches(&data, f, ms)
        {
            issues.push("timing");
        }
        for (field, value) in [
            ("model", &p.model.clone().or_else(|| p.verify_model.clone())),
            ("quality", &p.quality),
            ("complexity", &p.complexity),
        ] {
            if value
                .as_ref()
                .is_some_and(|v| meta[field].as_str() != Some(v.as_str()))
            {
                issues.push(field);
            }
        }
        if let Some(compression) = p.output_compression
            && meta["output_compression"] != compression
        {
            issues.push("output_compression");
        }
        if p.format == "gif" && data["once"] == true {
            issues.push("loop");
        }
        if p.background.as_deref() == Some("transparent")
            && data["diagnostics"]["clearRatio"]
                .as_f64()
                .is_some_and(|r| r == 1.)
        {
            issues.push("emptyCanvas");
        }
        let path = self.publish(bytes)?;
        Ok(
            json!({"path":path,"route":p.route,"paid":p.paid,"format":p.format,"bytes":bytes.len(),
            "width":data["width"],"height":data["height"],"transparent":data["transparent"],"frames":data["frames"],
            "native":true,"alpha":data["alpha"],"diagnostics":data["diagnostics"],
            "loopPlays":data["loopPlays"],"motion":data["motion"],"durationMs":data["durationMs"],"frameDelaysMs":data["frameDelaysMs"],"reported":meta,"satisfied":issues.is_empty(),"unconfirmed":issues}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn inline_image_preserves_inspected_bytes_and_checks_the_format() {
        let bytes = b"RIFF\x00\x00\x00\x00WEBPfixture";
        let image = Reference::from_bytes("webp", bytes).unwrap();
        let allocation = image.0.as_ptr();
        let api = image.into_api_image();
        let url = api["image_url"].as_str().unwrap();
        assert_eq!(url.as_ptr(), allocation);
        let encoded = url.strip_prefix("data:image/webp;base64,").unwrap();
        assert_eq!(STANDARD.decode(encoded).unwrap(), bytes);
        assert!(Reference::from_bytes("png", bytes).is_err());
        assert!(Reference::from_bytes("jpeg", b"not an image").is_err());
        assert!(Reference::from_bytes("gif", b"GIF89a").is_err());
    }
    #[test]
    fn same_total_does_not_prove_each_frame_delay() {
        let mut data = json!({"frames":2,"durationMs":300,"frameDelaysMs":[100,200]});
        assert!(!timing_matches(&data, 2, 150));
        data["frameDelaysMs"] = json!([150, 150]);
        assert!(timing_matches(&data, 2, 150));
    }
    #[test]
    fn vector_guard() {
        let svg_text = |body: &str| {
            format!(
                r#"<svg xmlns="http://www.w3.org/2000/svg" width="100" height="80">{body}</svg>"#
            )
        };
        assert_eq!(
            svg(svg_text("<path d='M0 0'/>").as_bytes()).unwrap()["width"],
            100
        );
        for body in [
            "<script/>",
            "<rect style='x'/>",
            "<path onclick='x'/>",
            "<image href='a'/>",
            "<path fill='url(http://invalid/)'/>",
            "<?bad x?>",
        ] {
            assert!(svg(svg_text(body).as_bytes()).is_err());
        }
    }
    #[test]
    fn preflight_leaves_no_placeholder_and_publish_rechecks_collisions() {
        let d = tempfile::tempdir().unwrap();
        let out = d.path().join("shared.png");
        let a = Destination::new(&out).unwrap();
        let b = Destination::new(&out).unwrap();
        assert_eq!(fs::read_dir(d.path()).unwrap().count(), 0);
        assert_eq!(b.publish(b"first").unwrap(), out);
        let next = a.publish(b"second").unwrap();
        assert_eq!(next, d.path().join("shared-v2.png"));
        assert_eq!(fs::read(&out).unwrap(), b"first");
        assert_eq!(fs::read(&next).unwrap(), b"second");
        assert_eq!(fs::read_dir(d.path()).unwrap().count(), 2);
        assert!(Destination::new(&out.join("bad.png")).is_err());
        assert!(Destination::new(d.path()).is_err());
    }
    #[test]
    fn never_overwrite() {
        let d = tempfile::tempdir().unwrap();
        let out = d.path().join("test.png");
        fs::write(&out, "unchanged").unwrap();
        let path = Destination::new(&out).unwrap().publish(b"new").unwrap();
        assert_eq!(fs::read(&out).unwrap(), b"unchanged");
        assert_eq!(path, d.path().join("test-v2.png"));
    }
}
