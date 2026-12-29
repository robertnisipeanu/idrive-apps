# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Robert Nisipeanu
# waze-on-cluster. See README.md.
#
#   make test                 host build + NAL, RTP, the SPS fields, the decoder
#                             against a fake MSDK, receive queue and catch-up, stream health,
#                             keyframe wait, the turn-box setting, the turn card and the
#                             navigation's route box and arrival time it shows, the cluster's navigation
#                             view that keeps the box empty, the map's saved settings,
#                             the opt-in settings, aapd's input relay payloads, the map feed
#                             against the shared renderer, the kit's tests, patcher,
#                             the aapd locator on every build in AAPD_BIN and
#                             AAPD_BINS, the Android Auto layouts' locator (CINEMO_AA_LIB), patchd patch/install activation/DLT/restart/driver profiles, the CarPlay
#                             Wi-Fi band, capture, boot-recovery, journal keeper, logs
#                             page, the logs archive and its firewall rule, unit tests,
#                             rollback against the latest release (test-history for every release),
#                             and the daemons' own tests and lints (cargo test, clippy)
#   make test-x86             the C++ host tests built and run with the unit's toolchain
#                             in Docker (x86-64: the SSE2 paths against their scalar twins)
#   make test-firmware ROOTFS=<dir>
#                             DLT capture against the firmware's own dlt-daemon,
#                             libdlt, dlt-receive, dlt-control and /etc/dlt.conf,
#                             in Docker
#   make target               head-unit binaries build/target/waze-on-cluster,
#                             woc-aa-relays, and the daemons woc-recovery and
#                             woc-journal (Rust, static: daemon/),
#                             built in Docker (Ubuntu 18.04 amd64: gcc 7.5,
#                             glibc 2.27, the unit's libstdc++ ABI), linked
#                             against stubs of the unit's libmfxhw64, libva,
#                             libva-drm, the IAS AVB bridge and libvsomeip3,
#                             every import checked; waze-on-cluster loads
#                             libvsomeip3 at run time and is checked not to
#                             need it
#
# The map is drawn by the shared cluster renderer (CR, ../cluster-render),
# whose client and kit are compiled in, and whose tree holds the log, the
# config, the unit's ABI tools and the build image this build uses.

CXX     ?= c++
NODE    ?= node
PYTHON  ?= python3
BUILD   ?= build
JOBS    ?= $(shell nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 1)   # parallel compiles

CR      ?= ../cluster-render
KIT      = $(CR)/kit
# the unit's toolchain ABI: the shared renderer's build image, by the same tag
IMAGE   := cluster-render-build:$(shell cksum < $(CR)/docker/Dockerfile | cut -d' ' -f1)
DOCKER_IMAGE = docker image inspect $(IMAGE) >/dev/null 2>&1 || \
	docker build --progress=plain --platform linux/amd64 -t $(IMAGE) $(CR)/docker
CXXFLAGS = -std=c++14 -O2 -g -Wall -Wextra -Werror
CPPFLAGS = -I. -Isrc -I$(KIT) -I$(CR)/include -Iabi/include -I$(CR)/src

T = $(BUILD)/target

# component.json's version, compiled into the binary for its log file.
VERSION := $(shell sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' component.json)

# The capture, decode and map feed (own files), the kit's atlas, packing and
# geometry, and the shared renderer's client.
WOC_SRC = src/main.cpp src/refused.cpp src/video_producer.cpp src/freeze_watch.cpp src/alt_screen.cpp src/map_feed.cpp src/map_feeds.cpp src/atlas_scale.cpp src/control.cpp src/h264_source.cpp \
          src/guide_setting.cpp src/turn_card.cpp src/card_font.cpp src/card_font_data.cpp src/card_pack.cpp src/turn_card_setting.cpp \
          src/route_box.cpp src/guidance_hook.cpp src/guidance_link.cpp \
          src/keys.cpp src/map_state.cpp src/opt_in.cpp \
          src/udp_source.cpp src/avb_source.cpp src/framing_probe.cpp src/rtp_h264.cpp src/sps_info.cpp \
          src/decoder_msdk.cpp src/nal_reader.cpp src/stream_health.cpp src/keyframe_ask.cpp src/layout_state.cpp src/picture_share.cpp \
          $(KIT)/map_geometry.cpp $(KIT)/yuv_atlas.cpp \
          $(KIT)/block_pack.cpp
CR_SRC  = $(CR)/client/client.cpp $(CR)/client/protocol.cpp
SRC     = $(WOC_SRC) $(CR_SRC) $(CR)/src/config.cpp $(CR)/src/log.cpp $(CR)/src/head_unit.cpp

.PHONY: all test test-bin test-cpp test-node test-x86 test-msdk-sw test-x86-in-docker test-firmware target target-in-docker daemons-target test-daemon test-preload test-preload-in-docker clean

CPP_TESTS = $(BUILD)/host/nal_reader_test $(BUILD)/host/rtp_h264_test $(BUILD)/host/udp_probe_test \
		$(BUILD)/host/map_feed_test $(BUILD)/host/keyframe_wait_test $(BUILD)/host/freeze_watch_test \
		$(BUILD)/host/alt_screen_test $(BUILD)/host/packet_queue_test \
		$(BUILD)/host/stream_health_test $(BUILD)/host/keyframe_ask_test $(BUILD)/host/source_crop_test \
		$(BUILD)/host/layout_state_test \
		$(BUILD)/host/map_rect_test $(BUILD)/host/guide_setting_test $(BUILD)/host/turn_card_test $(BUILD)/host/route_box_test $(BUILD)/host/guidance_hook_test \
		$(BUILD)/host/cluster_nav_view_test \
		$(BUILD)/host/arrival_test \
		$(BUILD)/host/decoder_test \
		$(BUILD)/host/map_state_test $(BUILD)/host/opt_in_test $(BUILD)/host/atlas_scale_test $(BUILD)/host/sps_info_test \
		$(BUILD)/host/picture_pace_test $(BUILD)/host/aa_relays_test $(BUILD)/host/keys_test
# The control socket and the shared pictures (accept4) and the producer (pipe2) are Linux's: built and run on Linux only
# (make test-x86).
LINUX_TESTS = $(if $(filter Linux,$(shell uname -s)),$(BUILD)/host/refused_test $(BUILD)/host/video_producer_test $(BUILD)/host/picture_share_test)
CPP_TESTS += $(LINUX_TESTS)

all: test

# ---- host tests (no unit libraries) ---------------------------------------
# A single job pool for host builds and tests. Start long-running suites
# alongside compilation. Only daemon clients need to wait for Cargo.
ROLLBACK_PART_IDS = 0 1 2 3 4 5 6 7 8 9 10 11
RUN_JOBS ?= $(JOBS)
SYNC = $(if $(filter output-sync,$(.FEATURES)),--output-sync=target)

.PHONY: test-history test-fast test-rollback
HISTORY = latest
test-history: override HISTORY = all
test test-history:
	$(NODE) patch/test/history.js $(HISTORY) - $(MAKE) -j$(RUN_JOBS) $(SYNC) run-daemon-tests $(INDEPENDENT) $(OTHER_RUNS)

# Fast runs need the host executables before deciding which tests to reuse.
CACHE_BINARIES = $(if $(filter-out cargo ../cluster-render,$(CARGO) $(CR)),,$(CPP_TESTS))
test-fast:
	$(MAKE) -j$(JOBS) $(SYNC) daemons-host test-bin
	HOST_TEST_BINARIES="$(CACHE_BINARIES)" HOST_LINUX_TESTS="$(LINUX_TESTS)" HOST_TEST_TOOLS="$(CXX) $(CXXFLAGS)" $(NODE) patch/test/history.js fast $(DAEMON_BIN) $(MAKE) -j$(RUN_JOBS) $(SYNC) -o daemons-host $(COMBINED) test-daemon $(OTHER_RUNS)

test-rollback:
	$(NODE) patch/test/history.js $(HISTORY) - $(MAKE) -j$(RUN_JOBS) $(SYNC) $(ROLLBACK_RUNS)

KIT_MAKE = -C $(CR) -f Makefile -f $(abspath test/kit.mk) BUILD=$(abspath $(BUILD))/kit CXX="$(HOST_CXX)"
test-bin: $(CPP_TESTS)
	$(MAKE) $(KIT_MAKE) test-kit-bin

# The patchers, patchd and boot recovery under the umask an installer may
# set (077): every file they replace keeps the mode its service needs.
# Make starts goals in this order: longest first by measured time, so the
# pool ends on short tests. The recovery suites wait on real time and
# start apart, with the journal keeper's between them.
SLOW_TESTS = patchd_activate.coding patch aapd.socket aapd.hooks patchd_patch patchd_dlt patchd_activate.conflicts aapd.patcher \
	dlt_capture collect_logs patchd_activate.migration patchd_profile capture_host patch_report recovery aapd.head-unit aapd.recovery \
	journal_keep patchd_activate.install recovery_boot aapd_locate rollback_conf
QUICK_TESTS = journal_keep_native recovery_watcher locate undo patchd_profile_write inmem logs patchd_hud mutation conf patchd_view \
	patchd_problem recovery_lock coding patchd_reboot permissions patchd_wifi patchd_layouts head_unit cinemo_aa_layouts_locate \
	cinemo_view_locate logs_fw map_pictures cinemo_layouts_locate units layouts wifi_band file_mode recmgr_list projection x86_flow
ROLLBACK_RUNS = $(addprefix node-rollback.,$(ROLLBACK_PART_IDS))
NODE_RUNS = $(filter node-%,$(COMBINED))
# Keep the long native checks off the tail of the combined suite.
COMBINED = $(addprefix node-,$(SLOW_TESTS)) run-map_feed run-linux run-packet_queue $(ROLLBACK_RUNS) $(addprefix node-,$(QUICK_TESTS))
OTHER_RUNS = $(filter-out run-map_feed run-linux run-packet_queue,$(CPP_RUNS))

# Make may leave a target with a pending prerequisite until it has
# exhausted all independent goals. A submake shares the jobserver and can
# start the watcher tests as soon as the binaries are available.
DAEMON_RUNS = $(filter $(addprefix node-,$(DAEMON_TESTS)),$(NODE_RUNS))
INDEPENDENT = $(filter-out $(DAEMON_RUNS),$(COMBINED))
.PHONY: run-daemon-tests
run-daemon-tests:
	$(MAKE) daemons-host
	$(MAKE) -o daemons-host $(DAEMON_RUNS) test-daemon

test-node:
	$(NODE) patch/test/history.js $(HISTORY) - $(MAKE) -j$(RUN_JOBS) $(SYNC) $(NODE_RUNS)

# The daemons (daemon/, Rust): the tests that run the watcher or the journal
# keeper run them, built for this host with the toolchain
# daemon/rust-toolchain.toml pins (WOC_WATCHER, WOC_JOURNAL_KEEPER).
CARGO        ?= cargo
DAEMON_BIN = $(abspath $(BUILD))/cargo/host/release
# Host tools only. The release builds retain their own clean target trees.
HOST_CARGO = RUSTC_WRAPPER="$(RUSTC_WRAPPER)" CARGO_TARGET_DIR=$(abspath $(BUILD))/cargo/host CARGO_PROFILE_RELEASE_LTO=off CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16 $(CARGO)
# Cargo and rustdoc need Make's jobserver descriptors open. A literal "+"
# would also execute Cargo during dry runs, queries and touch-only builds.
SHORT_FLAGS = $(filter-out -%,$(firstword $(MAKEFLAGS)))
CARGO_JOBSERVER = $(if $(or $(findstring n,$(SHORT_FLAGS)),$(findstring q,$(SHORT_FLAGS)),$(findstring t,$(SHORT_FLAGS))),,+)
.PHONY: daemons-host
daemons-host:
	$(CARGO_JOBSERVER)cd daemon && $(HOST_CARGO) build --release --locked

test-daemon: daemons-host
	$(CARGO_JOBSERVER)cd daemon && $(HOST_CARGO) test --release --locked
	$(CARGO_JOBSERVER)cd daemon && $(HOST_CARGO) clippy --release --locked --all-targets -- -D warnings

DAEMON_TESTS = recovery recovery_boot recovery_watcher journal_keep journal_keep_native patchd_activate patchd_activate.coding units
$(addprefix node-,$(DAEMON_TESTS)): daemons-host
$(addprefix node-,$(DAEMON_TESTS)): WATCHER_ENV = WOC_WATCHER=$(DAEMON_BIN)/woc-recovery WOC_JOURNAL_KEEPER=$(DAEMON_BIN)/woc-journal

# Only a completed test can leave a pass marker, even with make -k.
record_pass = $(if $(WOC_PASSES),&& touch "$(WOC_PASSES)/$@")
node-patchd_activate.%:
	umask 077 && $(WATCHER_ENV) $(NODE) patch/test/patchd_activate_test.js $* $(record_pass)

node-aapd.%:
	umask 077 && $(NODE) patch/test/aapd_test.js $* $(record_pass)

node-rollback.%:
	umask 077 && $(NODE) $(ROLLBACK_NODE_FLAGS) patch/test/rollback_test.js --part $*/$(words $(ROLLBACK_PART_IDS)) $(record_pass)

node-%:
	umask 077 && $(WATCHER_ENV) $(NODE) patch/test/$*_test.js $(record_pass)

CPP_RUNS = $(patsubst $(BUILD)/host/%_test,run-%,$(filter-out $(LINUX_TESTS),$(CPP_TESTS))) run-linux run-kit

test-cpp: $(CPP_TESTS)
	$(MAKE) -j$(RUN_JOBS) $(SYNC) $(CPP_RUNS)

run-%: $(BUILD)/host/%_test
	$(BUILD)/host/$*_test

run-linux: $(LINUX_TESTS)
	$(if $(LINUX_TESTS),$(foreach t,$(LINUX_TESTS),$(t) &&) true,@echo 'refused_test, video_producer_test, picture_share_test: Linux only (make test-x86)')

run-kit:
	$(MAKE) $(KIT_MAKE) woc-kit-runs

test-x86:
	$(DOCKER_IMAGE)
	docker run --rm --platform linux/amd64 --user "$$(id -u):$$(id -g)" -v "$(CURDIR):/w" -v "$(abspath $(CR)):/cr" -w /w $(IMAGE) \
		make -s BUILD=$(BUILD)/x86 CR=/cr CXX=g++ JOBS=$(JOBS) test-x86-in-docker

UNIT_CV_PRELOAD = /usr/local/lib/libunit_cv_monotonic.so

test-x86-in-docker:
	@grep -rnE '(->|\.)(wait_for|wait_until)[[:space:]]*\(' src; [ $$? -eq 1 ] || { \
		echo "FAIL: std::condition_variable timed waits hang on iDrive 7 (CLOCK_MONOTONIC libstdc++)" >&2; exit 1; }
	$(MAKE) -j$(JOBS) test-bin
	LD_PRELOAD=$(UNIT_CV_PRELOAD) $(MAKE) test-cpp

test-firmware:
	@test -n "$(ROOTFS)" || { echo "set ROOTFS (a copy of the unit's root file system)"; exit 2; }
	sh patch/test/firmware/run.sh "$(ROOTFS)"

DEC_SRC = test/decoder_test.cpp test/fake_msdk.cpp src/decoder_msdk.cpp src/nal_reader.cpp $(KIT)/yuv_atlas.cpp $(CR)/src/log.cpp
VP_SRC = test/video_producer_test.cpp test/fake_msdk.cpp src/video_producer.cpp src/decoder_msdk.cpp src/nal_reader.cpp \
         src/rtp_h264.cpp src/framing_probe.cpp src/sps_info.cpp src/stream_health.cpp src/freeze_watch.cpp \
         src/h264_source.cpp src/udp_source.cpp src/avb_source.cpp src/layout_state.cpp $(KIT)/yuv_atlas.cpp $(CR)/src/log.cpp
LSW_SRC = test/layout_sw_test.cpp test/msdk_sw.cpp src/decoder_msdk.cpp src/nal_reader.cpp $(KIT)/yuv_atlas.cpp $(CR)/src/log.cpp

test-msdk-sw:
	@test -n "$(MFXSW)" || { echo "set MFXSW (a folder with the unit's libmfxsw64.so and libva.so.1)"; exit 2; }
	$(DOCKER_IMAGE)
	docker run --rm --platform linux/amd64 --user "$$(id -u):$$(id -g)" -v "$(CURDIR):/w" -v "$(abspath $(CR)):/cr" \
		-v "$(realpath $(MFXSW)/libmfxsw64.so):/mfxsw/libmfxsw64.so:ro" -v "$(realpath $(MFXSW)/libva.so.1):/mfxsw/libva.so.1:ro" \
		-w /w $(IMAGE) sh -c 'make -s BUILD=$(BUILD)/x86 CR=/cr CXX=g++ $(BUILD)/x86/host/layout_sw_test && \
		LD_LIBRARY_PATH=/mfxsw $(BUILD)/x86/host/layout_sw_test test/data/layout_1920x720.h264'

# The map feed against the shared renderer's service on fake display
# backends, over its socket, with the freeze watch driving it: every service
# source but the units' backends, the starter and its main.
CR_CORE = $(filter-out $(addprefix $(CR)/src/,main.cpp settings.cpp graph_ramses19.cpp dcsm2_link.cpp config.cpp log.cpp \
                         unit_idrive7.cpp ramses_dlt.cpp unit_idrive8.cpp graph_ramses27.cpp launch.cpp generation.cpp refused.cpp head_unit.cpp), \
          $(wildcard $(CR)/src/*.cpp)) $(wildcard $(KIT)/*.cpp)
# Each of its sources compiles once, with its header dependencies.
OBJ      = $(BUILD)/host/obj
HOST_FLAGS = $(filter-out -g,$(CXXFLAGS)) -Isrc -Iabi/include -I$(KIT) -I$(CR)/include -I$(CR) -I$(CR)/src -isystem $(CR)/dcsm/third_party/vsomeip/interface
MF_SRC   = test/map_feed_test.cpp src/map_feed.cpp src/map_feeds.cpp src/turn_card.cpp src/card_font.cpp src/card_font_data.cpp src/card_pack.cpp src/atlas_scale.cpp src/freeze_watch.cpp $(filter-out $(CR)/client/protocol.cpp,$(CR_CORE)) $(CR_SRC) \
           $(CR)/src/log.cpp

# objects of sources in this tree under <dir>/, of the shared renderer's under <dir>/cr/
objs = $(foreach s,$(1),$(if $(filter $(CR)/%,$(s)),$(patsubst $(CR)/%.cpp,$(2)/cr/%.o,$(s)),$(patsubst %.cpp,$(2)/%.o,$(s))))

# Every host test uses the same include order. Only the turn card test
# embeds the absolute font directory; keep that define off shared objects.
CARD_SRC = src/turn_card.cpp src/card_font.cpp src/card_font_data.cpp src/card_pack.cpp
CARD_FONTS = -DWOC_FONTS='"$(abspath fonts)"'
$(OBJ)/test/turn_card_test.o: HOST_FLAGS += $(CARD_FONTS)
HOST_CXX := $(if $(shell command -v ccache 2>/dev/null),CCACHE_BASEDIR=$(abspath ..) ccache )$(CXX)

$(OBJ)/cr/%.o: $(CR)/%.cpp Makefile
	@mkdir -p $(@D)
	$(HOST_CXX) $(HOST_FLAGS) -MMD -MP -c -o $@ $<

$(OBJ)/%.o: %.cpp Makefile
	@mkdir -p $(@D)
	$(HOST_CXX) $(HOST_FLAGS) -MMD -MP -c -o $@ $<

-include $(wildcard $(OBJ)/*/*.d $(OBJ)/cr/*/*.d)

# List only the sources each binary links. Compiler-generated .d files
# track transitive includes, including headers in the sibling renderer.
define host_test
$(BUILD)/host/$(1)_test: $(call objs,$(2),$(OBJ))
	$$(CXX) $$(CXXFLAGS) -o $$@ $$^ -lpthread $(3)
endef

HEADERS_ONLY = source_crop map_rect keyframe_wait picture_pace packet_queue cluster_nav_view arrival aa_relays
$(foreach t,$(HEADERS_ONLY),$(eval $(call host_test,$t,test/$(t)_test.cpp)))
ONE_SOURCE = layout_state nal_reader sps_info freeze_watch alt_screen keyframe_ask route_box
$(foreach t,$(ONE_SOURCE),$(eval $(call host_test,$t,test/$(t)_test.cpp src/$(t).cpp)))
CONFIG_TESTS = map_state opt_in keys
$(foreach t,$(CONFIG_TESTS),$(eval $(call host_test,$t,test/$(t)_test.cpp src/$(t).cpp $(CR)/src/config.cpp $(CR)/src/log.cpp)))
$(eval $(call host_test,decoder,$(DEC_SRC)))
$(eval $(call host_test,video_producer,$(VP_SRC)))
$(eval $(call host_test,layout_sw,$(LSW_SRC),-ldl))
$(eval $(call host_test,map_feed,$(MF_SRC)))
$(eval $(call host_test,rtp_h264,test/rtp_h264_test.cpp src/rtp_h264.cpp src/nal_reader.cpp))
$(eval $(call host_test,udp_probe,test/udp_probe_test.cpp src/framing_probe.cpp))
$(eval $(call host_test,stream_health,test/stream_health_test.cpp src/stream_health.cpp $(CR)/src/log.cpp))
$(eval $(call host_test,refused,test/refused_test.cpp src/refused.cpp src/control.cpp $(CR)/src/config.cpp $(CR)/src/log.cpp))
$(eval $(call host_test,picture_share,test/picture_share_test.cpp src/picture_share.cpp $(CR)/src/log.cpp))
$(eval $(call host_test,guide_setting,test/guide_setting_test.cpp src/guide_setting.cpp $(CR)/src/log.cpp))
$(eval $(call host_test,turn_card,test/turn_card_test.cpp $(CARD_SRC) src/turn_card_setting.cpp $(CR)/src/log.cpp))
$(eval $(call host_test,guidance_hook,test/guidance_hook_test.cpp src/guidance_hook.cpp src/route_box.cpp))
$(eval $(call host_test,atlas_scale,test/atlas_scale_test.cpp src/atlas_scale.cpp $(KIT)/yuv_atlas.cpp))

# every kind of card as one picture (PAM) to look at, with or without an
# arrival time: not a test
$(BUILD)/host/turn_card_preview: tools/turn_card_preview.cpp $(CARD_SRC) src/turn_card.h src/card_font.h src/card_pack.h $(CR)/src/log.cpp
	mkdir -p $(@D)
	$(CXX) $(CXXFLAGS) $(CARD_FONTS) -Isrc -I$(CR)/src -o $@ tools/turn_card_preview.cpp $(CARD_SRC) $(CR)/src/log.cpp -lpthread

# ---- target binary (in Docker) --------------------------------------------
target: daemons-target
	$(DOCKER_IMAGE)
	docker run --rm --platform linux/amd64 --user "$$(id -u):$$(id -g)" -v "$(CURDIR):/w" -v "$(abspath $(CR)):/cr" -w /w $(IMAGE) \
		make -s -j$(JOBS) BUILD=$(BUILD) CR=/cr target-in-docker

target-in-docker: $(T)/waze-on-cluster $(T)/woc-aa-relays $(T)/libwocpatch.so

# The daemons for the head unit: static (musl), in the image
# daemon/docker/Dockerfile pins, the crates Cargo.lock names; each checked
# to load nothing from the unit (no interpreter, no shared library).
RUST_IMAGE := woc-daemon-build:$(shell cksum < daemon/docker/Dockerfile | cut -d' ' -f1)
daemons-target:
	docker image inspect $(RUST_IMAGE) >/dev/null 2>&1 || docker build --progress=plain --platform linux/amd64 -t $(RUST_IMAGE) daemon/docker
	docker run --rm --platform linux/amd64 --user "$$(id -u):$$(id -g)" -v "$(CURDIR):/w" -w /w/daemon -e CARGO_HOME=/w/$(BUILD)/cargo/home \
		-e CARGO_TARGET_DIR=/w/$(BUILD)/cargo/target $(RUST_IMAGE) sh -c 'set -e; \
		cargo build --release --locked --target x86_64-unknown-linux-musl; \
		for b in woc-recovery woc-journal; do f=/w/$(BUILD)/cargo/target/x86_64-unknown-linux-musl/release/$$b; \
			if readelf -lW $$f | grep -q INTERP || readelf -dW $$f | grep -q NEEDED; then echo "$$b: not static" >&2; exit 1; fi; \
			mkdir -p /w/$(T); cp $$f /w/$(T)/$$b; echo "$(T)/$$b: static"; done'

# The in-memory carplay/aapd patch (preload/wocpatch.c, PATCH.md "In memory"):
# C, no C++ runtime, libc, libdl and libpthread only; exports only the open
# functions its redirects take, setsockopt, the two its guidance hooks take,
# CinemoCreateCarPlay (its keyframe request's, CarPlay layouts' and cluster
# view's hooks) and CinemoCreateAndroidAuto (its Android Auto layouts').
PRELOAD_FLAGS = -std=gnu99 -Os -msse4.2 -mpopcnt -mtune=intel -Wall -Wextra -Werror -fPIC -fvisibility=hidden -D_FORTIFY_SOURCE=2 -ffunction-sections -fdata-sections -fno-asynchronous-unwind-tables
PRELOAD_LINK = -shared -Wl,-z,now -Wl,-z,relro -Wl,--no-undefined -Wl,--gc-sections
# dlsym (the redirects' next open functions) is in libdl on glibc 2.27, the
# cluster view's and the touch hooks' thread and mutex calls in libpthread
PRELOAD_LIBS = -ldl -lpthread
PRELOAD_SRC = preload/wocpatch.c preload/multitouch.c
PRELOAD_DEPS = $(PRELOAD_SRC) preload/multitouch.h

$(T)/libwocpatch.so: $(PRELOAD_DEPS)
	@mkdir -p $(@D)
	gcc $(PRELOAD_FLAGS) -g0 $(PRELOAD_LINK) -o $@ $(PRELOAD_SRC) $(PRELOAD_LIBS)
	strip --strip-unneeded $@

# The library against a test program, in the unit's toolchain image.
test-preload:
	$(DOCKER_IMAGE)
	docker run --rm --platform linux/amd64 --user "$$(id -u):$$(id -g)" -v "$(CURDIR):/w" -v "$(abspath $(CR)):/cr" -w /w $(IMAGE) \
		make -s -j$(JOBS) BUILD=$(BUILD)/x86 CR=/cr test-preload-in-docker

PRELOAD_FIXTURES = target libthread.so libthreadfail.so libfstatfail.so ifstream libcinemo.so guide libkfcinemo.so bare/libkfcinemo.so libkfloop.so \
    keyframe liblaycinemo.so layouts libaalcinemo.so aal libvsomeip-standin.so someip libcinemocp.so view view-kf
test-preload-in-docker: $(BUILD)/preload/libwocpatch.so $(BUILD)/preload/libwocpatch-crash.so $(BUILD)/preload/libwocpatch-multitouch.so \
    $(addprefix $(BUILD)/preload/,$(PRELOAD_FIXTURES))
	sh preload/test/preload_test.sh $(abspath $(BUILD)/preload/libwocpatch.so) $(abspath $(BUILD)/preload/target) $(abspath $(BUILD)/preload/work)
	sh preload/test/multitouch_test.sh $(abspath $(BUILD)/preload/libwocpatch-multitouch.so) $(abspath $(BUILD)/preload/multitouch-target) $(abspath $(BUILD)/preload/work-multitouch)

$(BUILD)/preload/target: preload/test/target.c Makefile
	@mkdir -p $(@D)
	gcc -std=gnu99 -O2 -fPIE -pie -Wl,--build-id -o $@ $<

$(BUILD)/preload/libthread.so: preload/test/thread.c Makefile
	@mkdir -p $(@D)
	gcc -std=gnu99 -O2 -fPIC -shared -o $@ $< -lpthread

$(BUILD)/preload/libthreadfail.so: preload/test/threadfail.c Makefile
	@mkdir -p $(@D)
	gcc -std=gnu99 -O2 -fPIC -shared -o $@ $<

$(BUILD)/preload/libfstatfail.so: preload/test/fstatfail.c Makefile
	@mkdir -p $(@D)
	gcc -std=gnu99 -O2 -fPIC -shared -o $@ $< -ldl

$(BUILD)/preload/ifstream: preload/test/ifstream.cpp Makefile
	@mkdir -p $(@D)
	g++ -O2 -fPIE -pie -Wl,--build-id -o $@ $<

$(BUILD)/preload/libcinemo.so: preload/test/cinemo.c preload/test/rtti.h preload/test/iap_structs.h Makefile
	@mkdir -p $(@D)
	gcc -std=gnu99 -O2 -fPIC -shared -o $@ $< -lstdc++

$(BUILD)/preload/guide: preload/test/guide.c preload/test/rtti.h preload/test/iap_structs.h $(BUILD)/preload/libcinemo.so Makefile
	@mkdir -p $(@D)
	gcc -std=gnu99 -O2 -Wall -Werror -fPIE -pie -Wl,--build-id -o $@ $< -ldl  \
		-L$(BUILD)/preload -lcinemo -lstdc++ -Wl,-rpath,'$$ORIGIN'

$(BUILD)/preload/libkfcinemo.so: preload/test/kf_cinemo.c preload/test/rtti.h Makefile
	@mkdir -p $(@D)
	gcc -std=gnu99 -O2 -fPIC -shared -o $@ $< -lstdc++

$(BUILD)/preload/bare/libkfcinemo.so: preload/test/kf_cinemo.c preload/test/rtti.h Makefile
	@mkdir -p $(@D)
	gcc -std=gnu99 -O2 -fPIC -shared -DKF_BARE -o $@ $< -lstdc++

$(BUILD)/preload/libkfloop.so: preload/test/kf_loop.c Makefile
	@mkdir -p $(@D)
	gcc -std=gnu99 -O2 -fPIC -shared -o $@ $<

$(BUILD)/preload/keyframe: preload/test/keyframe.c preload/test/steps.h $(BUILD)/preload/libkfcinemo.so $(BUILD)/preload/libkfloop.so Makefile
	@mkdir -p $(@D)
	gcc -std=gnu99 -O2 -Wall -Werror -fPIE -pie -Wl,--build-id -o $@ $< -ldl -lpthread  \
		-L$(BUILD)/preload -lkfcinemo -lkfloop -lstdc++ -Wl,-rpath,'$$ORIGIN'

$(BUILD)/preload/liblaycinemo.so: preload/test/lay_cinemo.c preload/test/rtti.h Makefile
	@mkdir -p $(@D)
	gcc -std=gnu99 -O2 -Wall -Werror -fPIC -shared -Wl,--build-id -o $@ $< -lpthread -lstdc++

$(BUILD)/preload/layouts: preload/test/layouts.c preload/test/steps.h $(BUILD)/preload/liblaycinemo.so $(BUILD)/preload/libkfloop.so Makefile
	@mkdir -p $(@D)
	gcc -std=gnu99 -O2 -Wall -Werror -fPIE -pie -Wl,--build-id -o $@ $<  \
		-L$(BUILD)/preload -llaycinemo -lkfloop -lstdc++ -lpthread -Wl,-rpath,'$$ORIGIN'

$(BUILD)/preload/libaalcinemo.so: preload/test/aal_cinemo.c preload/test/rtti.h Makefile
	@mkdir -p $(@D)
	gcc -std=gnu99 -O2 -Wall -Werror -fPIC -shared -Wl,--build-id -o $@ $< -lpthread -lstdc++

$(BUILD)/preload/aal: preload/test/aal.c preload/test/rtti.h preload/test/steps.h $(BUILD)/preload/libaalcinemo.so $(BUILD)/preload/libkfloop.so Makefile
	@mkdir -p $(@D)
	gcc -std=gnu99 -O2 -Wall -Werror -fPIE -pie -Wl,--build-id -o $@ $<  \
		-L$(BUILD)/preload -laalcinemo -lkfloop -lstdc++ -Wl,-rpath,'$$ORIGIN'

$(BUILD)/preload/libvsomeip-standin.so: preload/test/vsomeip.cpp Makefile
	@mkdir -p $(@D)
	g++ -std=c++14 -O2 -fPIC -shared -isystem $(CR)/dcsm/third_party/vsomeip/interface -o $@ $<

$(BUILD)/preload/someip: preload/test/someip.cpp $(BUILD)/preload/libvsomeip-standin.so Makefile
	@mkdir -p $(@D)
	g++ -std=c++14 -O2 -Wall -Werror -fPIE -pie -Wl,--build-id -isystem $(CR)/dcsm/third_party/vsomeip/interface -o $@  $< \
		-L$(BUILD)/preload -lvsomeip-standin -Wl,-rpath,'$$ORIGIN'

$(BUILD)/preload/libcinemocp.so: preload/test/cinemo_cp.c preload/test/rtti.h Makefile
	@mkdir -p $(@D)
	gcc -std=gnu99 -O2 -Wall -Wextra -Werror -fno-optimize-sibling-calls -fPIC -shared -Wl,--build-id -o $@ $< -lpthread -ldl -lstdc++

$(BUILD)/preload/view: preload/test/view.c $(BUILD)/preload/libcinemocp.so Makefile
	@mkdir -p $(@D)
	gcc -std=gnu99 -O2 -Wall -Werror -fPIE -pie -Wl,--build-id -o $@ $< -ldl  \
		-L$(BUILD)/preload -lcinemocp -lstdc++ -Wl,-rpath,'$$ORIGIN'

$(BUILD)/preload/view-kf: preload/test/view.c $(BUILD)/preload/libcinemocp.so $(BUILD)/preload/libkfloop.so Makefile
	@mkdir -p $(@D)
	gcc -std=gnu99 -O2 -Wall -Werror -fPIE -pie -Wl,--build-id -o $@ $< -ldl  \
		-L$(BUILD)/preload -lcinemocp -Wl,--no-as-needed -lkfloop -Wl,--as-needed -lstdc++ -Wl,-rpath,'$$ORIGIN'

# A test build that aborts once it has applied: an armed start that crashes.
$(BUILD)/preload/libwocpatch-crash.so: $(PRELOAD_DEPS)
	@mkdir -p $(@D)
	gcc $(PRELOAD_FLAGS) -DWOC_TEST_CRASH $(PRELOAD_LINK) -o $@ $(PRELOAD_SRC) $(PRELOAD_LIBS)

$(BUILD)/preload/libwocpatch.so: $(PRELOAD_DEPS)
	@mkdir -p $(@D)
	gcc $(PRELOAD_FLAGS) $(PRELOAD_LINK) -o $@ $(PRELOAD_SRC) $(PRELOAD_LIBS)

# The touch hooks' test build: carplay's sites and stock bytes replaced by
# the fixture's (WOC_MULTITOUCH_TEST_PROFILE), which reports them itself.
$(BUILD)/preload/multitouch-target: preload/test/multitouch_target.c preload/test/multitouch_targets.S preload/multitouch.h
	@mkdir -p $(@D)
	gcc -std=gnu99 -Wall -Wextra -Werror -O2 -fPIE -pie -Wl,--build-id=sha1 -Ipreload -o $@ $(filter %.c %.S,$^)

$(BUILD)/preload/multitouch_profile.h: $(BUILD)/preload/multitouch-target preload/test/multitouch_test.sh
	sh preload/test/multitouch_test.sh profile $< > $@.tmp && mv $@.tmp $@

$(BUILD)/preload/libwocpatch-multitouch.so: $(PRELOAD_DEPS) $(BUILD)/preload/multitouch_profile.h
	gcc $(PRELOAD_FLAGS) $(PRELOAD_LINK) -I$(@D) -DWOC_MULTITOUCH_TEST_PROFILE='"multitouch_profile.h"' -o $@ $(PRELOAD_SRC) $(PRELOAD_LIBS)

# Link-only stubs exporting the unit libraries' symbols. Each carries the real
# SONAME, so the binary records the right DT_NEEDED.
$(T)/stub/libmfxhw64.so: abi/libmfx.symbols
$(T)/stub/libva.so.1: abi/libva.symbols
$(T)/stub/libva-drm.so.1: abi/libva-drm.symbols
$(T)/stub/libias-media_transport-avb_ufipc_bridge.so.1: abi/libias_avb.symbols
STUBS = $(T)/stub/libmfxhw64.so $(T)/stub/libva.so.1 $(T)/stub/libva-drm.so.1 \
        $(T)/stub/libias-media_transport-avb_ufipc_bridge.so.1

$(STUBS):
	mkdir -p $(@D)
	$(PYTHON) $(CR)/tools/ramses_abi.py stub-source $< > $@.c
	gcc -shared -Wl,-soname,$(@F) -o $@ $@.c

# Each source compiles once, in parallel, with its header dependencies.
WOC_FLAGS = $(filter-out -g -O2,$(CXXFLAGS)) -g0 -O3 -msse4.2 -mpopcnt -mtune=intel -fvisibility=hidden -ffunction-sections -fdata-sections -flto $(CPPFLAGS) \
            -isystem $(CR)/dcsm/third_party/vsomeip/interface -pthread
WOC_LINK  = -Wl,--dynamic-linker=/lib/ld-linux-x86-64.so.2 -Wl,--gc-sections -Wl,--as-needed

$(T)/obj/src/main.o $(T)/obj/src/refused.o: $(T)/obj/%.o: %.cpp component.json
	@mkdir -p $(@D)
	g++ $(WOC_FLAGS) -DWOC_VERSION='"$(VERSION)"' -MD -MP -c -o $@ $<

$(T)/obj/cr/%.o: $(CR)/%.cpp
	@mkdir -p $(@D)
	g++ $(WOC_FLAGS) -MD -MP -c -o $@ $<

$(T)/obj/%.o: %.cpp
	@mkdir -p $(@D)
	g++ $(WOC_FLAGS) -MD -MP -c -o $@ $<

-include $(wildcard $(T)/obj/*/*.d $(T)/obj/cr/*/*.d)

# vsomeip is loaded at run time (src/guidance_link.h): the binary links no
# libvsomeip3, so it starts on head-unit software without it.
$(T)/waze-on-cluster: $(call objs,$(SRC),$(T)/obj) $(STUBS)
	g++ $(WOC_FLAGS) $(WOC_LINK) -o $@ $^ -ldl
	strip $@
	$(PYTHON) $(CR)/dcsm/tools/abi.py check $@ $(CR)/dcsm/abi/libvsomeip3.so.3.symbols   # loader, glibc/libstdc++ limits
	@! readelf -dW $@ | grep -i 'NEEDED.*vsomeip' || { echo "FAIL  $@ needs libvsomeip3: it would not start without it" >&2; exit 1; }
	$(PYTHON) tools/woc_abi.py check-imports $@ --prefix MFX va ias_ -- \
		abi/libmfx.symbols abi/libva.symbols abi/libva-drm.symbols abi/libias_avb.symbols

# A stub of the unit's libvsomeip3, from the shared renderer's DCSM client
# (its ABI list and stub tool): for the navigation's route box
# (src/guidance_link.h) and aapd's input relays.
$(T)/stub/libvsomeip3.so.3: $(CR)/dcsm/abi/libvsomeip3.so.3.symbols
	mkdir -p $(@D)
	$(PYTHON) $(CR)/dcsm/tools/abi.py stub $< $(@D)/vsomeip_stub.S
	g++ -shared -nostdlib -Wl,-soname,libvsomeip3.so.3 -o $@ $(@D)/vsomeip_stub.S

# Frees aapd's input relays at the HMI (src/aa_relays.cpp), against the
# shared renderer's vsomeip headers.
RELAYS_FLAGS = $(filter-out -g,$(CXXFLAGS)) -g0 -Os -mtune=intel -fvisibility=hidden -ffunction-sections -fdata-sections \
	-isystem $(CR)/dcsm/third_party/vsomeip/interface -pthread

$(T)/woc-aa-relays: src/aa_relays.cpp src/aa_relays.h $(T)/stub/libvsomeip3.so.3
	g++ $(RELAYS_FLAGS) $(WOC_LINK) -o $@ src/aa_relays.cpp $(T)/stub/libvsomeip3.so.3
	strip $@
	$(PYTHON) $(CR)/dcsm/tools/abi.py check $@ $(CR)/dcsm/abi/libvsomeip3.so.3.symbols

clean:
	rm -rf $(BUILD)
