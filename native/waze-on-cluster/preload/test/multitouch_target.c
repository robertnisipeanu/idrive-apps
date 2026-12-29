// SPDX-License-Identifier: GPL-3.0-or-later
/* The program multitouch_test.sh preloads the touch hooks' test build
 * (libwocpatch-multitouch.so) into: a PIE whose stand-ins for carplay's four
 * sites (multitouch_targets.S) branch to stand-ins of the factory routines
 * below, with the layouts multitouch.c reads (the sink, the CarPlay info's
 * HID devices, the connection's send-report call).
 *   multitouch-target dump
 *                 the sites as "<name> <vaddr hex> <file offset hex> <bytes hex>"
 *   multitouch-target
 *                 registers, publishes and touches as carplay would, and
 *                 checks each report the hooks send; "multitouch map=<n>"
 *                 when the hooks were in, "stock map=<n>" when every frame
 *                 went to the factory reporter (n: the map site's immediate,
 *                 7 as built, which a Maps plan edits) */
#define _GNU_SOURCE
#include "multitouch.h"

#include <assert.h>
#include <link.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>

extern void fixture_touch(void *, const struct touch_event *);
extern register_hid_fn fixture_register;
extern int fixture_publish_start(void *, void *, publish_info_fn *);
extern int fixture_publish_update(void *, void *, publish_info_fn *);
extern int fixture_map(void);
extern const unsigned char fixture_register_call[], fixture_publish_start_call[], fixture_publish_update_call[];
extern const unsigned char fixture_map_immediate[], fixture_touch_alternate[];
void fixture_stock_touch(void *sink, const struct touch_event *event);

struct fixture_hid {
    uint8_t reserved[0x10];
    const uint8_t *descriptor;
    size_t size;
    uint8_t reserved2[0x10];
    uint32_t index;
    uint32_t padding;
};

struct fixture_info {
    uint8_t reserved[0x88];
    const struct fixture_hid *devices;
    size_t count;
};

_Static_assert(offsetof(struct fixture_info, devices) == 0x88, "wrong fixture device table");
_Static_assert(offsetof(struct fixture_info, count) == 0x90, "wrong fixture device count");
_Static_assert(sizeof(struct fixture_hid) == 0x38, "wrong fixture device stride");
_Static_assert(offsetof(struct fixture_hid, index) == 0x30, "wrong fixture device index");

static unsigned stock_touches;
static uint8_t other_descriptor[62];
static uint8_t registered[129];
static size_t registered_size;
static uint8_t reports[16][12];
static size_t report_count;
static bool reject_next_report;
static bool reject_publication;
static void *expected_connection;
static struct fixture_hid devices[] = {
    {.index = 2, .descriptor = other_descriptor},
    {.index = 1, .descriptor = registered},
};
static struct fixture_info configuration = {.devices = devices, .count = 2};

void fixture_stock_touch(void *sink, const struct touch_event *event) {
    assert(sink && event);
    ++stock_touches;
}

void fixture_stock_register(void *control, const void *name, uint32_t country,
                            const struct descriptor_vector *descriptor, uint32_t vid, uint32_t pid,
                            const void *device_name, uint32_t index) {
    assert(control == &configuration && name && device_name && country == 42 && vid == 3 && pid == 4);
    assert(index == 1 || index == 2);
    assert(descriptor->end == descriptor->capacity);
    registered_size = (size_t)(descriptor->end - descriptor->begin);
    assert(registered_size <= (index == 1 ? sizeof registered : sizeof other_descriptor));
    devices[2 - index].size = registered_size;
    memcpy(index == 1 ? registered : other_descriptor, descriptor->begin, registered_size);
}

const void *fixture_get_info(void *wrapper) {
    assert(wrapper == &configuration);
    return wrapper;
}

static int fixture_stock_publish(void *connection, const void *info) {
    assert(connection == expected_connection && info == &configuration);
    return reject_publication ? -31 : 0;
}

static int send_report(void *connection, uint32_t device, const uint8_t *report, size_t size) {
    assert(connection && device == 1 && size == 12);
    assert(report_count < sizeof reports / sizeof reports[0]);
    memcpy(reports[report_count++], report, size);
    if (reject_next_report) {
        reject_next_report = false;
        return -42;
    }
    return 0;
}

static int first_object(struct dl_phdr_info *info, size_t size, void *data) {
    (void)size;
    *(struct dl_phdr_info *)data = *info;
    return 1;
}

/* A site as its virtual address, file offset and bytes. */
static void dump(const struct dl_phdr_info *self, const char *name, const void *at, size_t len) {
    ElfW(Addr) vaddr = (ElfW(Addr))at - self->dlpi_addr;
    for (int i = 0; i < self->dlpi_phnum; i++) {
        const ElfW(Phdr) *p = &self->dlpi_phdr[i];
        if (p->p_type != PT_LOAD || vaddr < p->p_vaddr || vaddr - p->p_vaddr >= p->p_filesz) continue;
        printf("%s %lx %lx ", name, (unsigned long)vaddr, (unsigned long)(p->p_offset + vaddr - p->p_vaddr));
        for (size_t j = 0; j < len; j++) printf("%02x", ((const unsigned char *)at)[j]);
        printf("\n");
        return;
    }
}

int main(int argc, char **argv) {
    if (argc > 1 && strcmp(argv[1], "dump") == 0) {
        struct dl_phdr_info self;
        dl_iterate_phdr(first_object, &self);
        dump(&self, "touch", (const void *)fixture_touch, 5);
        dump(&self, "register", fixture_register_call, 5);
        dump(&self, "publish_start", fixture_publish_start_call, 14);
        dump(&self, "publish_update", fixture_publish_update_call, 14);
        dump(&self, "map", fixture_map_immediate, 4);
        dump(&self, "stock_touch", (const void *)fixture_stock_touch, 5);
        dump(&self, "touch_alternate", fixture_touch_alternate, 5);
        return 0;
    }

    uint8_t descriptor[62] = {0x05, 0x0d, 0x09, 0x04, 0xa1, 0x01,
                             [0x26] = 0x26, [0x27] = 0xe8, [0x28] = 0x03,
                             [0x33] = 0x26, [0x34] = 0xf4, [0x35] = 0x01};
    struct descriptor_vector original = {descriptor, descriptor + sizeof descriptor, descriptor + sizeof descriptor};
    uint8_t sink[0x50] = {[0x40] = 100, [0x42] = 20};
    struct contact contacts[] = {
        {.id = 4, .x = 90, .y = 120, .gesture = 0},
        {.id = 7, .x = 1500, .y = 600, .gesture = 0},
    };
    struct touch_event event = {.begin = contacts, .end = contacts + 2, .capacity = contacts + 2};
    typedef int (*send_fn)(void *, uint32_t, const uint8_t *, size_t);
    send_fn vtable[0xc0 / sizeof(send_fn) + 1] = {[0xc0 / sizeof(send_fn)] = send_report};
    void *connection = vtable;
    void *connection_ptr = &connection;

    expected_connection = connection_ptr;
    memcpy(sink + 0x18, &connection_ptr, sizeof connection_ptr);
    fixture_touch(sink, &event);
    assert(stock_touches == 1 && report_count == 0);
    stock_touches = 0;
    fixture_register(&configuration, "name", 42, &original, 3, 4, "device", 2);
    assert(registered_size == sizeof descriptor);
    fixture_register(&configuration, "name", 42, &original, 3, 4, "device", 1);
    event.end = contacts + 1;
    fixture_touch(sink, &event);
    assert(stock_touches == 1 && report_count == 0);
    stock_touches = 0;
    assert(fixture_publish_start(&configuration, connection_ptr, fixture_stock_publish) == 0);
    fixture_touch(sink, &event);

    /* Without the hooks every frame went to the factory reporter. */
    if (stock_touches) {
        assert(registered_size == sizeof descriptor && report_count == 0);
        printf("stock map=%d\n", fixture_map());
        return 0;
    }

    static const uint8_t tap[] = {0, 1, 0, 0, 100, 0, 1, 0, 0, 0, 0, 0};
    static const uint8_t expected[] = {0, 1, 0, 0, 100, 0, 1, 1, 0xe8, 3, 0xf4, 1};
    static const uint8_t index_range[] = {0x15, 0x00, 0x25, 0x01, 0x09, 0x38};

    assert(report_count == 1 && !memcmp(reports[0], tap, sizeof tap));
    event.end = event.begin;
    fixture_touch(sink, &event);
    assert(report_count == 2 && reports[1][0] == 0 && reports[1][1] == 0 && reports[1][7] == 0);

    report_count = 0;
    event.end = contacts + 2;
    fixture_touch(sink, &event);

    assert(registered_size == sizeof registered);
    assert(!memcmp(registered + 12, index_range, sizeof index_range));
    assert(!memcmp(registered + 73, index_range, sizeof index_range));
    assert(registered[45] == 0xe8 && registered[46] == 3);
    assert(registered[58] == 0xf4 && registered[59] == 1);
    assert(registered[106] == 0xe8 && registered[107] == 3);
    assert(registered[119] == 0xf4 && registered[120] == 1);
    assert(report_count == 1 && !memcmp(reports[0], expected, sizeof expected));
    assert(sink[0x4a] == 1 && sink[0x2c] == 1);
    assert(!memcmp(sink + 0x20, contacts, sizeof contacts[0]));
    fixture_touch(sink, &event);
    assert(report_count == 1);
    contacts[0].gesture = 1;
    fixture_touch(sink, &event);
    assert(report_count == 2 && reports[1][1] == 0 && reports[1][7] == 1);
    assert(sink[0x4a] == 1);
    event.end = event.begin;
    fixture_touch(sink, &event);
    assert(report_count == 3 && reports[2][1] == 0 && reports[2][7] == 0);
    assert(sink[0x4a] == 0);
    contacts[0].gesture = 0;
    event.end = contacts + 1;
    fixture_touch(sink, &event);
    assert(report_count == 4 && reports[3][1] == 1 && reports[3][7] == 0);

    event.end = contacts + 2;
    fixture_touch(sink, &event);
    assert(report_count == 5 && reports[4][1] == 1 && reports[4][7] == 1);

    struct contact turnover[] = {
        {.id = 8, .x = 150, .y = 120},
        {.id = 4, .x = 90, .y = 120, .gesture = 1},
        {.id = 7, .x = 1500, .y = 600, .gesture = 2},
    };

    event.begin = turnover;
    event.end = event.capacity = turnover + 3;
    fixture_touch(sink, &event);
    assert(report_count == 7 && reports[5][1] == 0 && reports[5][7] == 1);
    assert(reports[6][1] == 1 && reports[6][2] == 50 && reports[6][7] == 1);

    turnover[0].gesture = 1;
    turnover[1] = (struct contact){.id = 9, .x = 160, .y = 120};
    fixture_touch(sink, &event);
    assert(report_count == 9 && reports[7][1] == 0 && reports[7][7] == 1);
    assert(reports[8][1] == 1 && reports[8][2] == 60 && reports[8][7] == 1);

    struct contact cancelled[] = {
        {.id = 10, .x = 170, .y = 120},
        {.id = 10, .x = 170, .y = 120, .gesture = 1},
        {.id = 9, .x = 160, .y = 120, .gesture = 1},
        {.id = 7, .x = 1500, .y = 600, .gesture = 2},
    };

    event.begin = cancelled;
    event.end = event.capacity = cancelled + 4;
    fixture_touch(sink, &event);
    assert(report_count == 10 && reports[9][1] == 0 && reports[9][7] == 1);

    struct contact rejected_release = {.id = 7, .x = 1500, .y = 600, .gesture = 1};

    event.begin = &rejected_release;
    event.end = event.capacity = &rejected_release + 1;
    reject_next_report = true;
    fixture_touch(sink, &event);
    assert(report_count == 11 && reports[10][7] == 0);
    fixture_touch(sink, &event);
    assert(report_count == 12 && !memcmp(reports[10], reports[11], sizeof reports[10]));
    fixture_touch(sink, &event);
    assert(report_count == 12);

    uint8_t other_sink[sizeof sink];
    void *other_connection = vtable;
    void *other_ptr = &other_connection;

    memcpy(other_sink, sink, sizeof sink);
    memcpy(other_sink + 0x18, &other_ptr, sizeof other_ptr);
    fixture_touch(other_sink, &event);
    assert(stock_touches == 1 && report_count == 12);

    reject_publication = true;
    assert(fixture_publish_update(&configuration, connection_ptr, fixture_stock_publish) == -31);
    fixture_touch(sink, &event);
    assert(stock_touches == 1 && report_count == 12);
    reject_publication = false;

    /* BMW can omit one finger from the frame that ends a pinch. */
    struct contact pinch[] = {{.id = 1, .x = 110, .y = 120}, {.id = 2, .x = 150, .y = 140}};

    report_count = 0;
    event.begin = pinch;
    event.end = event.capacity = pinch + 2;
    fixture_touch(sink, &event);
    assert(report_count == 1 && reports[0][1] == 1 && reports[0][7] == 1);
    pinch[0].gesture = 1;
    event.end = pinch + 1;
    fixture_touch(sink, &event);
    assert(report_count == 2 && reports[1][1] == 0 && reports[1][7] == 0);
    assert(reports[1][8] == 50 && reports[1][10] == 120);
    assert(sink[0x4a] == 0);

    /* A finger still present on lift stays down. A later one-finger
     * frame releases that old contact before the next gesture. */
    pinch[0].gesture = 0;
    event.end = pinch + 2;
    fixture_touch(sink, &event);
    assert(report_count == 3 && reports[2][1] == 1 && reports[2][7] == 1);
    pinch[0].gesture = 1;
    pinch[1].gesture = 2;
    fixture_touch(sink, &event);
    assert(report_count == 4 && reports[3][1] == 0 && reports[3][7] == 1);
    pinch[0].gesture = 0;
    event.end = pinch + 1;
    fixture_touch(sink, &event);
    assert(report_count == 5 && reports[4][1] == 1 && reports[4][7] == 0);
    pinch[0].gesture = 1;
    fixture_touch(sink, &event);
    assert(report_count == 6 && reports[5][1] == 0 && reports[5][7] == 0);

    original.end = original.capacity = descriptor + sizeof descriptor - 1;
    fixture_register(&configuration, "name", 42, &original, 3, 4, "device", 1);
    assert(registered_size == sizeof descriptor - 1);
    assert(fixture_publish_update(&configuration, connection_ptr, fixture_stock_publish) == 0);
    fixture_touch(sink, &event);
    assert(stock_touches == 2 && report_count == 6);

    printf("multitouch map=%d\n", fixture_map());
    return 0;
}
