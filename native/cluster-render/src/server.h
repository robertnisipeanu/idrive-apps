/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Robert Nisipeanu */
/* The service's socket: any number of clients (apps, native producers), each
 * owning the layers it makes, which go when it disconnects (PROTOCOL.md).
 *
 * A client names its layers with its own refs; the service tells it each
 * layer's state (shown, waiting and why, suspended, stalled, hidden, error)
 * and each target's (slots.h) whenever they change. Frames are taken as
 * they arrive and each replaces the layer's frame not yet written, so a
 * producer faster than the display skips ahead; a client that stops
 * reading its events is disconnected rather than buffered without bound.
 *
 * A client is blocked while its app is quarantined by the loss guard
 * (loss_guard.h) or while root has paused every client (`pause`): its
 * layers, scenes, assets and the rest it made are dropped as when it
 * disconnects, it is told (a `quarantine` event, PROTOCOL.md), anything it
 * would make is refused and everything else it sends is ignored. When the
 * block ends (an ignition cycle, `resume`) its connection is closed, so the
 * client reconnects and makes everything again.
 *
 * After a loss of the display service that was not an ignition cycle, and
 * for the loss guard's span_ms after it, the apps are drawn again one at a
 * time (loss_guard.h): every app is held (Compositor::hold_owner) when the
 * display service is back, then let go in turn, those with fewer strikes
 * first, then in the order they connected; the next once the one before has
 * been up longer than the window since it was let go and since its targets'
 * last mapping, none of them still being asked for. An app connecting
 * meanwhile waits its turn. A held app's layers are not drawn and want no
 * target. */
#ifndef CRS_SERVER_H
#define CRS_SERVER_H

#include <poll.h>
#include <sys/types.h>

#include <functional>
#include <deque>
#include <map>
#include <set>
#include <string>
#include <vector>

#include "cluster_render/protocol.h"
#include "compositor.h"
#include "loss_guard.h"
#include "recv_buffer.h"
#include "slots.h"

namespace crs {

class Server {
public:
    static const size_t kMaxClients = 16;
    static const size_t kMaxOutput = 1 << 20;

    Server(Compositor *comp, SlotManager *slots, const std::string &backend);
    ~Server();

    /* The systemd-passed socket (fd 3) if there is one, else path. */
    bool listen(const std::string &path, unsigned mode, const std::string &group, std::string *err);

    /* Appends the listening socket and every client to fds (POLLOUT where
     * output waits); handle() takes the same entries back from first on. */
    void poll_fds(std::vector<pollfd> *fds) const;
    void handle(const std::vector<pollfd> &fds, size_t first, int64_t now_ms);
    /* Sends what changed since the last call. */
    void report(int64_t now_ms);

    size_t clients() const { return clients_.size(); }
    std::string status_text(int64_t now_ms) const;
    /* Stable state signature of status_text() (no ticking ages or routine
     * periodic counts), used to avoid rewriting status.txt when unchanged. */
    std::string status_key(int64_t now_ms) const;
    uint64_t status_generation() const { return status_gen_; }
    /* Where the scene files clients name may come from (scene_file.h). */
    void set_scene_files(const SceneFiles &where) { scene_files_ = where; }
    /* The drop-ins' lines for the status (ServiceConfig::drop_ins). */
    void set_drop_ins(const std::vector<std::string> &lines)
    {
        drop_ins_ = lines;
        status_gen_++;
    }
    /* The remembered ceiling's line for the status (CeilingMemory). */
    std::function<std::string()> ceiling_text;
    /* The loss guard's settings (loss_guard.h); before any client. */
    void set_loss_guard(const LossGuardConfig &cfg) { guard_ = LossGuard(cfg); }
    const LossGuard &loss_guard() const { return guard_; }
    /* The uid whose connections may `pause` and `resume` (root; a host
     * test's own). */
    void set_admin_uid(uid_t uid) { admin_uid_ = uid; }
    bool paused() const { return paused_; }
    /* The display service went away (up false) or came back
     * (SlotManager::on_display): the loss guard's suspects, then its
     * verdict. */
    void on_display(bool up, int64_t now_ms);
    /* Lets the next app go while the apps are drawn again one at a time
     * (above); before the compositor arranges. */
    void tick(int64_t now_ms);

private:
    struct Client {
        int fd = -1;
        uint64_t id = 0;
        std::string app;
        uid_t uid = (uid_t)-1;   /* the peer's, at accept; -1: not known */
        /* Its last layer or scene made, on which target; -1: none. */
        int64_t made_ms = -1;
        int made_target = -1;
        /* "quarantined" or "paused" while blocked (above), with why; empty:
         * not blocked. */
        std::string blocked, blocked_why;
        /* Held while the apps are drawn again one at a time (above); when it
         * was let go, -1: not since the last loss. */
        bool held = false;
        int64_t let_go_ms = -1;
        RecvBuffer in;
        std::string out;
        size_t out_off = 0;
        std::map<uint32_t, uint32_t> refs;            /* the client's ref -> layer or scene content id */
        std::map<uint32_t, uint32_t> assets;          /* the client's ref -> asset id */
        struct LayerSent {
            bool valid = false;
            LayerState state = LayerState::Hidden;
            std::string reason;
        };
        struct TargetSent {
            bool valid = false;
            TargetState state = TargetState::Idle;
            Holder holder = Holder::None;
            Rendering rendering = Rendering::None;
            int64_t retry_ms = -1;
            std::string reason;
        };
        std::map<uint32_t, LayerSent> layer_sent;       /* by ref: the state last sent */
        std::vector<TargetSent> target_sent;            /* by target index: the status last sent */
        std::map<std::string, std::string> host_sent;   /* by hosted target: its host event last sent */
        uint64_t host_gen = 0;                          /* the Server's hosts_gen_ it was compared with */
        std::map<std::string, std::string> hosting_sent;   /* by target: its last hosting event (its host from layers) */
        std::map<uint32_t, std::string> frame_error;  /* by ref: the last frame error sent */
        bool budget_sent_valid = false;
        uint64_t budget_cap_sent = 0;
        std::string budget_reason_sent;
        uint32_t fps_cap_sent = 0;   /* the fps of its last fps_cap event; 0: none or none sent */
        bool closing = false;
        /* Descriptors it passed, not taken by an op yet (oldest first). */
        std::deque<int> fds;
        /* By video layer ref: its shared frames (PROTOCOL.md "Shared frames"). */
        struct Shm {
            uint8_t *map = nullptr;
            size_t size = 0, slot_bytes = 0;
            unsigned slots = 0;
            uint64_t frames = 0;   /* taken from it */
        };
        std::map<uint32_t, Shm> shm;
    };
    /* A shared frame buffer for video layer ref, from the oldest descriptor
     * c passed ("shm"); and its slot k as the layer's next frame ("slot" or S). */
    void op_shm(Client &c, uint32_t ref, Layer *l, const cr::Json &j);
    void op_slot(Client &c, uint32_t ref, Layer *l, const cr::Json &j, int64_t now_ms);
    void on_slot(Client &c, const char *body, size_t n, int64_t now_ms);
    void handle_slot(Client &c, uint32_t ref, Layer *l, unsigned k, int64_t now_ms);
    static void unmap(Client::Shm *m);

    void accept_client(int64_t now_ms);
    void read_client(Client &c, int64_t now_ms);
    void write_client(Client &c);
    void drop_client(size_t i);
    void on_json(Client &c, const std::string &body, int64_t now_ms);
    void on_frame(Client &c, const char *body, size_t n, int64_t now_ms);
    void on_mesh(Client &c, const char *body, size_t n, int64_t now_ms);
    void send(Client &c, const std::string &json);
    void error(Client &c, const std::string &op, uint32_t ref, const std::string &why);
    /* With the edit line it is about. */
    void error(Client &c, const std::string &op, uint32_t ref, const std::string &why, const std::string &line);
    /* A layer of c waiting for the scene file on its target ("scene"): the
     * scene's ref when it is c's, else its client's app. */
    std::string scene_reason(const Client &c, uint32_t layer) const;
    void op_layer(Client &c, const cr::Json &j, int64_t now_ms);
    void op_asset(Client &c, const cr::Json &j);
    void op_canvas(Client &c, const cr::Json &j);
    void op_value(Client &c, const cr::Json &j);
    void op_font(Client &c, const cr::Json &j);
    /* A layer in a canvas with a depth-stencil buffer may test the stencil. */
    bool stencil_ok(const LayerParams &p) const;
    /* A scene file on a target (PROTOCOL.md "Scene files"), and its edits. */
    void op_scene(Client &c, const cr::Json &j, int64_t now_ms);
    void op_cutout(Client &c, const cr::Json &j);
    void op_edit(Client &c, uint32_t ref, const cr::Json &j);
    /* The scene ref, or with into the client's layers there, hosts a target
     * (PROTOCOL.md "host", "Hosting from layers"). */
    void op_host(Client &c, uint32_t ref, const cr::Json &j);
    void op_unhost(Client &c, uint32_t ref, const cr::Json &j);
    /* For the status and the log: owner's host from layers of target
     * hosted, and whether it is live or why not. */
    std::string layer_host_text(int hosted, uint64_t owner) const;
    /* set, uniform, bind, part, transform, animate and stop. */
    void op_on_layer(Client &c, const std::string &op, uint32_t ref, Layer *l, const cr::Json &j);
    void op_uniform(Client &c, uint32_t ref, Layer *l, const cr::Json &j);
    bool apply(Layer *l, const cr::Json &j, std::string *err);
    /* Blocks c (above): what it made dropped, told why. */
    void block(Client &c, const std::string &state, const std::string &why);
    /* pause and resume, from admin_uid_ only. */
    void op_admin(Client &c, const std::string &op);
    /* The apps drawn again one at a time from now (above): every app held,
     * in its turn. */
    void stagger(int64_t now_ms);
    void hold(Client &c, bool on, int64_t now_ms);
    /* The targets c has a layer or scene on. */
    std::vector<int> targets_of(const Client &c) const;
    /* The app name of the client with this id; "?" for none. */
    std::string app_of(uint64_t id) const;
    std::string format_status(int64_t now_ms, bool live) const;

    Compositor *comp_;
    SlotManager *slots_;
    std::string backend_;
    SceneFiles scene_files_;
    std::vector<std::string> drop_ins_;
    int listen_fd_ = -1;
    bool own_path_ = false;
    std::string path_;
    std::vector<Client> clients_;
    uint64_t next_client_ = 1;
    /* The host events as of the compositor's host_serial(); hosts_gen_
     * counts each time they were made again (report()). */
    std::map<std::string, std::string> hosts_;
    uint64_t hosts_serial_ = 0, hosts_gen_ = 0;
    /* The others_fps requests as last logged (report()). */
    std::vector<Compositor::FpsRequest> fps_requests_last_;
    std::string fps_requests_;
    uint64_t status_gen_ = 0;
    LossGuard guard_;
    int64_t stagger_until_ms_ = -1;   /* the apps drawn again one at a time until then; -1: not */
    std::deque<std::string> turns_;   /* the apps waiting their turn, next first */
    std::string turn_;                /* the app let go last; empty: none */
    int64_t turn_ms_ = -1;
    uid_t admin_uid_ = 0;
    bool paused_ = false;
};

}  // namespace crs

#endif
