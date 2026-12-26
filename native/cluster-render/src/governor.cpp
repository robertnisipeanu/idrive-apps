/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Robert Nisipeanu */
#include "governor.h"

#include <algorithm>
#include <cstdio>
#include <map>

#include "log.h"

namespace crs {

namespace {

int weight(Evidence e)
{
    switch (e) {
    case Evidence::Removal:
    case Evidence::LinkLost: return Governor::kThreshold;
    case Evidence::LinkStall:
    case Evidence::LinkSlow: return 3;
    case Evidence::FlushFailure:
    case Evidence::WriteRefused: return 2;
    default: return 1;
    }
}

std::string kb(uint64_t bps)
{
    return std::to_string((unsigned long long)(bps / 1024)) + " KB/s";
}

}  // namespace

const char *evidence_name(Evidence e)
{
    switch (e) {
    case Evidence::Removal: return "scene removed";
    case Evidence::LinkStall: return "heartbeat replies silent";
    case Evidence::FlushFailure: return "flush refused";
    case Evidence::WriteRefused: return "setData refused";
    case Evidence::LinkLost: return "display link lost";
    case Evidence::LinkSlow: return "display link slow";
    default: return "slow flush";
    }
}

Governor::Governor(const GovernorConfig &cfg) : cfg_(cfg), cap_(cfg.max_bps), ceiling_(cfg.max_bps)
{
    if (cfg_.floor_bps > cfg_.max_bps)
        cfg_.floor_bps = cfg_.max_bps;
    if (cfg_.step_bps == 0)
        cfg_.step_bps = 1;
    if (cfg_.max_bps && cfg_.start_bps)
        cap_ = ceiling_ = std::max(cfg_.floor_bps, std::min(cfg_.start_bps, cfg_.max_bps));
    reason_ = !cfg_.max_bps ? "no limit" : ceiling_ < cfg_.max_bps ? "remembered ceiling" : "ceiling";
}

void Governor::note_removal(uint64_t level)
{
    if (removal() && (removal_level_ == 0 || level < removal_level_))
        removal_level_ = level;
}

void Governor::evidence(Evidence e, int64_t now_ms, const std::string &detail)
{
    /* Only what happens while writes go says the link falls behind them. */
    uint64_t skipped = 0;
    /* each removal logged: two targets may lose their scenes at once */
    const bool say = e == Evidence::Removal || logged_[(int)e].due(now_ms, kEvidenceLogMs, &skipped);
    const std::string more = skipped ? ", " + std::to_string(skipped) + " more not logged" : "";
    if (e == Evidence::LinkStall) {
        stall_ms_ = now_ms;
        stall_active_ = active(now_ms);
    }
    if (!active(now_ms)) {
        if (say)
            log_info("upload: %s%s%s (no active upload in the main budget, no points%s)", evidence_name(e),
                     detail.empty() ? "" : ": ", detail.c_str(), more.c_str());
        return;
    }
    events_.push_back(Event{now_ms, e});
    healthy_ms_ = 0;
    if (say)
        log_info("upload: %s%s%s (window %d of %d points%s)", evidence_name(e), detail.empty() ? "" : ": ",
                 detail.c_str(), score(now_ms), kThreshold, more.c_str());
}

void Governor::display_gone(int64_t now_ms, Drawing drawing)
{
    if (!cfg_.max_bps || stall_ms_ < 0 || now_ms - stall_ms_ > kLostStallMs ||
        drawing == Drawing::None || (drawing == Drawing::Upload && !stall_active_))
        return;
    lost_ms_ = now_ms;
    lost_cap_ = last_down_ms_ >= 0 && now_ms - last_down_ms_ <= kWindowMs && !down_removal_
                    ? std::max(cap_, down_from_)
                    : cap_;
    log_info("upload: the display service gone %lld ms after heartbeat replies went silent %s, at %s: "
             "the link lost if it is not back within %lld s",
             (long long)(now_ms - stall_ms_), drawing == Drawing::Video ? "with recent video" : "with writes going",
             kb(lost_cap_).c_str(), (long long)(kLostMs / 1000));
}

void Governor::display_back(int64_t now_ms)
{
    stall_ms_ = -1;
    if (lost_ms_ < 0)
        return;
    log_info("upload: the display service back after %lld ms: not a link loss", (long long)(now_ms - lost_ms_));
    lost_ms_ = -1;
}

void Governor::slept()
{
    last_active_ms_ = stall_ms_ = -1;
    if (lost_ms_ < 0)
        return;
    log_info("upload: the head unit slept with the display service away: not a link loss");
    lost_ms_ = -1;
}

void Governor::activity(int64_t now_ms)
{
    last_active_ms_ = now_ms;
}

void Governor::prune(int64_t now_ms)
{
    while (!events_.empty() && now_ms - events_.front().at > kWindowMs)
        events_.pop_front();
}

int Governor::score(int64_t now_ms)
{
    prune(now_ms);
    int s = 0;
    for (const Event &e : events_)
        s += weight(e.kind);
    return s;
}

std::string Governor::summary() const
{
    std::map<Evidence, int> n;
    for (const Event &e : events_)
        n[e.kind]++;
    std::string s;
    for (const auto &kv : n)
        s += (s.empty() ? "" : ", ") + std::to_string(kv.second) + " x " + evidence_name(kv.first);
    return s;
}

bool Governor::removal() const
{
    for (const Event &e : events_)
        if (e.kind == Evidence::Removal || e.kind == Evidence::LinkLost)
            return true;
    return false;
}

/* A removal in the window holds the cap kRemovalHoldMs from now_ms; the
 * reason's suffix for it. */
std::string Governor::hold(int64_t now_ms)
{
    if (!removal())
        return "";
    hold_until_ms_ = now_ms + kRemovalHoldMs;
    return "; held " + std::to_string(kRemovalHoldMs / 60000) + " min";
}

bool Governor::tick(int64_t now_ms)
{
    if (cfg_.max_bps == 0)
        return false;   /* no limit to steer */
    if (lost_ms_ >= 0 && now_ms - lost_ms_ >= kLostMs) {
        /* Counted with no writes going: they stopped with the link. */
        const std::string detail = "away " + std::to_string((long long)((now_ms - lost_ms_) / 1000)) + " s";
        lost_ms_ = -1;
        lost_from_ = lost_cap_;
        events_.push_back(Event{now_ms, Evidence::LinkLost});
        healthy_ms_ = 0;
        log_info("upload: %s: %s (window %d of %d points)", evidence_name(Evidence::LinkLost), detail.c_str(),
                 score(now_ms), kThreshold);
    }
    const int64_t dt = last_tick_ms_ < 0 ? 0 : std::max<int64_t>(0, now_ms - last_tick_ms_);
    last_tick_ms_ = now_ms;
    const int s = score(now_ms);

    if (s >= kThreshold && now_ms >= cooldown_until_ms_) {
        if (cap_ <= cfg_.floor_bps) {
            note_removal(cap_);
            reason_ = "at the floor; in " + std::to_string(kWindowMs / 1000) + " s: " + summary() + hold(now_ms);
            gen_++;
            events_.clear();
            cooldown_until_ms_ = now_ms + kCooldownMs;
            return false;
        }
        /* a link loss steps from the cap it came at, once in all */
        bool lost = false;
        for (const Event &e : events_)
            lost = lost || e.kind == Evidence::LinkLost;
        const uint64_t was = lost ? std::max(cap_, lost_from_) : cap_;
        lost_from_ = 0;
        note_removal(was);
        cap_ = std::min(cap_, was > cfg_.floor_bps + cfg_.step_bps ? was - cfg_.step_bps : cfg_.floor_bps);
        down_from_ = was;
        down_removal_ = removal();
        if (last_up_ms_ >= 0 && now_ms - last_up_ms_ < kProbationMs)
            recover_ms_ = std::min(recover_ms_ * 2, kRecoverMaxMs);
        const bool bar = was > kBarAboveBps && removal();
        reason_ = "lowered from " + kb(was) + ": in " + std::to_string(kWindowMs / 1000) + " s, " + summary() +
                  hold(now_ms);
        log_warn("upload: cap %s, %s", kb(cap_).c_str(), reason_.c_str());
        if (bar) {
            ceiling_ = cap_;
            log_warn("upload: %s barred for this run (the display lost a shown scene at it); ceiling %s",
                     kb(was).c_str(), kb(ceiling_).c_str());
        }
        gen_++;
        events_.clear();
        cooldown_until_ms_ = now_ms + kCooldownMs;
        last_down_ms_ = now_ms;
        healthy_ms_ = 0;
        return true;
    }

    if (last_down_ms_ >= 0 && now_ms - last_down_ms_ >= kSettledMs)
        recover_ms_ = kRecoverMs;
    /* Healthy time: writes going and nothing in the window. Idle time
     * proves nothing either way. */
    if (s == 0 && last_active_ms_ >= 0 && now_ms - last_active_ms_ <= kActiveMs)
        healthy_ms_ += dt;
    if (cap_ < ceiling_ && healthy_ms_ >= recover_ms_ && now_ms >= hold_until_ms_) {
        const uint64_t was = cap_;
        cap_ = std::min(cap_ + cfg_.step_bps, ceiling_);
        reason_ = "raised from " + kb(was) + " after " + std::to_string(recover_ms_ / 1000) + " s healthy";
        gen_++;
        log_info("upload: cap %s, %s", kb(cap_).c_str(), reason_.c_str());
        last_up_ms_ = now_ms;
        healthy_ms_ = 0;
        return true;
    }
    return false;
}

}  // namespace crs
