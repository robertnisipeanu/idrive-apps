// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 sorinacio
/* The cluster map size apps ask for at runtime, as patchd writes it
 * (patch/map_size.js fileText, PATCH.md "Map size at runtime"), and the
 * crop each sequence takes from it.
 *
 * The file (map_size_file, /run/woc-preload/aapd.session: patchd's
 * /run/woc-preload/map-size as Android Auto's session took it) is one "key value..."
 * line each: "wocsize 1", "seq N", "owner X" ("-": no app asked), "size W
 * H" (the map's size on the panel: CarPlay's stream), CarPlay's "cp_*"
 * lines, Android Auto's "aa_*" lines among them "aa_stream W H" (its
 * stream) and "aa_crop SW SH X Y W H" (the part of it the decoder scales
 * to the map), closed by "end N" with N the seq. Only a whole file counts:
 * version 1, every line this reads there once and in range, the crop
 * inside Android Auto's stream, and its end with its own seq. Lines it
 * does not read are skipped.
 *
 * At each sequence's SPS (Decoder::on_sequence) the file is read again: a
 * whole one gives the sequence the file's Android Auto crop, which applies
 * to a picture of aa_stream's size only (source_crop.h), so any other
 * stream (CarPlay's, W x H) is used whole. Without one (no file yet, one
 * cut short or that does not read, map_size_file empty) the sequence takes
 * src_crop as the render read it at its start, the conf's or the one -s
 * gives. A file that changes during a sequence changes nothing until the
 * next SPS. */
#ifndef WOC_MAP_SIZE_FILE_H
#define WOC_MAP_SIZE_FILE_H

#include <stdint.h>
#include <string>

#include "source_crop.h"

namespace woc {

struct MapSizeFile {
    uint64_t seq = 0;
    std::string owner;              /* "-": the default, no app asked */
    uint32_t w = 0, h = 0;          /* size: the map's on the panel */
    uint32_t aa_w = 0, aa_h = 0;    /* aa_stream: Android Auto's stream for it */
    SourceCrop aa_crop;             /* aa_crop: the part of that stream that is the map */
};

/* Parses the file's text into *out. Returns null, or why it cannot be used
 * (*out then empty). */
const char *parse_map_size_file(const std::string &text, MapSizeFile *out);

/* What a sequence is cropped by: the crop, and whether it came from the
 * file (file then holds it) or from src_crop. */
struct CropChoice {
    SourceCrop crop;
    bool from_file = false;
    MapSizeFile file;
};

/* The crop of each sequence. Not thread-safe. */
class MapSizeCrop {
public:
    static const size_t kMaxBytes = 4096;   /* a longer file is not read */

    /* path: map_size_file ("": none); conf: src_crop as read at the start. */
    MapSizeCrop(const std::string &path, const SourceCrop &conf) : path_(path), conf_(conf) {}

    /* At a sequence's SPS: the file read again, and the crop for the
     * sequence. *line: what to log when it differs from the last call's,
     * else empty. */
    CropChoice at_sequence(std::string *line);

private:
    std::string path_;
    SourceCrop conf_;
    std::string last_;
};

}  // namespace woc

#endif
