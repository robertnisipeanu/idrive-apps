// SPDX-License-Identifier: GPL-3.0-or-later
/* Host test of the phone's own guidance (guidance_hook.h): the hooks'
 * datagrams decoded, and refused when cut, padded, of another version or
 * kind; CarPlay's iAP2 manoeuvre types as the card's arrows, as carplay
 * converts them (U-turns and off-ramps by the side traffic keeps to, a
 * roundabout by its exit angle); the distance with its units; the current
 * list in order, the first manoeuvre with the update's distance, a list cut
 * where a manoeuvre is not described yet; fields an update leaves out kept;
 * no route and arrival emptying it; Android Auto's addEventsOnRoute and
 * updateEventsOnRoute as the route box's events, setGuidanceState inactive
 * emptying them; which source the card follows for each guidingProvider,
 * and none once a source's process is gone; malformed input read without a
 * fault. */
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

#include "event_payload.h"
#include "guidance_hook.h"

using namespace woc;
using namespace woc_test;

static int failures;

static void ok(const char *name, bool cond)
{
    std::printf("%-4s %s\n", cond ? "ok" : "FAIL", name);
    if (!cond) failures++;
}

namespace {

/* A datagram as wocpatch.c lays it out: little-endian. */
struct Dgram {
    std::vector<uint8_t> b;
    explicit Dgram(int kind) { b = {'W', 'O', 'C', 'G', 1, (uint8_t)kind, 0, 0}; }
    Dgram &u8(unsigned v) { b.push_back((uint8_t)v); return *this; }
    Dgram &u16(unsigned v) { b.push_back((uint8_t)v); b.push_back((uint8_t)(v >> 8)); return *this; }
    Dgram &u32(uint32_t v) { for (int s = 0; s < 32; s += 8) b.push_back((uint8_t)(v >> s)); return *this; }
    Dgram &str(const std::string &s) { u16((unsigned)s.size()); b.insert(b.end(), s.begin(), s.end()); return *this; }
    Dgram &raw(const std::vector<uint8_t> &v) { b.insert(b.end(), v.begin(), v.end()); return *this; }
};

/* RouteGuidanceUpdate: state, distance to the next manoeuvre as shown and
 * its units, the current list */
Dgram update(uint8_t state, const std::string &dist, uint8_t units, const std::vector<uint16_t> &list,
             uint16_t fields = 1 | 4 | 8 | 16 | 32 | 64 | 128)
{
    Dgram d(kHookCarPlayUpdate);
    d.u16(fields).u8(state).u8(0).u32(0).u8(units).u16((unsigned)list.size()).str(dist).str("Rua Atual");
    d.u16((unsigned)list.size());
    for (uint16_t i : list)
        d.u16(i);
    return d;
}

/* RouteGuidanceManeuverInformation */
Dgram maneuver(uint16_t index, uint8_t type, const std::string &road, const std::string &dist = "", uint8_t units = 2,
               uint8_t side = 0, int exit_angle = 0x7FFF, const std::string &description = "")
{
    uint16_t fields = 1 | 2 | 4 | 16 | 32 | 64;
    if (exit_angle != 0x7FFF)
        fields |= 256;
    Dgram d(kHookCarPlayManeuver);
    d.u16(fields).u16(index).u8(type).u8(side).u8(exit_angle != 0x7FFF).u16((uint16_t)(int16_t)(exit_angle == 0x7FFF ? 0 : exit_angle));
    d.u32(0).u8(units).str(dist).str(road).str(description).u8(0);
    return d;
}

Dgram someip(uint16_t method, const std::vector<uint8_t> &payload)
{
    Dgram d(kHookSomeip);
    d.u16(method).u8(1).u8(0).u32((uint32_t)payload.size()).raw(payload);
    return d;
}

/* the events as an array: a u32 of its bytes, then each union */
std::vector<uint8_t> event_list(const std::vector<Payload> &events)
{
    Payload p, all;
    for (const Payload &e : events)
        all.raw(e);
    p.u32((uint32_t)all.b.size()).raw(all);
    return p.b;
}

Maneuver::Kind kind_of(uint8_t type, uint8_t side = 0, int exit_angle = 0x7FFF, int *deg = nullptr)
{
    int kind = 0;
    CarPlayUpdate u;
    CarPlayManeuver m;
    SomeipCall c;
    const Dgram d = maneuver(0, type, "R", "", 2, side, exit_angle);
    if (!decode_hook(d.b.data(), d.b.size(), &kind, &u, &m, &c))
        return Maneuver::None;
    const Maneuver x = carplay_maneuver(m);
    if (deg)
        *deg = x.exit_deg;
    return x.kind;
}

bool feed(PhoneGuidance *g, const Dgram &d, int pid = 100, int64_t now = 0)
{
    return g->on_datagram(d.b.data(), d.b.size(), pid, now);
}

}  // namespace

int main()
{
    int kind = 0;
    CarPlayUpdate u;
    CarPlayManeuver m;
    SomeipCall c;
    {
        const Dgram d = update(1, "300", 2, {4, 5, 6});
        ok("an update decodes: state, distance as shown, units, list",
           decode_hook(d.b.data(), d.b.size(), &kind, &u, &m, &c) && kind == kHookCarPlayUpdate && u.state == 1 &&
               u.distance_text == "300" && u.units == 2 && u.road == "Rua Atual" && u.list == std::vector<uint16_t>({4, 5, 6}));
        std::vector<uint8_t> cut(d.b.begin(), d.b.end() - 1), padded = d.b;
        padded.push_back(0);
        ok("cut short or with bytes after it: refused", !decode_hook(cut.data(), cut.size(), &kind, &u, &m, &c) && kind == 0 &&
                                                            !decode_hook(padded.data(), padded.size(), &kind, &u, &m, &c));
        std::vector<uint8_t> v2 = d.b, other = d.b;
        v2[4] = 2;
        other[5] = 9;
        ok("another version, another kind, another magic: refused",
           !decode_hook(v2.data(), v2.size(), &kind, &u, &m, &c) && !decode_hook(other.data(), other.size(), &kind, &u, &m, &c) &&
               !decode_hook(d.b.data() + 1, d.b.size() - 1, &kind, &u, &m, &c));
        ok("nothing, or a header only: refused without a fault",
           !decode_hook(nullptr, 0, &kind, &u, &m, &c) && !decode_hook(d.b.data(), 8, &kind, &u, &m, &c));
        Dgram longstr(kHookCarPlayManeuver);
        longstr.u16(0).u16(0).u8(0).u8(0).u8(0).u16(0).u32(0).u8(0).u16(300);
        ok("a string longer than a hook sends: refused", !decode_hook(longstr.b.data(), longstr.b.size(), &kind, &u, &m, &c));
        Dgram longlist(kHookCarPlayUpdate);
        longlist.u16(128).u8(1).u8(0).u32(0).u8(0).u16(0).str("").str("").u16(65);
        for (int i = 0; i < 65; i++)
            longlist.u16(i);
        ok("a list longer than a hook sends: refused", !decode_hook(longlist.b.data(), longlist.b.size(), &kind, &u, &m, &c));
        const Dgram s = someip(13, {1, 2, 3});
        ok("aapd's request decodes: method, payload",
           decode_hook(s.b.data(), s.b.size(), &kind, &u, &m, &c) && kind == kHookSomeip && c.method == 13 &&
               c.payload == std::vector<uint8_t>({1, 2, 3}));
        std::vector<uint8_t> bad = s.b;
        bad[12] = 9;   /* the length says more than came */
        ok("a payload length that does not match: refused", !decode_hook(bad.data(), bad.size(), &kind, &u, &m, &c));
    }

    ok("straight on, follow the road, start, entering and leaving a roundabout: straight",
       kind_of(0) == Maneuver::Straight && kind_of(3) == Maneuver::Straight && kind_of(5) == Maneuver::Straight &&
           kind_of(6) == Maneuver::Straight && kind_of(7) == Maneuver::Straight && kind_of(11) == Maneuver::Straight);
    ok("left, right, at the road's end too",
       kind_of(1) == Maneuver::Left && kind_of(20) == Maneuver::Left && kind_of(2) == Maneuver::Right && kind_of(21) == Maneuver::Right);
    ok("sharp and slight turns", kind_of(47) == Maneuver::SharpLeft && kind_of(48) == Maneuver::SharpRight &&
                                     kind_of(49) == Maneuver::SlightLeft && kind_of(50) == Maneuver::SlightRight);
    ok("a U-turn over the left where traffic keeps right, over the right where it keeps left",
       kind_of(4) == Maneuver::UTurn && kind_of(18) == Maneuver::UTurn && kind_of(26) == Maneuver::UTurn &&
           kind_of(4, 1) == Maneuver::UTurnRight);
    ok("keep left and right, a change of motorway to a side too",
       kind_of(13) == Maneuver::KeepLeft && kind_of(52) == Maneuver::KeepLeft && kind_of(14) == Maneuver::KeepRight &&
           kind_of(53) == Maneuver::KeepRight);
    ok("an off-ramp: on its side, else on the side traffic keeps to",
       kind_of(22) == Maneuver::ExitLeft && kind_of(23) == Maneuver::ExitRight && kind_of(8) == Maneuver::ExitRight &&
           kind_of(8, 1) == Maneuver::ExitLeft);
    ok("arriving: ahead, on the left, on the right",
       kind_of(10) == Maneuver::Arrive && kind_of(12) == Maneuver::Arrive && kind_of(27) == Maneuver::Arrive &&
           kind_of(24) == Maneuver::ArriveLeft && kind_of(25) == Maneuver::ArriveRight);
    {
        int deg = 0;
        const bool third = kind_of(30, 0, 90, &deg) == Maneuver::Roundabout && deg == 90;
        const bool left = kind_of(28, 0, -90, &deg) == Maneuver::Roundabout && deg == -90;
        const bool back = kind_of(19, 0, 0x7FFF, &deg) == Maneuver::Roundabout && deg == 180;
        const bool wrap = kind_of(46, 0, 270, &deg) == Maneuver::Roundabout && deg == -90;
        ok("a roundabout: its exit angle, a U-turn round it at 180, angles past 180 the other way",
           third && left && back && wrap);
        ok("a roundabout without an angle, or where traffic keeps left: a plain mark",
           kind_of(30) == Maneuver::Other && kind_of(30, 1, 90) == Maneuver::Other);
    }
    ok("ferries, motorway entries, a change of motorway, a type not known: a plain mark",
       kind_of(15) == Maneuver::Other && kind_of(9) == Maneuver::Other && kind_of(51) == Maneuver::Other &&
           kind_of(60) == Maneuver::Other);
    ok("distances with their units", carplay_distance("300", 2) == "300 m" && carplay_distance("1.5", 0) == "1.5 km" &&
                                         carplay_distance("0.2", 1) == "0.2 mi" && carplay_distance("500", 4) == "500 ft" &&
                                         carplay_distance("200", 3) == "200 yd" && carplay_distance(" ", 2).empty() &&
                                         carplay_distance("7", 9) == "7");

    {
        PhoneGuidance g;
        /* six manoeuvres, each with its own distance from the one before */
        ok("CarPlay's manoeuvres come before the update that lists them",
           feed(&g, maneuver(4, 2, "Rua Um", "120", 2)) && feed(&g, maneuver(5, 1, "Rua Dois", "450", 2)) &&
               feed(&g, maneuver(6, 49, "Rua Tres", "1.2", 0)) && feed(&g, maneuver(7, 13, "A1", "3", 0)) &&
               feed(&g, maneuver(8, 30, "Rotunda", "800", 2, 0, 90)) && feed(&g, maneuver(9, 12, "", "50", 2, 0, 0x7FFF, "Destino")));
        ok("before an update: not active", !g.active(PhoneGuidance::CarPlay) && g.pick(1) == -1);
        feed(&g, update(1, "300", 2, {4, 5, 6, 7, 8, 9}));
        const std::vector<Maneuver> &l = g.list(PhoneGuidance::CarPlay);
        ok("the current list in order, all six", l.size() == 6 && l[0].kind == Maneuver::Right && l[1].kind == Maneuver::Left &&
                                                     l[2].kind == Maneuver::SlightLeft && l[3].kind == Maneuver::KeepLeft &&
                                                     l[4].kind == Maneuver::Roundabout && l[5].kind == Maneuver::Arrive);
        ok("the first with the update's distance, the others their own",
           l.size() == 6 && l[0].distance == "300 m" && l[1].distance == "450 m" && l[2].distance == "1.2 km" &&
               l[4].distance == "800 m");
        ok("the road after it, else the description", l.size() == 6 && l[0].road == "Rua Um" && l[5].road == "Destino");
        ok("active, followed for CarPlay only", g.active(PhoneGuidance::CarPlay) && g.pick(1) == PhoneGuidance::CarPlay);
        ok("not while Android Auto, the car's navigation or no one guides, nor while not known",
           g.pick(2) == -1 && g.pick(0) == -1 && g.pick(-1) == -1 && g.pick(3) == -1);
        /* an update with only the distance: the list is kept */
        feed(&g, update(0, "250", 0, {}, 8));
        ok("an update with the distance alone keeps the list, the units, the state",
           g.list(PhoneGuidance::CarPlay).size() == 6 && g.list(PhoneGuidance::CarPlay)[0].distance == "250 m");
        feed(&g, update(1, "90", 2, {5, 6, 7, 8, 9}));
        ok("the next update: the turn passed, the left next", g.list(PhoneGuidance::CarPlay).size() == 5 &&
                                                                    g.list(PhoneGuidance::CarPlay)[0].kind == Maneuver::Left &&
                                                                    g.list(PhoneGuidance::CarPlay)[0].distance == "90 m");
        feed(&g, update(5, "90", 2, {12, 13}));
        ok("rerouting, the new manoeuvres not described yet: an empty list, still active",
           g.list(PhoneGuidance::CarPlay).empty() && g.active(PhoneGuidance::CarPlay));
        feed(&g, maneuver(12, 47, "Rua Nova"));
        ok("described: the list again, cut before the one not described",
           g.list(PhoneGuidance::CarPlay).size() == 1 && g.list(PhoneGuidance::CarPlay)[0].kind == Maneuver::SharpLeft);
        feed(&g, update(2, "", 2, {}));
        ok("arrived: no manoeuvre, not active", g.list(PhoneGuidance::CarPlay).empty() && !g.active(PhoneGuidance::CarPlay) &&
                                                    g.pick(1) == -1);
        feed(&g, update(1, "100", 2, {12}));
        ok("the manoeuvres forgotten on arriving", g.list(PhoneGuidance::CarPlay).empty());
        feed(&g, maneuver(12, 47, "Rua Nova"));
        g.gone(PhoneGuidance::CarPlay);
        ok("its process gone: not active, the route box again", !g.active(PhoneGuidance::CarPlay) && g.pick(1) == -1 && g.pick(-1) == -1);
    }
    {
        PhoneGuidance g;
        const std::vector<uint8_t> list = event_list({turn("200", 4, "Rua Um", 5), roundabout("1,2", 1, "Rotunda", 270, 3),
                                                      fork("3", 1, "A2", 1), turn("600", 4, "Rua Quatro", 3),
                                                      turn("2", 1, "Rua Cinco", 6), destination("4", 1, "Destino", 3)});
        ok("Android Auto's addEventsOnRoute", feed(&g, someip(11, list), 200, 10));
        const std::vector<Maneuver> &l = g.list(PhoneGuidance::AndroidAuto);
        ok("its six events, each with its distance and road",
           l.size() == 6 && l[0].kind == Maneuver::Right && l[0].distance == "200 m" && l[0].road == "Rua Um" &&
               l[1].kind == Maneuver::Roundabout && l[1].exit_deg == -90 && l[1].distance == "1,2 km" &&
               l[2].kind == Maneuver::KeepLeft && l[3].kind == Maneuver::SlightLeft && l[5].kind == Maneuver::ArriveRight);
        ok("followed for Android Auto, not for CarPlay", g.pick(2) == PhoneGuidance::AndroidAuto && g.pick(1) == -1);
        feed(&g, someip(13, event_list({turn("150", 4, "Rua Um", 5)})), 200, 20);
        ok("updateEventsOnRoute replaces the list", g.list(PhoneGuidance::AndroidAuto).size() == 1 &&
                                                        g.list(PhoneGuidance::AndroidAuto)[0].distance == "150 m");
        feed(&g, update(1, "300", 2, {}), 100, 30);
        ok("both reporting: each followed only for its own provider",
           g.pick(1) == PhoneGuidance::CarPlay && g.pick(2) == PhoneGuidance::AndroidAuto && g.pick(-1) == -1);
        Payload state;
        state.u32(0).u32(2);
        feed(&g, someip(9, state.b), 200, 40);
        ok("setGuidanceState inactive: no manoeuvres, not active",
           g.list(PhoneGuidance::AndroidAuto).empty() && !g.active(PhoneGuidance::AndroidAuto) && g.pick(2) == -1);
        std::vector<uint8_t> cut = list;
        cut.resize(cut.size() / 2);
        feed(&g, someip(11, cut), 200, 50);
        ok("a list cut short: ignored", g.list(PhoneGuidance::AndroidAuto).empty() && !g.active(PhoneGuidance::AndroidAuto));
        ok("a payload of garbage: no fault", feed(&g, someip(13, std::vector<uint8_t>(64, 0xFF)), 200, 60));
        ok("another method: nothing changes", feed(&g, someip(12, {0, 0, 0, 1}), 200, 70) && !g.active(PhoneGuidance::AndroidAuto));
    }

    std::printf(failures ? "%d FAILED\n" : "all ok\n", failures);
    return failures ? 1 : 0;
}
