//! One paid Images call at a time. The caller owns credentials and validates
//! the actual image bytes before publishing. Never retry an ambiguous result.
use std::{borrow::Cow, time::Duration};

use anyhow::{Result, anyhow, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Deserialize;
use serde_json::{Value, json};
use ureq::{
    Agent, Body,
    http::{HeaderValue, Response},
};

const GENERATIONS: &str = "https://api.openai.com/v1/images/generations";
const EDITS: &str = "https://api.openai.com/v1/images/edits";
const MODELS: &str = "https://api.openai.com/v1/models";
const MIB: usize = 1024 * 1024;
const MAX_IMAGE: usize = 32 * MIB;
const UNKNOWN: &str = "The request may have completed. Do not retry automatically.";

fn agent(seconds: u64) -> Agent {
    // Never route a project credential through an inherited proxy or redirect.
    // The agent is used for a single HTTP exchange, without a shared pool.
    Agent::config_builder()
        .proxy(None)
        .https_only(true)
        .max_redirects(0)
        .http_status_as_error(false)
        .timeout_global(Some(Duration::from_secs(seconds)))
        .timeout_connect(Some(Duration::from_secs(15)))
        .max_response_header_size(64 * 1024)
        .build()
        .into()
}

fn authorization(key: &str) -> Result<HeaderValue> {
    ensure!(
        !key.is_empty() && key.len() <= 1024 && key.bytes().all(|b| b.is_ascii_graphic()),
        "Missing or invalid OpenAI API key. No request sent."
    );
    let mut header = HeaderValue::from_str(&format!("Bearer {key}"))
        .map_err(|_| anyhow!("Invalid OpenAI authorization. No request sent."))?;
    header.set_sensitive(true);
    Ok(header)
}

fn read_response(response: Result<Response<Body>, ureq::Error>, limit: usize) -> Result<Vec<u8>> {
    // Discard the original error entirely. Its source chain can include headers,
    // diagnostics, submitted text or details of the account.
    let mut response = match response {
        Ok(response) => response,
        Err(ureq::Error::Timeout(_)) => bail!("OpenAI request timed out. {UNKNOWN}"),
        Err(_) => bail!("OpenAI connection failed. {UNKNOWN}"),
    };
    let status = response.status().as_u16();
    match status {
        200 => {}
        300..=399 => bail!("OpenAI HTTP {status}. Redirect blocked. {UNKNOWN}"),
        401 | 403 => bail!("OpenAI HTTP {status}. Check the API key and model access."),
        402 | 429 => bail!("OpenAI HTTP {status}. Check API quota and rate limits."),
        400 | 404 | 413 | 422 => {
            bail!("OpenAI HTTP {status}. Check the model, inputs and image settings.")
        }
        _ => bail!("OpenAI HTTP {status}. {UNKNOWN}"),
    }
    response
        .body_mut()
        .with_config()
        .limit(limit as u64)
        .read_to_vec()
        .map_err(|_| anyhow!("Incomplete or oversized OpenAI response. {UNKNOWN}"))
}

fn image_model(name: &str) -> bool {
    name.len() <= 80
        && name.strip_prefix("gpt-image-").is_some_and(|id| {
            id.as_bytes().first().is_some_and(u8::is_ascii_digit)
                && id.bytes().all(|b| {
                    b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'.')
                })
        })
}

fn parse_models(bytes: &[u8]) -> Result<Vec<String>> {
    #[derive(Deserialize)]
    struct Catalog {
        data: Vec<Model>,
    }
    #[derive(Deserialize)]
    struct Model {
        id: String,
    }
    let catalog: Catalog =
        serde_json::from_slice(bytes).map_err(|_| anyhow!("Invalid OpenAI model list."))?;
    let mut ids: Vec<_> = catalog
        .data
        .into_iter()
        .map(|entry| entry.id)
        .filter(|id| image_model(id))
        .collect();
    ids.sort_unstable();
    ids.dedup();
    Ok(ids)
}

pub fn models(key: &str) -> Result<Vec<String>> {
    let response = agent(30)
        .get(MODELS)
        .header("Authorization", authorization(key)?)
        .call();
    parse_models(&read_response(response, 2 * MIB)?)
}

fn endpoint(body: &mut Value) -> Result<&'static str> {
    let fields = body
        .as_object_mut()
        .ok_or_else(|| anyhow!("Expected an image request object."))?;
    ensure!(
        fields.get("n").is_none_or(|n| n.as_u64() == Some(1))
            && fields
                .get("stream")
                .is_none_or(|s| s.as_bool() == Some(false)),
        "Only one non-streaming image is supported. No request sent."
    );
    let Some(images) = fields.get("images") else {
        return Ok(GENERATIONS);
    };
    let images = images
        .as_array()
        .ok_or_else(|| anyhow!("Invalid image references. No request sent."))?;
    if images.is_empty() {
        fields.remove("images");
        return Ok(GENERATIONS);
    }
    ensure!(
        images.len() <= 5,
        "Too many reference images. No request sent."
    );
    let mut remaining = 32 * MIB; // 24 MiB of reference bytes, base64-encoded.
    for image in images {
        let url = image.get("image_url").and_then(Value::as_str).unwrap_or("");
        let (kind, data) = url.split_once(',').unwrap_or_default();
        ensure!(
            image.as_object().is_some_and(|o| o.len() == 1)
                && matches!(
                    kind,
                    "data:image/png;base64" | "data:image/jpeg;base64" | "data:image/webp;base64"
                )
                && !data.is_empty()
                && data.len() <= 16 * MIB
                && data.len() <= remaining,
            "Invalid or oversized PNG, JPEG or WebP reference. No request sent."
        );
        remaining -= data.len();
    }
    Ok(EDITS)
}

// Typed parsing skips unknown fields without materializing arbitrary JSON trees.
// A normal base64 string can borrow the bounded response buffer directly.
#[derive(Deserialize)]
struct ImageResponse<'a> {
    #[serde(borrow)]
    data: [Image<'a>; 1],
    model: Option<String>,
    quality: Option<String>,
    complexity: Option<String>,
    output_compression: Option<u32>,
    size: Option<String>,
    output_format: Option<String>,
    background: Option<String>,
    usage: Option<Usage>,
}

#[derive(Deserialize)]
struct Image<'a> {
    #[serde(borrow)]
    b64_json: Cow<'a, str>,
}

#[derive(Deserialize)]
struct Usage {
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
}

fn dimensions(value: &str) -> bool {
    value.split_once('x').is_some_and(|(w, h)| {
        [w, h].iter().all(|edge| {
            !edge.starts_with('0')
                && edge.len() <= 5
                && !edge.is_empty()
                && edge.bytes().all(|b| b.is_ascii_digit())
        })
    })
}

fn parse_image(raw: &[u8]) -> Result<(Vec<u8>, Value)> {
    let reply: ImageResponse<'_> = serde_json::from_slice(raw)
        .map_err(|_| anyhow!("Expected exactly one inline OpenAI image. {UNKNOWN}"))?;
    let encoded = &reply.data[0].b64_json;
    ensure!(
        !encoded.is_empty() && encoded.len() <= MAX_IMAGE.div_ceil(3) * 4,
        "Empty or oversized OpenAI image. {UNKNOWN}"
    );
    let bytes = STANDARD
        .decode(encoded.as_bytes())
        .map_err(|_| anyhow!("Invalid OpenAI image encoding. {UNKNOWN}"))?;
    ensure!(
        bytes.len() <= MAX_IMAGE,
        "Oversized OpenAI image. {UNKNOWN}"
    );
    let mut meta = json!({});
    if let Some(model) = reply.model.filter(|name| image_model(name)) {
        meta["model"] = model.into();
    }
    if let Some(size) = reply.size.filter(|size| dimensions(size)) {
        meta["size"] = size.into();
    }
    if let Some(c) = reply.output_compression.filter(|c| *c <= 100) {
        meta["output_compression"] = c.into();
    }
    for (name, value, valid) in [
        (
            "complexity",
            reply.complexity,
            &["low", "medium", "high"][..],
        ),
        (
            "quality",
            reply.quality,
            &["low", "medium", "high", "xhigh", "max", "auto"][..],
        ),
        (
            "background",
            reply.background,
            &["opaque", "transparent", "auto"][..],
        ),
        (
            "output_format",
            reply.output_format,
            &["png", "jpeg", "webp", "gif", "svg"][..],
        ),
    ] {
        if let Some(value) = value.filter(|v| valid.contains(&v.as_str())) {
            meta[name] = value.into();
        }
    }
    if let Some(usage) = reply.usage {
        if let Some(input) = usage.input_tokens {
            meta["usage"]["input_tokens"] = input.into();
        }
        if let Some(output) = usage.output_tokens {
            meta["usage"]["output_tokens"] = output.into();
        }
    }
    Ok((bytes, meta))
}

pub fn generate(
    key: &str,
    mut body: Value,
    before: impl FnOnce() -> Result<()>,
) -> Result<(Vec<u8>, Value)> {
    let url = endpoint(&mut body)?;
    let payload = serde_json::to_vec(&body)
        .map_err(|_| anyhow!("Invalid OpenAI image request. No request sent."))?;
    drop(body);
    ensure!(
        payload.len() <= 34 * MIB,
        "OpenAI image request too large. No request sent."
    );
    let header = authorization(key)?;
    before()?;
    let response = agent(240)
        .post(url)
        .header("Authorization", header)
        .header("Content-Type", "application/json")
        .send(payload);
    parse_image(&read_response(response, 46 * MIB)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_inline_references_select_edits() {
        let mut plain = json!({"prompt":"sample","images":[]});
        assert_eq!(endpoint(&mut plain).unwrap(), GENERATIONS);
        assert_eq!(plain, json!({"prompt":"sample"}));
        let mut edit = json!({"images":[{"image_url":"data:image/png;base64,AQID"}]});
        assert_eq!(endpoint(&mut edit).unwrap(), EDITS);
        for mut invalid in [
            json!({"images":[{"image_url":"https://example.invalid/photo.png"}]}),
            json!({"images":[{"image_url":"data:image/png;base64,AQID","file_id":"other"}]}),
            json!({"images":[{"image_url":"data:image/svg+xml;base64,AQID"}]}),
            json!({"images":null}),
            json!({"n":2}),
            json!({"stream":true}),
        ] {
            assert!(endpoint(&mut invalid).is_err());
        }
    }

    #[test]
    fn transport_never_sends_keys_to_proxies_or_redirects() {
        let transport = agent(30);
        let config = transport.config();
        assert_eq!(config.max_redirects(), 0);
        assert!(config.proxy().is_none());
        assert!(config.https_only());
        assert_eq!(config.timeouts().global, Some(Duration::from_secs(30)));
        assert!(authorization("offline-placeholder").unwrap().is_sensitive());
        for invalid in ["", "private\r\nheader", "private value"] {
            assert!(authorization(invalid).is_err());
        }
    }

    #[test]
    fn no_raw_errors_headers_or_unbounded_bodies() {
        for status in [301, 307, 400, 401, 403, 408, 429, 500, 503] {
            let response = Response::builder()
                .status(status)
                .header("location", "https://example.invalid/private")
                .body(Body::builder().data("private"))
                .unwrap();
            let error = read_response(Ok(response), 32).unwrap_err();
            let message = format!("{error:#}");
            assert!(message.contains(&status.to_string()));
            assert!(!message.contains("private"));
        }
        let response = Response::new(Body::builder().data("12345"));
        assert!(read_response(Ok(response), 4).is_err());
        let response = Response::new(Body::builder().data("123"));
        assert_eq!(read_response(Ok(response), 4).unwrap(), b"123");
        let error = ureq::Error::Io(std::io::Error::other("private"));
        let message = format!("{:#}", read_response(Err(error), 4).unwrap_err());
        assert!(!message.contains("private"));
        assert!(message.contains("Do not retry"));
    }

    #[test]
    fn catalog_excludes_unrelated_or_unsafe_identifiers() {
        let data = br#"{"data":[{"id":"gpt-image-2.6-sunburst"},{"id":"gpt-image-2"},{"id":"gpt-image-2"},{"id":"other"},{"id":"gpt-image-2 private"},{"id":"gpt-image-2\n"}]}"#;
        assert_eq!(
            parse_models(data).unwrap(),
            ["gpt-image-2", "gpt-image-2.6-sunburst"]
        );
        assert!(parse_models(br#"{"error":"private"}"#).is_err());
    }

    #[test]
    fn keep_only_checked_metadata() {
        let raw = br#"{
            "model":"gpt-image-2.6-flare","quality":"medium","background":"transparent",
            "size":"1024x1024","output_format":"png","id":"private",
            "usage":{"input_tokens":23,"output_tokens":1449,"details":"private"},
            "data":[{"b64_json":"AQID","revised_prompt":"private","encrypted_edit_state":"private"}]
        }"#;
        let (bytes, meta) = parse_image(raw).unwrap();
        assert_eq!(bytes, [1, 2, 3]);
        assert_eq!(
            meta,
            json!({
                "model":"gpt-image-2.6-flare","quality":"medium","background":"transparent",
                "size":"1024x1024","output_format":"png",
                "usage":{"input_tokens":23,"output_tokens":1449}
            })
        );
        let unsafe_fields = br#"{"data":[{"b64_json":"AQID"}],"model":"private","size":"private","background":"private","output_format":"private","quality":"private"}"#;
        assert_eq!(parse_image(unsafe_fields).unwrap().1, json!({}));
    }

    #[test]
    fn reject_missing_ambiguous_and_malformed_results() {
        for raw in [
            r#"{"data":[]}"#,
            r#"{"data":[{"url":"https://example.invalid/private"}]}"#,
            r#"{"data":[{"b64_json":"AQID"},{"b64_json":"AA=="}]}"#,
            r#"{"data":[{"b64_json":""}]}"#,
            r#"{"data":[{"b64_json":"private!"}]}"#,
            r#"{"data":[{"b64_json":"AA==","b64_json":"AQID"}]}"#,
            r#"{"data":[{"b64_json":"AA=="}]}private"#,
        ] {
            let error = parse_image(raw.as_bytes()).unwrap_err();
            let message = format!("{error:#}");
            assert!(message.contains("Do not retry"));
            assert!(!message.contains("private"));
        }
    }
}
