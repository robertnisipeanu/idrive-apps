#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Robert Nisipeanu
# libwocpatch.so against a test program (target.c): all or nothing, only the
# plan's program, the result file, the redirects, Android Auto's receive
# buffer (fstatfail.c fails fstat); its guidance hooks against
# stand-ins of the Cinemo SDK and vsomeip (guide.c, someip.cpp); its map
# size hooks against stand-ins of Cinemo's Android Auto and CarPlay
# libraries and of carplay's main loop (aasize.c, cpsize.c). Run by `make test-preload` in the unit's
# toolchain image: preload_test.sh <libwocpatch.so> <target> <work dir>
set -eu
LIB=$1 BIN=$2 W=$3
mkdir -p "$W"
fails=0
ok() { echo "ok: $*"; }
bad() { echo "FAIL: $*"; fails=$((fails + 1)); }
id=$(readelf -n "$BIN" | sed -n 's/.*Build ID: *\([0-9a-f]*\).*/\1/p')
set -- $("$BIN" dump)
mva=$2 mstock=$3; ava=$5 astock=$6
mpatched=$(printf 'patched message' | od -An -tx1 | tr -d ' \n')00
apatched=2a000000
plan() {   # plan <file> <build-id> <answer stock> [extra line]
    { echo "wocplan 1"; echo "build-id $2"
      echo "edit message $mva $mstock $mpatched"; echo "edit answer $ava $3 $apatched"
      [ -n "${4:-}" ] && echo "$4"; echo "end ${5:-2}"; } > "$1"
}
run() {   # run <plan> [args] -> stdout of the target; result in $W/result
    : > "$W/result"
    p=$1; shift
    WOC_PATCH_PLAN=$p WOC_PATCH_RESULT=$W/result LD_PRELOAD=$LIB "$BIN" "$@" 2> "$W/err"
}
stock="stock message!! 41414141"

plan "$W/p1" "$id" "$astock"
out=$(run "$W/p1")
[ "$out" = "patched message 2a
child" ] && ok "the plan's edits in .rodata and .text applied" || bad "applied: got '$out' $(cat "$W/err")"
grep -q '"applied":true,.*"edits":\["message","answer"\]' "$W/result" && ok "result: applied, both edits" || bad "result: $(cat "$W/result")"
grep -q '"pid":[1-9][0-9]*,' "$W/result" && grep -q 'applied 2 edits in memory' "$W/err" && ok "stderr says so" || bad "stderr: $(cat "$W/err")"

plan "$W/p2" 0000000000000000000000000000000000000000 "$astock"
out=$(run "$W/p2")
[ "$out" = "$stock
child" ] && [ ! -s "$W/result" ] && [ ! -s "$W/err" ] && ok "another program's plan: nothing, no result" || bad "other build: '$out' result '$(cat "$W/result")'"

plan "$W/p3" "$id" 00000000
out=$(run "$W/p3")
[ "$(echo "$out" | head -1)" = "$stock" ] && grep -q '"applied":false' "$W/result" && grep -q 'answer at .* does not read as' "$W/result" \
    && ok "one site not stock: nothing applied (the other site stays stock)" || bad "mismatch: '$out' $(cat "$W/result")"

plan "$W/p4" "$id" "$astock"; head -c -6 "$W/p4" > "$W/p4c"
out=$(run "$W/p4c")
[ "$(echo "$out" | head -1)" = "$stock" ] && [ ! -s "$W/result" ] && grep -q 'cut short\|not ended' "$W/err" && ok "a plan cut short: nothing, said on stderr, no result" || bad "cut short: $(cat "$W/result" "$W/err")"

plan "$W/p5" "$id" "$astock" "hook answer 1000 x"
out=$(run "$W/p5")
[ "$(echo "$out" | head -1)" = "$stock" ] && grep -q 'unknown line kind' "$W/err" && ok "a kind this library does not know: nothing" || bad "unknown kind: $(cat "$W/result")"

plan "$W/p6" "$id" "$astock" "" 3
out=$(run "$W/p6")
[ "$(echo "$out" | head -1)" = "$stock" ] && grep -q 'its end says 3' "$W/err" && ok "an edit count that does not match: nothing" || bad "count: $(cat "$W/result")"

{ echo "wocplan 1"; echo "build-id $id"; echo "edit far ffffff00 00 01"; echo "end 1"; } > "$W/p7"
out=$(run "$W/p7")
[ "$(echo "$out" | head -1)" = "$stock" ] && grep -q 'not in a loaded part' "$W/result" && ok "an address outside the program: nothing" || bad "outside: $(cat "$W/result")"

{ echo "wocplan 1"; echo "build-id $id"; echo "edit wrap ffffffffffffffff 0000 0101"; echo "end 1"; } > "$W/p7b"
out=$(run "$W/p7b")
[ "$(echo "$out" | head -1)" = "$stock" ] && grep -q 'address overflow' "$W/result" && ok "an address that overflows vaddr+len: nothing" || bad "overflow: $(cat "$W/result")"

out=$(WOC_PATCH_PLAN=$W/none WOC_PATCH_RESULT=$W/result LD_PRELOAD=$LIB "$BIN" 2>/dev/null)
[ "$(echo "$out" | head -1)" = "$stock" ] && ok "no plan file: stock" || bad "no plan: $out"

out=$(LD_PRELOAD=$LIB "$BIN" 2>&1)
[ "$out" = "$stock
child" ] && ok "no WOC_PATCH_PLAN: stock, silent" || bad "unarmed: $out"

# Another library's thread, started before ours (libdlt's in carplay): applied.
THR=$(dirname "$BIN")/libthread.so
: > "$W/result"
out=$(WOC_PATCH_PLAN=$W/p1 WOC_PATCH_RESULT=$W/result LD_PRELOAD="$LIB $THR" "$BIN" 2>/dev/null)
[ "$(echo "$out" | head -1)" = "patched message 2a" ] && grep -q '"applied":true,"threads":2' "$W/result" \
    && ok "a thread another library started: applied, code pages kept executable" || bad "with a thread: '$out' $(cat "$W/result")"

# The test build that aborts once it has applied: the process ends with SIGABRT
# (an armed start that crashes, which boot recovery counts).
CRASH=$(dirname "$LIB")/libwocpatch-crash.so
: > "$W/result"
WOC_PATCH_PLAN=$W/p1 WOC_PATCH_RESULT=$W/result LD_PRELOAD=$CRASH "$BIN" >/dev/null 2>&1 && rc=0 || rc=$?
[ "$rc" -eq 134 ] && grep -q '"applied":true' "$W/result" && ok "the crash test build applies, then aborts" || bad "crash build: rc $rc $(cat "$W/result")"

# The result file is never created by the library.
rm -f "$W/result"
WOC_PATCH_PLAN=$W/p1 WOC_PATCH_RESULT=$W/result LD_PRELOAD=$LIB "$BIN" >/dev/null 2>&1
[ ! -e "$W/result" ] && ok "a missing result file is not created" || bad "result created"

# A plan's redirect: once applied, a read of <from> opens <to>, by fopen,
# open and openat alike; a write opens <from> itself. Not applied (a site
# not stock), or in another program, nothing is redirected.
echo "the original" > "$W/from"; echo "the copy" > "$W/to"
plan "$W/p8" "$id" "$astock" "redirect $W/from $W/to"
out=$(run "$W/p8" read "$W/from")
[ "$out" = "patched message 2a
fopen the copy
open the copy
openat the copy
write itself" ] && grep -q '"applied":true' "$W/result" && ok "redirect: reads open the copy once applied, writes the file itself" || bad "redirect: '$out' $(cat "$W/err")"
plan "$W/p9" "$id" 00000000 "redirect $W/from $W/to"
out=$(run "$W/p9" read "$W/from")
[ "$out" = "$stock
fopen the original
open the original
openat the original
write itself" ] && grep -q '"applied":false' "$W/result" && ok "redirect: nothing redirected when the edits are not applied" || bad "redirect, not applied: '$out'"
plan "$W/p10" 0000000000000000000000000000000000000000 "$astock" "redirect $W/from $W/to"
out=$(run "$W/p10" read "$W/from")
[ "$(echo "$out" | sed -n 2p)" = "fopen the original" ] && ok "redirect: another program's plan redirects nothing" || bad "redirect, other build: '$out'"
out=$(run "$W/p8" read "$W/to")
[ "$(echo "$out" | sed -n 2p)" = "fopen the copy" ] && ok "redirect: other paths open as they are" || bad "redirect, other path: '$out'"
plan "$W/p13" "$id" "$astock" "redirect $W/from $W/missing"
out=$(run "$W/p13" read "$W/from")
[ "$out" = "patched message 2a
fopen the original
open the original
openat the original
write itself" ] && grep -q '"applied":true' "$W/result" && ok "redirect: a target that does not exist leaves the open as it is, errno too" || bad "redirect, no target: '$out'"
plan "$W/p11" "$id" "$astock" "redirect from $W/to"
out=$(run "$W/p11" read "$W/from")
[ "$(echo "$out" | sed -n 2p)" = "fopen the original" ] && grep -q 'bad redirect line' "$W/err" && ok "redirect: a relative path refuses the plan" || bad "redirect, relative: '$out' $(cat "$W/err")"

# std::ifstream, as aapd reads its configuration: redirected too. The plan
# names the test program's ELF header, unchanged, as its one edit.
IFS_BIN=$(dirname "$BIN")/ifstream
ifs_id=$(readelf -n "$IFS_BIN" | sed -n 's/.*Build ID: *\([0-9a-f]*\).*/\1/p')
{ echo "wocplan 1"; echo "build-id $ifs_id"; echo "edit header 0 7f454c46 7f454c46"; echo "redirect $W/from $W/to"; echo "end 1"; } > "$W/p12"
: > "$W/result"
out=$(WOC_PATCH_PLAN=$W/p12 WOC_PATCH_RESULT=$W/result LD_PRELOAD=$LIB "$IFS_BIN" "$W/from" 2> "$W/err")
[ "$out" = "ifstream the copy" ] && grep -q '"applied":true' "$W/result" && ok "redirect: std::ifstream reads the copy" || bad "ifstream: '$out' $(cat "$W/err" "$W/result")"

# The phone's guidance: carplay's hook against the Cinemo stand-in, aapd's
# against the vsomeip stand-in, each only in the plan's program and only
# with the socket and hook named.
D=$(dirname "$BIN")
GUIDE=$D/guide SOMEIP=$D/someip SOCK=$W/guide.sock
gplan() {   # gplan <file> <program>: a plan for that program, its ELF header unchanged
    { echo "wocplan 1"; echo "build-id $(readelf -n "$2" | sed -n 's/.*Build ID: *\([0-9a-f]*\).*/\1/p')"
      echo "edit header 0 7f454c46 7f454c46"; echo "end 1"; } > "$1"
}
gplan "$W/pg" "$GUIDE"; gplan "$W/ps" "$SOMEIP"
grun() {   # grun <plan> <hook> <program> [args]
    p=$1 h=$2 b=$3; shift 3
    : > "$W/result"
    WOC_PATCH_PLAN=$p WOC_PATCH_RESULT=$W/result WOC_GUIDANCE_SOCKET=$SOCK WOC_GUIDANCE_HOOK=$h LD_PRELOAD=$LIB "$b" "$@" 2> "$W/err"
}
out=$(grun "$W/pg" cinemo "$GUIDE")
[ "$(echo "$out" | sed -n 1,2p)" = "open 59 update 1 maneuver 6 lane 1
session hooked guidance hooked" ] && ok "CarPlay: Open and every callback still run, their results passed back" || bad "carplay hook: '$out' $(cat "$W/err")"
[ "$(echo "$out" | grep -c '^maneuver ')" -eq 6 ] && echo "$out" | grep -q '^maneuver 7 type 30 road Rotunda dist 800 exit 90$' \
    && echo "$out" | grep -q '^maneuver 8 type 12 road  dist 50 exit -$' && ok "CarPlay: six manoeuvres sent, each as the SDK passed it" || bad "manoeuvres: '$out'"
echo "$out" | grep -q '^update state 1 dist 300 units 2 road Rua Atual list 3,4,5,6,7,8$' && ok "CarPlay: the update with the current list" || bad "update: '$out'"
grep -q 'guidance hook cinemo to' "$W/err" && ok "CarPlay: stderr names the hook" || bad "stderr: $(cat "$W/err")"
out=$(grun "$W/pg" cinemo "$GUIDE" twice)
[ "$(echo "$out" | grep '^open' | sed -n 2p)" = "open 59 update 2 maneuver 12 lane 2" ] && [ "$(echo "$out" | grep -c '^update ')" -eq 2 ] \
    && ok "CarPlay: a second session hooked as well, the vtable copies reused" || bad "second session: '$out'"
export WOC_TEST_SESSION=other
out=$(grun "$W/pg" cinemo "$GUIDE")
unset WOC_TEST_SESSION
[ "$out" = "open 59 update 1 maneuver 6 lane 1
session stock guidance stock" ] && ok "CarPlay: a session whose class is not an ICinemoIAP, nothing hooked, nothing sent" || bad "other session: '$out' $(cat "$W/err")"
out=$(grun "$W/pg" cinemo "$GUIDE" other)
[ "$out" = "open 59 update 1 maneuver 6 lane 1
session hooked guidance stock" ] && ok "CarPlay: a route guidance object whose class is not an ICinemoIAPRouteGuidance, not hooked, nothing sent" || bad "other guidance: '$out' $(cat "$W/err")"
out=$(grun "$W/pg" cinemo "$GUIDE" bad)
long=$(i=0; while [ $i -lt 127 ]; do printf '\303\251'; i=$((i + 1)); done)
first64=$(i=0; while [ $i -lt 64 ]; do [ $i -gt 0 ] && printf ','; printf '%d' $i; i=$((i + 1)); done)
[ "$(echo "$out" | sed -n '/^bad /,$p')" = "bad update 14 maneuver 12
maneuver 3 type 2 road Fim dist 120 exit -
maneuver 4 type 2 road $long dist 120 exit -
maneuver 5 type 54 road Rua Um dist 120 exit -
maneuver 6 type 2 road Rua Um dist 120 exit - angles 16
update state 1 dist 300 units 2 road Rua Atual list $first64
update state 1 dist 300 units 2 road Rua Atual list 3,9
update state 1 dist 300 units 2 road Rua Atual list 3,4,5,6,7,8" ] \
    && ok "CarPlay: unreadable structs, strings and lists, values out of range and strings not UTF-8 sent nothing; carplay's callbacks still ran; the good ones went out, lists cut to their caps, any type and index as sent" \
    || bad "bad structs: '$out' $(cat "$W/err")"
with=$(grun "$W/pg" cinemo "$GUIDE" bench 2000 | grep '^bench')
without=$(WOC_GUIDANCE_SOCKET=$SOCK "$GUIDE" bench 2000 | grep '^bench')
echo "info: CarPlay callback, hooked: $with; stock: $without (ns)"
out=$(WOC_GUIDANCE_SOCKET=$SOCK WOC_GUIDANCE_HOOK=cinemo LD_PRELOAD=$LIB "$GUIDE" 2>&1)
[ "$out" = "open 59 update 1 maneuver 6 lane 1
session stock guidance stock" ] && ok "CarPlay: no plan, nothing hooked, nothing sent" || bad "unarmed: '$out'"
gplan "$W/po" "$BIN"
out=$(grun "$W/po" cinemo "$GUIDE")
[ "$out" = "open 59 update 1 maneuver 6 lane 1
session stock guidance stock" ] && ok "CarPlay: another program's plan, nothing hooked" || bad "other plan: '$out'"
: > "$W/result"
out=$(WOC_PATCH_PLAN=$W/pg WOC_PATCH_RESULT=$W/result LD_PRELOAD=$LIB "$GUIDE" 2>&1 | grep -v 'applied 1 edits')
[ "$out" = "open 59 update 1 maneuver 6 lane 1
session stock guidance stock" ] && ok "CarPlay: the plan applied but no hook named, nothing hooked" || bad "no hook named: '$out'"
out=$(grun "$W/pg" someip "$GUIDE")
[ "$(echo "$out" | sed -n 2p)" = "session stock guidance stock" ] && ok "CarPlay: aapd's hook named, carplay's not taken" || bad "other hook: '$out'"
out=$(: > "$W/result"; WOC_PATCH_PLAN=$W/pg WOC_PATCH_RESULT=$W/result WOC_GUIDANCE_SOCKET=$W/nobody.sock WOC_GUIDANCE_HOOK=cinemo LD_PRELOAD=$LIB "$GUIDE" 2>/dev/null)
[ "$(echo "$out" | sed -n 1,2p)" = "open 59 update 1 maneuver 6 lane 1
session hooked guidance hooked" ] && ok "CarPlay: nobody listening, carplay runs on" || bad "no listener: '$out'"
out=$(grun "$W/ps" someip "$SOMEIP")
[ "$out" = "sent fb35 13 300
sent 1234 13 300
sent fb35 12 4
sent fb35 9 8
someip method 13 version 1 bytes 300 00..2b
someip method 9 version 1 bytes 8 00..01
use count 1" ] && ok "aapd: every message sent, 0xFB35's events and guidance state passed on, the payload's references given back" || bad "someip hook: '$out' $(cat "$W/err")"
out=$(grun "$W/ps" cinemo "$SOMEIP")
[ "$(echo "$out" | grep -c '^someip')" -eq 0 ] && [ "$(echo "$out" | grep -c '^sent')" -eq 4 ] && ok "aapd: carplay's hook named, nothing passed on" || bad "someip, other hook: '$out'"
out=$(WOC_GUIDANCE_SOCKET=$SOCK WOC_GUIDANCE_HOOK=someip LD_PRELOAD=$LIB "$SOMEIP" 2>&1)
[ "$(echo "$out" | grep -c '^someip')" -eq 0 ] && [ "$(echo "$out" | grep -c '^sent')" -eq 4 ] && ok "aapd: no plan, nothing passed on" || bad "someip unarmed: '$out'"

# Android Auto's receive buffer: in a program whose plan redirects
# /etc/aapd.conf, the first SO_RCVBUF of exactly 16384 on each connected TCP
# socket is skipped; every later call on it, and every other socket, passes.
armed="accepted 16384 kept
accepted 16384 set
accepted 65536 set
accepted 16384 set
reconnect 16384 kept
reconnect 16384 set
other-first 40000 set
other-first 16384 set
smaller 8192 set
listener 16384 set
unconnected 16384 set
udp 16384 set
udp-connected 16384 set
unix 16384 set
after-others 16384 kept"
passed=$(echo "$armed" | sed 's/ kept$/ set/')
plan "$W/p14" "$id" "$astock" "redirect /etc/aapd.conf $W/to"
out=$(run "$W/p14" sock)
[ "$out" = "patched message 2a
$armed" ] && ok "aapd: the first SO_RCVBUF 16384 of each connection skipped, later calls and other sockets passed, errno kept" || bad "aapd sock: '$out' $(cat "$W/err")"
out=$(WOC_GUIDANCE_HOOK=someip run "$W/p14" sock)
[ "$out" = "patched message 2a
$armed" ] && ok "aapd with its guidance hook: the same" || bad "aapd sock, someip: '$out' $(cat "$W/err")"
: > "$W/result"
out=$(WOC_PATCH_PLAN=$W/p14 WOC_PATCH_RESULT=$W/result LD_PRELOAD="$LIB $(dirname "$BIN")/libfstatfail.so" "$BIN" sock-fstat 2> "$W/err")
[ "$out" = "patched message 2a
fstat-fails 16384 set
then 16384 set
then 16384 set
reconnect 16384 kept" ] && ok "aapd: a socket fstat fails on passes, its next calls too, the next connection skipped again" || bad "aapd sock, fstat fails: '$out' $(cat "$W/err")"
out=$(WOC_GUIDANCE_HOOK=someip run "$W/p1" sock)
[ "$out" = "patched message 2a
$passed" ] && ok "a plan without the aapd.conf redirect, aapd's hook named: every SO_RCVBUF passed" || bad "someip, no redirect: '$out' $(cat "$W/err")"
out=$(WOC_GUIDANCE_HOOK=cinemo run "$W/p1" sock)
[ "$out" = "patched message 2a
$passed" ] && ok "carplay: every SO_RCVBUF passed" || bad "carplay sock: '$out' $(cat "$W/err")"
plan "$W/p15" "$id" 00000000 "redirect /etc/aapd.conf $W/to"
out=$(run "$W/p15" sock)
[ "$out" = "$stock
$passed" ] && grep -q '"applied":false' "$W/result" && ok "aapd plan not applied: every SO_RCVBUF passed" || bad "unapplied sock: '$out' $(cat "$W/err")"
out=$(LD_PRELOAD=$LIB "$BIN" sock 2>/dev/null)
[ "$out" = "$stock
$passed" ] && ok "no plan: every SO_RCVBUF passed" || bad "unarmed sock: '$out'"
out=$("$BIN" sock)
[ "$out" = "$stock
$passed" ] && ok "the test program alone: every SO_RCVBUF set" || bad "no library: '$out'"

# Android Auto's cluster geometry: the hook against the stand-in of Cinemo's
# Android Auto library and its metapool (cinemo_aa.c), driven by aasize.c
# as aapd and the library's session thread would; only in the plan's
# program, only with its aa-size line.
AAS=$D/aasize
buildid() { readelf -n "$1" | sed -n 's/.*Build ID: *\([0-9a-f]*\).*/\1/p'; }
aalib=$(buildid "$D/libcinemo-aa.so")
mkdir -p "$W/aa"
MS=$W/aa/map-size
aaline() { echo "aa-size $MS ${1:-$aalib} 5 15 88 310 3d0 1 4 ${2:-1}"; }
aplan() {   # aplan <file> [line...]: a plan for aasize, its ELF header unchanged
    f=$1; shift
    { echo "wocplan 1"; echo "build-id $(buildid "$AAS")"; echo "edit header 0 7f454c46 7f454c46"
      for l in "$@"; do echo "$l"; done; echo "end 1"; } > "$f"
}
SES=$W/aa/session
arun() {   # arun <plan> <step>...: aasize's output; its stderr in $W/err, the session file $SES (made empty, as arming does)
    p=$1; shift
    : > "$W/result"; : > "$SES"
    WOC_PATCH_PLAN=$p WOC_PATCH_RESULT=$W/result WOC_AA_SESSION=$SES LD_PRELOAD=$LIB "$AAS" "$MS" "$@" 2> "$W/err"
}
msize() {   # msize <file> <seq> <res> <stream> <dpi> <margins> <wmhm> <insets> [<end>]: a map-size file
    printf 'wocsize 1\nseq %s\nowner test\nsize 1088 480\ncp_mm 138 61\ncp_safe 8 368 534 72\naa_res %s\naa_stream %s\naa_dpi %s %s\naa_margins %s\naa_wmhm %s\naa_insets %s\naa_crop 1280 720 0 0 1280 564\nend %s\n' \
        "$2" "$3" "$4" "$5" "$5" "$6" "$7" "$8" "${9:-$2}" > "$1"
}
wide() { msize "$1" "${2:-1}" 3 "1920 1080" 180 "0 0 0 360" "0 360" "505 108 526 60" "${3:-}"; }   # 1600x600
apd() { msize "$1" "${2:-5}" 2 "1280 720" 180 "0 0 0 156" "0 156" "336 84 352 48"; }               # 1088x480, aapd's own
APD="cluster 2 180 180 0 0 0 156 0 156 336 84 352 48 336 84 352 48"
WIDE="cluster 3 180 180 0 0 0 360 0 360 505 108 526 60 505 108 526 60"
aplan "$W/pa" "$(aaline)"
wide "$MS"
out=$(arun "$W/pa" setup print other print session print)
[ "$out" = "create 0 hooked
setup 0 pool hooked
$APD
main 0 3 160
other 1 1 1
$APD
main 0 3 160
session 1 1
$WIDE
main 0 3 160" ] && ok "Android Auto: the cluster's keys are the file's after the connection's read of its resolution, and only then; the main display's stay" \
    || bad "aa refresh: '$out' $(cat "$W/err")"
grep -q 'map size: on: ' "$W/err" && grep -q "map size: this connection's cluster display: 1920x1080 stream, 180/180 dpi" "$W/err" \
    && ok "Android Auto: stderr says the hook is on and what the connection took" || bad "aa stderr: $(cat "$W/err")"
cmp -s "$SES" "$MS" && ok "Android Auto: the session file holds the map-size file the connection took, as it read" || bad "aa session: '$(cat "$SES")'"
out=$(arun "$W/pa" setup other)
[ ! -s "$SES" ] && ok "Android Auto: no connection's read, the session file untouched" || bad "aa session before a connection: '$(cat "$SES")'"
apd "$MS"
out=$(arun "$W/pa" setup session print)
[ "$(echo "$out" | sed -n 4p)" = "$APD" ] && ! grep -q "this connection's cluster display" "$W/err" && cmp -s "$SES" "$MS" \
    && ok "Android Auto: a file with the geometry the display has changes nothing, says nothing; the session file names it" || bad "aa same: '$out' $(cat "$W/err" "$SES")"
wide "$MS"; wide "$W/aa/took"; wide "$W/aa/bad"; sed -i 's/^aa_res 3$/aa_res 4/' "$W/aa/bad"
out=$(arun "$W/pa" setup session put "$W/aa/bad" session print)
[ "$(echo "$out" | sed -n 5p)" = "$WIDE" ] && cmp -s "$SES" "$W/aa/took" \
    && ok "Android Auto: a bad file at the next connection: the display keeps the last file's geometry, the session file names that file" || bad "aa kept: '$out' $(cat "$SES")"
wide "$MS"; rm -f "$SES"
out=$(WOC_PATCH_PLAN=$W/pa WOC_PATCH_RESULT=$W/result WOC_AA_SESSION=$SES LD_PRELOAD=$LIB "$AAS" "$MS" setup session session print 2> "$W/err")
[ "$(echo "$out" | sed -n 5p)" = "$WIDE" ] && [ ! -e "$SES" ] && [ "$(grep -c "$SES cannot be written" "$W/err")" -eq 1 ] \
    && ok "Android Auto: no session file: none made, said once, the display still the file's" || bad "aa no session file: '$out' $(cat "$W/err")"
out=$(WOC_PATCH_PLAN=$W/pa WOC_PATCH_RESULT=$W/result LD_PRELOAD=$LIB "$AAS" "$MS" setup session print 2> "$W/err")
[ "$(echo "$out" | sed -n 4p)" = "$WIDE" ] && grep -q 'the session.s in no file' "$W/err" && ok "Android Auto: no WOC_AA_SESSION: the display still the file's" || bad "aa no env: '$out' $(cat "$W/err")"

# A file that is not whole and consistent: the values stay aapd's, said once.
badfile() {   # badfile <name> <command making $MS>
    n=$1; shift
    rm -f "$MS"
    "$@"
    out=$(arun "$W/pa" setup session session print | sed -n 5p)
    [ "$out" = "$APD" ] && [ "$(grep -c 'the cluster display keeps the geometry it has' "$W/err")" -eq 1 ] && [ -e "$SES" ] && [ ! -s "$SES" ] \
        && ok "Android Auto: $n: the cluster's keys stay aapd's, said once; the session file empty" || bad "aa $n: '$out' $(cat "$W/err" "$SES")"
}
cut_short() { wide "$MS"; head -c -6 "$MS" > "$MS.x"; mv "$MS.x" "$MS"; }
sed_wide() { wide "$MS"; sed -i "$1" "$MS"; }
badfile "no file" true
badfile "a file cut short" cut_short
badfile "an end that is not its seq" wide "$MS" 1 2
badfile "version 2" sed_wide 's/^wocsize 1$/wocsize 2/'
badfile "a key missing" sed_wide '/^aa_insets /d'
badfile "a key twice" sed_wide 's/^\(aa_dpi .*\)$/\1\n\1/'
badfile "a number that is not one" sed_wide 's/^aa_dpi 180/aa_dpi 18x/'
badfile "a field too many" sed_wide 's/^aa_wmhm 0 360$/aa_wmhm 0 360 1/'
badfile "a resolution that is not its stream" sed_wide 's/^aa_stream 1920 1080$/aa_stream 1280 720/'
badfile "margins outside the stream" sed_wide 's/^aa_margins 0 0 0 360$/aa_margins 0 0 0 1080/'
badfile "insets outside the UI" sed_wide 's/^aa_insets 505 108 526 60$/aa_insets 900 108 1100 60/'
badfile "a density out of range" sed_wide 's/^aa_dpi 180 180$/aa_dpi 180 9999/'

# A session ended only for a geometry it did not take, and only while one
# is active.
wide "$MS"; apd "$W/aa/apd"; cp "$W/aa/apd" "$W/aa/apd.txt"
out=$(arun "$W/pa" setup session state 4 put "$W/aa/apd" bye 3000 session print)
[ "$out" = "create 0 hooked
setup 0 pool hooked
session 1 1
bye 1 reason 1
session 1 1
$APD
main 0 3 160" ] && grep -q 'the session ended with DisconnectSession(1)' "$W/err" && cmp -s "$SES" "$W/aa/apd.txt" \
    && ok "Android Auto: a new geometry while a session is active ends it (DisconnectSession(1)); the next connection takes it, the session file names it" \
    || bad "aa bye: '$out' $(cat "$W/err" "$SES")"
wide "$MS"; wide "$W/aa/seq" 2
out=$(arun "$W/pa" setup session state 4 put "$W/aa/seq" bye 1000)
[ "$(echo "$out" | tail -1)" = "no bye" ] && ok "Android Auto: a file whose seq alone changed ends nothing" || bad "aa seq: '$out' $(cat "$W/err")"
wide "$MS"; apd "$W/aa/apd"
out=$(arun "$W/pa" setup session state 1 put "$W/aa/apd" bye 1000)
[ "$(echo "$out" | tail -1)" = "no bye" ] && ok "Android Auto: no session active, nothing ended" || bad "aa idle: '$out' $(cat "$W/err")"
wide "$MS"; apd "$W/aa/apd"
out=$(arun "$W/pa" setup state 4 put "$W/aa/apd" bye 1000)
[ "$(echo "$out" | tail -1)" = "no bye" ] && ok "Android Auto: before any connection read the file, nothing ended" || bad "aa no session: '$out' $(cat "$W/err")"
wide "$MS"; apd "$W/aa/apd"
out=$(arun "$W/pa" setup session state 2 put "$W/aa/apd" sleep 700 state 4 bye 3000)
[ "$(echo "$out" | tail -1)" = "bye 1 reason 1" ] && ok "Android Auto: a session still starting is ended once it is active" || bad "aa starting: '$out' $(cat "$W/err")"
wide "$MS"; wide "$W/aa/bad"; sed -i '/^aa_res /d' "$W/aa/bad"
out=$(arun "$W/pa" setup session state 4 put "$W/aa/bad" bye 1000)
[ "$(echo "$out" | tail -1)" = "no bye" ] && grep -q 'no aa_res' "$W/err" && ok "Android Auto: a bad file ends nothing" || bad "aa bad put: '$out' $(cat "$W/err")"
aplan "$W/pa3" "$(aaline "" 3)"
wide "$MS"; apd "$W/aa/apd"
out=$(arun "$W/pa3" setup session state 4 put "$W/aa/apd" bye 3000)
[ "$(echo "$out" | tail -1)" = "bye 1 reason 3" ] && ok "Android Auto: DisconnectSession is given the plan's reason" || bad "aa reason: '$out' $(cat "$W/err")"

# What does not check is left as it ships.
astock() {   # astock <name> <plan> <stderr pattern|-> [VAR=value]: nothing hooked, nothing ended, no session file written
    n=$1 p=$2 e=$3; shift 3
    wide "$MS"; apd "$W/aa/apd"; : > "$SES"
    out=$(env "$@" WOC_AA_SESSION="$SES" sh -c ': > "$0"; WOC_PATCH_PLAN=$1 WOC_PATCH_RESULT=$0 LD_PRELOAD=$2 "$3" "$4" setup session print state 4 put "$5" bye 1000 2> "$6"' \
        "$W/result" "$p" "$LIB" "$AAS" "$MS" "$W/aa/apd" "$W/err")
    [ "$(echo "$out" | sed -n 4p)" = "$APD" ] && [ "$(echo "$out" | tail -1)" = "no bye" ] && { [ "$e" = - ] || grep -q "$e" "$W/err"; } && [ ! -s "$SES" ] \
        && ok "Android Auto: $n: the cluster's keys stay aapd's, nothing ended, the session file empty" || bad "aa $n: '$out' $(cat "$W/err" "$SES")"
}
aplan "$W/pn"
astock "a plan without the aa-size line" "$W/pn" -
grep -q 'map size' "$W/err" && bad "aa no line: said '$(cat "$W/err")'" || ok "Android Auto: a plan without the aa-size line says nothing of it"
aplan "$W/pb" "$(aaline 0000000000000000000000000000000000000000)"
astock "another build of the library" "$W/pb" 'not of the library build the plan was made for'
astock "an object of another class" "$W/pa" 'its class is not CinemoAndroidAuto' WOC_TEST_AA=other
astock "a setup pool that is not an NmeMetapool" "$W/pa" 'no NmeMetapool at 0x310' WOC_TEST_POOL=other
{ echo "wocplan 1"; echo "build-id $(buildid "$AAS")"; echo "edit header 0 00000000 7f454c46"; aaline; echo "end 1"; } > "$W/pu"
astock "the plan's edits not applied" "$W/pu" 'not applied'
aplan "$W/po" "$(aaline)"; sed -i "s/^build-id .*/build-id $(buildid "$BIN")/" "$W/po"
astock "another program's plan" "$W/po" -
astock "no plan" "$W/none" -
for l in "aa-size map-size $aalib 5 15 88 310 3d0 1 4 1" "aa-size $MS $aalib 5 5 88 310 3d0 1 4 1" "aa-size $MS $aalib 5 15 84 310 3d0 1 4 1" \
         "aa-size $MS $aalib 5 15 88 310 3d1 1 4 1" "aa-size $MS $aalib 5 15 88 310 3d0 4 4 1" "aa-size $MS $aalib 5 15 88 310 3d0 1 4 6" \
         "aa-size $MS $aalib 5 15 88 310 3d0 1 4" "aa-size $MS $aalib 5 15 88 310 3d0 1 4 1 1" "aa-size $MS/ $aalib 5 15 88 310 3d0 1 4 1" \
         "aa-size $MS xyz 5 15 88 310 3d0 1 4 1" "aa-size $MS $aalib 256 15 88 310 3d0 1 4 1"; do
    aplan "$W/pl" "$l"
    astock "a bad aa-size line ($l)" "$W/pl" 'bad aa-size line'
done
aplan "$W/p2a" "$(aaline)" "$(aaline)"
astock "two aa-size lines" "$W/p2a" 'more than one aa-size line'

# CarPlay's cluster geometry: the hook against the stand-ins of Cinemo's
# CarPlay library (cinemo_cp.c), glib's main loop and Qt's
# QCoreApplication::self (mainloop.c), driven by cpsize.c as carplay would;
# only in the plan's program, only with its cp-size line.
CPS=$D/cpsize
cplib=$(buildid "$D/libcinemo-cp.so")
cpv() { "$CPS" dump | awk -v k="$1" '$1 == k { print $2 " " $3 }'; }   # "<vaddr> <bytes>"
TAILV=$(cpv tail) RECONFV=$(cpv reconf) GETV=$(cpv get) SETV=$(cpv set)
mkdir -p "$W/cp"
CMS=$W/cp/map-size
cpline() { echo "cp-size $CMS ${1:-$cplib} 22 26 27 d ${2:-$TAILV} ${3:-$RECONFV} $GETV $SETV 20 20 108 190"; }
cpplan() {   # cpplan <file> [line...]: cpsize's plan: Edit 4's four immediates to the default geometry, and the lines
    f=$1; shift
    { echo "wocplan 1"; echo "build-id $(buildid "$CPS")"
      echo "edit res-mm $(cpv res-mm) 8a0000003d000000"; echo "edit res-px $(cpv res-px) 40040000e0010000"
      echo "edit res-safe1 $(cpv res-safe1) 0000000008000000"; echo "edit res-safe2 $(cpv res-safe2) 7001000016024800"
      for l in "$@"; do echo "$l"; done; echo "end 4"; } > "$f"
}
crun() {   # crun <plan> <step>...: cpsize's output; its stderr in $W/err
    p=$1; shift
    : > "$W/result"
    WOC_PATCH_PLAN=$p WOC_PATCH_RESULT=$W/result LD_PRELOAD=$LIB "$CPS" "$CMS" "$@" 2> "$W/err"
}
csize() {   # csize <file> <seq> <w> <h> <mmw> <mmh> <safe> [<end>]: a map-size file, with Android Auto's lines too
    printf 'wocsize 1\nseq %s\nowner test\nsize %s %s\ncp_mm %s %s\ncp_safe %s\naa_res 2\naa_stream 1280 720\nend %s\n' "$2" "$3" "$4" "$5" "$6" "$7" "${8:-$2}" > "$1"
}
cdef() { csize "$1" "${2:-1}" 1088 480 138 61 "8 368 534 72"; }
cwide() { csize "$1" "${2:-2}" 1600 600 203 76 "12 460 786 90"; }
DEFI="info 1088x480 138x61 8x368+534+72"
WIDEI="info 1600x600 203x76 12x460+786+90"
cpplan "$W/pc" "$(cpline)"
cdef "$CMS"
out=$(crun "$W/pc" print byes)
[ "$out" = "start 0 hooked
$DEFI kept 1 refused 0 pending 0
byes 0 - null" ] && grep -q 'map size: on: .*carplay starts with 1088x480 at 138x61mm, safe 8x368 at 534,72 (file seq 1)' "$W/err" \
    && ok "CarPlay: carplay's start hands Cinemo the file's geometry, the object hooked" || bad "cp start: '$out' $(cat "$W/err")"
cwide "$CMS"
out=$(crun "$W/pc" print)
[ "$(echo "$out" | sed -n 2p)" = "$WIDEI kept 1 refused 0 pending 0" ] && ok "CarPlay: a file of another size at carplay's start: its start describes that one" || bad "cp start wide: '$out' $(cat "$W/err")"
rm -f "$CMS"
out=$(crun "$W/pc" print)
[ "$(echo "$out" | sed -n 2p)" = "$DEFI kept 1 refused 0 pending 0" ] && grep -q "carplay starts with the plan's 1088x480" "$W/err" \
    && ok "CarPlay: no file at carplay's start: the plan's geometry" || bad "cp start no file: '$out' $(cat "$W/err")"

cdef "$CMS"; cwide "$W/cp/wide"
out=$(crun "$W/pc" put "$W/cp/wide" loop 400 print byes)
[ "$out" = "start 0 hooked
$WIDEI kept 2 refused 0 pending 0
byes 0 - null" ] && grep -q "CarPlay's cluster display follows $CMS (on carplay's main thread)" "$W/err" \
    && grep -q "CarPlay's cluster display: 1600x600 at 203x76mm, safe 12x460 at 786,90 (was 1088x480 at 138x61mm, safe 8x368 at 534,72; file seq 2)" "$W/err" \
    && grep -q 'carplay set up its info again: the phone.s next session takes the geometry' "$W/err" \
    && ok "CarPlay: a new geometry with no session: carplay sets up its info again at once, on its main thread; nothing ended" || bad "cp idle: '$out' $(cat "$W/err")"
cdef "$CMS"; cdef "$W/cp/seq" 7
out=$(crun "$W/pc" put "$W/cp/seq" loop 400 print)
[ "$(echo "$out" | sed -n 2p)" = "$DEFI kept 1 refused 0 pending 0" ] && ! grep -q "CarPlay's cluster display:" "$W/err" \
    && ok "CarPlay: a file whose seq alone changed changes nothing" || bad "cp seq: '$out' $(cat "$W/err")"
cdef "$CMS"; cwide "$W/cp/bad"; sed -i '/^cp_safe /d' "$W/cp/bad"
out=$(crun "$W/pc" put "$W/cp/bad" loop 400 print)
[ "$(echo "$out" | sed -n 2p)" = "$DEFI kept 1 refused 0 pending 0" ] && [ "$(grep -c 'no cp_safe: the cluster display keeps the geometry it has' "$W/err")" -eq 1 ] \
    && ok "CarPlay: a file that is not whole changes nothing, said once" || bad "cp bad: '$out' $(cat "$W/err")"
for b in "s/^size 1600 600$/size 1601 600/" "s/^cp_safe 12 460 786 90$/cp_safe 12 460 1590 90/" "s/^cp_mm 203 76$/cp_mm 0 76/" "s/^end 2$/end 3/"; do
    cdef "$CMS"; cwide "$W/cp/bad"; sed -i "$b" "$W/cp/bad"
    out=$(crun "$W/pc" put "$W/cp/bad" loop 300 print)
    [ "$(echo "$out" | sed -n 2p)" = "$DEFI kept 1 refused 0 pending 0" ] && grep -q 'the cluster display keeps the geometry it has' "$W/err" \
        && ok "CarPlay: a file not taken ($b) changes nothing" || bad "cp bad ($b): '$out' $(cat "$W/err")"
done

# A session running: the update waits for its end, and the session ends
# when it took another geometry.
cdef "$CMS"; cwide "$W/cp/wide"
out=$(crun "$W/pc" connect phone-1 possible 0 put "$W/cp/wide" loop 400 print byes idle print)
[ "$out" = "start 0 hooked
$DEFI kept 1 refused 0 pending 1
byes 1 phone-1 null
$WIDEI kept 2 refused 0 pending 0" ] && grep -q 'the session running ended with Disconnect("phone-1")' "$W/err" \
    && ok "CarPlay: a new geometry while a session runs: pending, the session ended with Disconnect(its service, NULL); carplay's end of it sets the info up again" \
    || bad "cp session: '$out' $(cat "$W/err")"
cwide "$CMS"; cwide "$W/cp/wide" 5
out=$(crun "$W/pc" connect phone-1 possible 0 put "$W/cp/wide" loop 400 print byes)
[ "$(echo "$out" | sed -n 2,3p)" = "$WIDEI kept 1 refused 0 pending 0
byes 0 - null" ] && ok "CarPlay: a session that took the file's geometry is not ended" || bad "cp session same: '$out' $(cat "$W/err")"
cdef "$CMS"; cwide "$W/cp/wide"
out=$(crun "$W/pc" possible 0 put "$W/cp/wide" loop 400 print byes)
[ "$(echo "$out" | sed -n 2,3p)" = "$DEFI kept 1 refused 0 pending 1
byes 0 - null" ] && grep -q "the phone's service is not known" "$W/err" && ok "CarPlay: a session with no service known: pending, nothing ended, said" || bad "cp no service: '$out' $(cat "$W/err")"

# A session initialising refuses the info (0xd): the update stays pending
# and is looked at again.
cdef "$CMS"; cwide "$W/cp/wide"
out=$(crun "$W/pc" state 1 put "$W/cp/wide" loop 300 print state 0 loop 1000 print byes)
[ "$out" = "start 0 hooked
$DEFI kept 1 refused 1 pending 1
$WIDEI kept 2 refused 1 pending 0
byes 0 - null" ] && grep -q 'a session is initialising (SetInitialInfoResponse 0xd): the update is pending, looked at again' "$W/err" \
    && ok "CarPlay: refused while a session initialises: pending again, handed over on a later look" || bad "cp busy: '$out' $(cat "$W/err")"
cdef "$CMS"; cwide "$W/cp/wide"
out=$(crun "$W/pc" connect phone-2 state 1 put "$W/cp/wide" loop 300 state 2 possible 0 loop 1000 print byes idle print)
[ "$(echo "$out" | sed -n 2,4p)" = "$DEFI kept 1 refused 1 pending 1
byes 1 phone-2 null
$WIDEI kept 2 refused 1 pending 0" ] && ok "CarPlay: refused, then the session started with the old geometry: it is ended; its end sets the info up" \
    || bad "cp busy then session: '$out' $(cat "$W/err")"
# A connection coming up may have read the info before: looked at until it runs.
cdef "$CMS"; cwide "$W/cp/wide"
out=$(crun "$W/pc" connect phone-3 put "$W/cp/wide" loop 300 possible 0 loop 1000 print byes)
[ "$(echo "$out" | sed -n 2,3p)" = "$WIDEI kept 2 refused 0 pending 0
byes 1 phone-3 null" ] && ok "CarPlay: set up again while a connection came up: the session it started is ended" || bad "cp connecting: '$out' $(cat "$W/err")"

# What does not check is left as it is.
cstock() {   # cstock <name> <plan> <stderr pattern|-> <kept> [VAR=value]: nothing set up again, nothing ended
    n=$1 p=$2 e=$3 k=$4; shift 4
    cdef "$CMS"; cwide "$W/cp/wide"
    out=$(env "$@" sh -c ': > "$0"; WOC_PATCH_PLAN=$1 WOC_PATCH_RESULT=$0 LD_PRELOAD=$2 "$3" "$4" connect phone-1 put "$5" loop 400 possible 0 loop 300 print byes 2> "$6"' \
        "$W/result" "$p" "$LIB" "$CPS" "$CMS" "$W/cp/wide" "$W/err")
    [ "$(echo "$out" | sed -n 2,3p)" = "$k kept 1 refused 0 pending 0
byes 0 - null" ] && ! grep -q 'off the main thread' "$W/err" && { [ "$e" = - ] || grep -q "$e" "$W/err"; } \
        && ok "CarPlay: $n: nothing set up again, nothing ended" || bad "cp $n: '$out' $(cat "$W/err")"
}
cstock "the main loop on another thread" "$W/pc" 'not carplay.s main thread' "$DEFI" WOC_TEST_LOOP=thread
cpplan "$W/pcn"
cstock "a plan without the cp-size line" "$W/pcn" - "$DEFI"
grep -q 'map size' "$W/err" && bad "cp no line: said '$(cat "$W/err")'" || ok "CarPlay: a plan without the cp-size line says nothing of it"
cpplan "$W/pcb" "$(cpline 0000000000000000000000000000000000000000)"
cstock "another build of the library" "$W/pcb" 'not of the library build the plan was made for' "$DEFI"
cstock "an object of another class" "$W/pc" 'its class is not CinemoCarPlay' "$DEFI" WOC_TEST_CP=other
cstock "an Application of another class" "$W/pc" 'not a carplay::Application' "$DEFI" WOC_TEST_APP=other
cpplan "$W/pct" "$(cpline "" "${TAILV% *} 488b442408644833042528000001")"
cstock "a builder's tail that is not the plan's" "$W/pct" "off: the IC_HIGH builder's tail is not the plan's" "$DEFI"
rb=${RECONFV#* }
cpplan "$W/pcr" "$(cpline "" "" "${RECONFV% *} cc${rb#??}")"
cstock "a reconfigureIfPossible that is not the plan's" "$W/pcr" "off: reconfigureIfPossible is not the plan's" "$DEFI"
STOCKI="info 1920x900 234x110 612x526+514+192"   # the builder's own geometry: no plan applied
cpplan "$W/pcu" "$(cpline)"; sed -i 's/^edit res-px \([0-9a-f]*\) [0-9a-f]* /edit res-px \1 0000000000000000 /' "$W/pcu"
cstock "the plan's edits not applied" "$W/pcu" 'not applied' "$STOCKI"
cpplan "$W/pco" "$(cpline)"; sed -i "s/^build-id .*/build-id $(buildid "$BIN")/" "$W/pco"
cstock "another program's plan" "$W/pco" - "$STOCKI"
cstock "no plan" "$W/none" - "$STOCKI"
CODE="$TAILV $RECONFV $GETV $SETV"
cbad() {   # cbad <what> <line>: a plan with that line refused whole
    cpplan "$W/pcl" "$2"
    cstock "a bad cp-size line ($1)" "$W/pcl" 'bad cp-size line' "$STOCKI"
}
cbad "a relative file" "cp-size map-size $cplib 22 26 27 d $CODE 20 20 108 190"
cbad "a folder" "cp-size $CMS/ $cplib 22 26 27 d $CODE 20 20 108 190"
cbad "a build-id not hex" "cp-size $CMS xyz 22 26 27 d $CODE 20 20 108 190"
cbad "two slots the same" "cp-size $CMS $cplib 22 22 27 d $CODE 20 20 108 190"
cbad "a slot past 255" "cp-size $CMS $cplib 256 26 27 d $CODE 20 20 108 190"
cbad "a busy code of 0" "cp-size $CMS $cplib 22 26 27 0 $CODE 20 20 108 190"
cbad "a tail of 6 bytes" "cp-size $CMS $cplib 22 26 27 d ${TAILV% *} 488b44240864 $RECONFV $GETV $SETV 20 20 108 190"
cbad "a pointer not 8-aligned" "cp-size $CMS $cplib 22 26 27 d $CODE 24 20 108 190"
cbad "a field missing" "cp-size $CMS $cplib 22 26 27 d $CODE 20 20 108"
cbad "a field too many" "cp-size $CMS $cplib 22 26 27 d $CODE 20 20 108 190 1"
cpplan "$W/pc2" "$(cpline)" "$(cpline)"
cstock "two cp-size lines" "$W/pc2" 'more than one cp-size line' "$STOCKI"

# Only the linker's own symbols (_init, _fini, the section bounds), the
# open functions the redirects take, setsockopt, and the four the hooks take.
OPENS='open|open64|openat|openat64|__open_2|__open64_2|__openat_2|__openat64_2|fopen|fopen64|freopen|freopen64'
SOCKS='setsockopt'
HOOKS='CinemoCreateIAP|CinemoCreateAndroidAuto|CinemoCreateCarPlay|_ZN10vsomeip_v316application_impl4sendESt10shared_ptrINS_7messageEE'
nm -D --defined-only "$LIB" | grep -v -E " (__bss_start|_edata|_end|_init|_fini|$OPENS|$SOCKS|$HOOKS)\$" | grep -q . && bad "exports: $(nm -D --defined-only "$LIB")" || ok "exports the open functions, setsockopt and the hooks only"
[ "$(nm -D --defined-only "$LIB" | grep -c -E " T ($HOOKS)\$")" -eq 4 ] && ok "exports the four hooks" || bad "hooks: $(nm -D --defined-only "$LIB")"
[ "$(nm -D --defined-only "$LIB" | grep -c -E " T ($SOCKS)\$")" -eq 1 ] && ok "exports setsockopt" || bad "setsockopt: $(nm -D --defined-only "$LIB")"
[ "$(nm -D --defined-only "$LIB" | grep -c -E " T ($OPENS)\$")" -eq 12 ] && ok "exports each open function" || bad "open functions: $(nm -D --defined-only "$LIB")"
[ $fails -eq 0 ] && echo "preload_test: all passed" || { echo "preload_test: $fails failed"; exit 1; }
