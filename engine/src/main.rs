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
        Command::SaveGif { out, preview } => {
            emit(animation::gif(Path::new("-"), Some(&out), preview.preview)?)
        }
        Command::InspectGif { input, preview } => {
            emit(animation::gif(&input, None, preview.preview)?)
        }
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

fn main() -> ExitCode {
    match run(Cli::parse().command) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("gpt-image: {error:#}");
            ExitCode::FAILURE
        }
    }
}
