// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
// SPDX-License-Identifier: Apache-2.0

// chip-tool on a kernel with no IPv6. The Linux guest's kernel has none, and
// chip-tool stops when it cannot open an IPv6 socket. Loaded before chip-tool,
// this gives it IPv6 sockets that nothing arrives on and nothing leaves by.
// The guest's interfaces have no IPv6 address either, so Matter runs over
// IPv4, which chip-tool and the firmware both speak.
//
// No header of a C library is used, so that a compiler alone builds it for the
// guest (build-shim.sh). The declarations are those of Linux on aarch64.

typedef unsigned int socklen_t;
typedef long ssize_t;
struct sockaddr;
struct sockaddr_in6 {
    unsigned short sin6_family;
    unsigned short sin6_port;
    unsigned int sin6_flowinfo;
    unsigned char sin6_addr[16];
    unsigned int sin6_scope_id;
};
struct msghdr;

#define AF_UNIX 1
#define AF_INET6 10
#define ENETUNREACH 101
#define RTLD_NEXT ((void *)-1L)

extern void *dlsym(void *handle, const char *name);
extern int *__errno_location(void);

// The sockets handed out in place of IPv6 ones, by descriptor.
#define MAX_FD 1024
static unsigned char stand_in[MAX_FD];
#define STAND_IN(fd) ((fd) >= 0 && (fd) < MAX_FD && stand_in[fd])
#define NEXT(ret, name, ...) static ret (*next)(__VA_ARGS__); if (!next) next = dlsym(RTLD_NEXT, #name)

static int unreachable(void) {
    *__errno_location() = ENETUNREACH;
    return -1;
}

int socket(int domain, int type, int protocol) {
    NEXT(int, socket, int, int, int);
    int fd = domain == AF_INET6 ? next(AF_UNIX, type, 0) : next(domain, type, protocol);
    if (fd >= 0 && fd < MAX_FD) stand_in[fd] = domain == AF_INET6;
    return fd;
}

int close(int fd) {
    NEXT(int, close, int);
    if (STAND_IN(fd)) stand_in[fd] = 0;
    return next(fd);
}

int bind(int fd, const struct sockaddr *addr, socklen_t len) {
    NEXT(int, bind, int, const struct sockaddr *, socklen_t);
    return STAND_IN(fd) ? 0 : next(fd, addr, len);
}

int connect(int fd, const struct sockaddr *addr, socklen_t len) {
    NEXT(int, connect, int, const struct sockaddr *, socklen_t);
    return STAND_IN(fd) ? unreachable() : next(fd, addr, len);
}

int setsockopt(int fd, int level, int name, const void *value, socklen_t len) {
    NEXT(int, setsockopt, int, int, int, const void *, socklen_t);
    return STAND_IN(fd) ? 0 : next(fd, level, name, value, len);
}

// The port a caller reads back after binding to port 0: any, as none is used.
int getsockname(int fd, struct sockaddr *addr, socklen_t *len) {
    NEXT(int, getsockname, int, struct sockaddr *, socklen_t *);
    if (!STAND_IN(fd)) return next(fd, addr, len);
    struct sockaddr_in6 any = { .sin6_family = AF_INET6, .sin6_port = (unsigned short)(40000 + fd) };
    socklen_t room = *len < sizeof any ? *len : sizeof any;
    for (socklen_t i = 0; i < room; i++) ((unsigned char *)addr)[i] = ((unsigned char *)&any)[i];
    *len = sizeof any;
    return 0;
}

// chip-tool sends with sendmsg() alone.
ssize_t sendmsg(int fd, const struct msghdr *msg, int flags) {
    NEXT(ssize_t, sendmsg, int, const struct msghdr *, int);
    return STAND_IN(fd) ? unreachable() : next(fd, msg, flags);
}
