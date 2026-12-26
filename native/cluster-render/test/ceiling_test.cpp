/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Robert Nisipeanu */
/* Remembered upload ceilings across drives (ceiling_memory.h) and
 * link diagnostics from synthetic TCP tables and upload traces (link_trace.h). */
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>

#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <sstream>
#include <string>

#include "../src/ceiling_memory.h"
#include "../src/governor.h"
#include "../src/link_probe.h"
#include "../src/link_trace.h"

#include <vector>
#include "test_ok.h"

using namespace crs;

static std::string dir;

static std::string slurp(const std::string &path)
{
    std::ifstream in(path);
    std::stringstream ss;
    ss << in.rdbuf();
    return ss.str();
}

static void put(const std::string &path, const std::string &text)
{
    std::ofstream(path) << text;
}

static bool exists(const std::string &path) { return access(path.c_str(), F_OK) == 0; }

/* The file calls, counted, and made to fail with fail_errno. */
static int opens, closes, writes, fail_errno;
static int count_open(const char *p, int f, mode_t m)
{
    if (fail_errno) {
        errno = fail_errno;
        return -1;
    }
    const int fd = ::open(p, f, m);
    if (fd >= 0)
        opens++;
    return fd;
}
static ssize_t count_write(int fd, const void *b, size_t n)
{
    writes++;
    return ::write(fd, b, n);
}
static int count_close(int fd)
{
    closes++;
    return ::close(fd);
}

static CeilingSettings settings(const std::string &name)
{
    CeilingSettings s;
    s.path = dir + "/" + name;
    s.firmware = "BMW MGU P18_23w44.2-1-3 mgu-high";
    s.max_kb = 5500;
    s.floor_kb = 2000;
    s.step_kb = 500;
    return s;
}

static const int64_t kMin = 60000;

/* One run: the memory read, minutes shown, and a removal the governor
 * counted at removal_kb (0: none) after removal_after minutes. Returns the
 * run's start ceiling. */
static uint64_t run(const CeilingSettings &s, int minutes, uint64_t removal_kb = 0, int removal_after = 0)
{
    CeilingMemory m(s);
    const uint64_t start = m.start_kb();
    for (int i = 0; i < minutes; i++)
        m.update(kMin, removal_kb && i >= removal_after ? removal_kb : 0);
    return start;
}

static void nothing_without_removal()
{
    const CeilingSettings s = settings("none");
    writes = 0;
    for (int i = 0; i < 5; i++)
        run(s, 30);
    ok("runs with no removal: 5500 every time, no file, nothing written",
       run(s, 0) == 5500 && !exists(s.path) && writes == 0);
}

static void remembered()
{
    const CeilingSettings s = settings("remembered");
    const uint64_t first = run(s, 15, 5500, 5);
    CeilingRecord r;
    const bool parsed = parse_ceiling(slurp(s.path), &r);
    ok("a removal at 5500: remembered 5000, its firmware with it",
       first == 5500 && parsed && r.ceiling_kb == 5000 && r.clean == 0 && r.firmware == s.firmware);
    ok("the next run starts at 5000", run(s, 0) == 5000);
    run(s, 3, 5000);
    ok("a removal at 5000 in it: 4500", run(s, 0) == 4500);
    run(s, 3, 4000);
    ok("a removal at 4000 (or below) lowers it too: 3500", run(s, 0) == 3500);
    run(s, 3, 4000);
    ok("a removal above the remembered ceiling never raises it", run(s, 0) == 3500);
    for (int i = 0; i < 4; i++)
        run(s, 3, 2000);
    ok("never below the floor: a removal at 2000 keeps 2000", run(s, 0) == 2000);

    /* The governor starting at the remembered ceiling. */
    CeilingMemory m(settings("remembered"));
    GovernorConfig gc;
    gc.start_bps = m.start_kb() * 1024;
    Governor g(gc);
    ok("the governor starts at it, its ceiling it, the configured one 5500",
       g.cap() == 2000 * 1024 && g.ceiling() == 2000 * 1024 && g.max() == 5500 * 1024 &&
           g.reason() == "remembered ceiling");
}

static void probing()
{
    const CeilingSettings s = settings("probe");
    run(s, 20, 5500, 0);
    run(s, 9);
    CeilingRecord r;
    parse_ceiling(slurp(s.path), &r);
    ok("a run with 9 min shown is not clean", r.ceiling_kb == 5000 && r.clean == 0);
    writes = 0;
    run(s, 10);
    run(s, 12);
    parse_ceiling(slurp(s.path), &r);
    const bool two = r.clean == 2 && writes == 2;
    ok("10 min shown and no removal: a clean run, one write each", two);
    ok("after 2 clean runs no probe yet", run(s, 10) == 5000);   /* the third */
    parse_ceiling(slurp(s.path), &r);
    ok("3 of 3", r.clean == 3);
    ok("the fourth run probes one step up: 5500", run(s, 5) == 5500);
    parse_ceiling(slurp(s.path), &r);
    ok("too short to tell: nothing changes, the next probes again", r.ceiling_kb == 5000 && r.clean == 3);
    ok("probing again", run(s, 20, 5500, 6) == 5500);
    parse_ceiling(slurp(s.path), &r);
    ok("removed at the probe: 5000 stays, the count starts over", r.ceiling_kb == 5000 && r.clean == 0);
    for (int i = 0; i < 3; i++)
        run(s, 11);
    ok("three clean runs later the probe again", run(s, 15) == 5500);
    ok("clean at 5500, which is upload_kb_per_s: the file goes, 5500 from now on",
       !exists(s.path) && run(s, 0) == 5500);

    const CeilingSettings t = settings("probe-low");
    run(t, 5, 3000);
    for (int i = 0; i < 3; i++)
        run(t, 10);
    const uint64_t probe = run(t, 10);
    parse_ceiling(slurp(t.path), &r);
    ok("from 2500: probe 3000, clean: remembered 3000, count 0", probe == 3000 && r.ceiling_kb == 3000 && r.clean == 0);

    CeilingSettings u = settings("probe-cap");
    put(u.path, "ceiling_kb 5300\nclean_runs 3\n");
    ok("a probe never goes above upload_kb_per_s", run(u, 0) == 5500);
    u.max_kb = 4000;
    ok("a remembered ceiling above upload_kb_per_s: upload_kb_per_s", run(u, 0) == 4000);
    put(u.path, "ceiling_kb 1000\nclean_runs 0\n");
    ok("one below the floor: the floor", run(u, 0) == 2000);
}

static void reset()
{
    CeilingSettings s = settings("reset");
    run(s, 5, 5500);
    CeilingSettings fw = s;
    fw.firmware = "BMW MGU P18_24w10.1-1-1 mgu-high";
    ok("another firmware drops it: 5500, the file gone", run(fw, 0) == 5500 && !exists(s.path));
    run(s, 5, 5500);
    CeilingSettings unknown = s;
    unknown.firmware = "";
    ok("an unknown one keeps it", run(unknown, 0) == 5000);
    CeilingRecord r;
    parse_ceiling(slurp(s.path), &r);
    ok("and the file keeps the known one", r.firmware == s.firmware);
    put(s.path, "ceiling_kb 4000\nclean_runs 1\n");
    ok("a file without them (older) is kept", run(s, 0) == 4000);
}

static void malformed()
{
    const CeilingSettings s = settings("bad");
    const char *bad[] = {"", "garbage\n", "ceiling_kb \n", "ceiling_kb 0\n", "ceiling_kb 4x00\n", "ceiling_kb 99999999\n",
                         "ceiling_kb 4000\nclean_runs -1\n", "\x01\x02\xff"};
    bool all = true;
    for (const char *b : bad) {
        put(s.path, b);
        all = all && run(s, 0) == 5500;
    }
    ok("a malformed file: no remembered ceiling", all);
    put(s.path, "# a newer version's\nceiling_kb 4500\nclean_runs 7\nmargin_kb 300\nfirmware " + s.firmware +
                    "\nkombi_variant 7\n");
    ok("lines it does not know are skipped; clean runs past 3 are 3: a probe", run(s, 0) == 5000);
    unlink(s.path.c_str());
    ok("a missing file: 5500", run(s, 0) == 5500);
    CeilingRecord r;
    r.ceiling_kb = 3500;
    r.clean = 2;
    r.firmware = "a b";
    CeilingRecord back;
    ok("format and parse round-trip", parse_ceiling(format_ceiling(r), &back) && back.ceiling_kb == 3500 &&
                                          back.clean == 2 && back.firmware == "a b");
}

static void user_set()
{
    CeilingSettings s = settings("user");
    run(s, 5, 5500);
    const std::string before = slurp(s.path);
    s.user_set = true;
    s.max_kb = 5500;
    writes = 0;
    ok("upload_kb_per_s in local_conf: the ceiling, the remembered one not used", run(s, 20, 5500) == 5500);
    ok("and the file is left as it was", slurp(s.path) == before && writes == 0);
    CeilingMemory m(s);
    ok("the status says so", m.status_text().find("local_conf") != std::string::npos);
}

static void file_safety()
{
    const CeilingSettings s = settings("safe");
    opens = closes = 0;
    run(s, 5, 5500);
    run(s, 12);
    run(s, 3, 5000);
    ok("every descriptor opened is closed again", opens == 3 && closes == 3);
    ok("no temporary file left", !exists(s.path + ".tmp"));
    writes = 0;
    run(s, 3, 5000);
    ok("a removal that changes nothing writes nothing", writes == 0);
    fail_errno = EROFS;
    run(s, 3, 4500);
    ok("read-only: the write is lost, the run goes on", run(s, 0) == 4500);
    fail_errno = ENOSPC;
    run(s, 3, 4500);
    fail_errno = 0;
    ok("full: likewise; the next run reads what is there", run(s, 0) == 4500);
    const CeilingSettings missing = settings("no-such-dir/upload-ceiling");
    run(missing, 3, 5500);
    ok("a directory that is not there: nothing written, nothing breaks", run(missing, 0) == 5500);
    CeilingSettings off = settings("off");
    off.path = "";
    CeilingMemory m(off);
    m.update(kMin * 30, 5500);
    ok("no path: nothing remembered", m.start_kb() == 5500 && m.status_text().empty() && !exists(dir + "/off"));
}

static int64_t fake_now = 1000000;
static int64_t fake_wall() { return fake_now; }

/* A link loss waiting to be counted when the run ends (the head unit
 * restarted by hand): counted at the next start within 10 min, dropped
 * later or once the wait ends; with the clock behind it, decided once the
 * clock passes its time. */
static void lost_kept()
{
    CeilingRecord cr;
    CeilingSettings s = settings("lost");
    s.wall_s = fake_wall;
    {
        CeilingMemory m(s);
        m.lost(5500);
        ok("a link loss waiting: its file written", exists(s.path + ".lost"));
    }
    fake_now += 90;
    {
        CeilingMemory m(s);
        CeilingRecord r;
        ok("the next start 90 s later: counted at 5500, 5000 remembered, the file gone",
           m.start_kb() == 5000 && parse_ceiling(slurp(s.path), &r) && r.ceiling_kb == 5000 && r.clean == 0 &&
               !exists(s.path + ".lost"));
        m.lost(5000);
        m.lost(0);
        ok("a wait that ends: the file gone", !exists(s.path + ".lost"));
    }
    ok("so the next start keeps 5000", run(s, 0) == 5000);
    {
        CeilingMemory m(s);
        m.lost(5000);
    }
    fake_now += 11 * 60;
    ok("a link loss 11 min before the start: dropped", run(s, 0) == 5000 && !exists(s.path + ".lost"));
    {
        CeilingMemory m(s);
        m.lost(5000);
    }
    const int64_t at = fake_now;
    fake_now = at - 3 * 365 * 86400;   /* the clock not set yet after a restart */
    {
        CeilingMemory m(s);
        const bool waits = m.start_kb() == 5000 && exists(s.path + ".lost");
        m.update(kMin, 0);
        const bool still = exists(s.path + ".lost");
        fake_now = at + 120;
        m.update(kMin, 0);
        CeilingRecord r;
        ok("with the clock behind it: it waits, then counted once the clock passes it (2 min after)",
           waits && still && parse_ceiling(slurp(s.path), &r) && r.ceiling_kb == 4500 && r.clean == 0 &&
               !exists(s.path + ".lost"));
        for (int i = 0; i < 12; i++)
            m.update(kMin, 0);
    }
    ok("and that run is no clean run", run(s, 0) == 4500 && parse_ceiling(slurp(s.path), &cr) && cr.clean == 0);
    {
        CeilingMemory m(s);
        m.lost(4500);
    }
    fake_now -= 3 * 365 * 86400;
    {
        CeilingMemory m(s);
        fake_now += 3 * 365 * 86400 + 11 * 60;
        m.update(kMin, 0);
        ok("the clock set 11 min after it: dropped", !exists(s.path + ".lost") && run(s, 0) == 4500);
    }

    CeilingSettings p = settings("lost-probe");
    p.wall_s = fake_wall;
    put(p.path, "ceiling_kb 5000\nclean_runs 3\n");
    {
        CeilingMemory m(p);
        m.lost(5500);
    }
    fake_now += 60;
    CeilingRecord r;
    ok("a link loss at the probe: no probe next, 5000 kept, the count over",
       run(p, 0) == 5000 && parse_ceiling(slurp(p.path), &r) && r.ceiling_kb == 5000 && r.clean == 0);

    CeilingSettings u = settings("lost-user");
    u.user_set = true;
    {
        CeilingMemory m(u);
        m.lost(5500);
    }
    ok("upload_kb_per_s set: nothing written", !exists(u.path + ".lost"));

    CeilingSettings h = settings("lost-half");
    h.wall_s = fake_wall;
    put(h.path + ".lost", "level_kb 5500\n");
    const int64_t was = fake_now;
    fake_now = 300;   /* a time read as -1 would be within 10 min of this */
    ok("a .lost without its time: dropped, the file gone", run(h, 0) == 5500 && !exists(h.path + ".lost"));
    fake_now = was;
}

static void status()
{
    const CeilingSettings s = settings("status");
    {
        CeilingMemory m(s);
        ok("none remembered", m.status_text() == "upload ceiling: none remembered\n");
    }
    run(s, 5, 5500);
    {
        CeilingMemory m(s);
        ok("remembered", m.status_text() == "upload ceiling: 5000 KB/s remembered, 0 of 3 clean runs before a probe\n");
    }
    for (int i = 0; i < 3; i++)
        run(s, 10);
    CeilingMemory m(s);
    ok("probing", m.status_text() == "upload ceiling: probing 5500 KB/s this run, 5000 remembered\n");
}

static void readers()
{
    const std::string etc = dir + "/etc";
    mkdir(etc.c_str(), 0755);
    ok("no files: unknown firmware", firmware_id(etc).empty());
    put(etc + "/os-release", "NAME=x\nPRETTY_NAME=\"BMW MGU 23w44\"\n");
    ok("os-release's PRETTY_NAME", firmware_id(etc) == "BMW MGU 23w44");
    put(etc + "/os-release-id-dlt", "BMW MGU P18_23w44.2-1-3 mgu-high\nmore\n");
    ok("os-release-id-dlt's first line first", firmware_id(etc) == "BMW MGU P18_23w44.2-1-3 mgu-high");
}

static const char kTcp[] =
    "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n"
    "   0: 0100007F:1F90 0100007F:C350 01 00F00000:00000000 00:00000000 00000000  5000        0 1 1\n"
    "   1: 63C730A0:C001 61C730A0:7725 01 00042000:00000000 01:00000014 00000000  5000        0 2 1\n"
    "   2: 63C730A0:C002 60C730A0:7725 01 00001000:00000000 00:00000000 00000000  5000        0 3 1\n"
    "   3: 63C730A0:C003 60C730A0:7726 0A 00F00000:00000000 00:00000000 00000000  5000        0 4 1\n";
static const char kTcp6[] =
    "  sl  local_address                         remote_address                        st tx_queue rx_queue tr "
    "tm->when retrnsmt   uid  timeout inode\n"
    "   0: 00000000000000000000000001000000:1F90 00000000000000000000000001000000:C350 01 00F00000:00000000 00:0 0 0 0 1 1\n"
    "   1: 0000000000000000FFFF000063C730A0:C004 0000000000000000FFFF00000100007F:7725 01 00F00000:00000000 00:0 0 0 0 1 1\n"
    "   2: 0000000000000000FFFF000063C730A0:C005 0000000000000000FFFF000061C730A0:7727 01 00002000:00000000 00:0 0 0 0 1 1\n";

static void send_queue()
{
    std::string peer;
    ok("the deepest established, loopback and listening left out: 270336 to 160.48.199.97:30501",
       deepest_send_queue(kTcp, &peer) == 0x42000 && peer == "160.48.199.97:30501");
    ok("tcp6: v4-mapped loopback left out", deepest_send_queue(kTcp6, &peer) == 0x2000);
    ok("an empty or unreadable table: none", deepest_send_queue("", &peer) == -1);
}

/* A trace shaped like the car's before a removal at 5000 KB/s: writes at
 * the cap, 15-20 holds and 9-11 ms a second, a send queue of 170-415 KB. */
static void trace()
{
    LinkTrace t;
    for (int i = 0; i < 40; i++) {
        LinkTrace::Second s;
        s.kb = 4990 + (i % 3) * 10;
        s.holds = 15 + i % 6;
        s.flush_ms = 9 + i % 3;
        s.queue_kb = i == 38 ? 415 : 170 + i;
        s.peer = "160.48.199.97:30501";
        t.add(s);
    }
    const std::string r = t.recent_text();
    ok("on a removal: the last 30 s in one line, oldest first", r.find("upload: the 30 s before, oldest first: KB 5000 ") == 0 &&
                                                                     r.find("; budget holds ") != std::string::npos &&
                                                                     r.find("; offer to flush ms ") != std::string::npos);
    ok("the send queue and its deepest peer", r.find("; send queue KB 180 ") != std::string::npos &&
                                                  r.find(" 415 209 (deepest to 160.48.199.97:30501)") != std::string::npos);
    const std::string m = t.minute_text();
    ok("the minute's summary",
       m.find("upload: in the last 40 s: 4999 KB/s on average, 5010 at most in a second, ") == 0 &&
           m.find("send queue 415 KB at most (to 160.48.199.97:30501)") != std::string::npos);
    ok("then empty until something is written", t.minute_text().empty());
    LinkTrace::Second unread;
    unread.kb = 100;
    t.add(unread);
    ok("a queue not read says so", t.minute_text().find("send queue not read") != std::string::npos &&
                                       t.recent_text().find(" -") != std::string::npos);
}

/* The connection the writes go over, read from /proc/net/tcp, and in the
 * log. */
static void probe()
{
    const std::string head =
        "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
    /* 160.48.199.99:40001 to .96:32505, 300 KB waiting, retransmission timer, 2 timeouts in a row, cwnd 10 */
    const std::string kombi = "   0: 63C730A0:9C41 60C730A0:7EF9 01 0004B000:00000000 01:00000014 00000002  5000        0 "
                              "4242 2 0000000000000000 20 4 30 10 -1\n";
    const std::string ssh = "   1: 0F02000A:0016 0202000A:C6B6 01 00000100:00000000 00:00000000 00000000     0        0 "
                            "777 1 0000000000000000 20 4 30 10 -1\n";
    const std::string lo = "   2: 0100007F:E5A8 0100007F:1093 01 00100000:00000000 00:00000000 00000000     0        0 "
                           "555 1 0000000000000000 20 4 30 10 -1\n";
    const std::string listen = "   3: 00000000:1093 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        "
                               "0 556 1 0000000000000000 100 0 0 10 0\n";
    std::vector<TcpRow> rows;
    parse_tcp_rows(head + kombi + ssh + lo + listen, &rows);
    ok("/proc/net/tcp: the established, non-loopback rows with their queue, timer, timeouts and cwnd",
       rows.size() == 2 && rows[0].peer == "160.48.199.96:32505" && rows[0].queue == 300 * 1024 &&
           rows[0].timer == 1 && rows[0].timeouts == 2 && rows[0].cwnd == 10 && rows[1].peer == "10.0.2.2:50870");

    LinkProbe p;
    TcpRow out;
    const bool none = !p.take(rows, &out);
    p.second(5000 * 1024);
    const bool kombi_taken = p.take(rows, &out) && out.peer == "160.48.199.96:32505" && p.peer() == out.peer;
    ok("the connection whose queue held the most in a second of writes: none before, then that one",
       none && kombi_taken);
    LinkProbe q;
    q.take(rows, &out);
    q.second(10 * 1024);
    ok("a second with under 64 KB written: no connection taken", !q.take(rows, &out) && q.peer().empty());
    std::vector<TcpRow> gone;
    parse_tcp_rows(head + ssh, &gone);
    ok("the connection gone: none until another carries the writes", !p.take(gone, &out) && p.peer().empty());

    LinkProbe little;
    std::vector<TcpRow> only_ssh;
    parse_tcp_rows(head + ssh, &only_ssh);
    little.take(only_ssh, &out);
    little.second(5000 * 1024);
    ok("a connection whose queue held under 64 KB in the second: not taken", little.peer().empty());

    /* reads every 100 ms: how low the queue came, how long it stayed above 16 KB, window probe time */
    auto row = [&](uint64_t queue_kb, unsigned timer) {
        std::vector<TcpRow> v;
        parse_tcp_rows(head + kombi, &v);
        v[0].queue = queue_kb * 1024;
        v[0].timer = timer;
        return v;
    };
    LinkProbe d;
    d.take(row(300, 0), &out);
    d.second(5000 * 1024);
    LinkTrace::Second s1;
    int64_t at = 1000;
    for (uint64_t q : {300u, 200u, 8u, 250u, 250u})
        d.read(row(q, 0), at += 100, &s1);
    ok("a second's reads: lowest 8 KB, the longest above 16 KB 100 ms",
       s1.low_kb == 8 && s1.undrained_ms == 100 && s1.probe_ms == 0 && s1.timeouts == 2 && s1.cwnd == 10);
    LinkTrace::Second s2;
    d.read(row(250, 4), at += 150, &s2);
    d.read(row(250, 4), at += 150, &s2);
    ok("not drained carried into the next second; window probe time from the reads' spacing",
       s2.undrained_ms == 400 && s2.probe_ms == 300);
    LinkTrace::Second s3;
    d.read(row(250, 0), at += 60000, &s3);
    ok("after a pause in the reads: not drained counts from the first read again", s3.undrained_ms == 0 &&
                                                                                    s3.probe_ms == 0);

    LinkTrace::Second fine;
    fine.heartbeat_ms = 120;
    fine.timeouts = 0;
    fine.probe_ms = 300;
    LinkTrace::Second slow_reply = fine, timeout = fine, probing = fine, unread, silence = fine;
    slow_reply.heartbeat_ms = 500;
    silence.heartbeat_ms = 1800;   /* a 2.05 s silence: its oldest request went 250 ms after the last reply */
    timeout.timeouts = 1;
    probing.probe_ms = 500;
    ok("the link slow: a heartbeat reply of 500 ms (not one ending a silence), a retransmission timeout, 500 ms "
       "of window probes",
       link_slow(fine).empty() && link_slow(unread).empty() && link_slow(silence).empty() &&
           link_slow(slow_reply) == "a heartbeat reply took 500 ms" &&
           link_slow(timeout) == "a retransmission timeout on the writes' connection" &&
           link_slow(probing) == "window probes for 500 ms");

    ok("RetransSegs from /proc/net/snmp",
       retrans_segs("Ip: Forwarding DefaultTTL\nIp: 1 64\nTcp: RtoAlgorithm RtoMin OutSegs RetransSegs InErrs\n"
                    "Tcp: 1 200 90000 37 0\nUdp: InDatagrams\nUdp: 5\n") == 37 &&
           retrans_segs("Ip: 1\n") == -1);

    LinkTrace t;
    for (int i = 0; i < 3; i++) {
        LinkTrace::Second s;
        s.kb = 5000;
        s.queue_kb = 300;
        s.peer = "160.48.199.96:32505";
        if (i) {
            s.low_kb = 4 * i;
            s.undrained_ms = 100 * i;
            s.timeouts = i - 1;
            s.probe_ms = 0;
            s.cwnd = 10 + i;
            s.retrans = i - 1;
            s.heartbeat_ms = 3 + i;
        }
        t.add(s);
    }
    const std::string r = t.recent_text();
    ok("the connection in the 30 s line, a second not read as -",
       r.find("; queue low KB - 4 8; not drained ms - 100 200; timeouts - 0 1; window probe ms - 0 0; cwnd - 11 12; "
              "retransmitted - 0 1; heartbeat ms - 4 5") != std::string::npos);
    ok("and in the minute's summary",
       t.minute_text().find("; its queue not drained 200 ms at most, 1 timeouts in a row at most, window probes 0 ms; "
                            "1 segments retransmitted; heartbeat replies 5 ms at most") != std::string::npos);
}

static void governor_level()
{
    Governor g{GovernorConfig()};
    int64_t now = 1000000;
    g.activity(now);
    g.evidence(Evidence::LinkStall, now);
    g.evidence(Evidence::LinkStall, now);
    g.tick(now + 100);
    ok("a step down with no removal: no removal level", g.cap() == 5000 * 1024 && g.removal_level() == 0);
    now += 20000;
    g.activity(now);
    g.evidence(Evidence::Removal, now);
    g.tick(now + 100);
    ok("a removal at 5000: its level 5000", g.removal_level() == 5000 * 1024);
    GovernorConfig low;
    low.start_bps = 1000 * 1024;
    ok("a start below the floor starts at the floor", Governor(low).cap() == 2000 * 1024);
    GovernorConfig high;
    high.start_bps = 9000 * 1024;
    ok("one above upload_kb_per_s at upload_kb_per_s", Governor(high).cap() == 5500 * 1024 &&
                                                         Governor(high).reason() == "ceiling");
}

int main()
{
    char tmpl[] = "/tmp/ceiling_test.XXXXXX";
    if (!mkdtemp(tmpl))
        return 1;
    dir = tmpl;
    ceiling_file_calls.open_file = count_open;
    ceiling_file_calls.write_file = count_write;
    ceiling_file_calls.close_file = count_close;
    nothing_without_removal();
    remembered();
    probing();
    reset();
    malformed();
    user_set();
    file_safety();
    lost_kept();
    status();
    readers();
    send_queue();
    trace();
    probe();
    governor_level();
    std::string rm = "rm -rf " + dir;
    if (std::system(rm.c_str()) != 0)
        failures++;
    std::printf(failures ? "%d FAILED\n" : "all ok\n", failures);
    return failures ? 1 : 0;
}
