// SPDX-License-Identifier: GPL-3.0-or-later
/* The arrival time and the time left the turn card shows (turn_card.h),
 * from the navigation's finalDestinationInfo: Guidance (SOME/IP 0xFB1A,
 * major 7, instance 0x0080), field event 0x8005 in eventgroup 0x0005, which
 * guidance_link.h receives.
 * carplay fills it from CarPlay's route guidance (its estimated time of
 * arrival and the time remaining), aapd from Android Auto's.
 *
 * The payload is the bare struct in CommonAPI's big-endian serialisation
 * (route_box.h), Bool a byte, an enum a u32. Its fixed part, as the unit's
 * interface definition (de_bmw_infotainment_navigation_guiding_Guidance)
 * lays it out:
 *
 *    0 u32 delayTime        4 u32 delayStatus      8 u32 travelTime (s left)
 *   12 u8  timeOffset.valid 13 i16 timeZoneOffset 15 i16 daylightSavingOffset
 *   17 u8  date.invalid     18 u16 year           20 u8 month   21 u8 day
 *   22 u8  time.invalid     23 u8  hour           24 u8 minute  25 u8 seconds
 *
 * then the distance and more, which the card does not need. The card shows
 * the hour and minute as they come (the offsets say what they include), and
 * travelTime as the time left. */
#ifndef WOC_ARRIVAL_H
#define WOC_ARRIVAL_H

#include <stddef.h>
#include <stdint.h>

#include <cstdio>
#include <string>

namespace woc {

const size_t kArrivalFixedBytes = 26;

/* The arrival time in a finalDestinationInfo payload as "HH:MM" (24-hour,
 * zero-padded), or "" when there is none to show: a payload shorter than
 * its fixed part, a Bool that is neither 0 nor 1 (laid out otherwise than
 * read here), time.invalid set, an hour, minute or second out of range, or
 * a valid date with a month or day out of range. */
inline std::string arrival_time(const uint8_t *p, size_t n)
{
    if (!p || n < kArrivalFixedBytes)
        return "";
    if (p[12] > 1 || p[17] > 1 || p[22] != 0)
        return "";
    const unsigned hour = p[23], minute = p[24], seconds = p[25];
    if (hour > 23 || minute > 59 || seconds > 59)
        return "";
    if (p[17] == 0 && (p[20] < 1 || p[20] > 12 || p[21] < 1 || p[21] > 31))
        return "";
    char out[8];
    std::snprintf(out, sizeof out, "%02u:%02u", hour, minute);
    return out;
}

/* At most this much time left reads as sane: a few days. */
const uint32_t kMaxTravelSeconds = 4 * 24 * 3600;

/* The time left to the destination (travelTime, the u32 at 8) as the card
 * shows it, in whole minutes rounded: "12 min" under an hour, "1 h 05" from
 * one; "" without an arrival time to show (arrival_time) or with a travel
 * time of 0 or more than kMaxTravelSeconds. "min" and "h" stay as they are
 * in every language: the card's font covers Latin, Greek and Cyrillic
 * only. */
inline std::string time_left(const uint8_t *p, size_t n)
{
    if (arrival_time(p, n).empty())
        return "";
    const uint32_t s = (uint32_t)p[8] << 24 | (uint32_t)p[9] << 16 | (uint32_t)p[10] << 8 | (uint32_t)p[11];
    if (s == 0 || s > kMaxTravelSeconds)
        return "";
    const unsigned minutes = (s + 30) / 60 > 0 ? (s + 30) / 60 : 1;
    char out[16];
    if (minutes < 60)
        std::snprintf(out, sizeof out, "%u min", minutes);
    else
        std::snprintf(out, sizeof out, "%u h %02u", minutes / 60, minutes % 60);
    return out;
}

/* What the card shows of the arrival (guidance_link.h): the last payload's
 * arrival time and time left, dropped when the navigation stops guiding or
 * guidance passes from one phone to another (guidingProvider from one
 * non-zero value to another: CarPlay to Android Auto), and kept at a
 * route's start (0 to a phone), whose payload may come just before. */
class ArrivalShown {
public:
    /* A finalDestinationInfo payload; true when what the card shows changed. */
    bool set(const uint8_t *p, size_t n)
    {
        const std::string time = arrival_time(p, n), left = time_left(p, n);
        const bool changed = time != time_ || left != left_;
        time_ = time;
        left_ = left;
        return changed;
    }
    /* The guiding as GuidedCard::guiding() says, before and after a change. */
    void guiding(int was, int now)
    {
        if (now == 0 && was != 0)
            clear();
    }
    /* guidingProvider before and after a change (-1: not known). */
    void provider(int before, int now)
    {
        if (before > 0 && now > 0 && before != now)
            clear();
    }
    void clear()
    {
        time_.clear();
        left_.clear();
    }
    const std::string &time() const { return time_; }
    const std::string &left() const { return left_; }

private:
    std::string time_, left_;
};

}  // namespace woc

#endif
