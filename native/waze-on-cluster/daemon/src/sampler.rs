// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
//! The sampler of the journal keeper (keeper.rs): once a second, one line of
//! what changed in that second, for lining CarPlay's and Android Auto's audio
//! glitches up with the cluster stream, the Wi-Fi and the CPU. The keeper
//! appends its lines to samples.log in RAM (keeper.rs SAMPLE_FILES); they go
//! nowhere else. Every value is read from procfs, sysfs or a file the tools
//! write; nothing is asked of carplay or aapd.
//!
//! A sample line, its counts over the dt ms since the one before:
//!
//!   2026-12-10T20:21:10.123Z dt=1003 took=412 rtp=188416/140/30 max=14234 wait=3 lost=0 bad=0 drop=0
//!     pic=30/0 over=1001 up=1689600/30 holds=0 over=998 net=p2p-wfd0-0:215040/12288,wlan1:1200/800:e0/1:d0/0
//!     cpu=carplay/2725:142.0/0.8[2731:31.0/0.2 2740:80.0/0.5] aapd/-
//!
//! - rtp: the render's RTP bytes, packets and frames (probe.txt), the
//!   largest frame's bytes, the oldest packet's wait in its queue (ms), and
//!   the packets lost, unparseable and dropped; pic: the pictures offered to
//!   the cluster's and the HUD's layers; over: the ms between the render's
//!   two writes these counts lie between (two of its seconds read at once
//!   show as about 2000; a second it wrote nothing has no rtp);
//! - up: cluster-render's upload bytes and frames, holds its budget holds
//!   (counters.txt), over as for rtp;
//! - net: each P2P interface's and wlan1's received and sent bytes, then
//!   receive and send errors (e) and drops (d) when there are any;
//! - cpu: each process watched, by name and PID, its CPU time and the time
//!   its threads waited to run (ms, schedstat), then the threads that ran or
//!   waited THREAD_MIN_US or more, by TID. A name with "-" has no process,
//!   one with "?" threads that cannot be read (the reason in a # line).
//!
//! Lines with "#" after the time say what changed: a process found or gone
//! (a new PID is a restart), a thread's name and scheduling (policy and
//! real-time priority, or nice), an interface that appears, goes or changes
//! its carrier, the interface CarPlay's or Android Auto's connections use,
//! patchd's CarPlay Wi-Fi band and frequency, the map's state (status.json),
//! and every source that cannot be read, with the reason, and when it can
//! again. Processes are looked for, and threads' scheduling read, every
//! ENUM_MS; the rest every second.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::os::unix::fs::{FileExt, MetadataExt};

use crate::json::Json;
use crate::sys::*;

pub const ENUM_MS: f64 = 10000.0;

/// What a sampler reads: procfs, sysfs, the render's and cluster-render's
/// run folders and patchd's Wi-Fi band file.
#[derive(Clone)]
pub struct Roots {
    pub proc_: String,
    pub sys: String,
    pub render: String,
    pub cluster_render: String,
    pub wifi: String,
}

impl Roots {
    pub fn from_env() -> Roots {
        Roots {
            proc_: env("WOC_PROC", "/proc"),
            sys: env("WOC_SYS", "/sys"),
            render: env("WOC_SAMPLE_RENDER", "/run/waze-on-cluster"),
            cluster_render: env("WOC_SAMPLE_CLUSTER_RENDER", "/run/cluster-render"),
            wifi: env("WOC_WIFI_FILE", "/dev/shm/waze-on-cluster/wifi-band.json"),
        }
    }
}

/// The processes watched: a name and how its comm (15 bytes at most) reads,
/// whole or as a prefix; patchd is the node running patchd.js.
const WATCH: [(&str, &str, bool); 9] = [
    ("carplay", "carplay", false),
    ("aapd", "aapd", false),
    ("avbstreamhandler", "avbstreamhandl", true),
    ("AlsaRoutingAdapter", "AlsaRoutingAda", true),
    ("waze-on-cluster", "waze-on-cluster", false),
    ("cluster-render", "cluster-render", true),
    ("woc-aa-relays", "woc-aa-relays", false),
    ("woc-recovery", "woc-recovery", false),
    ("woc-journal", "woc-journal", false),
];
const PATCHD: &str = "patchd";
/// the sessions whose interface is looked for
const SESSIONS: [&str; 2] = ["carplay", "aapd"];

/* ---- parsers ---- */

/// /proc/<pid>/stat or task/<tid>/stat: (comm, fields from the state on,
/// field 3 first)
pub fn split_stat(text: &str) -> Option<(String, Vec<&str>)> {
    let open = text.find('(')?;
    let close = text.rfind(')')?;
    if close < open {
        return None;
    }
    let comm = text[open + 1..close].to_string();
    let rest = text.get(close + 2..)?.trim_end();
    Some((comm, rest.split(' ').collect()))
}

/// A thread's or process's stat: comm, CPU ticks, nice, start time,
/// real-time priority and policy.
#[derive(Clone, Debug, PartialEq)]
pub struct TaskStat {
    pub comm: String,
    pub ticks: u64,
    pub nice: i64,
    pub start: u64,
    pub rt_priority: u64,
    pub policy: u64,
}

pub fn parse_stat(text: &str) -> Option<TaskStat> {
    let (comm, f) = split_stat(text)?;
    let n = |k: usize| f.get(k).and_then(|x| x.parse::<u64>().ok());
    Some(TaskStat {
        comm,
        ticks: n(11)? + n(12)?,
        nice: f.get(16)?.parse().ok()?,
        start: n(19)?,
        rt_priority: n(37).unwrap_or(0),
        policy: n(38).unwrap_or(0),
    })
}

/// schedstat: (ns on the CPU, ns waiting on a run queue)
pub fn parse_schedstat(text: &str) -> Option<(u64, u64)> {
    let mut it = text.split_whitespace();
    let run = it.next()?.parse().ok()?;
    let wait = it.next()?.parse().ok()?;
    Some((run, wait))
}

pub fn policy_name(p: u64) -> String {
    match p {
        0 => "OTHER".into(),
        1 => "FIFO".into(),
        2 => "RR".into(),
        3 => "BATCH".into(),
        5 => "IDLE".into(),
        6 => "DEADLINE".into(),
        _ => format!("policy{}", p),
    }
}

/// A thread's scheduling as the "# thread" lines give it.
pub fn sched_text(s: &TaskStat) -> String {
    if s.policy == 1 || s.policy == 2 {
        format!("{}/{}", policy_name(s.policy), s.rt_priority)
    } else {
        format!("{} nice {}", policy_name(s.policy), s.nice)
    }
}

/// /proc/net/dev counters of one interface
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct NetDev {
    pub rx: u64,
    pub rx_errs: u64,
    pub rx_drop: u64,
    pub tx: u64,
    pub tx_errs: u64,
    pub tx_drop: u64,
}

/// /proc/net/dev's interfaces that keep: P2P groups (p2p-*) and wlan1
pub fn parse_net_dev(text: &str) -> BTreeMap<String, NetDev> {
    let mut out = BTreeMap::new();
    for line in text.lines() {
        let Some((name, rest)) = line.split_once(':') else { continue };
        let name = name.trim();
        if !(name.starts_with("p2p-") || name == "wlan1") {
            continue;
        }
        let f: Vec<u64> = rest.split_whitespace().filter_map(|x| x.parse().ok()).collect();
        if f.len() < 12 {
            continue;
        }
        out.insert(name.to_string(), NetDev { rx: f[0], rx_errs: f[2], rx_drop: f[3], tx: f[8], tx_errs: f[10], tx_drop: f[11] });
    }
    out
}

/// key=value numbers of the lines of text that start with one of prefixes,
/// as "<prefix>.<key>"
pub fn parse_kv(text: &str, prefixes: &[&str]) -> HashMap<String, u64> {
    let mut out = HashMap::new();
    for line in text.lines() {
        let Some(p) = prefixes.iter().find(|p| line.starts_with(&format!("{}:", p))) else { continue };
        for tok in line[p.len() + 1..].split_whitespace() {
            if let Some((k, v)) = tok.split_once('=') {
                if let Ok(n) = v.parse::<u64>() {
                    out.insert(format!("{}.{}", p, k), n);
                }
            }
        }
    }
    out
}

/// an IPv4 address as /proc/net/{tcp,udp,route} print it: the address's
/// bytes read as a host-order (little-endian) word, so its first byte is the
/// word's lowest
fn hex_v4(h: &str) -> Option<u32> {
    if h.len() != 8 {
        return None;
    }
    u32::from_str_radix(h, 16).ok()
}

/// /proc/net/route: (interface, destination, mask), most specific first
pub fn parse_routes(text: &str) -> Vec<(String, u32, u32)> {
    let mut out: Vec<(String, u32, u32)> = text
        .lines()
        .skip(1)
        .filter_map(|l| {
            let f: Vec<&str> = l.split_whitespace().collect();
            if f.len() < 8 {
                return None;
            }
            let mask = hex_v4(f[7])?;
            if mask == 0 {
                return None;
            }
            Some((f[0].to_string(), hex_v4(f[1])?, mask))
        })
        .collect();
    out.sort_by(|a, b| b.2.count_ones().cmp(&a.2.count_ones()));
    out
}

/// /proc/net/if_inet6: address (32 hex digits) to interface; Err names a
/// line that is not one
pub fn parse_if_inet6(text: &str) -> Result<HashMap<String, String>, String> {
    let mut out = HashMap::new();
    for (n, l) in text.lines().enumerate().filter(|(_, l)| !l.trim().is_empty()) {
        let f: Vec<&str> = l.split_whitespace().collect();
        if f.len() < 6 || f[0].len() != 32 || !f[0].bytes().all(|c| c.is_ascii_hexdigit()) {
            return Err(format!("line {} is not an address and interface", n + 1));
        }
        out.insert(f[0].to_ascii_lowercase(), f[5].to_string());
    }
    Ok(out)
}

/// a socket's local address, from /proc/net/tcp6 or udp6's form (four
/// 32-bit words, each in host order) to if_inet6's
fn v6_of(h: &str) -> Option<String> {
    if h.len() != 32 || !h.bytes().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    let mut s = String::new();
    for w in 0..4 {
        let word = &h[w * 8..w * 8 + 8];
        for b in (0..4).rev() {
            s.push_str(&word[b * 2..b * 2 + 2]);
        }
    }
    Some(s.to_ascii_lowercase())
}

/// The interface a socket's local address is on: by if_inet6 for IPv6, by
/// the routes for IPv4 and v4-mapped addresses; None for loopback and what
/// no interface holds.
pub fn iface_of(local_hex: &str, routes: &[(String, u32, u32)], inet6: &HashMap<String, String>) -> Option<String> {
    let v4 = if local_hex.len() == 8 {
        hex_v4(local_hex)
    } else {
        let v6 = v6_of(local_hex)?;
        if let Some(n) = inet6.get(&v6) {
            return if n == "lo" { None } else { Some(n.clone()) };
        }
        if v6.starts_with("00000000000000000000ffff") { hex_v4(&local_hex[24..32]) } else { None }
    }?;
    if v4 & 0xff == 127 {
        return None;
    }
    routes.iter().find(|r| v4 & r.2 == r.1 & r.2).map(|r| r.0.clone())
}

/// A session's sockets in one /proc/net/{tcp,udp}[6] table: for each
/// interface, how many of uid's sockets are connected to a peer on it (TCP:
/// established; UDP: with a peer).
pub fn session_sockets(table: &str, tcp: bool, uid: u32, routes: &[(String, u32, u32)], inet6: &HashMap<String, String>, out: &mut BTreeMap<String, usize>) {
    for l in table.lines().skip(1) {
        let f: Vec<&str> = l.split_whitespace().collect();
        if f.len() < 8 || f[7].parse::<u32>().ok() != Some(uid) {
            continue;
        }
        let (Some((local, _)), Some((remote, rport))) = (f[1].split_once(':'), f[2].split_once(':')) else { continue };
        let connected = if tcp { f[3] == "01" } else { rport != "0000" && remote.bytes().any(|c| c != b'0') };
        if !connected {
            continue;
        }
        if let Some(i) = iface_of(local, routes, inet6) {
            *out.entry(i).or_insert(0) += 1;
        }
    }
}

/* ---- the sampler ---- */

/// a process's CPU and wait (µs) and its threads that ran or waited, by TID
type Usage = (u64, u64, Vec<(String, u64, u64)>);

struct Thread {
    sched: String,
    comm: String,
    run: u64,
    wait: u64,
    /// its schedstat, kept open (OPEN_MAX at most), read again from 0
    file: Option<fs::File>,
}

/// schedstat files kept open at most, over every thread
const OPEN_MAX: usize = 512;

/// A thread's schedstat: from file when open, else opened (and kept in file
/// when keep). Err(None): the thread is gone (ESRCH; ENOENT the caller
/// tells apart from a kernel without schedstat).
fn read_schedstat(file: &mut Option<fs::File>, path: &str, keep: bool) -> Result<(u64, u64), Option<String>> {
    let mut b = [0u8; 128];
    let gone = |e: &std::io::Error| e.raw_os_error() == Some(libc::ESRCH);
    #[cfg(test)]
    if file.is_some() && tests::GONE.with(|g| g.get()) {
        *file = None;
        return Err(None);
    }
    let n = match file {
        Some(f) => f.read_at(&mut b, 0).map_err(|e| {
            let m = if gone(&e) { None } else { Some(sys_err(&e, "read", path, None).message) };
            *file = None;
            m
        })?,
        None => {
            let f = fs::File::open(path).map_err(|e| if gone(&e) { None } else { Some(sys_err(&e, "open", path, None).message) })?;
            let n = f.read_at(&mut b, 0).map_err(|e| if gone(&e) { None } else { Some(sys_err(&e, "read", path, None).message) })?;
            if keep {
                *file = Some(f);
            }
            n
        }
    };
    parse_schedstat(&utf8(&b[..n])).ok_or_else(|| Some(format!("{}: not run and wait times", path)))
}

struct Proc {
    name: &'static str,
    pid: String,
    start: u64,
    uid: Option<u32>,
    threads: BTreeMap<String, Thread>,
    /// the process's CPU ticks, where schedstat cannot be read
    ticks: Option<u64>,
}

impl Proc {
    fn open_files(&self) -> usize {
        self.threads.values().filter(|t| t.file.is_some()).count()
    }
}

#[derive(PartialEq, Clone)]
struct Stamp(u64, u64, i64, i64);

impl Stamp {
    /// when the file was written (ms)
    fn ms(&self) -> i64 {
        self.2 * 1000 + self.3 / 1_000_000
    }
}


pub struct Sampler {
    r: Roots,
    at: Option<f64>,
    next_enum: f64,
    procs: Vec<Proc>,
    net: BTreeMap<String, NetDev>,
    carrier: BTreeMap<String, String>,
    render: Option<HashMap<String, u64>>,
    render_stamp: Option<Stamp>,
    cr: Option<HashMap<String, u64>>,
    cr_stamp: Option<Stamp>,
    map_stamp: Option<Stamp>,
    map_text: String,
    wifi_stamp: Option<Stamp>,
    wifi_text: String,
    sessions: BTreeMap<&'static str, String>,
    errors: BTreeMap<String, String>,
    events: Vec<String>,
    /// schedstat files open
    open: usize,
}

fn read(p: &str) -> Result<String, String> {
    fs::read(p).map(|b| utf8(&b)).map_err(|e| sys_err(&e, "open", p, None).message)
}

fn delta(now: u64, then: u64) -> u64 {
    now.saturating_sub(then)
}

/// µs as ms with one decimal
pub fn ms(us: u64) -> String {
    format!("{}.{}", us / 1000, us % 1000 / 100)
}

/// a thread's µs of CPU or wait below this are left out of its line
const THREAD_MIN_US: u64 = 100;

impl Sampler {
    pub fn new(r: Roots) -> Sampler {
        Sampler {
            r,
            at: None,
            next_enum: f64::NEG_INFINITY,
            procs: Vec::new(),
            net: BTreeMap::new(),
            carrier: BTreeMap::new(),
            render: None,
            render_stamp: None,
            cr: None,
            cr_stamp: None,
            map_stamp: None,
            map_text: String::new(),
            wifi_stamp: None,
            wifi_text: String::new(),
            sessions: BTreeMap::new(),
            errors: BTreeMap::new(),
            events: Vec::new(),
            open: 0,
        }
    }

    fn event(&mut self, t: String) {
        self.events.push(t);
    }

    /// A source's read: its failure said once until it changes, its
    /// recovery once.
    fn check<T>(&mut self, source: &str, r: Result<T, String>) -> Option<T> {
        match r {
            Ok(v) => {
                if self.errors.remove(source).is_some() {
                    self.event(format!("{}: readable again", source));
                }
                Some(v)
            }
            Err(e) => {
                if self.errors.get(source) != Some(&e) {
                    self.event(format!("{}: {}", source, e));
                    self.errors.insert(source.to_string(), e);
                }
                None
            }
        }
    }

    /// The watched processes, by a scan of /proc (their threads' scheduling
    /// is read again in the same tick's one read of them).
    fn enumerate(&mut self) {
        let proc_ = self.r.proc_.clone();
        let names = match readdir_sorted(&proc_) {
            Ok(n) => n,
            Err(e) => {
                let m = sys_err(&e, "scandir", &proc_, None).message;
                self.check::<()>("processes", Err(m));
                return;
            }
        };
        self.check("processes", Ok(()));
        let mut found: Vec<(&'static str, String, u64)> = Vec::new();
        for pid in names.iter().filter(|n| !n.is_empty() && n.bytes().all(|c| c.is_ascii_digit())) {
            let Ok(text) = read(&join(&proc_, &format!("{}/stat", pid))) else { continue };
            let Some(st) = parse_stat(&text) else { continue };
            let name = WATCH.iter().find(|w| if w.2 { st.comm.starts_with(w.1) } else { st.comm == w.1 }).map(|w| w.0);
            let name = match name {
                Some(n) => Some(n),
                None if st.comm == "node" => fs::read(join(&proc_, &format!("{}/cmdline", pid)))
                    .ok()
                    .filter(|c| c.split(|&b| b == 0).any(|a| a.ends_with(b"/patchd.js") || a == b"patchd.js"))
                    .map(|_| PATCHD),
                None => None,
            };
            if let Some(n) = name {
                found.push((n, pid.clone(), st.start));
            }
        }
        let old = std::mem::take(&mut self.procs);
        let mut kept: Vec<Proc> = Vec::new();
        for p in old {
            if found.iter().any(|f| f.1 == p.pid && f.2 == p.start) {
                kept.push(p);
            } else {
                self.open -= p.open_files();
                self.event(format!("proc {}/{} gone", p.name, p.pid));
            }
        }
        for (name, pid, start) in found {
            if kept.iter().any(|p| p.pid == pid && p.start == start) {
                continue;
            }
            let uid = read(&join(&proc_, &format!("{}/status", pid))).ok().and_then(|s| {
                s.lines().find_map(|l| l.strip_prefix("Uid:")).and_then(|r| r.split_whitespace().next()).and_then(|u| u.parse().ok())
            });
            self.event(format!("proc {}/{} found", name, pid));
            kept.push(Proc { name, pid, start, uid, threads: BTreeMap::new(), ticks: None });
        }
        kept.sort_by(|a, b| WATCH.iter().position(|w| w.0 == a.name).unwrap_or(99).cmp(&WATCH.iter().position(|w| w.0 == b.name).unwrap_or(99)).then(a.pid.cmp(&b.pid)));
        self.procs = kept;
        self.session();
    }

    /// A process's threads: schedstat each second, stat (name and
    /// scheduling) for a new thread and when sched is set. Returns the
    /// process's (CPU µs, wait µs) and its threads' that moved; Some(None)
    /// when its threads cannot be read (the reason said once), None when it
    /// is gone.
    fn threads(&mut self, i: usize, sched: bool) -> Option<Option<Usage>> {
        let proc_ = self.r.proc_.clone();
        let (name, pid) = (self.procs[i].name, self.procs[i].pid.clone());
        let dir = join(&proc_, &format!("{}/task", pid));
        let source = format!("threads of {}/{}", name, pid);
        let tids = match readdir_sorted(&dir) {
            Ok(t) => {
                self.check(&source, Ok(()));
                t
            }
            Err(e) if e.raw_os_error() == Some(libc::ENOENT) || e.raw_os_error() == Some(libc::ESRCH) => return None,
            Err(e) => {
                self.check::<()>(&source, Err(sys_err(&e, "scandir", &dir, None).message));
                return Some(None);
            }
        };
        let mut moved = Vec::new();
        let (mut cpu, mut wait) = (0u64, 0u64);
        let mut seen: BTreeMap<String, Thread> = BTreeMap::new();
        let mut schedstat_err: Option<String> = None;
        for tid in tids {
            let base = join(&dir, &tid);
            let prev = self.procs[i].threads.remove(&tid);
            let mut t = prev.unwrap_or(Thread { sched: String::new(), comm: String::new(), run: u64::MAX, wait: u64::MAX, file: None });
            let had = t.file.is_some();
            let keep = had || self.open < OPEN_MAX;
            let r = read_schedstat(&mut t.file, &join(&base, "schedstat"), keep);
            /* counted before a thread that ended is dropped */
            match (had, t.file.is_some()) {
                (false, true) => self.open += 1,
                (true, false) => self.open -= 1,
                _ => {}
            }
            let ss = match r {
                Ok(v) => Some(v),
                Err(None) => continue,
                Err(Some(e)) if e.starts_with("ENOENT") && fs::metadata(&base).is_err() => continue,
                Err(Some(e)) => {
                    schedstat_err = Some(e);
                    None
                }
            };
            if let (Some((run, w)), u64::MAX) = (ss, t.run) {
                t.run = run;
                t.wait = w;
            }
            if sched || t.sched.is_empty() {
                if let Some(st) = read(&join(&base, "stat")).ok().and_then(|x| parse_stat(&x)) {
                    let s = sched_text(&st);
                    if s != t.sched || st.comm != t.comm {
                        self.events.push(format!("thread {}/{} {} {} {}", name, pid, tid, st.comm, s));
                        t.sched = s;
                        t.comm = st.comm;
                    }
                }
            }
            if let Some((run, w)) = ss {
                let (dr, dw) = (delta(run, t.run) / 1000, delta(w, t.wait) / 1000);
                if dr >= THREAD_MIN_US || dw >= THREAD_MIN_US {
                    moved.push((tid.clone(), dr, dw));
                }
                cpu += dr;
                wait += dw;
                t.run = run;
                t.wait = w;
            }
            seen.insert(tid, t);
        }
        let left = std::mem::replace(&mut self.procs[i].threads, seen);
        self.open -= left.values().filter(|t| t.file.is_some()).count();
        let source = format!("schedstat of {}", name);
        match schedstat_err {
            Some(e) => {
                self.check::<()>(&source, Err(e));
                /* CPU from the process's ticks (10 ms), no wait */
                let ticks = read(&join(&proc_, &format!("{}/stat", pid))).ok().and_then(|x| parse_stat(&x)).map(|s| s.ticks);
                let before = self.procs[i].ticks;
                self.procs[i].ticks = ticks;
                cpu = match (ticks, before) {
                    (Some(a), Some(b)) => delta(a, b) * 10000,
                    _ => 0,
                };
            }
            None => {
                self.check(&source, Ok(()));
            }
        }
        Some(Some((cpu, wait, moved)))
    }

    /// Which interface CarPlay's and Android Auto's connections use, by their
    /// processes' uids in the socket tables.
    fn session(&mut self) {
        let p = self.r.proc_.clone();
        let routes = read(&join(&p, "net/route")).map(|t| parse_routes(&t));
        let routes = self.check("net/route", routes).unwrap_or_default();
        let path6 = join(&p, "net/if_inet6");
        let inet6 = read(&path6).and_then(|t| parse_if_inet6(&t).map_err(|e| format!("{}: {}", path6, e)));
        let inet6 = self.check("net/if_inet6", inet6).unwrap_or_default();
        let mut tables: Vec<(String, bool)> = Vec::new();
        for (name, tcp) in [("net/tcp", true), ("net/tcp6", true), ("net/udp", false), ("net/udp6", false)] {
            if let Some(t) = self.check(name, read(&join(&p, name))) {
                tables.push((t, tcp));
            }
        }
        for s in SESSIONS {
            let uid = self.procs.iter().find(|x| x.name == s).and_then(|x| x.uid);
            let text = match uid {
                None => "none".to_string(),
                Some(u) => {
                    let mut by: BTreeMap<String, usize> = BTreeMap::new();
                    for (t, tcp) in &tables {
                        session_sockets(t, *tcp, u, &routes, &inet6, &mut by);
                    }
                    if by.is_empty() {
                        "no connection on an interface".into()
                    } else {
                        by.iter().map(|(i, n)| format!("{} ({} sockets)", i, n)).collect::<Vec<_>>().join(", ")
                    }
                }
            };
            if self.sessions.get(s) != Some(&text) {
                self.event(format!("session {}: {}", s, text));
                self.sessions.insert(s, text);
            }
        }
    }

    /// A small file read again only when it changed, its stamp taken from
    /// the open file it is read from (one write gives both); None when it
    /// cannot be read (said once) or did not change.
    fn changed(&mut self, source: &str, p: &str, which: fn(&mut Sampler) -> &mut Option<Stamp>) -> Option<String> {
        let opened = fs::File::open(p).map_err(|e| sys_err(&e, "open", p, None).message);
        let f = self.check(source, opened)?;
        let st = f.metadata().ok().map(|m| Stamp(m.ino(), m.size(), m.mtime(), m.mtime_nsec()));
        if st.is_some() && st == *which(self) {
            return None;
        }
        let mut b = Vec::new();
        let text = std::io::Read::read_to_end(&mut &f, &mut b).map(|_| utf8(&b)).map_err(|e| sys_err(&e, "read", p, None).message);
        let text = self.check(source, text)?;
        *which(self) = st;
        Some(text)
    }

    /// One sample line and the events before it, oldest first; at the start,
    /// only events (no interval yet).
    pub fn tick(&mut self, now_mono: f64, now_wall: f64) -> Vec<String> {
        let t0 = mono_ms();
        let time = iso_time(now_wall);
        let sched = now_mono >= self.next_enum;
        if sched {
            self.next_enum = now_mono + ENUM_MS;
            self.enumerate();
        }
        let mut parts: Vec<String> = Vec::new();

        /* the cluster stream: the render's counters */
        let probe = join(&self.r.render, "probe.txt");
        let before = self.render_stamp.as_ref().map(|s| s.ms());
        if let Some(text) = self.changed("render probe.txt", &probe, |s| &mut s.render_stamp) {
            /* the span the render's counts cover: between its two writes */
            let over = match (before, self.render_stamp.as_ref()) {
                (Some(a), Some(b)) => b.ms() - a,
                _ => 0,
            };
            let kv = parse_kv(&text, &["rtp", "counters", "pictures"]);
            if !kv.contains_key("counters.bytes") {
                self.check::<()>("render counters", Err(format!("{}: no counters line (an earlier render)", probe)));
            } else {
                self.check("render counters", Ok(()));
            }
            if let Some(prev) = self.render.replace(kv) {
                let cur = self.render.as_ref().unwrap();
                let d = |k: &str| delta(*cur.get(k).unwrap_or(&0), *prev.get(k).unwrap_or(&0));
                let g = |k: &str| *cur.get(k).unwrap_or(&0);
                if cur.contains_key("rtp.packets") {
                    parts.push(format!(
                        "rtp={}/{}/{} max={} wait={} lost={} bad={} drop={}",
                        d("counters.bytes"),
                        d("rtp.packets"),
                        d("rtp.aus"),
                        g("counters.largest_frame"),
                        g("counters.wait_ms"),
                        d("rtp.lost"),
                        d("rtp.bad"),
                        d("rtp.dropped")
                    ));
                }
                if cur.contains_key("pictures.cluster") {
                    parts.push(format!("pic={}/{}", d("pictures.cluster"), d("pictures.hud")));
                }
                parts.push(format!("over={}", over));
            }
        }
        /* cluster-render's upload */
        let counters = join(&self.r.cluster_render, "counters.txt");
        let before = self.cr_stamp.as_ref().map(|s| s.ms());
        if let Some(text) = self.changed("cluster-render counters.txt", &counters, |s| &mut s.cr_stamp) {
            let over = match (before, self.cr_stamp.as_ref()) {
                (Some(a), Some(b)) => b.ms() - a,
                _ => 0,
            };
            let kv = parse_kv(&text, &["upload"]);
            let ok = if kv.contains_key("upload.bytes") { Ok(()) } else { Err(format!("{}: no upload counts", counters)) };
            if self.check("cluster-render counters.txt content", ok).is_some() {
                if let Some(prev) = self.cr.replace(kv) {
                    let cur = self.cr.as_ref().unwrap();
                    let d = |k: &str| delta(*cur.get(k).unwrap_or(&0), *prev.get(k).unwrap_or(&0));
                    parts.push(format!("up={}/{} holds={} over={}", d("upload.bytes"), d("upload.frames"), d("upload.holds"), over));
                }
            }
        }
        /* the map's state */
        let status = join(&self.r.render, "status.json");
        if let Some(text) = self.changed("render status.json", &status, |s| &mut s.map_stamp) {
            if let Some(j) = self.check("render status.json content", Json::parse(&text).ok_or_else(|| format!("{}: not JSON", status))) {
                let f = |k: &str| {
                    let v = j.get(k);
                    if v.is_undef() { "-".to_string() } else { v.js_string() }
                };
                let m = format!(
                    "map {} on {} (hosted {}), cluster {}, hud {} ({}), upload cap {} KB/s: {}",
                    f("state"), f("target"), f("hosted"), f("cluster"), f("hud"), f("hud_state"), f("upload_cap_kb_per_s"), f("reason")
                );
                if m != self.map_text {
                    self.event(m.clone());
                    self.map_text = m;
                }
            }
        }
        /* patchd's CarPlay Wi-Fi band */
        let wifi = self.r.wifi.clone();
        if let Some(text) = self.changed("CarPlay Wi-Fi band", &wifi, |s| &mut s.wifi_stamp) {
            if let Some(j) = self.check("CarPlay Wi-Fi band content", Json::parse(&text).ok_or_else(|| format!("{}: not JSON", wifi))) {
                let f = |k: &str| {
                    let v = j.get(k);
                    if v.is_undef() { "-".to_string() } else { v.js_string() }
                };
                let w = format!("CarPlay Wi-Fi: session {}, {} on {} at {} MHz ({})", f("carplay"), f("band"), f("iface"), f("freq"), f("reason"));
                if w != self.wifi_text {
                    self.event(w.clone());
                    self.wifi_text = w;
                }
            }
        }
        /* the car's Wi-Fi */
        let dev = join(&self.r.proc_, "net/dev");
        if let Some(text) = self.check("net/dev", read(&dev)) {
            let cur = parse_net_dev(&text);
            let mut net = Vec::new();
            for (name, c) in &cur {
                match self.net.get(name) {
                    Some(p) => {
                        let mut s = format!("{}:{}/{}", name, delta(c.rx, p.rx), delta(c.tx, p.tx));
                        let (re, te, rd, td) = (delta(c.rx_errs, p.rx_errs), delta(c.tx_errs, p.tx_errs), delta(c.rx_drop, p.rx_drop), delta(c.tx_drop, p.tx_drop));
                        if re + te + rd + td > 0 {
                            s += &format!(":e{}/{}:d{}/{}", re, te, rd, td);
                        }
                        net.push(s);
                    }
                    None => self.events.push(format!("net {} appears", name)),
                }
            }
            for name in self.net.keys() {
                if !cur.contains_key(name) {
                    self.events.push(format!("net {} gone", name));
                    self.carrier.remove(name);
                }
            }
            for name in cur.keys() {
                let base = join(&self.r.sys, &format!("class/net/{}", name));
                let state = read(&join(&base, "operstate")).map(|s| s.trim().to_string()).unwrap_or_else(|e| e);
                let changes = self.check(&format!("carrier changes of {}", name), read(&join(&base, "carrier_changes"))).map(|s| s.trim().to_string()).unwrap_or_else(|| "?".into());
                let c = format!("{}, carrier changes {}", state, changes);
                if self.carrier.get(name) != Some(&c) {
                    self.events.push(format!("net {} {}", name, c));
                    self.carrier.insert(name.clone(), c);
                }
            }
            self.net = cur;
            if !net.is_empty() {
                parts.push(format!("net={}", net.join(",")));
            }
        }
        /* processes and threads */
        let mut cpu = Vec::new();
        let mut gone = Vec::new();
        for i in 0..self.procs.len() {
            match self.threads(i, sched) {
                Some(None) => {
                    let p = &self.procs[i];
                    cpu.push(format!("{}/{}:?", p.name, p.pid));
                }
                Some(Some((c, w, moved))) => {
                    let p = &self.procs[i];
                    let mut s = format!("{}/{}:{}/{}", p.name, p.pid, ms(c), ms(w));
                    if !moved.is_empty() {
                        s += &format!("[{}]", moved.iter().map(|m| format!("{}:{}/{}", m.0, ms(m.1), ms(m.2))).collect::<Vec<_>>().join(" "));
                    }
                    cpu.push(s);
                }
                None => gone.push(i),
            }
        }
        for i in gone.into_iter().rev() {
            let p = self.procs.remove(i);
            self.open -= p.open_files();
            self.event(format!("proc {}/{} gone", p.name, p.pid));
        }
        for w in SESSIONS {
            if !self.procs.iter().any(|p| p.name == w) {
                cpu.push(format!("{}/-", w));
            }
        }
        if !cpu.is_empty() {
            parts.push(format!("cpu={}", cpu.join(" ")));
        }

        let mut out: Vec<String> = self.events.drain(..).map(|e| format!("{} # {}", time, e)).collect();
        let prev = self.at.replace(now_mono);
        if let Some(p) = prev {
            out.push(format!("{} dt={} took={} {}", time, (now_mono - p).round() as i64, ((mono_ms() - t0) * 1000.0).round() as i64, parts.join(" ")));
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    thread_local!(pub static GONE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) });

    /// a stat line with these fields (the rest 0), as the kernel prints it
    fn stat_line(id: &str, comm: &str, (utime, stime): (u64, u64), nice: i64, start: u64, (prio, policy): (u64, u64)) -> String {
        let mut f: Vec<String> = vec!["S".into()];
        f.resize(50, "0".into());
        /* field n (1-based, man proc) at f[n - 3] */
        f[11] = utime.to_string();
        f[12] = stime.to_string();
        f[16] = nice.to_string();
        f[19] = start.to_string();
        f[37] = prio.to_string();
        f[38] = policy.to_string();
        format!("{} ({}) {}\n", id, comm, f.join(" "))
    }

    #[test]
    fn stat_fields() {
        let t = stat_line("2731", "Audio Rx", (150, 40), 0, 12345, (50, 1));
        let s = parse_stat(&t).unwrap();
        assert_eq!(s, TaskStat { comm: "Audio Rx".into(), ticks: 190, nice: 0, start: 12345, rt_priority: 50, policy: 1 });
        assert_eq!(sched_text(&s), "FIFO/50");
        let o = TaskStat { policy: 0, nice: -5, ..s.clone() };
        assert_eq!(sched_text(&o), "OTHER nice -5");
        assert!(parse_stat("garbage").is_none());
        /* a comm with a ") " inside */
        let odd = stat_line("9", "a) b", (7, 3), 0, 99, (0, 0));
        let s = parse_stat(&odd).unwrap();
        assert_eq!((s.comm.as_str(), s.ticks, s.start, s.policy), ("a) b", 10, 99, 0));
    }

    #[test]
    fn schedstat() {
        assert_eq!(parse_schedstat("1500000 250000 12\n"), Some((1500000, 250000)));
        assert_eq!(parse_schedstat(""), None);
    }

    #[test]
    fn net_dev() {
        let t = "Inter-|   Receive                                                |  Transmit\n face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\n    lo: 100 1 0 0 0 0 0 0 100 1 0 0 0 0 0 0\np2p-wfd0-0: 2000 20 1 2 0 0 0 0 3000 30 3 4 0 0 0 0\n wlan1: 10 1 0 0 0 0 0 0 20 2 0 0 0 0 0 0\n wlan0: 5 1 0 0 0 0 0 0 5 1 0 0 0 0 0 0\n";
        let m = parse_net_dev(t);
        assert_eq!(m.keys().cloned().collect::<Vec<_>>(), vec!["p2p-wfd0-0".to_string(), "wlan1".to_string()]);
        assert_eq!(m["p2p-wfd0-0"], NetDev { rx: 2000, rx_errs: 1, rx_drop: 2, tx: 3000, tx_errs: 3, tx_drop: 4 });
    }

    #[test]
    fn kv() {
        let t = "rtp: packets=10 nals=5 aus=3 lost=1 bad=0\nqueue: 0 dropped\ncounters: bytes=1400 largest_frame=900 wait_ms=2\npictures: cluster=7 hud=0\n";
        let m = parse_kv(t, &["rtp", "counters", "pictures"]);
        assert_eq!(m["rtp.packets"], 10);
        assert_eq!(m["counters.largest_frame"], 900);
        assert_eq!(m["pictures.cluster"], 7);
        assert!(!m.contains_key("queue.0"));
    }

    #[test]
    fn interfaces_of_sockets() {
        /* 192.168.43.0/24 on p2p-wfd0-0, 160.48.199.0/25 on vlan73 */
        let routes = parse_routes("Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\np2p-wfd0-0\t002BA8C0\t00000000\t0001\t0\t0\t0\t00FFFFFF\t0\t0\t0\nvlan73\t00C730A0\t00000000\t0001\t0\t0\t0\t80FFFFFF\t0\t0\t0\neth0\t00000000\t0102A8C0\t0003\t0\t0\t0\t00000000\t0\t0\t0\n");
        assert_eq!(routes.len(), 2);
        let inet6 = parse_if_inet6("fe80000000000000021122fffe334455 0c 40 20 80 p2p-wfd0-0\n00000000000000000000000000000001 01 80 10 80       lo\n").unwrap();
        assert_eq!(parse_if_inet6("fe80 0c\n").unwrap_err(), "line 1 is not an address and interface");
        assert_eq!(iface_of("é000000000000000000000000000000Ä", &routes, &inet6), None);
        assert_eq!(iface_of("012BA8C0", &routes, &inet6).as_deref(), Some("p2p-wfd0-0"));
        assert_eq!(iface_of("0100007F", &routes, &inet6), None);
        /* fe80::211:22ff:fe33:4455 as tcp6 prints it */
        assert_eq!(iface_of("000080FE00000000FF221102554433FE", &routes, &inet6).as_deref(), Some("p2p-wfd0-0"));
        assert_eq!(iface_of("0000000000000000FFFF0000012BA8C0", &routes, &inet6).as_deref(), Some("p2p-wfd0-0"));
        let tcp = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n   0: 012BA8C0:1B58 022BA8C0:C350 01 00000000:00000000 00:00000000 00000000 13002        0 1 1\n   1: 012BA8C0:1B59 00000000:0000 0A 00000000:00000000 00:00000000 00000000 13002        0 2 1\n   2: 012BA8C0:1B5A 022BA8C0:C351 01 00000000:00000000 00:00000000 00000000  1000        0 3 1\n";
        let mut by = BTreeMap::new();
        session_sockets(tcp, true, 13002, &routes, &inet6, &mut by);
        assert_eq!(by.get("p2p-wfd0-0"), Some(&1));
        let udp = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode ref pointer drops\n 1: 012BA8C0:1B60 022BA8C0:1B61 01 00000000:00000000 00:00000000 00000000 13002 0 4 2 0 0\n 2: 00000000:1B62 00000000:0000 07 00000000:00000000 00:00000000 00000000 13002 0 5 2 0 0\n";
        session_sockets(udp, false, 13002, &routes, &inet6, &mut by);
        assert_eq!(by.get("p2p-wfd0-0"), Some(&2));
    }

    /// a /proc, /sys and run folders to sample
    struct Tree(String);
    impl Tree {
        fn new(name: &str) -> Tree {
            let d = std::env::temp_dir().join(format!("woc-sampler-{}-{}", name, std::process::id()));
            let _ = fs::remove_dir_all(&d);
            fs::create_dir_all(&d).unwrap();
            Tree(d.to_string_lossy().into_owned())
        }
        fn put(&self, p: &str, text: &str) {
            let f = join(&self.0, p);
            fs::create_dir_all(dirname(&f)).unwrap();
            fs::write(&f, text).unwrap();
        }
        /// put, written at ms past the epoch
        fn put_at(&self, p: &str, text: &str, ms: u64) {
            self.put(p, text);
            let f = fs::File::options().write(true).open(join(&self.0, p)).unwrap();
            f.set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_millis(ms)).unwrap();
        }
        fn roots(&self) -> Roots {
            Roots {
                proc_: join(&self.0, "proc"),
                sys: join(&self.0, "sys"),
                render: join(&self.0, "render"),
                cluster_render: join(&self.0, "cr"),
                wifi: join(&self.0, "wifi-band.json"),
            }
        }
        fn thread(&self, pid: &str, tid: &str, comm: &str, (policy, prio): (u64, u64), (run, wait): (u64, u64)) {
            self.put(&format!("proc/{}/task/{}/stat", pid, tid), &stat_line(tid, comm, (1, 1), 0, 500, (prio, policy)));
            self.put(&format!("proc/{}/task/{}/schedstat", pid, tid), &format!("{} {} 3\n", run, wait));
        }
    }
    impl Drop for Tree {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn a_second_of_samples() {
        let t = Tree::new("second");
        t.put("proc/2725/stat", &stat_line("2725", "carplay", (10, 5), 0, 500, (0, 0)));
        t.put("proc/2725/status", "Name:\tcarplay\nUid:\t13002\t13002\t13002\t13002\n");
        t.thread("2725", "2725", "carplay", (0, 0), (1_000_000, 0));
        t.thread("2725", "2731", "AudioRx", (1, 50), (5_000_000, 100_000));
        t.put("proc/300/stat", &stat_line("300", "node", (1, 1), 0, 77, (0, 0)));
        t.put("proc/300/cmdline", "/usr/bin/node\0/var/opt/waze-on-cluster/current/patchd.js\0--dlt-capture\0");
        t.thread("300", "300", "node", (0, 0), (0, 0));
        t.put("proc/301/stat", &stat_line("301", "node", (1, 1), 0, 78, (0, 0)));
        t.put("proc/301/cmdline", "/usr/bin/node\0/opt/other.js\0");
        t.put("proc/net/dev", "h\nh\np2p-wfd0-0: 1000 1 0 0 0 0 0 0 500 1 0 0 0 0 0 0\n");
        t.put("proc/net/route", "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\np2p-wfd0-0\t002BA8C0\t00000000\t0001\t0\t0\t0\t00FFFFFF\n");
        t.put("proc/net/tcp", "h\n 0: 012BA8C0:1B58 022BA8C0:C350 01 00000000:00000000 00:00000000 00000000 13002 0 1 1\n");
        t.put("proc/net/tcp6", "h\n");
        t.put("proc/net/udp", "h\n");
        t.put("proc/net/udp6", "h\n");
        t.put("sys/class/net/p2p-wfd0-0/operstate", "up\n");
        t.put("sys/class/net/p2p-wfd0-0/carrier_changes", "2\n");
        t.put_at("render/probe.txt", "rtp: packets=100 nals=50 aus=30 lost=0 dropped=0 bad=0\ncounters: bytes=100000 largest_frame=0 wait_ms=0\npictures: cluster=30 hud=0\n", 1000);
        t.put("render/status.json", "{\"state\":\"shown\",\"target\":\"panel\",\"hosted\":1,\"cluster\":1,\"hud\":0,\"hud_state\":\"off\",\"upload_cap_kb_per_s\":2000,\"reason\":\"\"}\n");
        let mut s = Sampler::new(t.roots());
        let first = s.tick(0.0, 1796937325000.0);
        let text = first.join("\n");
        assert!(first.iter().all(|l| l.contains(" # ")), "{}", text);
        assert!(text.contains("# proc carplay/2725 found") && text.contains("# proc patchd/300 found") && !text.contains("/301"), "{}", text);
        assert!(text.contains("# thread carplay/2725 2731 AudioRx FIFO/50") && text.contains("# thread carplay/2725 2725 carplay OTHER nice 0"), "{}", text);
        assert!(text.contains("# session carplay: p2p-wfd0-0 (1 sockets)") && text.contains("# session aapd: none"), "{}", text);
        assert!(text.contains("# net p2p-wfd0-0 appears") && text.contains("# net p2p-wfd0-0 up, carrier changes 2"), "{}", text);
        assert!(text.contains("# map shown on panel (hosted 1), cluster 1, hud 0 (off), upload cap 2000 KB/s: "), "{}", text);
        assert!(text.contains("# cluster-render counters.txt: ENOENT: no such file or directory, open '") && text.contains("# CarPlay Wi-Fi band: ENOENT"), "{}", text);

        t.thread("2725", "2731", "AudioRx", (1, 50), (9_000_000, 600_000));
        t.put("proc/net/dev", "h\nh\np2p-wfd0-0: 6000 9 1 0 0 0 0 0 900 4 0 0 0 0 0 0\n");
        t.put_at("render/probe.txt", "rtp: packets=240 nals=90 aus=60 lost=2 dropped=1 bad=0\ncounters: bytes=300000 largest_frame=14234 wait_ms=3\npictures: cluster=60 hud=0\n", 2003);
        t.put("cr/counters.txt", "upload: bytes=5000 frames=10 holds=0\n");
        let second = s.tick(1003.0, 1796937326003.0);
        assert_eq!(s.open, 3, "the schedstat files kept open");
        let line = second.last().unwrap();
        assert!(!line.contains("  "), "{}", line);
        assert!(line.starts_with("2026-12-10T21:15:26.003Z dt=1003 took="), "{}", line);
        assert!(line.contains(" rtp=200000/140/30 max=14234 wait=3 lost=2 bad=0 drop=1 pic=30/0 over=1003 "), "{}", line);
        assert!(line.contains(" net=p2p-wfd0-0:5000/400:e1/0:d0/0 "), "{}", line);
        assert!(line.contains(" cpu=carplay/2725:4.0/0.5[2731:4.0/0.5] patchd/300:0.0/0.0 aapd/-"), "{}", line);
        assert_eq!((ms(0), ms(99), ms(1250), ms(142_080)), ("0.0".into(), "0.0".into(), "1.2".into(), "142.0".into()));
        assert!(!line.contains("up="), "the first counters only start the count: {}", line);
        assert!(second.iter().any(|l| l.ends_with("# cluster-render counters.txt: readable again")), "{:?}", second);

        /* a second without the render's write, then two of its seconds read
         * at once: their span says so */
        let quiet = s.tick(2004.0, 1796937327004.0);
        assert!(!quiet.last().unwrap().contains("rtp="), "{:?}", quiet);
        t.put_at("render/probe.txt", "rtp: packets=300 nals=90 aus=120 lost=2 dropped=1 bad=0\ncounters: bytes=400000 largest_frame=9000 wait_ms=1\npictures: cluster=120 hud=0\n", 4009);
        /* the enumeration's tick reads the threads once: their CPU shows */
        t.thread("300", "300", "node", (0, 0), (3_000_000, 0));
        let enum_tick = s.tick(10010.0, 1796937335010.0);
        let line = enum_tick.last().unwrap();
        assert!(line.contains(" rtp=100000/60/60 max=9000 wait=1 lost=0 bad=0 drop=0 pic=60/0 over=2006 "), "{}", line);
        assert!(line.contains(" patchd/300:3.0/0.0[300:3.0/0.0]"), "{}", line);

        /* threads that end while their schedstat is open close it */
        GONE.with(|g| g.set(true));
        s.tick(10500.0, 1796937335500.0);
        GONE.with(|g| g.set(false));
        assert_eq!(s.open, 0, "every schedstat of a thread gone closed and counted");
        s.tick(10800.0, 1796937335800.0);
        assert_eq!(s.open, 3);

        /* unreadable sources: each said with its exact reason */
        fs::remove_file(join(&t.0, "sys/class/net/p2p-wfd0-0/carrier_changes")).unwrap();
        t.put("render/status.json", "{\"state\":");
        t.put("cr/counters.txt", "upload ok\n");
        let root = unsafe { libc::geteuid() } == 0;
        let task = join(&t.0, "proc/300/task");
        if !root {
            fs::set_permissions(&task, std::os::unix::fs::PermissionsExt::from_mode(0o000)).unwrap();
        }
        let bad = s.tick(10900.0, 1796937335900.0);
        if !root {
            fs::set_permissions(&task, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
            assert!(bad.iter().any(|l| l.contains("# threads of patchd/300: EACCES: permission denied, scandir '")), "{:?}", bad);
            assert!(bad.last().unwrap().contains(" patchd/300:? "), "{:?}", bad);
            assert!(!bad.iter().any(|l| l.contains("patchd/300 gone")), "{:?}", bad);
        }
        assert!(bad.iter().any(|l| l.contains("# carrier changes of p2p-wfd0-0: ENOENT: no such file or directory, open '")), "{:?}", bad);
        assert!(bad.iter().any(|l| l.contains("# render status.json content: ") && l.ends_with("status.json: not JSON")), "{:?}", bad);
        assert!(!bad.iter().any(|l| l.contains("readable again")), "the file was readable all along: {:?}", bad);
        assert!(bad.iter().any(|l| l.contains("# cluster-render counters.txt content: ") && l.ends_with("counters.txt: no upload counts")), "{:?}", bad);

        /* carplay restarts; its schedstat unreadable on this kernel */
        fs::remove_dir_all(join(&t.0, "proc/2725")).unwrap();
        let third = s.tick(11004.0, 1796937336004.0);
        assert!(third.iter().any(|l| l.ends_with("# proc carplay/2725 gone")), "{:?}", third);
        assert_eq!(s.open, 1, "only patchd's thread's schedstat still open");
        assert!(third.last().unwrap().contains(" carplay/- aapd/-"), "{:?}", third);
        t.put("proc/2800/stat", &stat_line("2800", "carplay", (10, 5), 0, 900, (0, 0)));
        t.put("proc/2800/status", "Name:\tcarplay\nUid:\t13002\t13002\t13002\t13002\n");
        t.put("proc/2800/task/2800/stat", &stat_line("2800", "carplay", (10, 5), 0, 900, (0, 0)));
        t.put("proc/net/tcp", "h\n");
        t.put("proc/net/if_inet6", "fe80 0c\n");
        let fourth = s.tick(20020.0, 1796937345020.0);
        assert!(fourth.iter().any(|l| l.contains("# net/if_inet6: ") && l.ends_with("if_inet6: line 1 is not an address and interface")), "{:?}", fourth);
        assert!(fourth.iter().any(|l| l.ends_with("# proc carplay/2800 found")), "{:?}", fourth);
        assert!(fourth.iter().any(|l| l.contains("# schedstat of carplay: ENOENT: no such file or directory, open '") ), "{:?}", fourth);
        assert!(fourth.iter().any(|l| l.contains("# session carplay: no connection on an interface")), "{:?}", fourth);
    }
}
