// SPDX-License-Identifier: MIT
// Copyright (c) 2026 MareXcodemaster and contributors (preload/LICENSE-multitouch.txt)
/* CarPlay multitouch (PATCH.md "CarPlay multitouch"): what libwocpatch.so's
 * touch hooks (wocpatch.c "CarPlay multitouch") hand to multitouch.c.
 *
 * The layouts are carplay 22.28.3's (sha256 ddb33e33...), read from its
 * code: one contact of BMW's touch frame (12 bytes), the frame its touch
 * reporter receives (a time, then a std::vector of contacts and the source)
 * and the std::vector of HID descriptor bytes its registration takes.
 * multitouch.c asserts the sizes it relies on. */
#ifndef MGU_MULTITOUCH_TOUCH_H
#define MGU_MULTITOUCH_TOUCH_H

#include <stdint.h>

struct contact {
    uint8_t id, pad;
    uint16_t x, y, pressure;
    uint32_t gesture;
};

struct touch_event {
    uint32_t time, pad;
    const struct contact *begin, *end, *capacity;
    uint32_t source;
};

struct descriptor_vector {
    const uint8_t *begin, *end, *capacity;
};

/* The factory routines the hooks wrap: the HID registration (control, name,
 * country, descriptor, vendor and product id, device name, device index),
 * the touch reporter (sink, frame), getCinemoCarPlayInfoPtr (the info the
 * SDK publishes), the SDK's setter that publishes it, and the status the
 * hooks record (wocpatch.c's touch_status). */
typedef void register_hid_fn(void *, const void *, uint32_t, const struct descriptor_vector *,
                             uint32_t, uint32_t, const void *, uint32_t);
typedef void touch_report_fn(void *, const struct touch_event *);
typedef const void *get_info_fn(void *);
typedef int publish_info_fn(void *, const void *);
typedef void touch_status_fn(const char *);

void mt_set_factory(touch_report_fn *report, register_hid_fn *registration, get_info_fn *info, touch_status_fn *status);
touch_report_fn mt_report;
register_hid_fn mt_register;
int mt_publish(void *wrapper, void *connection, publish_info_fn *publish);

#endif
