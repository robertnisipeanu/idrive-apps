/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 sergey-olefir */
/* Host test for the loss guard (loss_guard.h): the display service going
 * away right after an app's mapping and back within the ignition time is a
 * strike against it, the second within the span quarantines it, naming the
 * timings; two apps in the window make the loss ambiguous and strike
 * neither, and the one alone in it later is struck and quarantined, the
 * other never; a suspect only past the window, a loss with no suspect, a
 * third app never named, strikes further apart than the span, and an
 * absence as long as an ignition cycle strike nobody; every loss but an
 * ignition cycle has the apps drawn again one at a time; an ignition cycle forgets every
 * strike and ends every quarantine, after which two strikes quarantine
 * again; a quarantined app gets no more strikes; the display service
 * coming back with no loss before it, or going twice, changes nothing;
 * window 0 or strikes 0 is no guard; the status names strikes and
 * quarantines. */
#include <cstdio>
#include <string>
#include <vector>

#include "../src/loss_guard.h"

using namespace crs;

static int failures;

static void ok(const char *name, bool cond)
{
    std::printf("%-4s %s\n", cond ? "ok" : "FAIL", name);
    if (!cond) failures++;
}

static LossGuard::Suspect suspect(const std::string &app, int64_t after_ms, const std::string &what)
{
    LossGuard::Suspect s;
    s.app = app;
    s.after_ms = after_ms;
    s.what = what;
    return s;
}

struct Rig {
    LossGuard g;
    int64_t now = 1000000;
    explicit Rig(const LossGuardConfig &c = LossGuardConfig()) : g(c) {}
    /* The display service gone now with these suspects, back after away_ms. */
    LossGuard::Verdict loss(const std::vector<LossGuard::Suspect> &s, int64_t away_ms)
    {
        g.gone(s, now);
        now += away_ms;
        return g.back(now);
    }
};

static bool has(const std::string &text, const std::string &part)
{
    return text.find(part) != std::string::npos;
}

static void two_strikes()
{
    Rig r;
    LossGuard::Verdict v = r.loss({suspect("theme", 2117, "the mapping of panel")}, 8525);
    ok("a loss 2.1 s after the mapping, back after 8.5 s: one strike, not quarantined",
       !v.ignition && v.quarantined.empty() && !r.g.quarantined("theme"));
    ok("the status names the strike",
       has(r.g.status_text(r.now), "loss guard: theme: 1 strike of 2, the last 2117 ms after the mapping of panel"));
    r.now += 2300;
    v = r.loss({suspect("theme", 2301, "the mapping of panel")}, 9000);
    ok("the second within the span: quarantined", v.quarantined == std::vector<std::string>{"theme"} &&
                                                      r.g.quarantined("theme"));
    ok("why names both timings and the span",
       r.g.why("theme") == "the display service went away 2117 ms after the mapping of panel and 2301 ms after the "
                           "mapping of panel within 10 s");
    ok("the status says quarantined until the next ignition cycle",
       has(r.g.status_text(r.now), "loss guard: theme quarantined until the next ignition cycle: the display "
                                   "service went away 2117 ms"));
    r.now += 5000;
    v = r.loss({suspect("theme", 1000, "a layer made on panel")}, 9000);
    ok("a quarantined app gets no more strikes and is not quarantined again", v.quarantined.empty() &&
                                                                                  r.g.quarantined("theme"));
}

static void ambiguous()
{
    Rig r;
    LossGuard::Verdict v =
        r.loss({suspect("theme", 2000, "the mapping of panel"), suspect("carplay", 2100, "the mapping of map")}, 9000);
    ok("two apps in the window: ambiguous, no strike, the apps drawn again one at a time",
       v.ambiguous && v.stagger && v.quarantined.empty() && r.g.strikes("theme", r.now) == 0 &&
           r.g.strikes("carplay", r.now) == 0 && r.g.status_text(r.now).empty());
    r.now += 7000;
    v = r.loss({suspect("theme", 2000, "the mapping of panel")}, 9000);
    ok("then the theme alone in the window: a strike against it only",
       !v.ambiguous && v.stagger && r.g.strikes("theme", r.now) == 1 && r.g.strikes("carplay", r.now) == 0);
    r.now += 9000;
    v = r.loss({suspect("theme", 2100, "the mapping of panel")}, 9000);
    ok("and again: the theme quarantined, the other app never struck",
       v.quarantined == std::vector<std::string>{"theme"} && !r.g.quarantined("carplay") &&
           !has(r.g.status_text(r.now), "carplay"));
    ok("an app never suspected is never named", !r.g.quarantined("widget") && r.g.why("widget").empty() &&
                                                    !has(r.g.status_text(r.now), "widget"));
    r.now += 130000;
    v = r.loss({}, 9000);
    ok("a loss with no suspect: no strike, still one at a time after it", !v.ambiguous && v.stagger &&
                                                                              v.quarantined.empty());
}

static void strikes_expire()
{
    Rig r;
    r.loss({suspect("carplay", 2000, "the mapping of map")}, 10000);
    ok("one strike", has(r.g.status_text(r.now), "loss guard: carplay: 1 strike of 2"));
    r.now += 130000;
    ok("its strike past the span leaves the status", !has(r.g.status_text(r.now), "carplay") &&
                                                         r.g.strikes("carplay", r.now) == 0);
    LossGuard::Verdict v = r.loss({suspect("carplay", 2000, "the mapping of map")}, 10000);
    ok("and a strike after it counts alone: not quarantined", v.quarantined.empty() && !r.g.quarantined("carplay"));
}

static void no_strike()
{
    Rig r;
    r.loss({suspect("theme", 6001, "the mapping of panel")}, 9000);
    r.loss({suspect("theme", 6500, "the mapping of panel")}, 9000);
    ok("suspects past the 6 s window: no strike", !r.g.quarantined("theme") && r.g.status_text(r.now).empty());
    r.loss({}, 9000);
    r.loss({}, 9000);
    ok("losses with no suspect: nothing", r.g.status_text(r.now).empty());

    Rig apart;
    apart.loss({suspect("theme", 2000, "the mapping of panel")}, 9000);
    apart.now += 121000;
    LossGuard::Verdict v = apart.loss({suspect("theme", 2000, "the mapping of panel")}, 9000);
    ok("two strikes more than 120 s apart: not quarantined", v.quarantined.empty() && !apart.g.quarantined("theme"));

    Rig ign;
    ign.loss({suspect("theme", 2000, "the mapping of panel")}, 9000);
    v = ign.loss({suspect("theme", 2000, "the mapping of panel")}, 60000);
    ok("back after 60 s, an ignition cycle: no strike, the earlier forgotten, all drawn at once again",
       v.ignition && !v.stagger && v.quarantined.empty() && !ign.g.quarantined("theme") &&
           ign.g.status_text(ign.now).empty());
    v = ign.loss({suspect("theme", 2000, "the mapping of panel")}, 9000);
    ok("then one strike only", v.quarantined.empty() && has(ign.g.status_text(ign.now), "1 strike of 2"));

    Rig up;
    v = up.g.back(up.now);
    ok("back with no loss before it: nothing",
       !v.ignition && v.quarantined.empty() && up.g.status_text(up.now).empty());
    up.g.gone({suspect("theme", 2000, "the mapping of panel")}, up.now);
    up.g.gone({suspect("theme", 100, "the mapping of panel")}, up.now + 50);
    up.now += 9000;
    up.g.back(up.now);
    ok("gone twice: the first kept, one strike",
       has(up.g.status_text(up.now), "theme: 1 strike of 2, the last 2000 ms after"));
}

static void ignition_ends()
{
    Rig r;
    r.loss({suspect("theme", 2000, "the mapping of panel")}, 9000);
    r.loss({suspect("theme", 2000, "the mapping of panel")}, 9000);
    ok("quarantined", r.g.quarantined("theme"));
    r.loss({}, 30000);
    ok("away 30 s: still quarantined", r.g.quarantined("theme"));
    LossGuard::Verdict v = r.loss({}, 75000);
    ok("away 75 s, an ignition cycle: the quarantine ended, the app released",
       v.ignition && v.released == std::vector<std::string>{"theme"} && !r.g.quarantined("theme") &&
           r.g.status_text(r.now).empty());
    r.loss({suspect("theme", 2000, "the mapping of panel")}, 9000);
    v = r.loss({suspect("theme", 2000, "the mapping of panel")}, 9000);
    ok("re-armed: two more strikes quarantine it again", v.quarantined == std::vector<std::string>{"theme"});
}

static void off()
{
    LossGuardConfig c;
    c.window_ms = 0;
    Rig r(c);
    for (int k = 0; k < 4; k++)
        r.loss({suspect("theme", 0, "the mapping of panel")}, 9000);
    ok("window 0: no guard", !r.g.on() && !r.g.quarantined("theme") && r.g.status_text(r.now).empty());
    LossGuardConfig d;
    d.strikes = 0;
    Rig q(d);
    for (int k = 0; k < 4; k++)
        q.loss({suspect("theme", 2000, "the mapping of panel")}, 9000);
    ok("strikes 0: no guard", !q.g.on() && !q.g.quarantined("theme"));
    LossGuardConfig e;
    e.strikes = 3;
    Rig three(e);
    three.loss({suspect("theme", 2000, "the mapping of panel")}, 9000);
    three.loss({suspect("theme", 2100, "the mapping of panel")}, 9000);
    ok("strikes 3: two do not quarantine", !three.g.quarantined("theme"));
    three.loss({suspect("theme", 2200, "a layer made on panel")}, 9000);
    ok("the third does, all three named", three.g.quarantined("theme") &&
                                              has(three.g.why("theme"), "2000 ms after the mapping of panel, 2100 ms "
                                                                        "after the mapping of panel and 2200 ms after "
                                                                        "a layer made on panel"));
}

int main()
{
    two_strikes();
    ambiguous();
    strikes_expire();
    no_strike();
    ignition_ends();
    off();
    std::printf(failures ? "%d FAILED\n" : "all ok\n", failures);
    return failures ? 1 : 0;
}
