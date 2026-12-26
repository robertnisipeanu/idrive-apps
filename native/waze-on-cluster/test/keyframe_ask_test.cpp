// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/* Host test for the keyframe requests (keyframe_ask.h): nothing while the
 * picture decodes or the stream is not CarPlay's; the first request at
 * once, then 2, 4 and 8 s apart and every 15 s; ShowUI from 20 s, at most
 * twice an episode, 60 s apart; never two within 2 s across episodes; the
 * log lines, the episode's end told by why it ended; a loss soon after a
 * picture came back carrying on with the last one's spacing; the request
 * file written whole, its folder made. */
#include <cstdio>
#include <cstdlib>
#include <string>
#include <sys/stat.h>
#include <unistd.h>
#include <vector>

#include "../src/keyframe_ask.h"
#include "check.h"

using namespace woc;

/* Samples once a second from `from` to `to` (ms), lost and CarPlay's: the
 * times of each request and its kind. */
struct Asked { int64_t at; KeyframeAsk::Ask a; };
static std::vector<Asked> run(KeyframeAsk *k, int64_t from, int64_t to, bool lost = true, bool carplay = true)
{
    std::vector<Asked> out;
    std::string line;
    for (int64_t t = from; t < to; t += 1000) {
        const KeyframeAsk::Ask a = k->sample(t, lost, carplay, -1, &line);
        if (a != KeyframeAsk::None)
            out.push_back({t, a});
    }
    return out;
}

static std::string slurp(const std::string &path)
{
    std::string s;
    if (FILE *f = std::fopen(path.c_str(), "r")) {
        char b[256];
        size_t n;
        while ((n = std::fread(b, 1, sizeof b, f)) > 0)
            s.append(b, n);
        std::fclose(f);
    }
    return s;
}

int main()
{
    {
        KeyframeAsk k;
        ok("a picture decoding: nothing", run(&k, 0, 60000, false, true).empty() && k.asks() == 0);
        ok("lost, not CarPlay's stream: nothing", run(&k, 0, 60000, true, false).empty() && k.asks() == 0);
    }
    {
        KeyframeAsk k;
        std::string line;
        ok("the first request at once, its line said",
           k.sample(100000, true, true, -1, &line) == KeyframeAsk::Keyframe && line.find("asking the phone for a keyframe") != std::string::npos);
        const std::vector<Asked> a = run(&k, 101000, 100000 + 130000);
        std::vector<int64_t> at;
        for (const Asked &x : a)
            at.push_back(x.at - 100000);
        const std::vector<int64_t> want = {2000, 6000, 14000, 29000, 44000, 59000, 74000, 89000, 104000, 119000};
        ok("then 2, 4 and 8 s apart, then every 15 s", at == want);
        int showuis = 0;
        for (const Asked &x : a)
            showuis += x.a == KeyframeAsk::ShowUi;
        ok("ShowUI from 20 s into the episode, twice, 60 s apart",
           showuis == 2 && a[3].a == KeyframeAsk::ShowUi && a[3].at - 100000 == 29000 && a[7].a == KeyframeAsk::ShowUi &&
               a[7].at - 100000 == 89000);
        ok("11 requests counted", k.asks() == 11);
        ok("the picture back ends the episode, said",
           k.sample(231000, false, true, 230500, &line) == KeyframeAsk::None && k.asks() == 0 &&
               line == "waze: the picture is back 131 s after the first of 11 keyframe requests");
    }
    {
        KeyframeAsk k;
        std::string line;
        k.sample(0, true, true, -1, &line);
        ok("the stream ending ends the episode, said",
           k.sample(1000, true, false, -1, &line) == KeyframeAsk::None &&
               line == "waze: CarPlay's cluster stream ended 1 s after the first of 1 keyframe requests");
        ok("a new episode 1 s after the last request: not yet", k.sample(1500, true, true, -1, &line) == KeyframeAsk::None);
        ok("from 2 s after it: asked", k.sample(2000, true, true, -1, &line) == KeyframeAsk::Keyframe);
        ok("an episode with no request ends silently",
           (KeyframeAsk().sample(0, false, true, -1, &line), line.empty()));
        ok("no longer lost with nothing decoded: a keyframe arrived, said",
           k.sample(3000, false, true, -1, &line) == KeyframeAsk::None &&
               line == "waze: a keyframe arrived 1 s after the first of 1 keyframe requests");
    }
    {
        KeyframeAsk k;
        std::string line;
        k.sample(0, true, true, -1, &line);
        k.sample(1000, true, true, -1, &line);
        k.sample(2000, true, true, -1, &line);
        k.sample(5000, false, true, 4500, &line);
        ok("a picture breaking up again within 60 s: the requests carry on, spaced, unsaid",
           k.sample(7000, true, true, 4500, &line) == KeyframeAsk::Keyframe && line.empty() && k.asks() == 3);
        ok("the next one after 8 s, not at once",
           k.sample(8000, true, true, 4500, &line) == KeyframeAsk::None &&
               k.sample(15000, true, true, 4500, &line) == KeyframeAsk::Keyframe);
        ok("its end unsaid", k.sample(16000, false, true, 15500, &line) == KeyframeAsk::None && line.empty());
        ok("a loss 60 s after the picture came back starts afresh, said",
           k.sample(76000, true, true, 15500, &line) == KeyframeAsk::Keyframe && k.asks() == 1 &&
               line.find("asking the phone for a keyframe") != std::string::npos);
        k.sample(77000, true, false, 15500, &line);
        k.sample(80000, false, true, 79500, &line);
        ok("after the CarPlay stream ended, a new loss starts afresh",
           k.sample(81000, true, true, 79500, &line) == KeyframeAsk::Keyframe && k.asks() == 1);
    }
    {
        /* run from the component's folder, as make runs it */
        const std::string src = slurp("preload/wocpatch.c"), def = "#define KF_DIR \"";
        const std::string::size_type at = src.find(def), end = at == std::string::npos ? at : src.find('"', at + def.size());
        ok("the request in the folder libwocpatch.so watches",
           end != std::string::npos &&
               src.substr(at + def.size(), end - at - def.size()) + "/request" == std::string(kKeyframeRequest));
    }
    ok("the request's text", KeyframeAsk::request_text(KeyframeAsk::Keyframe, 7) == "keyframe 7\n" &&
                                 KeyframeAsk::request_text(KeyframeAsk::ShowUi, 8) == "showui 8\n");
    {
        char tmpl[] = "/tmp/keyframe_ask_test.XXXXXX";
        if (!mkdtemp(tmpl)) {
            std::perror("mkdtemp");
            return 1;
        }
        const std::string d = tmpl, path = d + "/keyframe/request";
        std::string err;
        const mode_t was = umask(077);
        const bool wrote = write_request(path, "keyframe 1\n", &err);
        umask(was);
        struct stat fs, ds;
        ok("the request written, its folder made, both readable by all whatever the umask",
           wrote && slurp(path) == "keyframe 1\n" && stat(path.c_str(), &fs) == 0 && (fs.st_mode & 0777) == 0644 &&
               stat((d + "/keyframe").c_str(), &ds) == 0 && (ds.st_mode & 0777) == 0755);
        ok("written again over it, no temporary file left",
           write_request(path, "showui 2\n", &err) && slurp(path) == "showui 2\n" && access((path + ".tmp").c_str(), F_OK) != 0);
        ok("a folder that cannot be made: false with why",
           !write_request(d + "/keyframe/request/x/request", "keyframe 3\n", &err) && !err.empty());
        ok("a relative path: false", !write_request("request", "keyframe 3\n", &err));
        ok("the folder made on its own", make_request_folder(d + "/other/request", &err) &&
                                             access((d + "/other").c_str(), F_OK) == 0);
        rmdir((d + "/other").c_str());
        unlink(path.c_str());
        rmdir((d + "/keyframe").c_str());
        rmdir(d.c_str());
    }
    std::printf("%s\n", failures ? "FAILED" : "all ok");
    return failures ? 1 : 0;
}
