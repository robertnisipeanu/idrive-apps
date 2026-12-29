#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# The touch hooks (wocpatch.c "CarPlay multitouch") against a test program
# (multitouch_target.c): alone and with a Maps plan, only for the verified
# build and a start systemd named, the touch result's states, factory touch
# when a site is not stock or a plan edit is in the code the hooks rely on,
# and the program's file never written. Run by `make test-preload` in the
# unit's toolchain image:
#   multitouch_test.sh profile <target>   the sites as the test build's
#                                         WOC_MULTITOUCH_TEST_PROFILE header
#   multitouch_test.sh <libwocpatch-multitouch.so> <target> <work dir>
set -eu
site() {   # site <name> <field: 2 vaddr, 3 file offset, 4 bytes>
    "$BIN" dump | awk -v n="$1" -v f="$2" '$1 == n { print $f }'
}
bytes() { echo "$1" | sed 's/../0x&, /g; s/, $//'; }
if [ "$1" = profile ]; then
    BIN=$2
    for s in touch register publish_start publish_update; do
        echo "static const uintptr_t ${s}_offset = 0x$(site $s 3);"
        echo "static const uint8_t ${s}_stock[] = {$(bytes "$(site $s 4)")};"
    done
    # The factory reporter stands in for the code the hooks rely on.
    va=$(site stock_touch 2)
    printf 'static const uintptr_t touch_ranges[][2] = {{%#x, %#x}};\n' "0x$va" "$((0x$va + 1))"
    exit 0
fi
LIB=$1 BIN=$2 W=$3
mkdir -p "$W"
fails=0
ok() { echo "ok: $*"; }
bad() { echo "FAIL: $*"; fails=$((fails + 1)); }
id=$(readelf -n "$BIN" | sed -n 's/.*Build ID: *\([0-9a-f]*\).*/\1/p')
RUN=ffffffffffffffffffffffffffffffff
cp "$BIN" "$W/original"
plan() {   # plan <vaddr hex> <stock hex> <patched hex>: one edit, "map"
    printf 'wocplan 1\nbuild-id %s\nedit map %s %s %s\nend 1\n' "$id" "$1" "$2" "$3" > "$W/plan"
}
run() {   # run <program> <plan: yes|no> <touch: yes|no> [VAR=value...]: its stdout
    bin=$1 p=$2 t=$3
    shift 3
    : > "$W/result"; : > "$W/touch"
    set -- LD_PRELOAD="$LIB" INVOCATION_ID="$RUN" "$@"
    [ "$p" = no ] || set -- WOC_PATCH_PLAN="$W/plan" WOC_PATCH_RESULT="$W/result" "$@"
    [ "$t" = no ] || set -- WOC_TOUCH_RESULT="$W/touch" WOC_TOUCH_BUILD_ID="$id" "$@"
    env "$@" "$bin" 2> "$W/err"
}
EVENTS='supplied the 129-byte two-contact HID descriptor
descriptor published to the touch-report connection
descriptor publication rejected by the local SDK
reporter received a touch frame
reporter received multiple contacts
report accepted by the local SDK
report rejected by the local SDK (0xffffffd6)'
expect() {   # expect <what> <stdout wanted> <maps: applied|refused|none> <touch state|none> -- run's arguments
    what=$1 want=$2 maps=$3 state=$4
    shift 5
    out=$(run "$@") && rc=0 || rc=$?
    why=
    [ "$rc" -eq 0 ] && [ "$out" = "$want" ] || why="$why exit $rc, '$out';"
    case $want in multitouch*) hooks=1 ;; *) hooks=0 ;; esac
    case $maps in
        none) [ ! -s "$W/result" ] || why="$why a plan result;" ;;
        applied) grep -q '"applied":true,.*"edits":\["map"\]' "$W/result" || why="$why not applied;" ;;
        refused) grep -q '"applied":false,.*"edits":\[\]' "$W/result" || why="$why not refused;" ;;
    esac
    if [ "$maps" != none ]; then
        [ "$(grep -c '"multitouch":true' "$W/result")" -eq $hooks ] || why="$why plan result's multitouch;"
    fi
    if [ "$state" = none ]; then
        [ ! -s "$W/touch" ] || why="$why a touch result;"
    else
        grep -q "\"run\":\"$RUN\",\"state\":\"$state\"" "$W/touch" || why="$why touch state;"
    fi
    echo "$EVENTS" | { while IFS= read -r e; do
        [ "$(grep -c -F "wocpatch: multitouch $e" "$W/err")" -eq $hooks ] || echo "'$e' not $hooks time(s);"
    done; } > "$W/events"
    why="$why$(cat "$W/events")"
    [ -z "$why" ] && ok "$what" || bad "$what:$why $(cat "$W/result" "$W/touch" "$W/err")"
}
set -- $(site map 2)
mva=$1

plan "$mva" 07 08
expect "touch off: the plan's edit only" 'stock map=8' applied none -- "$BIN" yes no
expect "no systemd invocation: the plan's edit only" 'stock map=8' applied none -- "$BIN" yes yes INVOCATION_ID=
expect "another verified build: the plan's edit only" 'stock map=8' applied none -- "$BIN" yes yes \
    WOC_TOUCH_BUILD_ID="$(echo "$id" | sed 's/./0/g')"
expect "a malformed verified build: the plan's edit only" 'stock map=8' applied none -- "$BIN" yes yes WOC_TOUCH_BUILD_ID=malformed
expect "with a plan: its edit and the hooks, two-finger reports" 'multitouch map=8' applied descriptor-refused -- "$BIN" yes yes
expect "without a plan: the hooks alone, no plan result" 'multitouch map=7' none descriptor-refused -- "$BIN" no yes
expect "neither: the program as it ships, silent" 'stock map=7' none none -- "$BIN" no no

plan "$mva" 07 09
expect "another plan's edit with the hooks" 'multitouch map=9' applied descriptor-refused -- "$BIN" yes yes

# A touch site that does not read as stock: hooks refused, the plan's edit
# still applied.
set -- $(site touch 2) $(site touch 3) $(site touch_alternate 2)
d=$(( (0x$3 - 0x$1 - 5) & 0xffffffff ))
esc=
for k in 0 8 16 24; do esc="$esc$(printf '\\%03o' $(( (d >> k) & 255 )))"; done
cp "$BIN" "$W/changed"
printf "$esc" | dd of="$W/changed" bs=1 seek=$((0x$2 + 1)) conv=notrunc 2>/dev/null
expect "a site not stock, with a plan: its edit, factory touch" 'stock map=9' applied hooks-refused -- "$W/changed" yes yes
expect "a site not stock, without a plan: factory touch" 'stock map=7' none hooks-refused -- "$W/changed" no yes

# A plan edit on a site, or in the code the hooks rely on: hooks refused.
for s in touch stock_touch publish_start publish_update; do
    set -- $(site $s 2) $(site $s 4 | cut -c1-2)
    plan "$1" "$2" "$2"
    expect "a plan edit in $s: its edit, factory touch" 'stock map=7' applied hooks-refused -- "$BIN" yes yes
done

plan ffffffff 7f 00
expect "a plan that does not apply: nothing, factory touch" 'stock map=7' refused hooks-refused -- "$BIN" yes yes

cmp -s "$BIN" "$W/original" && ok "the program's file is never written" || bad "the program's file changed"
[ $fails -eq 0 ] && echo "multitouch_test: all passed" || { echo "multitouch_test: $fails failed"; exit 1; }
