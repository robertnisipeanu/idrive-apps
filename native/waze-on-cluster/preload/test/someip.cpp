// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/* The program preload_test.sh drives libwocpatch.so's Android Auto hook
 * with: it plays aapd against the vsomeip stand-in (vsomeip.cpp). It binds
 * $WOC_GUIDANCE_SOCKET, sends through application_impl::send a
 * ProjectedModeGuiding (0xFB35) updateEventsOnRoute (13) of 300 bytes, a
 * request to another service, a passEventOnRoute (12) and a
 * setGuidanceState (9), then prints a line per datagram it received:
 *   someip method <m> version <v> bytes <n> <first byte hex>..<last byte hex>
 * and, last, the payload's use count after the sends (1: every reference
 * the hook took is given back). */
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <vector>

#include <vsomeip/message.hpp>
#include <vsomeip/payload.hpp>

namespace vsomeip_v3 {
class application_impl {
public:
    virtual ~application_impl();
    virtual void send(std::shared_ptr<message> m);
};
}  // namespace vsomeip_v3

std::shared_ptr<vsomeip_v3::message> make_message(uint16_t service, uint16_t method, const std::vector<uint8_t> &data);
vsomeip_v3::application_impl *make_app();

int main()
{
    const char *path = std::getenv("WOC_GUIDANCE_SOCKET");
    int fd = -1;
    if (path) {
        sockaddr_un a;
        std::memset(&a, 0, sizeof a);
        a.sun_family = AF_UNIX;
        std::strncpy(a.sun_path, path, sizeof a.sun_path - 1);
        unlink(path);
        fd = socket(AF_UNIX, SOCK_DGRAM | SOCK_NONBLOCK, 0);
        if (fd < 0 || bind(fd, reinterpret_cast<sockaddr *>(&a), sizeof a) != 0) {
            std::perror("bind");
            return 1;
        }
    }
    vsomeip_v3::application_impl *app = make_app();
    std::vector<uint8_t> events(300);
    for (size_t i = 0; i < events.size(); i++)
        events[i] = (uint8_t)i;
    auto update = make_message(0xFB35, 13, events);
    app->send(update);
    app->send(make_message(0x1234, 13, events));
    app->send(make_message(0xFB35, 12, {0, 0, 0, 1}));
    app->send(make_message(0xFB35, 9, {0, 0, 0, 2, 0, 0, 0, 1}));
    std::vector<uint8_t> b(70000);
    for (ssize_t n; fd >= 0 && (n = recv(fd, b.data(), b.size(), 0)) > 0;) {
        if (n < 16 || std::memcmp(b.data(), "WOCG", 4) != 0 || b[5] != 3) {
            std::printf("bad datagram\n");
            continue;
        }
        const unsigned len = b[12] | b[13] << 8 | b[14] << 16 | (unsigned)b[15] << 24;
        std::printf("someip method %u version %u bytes %u %02x..%02x\n", b[8] | b[9] << 8, b[10], len, len ? b[16] : 0,
                    len ? b[16 + len - 1] : 0);
    }
    std::printf("use count %ld\n", update->get_payload().use_count() - 1);
    if (path)
        unlink(path);
    return 0;
}
