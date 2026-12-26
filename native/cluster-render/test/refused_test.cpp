/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Robert Nisipeanu */
/* Host test for the launcher built for the host (argv[1]) on a head unit
 * that refuses it (refused.h): one without hwvariant= and one whose
 * software has no libvsomeip3; and on HIGH and HIGH F. Fake services beside
 * a private copy of the launcher record which generation it starts.
 *
 *   refused_test build/host/cluster-render   (from cluster-render's folder) */
#include <cerrno>
#include <csignal>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <sstream>
#include <string>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>

#include "cluster_render/protocol.h"
#include "test_dir.h"

static int failures;

static void ok(const char *name, bool cond, const std::string &detail = "")
{
    std::printf("%-4s %s%s%s\n", cond ? "ok" : "FAIL", name, cond || detail.empty() ? "" : ": ", cond ? "" : detail.c_str());
    if (!cond)
        failures++;
}

static std::string slurp(const std::string &path)
{
    std::ifstream f(path);
    std::stringstream ss;
    ss << f.rdbuf();
    return ss.str();
}

static std::string dir, launcher, sock, status_file, marker;

/* The launcher on a unit whose kernel command line is cmdline, with
 * libvsomeip3 or without, for generation gen. */
static pid_t run(const char *cmdline, bool vsomeip3 = true, const char *gen = "generation=7")
{
    std::ofstream(dir + "/cmdline") << cmdline;
    if (vsomeip3)
        std::ofstream(dir + "/libvsomeip3.so.3").flush();
    else
        unlink((dir + "/libvsomeip3.so.3").c_str());
    unlink(marker.c_str());
    unlink(status_file.c_str());
    const pid_t pid = fork();
    if (pid < 0) {
        std::perror("fork");
        std::exit(1);
    }
    if (pid == 0) {
        setenv("WOC_CMDLINE", (dir + "/cmdline").c_str(), 1);
        setenv("WOC_VSOMEIP3", (dir + "/libvsomeip3.so.3").c_str(), 1);
        const std::string s1 = "socket_path=" + sock, s2 = "status_path=" + status_file;
        execl(launcher.c_str(), launcher.c_str(), "-s", gen, "-s", "log_file=", "-s", "local_conf=", "-s",
              s1.c_str(), "-s", s2.c_str(), (char *)nullptr);
        _exit(127);
    }
    return pid;
}

/* The event a JSON message gets, or "" when none comes. */
static std::string ask(const std::string &json)
{
    const int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    struct sockaddr_un addr;
    std::memset(&addr, 0, sizeof addr);
    addr.sun_family = AF_UNIX;
    std::snprintf(addr.sun_path, sizeof addr.sun_path, "%s", sock.c_str());
    for (int i = 0; i < 100 && connect(fd, (struct sockaddr *)&addr, sizeof addr) < 0; i++)
        usleep(20000);
    struct timeval tv = {3, 0};
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv);
    const std::string m = cr::encode(cr::kJson, json);
    std::string in, out;
    if (write(fd, m.data(), m.size()) == (ssize_t)m.size()) {
        char buf[4096];
        for (ssize_t n; out.empty() && (n = read(fd, buf, sizeof buf)) > 0;) {
            in.append(buf, (size_t)n);
            size_t used = 0, len = 0;
            uint8_t type = 0;
            const char *body = nullptr;
            bool bad = false;
            if (cr::next_message(in.data(), in.size(), &used, &type, &body, &len, &bad))
                out.assign(body, len);
        }
    }
    close(fd);
    return out;
}

static bool reaped(pid_t pid, int *st, int flags)
{
    pid_t child;
    do {
        child = waitpid(pid, st, flags);
    } while (child < 0 && errno == EINTR);
    if (child < 0) {
        std::perror("waitpid");
        std::exit(1);
    }
    return child == pid;
}

/* The child's exit status within ms, or -1 while it runs. */
static int exited(pid_t pid, int ms)
{
    int st = 0;
    for (int t = 0; t <= ms; t += 20) {
        if (reaped(pid, &st, WNOHANG))
            return WIFEXITED(st) ? WEXITSTATUS(st) : 128 + WTERMSIG(st);
        usleep(20000);
    }
    return -1;
}

static int finish(pid_t pid)
{
    const int code = exited(pid, 3000);
    if (code < 0) {
        if (kill(pid, SIGKILL) != 0) {
            std::perror("kill");
            std::exit(1);
        }
        reaped(pid, nullptr, 0);
    }
    return code;
}

int main(int argc, char **argv)
{
    /* An inherited SIG_IGN would let the kernel recycle a child PID before waitpid. */
    if (argc < 2 || std::signal(SIGCHLD, SIG_DFL) == SIG_ERR)
        return 1;
    static TestDir fixture;
    dir = fixture.path();
    launcher = dir + "/cluster-render";
    std::ifstream source(argv[1], std::ios::binary);
    std::ofstream copy(launcher, std::ios::binary);
    copy << source.rdbuf();
    copy.close();
    if (!copy || chmod(launcher.c_str(), 0700) != 0)
        return 1;
    sock = dir + "/render.sock";
    status_file = dir + "/status.txt";
    marker = dir + "/started";
    /* The service the launcher would start, beside it. */
    for (const char *generation : {"7", "8"}) {
        const std::string fake = launcher + "-idrive" + generation;
        std::ofstream script(fake);
        script << "#!/bin/sh\necho " << generation << " > '" << marker << "'\n";
        script.close();
        if (!script || chmod(fake.c_str(), 0700) != 0)
            return 1;
    }
    const bool proc = access("/proc/self/exe", F_OK) == 0;

    pid_t pid = run("console=ttyS0 quiet\n");
    const std::string st = ask("{\"op\":\"status\"}");
    const std::string hello = ask("{\"op\":\"hello\",\"app\":\"test\",\"proto\":1}");
    cr::Json j;
    ok("no hwvariant=: a status request is told not supported",
       cr::parse_json(st, &j) && j["ev"] == "status" &&
           j["text"] == "not supported on this car (head unit: unknown variant is not supported (no hwvariant= on the kernel command line))\n", st);
    ok("no hwvariant=: hello gets an error, not supported",
       cr::parse_json(hello, &j) && j["ev"] == "error" && j["op"] == "hello" &&
           j["reason"] == "not supported on this car (head unit: unknown variant is not supported (no hwvariant= on the kernel command line))", hello);
    ok("no hwvariant=: the status file says so",
       slurp(status_file) == "not supported on this car (head unit: unknown variant is not supported (no hwvariant= on the kernel command line))\n", slurp(status_file));
    bool running = exited(pid, 1000) == -1;
    ok("no hwvariant=: still up after its clients", running);
    ok("no hwvariant=: the generation's service never started", access(marker.c_str(), F_OK) != 0);
    ok("no hwvariant=: a SIGTERM ends it with 0", running && kill(pid, SIGTERM) == 0 && finish(pid) == 0);
    ok("no hwvariant=: its socket is gone", access(sock.c_str(), F_OK) != 0);

    const std::string no3 = "not supported on this car (head unit: software without vsomeip 3 is not supported (no libvsomeip3.so.3))";
    pid = run("console=ttyS0 hwvariant=HIGH quiet\n", false);
    const std::string st3 = ask("{\"op\":\"status\"}");
    ok("HIGH without libvsomeip3: a status request is told not supported", cr::parse_json(st3, &j) && j["ev"] == "status" && j["text"] == no3 + "\n", st3);
    ok("HIGH without libvsomeip3: the status file says so", slurp(status_file) == no3 + "\n", slurp(status_file));
    running = exited(pid, 1000) == -1;
    ok("HIGH without libvsomeip3: still up", running);
    ok("HIGH without libvsomeip3: the generation's service never started", access(marker.c_str(), F_OK) != 0);
    ok("HIGH without libvsomeip3: a SIGTERM ends it with 0", running && kill(pid, SIGTERM) == 0 && finish(pid) == 0);

    pid = run("console=ttyS0 hwtype=MGU hwgen=21 hwvariant=HIGH quiet\n", false, "generation=8");
    const int code8 = finish(pid);
    ok("iDrive 8 without libvsomeip3: refused too, the generation's service never started", code8 < 0 &&
       slurp(status_file) == no3 + "\n" && access(marker.c_str(), F_OK) != 0, "exit " + std::to_string(code8));
    pid = run("console=ttyS0 hwtype=MGU hwgen=21 hwvariant=HIGH quiet\n", true, "generation=8");
    const int with8 = finish(pid);
    ok("iDrive 8 with libvsomeip3: goes on to start the generation's service", with8 >= 0 &&
       access(status_file.c_str(), F_OK) != 0 && (!proc || (with8 == 0 && slurp(marker) == "8\n")), "exit " + std::to_string(with8));

    for (const char *unit : {"HIGH", "HIGHF"}) {
        pid = run(("console=ttyS0 hwvariant=" + std::string(unit) + " quiet\n").c_str());
        const int code = finish(pid);
        ok((std::string(unit) + ": goes on to start the generation's service").c_str(), code >= 0 &&
           access(status_file.c_str(), F_OK) != 0 && (!proc || (code == 0 && slurp(marker) == "7\n")), "exit " + std::to_string(code));
    }

    const std::string unit = slurp("systemd/cluster-render.service");
    ok("cluster-render.service restarts on failure only", unit.find("\nRestart=on-failure\n") != std::string::npos);

    std::printf("%s\n", failures ? "FAILED" : "all passed");
    return failures ? 1 : 0;
}
