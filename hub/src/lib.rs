//! Shared planning. No filesystem access, provider calls or credential lookup.
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::PathBuf;

#[derive(Default, Clone, Copy, Deserialize, clap::ValueEnum, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    #[default]
    Subscription,
    Api,
    Auto,
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Job {
    #[serde(default)]
    pub mode: Mode,
    pub prompt: String,
    pub out: PathBuf,
    #[serde(default)]
    pub images: Vec<PathBuf>,
    pub model: Option<String>,
    pub size: Option<String>,
    #[serde(rename = "aspectRatio")]
    pub aspect_ratio: Option<String>,
    pub quality: Option<String>,
    pub complexity: Option<String>,
    pub background: Option<String>,
    pub frame_count: Option<u32>,
    pub frame_duration_ms: Option<u32>,
    pub output_compression: Option<u32>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub route: &'static str,
    pub paid: bool,
    pub format: &'static str,
    pub model: Option<String>,
    pub size: Option<String>,
    pub aspect_ratio: Option<String>,
    pub quality: Option<String>,
    pub complexity: Option<String>,
    pub background: Option<String>,
    pub frame_count: Option<u32>,
    pub frame_duration_ms: Option<u32>,
    pub output_compression: Option<u32>,
    pub reasons: Vec<&'static str>,
    pub references: usize,
}

pub fn format_of(path: &std::path::Path) -> Result<&'static str> {
    match path
        .extension()
        .and_then(|v| v.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "png" => Ok("png"),
        "webp" => Ok("webp"),
        "jpg" | "jpeg" => Ok("jpeg"),
        "gif" => Ok("gif"),
        "svg" => Ok("svg"),
        _ => bail!("Choose .png, .gif, .webp, .jpg, .jpeg or .svg for the output."),
    }
}
fn pair(s: &str, sep: char) -> Result<(u32, u32)> {
    let err = "Use two positive integers for the ratio or dimensions.";
    let (a, b) = s.split_once(sep).context(err)?;
    let parse = |part: &str| -> Result<u32> {
        let part = part.trim();
        ensure!(
            !part.is_empty() && part.len() <= 5 && part.bytes().all(|x| x.is_ascii_digit()),
            err
        );
        let n = part.parse::<u32>()?;
        ensure!(n > 0, err);
        Ok(n)
    };
    Ok((parse(a)?, parse(b)?))
}
fn choice(value: Option<&str>, name: &str, allowed: &[&str]) -> Result<Option<String>> {
    match value.map(str::trim) {
        None | Some("auto") => Ok(None),
        Some(v) if allowed.contains(&v) => Ok(Some(v.to_owned())),
        _ => bail!("Unsupported {name}. Choose {} or auto.", allowed.join(", ")),
    }
}
impl Job {
    pub fn plan(&self) -> Result<Plan> {
        ensure!(!self.prompt.trim().is_empty(), "The prompt is empty.");
        ensure!(
            self.images.len() <= 5,
            "Up to five reference images are supported."
        );
        let format = format_of(&self.out)?;
        let gif = format == "gif";
        let model = choice(
            self.model.as_deref(),
            "image model",
            &[
                "gpt-image-2.6-flare",
                "gpt-image-2.6-sunburst",
                "gpt-image-2.5-flare",
                "gpt-image-2.5-sunburst",
                "gpt-image-2",
            ],
        )?;
        let quality = choice(
            self.quality.as_deref(),
            "quality",
            &["low", "medium", "high", "xhigh", "max"],
        )?;
        let complexity = choice(
            self.complexity.as_deref(),
            "complexity",
            &["low", "medium", "high"],
        )?;
        let background = choice(
            self.background.as_deref(),
            "background",
            &["transparent", "opaque"],
        )?;
        ensure!(
            !(format == "jpeg" && background.as_deref() == Some("transparent")),
            "JPEG cannot preserve transparency."
        );
        if let Some(n) = self.output_compression {
            ensure!(
                matches!(format, "webp" | "jpeg") && n <= 100,
                "Compression requires WebP or JPEG and a value of 0 through 100."
            );
        }
        let aspect_ratio = match self.aspect_ratio.as_deref().map(str::trim) {
            None | Some("auto") => None,
            Some(s) => {
                let (w, h) = pair(s, ':')?;
                Some(format!("{w}:{h}"))
            }
        };
        let size = match self.size.as_deref().map(str::trim) {
            None | Some("auto") => None,
            Some(s) => {
                let (w, h) = pair(&s.replace(['×', 'X'], "x"), 'x')?;
                ensure!(
                    aspect_ratio.is_none(),
                    "Choose a composition ratio or an exact size."
                );
                ensure!(
                    w % 16 == 0 && h % 16 == 0 && w.max(h) <= 3840 && w.max(h) <= 3 * w.min(h),
                    "Dimensions must be multiples of 16, at most 3840 per edge and within a 3:1 aspect ratio."
                );
                if gif {
                    ensure!(
                        w.max(h) <= 2048,
                        "The GIF decoder supports up to 2048 pixels per edge."
                    );
                } else {
                    ensure!(
                        (655360..=8294400).contains(&(w * h)),
                        "Still images require 655360 to 8294400 pixels."
                    );
                }
                Some(format!("{w}x{h}"))
            }
        };
        if !gif {
            ensure!(
                self.frame_count.is_none() && self.frame_duration_ms.is_none(),
                "Frame controls require GIF output."
            );
        }
        let frames = gif.then(|| self.frame_count.unwrap_or(9));
        let delay = gif.then(|| self.frame_duration_ms.unwrap_or(200));
        if let (Some(f), Some(d)) = (frames, delay) {
            ensure!(
                (2..=16).contains(&f) && (20..=2000).contains(&d) && d % 10 == 0,
                "Use 2–16 frames and a 20–2000 ms delay in 10 ms increments."
            );
        }
        if let Some(m) = model.as_deref() {
            if m == "gpt-image-2" {
                ensure!(
                    !matches!(quality.as_deref(), Some("xhigh" | "max"))
                        && background.as_deref() != Some("transparent"),
                    "Choose a 2.5 or 2.6 variant for transparency or quality above high."
                );
            }
            ensure!(
                m.starts_with("gpt-image-2.6-")
                    || !(gif || format == "svg" || complexity.is_some()),
                "Choose a 2.6 variant for GIF, SVG or complexity."
            );
        }
        let mut reasons = Vec::new();
        if model.is_some() {
            reasons.push("model")
        }
        if size.is_some() {
            reasons.push("size")
        }
        if quality.is_some() {
            reasons.push("quality")
        }
        if complexity.is_some() {
            reasons.push("complexity")
        }
        if !matches!(format, "png" | "gif") {
            reasons.push("format")
        }
        if self.mode == Mode::Subscription && !reasons.is_empty() {
            bail!(
                "Subscription cannot guarantee {}. Choose API or auto explicitly. No request sent.",
                reasons.join(", ")
            )
        }
        let paid = self.mode == Mode::Api || !reasons.is_empty();
        if self.mode == Mode::Api {
            reasons.push("explicit-api")
        }
        let plan = Plan {
            route: if paid { "api" } else { "subscription" },
            paid,
            format,
            model: paid.then(|| model.unwrap_or_else(|| "gpt-image-2.6-sunburst".to_owned())),
            size,
            aspect_ratio,
            quality,
            complexity,
            background,
            frame_count: frames,
            frame_duration_ms: delay,
            output_compression: self.output_compression,
            reasons,
            references: self.images.len(),
        };
        ensure!(
            plan.prompt(&self.prompt).chars().count() <= 32000,
            "The combined prompt exceeds 32000 characters."
        );
        Ok(plan)
    }
}
impl Plan {
    pub fn prompt(&self, s: &str) -> String {
        match &self.aspect_ratio {
            Some(r) => format!("{s} Use a {r} aspect ratio."),
            None => s.to_owned(),
        }
    }
    pub fn authorize(&self, allow_api: bool) -> Result<()> {
        ensure!(
            !self.paid || allow_api,
            "This request uses paid API access. Review the plan and authorize with --allow-api. No request sent."
        );
        Ok(())
    }
    pub fn payload(&self, prompt: &str, images: Vec<Value>) -> Result<Value> {
        ensure!(
            self.paid && images.len() == self.references,
            "API request does not match the plan."
        );
        let mut body = json!({"model":self.model,"prompt":self.prompt(prompt),"output_format":self.format,
            "size":self.size,"quality":self.quality,"complexity":self.complexity,"background":self.background,
            "frame_count":self.frame_count,"frame_duration_ms":self.frame_duration_ms,"output_compression":self.output_compression});
        body.as_object_mut().unwrap().retain(|_, v| !v.is_null());
        if !images.is_empty() {
            body["images"] = Value::Array(images);
        }
        Ok(body)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn job(extension: &str) -> Job {
        Job {
            out: format!("test.{extension}").into(),
            prompt: "private text".into(),
            ..Job::default()
        }
    }
    #[test]
    fn auto_is_not_paid_by_default() {
        for f in ["png", "gif"] {
            let j = Job {
                mode: Mode::Auto,
                aspect_ratio: Some("16:9".into()),
                ..job(f)
            };
            let p = j.plan().unwrap();
            assert!(!p.paid);
            assert!(p.model.is_none());
            assert!(p.authorize(false).is_ok());
            assert!(!serde_json::to_string(&p).unwrap().contains("private text"));
        }
    }
    #[test]
    fn exact_controls_require_explicit_authorization() {
        let mut j = job("png");
        j.size = Some("3840 × 2160".into());
        assert!(j.plan().is_err());
        j.mode = Mode::Auto;
        let p = j.plan().unwrap();
        assert!(p.paid);
        assert!(p.authorize(false).is_err());
        assert!(p.authorize(true).is_ok());
        assert_eq!(
            p.payload("test", vec![]).unwrap(),
            json!({"model":"gpt-image-2.6-sunburst","size":"3840x2160","prompt":"test","output_format":"png"})
        );
    }
    #[test]
    fn fail_closed() {
        for f in ["jpg", "jpeg", "webp", "svg"] {
            assert!(job(f).plan().is_err());
        }
        assert!(
            Job {
                frame_count: Some(3),
                ..job("png")
            }
            .plan()
            .is_err()
        );
        assert!(
            Job {
                frame_duration_ms: Some(33),
                ..job("gif")
            }
            .plan()
            .is_err()
        );
        assert!(
            Job {
                mode: Mode::Api,
                model: Some("banana".into()),
                ..job("gif")
            }
            .plan()
            .is_err()
        );
        assert!(
            Job {
                mode: Mode::Api,
                background: Some("transparent".into()),
                ..job("jpg")
            }
            .plan()
            .is_err()
        );
        for value in [
            "0x0",
            "13x17",
            "99999x99999",
            "100000x1",
            "512x512",
            "3840x3840",
        ] {
            assert!(
                Job {
                    mode: Mode::Api,
                    size: Some(value.into()),
                    ..job("png")
                }
                .plan()
                .is_err()
            );
        }
        assert!(
            serde_json::from_str::<Job>(r#"{"prompt":"x","out":"x.png","allowApi":true}"#).is_err()
        );
    }
    #[test]
    fn gif_timing_and_references() {
        let j = Job {
            mode: Mode::Auto,
            images: vec!["a.png".into()],
            size: Some("512x512".into()),
            frame_count: Some(5),
            frame_duration_ms: Some(120),
            ..job("gif")
        };
        let p = j.plan().unwrap();
        assert!(p.paid);
        assert!(p.payload("x", vec![]).is_err());
        let body = p
            .payload("x", vec![json!({"image_url":"data:image/png;base64,AAAA"})])
            .unwrap();
        assert_eq!(body["frame_count"], 5);
        assert_eq!(body["frame_duration_ms"], 120);
        assert_eq!(body["images"].as_array().unwrap().len(), 1);
    }
}
