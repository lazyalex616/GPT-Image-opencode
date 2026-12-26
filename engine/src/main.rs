mod animation;
mod cli;
mod contact;
mod encode;
mod input;
mod output;
mod review;
mod transform;

use std::{
    io::{self, Write},
    path::Path,
    process::ExitCode,
};

use anyhow::{Context, Result, ensure};
use clap::Parser;

use cli::{Cli, Command, Format, Options};
use output::Report;

fn convert(source: &Path, out: &Path, format: Format, options: &Options) -> Result<Report> {
    let frame = input::decode(&input::read(source)?)?;
    let pixels = transform::apply(frame, options, format)?;
    let bytes = encode::convert(pixels, format, options)?;
    // Report the actual file, including its post-compression preview.
    let saved = input::decode(&bytes).context("verify encoded image")?;
    Report::new(out, &bytes, saved, options.preview.preview)?.save(&bytes)
}

fn emit(report: impl serde::Serialize) -> Result<()> {
    let mut stdout = io::stdout().lock();
    serde_json::to_writer(&mut stdout, &report)?;
    writeln!(stdout)?;
    Ok(())
}

fn run(command: Command) -> Result<()> {
    match command {
        Command::Contact => emit(contact::create()?),
        Command::Animate => emit(animation::animate()?),
        Command::SaveGif { out, preview } => emit(animation::gif(
            Path::new("-"),
            Some(&out),
            preview.preview,
            true,
        )?),
        Command::InspectGif {
            input,
            preview,
            require_motion,
        } => emit(animation::gif(
            &input,
            None,
            preview.preview,
            require_motion,
        )?),
        Command::GifReferences { input } => emit(animation::gif_references(&input)?),
        Command::InspectGrid { input } => emit(animation::grid::detect(
            &input::decode(&input::read(&input)?)?.oriented(),
        )?),
        Command::Inspect { input, preview } => {
            let bytes = input::read(&input)?;
            let frame = input::decode(&bytes)?;
            emit(Report::new(&input, &bytes, frame, preview.preview)?)
        }
        Command::Save { out, preview } => {
            ensure!(
                Format::from_path(&out)? == Format::Png,
                "save requires a .png path"
            );
            let bytes = input::read(Path::new("-"))?;
            let frame = input::decode_png(&bytes).context("invalid PNG")?;
            emit(Report::new(&out, &bytes, frame, preview.preview)?.save(&bytes)?)
        }
        Command::Convert {
            input,
            out,
            format,
            options,
        } => {
            let extension = Format::from_path(&out)?;
            ensure!(
                format.is_none_or(|f| f == extension),
                "format does not match output extension"
            );
            emit(convert(&input, &out, extension, &options)?)
        }
        Command::Batch {
            input,
            out_dir,
            format,
            options,
        } => {
            ensure!(
                input.iter().all(|p| p != Path::new("-")),
                "batch requires file paths"
            );
            for source in input {
                let stem = source.file_stem().context("input has no file name")?;
                let mut name = stem.to_owned();
                name.push(".");
                name.push(format.extension());
                let report = convert(&source, &out_dir.join(name), format, &options)
                    .with_context(|| format!("batch input {}", source.display()))?;
                emit(report)?;
            }
            Ok(())
        }
    }
}

// A stable status lets the plugin report disk pressure without forwarding
// stderr, which may contain user paths. Include wrapped tempfile errors.
fn error_code(error: &anyhow::Error) -> ExitCode {
    if error.chain().any(|cause| {
        cause.downcast_ref::<io::Error>().is_some_and(|e| {
            matches!(
                e.kind(),
                io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded
            )
        })
    }) {
        ExitCode::from(73)
    } else {
        ExitCode::FAILURE
    }
}

fn main() -> ExitCode {
    match run(Cli::parse().command) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("gpt-image: {error:#}");
            error_code(&error)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_storage_errors_get_safe_disk_status() {
        for kind in [io::ErrorKind::StorageFull, io::ErrorKind::QuotaExceeded] {
            let err = anyhow::Error::new(io::Error::from(kind)).context("save private file");
            assert_eq!(error_code(&err), ExitCode::from(73));
        }
        assert_eq!(error_code(&anyhow::anyhow!("bad PNG")), ExitCode::FAILURE);
    }
}
