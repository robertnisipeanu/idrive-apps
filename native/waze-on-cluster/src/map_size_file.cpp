// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 sorinacio
#include "map_size_file.h"

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

namespace woc {

namespace {

const uint64_t kMaxSeq = 999999999999999ull;   /* 15 digits: exact in the JSON of the status */

/* rest: exactly n whole numbers, one space before each, none above max. */
bool numbers(const std::string &rest, uint64_t *v, int n, uint64_t max)
{
    size_t i = 0;
    for (int k = 0; k < n; k++) {
        if (i >= rest.size() || rest[i++] != ' ')
            return false;
        const size_t from = i;
        uint64_t x = 0;
        while (i < rest.size() && rest[i] >= '0' && rest[i] <= '9' && i - from < 16)
            x = x * 10 + (uint64_t)(rest[i++] - '0');
        if (i == from || x > max)
            return false;
        v[k] = x;
    }
    return i == rest.size();
}

/* map_size.js OWNER_RE ("-", the default's, among them). */
bool owner_ok(const std::string &s)
{
    if (s.empty() || s.size() > 64)
        return false;
    for (char c : s)
        if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '.' ||
              c == ':' || c == '-'))
            return false;
    return true;
}

bool even_size(uint64_t w, uint64_t h) { return w >= 16 && h >= 16 && w <= 4096 && h <= 4096 && !((w | h) & 1); }

}  // namespace

const char *parse_map_size_file(const std::string &text, MapSizeFile *out)
{
    *out = MapSizeFile();
    /* A file cut short most likely ends before its end line. */
    const size_t last = text.rfind('\n', text.size() >= 2 ? text.size() - 2 : 0);
    if (text.compare(last == std::string::npos ? 0 : last + 1, 4, "end ") != 0)
        return "no end: cut short";
    MapSizeFile m;
    enum { kVersion, kSeq, kOwner, kSize, kStream, kCrop, kEnd, kLines };
    static const char *const kKeys[kLines] = {"wocsize", "seq", "owner", "size", "aa_stream", "aa_crop", "end"};
    bool seen[kLines] = {};
    uint64_t end = 0, crop[6] = {};
    size_t at = 0;
    for (int n = 0; at < text.size(); n++) {
        if (seen[kEnd])
            return "a line after its end";
        size_t nl = text.find('\n', at);
        if (nl == std::string::npos)
            nl = text.size();
        const std::string line = text.substr(at, nl - at);
        at = nl + 1;
        const size_t sp = line.find(' ');
        const std::string key = line.substr(0, sp), rest = sp == std::string::npos ? "" : line.substr(sp);
        int k = 0;
        while (k < kLines && key != kKeys[k])
            k++;
        if (n == 0 && k != kVersion)
            return "no wocsize line first";
        if (k == kLines)
            continue;   /* a line the render does not read */
        if (seen[k])
            return "a line twice";
        seen[k] = true;
        uint64_t v[2] = {};
        bool ok = true;
        switch (k) {
        case kVersion:
            ok = numbers(rest, v, 1, 99);
            if (ok && v[0] != 1)
                return "a version this render does not read";
            break;
        case kSeq:
            ok = numbers(rest, v, 1, kMaxSeq);
            m.seq = v[0];
            break;
        case kOwner:
            ok = rest.size() > 1 && owner_ok(rest.substr(1));
            if (ok)
                m.owner = rest.substr(1);
            break;
        case kSize:
            ok = numbers(rest, v, 2, 4096) && even_size(v[0], v[1]);
            m.w = (uint32_t)v[0];
            m.h = (uint32_t)v[1];
            break;
        case kStream:
            ok = numbers(rest, v, 2, 4096) && even_size(v[0], v[1]);
            m.aa_w = (uint32_t)v[0];
            m.aa_h = (uint32_t)v[1];
            break;
        case kCrop:
            ok = numbers(rest, crop, 6, 4096);
            break;
        case kEnd:
            ok = numbers(rest, &end, 1, kMaxSeq);
            break;
        }
        if (!ok)
            return k == kOwner ? "an owner that does not read" : "a line that does not read";
    }
    for (int k = 0; k < kLines; k++)
        if (!seen[k])
            return k == kEnd ? "no end: cut short" : "a line missing";
    if (end != m.seq)
        return "its end is not its seq: cut short";
    char c[96];
    snprintf(c, sizeof c, "%llux%llu:%llu,%llu,%llu,%llu", (unsigned long long)crop[0], (unsigned long long)crop[1],
             (unsigned long long)crop[2], (unsigned long long)crop[3], (unsigned long long)crop[4],
             (unsigned long long)crop[5]);
    if (parse_source_crop(c, &m.aa_crop))
        return "an aa_crop that src_crop would not take";
    if (m.aa_crop.seq_w != m.aa_w || m.aa_crop.seq_h != m.aa_h)
        return "an aa_crop of another stream than aa_stream";
    *out = m;
    return nullptr;
}

CropChoice MapSizeCrop::at_sequence(std::string *line)
{
    CropChoice c;
    std::string why;
    if (!path_.empty()) {
        const int fd = open(path_.c_str(), O_RDONLY | O_CLOEXEC);
        if (fd < 0) {
            why = strerror(errno);
        } else {
            char buf[kMaxBytes + 1];
            size_t n = 0;
            ssize_t r = 0;
            while (n < sizeof buf && ((r = read(fd, buf + n, sizeof buf - n)) > 0 || (r < 0 && errno == EINTR)))
                n += r > 0 ? (size_t)r : 0;
            if (r < 0)
                why = strerror(errno);
            close(fd);
            if (why.empty() && n > kMaxBytes)
                why = "longer than 4096 bytes";
            else if (why.empty())
                if (const char *e = parse_map_size_file(std::string(buf, n), &c.file))
                    why = e;
        }
        c.from_file = why.empty();
    }
    char l[320];
    if (c.from_file) {
        c.crop = c.file.aa_crop;
        const SourceCrop &k = c.crop;
        if (c.file.owner == "-")
            snprintf(l, sizeof l, "map size: seq %llu, the default %ux%u: Android Auto's %ux%u stream, its %ux%u at %u,%u the map",
                     (unsigned long long)c.file.seq, c.file.w, c.file.h, k.seq_w, k.seq_h, k.w, k.h, k.x, k.y);
        else
            snprintf(l, sizeof l, "map size: seq %llu, %ux%u for %s: Android Auto's %ux%u stream, its %ux%u at %u,%u the map",
                     (unsigned long long)c.file.seq, c.file.w, c.file.h, c.file.owner.c_str(), k.seq_w, k.seq_h, k.w, k.h,
                     k.x, k.y);
    } else {
        c.file = MapSizeFile();
        c.crop = conf_;
        const std::string from = path_.empty() ? std::string("no map_size_file") : path_ + " not read (" + why + ")";
        snprintf(l, sizeof l, "map size: %.200s: src_crop %s", from.c_str(),
                 conf_.enabled() ? crop_text(conf_).c_str() : "none, the whole picture");
    }
    *line = l != last_ ? l : "";
    last_ = l;
    return c;
}

}  // namespace woc
