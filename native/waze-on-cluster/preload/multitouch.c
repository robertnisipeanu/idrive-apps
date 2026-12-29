// SPDX-License-Identifier: MIT
// Copyright (c) 2026 MareXcodemaster and contributors (preload/LICENSE-multitouch.txt)
/* CarPlay multitouch (PATCH.md "CarPlay multitouch"): the touchscreen
 * CarPlay gives the phone as a two-finger digitizer instead of BMW's
 * single-touch one. Adapted from MareXcodemaster's patch/multitouch.c (MIT).
 *
 * libwocpatch.so's touch hooks (wocpatch.c "CarPlay multitouch") send three
 * of carplay's calls here:
 *
 *   - the HID registration of the touchscreen (device index 1): its 62-byte
 *     single-touch descriptor is replaced by a 129-byte one with two
 *     fingers, each with the screen's own X and Y maxima (mt_register);
 *   - the publication of the CarPlay info to the SDK, at the session's start
 *     and at each update: the descriptor the SDK was actually given decides
 *     whether the connection gets two-finger reports (mt_publish);
 *   - BMW's touch frames, which hold every finger on the glass: on the
 *     connection the two-finger descriptor was published to, they become
 *     two-finger reports, sent through the connection's own send-report
 *     call; on any other, they go to the factory reporter as they are
 *     (mt_report).
 *
 * Anything this does not recognise (another descriptor, a publication the
 * SDK refused, a frame it cannot read) leaves the factory path in charge.
 * The offsets are carplay 22.28.3's and its CarPlay SDK's, the only build
 * the hooks are applied to. */
#include "multitouch.h"

#include <errno.h>
#include <pthread.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

enum {
    CONTACTS = 2,                     /* fingers the descriptor declares */
    SLOT_BYTES = 6,                   /* per finger: index, touch, X, Y */
    REPORT_BYTES = CONTACTS * SLOT_BYTES,
    FACTORY_DESCRIPTOR_BYTES = 62,    /* BMW's single-touch descriptor */
    FINGER_X_MAX = 39,                /* in one finger's collection below */
    FINGER_Y_MAX = 52,
    /* The touch sink the factory reporter gets: its SDK connection, the
     * last contact and whether there is one, the screen's origin, and
     * whether a finger is down. */
    SINK_CONNECTION = 0x18,
    SINK_LAST_CONTACT = 0x20,
    SINK_HAS_CONTACT = 0x2c,
    SINK_ORIGIN_X = 0x40,
    SINK_ORIGIN_Y = 0x42,
    SINK_TOUCH_ACTIVE = 0x4a,
    SEND_REPORT_VTABLE_OFFSET = 0xc0, /* the connection's send-report call */
    TOUCH_DEVICE_INDEX = 1,
    GESTURE_RELEASE = 1,              /* a contact's gesture: 1 lifts the finger, */
    GESTURE_MAX = 2,                  /* above 2 is none this reads */
    MAX_FRAME_CONTACTS = 32,
    /* getCinemoCarPlayInfoPtr's info: the HID devices as given to the SDK,
     * 0x38 bytes each: the descriptor, its size and the device index. */
    INFO_HID_DEVICES = 0x88,
    INFO_HID_COUNT = 0x90,
    HID_ENTRY_SIZE = 0x38,
    HID_ENTRY_DESCRIPTOR = 0x10,
    HID_ENTRY_DESCRIPTOR_SIZE = 0x18,
    HID_ENTRY_INDEX = 0x30,
    MAX_HID_DEVICES = 16,
};

_Static_assert(sizeof(struct contact) == 12, "unexpected iDrive contact layout");
_Static_assert(offsetof(struct touch_event, begin) == 8, "unexpected iDrive event layout");

typedef int send_report_fn(void *, uint32_t, const uint8_t *, size_t);

/* A finger as the phone last saw it: valid while it has a slot, active
 * while it is down. */
struct slot {
    bool valid, active;
    uint8_t id;
    uint16_t x, y;
};

/* The connection the two-finger descriptor was published to, the
 * screen's size it declares, and the last report it was sent. */
struct receiver {
    void *connection;
    void *sink;
    uint16_t width, height;
    struct slot slots[CONTACTS];
    uint8_t previous[REPORT_BYTES];
    bool previous_valid;
};

static touch_report_fn *factory_report;
static register_hid_fn *register_hid;
static get_info_fn *get_info;
static touch_status_fn *set_status;
/* carplay's ApplicationPrivate owns one SDK connection. While it is being
 * published (publishing), its touch frames are dropped: the descriptor the
 * SDK takes is not known yet. */
static struct receiver published_touch;
static void *publishing;
static pthread_mutex_t touch_lock = PTHREAD_MUTEX_INITIALIZER;

/* One line to stderr (the journal) per outcome, so touch input never fills
 * it. The callers hold touch_lock. */
static void log_once(bool *logged, const char *message) {
    if (*logged) return;
    int saved = errno;
    *logged = true;
    (void)!write(STDERR_FILENO, message, strlen(message));
    errno = saved;
}

void mt_set_factory(touch_report_fn *report, register_hid_fn *registration, get_info_fn *info, touch_status_fn *status) {
    factory_report = report;
    register_hid = registration;
    get_info = info;
    set_status = status;
}

/* A contact's position on the screen, from its position on the glass. */
static uint16_t coordinate(uint16_t raw, uint16_t origin, uint16_t maximum) {
    int relative = (int)raw - origin;
    if (relative < 0) return 0;
    return relative > maximum ? maximum : (uint16_t)relative;
}

static void put16(uint8_t *out, uint16_t value) {
    out[0] = (uint8_t)value;
    out[1] = (uint8_t)(value >> 8);
}

static uint16_t get16(const uint8_t *in) {
    return (uint16_t)(in[0] | in[1] << 8);
}

/* Send both slots as one report, unless it repeats the last one the SDK
 * took. False when the SDK refused it: the next frame sends it again. */
static bool emit(struct receiver *receiver) {
    uint8_t report[REPORT_BYTES];
    for (unsigned i = 0; i < CONTACTS; ++i) {
        const struct slot *slot = &receiver->slots[i];
        uint8_t *out = report + i * SLOT_BYTES;
        out[0] = (uint8_t)i;
        out[1] = slot->valid && slot->active;
        put16(out + 2, slot->x);
        put16(out + 4, slot->y);
    }
    if (receiver->previous_valid && memcmp(receiver->previous, report, sizeof report) == 0) return true;

    const uint8_t *vtable;
    send_report_fn *send;
    static bool logged_success, logged_failure;
    memcpy(&vtable, receiver->connection, sizeof vtable);
    memcpy(&send, vtable + SEND_REPORT_VTABLE_OFFSET, sizeof send);
    int status = send(receiver->connection, TOUCH_DEVICE_INDEX, report, sizeof report);
    if (status) {
        if (!logged_failure) {
            char message[96];
            snprintf(message, sizeof message, "wocpatch: multitouch report rejected by the local SDK (0x%08x)\n",
                     (unsigned)status);
            log_once(&logged_failure, message);
        }
        return false;
    }
    log_once(&logged_success, "wocpatch: multitouch report accepted by the local SDK\n");
    memcpy(receiver->previous, report, sizeof report);
    receiver->previous_valid = true;
    return true;
}

/* The slot of a contact: the one its finger has, else a free one for a
 * finger that touches down. None for a third finger, or for the release
 * of a finger that has none. */
static struct slot *slot_for(struct slot slots[CONTACTS], const struct contact *contact) {
    struct slot *free_slot = NULL;
    for (unsigned i = 0; i < CONTACTS; ++i) {
        struct slot *slot = &slots[i];
        if (slot->valid && slot->id == contact->id) return slot->active || contact->gesture == GESTURE_RELEASE ? slot : NULL;
        if (!slot->valid && !free_slot) free_slot = slot;
    }
    if (!free_slot || contact->gesture == GESTURE_RELEASE) return NULL;
    free_slot->valid = true;
    free_slot->id = contact->id;
    return free_slot;
}

static void update_slot(struct receiver *receiver, struct slot *slot, const struct contact *contact,
                        uint16_t origin_x, uint16_t origin_y) {
    slot->x = coordinate(contact->x, origin_x, receiver->width);
    slot->y = coordinate(contact->y, origin_y, receiver->height);
    slot->active = contact->gesture != GESTURE_RELEASE;
}

/* BMW's frames hold every finger on the glass, stationary ones too, but
 * the frame that ends a pinch can leave out the finger lifted first. A
 * finger a frame leaves out is released where it was last reported. */
static void release_missing(struct slot slots[CONTACTS], const struct contact *contacts, size_t count) {
    for (unsigned i = 0; i < CONTACTS; ++i) {
        struct slot *slot = &slots[i];
        if (!slot->valid || !slot->active) continue;
        size_t index = 0;
        while (index < count && contacts[index].id != slot->id) ++index;
        if (index == count) slot->active = false;
    }
}

/* One of BMW's frames as two-finger reports. The sink's own state (the
 * last contact, whether a finger is down) is kept as the factory reporter
 * keeps it, for the rest of carplay that reads it. */
static void report_contacts(struct receiver *receiver, uint8_t *sink, const struct touch_event *event) {
    uintptr_t begin = (uintptr_t)event->begin;
    uintptr_t end = (uintptr_t)event->end;
    size_t bytes = end - begin;
    size_t count = bytes / sizeof(struct contact);
    struct slot *slots = receiver->slots;
    static bool logged_contacts, logged_multiple;
    if (end < begin || bytes % sizeof(struct contact) || count > MAX_FRAME_CONTACTS || (count && !begin)) return;
    if (count) log_once(&logged_contacts, "wocpatch: multitouch reporter received a touch frame\n");
    if (count > 1) log_once(&logged_multiple, "wocpatch: multitouch reporter received multiple contacts\n");
    if (receiver->sink != sink) {
        receiver->sink = sink;
        receiver->previous_valid = false;
        memset(slots, 0, sizeof receiver->slots);
    }

    uint16_t origin_x = get16(sink + SINK_ORIGIN_X);
    uint16_t origin_y = get16(sink + SINK_ORIGIN_Y);
    const struct contact *deferred[MAX_FRAME_CONTACTS];
    size_t deferred_count = 0;
    release_missing(slots, event->begin, count);
    for (size_t i = 0; i < count; ++i) {
        const struct contact *contact = &event->begin[i];
        if (contact->gesture > GESTURE_MAX) continue;
        struct slot *slot = slot_for(slots, contact);
        if (slot) {
            update_slot(receiver, slot, contact, origin_x, origin_y);
            continue;
        }
        /* A finger that touches down while both slots are taken waits for
         * this frame's releases; one that lifts again in the same frame
         * never gets a slot. */
        if (contact->gesture != GESTURE_RELEASE) {
            deferred[deferred_count++] = contact;
            continue;
        }
        for (size_t j = 0; j < deferred_count; ++j)
            if (deferred[j] && deferred[j]->id == contact->id) deferred[j] = NULL;
    }

    bool released = false;
    for (unsigned i = 0; i < CONTACTS; ++i) released |= slots[i].valid && !slots[i].active;
    bool delivered = emit(receiver);
    /* A slot is free again only once the phone took its release; then the
     * fingers that waited take the free slots, in a second report. */
    if (released && delivered) {
        for (unsigned i = 0; i < CONTACTS; ++i)
            if (slots[i].valid && !slots[i].active) slots[i].valid = false;
        for (size_t i = 0; i < deferred_count; ++i) {
            if (!deferred[i]) continue;
            struct slot *slot = slot_for(slots, deferred[i]);
            if (slot) update_slot(receiver, slot, deferred[i], origin_x, origin_y);
        }
        emit(receiver);
    }

    bool active = false;
    for (unsigned i = 0; i < CONTACTS; ++i) active |= slots[i].valid && slots[i].active;
    sink[SINK_TOUCH_ACTIVE] = active;
    if (count) {
        memcpy(sink + SINK_LAST_CONTACT, event->begin, sizeof(struct contact));
        sink[SINK_HAS_CONTACT] = 1;
    }
}

/* The touch reporter's hook: a frame for the published connection becomes
 * two-finger reports, any other goes to the factory reporter. */
void mt_report(void *sink, const struct touch_event *event) {
    void *connection;
    static bool logged_factory;
    memcpy(&connection, (uint8_t *)sink + SINK_CONNECTION, sizeof connection);
    pthread_mutex_lock(&touch_lock);
    if (connection && connection == publishing) {
        pthread_mutex_unlock(&touch_lock);
        return;
    }
    bool multitouch = connection && connection == published_touch.connection;
    if (multitouch && event) report_contacts(&published_touch, sink, event);
    if (!multitouch && event && event->begin != event->end)
        log_once(&logged_factory, "wocpatch: multitouch reporter forwarded a touch frame to the factory reporter\n");
    pthread_mutex_unlock(&touch_lock);
    if (!multitouch) factory_report(sink, event);
}

/* The descriptor: a touchscreen (Digitizers page) holding two fingers. */
static const uint8_t touchscreen_header[] = {0x05, 0x0d, 0x09, 0x04, 0xa1, 0x01};

/* One finger. Its 0..1 logical range comes before the transducer index, so
 * neither finger inherits the logical range of the Y before it. */
static const uint8_t finger[] = {
    0x05, 0x0d, 0x09, 0x22, 0xa1, 0x02,                                           /* Digitizers, Finger, logical collection */
    0x15, 0x00, 0x25, 0x01,                                                       /* logical range of the index and touch */
    0x09, 0x38, 0x75, 0x08, 0x95, 0x01, 0x81, 0x02,                               /* transducer index, 8 bits */
    0x09, 0x33, 0x75, 0x01, 0x95, 0x01, 0x81, 0x02,                               /* touch, 1 bit */
    0x75, 0x07, 0x95, 0x01, 0x81, 0x01,                                           /* padding, 7 bits */
    0x05, 0x01,                                                                   /* Generic Desktop */
    0x09, 0x30, 0x15, 0x00, 0x26, 0xff, 0x7f, 0x75, 0x10, 0x95, 0x01, 0x81, 0x02, /* X */
    0x09, 0x31, 0x15, 0x00, 0x26, 0xff, 0x7f, 0x75, 0x10, 0x95, 0x01, 0x81, 0x02, /* Y */
    0xc0,
};

enum { MULTITOUCH_DESCRIPTOR_BYTES = sizeof touchscreen_header + CONTACTS * sizeof finger + 1 };

static void build_descriptor(uint8_t *descriptor, uint16_t width, uint16_t height) {
    uint8_t *out = descriptor + sizeof touchscreen_header;
    memcpy(descriptor, touchscreen_header, sizeof touchscreen_header);
    for (unsigned i = 0; i < CONTACTS; ++i) {
        memcpy(out, finger, sizeof finger);
        put16(out + FINGER_X_MAX, width);
        put16(out + FINGER_Y_MAX, height);
        out += sizeof finger;
    }
    *out = 0xc0;
}

/* The touchscreen as the info about to be published describes it
 * (getCinemoCarPlayInfoPtr's HID devices): a receiver only when its
 * descriptor is our two-finger one, read from the info itself rather than
 * from what mt_register asked for. */
static struct receiver advertised_touch(void *connection, const uint8_t *info) {
    if (!connection || !info) return (struct receiver){0};
    const uint8_t *devices;
    size_t count;
    memcpy(&devices, info + INFO_HID_DEVICES, sizeof devices);
    memcpy(&count, info + INFO_HID_COUNT, sizeof count);
    for (size_t i = 0; devices && count <= MAX_HID_DEVICES && i < count; ++i) {
        const uint8_t *device = devices + i * HID_ENTRY_SIZE;
        uint32_t index;
        memcpy(&index, device + HID_ENTRY_INDEX, sizeof index);
        if (index != TOUCH_DEVICE_INDEX) continue;

        const uint8_t *descriptor;
        size_t size;
        memcpy(&descriptor, device + HID_ENTRY_DESCRIPTOR, sizeof descriptor);
        memcpy(&size, device + HID_ENTRY_DESCRIPTOR_SIZE, sizeof size);
        if (descriptor && size == MULTITOUCH_DESCRIPTOR_BYTES) {
            const uint8_t *first = descriptor + sizeof touchscreen_header;
            uint16_t width = get16(first + FINGER_X_MAX);
            uint16_t height = get16(first + FINGER_Y_MAX);
            uint8_t expected[MULTITOUCH_DESCRIPTOR_BYTES];
            build_descriptor(expected, width, height);
            if (width && height && !memcmp(descriptor, expected, sizeof expected))
                return (struct receiver){.connection = connection, .width = width, .height = height};
        }
        break;
    }
    return (struct receiver){0};
}

/* The publication's hook, at the session's start and at each update: the
 * factory's getCinemoCarPlayInfoPtr and the SDK's setter, as carplay calls
 * them, with the connection's frames held back meanwhile. Once the SDK took
 * the info, the connection gets two-finger reports when it holds our
 * descriptor ("active"), else factory touch ("descriptor-refused"). A
 * refused update keeps the publication before it. */
int mt_publish(void *wrapper, void *connection, publish_info_fn *publish) {
    const void *info = get_info(wrapper);
    struct receiver touch = advertised_touch(connection, info);
    static bool logged_published, logged_rejected;
    pthread_mutex_lock(&touch_lock);
    publishing = connection;
    pthread_mutex_unlock(&touch_lock);

    int status = publish(connection, info);
    pthread_mutex_lock(&touch_lock);
    if (status == 0) {
        published_touch = touch;
        set_status(touch.connection ? "active" : "descriptor-refused");
        if (touch.connection) log_once(&logged_published, "wocpatch: multitouch descriptor published to the touch-report connection\n");
    } else if (touch.connection) {
        set_status(published_touch.connection == connection ? "active" : "descriptor-refused");
        log_once(&logged_rejected, "wocpatch: multitouch descriptor publication rejected by the local SDK\n");
    }
    publishing = NULL;
    pthread_mutex_unlock(&touch_lock);
    return status;
}

/* The registration's hook: the touchscreen's factory descriptor, when it is
 * the 62-byte one BMW ships (its X and Y maxima at 0x27 and 0x34), is
 * registered as the two-finger one with the same maxima. Any other device,
 * or descriptor, is registered as it is. */
void mt_register(void *control, const void *name, uint32_t country,
                 const struct descriptor_vector *original, uint32_t vid, uint32_t pid,
                 const void *device_name, uint32_t index) {
    if (index != TOUCH_DEVICE_INDEX || !control) {
        register_hid(control, name, country, original, vid, pid, device_name, index);
        return;
    }

    const uint8_t *input = original ? original->begin : NULL;
    bool supported = input && (uintptr_t)original->end - (uintptr_t)input == FACTORY_DESCRIPTOR_BYTES &&
                     !memcmp(input, touchscreen_header, sizeof touchscreen_header) && input[0x26] == 0x26 && input[0x33] == 0x26;
    uint16_t width = supported ? get16(input + 0x27) : 0;
    uint16_t height = supported ? get16(input + 0x34) : 0;
    static bool logged_factory, logged_multitouch;
    if (!width || !height) {
        register_hid(control, name, country, original, vid, pid, device_name, index);
        pthread_mutex_lock(&touch_lock);
        log_once(&logged_factory, "wocpatch: multitouch kept the factory touch descriptor\n");
        pthread_mutex_unlock(&touch_lock);
        return;
    }

    uint8_t descriptor[MULTITOUCH_DESCRIPTOR_BYTES];
    const struct descriptor_vector replacement = {descriptor, descriptor + sizeof descriptor, descriptor + sizeof descriptor};
    build_descriptor(descriptor, width, height);
    /* The factory registration copies the descriptor before it returns, so
     * one on this stack is enough. */
    register_hid(control, name, country, &replacement, vid, pid, device_name, index);
    pthread_mutex_lock(&touch_lock);
    log_once(&logged_multitouch, "wocpatch: multitouch supplied the 129-byte two-contact HID descriptor\n");
    pthread_mutex_unlock(&touch_lock);
}
