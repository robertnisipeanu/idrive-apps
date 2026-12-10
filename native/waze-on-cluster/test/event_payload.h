// SPDX-License-Identifier: GPL-3.0-or-later
/* Route box events laid out byte for byte as a car sent them, for the host
 * tests (route_box_test.cpp, guidance_hook_test.cpp). */
#ifndef WOC_TEST_EVENT_PAYLOAD_H
#define WOC_TEST_EVENT_PAYLOAD_H

#include <cstring>
#include <string>
#include <vector>

#include "route_box.h"

namespace woc_test {

using namespace woc;

/* A payload in CommonAPI's big-endian serialisation. */
struct Payload {
    std::vector<uint8_t> b;

    Payload &u8(uint8_t v)
    {
        b.push_back(v);
        return *this;
    }
    Payload &u32(uint32_t v)
    {
        for (int s = 24; s >= 0; s -= 8)
            b.push_back((uint8_t)(v >> s));
        return *this;
    }
    Payload &f64(double d)
    {
        uint64_t v;
        std::memcpy(&v, &d, sizeof v);
        for (int s = 56; s >= 0; s -= 8)
            b.push_back((uint8_t)(v >> s));
        return *this;
    }
    Payload &zeros(size_t n)
    {
        b.insert(b.end(), n, 0);
        return *this;
    }
    Payload &raw(const Payload &p)
    {
        b.insert(b.end(), p.b.begin(), p.b.end());
        return *this;
    }
    /* a u32 length over the BOM, the text and a NUL */
    Payload &str(const std::string &s)
    {
        u32((uint32_t)(s.size() + 4));
        b.push_back(0xEF);
        b.push_back(0xBB);
        b.push_back(0xBF);
        b.insert(b.end(), s.begin(), s.end());
        b.push_back(0);
        return *this;
    }
    /* a screen: its name, its header and its events */
    Payload &screen(const std::string &name, const std::vector<Payload> &events)
    {
        str(name);
        size_t bytes = 0;
        uint8_t shown = 0;
        for (const Payload &e : events) {
            bytes += e.b.size();
            shown += e.b.size() >= 8 && e.b[7] != kRouteBoxEmpty;
        }
        u32(2).u32(0).u32(0).u8(shown).u32((uint32_t)bytes);
        for (const Payload &e : events)
            raw(e);
        return *this;
    }
};

/* a union: its length, its tag (the event's kind), its bytes */
inline Payload event(uint32_t kind, const Payload &data)
{
    Payload p;
    p.u32((uint32_t)data.b.size()).u32(kind).raw(data);
    return p;
}

/* the bytes of a turn or a destination up to its direction, as a car sent
 * them: lead is 2 for the first event, 1 for the ones after */
inline Payload head(const std::string &distance, uint32_t unit, const std::string &text, uint32_t lead)
{
    Payload d;
    d.u32(0).u32(1).f64(600).u8(0).u32(8).u32(1).zeros(8);
    d.str(distance).u32(unit).f64(1.0);
    const uint32_t s = (uint32_t)text.size() + 8;   /* the text string's bytes */
    d.u32(s + 8).u32(s).u32(1).str(text);
    d.zeros(16).u32(lead).u32(4).u32(1).zeros(12);
    return d;
}

inline Payload turn(const std::string &distance, uint32_t unit, const std::string &text, uint32_t direction,
             uint32_t lead = 2)
{
    Payload d = head(distance, unit, text, lead);
    d.u32(direction).u32(4).u32(1).zeros(8);
    return event(kRouteBoxTurn, d);
}

inline Payload fork(const std::string &distance, uint32_t unit, const std::string &text, uint32_t direction,
             uint32_t lead = 2)
{
    Payload d = head(distance, unit, text, lead);
    d.u32(direction).u32(4).u32(1).zeros(8);
    return event(kRouteBoxFork, d);
}

/* where a turn's direction is: the exit's angle (u16) and number (u8), then
 * a u32 (2) and its own 4, 1 */
inline Payload roundabout(const std::string &distance, uint32_t unit, const std::string &text, uint16_t angle,
                   uint8_t exit, uint32_t side = 2, uint32_t lead = 2)
{
    Payload d = head(distance, unit, text, lead);
    d.u8((uint8_t)(angle >> 8)).u8((uint8_t)angle).u8(exit).u32(side).u32(4).u32(1).zeros(4);
    return event(kRouteBoxRoundabout, d);
}

inline Payload destination(const std::string &distance, uint32_t unit, const std::string &text, uint32_t side,
                    uint32_t lead = 2)
{
    Payload d = head(distance, unit, text, lead);
    d.u32(side).u8(1).zeros(4);
    for (int i = 0; i < 3; i++)
        d.u32(4).u32(1).u32(0);
    return event(kRouteBoxDestination, d);
}

inline Payload empty_slot()
{
    Payload d;
    d.u32(0).u32(0).f64(0).u8(0).u32(8).u32(1).zeros(8).u32(0);
    return event(kRouteBoxEmpty, d);
}

}  // namespace woc_test

#endif
