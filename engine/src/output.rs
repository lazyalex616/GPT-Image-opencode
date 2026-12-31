use std::{
    fs,
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
};

use anyhow::{Context, Result, bail, ensure};
use serde::Serialize;

use crate::{cli::Format, encode, input::Frame};

#[derive(Serialize)]
pub struct Report {
    path: PathBuf,
    format: Format,
    width: u32,
    height: u32,
    versioned: bool,
    alpha: bool,
    transparent: bool,
    bytes: usize,
    diagnostics: crate::review::Diagnostics,
    #[serde(skip_serializing_if = "Option::is_none")]
    preview: Option<String>,
}

impl Report {
    pub fn new(path: &Path, data: &[u8], frame: Frame, edge: u32) -> Result<Self> {
        let path = if path == Path::new("-") {
            path.to_owned()
        } else {
            std::path::absolute(path)?
        };
        ensure!(path.to_str().is_some(), "path is not valid Unicode");
        let (width, height) = frame.pixels.dimensions();
        let diagnostics = crate::review::inspect(&frame.pixels);
        let transparent = frame.alpha && diagnostics.transparent_ratio > 0.0;
        Ok(Self {
            path,
            format: frame.format,
            width,
            height,
            versioned: false,
            alpha: frame.alpha,
            transparent,
            diagnostics,
            bytes: data.len(),
            preview: encode::preview(&frame.pixels, edge)?,
        })
    }

    pub fn save(mut self, data: &[u8]) -> Result<Self> {
        ensure!(self.path != Path::new("-"), "output must be a file");
        let path = publish(&self.path, data, 999)
            .with_context(|| format!("save {}", self.path.display()))?;
        self.versioned = path != self.path;
        self.path = path;
        Ok(self)
    }
}

pub(crate) fn publish(path: &Path, data: &[u8], max_version: u16) -> Result<PathBuf> {
    ensure!(!path.is_dir(), "output must be a file");
    let parent = path
        .parent()
        .context("output must have a parent directory")?;
    let stem = path.file_stem().context("expected output file name")?;
    fs::create_dir_all(parent)?;
    let mut staged = tempfile::Builder::new()
        .prefix(".gpt-image-")
        .tempfile_in(parent)?;
    staged.write_all(data)?;
    staged.as_file().sync_all()?;

    // Reserve the actual name only at publication. A concurrent writer can
    // never see a partial image, and losing the race never replaces a file.
    for n in 1..=max_version {
        let mut target = path.to_owned();
        if n > 1 {
            let mut name = stem.to_owned();
            name.push(format!("-v{n}"));
            if let Some(ext) = path.extension() {
                name.push(".");
                name.push(ext);
            }
            target.set_file_name(name);
        }
        match staged.persist_noclobber(&target) {
            Ok(_) => return Ok(target),
            Err(error) if error.error.kind() == ErrorKind::AlreadyExists => staged = error.file,
            Err(error) => return Err(error.error.into()),
        }
    }
    bail!("no free filename through -v{max_version}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn directory_is_not_a_versioned_file_collision() {
        let dir = tempfile::tempdir().unwrap();
        let out = dir.path().join("photos.png");
        fs::create_dir(&out).unwrap();
        assert!(publish(&out, b"data", 2).is_err());
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        assert!(Format::from_path(&out).is_err());
        assert!(Format::from_path(&dir.path().join("new.png/")).is_err());
        assert!(Format::from_path(&dir.path().join("file.JPEG")).is_ok());
    }

    #[test]
    fn collision_exhaustion_keeps_originals_and_removes_temp_files() {
        let dir = tempfile::tempdir().unwrap();
        let out = dir.path().join("my.photo.png");
        assert_eq!(publish(&out, b"a", 2).unwrap(), out);
        let version = publish(&out, b"b", 2).unwrap();
        assert_eq!(version, dir.path().join("my.photo-v2.png"));
        assert!(publish(&out, b"c", 2).is_err());
        assert_eq!(fs::read(out).unwrap(), b"a");
        assert_eq!(fs::read(version).unwrap(), b"b");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
    }
}
