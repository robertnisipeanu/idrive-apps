// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
//! `woc-recovery touch-supported|touch-start|touch-stop` — CarPlay
//! multitouch's helper (PATCH.md "CarPlay multitouch"), run by carplay.service
//! itself through its drop-in (50-waze-on-cluster.conf): touch-start as an
//! ExecStartPre, as root, before each start; touch-stop as an ExecStopPost
//! after each stop; touch-supported by patchd, to tell the app whether the
//! setting applies to this head unit.
//!
//! The owner's choice is the policy file, carplay-touch in the state folder:
//! "on\n", "off\n" or "suspended\n"; none is on. The hooks are for one
//! carplay only, the factory file of carplay 22.28.3 (FACTORY_SIZE,
//! FACTORY_SHA256): any other file is not supported and starts as it ships.
//!
//! touch-start first removes the last start's carplay-touch.env and
//! carplay-touch.result in the preload folder, so a start it does not arm
//! runs factory touch. It arms one only when the policy is on, no
//! carplay-touch.failed is left from a crash, the file is the factory one and
//! systemd names the start (INVOCATION_ID): it writes the result file, owned
//! by the unit's user for the library to write, and last the env file the
//! unit reads (EnvironmentFile=-): the unit's own LD_PRELOAD and then
//! libwocpatch.so, WOC_TOUCH_RESULT and WOC_TOUCH_BUILD_ID, the build-id the
//! library checks against the carplay it is loaded in.
//!
//! touch-stop runs before systemd's OnFailure and before the watcher starts
//! carplay again: when a start that ran the hooks (its result names the run,
//! in state "applying" or later) ends in failure, it writes the run to
//! carplay-touch.failed, which the watcher reads (failed_run) to restart
//! with factory touch without counting the crash, and sets the policy to
//! suspended until the owner turns multitouch on again.
//!
//! It always exits 0 (touch-supported: 0 supported, 1 not): carplay's start
//! never waits on it failing. WOC_CARPLAY, WOC_PRELOAD_LIB, WOC_SYSTEMCTL and
//! WOC_PASSWD name its inputs for tests.

use std::fs;
use std::io::{ErrorKind, Read};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};

use crate::files::*;
use crate::json::Json;
use crate::sha256::sha256_hex;
use crate::sys::*;

/* the factory /usr/bin/carplay (carplay 22.28.3+gitr624+993efc1-r0.14) */
const FACTORY_SIZE: usize = 3484912;
const FACTORY_SHA256: &str = "ddb33e33161387c6479c391684b3d019b0de54ecfcee8d6877eca94aa62f3e50";

/// a file of the preload folder
fn runtime(name: &str) -> String {
    join(&env("WOC_PRELOAD_DIR", "/run/woc-preload"), name)
}

/// the owner's choice: on, off or suspended
fn policy() -> String {
    join(&env("WOC_STATE_DIR", "/var/opt/waze-on-cluster"), "carplay-touch")
}

/// on: the policy says so, or there is none yet (the default)
fn enabled() -> bool {
    match fs::read(policy()) {
        Ok(b) => b == b"on\n",
        Err(e) => e.kind() == ErrorKind::NotFound,
    }
}

/// a systemd invocation ID: 32 lowercase hex digits, not all zero
fn valid_run(run: &str) -> bool {
    run.len() == 32 && run.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) && run.bytes().any(|b| b != b'0')
}

/// the GNU build-id of a 64-bit little-endian ELF file, from its PT_NOTE
/// segments: the note the library reads in the mapped image
fn gnu_build_id(elf: &[u8]) -> Option<&[u8]> {
    if !elf.starts_with(b"\x7fELF\x02\x01") {
        return None;
    }
    let start = usize::try_from(u64::from_le_bytes(elf.get(32..40)?.try_into().ok()?)).ok()?;
    let size = usize::from(u16::from_le_bytes(elf.get(54..56)?.try_into().ok()?));
    let count = usize::from(u16::from_le_bytes(elf.get(56..58)?.try_into().ok()?));
    if size < 56 {
        return None;
    }
    let headers = elf.get(start..)?.get(..size.checked_mul(count)?)?;
    for h in headers.chunks_exact(size) {
        if u32::from_le_bytes(h[..4].try_into().ok()?) != 4 {
            continue;
        }
        let offset = usize::try_from(u64::from_le_bytes(h[8..16].try_into().ok()?)).ok()?;
        let length = usize::try_from(u64::from_le_bytes(h[32..40].try_into().ok()?)).ok()?;
        let mut notes = elf.get(offset..)?.get(..length)?;
        while let Some(n) = notes.get(..12) {
            let name_len = u32::from_le_bytes(n[..4].try_into().ok()?) as usize;
            let desc_len = u32::from_le_bytes(n[4..8].try_into().ok()?) as usize;
            let kind = u32::from_le_bytes(n[8..12].try_into().ok()?);
            let payload = notes.get(12..)?;
            let desc = payload.get(name_len.checked_add(3)? & !3..)?;
            if kind == 3 && payload.get(..name_len) == Some(b"GNU\0") && (1..=64).contains(&desc_len) {
                return desc.get(..desc_len);
            }
            notes = desc.get(desc_len.checked_add(3)? & !3..)?;
        }
    }
    None
}

/// the factory carplay's build-id in hex, None for any other file
fn verified_build_id() -> Option<String> {
    let file = fs::File::open(env("WOC_CARPLAY", "/usr/bin/carplay")).ok()?;
    let st = file.metadata().ok()?;
    if !st.is_file() || st.len() != FACTORY_SIZE as u64 {
        return None;
    }
    let mut b = Vec::new();
    file.take(FACTORY_SIZE as u64 + 1).read_to_end(&mut b).ok()?;
    if b.len() != FACTORY_SIZE || sha256_hex(&b) != FACTORY_SHA256 {
        return None;
    }
    Some(gnu_build_id(&b)?.iter().map(|x| format!("{:02x}", x)).collect())
}

/// touch-supported: the carplay on disk is the one the hooks are for
pub fn supported() -> bool {
    verified_build_id().is_some()
}

/// touch-start's work: clear the last start's files, then arm this start
/// when it should run the hooks; Ok also when it should not
fn prepare() -> Result<(), String> {
    let dir = env("WOC_PRELOAD_DIR", "/run/woc-preload");
    let launch = runtime("carplay-touch.env");
    let result = runtime("carplay-touch.result");
    mkdir_one(&dir, 0o755).map_err(|e| e.message)?;
    let rd = fs::symlink_metadata(&dir).map_err(|e| e.to_string())?;
    if !rd.is_dir() || rd.uid() != unsafe { libc::getuid() } || rd.mode() & 0o022 != 0 {
        return Err("unsafe CarPlay preload directory".into());
    }
    for f in [&launch, &result] {
        match fs::remove_file(f) {
            Ok(()) => {}
            Err(e) if e.kind() == ErrorKind::NotFound => {}
            Err(e) => return Err(format!("cannot clear {}: {}", f, e)),
        }
    }
    if !enabled() || fs::symlink_metadata(runtime("carplay-touch.failed")).is_ok() {
        return Ok(());
    }
    let build_id = match verified_build_id() {
        Some(id) => id,
        None => return Ok(()),
    };
    /* the library writes the run into its result: patchd and touch-stop
     * match it to the start it describes */
    if !valid_run(&env("INVOCATION_ID", "")) {
        return Err("CarPlay has no systemd invocation ID".into());
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let beside = exe.parent().ok_or("recovery tool has no containing directory")?.join("libwocpatch.so");
    let lib = env("WOC_PRELOAD_LIB", &beside.to_string_lossy());
    if !fs::metadata(&lib).is_ok_and(|m| m.is_file()) || lib.chars().any(is_js_space) {
        return Err("CarPlay preload library unavailable".into());
    }
    let (pre, user) = unit_props(&env("WOC_SYSTEMCTL", "systemctl"), "carplay.service").ok_or("cannot read CarPlay unit properties")?;
    let (uid, gid) = user.and_then(|u| uid_of(&env("WOC_PASSWD", "/etc/passwd"), &u)).ok_or("cannot identify the CarPlay user")?;
    let (uid, gid) = (chown_id(uid, "uid")?, chown_id(gid, "gid")?);
    /* the result first, the unit's user's, for the library to write: the
     * env file, last, arms the start */
    let status = fs::OpenOptions::new().write(true).create_new(true).mode(0o644).open(&result).map_err(|e| e.to_string())?;
    std::os::unix::fs::fchown(&status, Some(uid), Some(gid)).map_err(|e| e.to_string())?;
    let mut pre: Vec<&str> = pre.split(|c: char| c == ':' || is_js_space(c)).filter(|x| !x.is_empty() && *x != lib).collect();
    pre.push(&lib);
    let text = format!("LD_PRELOAD={}\nWOC_TOUCH_RESULT={}\nWOC_TOUCH_BUILD_ID={}\n", pre.join(" "), result, build_id);
    write_whole(&launch, text.as_bytes(), 0o644, false).map_err(|e| e.message)
}

/// touch-start: a failure is logged and the start runs factory touch
pub fn start() {
    if let Err(why) = prepare() {
        eprintln!("CarPlay multitouch setup: {}", why);
    }
}

/// touch-stop: systemd runs it before OnFailure and before another start.
/// A failed start that ran the hooks is recorded (carplay-touch.failed) and
/// suspends multitouch, so the watcher's start runs factory touch.
pub fn stop() {
    let reason = env("SERVICE_RESULT", "");
    let run = env("INVOCATION_ID", "");
    if reason.is_empty() || reason == "success" || !valid_run(&run) {
        return;
    }
    let file = match fs::OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW).open(runtime("carplay-touch.result")) {
        Ok(f) => f,
        Err(_) => return,
    };
    let mut text = String::new();
    if !file.metadata().is_ok_and(|m| m.is_file() && m.len() <= 256) || file.take(257).read_to_string(&mut text).is_err() {
        return;
    }
    let status = match Json::parse(&text) {
        Some(s) => s,
        None => return,
    };
    /* "applying" onwards: the hooks were, or were being, put in this run */
    if !status.get("run").str_is(&run) || !["applying", "starting", "active", "descriptor-refused"].iter().any(|s| status.get("state").str_is(s)) {
        return;
    }
    if let Err(e) = write_whole(&runtime("carplay-touch.failed"), run.as_bytes(), 0o644, false) {
        eprintln!("CarPlay multitouch recovery receipt: {}", e.message);
    }
    if enabled() {
        if let Err(e) = write_whole(&policy(), b"suspended\n", 0o644, true) {
            eprintln!("CarPlay multitouch suspension: {}", e.message);
        }
    }
}

/// run is the start touch-stop recorded as failed with the hooks
pub(crate) fn failed_run(run: &str) -> bool {
    valid_run(run) && fs::read(runtime("carplay-touch.failed")).is_ok_and(|b| b == run.as_bytes())
}
