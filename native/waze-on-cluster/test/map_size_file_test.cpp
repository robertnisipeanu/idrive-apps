// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 sorinacio
/* The map size file (map_size_file.h), on the files patchd writes
 * (test/data/map-size-*.txt, which patch/test/map_size_test.js checks
 * against map_size.js fileText): each one's seq, owner, size, Android
 * Auto's stream and crop. A file cut anywhere short of its whole is not
 * read, nor one of another version, missing a line, with a line twice or
 * out of range, or with a crop of another stream; a line the render does
 * not read is skipped. Each sequence takes the whole file's Android Auto
 * crop, and src_crop (the conf's, or -s's) without the file, with it cut
 * short or with no map_size_file; a rewritten file at the next call; one
 * log line a change. Run from the tool's directory: it reads test/data. */
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

#include <fstream>
#include <sstream>
#include <string>

#include "map_size_file.h"

using woc::CropChoice;
using woc::MapSizeCrop;
using woc::MapSizeFile;
using woc::SourceCrop;
using woc::crop_text;
using woc::parse_map_size_file;
using woc::parse_source_crop;

static int failures = 0;

static void expect(bool ok, const std::string &what)
{
    if (!ok) {
        fprintf(stderr, "FAIL: %s\n", what.c_str());
        failures++;
    }
}

static std::string read(const char *path)
{
    std::ifstream f(path);
    std::stringstream s;
    s << f.rdbuf();
    expect(!s.str().empty(), std::string("reads ") + path);
    return s.str();
}

static void write(const std::string &path, const std::string &text)
{
    const std::string tmp = path + ".tmp";
    std::ofstream(tmp) << text;
    rename(tmp.c_str(), path.c_str());
}

/* text with its line of key replaced by line ("": removed). */
static std::string with(std::string text, const std::string &key, const std::string &line)
{
    const size_t at = text.compare(0, key.size() + 1, key + " ") == 0 ? 0 : text.find("\n" + key + " ") + 1;
    const size_t end = text.find('\n', at) + 1;
    return text.replace(at, end - at, line.empty() ? "" : line + "\n");
}

int main()
{
    const std::string dflt = read("test/data/map-size-default.txt");
    const std::string hidden = read("test/data/map-size-1000x480-hidden.txt");
    const std::string wide = read("test/data/map-size-1632x720.txt");

    MapSizeFile f;
    expect(parse_map_size_file(dflt, &f) == nullptr, "the default file reads");
    expect(f.seq == 7 && f.owner == "-" && f.w == 1088 && f.h == 480, "the default: seq, owner, size");
    expect(f.aa_w == 1280 && f.aa_h == 720 && crop_text(f.aa_crop) == "1280x720:0,0,1280,564",
           "the default: Android Auto's stream and today's crop");
    expect(parse_map_size_file(hidden, &f) == nullptr && f.seq == 8 && f.owner == "nav.app" && f.w == 1000 &&
               f.h == 480 && crop_text(f.aa_crop) == "1280x720:94,196,1092,524",
           "1000x480 with the turn card hidden: the rows under the card");
    expect(parse_map_size_file(wide, &f) == nullptr && f.seq == 12 && f.owner == "robertn_fullview" && f.w == 1632 &&
               f.h == 720 && f.aa_w == 1920 && f.aa_h == 1080 && crop_text(f.aa_crop) == "1920x1080:0,0,1920,846",
           "1632x720: the 1920x1080 stream, its UI at the map's shape");
    expect(f.aa_crop.applies(1920, 1080) && !f.aa_crop.applies(1632, 720), "its crop for Android Auto's stream, not CarPlay's");

    /* Cut short anywhere: never read, the parse leaving nothing behind. */
    bool cut = true;
    for (const std::string *t : {&dflt, &wide})
        for (size_t n = 0; n < t->size() - 1; n++) {
            MapSizeFile g;
            g.seq = 99;
            cut = cut && parse_map_size_file(t->substr(0, n), &g) != nullptr && g.seq == 0 && !g.aa_crop.enabled();
        }
    expect(cut, "a file cut short anywhere before its last newline is not read");
    expect(parse_map_size_file(dflt.substr(0, dflt.size() - 1), &f) == nullptr, "without its last newline it is whole");
    expect(parse_map_size_file(with(dflt, "end", "end 70"), &f) != nullptr, "an end with another seq");
    expect(parse_map_size_file(wide.substr(0, wide.size() - 2) + "\n", &f) != nullptr && f.seq == 0,
           "an end cut to another seq (end 1 of end 12)");
    expect(parse_map_size_file(dflt + "seq 8\n", &f) != nullptr, "a line after its end");
    expect(parse_map_size_file(with(dflt, "wocsize", "wocsize 2"), &f) != nullptr, "another version");
    expect(parse_map_size_file("seq 7\n" + dflt, &f) != nullptr, "the version not first");
    expect(parse_map_size_file(with(dflt, "aa_crop", ""), &f) != nullptr, "no aa_crop");
    expect(parse_map_size_file(with(dflt, "aa_stream", ""), &f) != nullptr, "no aa_stream");
    expect(parse_map_size_file(with(dflt, "size", "size 1088 480\nsize 1088 480"), &f) != nullptr, "a line twice");
    expect(parse_map_size_file(with(dflt, "aa_crop", "aa_crop 1280 720 0 0 1281 564"), &f) != nullptr, "an odd crop");
    expect(parse_map_size_file(with(dflt, "aa_crop", "aa_crop 1280 720 0 200 1280 564"), &f) != nullptr,
           "a crop outside its stream");
    expect(parse_map_size_file(with(dflt, "aa_crop", "aa_crop 1920 1080 0 0 1920 846"), &f) != nullptr,
           "a crop of another stream than aa_stream");
    expect(parse_map_size_file(with(dflt, "size", "size 1088"), &f) != nullptr, "a size without its height");
    expect(parse_map_size_file(with(dflt, "size", "size 1088  480"), &f) != nullptr, "two spaces");
    expect(parse_map_size_file(with(dflt, "size", "size -1088 480"), &f) != nullptr, "a negative number");
    expect(parse_map_size_file(with(dflt, "owner", "owner a b"), &f) != nullptr, "an owner with a space");
    expect(parse_map_size_file(with(dflt, "cp_safe", "cp_safe whatever -1"), &f) == nullptr,
           "a line the render does not read is skipped");
    expect(parse_map_size_file(with(dflt, "aa_res", "aa_next 1 2 3\naa_res 2"), &f) == nullptr,
           "a line of a later release is skipped");

    /* The crop each sequence takes. */
    char dir[] = "/tmp/woc-map-size-XXXXXX";
    expect(mkdtemp(dir) != nullptr, "a temporary directory");
    const std::string path = std::string(dir) + "/map-size";
    SourceCrop conf, env;
    parse_source_crop("1280x720:0,0,1280,564", &conf);
    parse_source_crop("1280x720:4,160,1270,560", &env);
    std::string line;

    MapSizeCrop crops(path, env);
    CropChoice c = crops.at_sequence(&line);
    expect(!c.from_file && c.crop == env, "no file: src_crop as -s gave it (the card-hidden crop)");
    expect(line.find("not read (No such file or directory): src_crop 1280x720:4,160,1270,560") != std::string::npos,
           "logged: " + line);
    c = crops.at_sequence(&line);
    expect(line.empty(), "the same again: not logged");

    write(path, hidden);
    c = crops.at_sequence(&line);
    expect(c.from_file && crop_text(c.crop) == "1280x720:94,196,1092,524" && c.file.seq == 8 && c.file.owner == "nav.app",
           "the file written: its crop at the next sequence");
    expect(line == "map size: seq 8, 1000x480 for nav.app: Android Auto's 1280x720 stream, its 1092x524 at 94,196 the map",
           "logged: " + line);
    write(path, wide);
    c = crops.at_sequence(&line);
    expect(c.from_file && c.file.seq == 12 && crop_text(c.crop) == "1920x1080:0,0,1920,846", "rewritten: the new one's");
    write(path, dflt);
    c = crops.at_sequence(&line);
    expect(c.from_file && c.file.seq == 7 && c.crop == conf, "the default file: today's crop");
    expect(line == "map size: seq 7, the default 1088x480: Android Auto's 1280x720 stream, its 1280x564 at 0,0 the map",
           "logged: " + line);

    write(path, wide.substr(0, wide.size() / 2));
    c = crops.at_sequence(&line);
    expect(!c.from_file && c.crop == env && c.file.seq == 0, "a file cut short: src_crop");
    expect(line.find("not read (no end: cut short)") != std::string::npos, "logged: " + line);
    write(path, std::string(MapSizeCrop::kMaxBytes - dflt.size() + 1, '\n') + dflt);
    c = crops.at_sequence(&line);
    expect(!c.from_file && line.find("longer than 4096 bytes") != std::string::npos, "a file too long: src_crop");

    MapSizeCrop off("", conf);
    c = off.at_sequence(&line);
    expect(!c.from_file && c.crop == conf && line == "map size: no map_size_file: src_crop 1280x720:0,0,1280,564",
           "no map_size_file: src_crop, the file not read");
    MapSizeCrop whole("", SourceCrop());
    c = whole.at_sequence(&line);
    expect(!c.crop.enabled() && line == "map size: no map_size_file: src_crop none, the whole picture",
           "nor src_crop: the whole picture");

    unlink(path.c_str());
    rmdir(dir);
    if (failures) {
        fprintf(stderr, "map_size_file_test: %d failures\n", failures);
        return 1;
    }
    printf("map_size_file_test: ok\n");
    return 0;
}
