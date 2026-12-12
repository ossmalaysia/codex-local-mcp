//! Input images for codex_generate_image: photos Codex should edit rather than
//! draw from scratch. Codex reads only its own workspace, so each input is read
//! here, checked, and copied into `inputs/` of the job's workspace before the
//! run starts. Same contract as `src/inputs.ts`.
//!
//! An input is one string:
//! - `data:image/<type>;base64,<data>`: an upload.
//! - a path relative to the workspace root (or absolute inside it): a file
//!   already in a workspace, such as an earlier generated image.
//! - any other absolute path: a file on this computer, accepted only inside a
//!   folder the owner listed in CODEX_INPUT_IMAGE_DIRS. Off when unset.

use crate::{config::Config, workspace};
use anyhow::{Result, bail, ensure};
use base64::Engine;
use serde_json::Value;
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
};

pub const MAX_INPUT_IMAGES: usize = 4;

pub struct InputImage {
    /// Workspace-relative name chosen by the service, e.g. `inputs/1a2b3c4d-1.jpg`.
    pub name: String,
    pub bytes: Vec<u8>,
}

/// Reads and checks every input. Runs before a job exists, so a bad input
/// fails the call instead of becoming a failed job. One bad input fails the
/// whole call: dropping a photo would make Codex edit the wrong thing.
pub fn load(config: &Config, value: &Value) -> Result<Vec<InputImage>> {
    let Some(specs) = value.as_array() else {
        ensure!(value.is_null(), "input_images must be a list of strings");
        return Ok(vec![]);
    };
    ensure!(
        specs.len() <= MAX_INPUT_IMAGES,
        "At most {MAX_INPUT_IMAGES} input images are accepted."
    );
    let batch = &uuid::Uuid::new_v4().simple().to_string()[..8];
    let mut images = Vec::new();
    for (i, spec) in specs.iter().enumerate() {
        let label = format!("input_images[{i}]");
        let spec = spec
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| anyhow::anyhow!("{label} must be a non-empty string"))?;
        let bytes = read(config, spec, &label)?;
        let ext = detect(&bytes, &label)?;
        // Service-chosen names: a caller's filename never reaches the filesystem.
        images.push(InputImage {
            name: format!("inputs/{batch}-{}.{ext}", i + 1),
            bytes,
        });
    }
    Ok(images)
}

fn read(config: &Config, spec: &str, label: &str) -> Result<Vec<u8>> {
    let limit = config.max_input_bytes;
    if let Some(rest) = spec.strip_prefix("data:") {
        let (header, data) = rest
            .split_once(',')
            .ok_or_else(|| anyhow::anyhow!("{label} is not a valid data URL"))?;
        ensure!(
            header.to_ascii_lowercase().starts_with("image/") && header.ends_with(";base64"),
            "{label}: only base64 image data URLs are accepted."
        );
        // Check the encoded length before decoding, so an oversized upload is
        // refused without allocating it.
        ensure!(
            data.len() <= limit.div_ceil(3) * 4,
            "{label} is larger than {} MB.",
            limit >> 20
        );
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(data)
            .map_err(|_| anyhow::anyhow!("{label} is not valid base64."))?;
        ensure!(!bytes.is_empty(), "{label} is empty.");
        ensure!(
            bytes.len() <= limit,
            "{label} is larger than {} MB.",
            limit >> 20
        );
        return Ok(bytes);
    }
    // The service prints results with canonical Windows paths (\\?\C:\...),
    // so a path copied from a result arrives in that form. A verbatim drive
    // path is an ordinary local path; other \\?\ forms stay refused below.
    let spec = local_drive(spec);
    // Decide from the text alone before touching the filesystem. On Windows,
    // even resolving a UNC path (\\host\share) makes the computer sign in to
    // that host, which can leak its credentials, so such paths never reach
    // canonicalize or open.
    ensure!(
        !network_path(spec),
        "{label}: network and device paths are refused."
    );
    let path = Path::new(spec);
    ensure!(
        !path
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir)),
        "{label}: path traversal is refused."
    );
    if !path.is_absolute() || lexically_within(path, &config.root) {
        // Relative names go through workspace::relative, which refuses traversal.
        let (bytes, _) = workspace::read(&config.root, path, limit)
            .map_err(|e| anyhow::anyhow!("{label}: {e}"))?;
        ensure!(!bytes.is_empty(), "{label} is empty.");
        return Ok(bytes);
    }
    read_host(config, path, label)
}

/// A file outside the workspace root, allowed only inside an owner-listed
/// folder. Opened once; the opened handle's own path is what is checked, and
/// all reading goes through that handle.
fn read_host(config: &Config, path: &Path, label: &str) -> Result<Vec<u8>> {
    let listed: Vec<&PathBuf> = config
        .input_dirs
        .iter()
        .filter(|d| d.is_absolute() && !network_path(&d.to_string_lossy()))
        .collect();
    ensure!(
        !listed.is_empty(),
        "{label} is outside the workspace root. Files elsewhere on this computer are off; the owner can allow folders with CODEX_INPUT_IMAGE_DIRS. Otherwise send the image as a data URL or use a file inside a workspace."
    );
    // One message for "missing" and "not allowed", so a caller cannot use the
    // difference to learn which paths exist on this computer.
    let refused = || {
        anyhow::anyhow!(
            "{label} is not an existing file inside a folder allowed by CODEX_INPUT_IMAGE_DIRS."
        )
    };
    // Lexical check first, so a path outside every listed folder is refused
    // without being looked up at all.
    if !listed.iter().any(|d| lexically_within(path, d)) {
        return Err(refused());
    }
    let allowed: Vec<PathBuf> = listed
        .iter()
        .filter_map(|d| d.canonicalize().ok())
        .collect();
    let within = |p: &Path| allowed.iter().any(|d| p.starts_with(d));
    let real = path
        .canonicalize()
        .ok()
        .filter(|p| within(p))
        .ok_or_else(refused)?;
    let file = File::open(&real)?;
    let meta = file.metadata()?;
    ensure!(meta.is_file(), "{label} is not a regular file.");
    let opened = workspace::handle_path(&file)?;
    ensure!(
        within(&opened),
        "{label}: the file changed while it was being opened."
    );
    let limit = config.max_input_bytes;
    ensure!(
        meta.len() <= limit as u64,
        "{label} is larger than {} MB.",
        limit >> 20
    );
    let mut bytes = Vec::new();
    // At most limit + 1 bytes: the file can grow after the metadata read.
    file.take(limit as u64 + 1).read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() <= limit,
        "{label} is larger than {} MB.",
        limit >> 20
    );
    ensure!(!bytes.is_empty(), "{label} is empty.");
    Ok(bytes)
}

/// `\\?\C:\x` as `C:\x`; anything else unchanged. `\\?\UNC\` is not a drive.
fn local_drive(spec: &str) -> &str {
    match spec.strip_prefix(r"\\?\") {
        Some(rest)
            if rest.len() >= 3
                && rest.as_bytes()[0].is_ascii_alphabetic()
                && &rest[1..3] == r":\" =>
        {
            rest
        }
        _ => spec,
    }
}

/// UNC (`\\host\share`, `//host/share`) and device (`\\?\`, `\\.\`) paths.
fn network_path(spec: &str) -> bool {
    let mut chars = spec.chars();
    matches!(
        (chars.next(), chars.next()),
        (Some('\\' | '/'), Some('\\' | '/'))
    )
}

/// Whether `path` sits under `dir` as written, ignoring a verbatim `\\?\`
/// prefix (canonical Windows paths carry one) and, on Windows, case and slash
/// direction. Paths with `..` are refused before this is called.
fn lexically_within(path: &Path, dir: &Path) -> bool {
    fn norm(p: &Path) -> String {
        let s = p.to_string_lossy();
        let s = s.strip_prefix(r"\\?\").unwrap_or(&s);
        let s = if cfg!(windows) {
            s.replace('/', "\\").to_lowercase()
        } else {
            s.to_owned()
        };
        s.trim_end_matches(std::path::MAIN_SEPARATOR).to_owned()
    }
    let (p, d) = (norm(path), norm(dir));
    p == d || p.starts_with(&format!("{d}{}", std::path::MAIN_SEPARATOR))
}

/// The format, decided by decoding the header, never by a file extension.
fn detect(bytes: &[u8], label: &str) -> Result<&'static str> {
    let reader = image::ImageReader::new(std::io::Cursor::new(bytes)).with_guessed_format()?;
    let ext = match reader.format() {
        Some(image::ImageFormat::Png) => "png",
        Some(image::ImageFormat::Jpeg) => "jpg",
        Some(image::ImageFormat::WebP) => "webp",
        Some(image::ImageFormat::Gif) => "gif",
        _ => bail!("{label} is not a PNG, JPEG, WebP or GIF image."),
    };
    reader
        .into_dimensions()
        .map_err(|_| anyhow::anyhow!("{label} is not a PNG, JPEG, WebP or GIF image."))?;
    Ok(ext)
}

/// Copies the inputs into the workspace and returns their absolute paths.
/// Called BEFORE the first snapshot, so the inputs are part of the baseline and
/// never reported as generated artifacts. `inputs/` is checked after creation,
/// because a reused workspace may hold a link or junction left by an earlier
/// run, and each file is created exclusively so nothing is overwritten.
pub fn write(workspace: &Path, images: &[InputImage]) -> Result<Vec<PathBuf>> {
    if images.is_empty() {
        return Ok(vec![]);
    }
    let dir = workspace.join("inputs");
    if let Ok(meta) = fs::symlink_metadata(&dir) {
        ensure!(
            meta.is_dir() && !meta.file_type().is_symlink() && !reparse(&meta),
            "The workspace's inputs folder is a link; refusing to write into it."
        );
    }
    fs::create_dir_all(&dir)?;
    let real = dir.canonicalize()?;
    ensure!(
        real.starts_with(workspace) && real.file_name() == Some("inputs".as_ref()),
        "The workspace's inputs folder is a link; refusing to write into it."
    );
    let mut paths = Vec::new();
    for image in images {
        let name = Path::new(&image.name)
            .file_name()
            .ok_or_else(|| anyhow::anyhow!("Invalid input image name"))?;
        let target = real.join(name);
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&target)?
            .write_all(&image.bytes)?;
        paths.push(target);
    }
    Ok(paths)
}

#[cfg(windows)]
fn reparse(meta: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    meta.file_attributes() & 0x400 != 0
}
#[cfg(not(windows))]
fn reparse(_: &fs::Metadata) -> bool {
    false
}

/// The lead line for an edit. Only says which files to start from and to leave
/// them in place; how to edit is Codex's call.
pub fn edit_lead(prompt: &str, images: &[InputImage]) -> String {
    let files = images
        .iter()
        .map(|i| format!("./{}", i.name))
        .collect::<Vec<_>>()
        .join(", ");
    let what = if images.len() > 1 {
        "the attached input images"
    } else {
        "the attached input image"
    };
    // Each requested image is its own Codex run, so every run makes one edit.
    format!("Edit {what} (saved as {files}; keep these files unchanged): {prompt}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

    fn setup() -> (tempfile::TempDir, Config) {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap().join("root");
        fs::create_dir_all(&root).unwrap();
        let mut config = Config::for_tests(&root.canonicalize().unwrap());
        config.max_input_bytes = 4096;
        (temp, config)
    }

    #[test]
    fn accepts_an_uploaded_image_with_a_service_chosen_name() {
        let (_t, config) = setup();
        let images = load(&config, &json!([format!("data:image/png;base64,{PNG}")])).unwrap();
        assert_eq!(images.len(), 1);
        assert!(images[0].name.starts_with("inputs/") && images[0].name.ends_with("-1.png"));
    }

    #[test]
    fn refuses_bad_inputs() {
        let (temp, config) = setup();
        let text = base64::engine::general_purpose::STANDARD.encode("plain text");
        let big = base64::engine::general_purpose::STANDARD.encode(vec![0u8; 5000]);
        let outside = temp.path().join("outside.png");
        fs::write(
            &outside,
            base64::engine::general_purpose::STANDARD
                .decode(PNG)
                .unwrap(),
        )
        .unwrap();
        for bad in [
            json!([format!("data:image/png;base64,{text}")]),
            json!([format!("data:image/png;base64,{big}")]),
            json!(["data:text/plain;base64,aGk="]),
            json!(["../outside.png"]),
            json!([outside.to_string_lossy()]),
            json!(vec![format!("data:image/png;base64,{PNG}"); 5]),
            json!([r"\\attacker\share\x.png"]),
            json!(["//attacker/share/x.png"]),
            json!("not a list"),
        ] {
            assert!(load(&config, &bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn writes_inputs_before_the_run_and_refuses_a_linked_folder() {
        let (_t, config) = setup();
        let ws = config.root.join("ws");
        fs::create_dir_all(&ws).unwrap();
        let images = load(&config, &json!([format!("data:image/png;base64,{PNG}")])).unwrap();
        let paths = write(&ws, &images).unwrap();
        assert!(paths[0].starts_with(ws.join("inputs")) && paths[0].is_file());
        #[cfg(unix)]
        {
            let linked = config.root.join("linked");
            fs::create_dir_all(&linked).unwrap();
            std::os::unix::fs::symlink(config.root.parent().unwrap(), linked.join("inputs"))
                .unwrap();
            assert!(write(&linked, &images).is_err());
        }
    }

    // Confined reads need an opened-handle path, which macOS lacks (see
    // workspace::handle_path), so these run on Windows and Linux only.
    #[cfg(any(windows, target_os = "linux"))]
    #[test]
    fn reads_workspace_files_and_allowed_folders_only() {
        let (temp, mut config) = setup();
        let png = base64::engine::general_purpose::STANDARD
            .decode(PNG)
            .unwrap();
        fs::create_dir_all(config.root.join("ws/output")).unwrap();
        fs::write(config.root.join("ws/output/a.png"), &png).unwrap();
        assert_eq!(load(&config, &json!(["ws/output/a.png"])).unwrap().len(), 1);
        // As a result prints it: canonical, so \\?\C:\... on Windows.
        let printed = config.root.canonicalize().unwrap().join("ws/output/a.png");
        assert_eq!(
            load(&config, &json!([printed.to_string_lossy()]))
                .unwrap()
                .len(),
            1
        );

        // Paths as a person types them: canonical Windows paths carry a \\?\
        // prefix, which input_images refuses as a device path.
        let base = std::path::absolute(temp.path()).unwrap();
        let photos = base.join("photos");
        let private = base.join("private");
        fs::create_dir_all(&photos).unwrap();
        fs::create_dir_all(&private).unwrap();
        fs::write(photos.join("p.png"), &png).unwrap();
        fs::write(private.join("p.png"), &png).unwrap();
        fs::write(photos.join("fake.png"), b"text").unwrap();
        config.input_dirs = vec![photos.clone()];
        assert_eq!(
            load(&config, &json!([photos.join("p.png").to_string_lossy()]))
                .unwrap()
                .len(),
            1
        );
        let outside = load(&config, &json!([private.join("p.png").to_string_lossy()]))
            .err()
            .unwrap()
            .to_string();
        let missing = load(
            &config,
            &json!([private.join("none.png").to_string_lossy()]),
        )
        .err()
        .unwrap()
        .to_string();
        // Same answer, so a caller cannot probe which files exist.
        assert_eq!(outside, missing);
        assert!(load(&config, &json!([photos.join("fake.png").to_string_lossy()])).is_err());
        assert!(
            load(
                &config,
                &json!([photos.join("../private/p.png").to_string_lossy()])
            )
            .is_err()
        );
    }

    #[test]
    fn verbatim_drive_paths_are_local_but_other_device_paths_are_not() {
        assert_eq!(local_drive(r"\\?\C:\ws\a.png"), r"C:\ws\a.png");
        for refused in [
            r"\\?\UNC\host\share\a.png",
            r"\\.\C:\a.png",
            r"\\?\Volume{x}\a.png",
        ] {
            assert!(network_path(local_drive(refused)), "{refused}");
        }
    }

    #[test]
    fn edit_lead_names_the_saved_files() {
        let images = vec![InputImage {
            name: "inputs/ab-1.jpg".into(),
            bytes: vec![],
        }];
        assert_eq!(
            edit_lead("make it purple", &images),
            "Edit the attached input image (saved as ./inputs/ab-1.jpg; keep these files unchanged): make it purple"
        );
    }
}
