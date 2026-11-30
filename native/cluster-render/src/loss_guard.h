/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 sergey-olefir */
/* The loss guard (README.md "Loss guard"): an app whose layers keep taking
 * the KOMBI's display service down is kept off the display until the next
 * ignition cycle, while every other app keeps drawing.
 *
 * Seen on an iDrive 7 car: an app's layers too heavy for the KOMBI's GPU
 * (or, with another app's, too much for it) take the display service
 * (Dcsm2) away 2-3 s after they are mapped; it comes back 8-60 s later, the
 * service maps the targets again, and the loop repeats every 8-15 s for as
 * long as the app runs, with the cluster and the HUD lost each time.
 *
 * - When the display service goes away (gone()), the server names the apps
 *   whose layers were mapped (a target they are on asked for or first
 *   shown), drawn again, or made on a target that is asked for within
 *   window_ms before: the suspects. When the service comes back (back())
 *   within ignition_ms of going, a lone suspect is struck; two or more make
 *   the loss ambiguous, logged, and strike nobody. A service away longer
 *   was an ignition cycle (or a KOMBI that slept), which strikes nobody,
 *   forgets every strike and ends every quarantine. A slot lock, a pop-up
 *   or any other loss with the display service up is never a strike: only
 *   gone() is.
 * - Every loss that was not an ignition cycle has the server draw the apps
 *   again one at a time for span_ms (Verdict::stagger, server.h), the next
 *   only once the one before has been up longer than window_ms, so the next
 *   loss falls in one app's window.
 * - `strikes` strikes against one app within span_ms quarantine it until
 *   the next ignition cycle or the service's next start: its layers are
 *   dropped and it may make none (server.h), it is told why, and one log
 *   line names it and the timings. Nothing is written to disk.
 * - window_ms or strikes 0: no guard. */
#ifndef CRS_LOSS_GUARD_H
#define CRS_LOSS_GUARD_H

#include <cstdint>
#include <deque>
#include <map>
#include <string>
#include <vector>

namespace crs {

struct LossGuardConfig {
    int64_t window_ms = 6000;      /* a mapping or a layer made this long before the loss: a suspect */
    int strikes = 2;               /* this many within span_ms quarantine */
    int64_t span_ms = 120000;
    int64_t ignition_ms = 60000;   /* away at least this long: an ignition cycle */
};

class LossGuard {
public:
    explicit LossGuard(const LossGuardConfig &cfg = LossGuardConfig()) : cfg_(cfg) {}
    bool on() const { return cfg_.window_ms > 0 && cfg_.strikes > 0; }
    const LossGuardConfig &config() const { return cfg_; }

    /* An app the display service went away after: after_ms after what
     * ("the mapping of panel", "a layer made on panel"). */
    struct Suspect {
        std::string app;
        int64_t after_ms = 0;
        std::string what;
    };
    /* The display service went away at now_ms; suspects as above, one each
     * app. Kept for back(); a second gone() before it is ignored. */
    void gone(const std::vector<Suspect> &suspects, int64_t now_ms);

    struct Verdict {
        bool ignition = false;                  /* away ignition_ms or more */
        bool stagger = false;                   /* not an ignition cycle: draw the apps again one at a time */
        bool ambiguous = false;                 /* more than one suspect: no strike */
        std::vector<std::string> quarantined;   /* apps quarantined now */
        std::vector<std::string> released;      /* apps whose quarantine the ignition cycle ended */
    };
    /* The display service is back at now_ms (with no gone() before it:
     * nothing). */
    Verdict back(int64_t now_ms);

    bool quarantined(const std::string &app) const;
    /* app's strikes within span_ms of now_ms. */
    int strikes(const std::string &app, int64_t now_ms) const;
    /* Why app is quarantined, for its event and the status; empty: it is
     * not. */
    std::string why(const std::string &app) const;
    /* One line each app with a strike or quarantined; empty: none. */
    std::string status_text(int64_t now_ms) const;
    /* Changes whenever status_text() may have. */
    uint64_t generation() const { return gen_; }

private:
    struct Strike {
        int64_t at_ms = 0;      /* when the display service went away */
        int64_t after_ms = 0;   /* that long after what */
        int64_t away_ms = 0;    /* and came back after this long */
        std::string what;
    };
    struct App {
        std::deque<Strike> strikes;
        bool quarantined = false;
        std::string why;
    };
    LossGuardConfig cfg_;
    std::map<std::string, App> apps_;
    std::vector<Suspect> suspects_;
    int64_t gone_ms_ = -1;   /* -1: the display service is not gone */
    uint64_t gen_ = 0;
};

}  // namespace crs

#endif
