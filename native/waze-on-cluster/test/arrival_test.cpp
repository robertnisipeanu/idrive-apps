// SPDX-License-Identifier: GPL-3.0-or-later
/* Host test of the arrival time and the time left (arrival.h): a
 * finalDestinationInfo payload laid out as the interface definition says
 * gives its "HH:MM", zero-padded, with the rest of the struct after the
 * fixed part or without it; none for a payload shorter than the fixed part,
 * time.invalid set, an hour, minute or second out of range, a Bool that is
 * neither 0 nor 1, or a valid date out of range; an invalid date alone
 * changes nothing. The time left in minutes, then hours and minutes, none
 * for 0 s, more than a few days or no arrival time. What the card shows
 * kept at a route's start, before or after the payload, and dropped when
 * guidance passes between CarPlay and Android Auto, either way, or stops. */
#include <cstdio>
#include <string>
#include <vector>

#include "arrival.h"

using namespace woc;

static int failures;

static void ok(const char *name, bool cond)
{
    std::printf("%-4s %s\n", cond ? "ok" : "FAIL", name);
    if (!cond) failures++;
}

namespace {

/* The fixed part: a delay of 0, travelTime 1260 s, offsets included
 * (UTC+1, no daylight saving), 2026-12-05, then the time. */
std::vector<uint8_t> payload(uint8_t hour, uint8_t minute, uint8_t seconds = 0, uint8_t time_invalid = 0)
{
    return {0, 0, 0, 0,          /* delayTime */
            0, 0, 0, 1,          /* delayStatus GREEN */
            0, 0, 0x04, 0xEC,    /* travelTime 1260 */
            1, 0, 60, 0, 0,      /* timeOffset: valid, +60, 0 */
            0, 0x07, 0xEA, 12, 5,   /* date: valid, 2026-12-05 */
            time_invalid, hour, minute, seconds};
}

std::string at(const std::vector<uint8_t> &p) { return arrival_time(p.data(), p.size()); }

/* p with travelTime s */
std::vector<uint8_t> travel(std::vector<uint8_t> p, uint32_t s)
{
    p[8] = (uint8_t)(s >> 24);
    p[9] = (uint8_t)(s >> 16);
    p[10] = (uint8_t)(s >> 8);
    p[11] = (uint8_t)s;
    return p;
}

std::string left(const std::vector<uint8_t> &p) { return time_left(p.data(), p.size()); }

}  // namespace

int main()
{
    std::vector<uint8_t> p = payload(14, 5, 30);
    ok("the fixed part: its size", p.size() == kArrivalFixedBytes);
    ok("14:05:30 as 14:05", at(p) == "14:05");
    ok("zero-padded: 09:07", at(payload(9, 7)) == "09:07");
    ok("midnight and the last minute", at(payload(0, 0)) == "00:00" && at(payload(23, 59, 59)) == "23:59");
    std::vector<uint8_t> whole = p;
    const uint8_t rest[] = {0, 0, 0, 10, 0xEF, 0xBB, 0xBF, '2', '1', ',', '5', 0, 0, 0, 0, 1};   /* "21,5" km, ... */
    whole.insert(whole.end(), rest, rest + sizeof rest);
    ok("the rest of the struct after it: the same", at(whole) == "14:05");

    ok("no payload: none", arrival_time(nullptr, 0).empty());
    ok("one byte short of the fixed part: none", arrival_time(p.data(), p.size() - 1).empty());
    ok("only the travel time: none", arrival_time(p.data(), 12).empty());
    ok("time.invalid: none", at(payload(14, 5, 0, 1)).empty());
    ok("hour 24: none", at(payload(24, 0)).empty());
    ok("minute 60: none", at(payload(12, 60)).empty());
    ok("second 60: none", at(payload(12, 0, 60)).empty());
    std::vector<uint8_t> b = p;
    b[12] = 7;
    ok("timeOffset.valid neither 0 nor 1 (another layout): none", at(b).empty());
    b = p;
    b[17] = 0xFF;
    ok("date.invalid neither 0 nor 1: none", at(b).empty());
    b = p;
    b[22] = 2;
    ok("time.invalid neither 0 nor 1: none", at(b).empty());
    b = p;
    b[20] = 13;
    ok("a valid date in month 13: none", at(b).empty());
    b = p;
    b[21] = 0;
    ok("a valid date on day 0: none", at(b).empty());
    b = p;
    b[17] = 1;
    b[20] = 0;
    b[21] = 0;
    ok("an invalid date alone: the time still shown", at(b) == "14:05");
    std::vector<uint8_t> garbage(64, 0xA5);
    ok("garbage: none", at(garbage).empty());

    /* the time left, from travelTime */
    ok("time left: 1260 s as 21 min", left(p) == "21 min");
    ok("time left: whole minutes rounded, 1 min at least", left(travel(p, 749)) == "12 min" && left(travel(p, 750)) == "13 min" &&
                                                             left(travel(p, 10)) == "1 min");
    ok("time left: under an hour in minutes", left(travel(p, 59 * 60)) == "59 min");
    ok("time left: from an hour, hours and minutes", left(travel(p, 3570)) == "1 h 00" && left(travel(p, 3900)) == "1 h 05" &&
                                                         left(travel(p, 23 * 3600 + 59 * 60)) == "23 h 59");
    ok("time left: none for 0 s or more than a few days", left(travel(p, 0)).empty() &&
                                                            left(travel(p, kMaxTravelSeconds + 1)).empty() &&
                                                            left(travel(p, 0xFFFFFFFFu)).empty() &&
                                                            left(travel(p, kMaxTravelSeconds)) == "96 h 00");
    ok("time left: none without an arrival time to show", left(payload(14, 5, 0, 1)).empty() &&
                                                            time_left(p.data(), p.size() - 1).empty());

    /* what the card shows across the navigation's changes */
    {
        ArrivalShown a;
        ok("shown: a payload's time and time left", a.set(p.data(), p.size()) && a.time() == "14:05" && a.left() == "21 min");
        ok("shown: the same payload again changes nothing", !a.set(p.data(), p.size()));
        a.provider(0, 1);
        ok("shown: kept when a route starts after it came (provider 0 to CarPlay)", a.time() == "14:05" && a.left() == "21 min");
        a.provider(1, 2);
        ok("shown: dropped when guidance passes from CarPlay to Android Auto", a.time().empty() && a.left().empty());
        a.set(p.data(), p.size());
        a.provider(2, 1);
        ok("shown: dropped when it passes from Android Auto to CarPlay", a.time().empty());
        ArrivalShown b;
        b.provider(-1, 0);
        b.provider(0, 2);
        b.set(p.data(), p.size());
        ok("shown: a route's start before the payload (not known, 0, then Android Auto): the payload's time",
           b.time() == "14:05");
        b.provider(2, 2);
        ok("shown: the same provider again keeps it", b.time() == "14:05");
        b.guiding(1, 1);
        ok("shown: still guiding keeps it", b.time() == "14:05");
        b.guiding(1, 0);
        ok("shown: dropped when the navigation stops guiding", b.time().empty() && b.left().empty());
        std::vector<uint8_t> bad = payload(14, 5, 0, 1);
        b.set(p.data(), p.size());
        ok("shown: an invalid time drops both", b.set(bad.data(), bad.size()) && b.time().empty() && b.left().empty());
    }

    std::printf("%s\n", failures ? "FAILED" : "all ok");
    return failures ? 1 : 0;
}
