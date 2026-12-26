// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/* Host test for the map's shared pictures (picture_share.h) through the
 * header tools copy (map_pictures.h): no file while nobody reads; a picture
 * whole, its planes and fields; nothing of the map while it is not shown;
 * the current picture for a reader that joins; a layout's size and a part;
 * an overwritten picture told apart, also by a reader racing the writer; a
 * reader that never reads dropped without holding up the others; the end of
 * the service and its next run. */
#include <atomic>
#include <cstdio>
#include <cstdlib>
#include <fcntl.h>
#include <string>
#include <sys/stat.h>
#include <thread>
#include <unistd.h>
#include <vector>

#include "../include/waze_on_cluster/map_pictures.h"
#include "../src/picture_share.h"
#include "check.h"

using namespace woc;

static void turn(PictureShare *s)
{
    std::vector<pollfd> fds(2, pollfd{-1, 0, 0});   /* others' before it */
    s->poll_fds(&fds);
    ::poll(fds.data(), fds.size(), 0);
    s->poll(fds, 2);
}

static std::vector<uint8_t> atlas(uint32_t w, uint32_t h, uint8_t y, uint8_t u, uint8_t v)
{
    std::vector<uint8_t> a((size_t)w * h, y);
    for (uint32_t r = 0; r < h / 2; r++) {
        a.insert(a.end(), w / 2, u);
        a.insert(a.end(), w / 2, v);
    }
    return a;
}

static bool there(const std::string &path)
{
    struct stat st;
    return stat(path.c_str(), &st) == 0;
}

static bool is(const MapPicture &p, uint8_t y, uint8_t u, uint8_t v)
{
    const uint32_t s = p.stride;
    return p.y[0] == y && p.y[(size_t)s * (p.h - 1) + p.w - 1] == y && p.u[0] == u &&
           p.u[(size_t)s * (p.h / 2 - 1) + p.w / 2 - 1] == u && p.v[0] == v &&
           p.v[(size_t)s * (p.h / 2 - 1) + p.w / 2 - 1] == v;
}

int main()
{
    char dir[] = "/tmp/picture_share_XXXXXX";
    if (!mkdtemp(dir))
        return 1;
    const std::string base = std::string(dir) + "/pictures", sock = base + ".sock";
    std::string err;
    const OutputPart whole;
    MapPicture p;
    MapPictures late;
    {
        PictureShare s(base, "");
        ok("listens", s.listen(&err));
        struct stat st;
        ok("the socket for its owner and group", stat(sock.c_str(), &st) == 0 && (st.st_mode & 0777) == 0660);
        turn(&s);
        ok("nobody reads: no file, no pictures wanted", !s.wanted() && !there(base));
        s.put(atlas(64, 32, 1, 2, 3), 64, 32, whole, 1, 1);
        ok("a picture nobody asked for goes nowhere", s.empty() && !there(base));

        MapPictures a;
        ok("a reader connects", a.connect(sock.c_str()));
        turn(&s);
        ok("pictures wanted, the file read-only for the group",
           s.wanted() && s.empty() && stat(base.c_str(), &st) == 0 && (st.st_mode & 0777) == 0640);
        ok("no picture yet", !a.read(&p) && a.connected() && !a.shown());

        s.put(atlas(1088, 480, 10, 20, 30), 1088, 480, whole, 7, 1234);
        ok("not shown yet: not told", !a.read(&p));
        s.set_shown(true);
        ok("a picture, whole", a.read(&p) && a.shown() && is(p, 10, 20, 30) && a.intact(p));
        ok("its fields", p.w == 1088 && p.h == 480 && p.stride == 1088 && p.id == 7 && p.time_ms == 1234 && p.part_w == 0);
        s.set_shown(true);
        ok("told once", !a.read(&p));

        MapPictures b;
        b.connect(sock.c_str());
        turn(&s);
        MapPicture q;
        ok("a second reader gets the current one at once", b.read(&q) && q.seq == p.seq && is(q, 10, 20, 30));

        s.put(atlas(1920, 720, 40, 50, 60), 1920, 720, whole, 8, 2);
        s.set_shown(true);
        ok("a layout's size, to both", a.read(&p) && b.read(&q) && p.w == 1920 && p.h == 720 && is(p, 40, 50, 60) &&
                                           is(q, 40, 50, 60) && a.intact(p) && b.intact(q));
        OutputPart part;
        part.x = 100; part.y = 20; part.w = 600; part.h = 300; part.dw = 300; part.dh = 150;
        s.put(atlas(300, 150, 1, 2, 3), 300, 150, part, 9, 3);
        s.set_shown(true);
        ok("a part, with where it is", a.read(&p) && p.w == 300 && p.h == 150 && p.part_x == 100 && p.part_y == 20 &&
                                           p.part_w == 600 && p.part_h == 300);

        for (int i = 0; i < 3; i++)
            s.put(atlas(64, 32, 1, 1, 1), 64, 32, whole, 10, 4);
        ok("kept for three more", a.intact(p));
        s.put(atlas(64, 32, 1, 1, 1), 64, 32, whole, 10, 4);
        ok("then overwritten, and told so", !a.intact(p));

        s.set_shown(false);
        ok("the map gone", !a.read(&p) && !a.shown() && a.connected());
        MapPictures c;
        c.connect(sock.c_str());
        turn(&s);
        ok("a reader joining then gets no old picture", !c.read(&p) && c.connected() && !c.shown());
        s.set_shown(true);
        ok("nor when it is back, before a new one", !c.read(&p) && c.shown() && s.empty());
        s.put(atlas(64, 32, 5, 6, 7), 64, 32, whole, 11, 5);
        s.set_shown(true);
        ok("which it gets", c.read(&p) && p.id == 11 && is(p, 5, 6, 7));

        std::vector<uint8_t> small = atlas(64, 32, 9, 9, 9);
        s.put(small, 64, 32, whole, 12, 6);
        s.set_shown(true);
        s.set_shown(false);
        s.set_shown(true);
        ok("a picture from before the map went and came back is not the map's", !c.read(&p) && c.shown());
        s.put(small, 128, 32, whole, 12, 6);
        s.put(std::vector<uint8_t>(PictureShare::kSlotBytes), 1920, 730, whole, 12, 6);
        s.set_shown(true);
        ok("a buffer of another size is not shared", !c.read(&p));

        b.close();
        c.close();
        turn(&s);
        ok("the others leave, one stays", s.wanted() && there(base));

        /* one that never reads its socket */
        MapPictures stuck;
        stuck.connect(sock.c_str());
        turn(&s);
        int seen = 0;
        for (int i = 0; i < 5000; i++) {
            s.put(small, 64, 32, whole, 100 + (uint64_t)i, 7);
            s.set_shown(true);
            seen += a.read(&p) && p.id == 100 + (uint64_t)i;
        }
        ok("a stuck reader costs the other nothing", seen == 5000);
        a.close();
        turn(&s);
        ok("it was dropped, so nobody reads: no file", !s.wanted() && !there(base));
        while (stuck.connected())
            stuck.read(&p);
        ok("and finds its connection ended", !stuck.connected());

        ok("a reader comes back", a.connect(sock.c_str()));
        turn(&s);
        s.put(small, 64, 32, whole, 13, 8);
        s.set_shown(true);
        ok("to new pictures", a.read(&p) && p.id == 13);
        late.connect(sock.c_str());
        turn(&s);
    }
    ok("the service ended: its files gone", !there(sock) && !there(base));
    late.read(&p);
    ok("and its reader told", !late.connected());
    {
        /* what a killed run leaves */
        close(open(base.c_str(), O_CREAT | O_WRONLY, 0600));
        close(open(sock.c_str(), O_CREAT | O_WRONLY, 0600));
        PictureShare s(base, "");
        ok("the next run clears what a killed one left", s.listen(&err) && !there(base));

        /* A reader as fast as it can against a writer as fast as it can:
         * what intact() lets through is one picture's. */
        std::atomic<bool> stop{false};
        int whole_ones = 0, torn = 0, wrong = 0;
        std::thread reader([&] {
            MapPictures r;
            MapPicture m;
            std::vector<uint8_t> copy;
            while (!r.connect(sock.c_str()))
                usleep(1000);
            while (!stop) {
                if (!r.connected()) {
                    r.connect(sock.c_str());
                    continue;
                }
                if (!r.read(&m))
                    continue;
                copy.assign(m.y, m.y + (size_t)m.stride * m.h * 3 / 2);
                if (!r.intact(m)) {
                    torn++;
                    continue;
                }
                whole_ones++;
                for (uint8_t x : copy)
                    if (x != (uint8_t)m.id) {
                        wrong++;
                        break;
                    }
            }
        });
        std::vector<uint8_t> px;
        for (int i = 0; i < 6000; i++) {
            turn(&s);
            px.assign(1088 * 480 * 3 / 2, (uint8_t)i);
            s.put(px, 1088, 480, whole, (uint64_t)i, 1);
            s.set_shown(true);
        }
        stop = true;
        reader.join();
        std::printf("     %d whole, %d overwritten\n", whole_ones, torn);
        ok("racing the writer: no mixed picture passes", whole_ones > 0 && wrong == 0);
    }
    {
        PictureShare s(std::string(dir) + "/none/pictures", "");
        ok("a folder that is not there: said, not fatal", !s.listen(&err) && !err.empty() && !s.wanted());
        std::vector<pollfd> fds;
        s.poll_fds(&fds);
        ok("and nothing to poll", fds.size() == 1 && fds[0].fd < 0);
        s.poll(fds, 0);
    }
    rmdir(dir);
    std::printf("%s\n", failures ? "FAILED" : "all passed");
    return failures ? 1 : 0;
}
