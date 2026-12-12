// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/* The program preload_test.sh preloads libwocpatch.so into: a PIE with a
 * string in .rodata and a function whose immediate is in .text.
 *   target dump   the two sites as "<name> <vaddr hex> <bytes hex>"
 *   target        "<message> <answer()>", then the same from a child
 *                 (sh -c), which inherits LD_PRELOAD
 *   target read <file>
 *                 "<message> <answer()>", then the first line of <file>
 *                 as fopen, open and openat each read it (and errno when a
 *                 successful open left one), and whether an
 *                 open of it for writing names <file> itself
 *   target sock   "<message> <answer()>", then one line per
 *                 setsockopt(SO_RCVBUF) on a socket at fd 100 (accepted
 *                 loopback connections, a listener, unconnected, UDP and
 *                 AF_UNIX sockets): "<what> <size> set" when the call
 *                 returned 0, errno as it was, and the socket's buffer
 *                 became twice the size, "kept" when it returned 0 with the
 *                 buffer and errno as they were (the buffer set to a
 *                 marker by the system call before each)
 *   target sock-fstat
 *                 the same for an accepted connection while fstat of fd 100
 *                 fails (WOC_TEST_FSTAT_FAIL, fstatfail.c) and after */
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <link.h>
#include <netinet/in.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <unistd.h>

const char message[16] __attribute__((aligned(16))) = "stock message!!";
__attribute__((noinline)) int answer(void) { return 0x41414141; }

static int base_of(struct dl_phdr_info *info, size_t size, void *data) {
    (void)size;
    *(ElfW(Addr) *)data = info->dlpi_addr;
    return 1;
}

static void dump(const char *name, const void *at, size_t len, ElfW(Addr) base) {
    printf("%s %lx ", name, (unsigned long)((ElfW(Addr))at - base));
    for (size_t i = 0; i < len; i++) printf("%02x", ((const unsigned char *)at)[i]);
    printf("\n");
}

static void line_of(const char *how, int fd) {
    char b[64] = { 0 };
    ssize_t n = fd < 0 ? -1 : read(fd, b, sizeof b - 1);
    if (fd >= 0) close(fd);
    if (n > 0) b[strcspn(b, "\n")] = 0;
    printf("%s %s\n", how, n > 0 ? b : "-");
}

static void read_all(const char *file) {
    char b[64] = { 0 };
    FILE *f = fopen(file, "r");
    if (f && fgets(b, sizeof b, f)) b[strcspn(b, "\n")] = 0;
    if (f) fclose(f);
    printf("fopen %s\n", b[0] ? b : "-");
    errno = 0;
    int ofd = open(file, O_RDONLY), oerr = errno;
    line_of("open", ofd);
    if (ofd >= 0 && oerr) printf("errno %d\n", oerr);
    line_of("openat", openat(AT_FDCWD, file, O_RDONLY | O_CLOEXEC));
    /* For writing: the file itself, whatever the plan says. */
    int fd = open(file, O_WRONLY | O_APPEND);
    char link[64], got[256] = { 0 };
    snprintf(link, sizeof link, "/proc/self/fd/%d", fd);
    if (fd >= 0 && readlink(link, got, sizeof got - 1) > 0) printf("write %s\n", strcmp(got, file) == 0 ? "itself" : got);
    else printf("write -\n");
    if (fd >= 0) close(fd);
}

/* Each socket under test sits at this fd, so a later one reuses it. */
#define FD 100
static int listener = -1, lport;

/* Each call starts from a buffer of 2 * MARK, set by the system call itself
 * (not through setsockopt, so the library does not see it). */
#define MARK 6000
static void rcvbuf(const char *what, int val) {
    int mark = MARK, after = -1;
    socklen_t len = sizeof after;
    syscall(SYS_setsockopt, FD, SOL_SOCKET, SO_RCVBUF, &mark, sizeof mark);
    errno = EDOM;
    int r = setsockopt(FD, SOL_SOCKET, SO_RCVBUF, &val, sizeof val), e = errno;
    getsockopt(FD, SOL_SOCKET, SO_RCVBUF, &after, &len);
    const char *got = r != 0 ? "err" : e != EDOM ? "errno" : after == 2 * val ? "set" : after == 2 * MARK ? "kept" : "other";
    printf("%s %d %s\n", what, val, got);
}

/* fd as FD, the fd it came as closed. */
static void at_fd(int fd) {
    if (fd < 0) { perror("socket"); exit(1); }
    if (dup2(fd, FD) != FD) { perror("dup2"); exit(1); }
    close(fd);
}

/* A new loopback connection, its accepted end at FD; returns the other end. */
static int accepted(void) {
    struct sockaddr_in a = { .sin_family = AF_INET, .sin_port = htons(lport), .sin_addr.s_addr = htonl(INADDR_LOOPBACK) };
    int c = socket(AF_INET, SOCK_STREAM, 0);
    if (c < 0 || connect(c, (struct sockaddr *)&a, sizeof a) != 0) { perror("connect"); exit(1); }
    at_fd(accept(listener, NULL, NULL));
    return c;
}

static void sock(int fstat_fail) {
    struct sockaddr_in a = { .sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK) };
    socklen_t alen = sizeof a;
    listener = socket(AF_INET, SOCK_STREAM, 0);
    if (listener < 0 || bind(listener, (struct sockaddr *)&a, sizeof a) != 0 || listen(listener, 4) != 0 ||
        getsockname(listener, (struct sockaddr *)&a, &alen) != 0) { perror("listen"); exit(1); }
    lport = ntohs(a.sin_port);
    int c;
    if (fstat_fail) {
        c = accepted();
        setenv("WOC_TEST_FSTAT_FAIL", "100", 1);
        rcvbuf("fstat-fails", 16384);
        unsetenv("WOC_TEST_FSTAT_FAIL");
        rcvbuf("then", 16384);
        rcvbuf("then", 16384);
        close(c);
        c = accepted();
        rcvbuf("reconnect", 16384);
        close(c);
        return;
    }
    c = accepted();
    rcvbuf("accepted", 16384);
    rcvbuf("accepted", 16384);
    rcvbuf("accepted", 65536);
    rcvbuf("accepted", 16384);
    close(c);
    c = accepted();   /* a new connection on the same fd */
    rcvbuf("reconnect", 16384);
    rcvbuf("reconnect", 16384);
    close(c);
    c = accepted();
    rcvbuf("other-first", 40000);
    rcvbuf("other-first", 16384);
    close(c);
    c = accepted();
    rcvbuf("smaller", 8192);
    close(c);
    /* Sockets that are not a connected TCP socket over IP: each passes and
     * leaves nothing behind, so the next connection's first 16384 is
     * skipped still. */
    at_fd(dup(listener));
    rcvbuf("listener", 16384);
    at_fd(socket(AF_INET, SOCK_STREAM, 0));
    rcvbuf("unconnected", 16384);
    at_fd(socket(AF_INET, SOCK_DGRAM, 0));
    rcvbuf("udp", 16384);
    at_fd(socket(AF_INET, SOCK_DGRAM, 0));
    if (connect(FD, (struct sockaddr *)&a, sizeof a) != 0) { perror("connect udp"); exit(1); }
    rcvbuf("udp-connected", 16384);
    int sp[2];
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, sp) != 0) { perror("socketpair"); exit(1); }
    at_fd(sp[0]);
    rcvbuf("unix", 16384);
    close(sp[1]);
    c = accepted();
    rcvbuf("after-others", 16384);
    close(c);
    close(FD);
}

int main(int argc, char **argv) {
    ElfW(Addr) base = 0;
    dl_iterate_phdr(base_of, &base);
    if (argc > 1 && strcmp(argv[1], "dump") == 0) {
        dump("message", message, sizeof message, base);
        /* the 4-byte immediate of answer()'s mov eax,imm32 */
        const unsigned char *f = (const unsigned char *)answer;
        for (int i = 0; i < 16; i++) if (f[i] == 0xb8) { dump("answer", f + i + 1, 4, base); break; }
        return 0;
    }
    printf("%s %x\n", message, answer());
    if (argc > 2 && strcmp(argv[1], "read") == 0) read_all(argv[2]);
    if (argc > 1 && strcmp(argv[1], "sock") == 0) sock(0);
    if (argc > 1 && strcmp(argv[1], "sock-fstat") == 0) sock(1);
    fflush(stdout);
    if (argc == 1) return system("echo child");
    return 0;
}
