// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/* waze-on-cluster: decode the captured CarPlay 2nd-screen H.264 (the Waze/Maps
 * cluster map) and hand it to the shared cluster renderer (cluster-render),
 * which draws it in a cluster slot. The service runs from boot, so it decodes
 * from the stream's first keyframe; the map goes up with the first non-blank
 * picture and comes down when the stream ends, freezes or stays blank
 * (map_feed.h, freeze_watch.h). On the cluster the map goes on its map slot
 * (map_feeds.h). The control socket reports its status and log to the app.
 *
 *   waze-on-cluster [-c FILE] [-s key=value]...     serve the control socket
 *   waze-on-cluster [-c FILE] bench-pack I420_FILE  time the packed-motion packing
 *
 * The settings are the shipped configuration's (-c), any -s, the app's saved
 * ones (state_file, map_state_file) and the opt-in ones (features_file).
 *
 * The H.264 reaches this tool through the sink the carplay patch points at
 * (patch/carplay_patch.js --sink/--capture), after the patch advertises the 2nd
 * display and makes CarPlay self-start the stream (PATCH.md Edits 1 and 3). It
 * receives on the media bus (avb_stream, the AVB capture mode), a local UDP
 * socket (udp_port) and the FIFO. README.md.
 *
 * On iDrive 8 the cluster draws CarPlay's map itself; the service shows the
 * map on the HUD alone, from the same stream (id8_hud.h). */
#include <algorithm>
#include <cerrno>
#include <chrono>
#include <csignal>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <pwd.h>
#include <sys/signalfd.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>
#include <vector>

#include "alt_screen.h"
#include "card_choice.h"
#include "config.h"
#include "control.h"
#include "opt_in.h"
#include "picture_share.h"
#include "guide_setting.h"
#include "cluster_nav_view.h"
#include "guidance_link.h"
#include "turn_card_setting.h"
#include "head_unit.h"
#include "id8_hud.h"
#include "keyframe_ask.h"
#include "keys.h"
#include "layout_state.h"
#include "log.h"
#include "block_pack.h"
#include "map_feed.h"
#include "map_feeds.h"
#include "map_geometry.h"
#include "map_state.h"
#include "refused.h"
#include "video_producer.h"
#include "yuv_atlas.h"

using namespace cld;
using namespace woc;
using crk::atlas_height;
using crk::block_bytes;
using crk::pack_blocks;
using crk::texture_size_error;

/* component.json's version, given by the target build. */
#ifndef WOC_VERSION
#define WOC_VERSION ""
#endif

namespace {

/* The local conf earlier versions read, kept on the unit for a downgrade.
 * This version does not read it. */
const char kUnreadLocalConf[] = "/var/opt/waze-on-cluster/waze-on-cluster.local.conf";

/* turn_card_blocked: why the turn card gets no manoeuvres
 * (cluster_nav_view.h), "" when nothing keeps them away. */
std::string status_line(const FeedStatus &s, const TurnCardSetting &card, const char *turn_card_blocked)
{
    return "{\"ev\":\"status\",\"state\":" + json_escape(s.state) + ",\"target\":" + json_escape(s.target) +
           ",\"page\":" + json_escape(s.page) + ",\"reason\":" + json_escape(s.reason) +
           ",\"upload_cap_kb_per_s\":" + std::to_string(s.upload_cap_kb) +
           ",\"upload_reason\":" + json_escape(s.upload_reason) +
           ",\"hide_bmw_guidance\":" + (s.guide_hold ? "1" : "0") +
           ",\"guide_disabled\":" + (s.guide_disabled ? "1" : "0") +
           ",\"cluster\":" + (s.cluster ? "1" : "0") +
           ",\"hud\":" + (s.hud ? "1" : "0") + ",\"hud_state\":" + json_escape(s.hud_state) +
           ",\"hud_width_pct\":" + std::to_string(s.hud_width_pct) +
           (s.hud_standard_pct ? ",\"hud_standard_pct\":" + std::to_string(s.hud_standard_pct) : std::string()) +
           (s.hud_max_pct ? ",\"hud_max_pct\":" + std::to_string(s.hud_max_pct) : std::string()) +
           ",\"hud_x\":" + std::to_string(s.hud_offset_x) + ",\"hud_y\":" + std::to_string(s.hud_offset_y) +
           (s.hud_room_x >= 0 ? ",\"hud_room_x\":" + std::to_string(s.hud_room_x) + ",\"hud_room_y\":" + std::to_string(s.hud_room_y)
                              : std::string()) +
           ",\"hud_keep_shown\":" + (s.hud_keep_shown ? "1" : "0") +
           ",\"hud_hide_sport\":" + (s.hud_hide_sport ? "1" : "0") +
           (s.state == "native" ? std::string() : ",\"turn_card\":" + json_escape(card.name()) +
            ",\"turn_card_size_pct\":" + std::to_string(card.size_pct())) +
           (card.offers_phone() ? (card.phone() ? ",\"carplay_card\":1" : ",\"carplay_card\":0") : "") +
           /* only while a cluster setting keeps the card's manoeuvres away */
           (*turn_card_blocked ? ",\"turn_card_blocked\":" + json_escape(turn_card_blocked) : std::string()) +
           /* only while BMW's own route keeps the map away */
           (s.bmw_route ? ",\"bmw_route\":1" : "") +
           /* only while hosted: otherwise the line is as it always was */
           (s.hosted ? ",\"hosted\":1" : "") + "}";
}

class Server : public Control::Handler {
public:
    Server(MapFeeds *feeds, GuideSetting *guide, TurnCardSetting *card, bool id8) : feeds_(feeds), guide_(guide), id8_(id8), card_(card) {}
    void set_control(Control *c) { control_ = c; }
    /* The layout a test asks for (the layout command; empty: none). */
    const std::string &test_layout() const { return test_layout_; }

    /* cluster and hud turn the map on each off or on ("on"), hud also sizes
     * and places the HUD's; the map itself comes and goes with the stream.
     * guide is the app's switch for BMW's turn box (guide_setting.h).
     * drive is the car's driving mode as the app reads it: the HUD's map is
     * hidden in a Sport mode while hud_hide_sport is on (map_feeds.h). */
    void on_command(const std::map<std::string, std::string> &msg) override
    {
        const std::string &cmd = msg.at("cmd");
        auto hide = msg.find("hide");
        auto pct = msg.find("hud_width_pct");
        auto hx = msg.find("hud_x"), hy = msg.find("hud_y"), on = msg.find("on");
        auto keep = msg.find("hud_keep_shown");
        auto hide_sport = msg.find("hud_hide_sport"), sport = msg.find("sport");
        if (id8_ && cmd != "hud" && cmd != "cluster") return;
        if (cmd == "guide" && hide != msg.end() && guide_->set(hide->second)) {
            log_info("guide: BMW's turn box %s while the map shows", guide_->hide() ? "hidden" : "shown");
            feeds_->set_guide_hold(guide_->hide());
        } else if (cmd == "turn_card" && msg.count("mode") && card_->set(msg.at("mode"))) {
            log_info("turn card: %s", msg.at("mode").c_str());
            feeds_->set_turn_card(card_->mode() != TurnCardSetting::Off, card_->mode() == TurnCardSetting::Top);
        } else if (cmd == "turn_card_size" && msg.count("pct") && card_->set_size(msg.at("pct"), now_ms())) {
            feeds_->set_turn_card_size(card_->size_pct());
        } else if (cmd == "maneuver" && msg.count("kind")) {
            /* a manoeuvre for the turn card, the app's example: shown over
             * the navigation's until kind none comes, or for
             * CardChoice::kExampleMs at most (card_choice.h) */
            Maneuver m;
            if (!maneuver_kind(msg.at("kind"), &m.kind)) {
                log_warn("maneuver: unknown kind %s", msg.at("kind").c_str());
            } else {
                if (msg.count("distance"))
                    m.distance = msg.at("distance");
                if (msg.count("road"))
                    m.road = msg.at("road");
                if (msg.count("exit"))
                    m.exit_deg = (int)std::strtol(msg.at("exit").c_str(), nullptr, 10) % 360;
                choice_.set_example(m, now_ms(), msg.count("if_idle") && msg.at("if_idle") == "1");
                show_maneuver();
            }
        } else if (cmd == "layout") {
            /* a test's and diagnostics': the map's layout (layout_state.h)
             * over the host's, until the next layout command; an empty id
             * gives it back to the map's host */
            test_layout_ = msg.count("id") ? msg.at("id") : std::string();
            log_info("layouts: a test asks for %s", test_layout_.empty() ? "nothing" : test_layout_.c_str());
        } else if (cmd == "cluster" && on != msg.end() && (on->second == "0" || on->second == "1")) {
            if (!id8_)
                feeds_->set_cluster(on->second == "1");
            else if (on->second == "0")
                log_warn("cluster: iDrive 8's cluster draws the map itself; it stays on");
        } else if (cmd == "drive" && sport != msg.end() && (sport->second == "0" || sport->second == "1")) {
            const bool is_sport = sport->second == "1";
            if (is_sport != sport_)
                log_info("drive: the car is %s a Sport mode", is_sport ? "in" : "not in");
            sport_ = is_sport;
            feeds_->set_sport(is_sport, now_ms());
        } else if (cmd == "hud" && (on != msg.end() || pct != msg.end() || hx != msg.end() || hy != msg.end() ||
                                    keep != msg.end() || hide_sport != msg.end())) {
            if (on != msg.end()) {
                if (on->second == "0" || on->second == "1")
                    feeds_->set_hud(on->second == "1");
                else
                    log_warn("hud: on must be 0 or 1, not %s", on->second.c_str());
            }
            if (pct != msg.end()) {
                long v;
                if (parse_control_integer(pct->second, &v) && (v == 0 || (v >= 20 && v <= 100))) {
                    log_info("hud: map %ld%% wide", v);
                    feeds_->set_hud_width((unsigned)v);
                } else {
                    log_warn("hud: width %s out of range (0, or 20-100)", pct->second.c_str());
                }
            }
            /* and where it is: moved from the centre, in HUD pixels (-800..800 each; held inside the HUD) */
            if (hx != msg.end() || hy != msg.end()) {
                long x = feeds_->hud_offset_x(), y = feeds_->hud_offset_y();
                if ((hx == msg.end() || parse_control_integer(hx->second, &x)) &&
                    (hy == msg.end() || parse_control_integer(hy->second, &y)) &&
                    x >= -800 && x <= 800 && y >= -800 && y <= 800) {
                    log_info("hud: map moved %+ld,%+ld from the centre", x, y);
                    feeds_->set_hud_offset((int)x, (int)y);
                } else {
                    log_warn("hud: offsets must be integers from -800 to 800");
                }
            }
            /* and whether it stays shown over BMW's pop-ups */
            if (!id8_ && keep != msg.end()) {
                if (keep->second == "0" || keep->second == "1")
                    feeds_->set_hud_keep_shown(keep->second == "1");
                else
                    log_warn("hud: hud_keep_shown must be 0 or 1, not %s", keep->second.c_str());
            }
            /* and whether it is hidden while the car is in a Sport mode */
            if (hide_sport != msg.end()) {
                if (hide_sport->second == "0" || hide_sport->second == "1") {
                    log_info("hud: map %s in a Sport mode", hide_sport->second == "1" ? "hidden" : "shown");
                    feeds_->set_hud_hide_sport(hide_sport->second == "1");
                } else {
                    log_warn("hud: hud_hide_sport must be 0 or 1, not %s", hide_sport->second.c_str());
                }
            }
        } else {
            log_warn("control: unknown or malformed command %s", cmd.c_str());
        }
    }
    void on_owner_connected() override
    {
        log_seq_ = 0;
        last_.clear();
    }

    /* The navigation's next manoeuvre (guidance_link.h); none while it
     * does not guide. */
    void set_guided(const Maneuver &m)
    {
        choice_.set_guided(m);
        show_maneuver();
    }

    /* Each pass of the main loop, with whether the navigation guides: saves
     * a size due; the app's example ends once its time is up, whether or not
     * the app's own end came, and a slider's example once the navigation
     * guides. */
    void tick(int64_t now, bool guiding)
    {
        card_->tick(now);
        const bool yielded = choice_.set_guiding(guiding);
        if (choice_.expire(now) || yielded) {
            log_info("turn card: the app's example ends");
            show_maneuver();
        }
    }

    void report_logs()
    {
        if (control_->owner_fd() < 0)
            return;
        std::vector<std::string> lines;
        log_lines_since(&log_seq_, &lines);
        for (const std::string &l : lines)
            control_->send("{\"ev\":\"log\",\"line\":" + json_escape(l) + "}");
    }

    void report(const std::string &status)
    {
        if (control_->owner_fd() < 0)
            return;
        if (status != last_) {
            last_ = status;
            control_->send(status);
        }
        report_logs();
    }

private:
    /* The card shows the app's example while it lasts, the navigation's
     * manoeuvre otherwise (card_choice.h). */
    void show_maneuver() { feeds_->set_maneuver(choice_.shown()); }

    MapFeeds *feeds_;
    bool sport_ = false;   /* the driving mode as last told, for the log */
    GuideSetting *guide_;
    bool id8_;
    TurnCardSetting *card_;
    CardChoice choice_;
    Control *control_ = nullptr;
    std::string test_layout_;
    uint64_t log_seq_ = 0;
    std::string last_;
};

/* A file's modification time (CLOCK_REALTIME ns) as monotonic ms. */
int64_t monotonic_ms_of(int64_t mtime_ns)
{
    struct timespec rt;
    clock_gettime(CLOCK_REALTIME, &rt);
    const int64_t real_ms = (int64_t)rt.tv_sec * 1000 + rt.tv_nsec / 1000000;
    return now_ms() - (real_ms - mtime_ns / 1000000);
}

/* The map's layout (layout_state.h), for CarPlay's stream and Android
 * Auto's: carplay's and aapd's session tables and the catalogue read again
 * when they change, their view notices (aapd's by its sender, the user
 * aapd runs as), each one's select request, and what the decoder serves. */
class Layouts {
public:
    Layouts(uint32_t map_w, uint32_t map_h, const std::string &group, const SourceCrop &src_crop, bool id8)
        : p_{Projection("layouts", "carplay", kSessionFile, kLayoutRequest, map_w, map_h),
             Projection("aa layouts", "aapd", kAaSessionFile, kAaRequest, map_w, map_h)},
          src_crop_(src_crop)
    {
        std::string err;
        if (id8) return;
        if (!make_layout_dir(kLayoutDir, group, &err))
            log_warn("layouts: %s", err.c_str());
        fd_ = bind_view_socket(kViewSocket, group, &err);
        if (fd_ < 0)
            log_warn("layouts: the view notices' socket: %s; carplay declares no layouts", err.c_str());
        if (const passwd *pw = getpwnam(kAapdUser))
            aapd_uid_ = pw->pw_uid;
    }
    ~Layouts()
    {
        if (fd_ >= 0) {
            close(fd_);
            unlink(kViewSocket);
        }
    }
    int fd() const { return fd_; }

    /* Each view notice waiting on the socket, to the state of its sender's
     * projection; any other datagram (carplay's gate probe) ignored. */
    void read_notices()
    {
        char buf[128];
        union {
            cmsghdr h;
            char b[CMSG_SPACE(sizeof(ucred))];
        } c;
        for (;;) {
            iovec iov = {buf, sizeof buf};
            msghdr m;
            memset(&m, 0, sizeof m);
            m.msg_iov = &iov;
            m.msg_iovlen = 1;
            m.msg_control = c.b;
            m.msg_controllen = sizeof c.b;
            const ssize_t n = recvmsg(fd_, &m, MSG_DONTWAIT);
            if (n <= 0)
                break;
            const cmsghdr *h = CMSG_FIRSTHDR(&m);
            uid_t uid = (uid_t)-1;
            if (h && h->cmsg_level == SOL_SOCKET && h->cmsg_type == SCM_CREDENTIALS) {
                ucred cr;
                memcpy(&cr, CMSG_DATA(h), sizeof cr);
                uid = cr.uid;
            }
            /* no credentials, or no such user: carplay's */
            Projection &p = p_[aapd_uid_ != (uid_t)-1 && uid == aapd_uid_ ? kAa : kCarPlay];
            ViewNotice v;
            if (n < 5 || memcmp(buf, "view ", 5) != 0)
                continue;
            if (!parse_notice(buf, (size_t)n, &v)) {
                log_warn("%s: a view notice that is not \"view <w> <h> <x> <y> <ms>\": ignored", p.name);
                continue;
            }
            const char *why = p.state.notice(v);
            log_info("%s: view notice %ux%u+%u+%u at %lld ms%s%s", p.name, v.w, v.h, v.x, v.y, (long long)v.ms,
                     why ? ": ignored, " : "", why ? why : "");
        }
    }

    bool has_phone_layout() const { return p_[kCarPlay].state.has_phone_layout(); }

    void tick(int64_t now, const std::string &wanted, bool phone, VideoProducer *producer)
    {
        if (now - read_ms_ >= kReadMs) {
            read_ms_ = now;
            std::string text;
            for (int k = 0; k < kProjections; k++) {
                Projection &p = p_[k];
                /* read only when its stamp changed; taken only while the
                 * process that wrote it runs (carplay, aapd) */
                FileStamp ss = stamp_file(p.session_file);
                if (ss == p.session) {
                    if (p.writer && !runs_as(p.writer, p.who)) {
                        log_info("%s: %s (process %ld) that wrote %s has ended; no layouts", p.name, p.who, p.writer,
                                 p.session_file);
                        p.writer = 0;
                        p.state.set_session(LayoutSession(), -1);
                        log_info("%s", describe(k).c_str());
                    }
                    continue;
                }
                ss = stamp_file(p.session_file, &text);
                p.session = ss;
                LayoutSession s;
                const char *why = ss.exists ? parse_session(text, &s) : nullptr;
                if (why)
                    log_warn("%s: %s: %s; no layouts", p.name, p.session_file, why);
                const bool alive = !why && ss.exists && runs_as(s.pid, p.who);
                if (!why && ss.exists && !alive) {
                    log_warn("%s: %s: its writer (process %ld) is not a running %s; no layouts", p.name, p.session_file,
                             s.pid, p.who);
                    s = LayoutSession();
                }
                p.writer = alive ? s.pid : 0;
                /* Android Auto's stream of aapd's plan (its file says so)
                 * without areas: the map alone */
                if (k == kAa && !s.declared && alive)
                    s = aa_fallback_session(src_crop_);
                /* never later than now: the wall clock may have gone back
                 * since it was written (the time set after boot) */
                p.state.set_session(s, ss.exists ? std::min(monotonic_ms_of(ss.mtime_ns), now) : -1);
                log_info("%s", describe(k).c_str());
            }
            FileStamp cs = stamp_file(kCatalogueFile);
            if (cs != catalogue_)
                cs = stamp_file(kCatalogueFile, &text);
            if (cs != catalogue_) {
                catalogue_ = cs;
                std::vector<CatalogueLayout> c;
                const char *why = cs.exists ? parse_catalogue(text, &c) : nullptr;
                if (why)
                    log_warn("layouts: %s: %s; the built-in layouts only", kCatalogueFile, why);
                for (Projection &p : p_)
                    p.state.set_catalogue(c);
            }
        }
        for (int k = 0; k < kProjections; k++) {
            Projection &p = p_[k];
            p.state.set_desired(k == kCarPlay && phone && wanted.empty() ? kPhoneLayout : wanted);
            std::string text, err;
            if (p.state.request(now, &text)) {
                if (write_request(p.request_file, text, &err))
                    log_info("%s: asked %s for %s", p.name, p.who, text.substr(0, text.size() - 1).c_str());
                else
                    log_warn("%s: the select request could not be written: %s", p.name, err.c_str());
            }
            const LayoutServe &s = p.state.serve();
            if (s.n != p.served) {
                p.served = s.n;
                producer->set_layout(s, k);
                log_info("%s", describe(k).c_str());
            }
        }
    }

    /* The diagnostics' lines. */
    std::string report(const VideoProducer &producer) const
    {
        const std::string sw = producer.layout_switch();
        return describe(kCarPlay) + "\n" + describe(kAa) + (sw.empty() ? std::string() : "; last switch: " + sw) + "\n";
    }

private:
    static const int64_t kReadMs = 250;
    /* the producer's layout streams */
    static const int kCarPlay = 0, kAa = 1, kProjections = 2;
    struct Projection {
        Projection(const char *n, const char *w, const char *sf, const char *rf, uint32_t map_w, uint32_t map_h)
            : name(n), who(w), session_file(sf), request_file(rf), state(map_w, map_h)
        {
        }
        const char *name, *who, *session_file, *request_file;
        LayoutState state;
        FileStamp session;
        long writer = 0;   /* the process of the session taken */
        uint64_t served = 0;
    };
    std::string describe(int k) const
    {
        std::string d = p_[k].state.describe();
        return k == kAa ? "aa " + d : d;
    }
    Projection p_[kProjections];
    SourceCrop src_crop_;
    uid_t aapd_uid_ = (uid_t)-1;
    int fd_ = -1;
    int64_t read_ms_ = -kReadMs;
    FileStamp catalogue_;
};

int serve(Config cfg)
{
    if (cfg.has("log_file"))
        log_to_file(cfg.str("log_file"), log_file_cap(cfg.num("log_file_kb")), "waze-on-cluster", WOC_VERSION);
    if (access(kUnreadLocalConf, F_OK) == 0)
        log_info("%s is not read: the shipped settings, the app's and the opt-in ones apply", kUnreadLocalConf);
    load_map_state(&cfg, cfg.str("map_state_file"));
    load_features(&cfg, cfg.str("features_file"));
    VideoConfig vc;
    vc.fifo_path = cfg.str("fifo_path");
    vc.carplay_group = cfg.str("carplay_group");
    vc.udp_port = (uint16_t)cfg.num("udp_port");
    vc.avb_stream = cfg.str("avb_stream");
    vc.drm_device = cfg.str("drm_device");
    const bool id8 = head_unit_generation() == 8;
    const std::string tex_key = id8 ? "id8_tex_size" : "tex_size";
    if (!cfg.size(tex_key.c_str(), &vc.tex_width, &vc.tex_height)) {
        log_error("%s must be WxH", tex_key.c_str());
        return 1;
    }
    if (const char *e = texture_size_error(vc.tex_width, vc.tex_height)) {
        log_error("%s %ux%u: %s", tex_key.c_str(), vc.tex_width, vc.tex_height, e);
        return 1;
    }
    if (id8)
        log_info("iDrive 8: the cluster draws CarPlay's map itself; the HUD map from %s, its pictures scaled to %ux%u",
                 vc.avb_stream.c_str(), vc.tex_width, vc.tex_height);
    else if (const char *why = parse_source_crop(cfg.str("src_crop"), &vc.src_crop))
        log_warn("src_crop = %s is ignored: %s; the whole picture is the map", cfg.str("src_crop").c_str(), why);
    struct Range { const char *key; long lo, hi; } ranges[] = {
        {"dirty_threshold", 0, 64}, {"dirty_settle_ms", 0, 3600000}, {"tex_level_bits", 0, 3},
        {"target_fps", 0, 60},      {"picture_fps", 0, 60},          {"pan_blocks", 0, 1},
        {"stall_ms", 1000, 600000},
        {"cluster", 0, 1},          {"hud", 0, 1},                   {"hud_fps", 1, 30},
        {"hud_width_pct", 0, 100},  {"hud_offset_x", -800, 800},     {"hud_offset_y", -800, 800},
        {"hud_scale_down", 0, 1},   {"hud_round_corners", 0, 1},     {"hud_black_background", 0, 1},
        {"hud_keep_shown", 0, 1},   {"hud_hide_sport", 0, 1},
        {"freeze_ms", 0, 600000},   {"freeze_min_fps", 1, 60},       {"alt_screen_port", 0, 65535},
        {"idle_ms", 1000, 600000},  {"blank_ms", 1000, 600000},
        {"alt_screen_uid", 0, 4294967294L}, {"gpu_copy", 0, 1},   {"hosted_vpp_scale", 0, 1},
        {"always_packed", 0, 1},     {"map_updates", 0, 1}};
    for (const Range &r : ranges)
        if (cfg.num(r.key) < r.lo || cfg.num(r.key) > r.hi) {
            log_error("%s must be from %ld to %ld", r.key, r.lo, r.hi);
            return 1;
        }
    vc.tex_level_bits = (uint32_t)cfg.num("tex_level_bits");
    vc.gpu_copy = cfg.num("gpu_copy") == 1;
    vc.stall_ms = (int)cfg.num("stall_ms");
    vc.picture_fps = (unsigned)cfg.num("picture_fps");
    if (vc.picture_fps) {
        /* At least as many pictures as the cluster, the HUD (the app turns it
         * on at run time) and the freeze watch take. */
        const struct { const char *key; unsigned fps; } floors[] = {
            {"target_fps", (unsigned)cfg.num("target_fps")},
            {"hud_fps", (unsigned)cfg.num("hud_fps")},
            {"freeze_min_fps", cfg.num("freeze_ms") ? (unsigned)cfg.num("freeze_min_fps") : 0u}};
        for (const auto &f : floors)
            if (vc.picture_fps < f.fps) {
                log_warn("picture_fps %u is below %s %u: %u instead", vc.picture_fps, f.key, f.fps, f.fps);
                vc.picture_fps = f.fps;
            }
        log_info("waze: pictures at most %u a second (picture_fps); the frames between are decoded without one", vc.picture_fps);
    }
    /* While another app's layer holds the map's rate (others_fps), the
     * pictures follow it, never below what the HUD and the freeze watch
     * take (picture_rate). */
    const unsigned target_fps = (unsigned)cfg.num("target_fps");
    const unsigned picture_floor = std::max((unsigned)cfg.num("hud_fps"),
                                            cfg.num("freeze_ms") ? (unsigned)cfg.num("freeze_min_fps") : 0u);
    unsigned fps_cap = 0;
    vc.freeze.ms = (unsigned)cfg.num("freeze_ms");
    vc.freeze.min_fps = (unsigned)cfg.num("freeze_min_fps");
    vc.freeze.blank_ms = (unsigned)cfg.num("blank_ms");

    FeedConfig fc;
    fc.socket = cfg.str("render_socket");
    if (const char *why = parse_map_rect(cfg.str("map_rect"), &fc.rect))
        log_warn("map_rect = %s is ignored: %s; the map area instead", cfg.str("map_rect").c_str(), why);
    fc.hud_width_pct = (unsigned)cfg.num("hud_width_pct");
    if (fc.hud_width_pct && fc.hud_width_pct < 20) {
        log_warn("hud_width_pct %u: 0 or 20-100; the default box instead", fc.hud_width_pct);
        fc.hud_width_pct = 0;
    }
    fc.hud_offset_x = (int)cfg.num("hud_offset_x");
    fc.hud_offset_y = (int)cfg.num("hud_offset_y");
    fc.hud_keep_shown = !id8 && cfg.num("hud_keep_shown") != 0;
    fc.scale_down = cfg.num("hud_scale_down") != 0;
    fc.hud_round_corners = cfg.num("hud_round_corners") != 0;
    fc.hud_black_background = cfg.num("hud_black_background") != 0;
    fc.vpp_scale = cfg.num("hosted_vpp_scale") == 1;
    if (fc.vpp_scale)
        log_info("hosted_vpp_scale: a host's part of the map is cropped and scaled by VPP, on the GPU");
    fc.always_packed = cfg.num("always_packed") == 1;
    if (fc.always_packed)
        log_info("always_packed: every update of the cluster map as packed 4x4 blocks");
    fc.scaled_level_bits = vc.tex_level_bits;
    fc.video.w = vc.tex_width;
    fc.video.h = vc.tex_height;
    fc.video.fps = (unsigned)cfg.num("target_fps");
    fc.video.level_bits = 0;   /* rounded in the decoder's packing (video_producer.h) */
    fc.video.dirty_threshold = (unsigned)cfg.num("dirty_threshold");
    fc.video.settle_ms = (unsigned)cfg.num("dirty_settle_ms");
    fc.video.map_updates = cfg.num("map_updates") == 1;
    fc.video.pan_blocks = cfg.num("pan_blocks") == 1 && vc.tex_height % 4 == 0;
    /* The layer's visibility follows the stream (set_stream); the renderer's
     * stall takes it down if the stream's connection outlives its frames. */
    fc.video.stall_ms = (unsigned)cfg.num("idle_ms");

    sigset_t sigs;
    sigemptyset(&sigs);
    sigaddset(&sigs, SIGINT);
    sigaddset(&sigs, SIGTERM);
    pthread_sigmask(SIG_BLOCK, &sigs, nullptr);
    int sig_fd = signalfd(-1, &sigs, SFD_CLOEXEC);
    if (sig_fd < 0) { log_error("signalfd: %s", strerror(errno)); return 1; }

    GuideSetting guide(cfg.str("hide_bmw_guidance"), cfg.str("state_file"));
    fc.guide_hold = !id8 && guide.hide();
    if (id8) {
        vc.fifo_path.clear();
        vc.udp_port = 0;
    }

    std::string err;
    VideoProducer producer(vc);
    if (id8) {
        LayoutServe mid;
        mid.id = "ic_box_mid";
        mid.crop = mid_hud();
        producer.set_layout(mid);
    }
    MapFeeds feed(fc, !id8 && cfg.num("cluster") == 1, cfg.num("hud") == 1, (unsigned)cfg.num("hud_fps"));
    feed.set_hud_hide_sport(cfg.num("hud_hide_sport") == 1);
    TurnCardSetting card(cfg.str("turn_card"), cfg.str("turn_card_state_file"));
    if (!id8) {
        feed.set_turn_card_size(card.size_pct());
        feed.set_turn_card(card.mode() != TurnCardSetting::Off, card.mode() == TurnCardSetting::Top);
    }
    Server server(&feed, &guide, &card, id8);
    Control control(&server);
    server.set_control(&control);
    if (!control.listen(cfg.str("socket_path"), (unsigned)std::strtoul(cfg.str("socket_mode").c_str(), nullptr, 8),
                        cfg.str("socket_group"), &err)) {
        log_error("%s", err.c_str());
        return 1;
    }
    /* The navigation's guidance and manoeuvres (the loop starts it; after
     * the signal mask: vsomeip's threads leave SIGINT and SIGTERM to
     * sig_fd). */
    GuidanceLink guidance;
    guidance.set_hook_socket(cfg.str("guidance_socket"));
    bool guided = false, guidance_tried = cfg.num("guidance") != 1;
    if (guidance_tried)
        log_info("guidance: off; the turn card shows the app's example only, and the map stays over BMW's route");

    PictureShare share("/run/waze-on-cluster/pictures", "tm_oap_app");
    if (!share.listen(&err))
        log_warn("pictures: not shared: %s", err.c_str());

    std::vector<uint8_t> frame;
    StatusLog status_log;
    int64_t last_status_write = -1;
    int64_t last_status_report = -1;
    uint32_t errs_logged = 0;
    int64_t errs_logged_ms = -60000;
    const AltScreen alt((uint16_t)cfg.num("alt_screen_port"), (uint32_t)cfg.num("alt_screen_uid"));
    StreamLiveness liveness(vc.stall_ms);
    NativeSession native;
    HighArea high_area;
    Layouts layouts(vc.tex_width, vc.tex_height, vc.carplay_group, vc.src_crop, id8);
    KeyframeAsk keyframe_ask;
    uint64_t keyframe_seq = 0;
    bool keyframe_said = false;   /* a request that could not be written, said once an episode */
    /* carplay watches the request's folder from its own start (keyframe_ask.h) */
    if (!id8 && !make_request_folder(kKeyframeRequest, &err))
        log_warn("waze: keyframe requests: %s", err.c_str());
    std::string last_detail;
    std::string status;
    std::string last_status_json;
    std::string last_probe_txt;
    std::string last_layouts_line;
    bool active = true;
    bool last_active = true;
    bool last_live = false;
    bool last_frozen = false;
    bool last_stream_lost = false;
    Picture last_picture = Picture::None;
    AltScreen::State alt_state = AltScreen::Unknown;
    int64_t alt_read_ms = 0;
    bool map_aa = false;   /* the map is Android Auto's, as far as can be told */
    std::vector<pollfd> p;
    p.reserve(8);
    for (;;) {
        if (!guidance_tried) {
            guidance_tried = true;
            guided = guidance.start(&err);
            if (!guided)
                log_warn("guidance: %s; the turn card shows the app's example only, and the map stays over BMW's route", err.c_str());
        }
        p.clear();
        p.push_back(pollfd{sig_fd, POLLIN, 0});
        p.push_back(pollfd{control.listen_fd(), POLLIN, 0});
        p.push_back(pollfd{control.owner_fd(), POLLIN, 0});
        p.push_back(pollfd{producer.ready_fd(), POLLIN, 0});
        const size_t feed_fds_from = feed.poll_fds(&p);   /* each target's renderer socket and scale-worker wakeup fd */
        if (guided)
            p.push_back(pollfd{guidance.fd(), POLLIN, 0});   /* a new manoeuvre */
        if (guided && guidance.hook_fd() >= 0)
            p.push_back(pollfd{guidance.hook_fd(), POLLIN, 0});   /* the phone's own guidance */
        const size_t share_at = p.size();
        share.poll_fds(&p);
        const size_t view_at = p.size();
        if (layouts.fd() >= 0)
            p.push_back(pollfd{layouts.fd(), POLLIN, 0});   /* carplay's and aapd's view notices */
        /* A decoded frame wakes it (the producer's ready fd), and so do the
         * renderer's socket and each scale worker's eventfd; otherwise poll
         * every 250 ms while active or disconnected, and every 1000 ms while
         * idle and connected. */
        const int64_t wake = feed.wake_in_ms(now_ms());
        const int base_poll = (!active && feed.connected()) ? 1000 : 250;
        int n = poll(p.data(), p.size(), wake >= 0 && wake < base_poll ? (int)wake : base_poll);
        if (n < 0 && errno != EINTR)
            break;
        if (p[0].revents & POLLIN)
            break;
        bool control_ev = false;
        if (control.owner_fd() >= 0 && (p[2].revents & (POLLIN | POLLHUP | POLLERR))) {
            control.on_owner_readable();
            control_ev = true;
        }
        if (p[1].revents & POLLIN) {
            control.on_listen_readable();
            control_ev = true;
        }
        if (view_at < p.size() && (p[view_at].revents & POLLIN))
            layouts.read_notices();
        share.poll(p, share_at);
        Maneuver next;
        if (guided && guidance.take(&next))   /* each pass: it also subscribes once due */
            server.set_guided(next);
        const int64_t now = now_ms();
        server.tick(now, guided && guidance.guiding() == 1);
        feed.set_bmw_route(guided && guidance.bmw_route());
        /* Hosts choose their own layout. A HUD on its own keeps the map alone. */
        const bool phone = card.phone() && feed.cluster() && !feed.cluster()->hosted();
        if (!id8) layouts.tick(now, server.test_layout().empty() ? feed.host_layout() : server.test_layout(), phone, &producer);
        uint64_t id = 0;
        bool same = false;
        OutputPart part;
        uint32_t frame_w = 0, frame_h = 0;
        HudPart hud_part;
        if (producer.take(&frame, &id, &same, &part, &frame_w, &frame_h, &hud_part)) {
            if (!same && share.wanted())
                share.put(frame, frame_w, frame_h, part, id, now);
            if (same) {
                feed.repeat(id, now);
            } else if (part.set()) {
                feed.offer_part(&frame, id, part, now);
            } else {
                if (id8 && frame_w == vc.tex_width && frame_h == vc.tex_height)   /* the high display's */
                    hud_part = high_area.part(frame.data(), frame_w, frame_h);
                feed.set_frame_size(frame_w, frame_h, hud_part);   /* a layout's, or the texture's */
                feed.offer(&frame, id, now);
            }
        }
        if (now - alt_read_ms >= 1000) {
            const AltScreen::State s = cfg.num("alt_screen_port") ? alt.read() : AltScreen::Unknown;
            if (s != alt_state)
                log_info("CarPlay's alternate-screen connection: %s",
                         s == AltScreen::Connected ? "connected" : s == AltScreen::Absent ? "absent" : "not readable");
            alt_state = s;
            alt_read_ms = now;
        }
        if (id8) {
            struct timespec boot;
            if (clock_gettime(CLOCK_BOOTTIME, &boot) == 0 &&
                native.resumed(now, (int64_t)boot.tv_sec * 1000 + boot.tv_nsec / 1000000, now_ms()))
                producer.rejoin_avb();
        }
        /* Whose map it is: the phone whose guidance the navigation shows
         * (guidingProvider: 1 CarPlay, 2 Android Auto); while none or not
         * known, Android Auto's while its stream is the 1280x720 or
         * 1920x1080 that aapd_conf.js plans and CarPlay's alternate screen
         * is not connected, CarPlay's otherwise. Without a saved choice the card
         * follows it (turn_card_setting.h). */
        const int provider = guided ? guidance.provider() : -1;
        uint32_t seq_w = 0, seq_h = 0;
        if (provider > 0)
            map_aa = provider == 2;
        else if (producer.sequence(&seq_w, &seq_h))
            map_aa = alt_state != AltScreen::Connected && ((seq_w == 1280 && seq_h == 720) || (seq_w == 1920 && seq_h == 1080));
        if (!id8 && card.set_projection(map_aa, layouts.has_phone_layout())) {
            log_info("turn card: %s on %s", card.phone() ? "phone" : card.name(), map_aa ? "Android Auto" : "CarPlay");
            feed.set_turn_card(card.mode() != TurnCardSetting::Off, card.mode() == TurnCardSetting::Top);
        }
        /* Stream 15 is shared. Only mirror known CarPlay cluster pictures. */
        const bool live = id8 ? native.live(alt_state, producer.last_frame_ms(), now, vc.stall_ms) &&
                                    provider != 2 && producer.sequence(&seq_w, &seq_h) &&
                                    seq_w == 1920 && (seq_h == 900 || seq_h == 720)
                              : liveness.live(alt_state, producer.last_frame_ms(), now);
        const VideoProducer::StreamState st = producer.update_live(live, now);
        producer.set_pictures(feed.wants_frames());
        feed.set_stream(live, st.frozen, st.picture);
        if (share.wanted()) {
            const bool shown = live && !st.frozen && st.picture == Picture::Shown && feed.wants_frames();
            std::vector<uint8_t> newest;
            /* a map standing still has no new picture for the first reader */
            if (shown && share.empty() && feed.latest(&newest, &frame_w, &frame_h, &id))
                share.put(newest, frame_w, frame_h, OutputPart(), id, now);
            share.set_shown(shown);
        }
        feed.set_picture_coming(producer.picture_pending());
        const bool renderer_ev = feed.poll(now, p, feed_fds_from);
        if (feed.fps_cap() != fps_cap) {
            fps_cap = feed.fps_cap();
            const unsigned rate = picture_rate(vc.picture_fps, fps_cap, target_fps, picture_floor);
            char pictures[48] = "a picture for every frame";
            if (rate)
                std::snprintf(pictures, sizeof pictures, "pictures at most %u a second", rate);
            if (fps_cap)
                log_info("render: %s asks for the other videos' upload (others_fps): the map at most %u updates a "
                         "second, %s",
                         feed.fps_cap_app().c_str(), target_fps ? std::min(fps_cap, target_fps) : fps_cap, pictures);
            else
                log_info("render: the map back at %u updates a second, pictures as configured", target_fps);
        }
        producer.set_picture_fps(feed.unseen() ? kUnseenFps
                                               : picture_rate(vc.picture_fps, fps_cap, target_fps, picture_floor));
        if (fc.vpp_scale)
            producer.set_part(feed.part());
        producer.retry_sources(now);
        const bool stream_changed = live != last_live || st.frozen != last_frozen || st.picture != last_picture ||
                                    st.stream_lost != last_stream_lost;
        last_live = live;
        last_frozen = st.frozen;
        last_picture = st.picture;
        last_stream_lost = st.stream_lost;
        const bool status_write_due = last_status_write < 0 || now - last_status_write >= 1000;
        const bool status_due = last_status_report < 0 || now - last_status_report >= 500 ||
                                control_ev || renderer_ev || stream_changed || status_write_due;
        if (status_due) {
            FeedStatus fs = feed.status(producer.decode_status(), producer.stream_reason());
            /* iDrive 8's cluster feed is always off: only the HUD's counts there */
            active = live || control.owner_fd() >= 0 || (fs.state != "idle" && !(id8 && fs.state == "off")) ||
                     (fs.hud_state != "off" && fs.hud_state != "idle");
            if (id8) native_cluster(&fs, live);
            status = status_line(fs, card,
                                 turn_card_blocked(guided && !guidance.on_hook() && card.mode() != TurnCardSetting::Off &&
                                                       feed.card_has_map(),
                                                   guidance.guiding(), guidance.nav_view()));
            /* The frame rate changes the status every second; the log keeps
             * to its state, reason and target, so the app's last lines are not
             * all status. */
            if (status_log.due(fs, now))
                log_info("status %s", status.c_str());
            server.report(status);
            last_status_report = now;
        } else {
            server.report_logs();
        }
        if (status_write_due) {
            FrameTally::Minute m;
            StreamHealth::Minute sm;
            Backlog::Minute bm;
            FrameTiming::Minute tm;
            uint64_t overflows = 0;
            if (producer.minute(now, &m, &sm, &bm, &tm, &overflows)) {
                const unsigned paced = (unsigned)producer.take_paced();
                char paced_text[48] = "";
                if (vc.picture_fps || paced)
                    std::snprintf(paced_text, sizeof paced_text, ", %u without one for picture_fps", paced);
                log_info("waze: %u frames decoded in the last minute, %u without a picture to catch up%s, %u changed, "
                         "%u corrupted; the last picture is %s; %u losses (%u packets), %llu dropped by the receive "
                         "queue; packets waited %.1f ms on average, %lld ms at most",
                         m.frames + bm.skipped + paced, bm.skipped, paced_text, m.changed, sm.corrupted,
                         m.blank ? "blank" : "not blank",
                         sm.losses, sm.lost, (unsigned long long)overflows, bm.wait_us.mean() / 1000.0,
                         (long long)(bm.wait_us.max / 1000));
                log_info("waze: %s", FrameTiming::describe(tm).c_str());
            }
            producer.track_keyframe_wait(now);
            /* While the picture is lost or damaged on CarPlay's cluster
             * stream, ask carplay to request a keyframe from the phone
             * (keyframe_ask.h). */
            std::string ask_line;
            const KeyframeAsk::Ask ask = keyframe_ask.sample(
                now, producer.stream_lost() || producer.keyframe_stall_ms(now) >= StreamHealth::kLostMs,
                producer.stream_damaged(), !id8 && alt_state == AltScreen::Connected, producer.last_frame_ms(), &ask_line);
            if (!ask_line.empty())
                log_info("%s", ask_line.c_str());
            if (!keyframe_ask.asks())
                keyframe_said = false;
            if (ask != KeyframeAsk::None &&
                !write_request(kKeyframeRequest, KeyframeAsk::request_text(ask, ++keyframe_seq), &err) && !keyframe_said) {
                log_warn("waze: the keyframe request could not be written: %s", err.c_str());
                keyframe_said = true;
            }
            const std::string detail = producer.stream_detail();
            if (producer.stream_lost() && detail != last_detail)
                log_warn("waze: stream lost: %s", detail.c_str());
            const bool detail_changed = detail != last_detail;
            last_detail = detail;
            /* New decode errors, at most once a minute. */
            std::string last_err;
            const uint32_t errs = producer.decode_errors(&last_err);
            if (errs != errs_logged && now - errs_logged_ms >= 60000) {
                log_warn("waze: %u decode errors so far, the last: %s", errs, last_err.c_str());
                errs_logged = errs;
                errs_logged_ms = now;
            }
            const bool status_changed = status != last_status_json;
            if (status_changed) {
                write_sibling_file(cfg.str("fifo_path"), "status.json", status);
                last_status_json = status;
            }
            /* The framing probe and the renderer's own status (targets, the
             * map layer's writes, the upload cap), for the diagnostics. When
             * completely idle, skip the 1 s probe rebuild/rewrite and report
             * request once the idle snapshot is written; a change of the
             * layouts' line (session, notice, request, layout served) is
             * written within the second. */
            const std::string layouts_line = layouts.report(producer);
            const bool layouts_changed = layouts_line != last_layouts_line;
            last_layouts_line = layouts_line;
            if (active || last_active || status_changed || detail_changed || layouts_changed || last_probe_txt.empty()) {
                const std::string probe_txt =
                    producer.probe_report() + "stream: " + (detail.empty() ? "whole" : detail) +
                    (keyframe_ask.asks() ? "; " + std::to_string(keyframe_ask.asks()) + " keyframe requests" : std::string()) +
                    "\n" + layouts_line + feed.report();
                if (probe_txt != last_probe_txt) {
                    write_sibling_file(cfg.str("fifo_path"), "probe.txt", probe_txt);
                    last_probe_txt = probe_txt;
                }
                if (active || last_probe_txt.empty())
                    feed.request_report();
            }
            last_active = active;
            last_status_write = now;
        }
    }
    log_info("stopped");
    return 0;
}

void usage()
{
    std::fprintf(stderr,
                 "usage: waze-on-cluster [-c FILE] [-s key=value]... [bench-pack I420_FILE]\n");
}

/* Times pan_blocks' packing (4:2:0 to RGB and the block fit) of each
 * tex_size I420 frame in the file on 1 to 4 threads, ten rounds each. */
int bench_pack(const Config &cfg, const char *path)
{
    uint32_t w = 0, h = 0;
    if (!cfg.size("tex_size", &w, &h) || texture_size_error(w, h) || h % 4) {
        std::fprintf(stderr, "bench-pack: tex_size must be a valid map size with a height that is a multiple of 4\n");
        return 2;
    }
    FILE *f = std::fopen(path, "rb");
    if (!f) { std::fprintf(stderr, "bench-pack: %s: %s\n", path, strerror(errno)); return 2; }
    const size_t frame = (size_t)w * h * 3 / 2;
    std::vector<uint8_t> i420(frame);
    std::vector<std::vector<uint8_t>> atlases;
    while (atlases.size() < 64 && std::fread(i420.data(), 1, frame, f) == frame) {
        std::vector<uint8_t> a((size_t)w * atlas_height(h));
        std::memcpy(a.data(), i420.data(), (size_t)w * h);
        const uint8_t *u = i420.data() + (size_t)w * h, *v = u + (size_t)w / 2 * (h / 2);
        for (uint32_t y = 0; y < h / 2; y++) {
            std::memcpy(&a[(size_t)(h + y) * w], u + (size_t)y * (w / 2), w / 2);
            std::memcpy(&a[(size_t)(h + y) * w + w / 2], v + (size_t)y * (w / 2), w / 2);
        }
        atlases.push_back(std::move(a));
    }
    std::fclose(f);
    if (atlases.empty()) { std::fprintf(stderr, "bench-pack: no whole %ux%u frame in %s\n", w, h, path); return 2; }
    std::vector<uint8_t> out(block_bytes(w, h));
    std::printf("bench-pack: %zu frames of %ux%u, %zu B packed each\n", atlases.size(), w, h, out.size());
    for (unsigned threads = 1; threads <= 4; threads++) {
        double sum = 0, worst = 0;
        int n = 0;
        for (int round = 0; round < 10; round++)
            for (const std::vector<uint8_t> &a : atlases) {
                const auto t0 = std::chrono::steady_clock::now();
                pack_blocks(a.data(), w, h, out.data(), threads);
                const double ms =
                    std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count();
                sum += ms;
                worst = std::max(worst, ms);
                n++;
            }
        std::printf("bench-pack: %u thread%s: %.2f ms mean, %.2f ms max\n", threads, threads > 1 ? "s" : "",
                    sum / n, worst);
    }
    return 0;
}

}  // namespace

int main(int argc, char **argv)
{
    cld::log_name = "waze-on-cluster";
    Config cfg;
    define_keys(&cfg);
    std::string err;
    int i = 1;
    for (; i < argc && argv[i][0] == '-'; i++) {
        bool has_arg = i + 1 < argc;
        if (!std::strcmp(argv[i], "-c") && has_arg) {
            if (!cfg.load(argv[++i], &err)) { std::fprintf(stderr, "waze-on-cluster: %s\n", err.c_str()); return 2; }
        } else if (!std::strcmp(argv[i], "-s") && has_arg) {
            if (!cfg.set_pair(argv[++i], &err)) { std::fprintf(stderr, "waze-on-cluster: %s\n", err.c_str()); return 2; }
        } else {
            usage();
            return 2;
        }
    }
    log_verbose = (int)cfg.num("verbose");
    signal(SIGPIPE, SIG_IGN);

    if (i == argc) {
        /* Before any source, decoder or renderer connection. The map needs
         * cluster-render's renderers, which link libvsomeip3. */
        std::string why = head_unit_refused();
        if (why.empty())
            why = head_unit_vsomeip3_refused();
        if (!why.empty())
            return serve_refused(cfg, why);
        return serve(cfg);
    }
    if (i + 2 == argc && !std::strcmp(argv[i], "bench-pack"))
        return bench_pack(cfg, argv[i + 1]);
    usage();
    return 2;
}
