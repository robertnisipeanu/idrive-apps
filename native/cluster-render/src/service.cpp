/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Robert Nisipeanu */
#include "service.h"

#include <fcntl.h>
#include <time.h>
#include <unistd.h>
#ifdef __GLIBC__
#include <malloc.h>
#endif

#include <algorithm>
#include <cstdio>

#include "log.h"

namespace crs {

Service::Service(Gpu *gpu, Port *port, const ServiceConfig &cfg) : cfg_(cfg), slots_(port, nullptr)
{
    for (const TargetSpec &t : cfg_.targets)
        slots_.add(t);
    CeilingSettings cs = cfg_.ceiling;
    cs.max_kb = cfg_.budget.max_bps / 1024;
    cs.floor_kb = cfg_.budget.floor_bps / 1024;
    cs.step_kb = cfg_.budget.step_bps / 1024;
    memory_.reset(new CeilingMemory(cs));
    GovernorConfig budget = cfg_.budget;
    if (budget.max_bps)
        budget.start_bps = memory_->start_kb() * 1024;
    comp_.reset(new Compositor(gpu, &slots_, budget, cfg_.upload_burst_ms));
    comp_->set_slow_flush_ms(cfg_.slow_flush_ms);
    comp_->set_file_tick_ms(1000 / std::max(1, cfg_.fps));
    comp_->set_fade_ms(cfg_.fade_ms);
    comp_->set_instancing(cfg_.instancing);
    /* iDrive 7's cluster draws GLSL ES 3.00; iDrive 8's is not known to. */
    comp_->set_video_tiles(cfg_.instancing && cfg_.backend == "id7");
    slots_.set_scenes(comp_.get());
    Governor *gov = &comp_->governor();
    slots_.on_evidence = [this, gov](Evidence e, const std::string &detail, int64_t now_ms) {
        if (e == Evidence::Removal)
            log_info("%s", trace_.recent_text().c_str());
        gov->evidence(e, now_ms, detail);
    };
    slots_.on_display_gone = [this, gov](int64_t now_ms) {
        log_info("%s", trace_.recent_text().c_str());
        gov->display_gone(now_ms, slots_.lost_drawing());
    };
    /* A target moved to its alternate slot and size (the F Series HUD): its
     * clients connect again, with that size in their hello. */
    slots_.on_retarget = [this](int target, int64_t) { server_->close_clients_on(target); };
    slots_.budget_text = [gov]() {
        return "cap " + std::to_string((unsigned long long)(gov->cap() / 1024)) + " ceiling " +
               std::to_string((unsigned long long)(gov->ceiling() / 1024));
    };
    server_.reset(new Server(comp_.get(), &slots_, cfg_.backend));
    CeilingMemory *memory = memory_.get();
    server_->ceiling_text = [memory]() { return memory->status_text(); };
    server_->set_scene_files(cfg_.scene_files);
    server_->set_drop_ins(cfg_.drop_ins);
    server_->set_loss_guard(cfg_.loss_guard);
    Server *server = server_.get();
    comp_->set_shader_pace_ms(cfg_.shader_pace_ms, cfg_.shader_burst);
    /* The display service gone, its display compiles every shader again:
     * the scenes go too, so each is published again with its new shaders
     * paced. */
    Compositor *comp = comp_.get();
    SlotManager *slots = &slots_;
    comp_->on_admitted = [server](uint64_t owner, int target, int64_t now_ms) {
        server->admitted(owner, target, now_ms);
    };
    slots_.on_display = [server, comp, slots, gov, memory](bool up, int64_t now_ms) {
        server->on_display(up, now_ms);
        if (up) {
            /* A restart can precede the next one-second sample. */
            if (gov->lost_level())
                memory->lost(0);
            gov->display_back(now_ms);
        }
        if (!up && comp->paces_shaders()) {
            comp->forget_shaders();
            slots->unpublish_all();
        }
    };
#ifdef __GLIBC__
    release_memory = [] { malloc_trim(0); };
#endif
}

void Service::heartbeat(bool silent, int64_t now_ms)
{
    Governor &gov = comp_->governor();
    if (!silent) {
        gov.heartbeat_resumed();
        return;
    }
    check_sleep(now_ms);
    slots_.heartbeat_silent(now_ms);
    gov.evidence(Evidence::LinkStall, now_ms);
    /* The KOMBI drops a silent client's content: nothing stays kept. */
    slots_.drop_kept("heartbeat replies stopped", now_ms);
}

bool Service::start(std::string *err)
{
    return comp_->init(err) && server_->listen(cfg_.socket_path, cfg_.socket_mode, cfg_.socket_group, err);
}

size_t Service::poll_fds(std::vector<pollfd> *fds) const
{
    const size_t first = fds->size();
    server_->poll_fds(fds);
    return first;
}

bool Service::at_rest() const
{
    for (size_t i = 0; i < slots_.targets().size(); i++)
        if (comp_->pending((int)i))
            return false;
    return slots_.at_rest();
}

int Service::timeout_ms(int64_t now_ms) const
{
    bool active = false;
    for (size_t i = 0; i < slots_.targets().size(); i++)
        active = active || ((slots_.requested((int)i) || slots_.loaded((int)i)) && comp_->needs_tick((int)i));
    /* Steady targets wake four times a second (stall detection, slot polls,
     * status changes); active frame-rate work (pending flushes, fades,
     * video/image/text/effect clocks, file-scene ticks) sets tighter
     * deadlines via pending() and wake_in_ms(). At rest every change comes
     * on a descriptor or from a timer below. */
    int64_t t = active ? 1000 / std::max(1, cfg_.fps) : at_rest() ? kRestMs : 250;
    if (released_ms_ >= 0)
        t = std::min(t, std::max<int64_t>(1, released_ms_ + kTrimMs - now_ms));
    for (int64_t w : {comp_->wake_in_ms(now_ms), slots_.wake_in_ms(now_ms), server_->wake_in_ms(now_ms)})
        if (w > 0 && w < t)
            t = w;
    return (int)t;
}

/* CLOCK_BOOTTIME counts time asleep, the loop clock does not. Cancel
 * before the governor can confirm a loss on the first tick after wake. */
void Service::check_sleep(int64_t now_ms)
{
    const int64_t boot = server_->boot_clock ? server_->boot_clock() : -1;
    if (boot < 0)
        return;
    if (sleep_ms_ >= 0 && boot - now_ms - sleep_ms_ > 1000) {
        slots_.slept();
        Governor &gov = comp_->governor();
        if (gov.lost_level())
            memory_->lost(0);
        gov.slept();
    }
    sleep_ms_ = boot - now_ms;
}

void Service::after_poll(const std::vector<pollfd> &fds, size_t first, int64_t now_ms)
{
    if (second_ms_ < 0 || now_ms - second_ms_ >= 1000 || comp_->governor().lost_level())
        check_sleep(now_ms);
    server_->handle(fds, first, now_ms);
    comp_->arrange(now_ms);
    slots_.follow(now_ms);
    slots_.tick(now_ms);
    server_->tick(now_ms);
    comp_->render(now_ms);
    server_->report(now_ms);
    if (cfg_.link_probe && now_ms - probe_ms_ >= kProbeMs && comp_->governor().active(now_ms))
        probe(now_ms);
    if (second_ms_ < 0)
        second_ms_ = now_ms;
    else if (now_ms - second_ms_ >= 1000)
        sample(now_ms);
    if (now_ms - minute_ms_ >= kMinuteMs) {
        minute_ms_ = now_ms;
        log_minute(now_ms);
    }
    if (!cfg_.status_path.empty() && now_ms - status_ms_ >= 1000)
        write_status(now_ms);
    trim(now_ms);
}

void Service::write_status(int64_t now_ms)
{
    status_ms_ = now_ms;
    StatusStamp stamp;
    stamp.valid = true;
    stamp.comp = comp_->status_generation();
    stamp.slots = slots_.status_generation();
    stamp.port = slots_.port().status_generation();
    stamp.server = server_->status_generation();
    stamp.gov = comp_->governor().generation();
    stamp.memory = memory_->generation();
    stamp.console_live = slots_.console_live(now_ms);
    if (stamp == status_stamp_)
        return;
    const std::string key = server_->status_key(now_ms);
    if (key == status_key_) {
        status_stamp_ = stamp;
        return;
    }
    const std::string text = server_->status_text(now_ms);
    const std::string tmp = cfg_.status_path + ".tmp";
    int fd = open(tmp.c_str(), O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
    if (fd < 0)
        return;
    const bool whole = write(fd, text.data(), text.size()) == (ssize_t)text.size();
    close(fd);
    if (whole && rename(tmp.c_str(), cfg_.status_path.c_str()) == 0) {
        status_key_ = key;
        status_stamp_ = stamp;
    } else {
        unlink(tmp.c_str());
    }
}

void Service::trim(int64_t now_ms)
{
    bool requested = false;
    for (size_t i = 0; i < slots_.targets().size(); i++)
        requested = requested || slots_.requested((int)i);
    if (requested)
        released_ms_ = -1;
    else if (requested_)
        released_ms_ = now_ms;
    requested_ = requested;
    if (released_ms_ >= 0 && now_ms - released_ms_ >= kTrimMs) {
        released_ms_ = -1;
        if (release_memory)
            release_memory();
    }
}

namespace {

/* The whole table at path; "" when it cannot be read. */
std::string read_table(const std::string &path)
{
    std::string out;
    const int fd = open(path.c_str(), O_RDONLY | O_CLOEXEC);
    if (fd < 0)
        return out;
    char buf[16384];
    for (;;) {
        const ssize_t r = read(fd, buf, sizeof buf);
        if (r <= 0 || out.size() > (4u << 20))
            break;
        out.append(buf, (size_t)r);
    }
    close(fd);
    return out;
}

}  // namespace

void Service::probe(int64_t now_ms)
{
    probe_ms_ = now_ms;
    std::vector<TcpRow> rows;
    for (const std::string &path : cfg_.tcp_tables)
        parse_tcp_rows(read_table(path), &rows);
    probe_.read(rows, now_ms, &probe_second_);
}

void Service::sample(int64_t now_ms)
{
    /* A layer gone since takes its counts with it: that second counts 0. */
    auto since = [](uint64_t now, uint64_t then) { return now >= then ? now - then : 0; };
    WriteStats w;
    bool shown = false;
    for (size_t i = 0; i < slots_.targets().size(); i++) {
        const WriteStats t = comp_->write_stats((int)i);
        w.frames += t.frames;
        w.bytes += t.bytes;
        w.holds += t.holds;
        w.age_ms += t.age_ms;
        const TargetSpec &spec = slots_.targets()[i];
        shown = shown || (slots_.status((int)i).state == TargetState::Shown && spec.follows.empty() && !spec.share);
    }
    LinkTrace::Second s;
    s.kb = since(w.bytes, written_.bytes) / 1024;
    s.holds = since(w.holds, written_.holds);
    const uint64_t frames = since(w.frames, written_.frames);
    if (frames)
        s.flush_ms = (int64_t)(since(w.age_ms, written_.age_ms) / frames);
    /* Read only while writes go. */
    if (s.kb)
        for (const std::string &path : cfg_.tcp_tables) {
            std::string peer;
            const int64_t q = deepest_send_queue(read_table(path), &peer);
            if (q >= 0 && q / 1024 >= s.queue_kb) {
                s.queue_kb = q / 1024;
                s.peer = peer;
            }
        }
    if (cfg_.link_probe)
        probe_.second(since(w.bytes, written_.bytes));
    s.low_kb = probe_second_.low_kb;
    s.undrained_ms = probe_second_.undrained_ms;
    s.timeouts = probe_second_.timeouts;
    s.probe_ms = probe_second_.probe_ms;
    s.cwnd = probe_second_.cwnd;
    probe_second_ = LinkTrace::Second();
    if (!cfg_.snmp_path.empty()) {
        const int64_t segs = retrans_segs(read_table(cfg_.snmp_path));
        if (segs >= 0 && retrans_segs_ >= 0 && segs >= retrans_segs_)
            s.retrans = segs - retrans_segs_;
        retrans_segs_ = segs;
    }
    if (heartbeat_reply_ms)
        s.heartbeat_ms = heartbeat_reply_ms();
    const std::string slow = link_slow(s);
    if (!slow.empty())
        comp_->governor().evidence(Evidence::LinkSlow, now_ms, slow);
    trace_.add(s);
    const bool more = since(w.bytes, written_.bytes) || since(w.frames, written_.frames) || since(w.holds, written_.holds);
    uploaded_.bytes += since(w.bytes, written_.bytes);
    uploaded_.frames += since(w.frames, written_.frames);
    uploaded_.holds += since(w.holds, written_.holds);
    written_ = w;
    if (more || !counters_written_)
        write_counters();
    if (comp_->stage_times().tick(now_ms, StageTimes::thread_cpu_ns(), (int64_t)time(nullptr)))
        write_beside("stages.txt", comp_->stage_times().text());
    memory_->update(shown ? now_ms - second_ms_ : 0, comp_->governor().removal_level() / 1024);
    memory_->lost(comp_->governor().lost_level() / 1024);
    second_ms_ = now_ms;
}

/* A file beside status.txt, replaced whole. */
bool Service::write_beside(const char *name, const std::string &text)
{
    const size_t slash = cfg_.status_path.rfind('/');
    if (slash == std::string::npos)
        return false;
    const std::string path = cfg_.status_path.substr(0, slash + 1) + name, tmp = path + ".tmp";
    int fd = open(tmp.c_str(), O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
    if (fd < 0)
        return false;
    const bool whole = write(fd, text.data(), text.size()) == (ssize_t)text.size();
    close(fd);
    if (whole && rename(tmp.c_str(), path.c_str()) == 0)
        return true;
    unlink(tmp.c_str());
    return false;
}

/* counters.txt beside status.txt, rewritten each second something was
 * written: every layer's bytes, frames and budget holds since the start,
 * for a reader to take the rates from. */
void Service::write_counters()
{
    char text[160];
    std::snprintf(text, sizeof text, "upload: bytes=%llu frames=%llu holds=%llu\n",
                  (unsigned long long)uploaded_.bytes, (unsigned long long)uploaded_.frames,
                  (unsigned long long)uploaded_.holds);
    if (write_beside("counters.txt", text))
        counters_written_ = true;
}

void Service::log_minute(int64_t now_ms)
{
    const std::string upload = trace_.minute_text();
    if (!upload.empty())
        log_info("%s", upload.c_str());
    stats_.resize(slots_.targets().size());
    stats_ms_.resize(slots_.targets().size(), now_ms);
    for (size_t i = 0; i < slots_.targets().size(); i++) {
        if (slots_.status((int)i).state != TargetState::Shown)
            continue;
        const WriteStats w = comp_->write_stats((int)i), &last = stats_[i];
        /* A layer gone since takes its counts with it. */
        auto since = [](uint64_t now, uint64_t then) { return now >= then ? now - then : now; };
        const std::string rendering = slots_.rendering_text((int)i, now_ms);
        const uint64_t frames = since(w.frames, last.frames);
        const Governor &gov = comp_->governor();
        log_info("target %s: in the last %lld s its layers wrote %llu frames (%llu ms from offer to flush on average), "
                 "%llu KB, %llu failed, %llu budget holds (cap %llu KB/s, ceiling %llu); %s",
                 slots_.targets()[i].name.c_str(), (long long)((now_ms - stats_ms_[i]) / 1000),
                 (unsigned long long)frames,
                 (unsigned long long)(frames ? since(w.age_ms, last.age_ms) / frames : 0),
                 (unsigned long long)(since(w.bytes, last.bytes) / 1024),
                 (unsigned long long)since(w.failed, last.failed), (unsigned long long)since(w.holds, last.holds),
                 (unsigned long long)(gov.cap() / 1024), (unsigned long long)(gov.ceiling() / 1024),
                 rendering.c_str());
        stats_[i] = w;
        stats_ms_[i] = now_ms;
    }
}

void Service::shutdown(int64_t now_ms)
{
    check_sleep(now_ms);
    for (size_t i = 0; i < slots_.targets().size(); i++)
        slots_.want((int)i, false, false);
    slots_.end_alts("the service stops");
    /* Lingering targets are released at once: past every linger. */
    slots_.tick(now_ms);
    slots_.tick(now_ms + 3600 * 1000);
    slots_.unpublish_all();
}

}  // namespace crs
