# waze-on-cluster

The part of [Maps on cluster](../../apps/robertn_waze_cluster) that runs in
the background: it puts the CarPlay or Android Auto map on the instrument
cluster of a BMW with iDrive 7 or iDrive 8.

You don't install or use it on its own. The Store installs it with the
**Maps on cluster** app, and you control it from that app. Settings, what to
do if the map doesn't show, and how to send logs:
[Maps on cluster](../../apps/robertn_waze_cluster/README.md).

## For developers

Shows the CarPlay instrument-cluster map (Waze, Apple Maps or Google Maps),
or Android Auto's (Google Maps), on the instrument cluster of a BMW with an
iDrive 7 head unit (MGU). It runs as root tools on the head unit and is
driven from the HMI by the companion app
[robertn_waze_cluster](../../apps/robertn_waze_cluster).

On iDrive 8 (MGU21) **BMW controls the cluster**. With coding 9 (IC high)
and a compatible CarPlay build, the tool enables the
alternate display in memory so the phone can see it on 5 GHz even if
the head unit advertises only the main screen. Other coding 9 builds and
coding 10 (IC mid) keep the built-in display. For coding 7, the tool checks
the installed CarPlay build for BMW's configuration reader, AVB stream 15
and a matching variant table. If those checks pass, the experimental
in-memory change lets CarPlay offer the high display. It cannot provide
a missing decoder, map slot or request from the cluster. Unrecognised
builds and unreadable coding stay stock. CarPlay 23.12.3 is the firmware
sample tested offline. See [the firmware evidence](patch/PATCH.md#carplayconf-carplay-23123).
Android Auto stays stock on iDrive 8.

The display patches, layout selection and turn cards below apply to iDrive 7.

Both send the cluster map only as H.264 video, with no map data, so this is
a video pipeline:

1. **Ungate the second display.** A patch of carplay, applied in its
   memory at start while `/usr/bin/carplay` stays as it ships, makes `KI_KOMBI_VARIANT` 7 resolve to a supported
   cluster variant, makes CarPlay start the cluster stream itself, and
   advertises the size the map is shown at, and asks the phone for at most
   30 frames a second, the most the map is updated, to save the Wi-Fi it
   shares with the phone's audio
   ([patch/PATCH.md](patch/PATCH.md)). Another, applied in aapd's memory
   while `/usr/bin/aapd` and `/etc/aapd.conf` stay as they ship, does the
   same for Android Auto (PATCH.md "Android Auto"). Each is applied only where it is supported,
   and each on its own.
2. **Capture.** The phone sends the stream as RTP to the stock media-bus sink,
   AVB stream `media_transport.avb_streaming.15`; the render joins it as an
   extra receiver. It also listens on a local UDP port and a FIFO, which
   other sink patches can point at.
3. **Decode.** One decode thread depacketises RTP to H.264 Annex B
   (`src/rtp_h264.*`) and decodes it with the unit's Intel Media SDK / VAAPI
   on `/dev/dri/renderD128`, through any lost packets.
4. **Draw.** Each frame goes to the shared cluster renderer,
   [cluster-render](../cluster-render), as a video layer (`src/map_feed.*`)
   on its `map` target, and on `hud` when the map is shown there.

### CarPlay multitouch

The app's CarPlay section (iDrive 7) has a **Multitouch** setting, on by
default, that lets CarPlay apps take two fingers, so maps pinch to zoom.
It works with or without the cluster map, on carplay 22.28.3 only
(SHA-256 `ddb33e33…3e50`); on another build the setting reads unavailable
and CarPlay keeps its factory touch. A change takes effect when CarPlay
next starts: the app restarts CarPlay when the restart guard allows it,
and otherwise shows the change as pending a head-unit restart. If
CarPlay crashes with multitouch on, the setting is suspended and CarPlay
starts again with factory touch; turn it on in the app to try again
(PATCH.md "CarPlay multitouch").

### Install and remove

#### Store installation

The Store installs it with the app `robertn_waze_cluster`; it requires
`cluster-render` and `mgu-deploy` (`component.json`, `"requires"`).

**Install.** The deploy tool runs `patchd.js activate` as root. On a car
coded `KI_KOMBI_VARIANT` 7 (`high_4_1`, as the firmware's
`/run/variant/kombi` names it), the patcher locates and verifies each edit
site in the installed CarPlay build. Only iDrive 7 assumes 7 when coding
is unreadable. If the checks pass, it plans the patch in memory and arms
CarPlay's next start, on trial until it has run healthy on that car (see
Boot recovery), and never stops, kills or
restarts CarPlay: the Store shows a restart pending, the app `Status:
Patched after restart`, and one head-unit start runs CarPlay with the
patch. Over an earlier release's patch of `/usr/bin/carplay` it puts the
shipped file back in the same step; the earlier patch keeps running until
CarPlay next starts, which then applies the patch in memory, so no restart
is needed for it. It then does the same for Android Auto on any aapd build
it can plan: an earlier release's patch of `/usr/bin/aapd` and `/etc/aapd.conf`
goes back as they ship, and the patch is armed in aapd's memory. Where the
sites are not found or not recognised, or another tool's change is found
beside our own edits, it leaves everything as it is, and the app's Status
says why. On compatible iDrive 8 builds with coding 9, CarPlay's
alternate-display check is the only edit, on the same trial and restart
terms. Outside these cases the tool plans nothing, drops a patch planned
for another coding and puts an earlier release's patch back as it ships.
On other coding 9 builds and on coding 10 the cluster handles the map
itself and the app says `Built in`; on 0 (no cluster display) or any other coding the map's
geometry is not known to fit, and it says `Not supported — no cluster
display` or `Not supported — this cluster`. A car software update that
replaces CarPlay or aapd leaves them running as they ship until the next
install or Patch. A patch you turned off with Remove patch stays off across
updates, car software updates and restarts, until you press Patch
(PATCH.md "Install-time activation", "In memory").

**Remove.** In the Store, remove the app, then the tool (refused while the
app is installed). `patchd.js deactivate` turns both patches in memory
off, reverts our edits to carplay, aapd and aapd.conf where an earlier
release wrote them and drops our backups; the deploy tool then removes this
tool's services and files. The next head-unit start runs the original
CarPlay and aapd.

### Using it

The app's **Patch** and **Remove patch** buttons, for CarPlay and for
Android Auto, apply and revert the patches through the root patch daemon
`patchd`. A change takes effect when CarPlay (or aapd) next starts: `patchd`
restarts CarPlay at once only where that cannot restart the head unit
(PATCH.md "Activation"); otherwise, and for Android Auto always (an aapd
started on its own gets no touch input), the app shows **Restart head
unit**.

**Never `systemctl stop` or `restart` carplay or aapd**: CarPlay dumps core
on SIGTERM, which restarts the head unit.

**Boot recovery.** If a patch keeps the head unit restarting, the boot step
stops arming CarPlay's patch in memory (and restores the original aapd)
before CarPlay (or aapd) starts: after three failed starts for a patch not
yet proven on that car, after five for a proven one, or, where the head unit
stays up, at CarPlay's first crash in one start for a patch not yet proven,
its second for a proven one. CarPlay comes back without
the map, its Status reads `Removed — head
unit kept restarting`, and its Patch button applies the patch again
(PATCH.md "Boot recovery"). A start in which CarPlay ran a healthy minute
counts as one that ended in order, with or without a shutdown record,
unless a crash restarted the head unit; so do the Store's restarts.
Android Auto's patch is removed at the first crash of the patched aapd,
and aapd is started again after every end, so Android Auto comes back
without the cluster map; the patch stays off until
its Patch button applies it, an update brings a newer patch, or a car
software update replaces aapd or aapd.conf (then it is tried again, on
trial).

To break a loop by hand: keep the phone from connecting (unplug it, or turn
off its Wi-Fi and Bluetooth), then over SSH run
`sh /var/opt/waze-on-cluster/current/woc-patch.sh off` (CarPlay: its next
start runs stock) or `... woc-patch.sh aa-revert` (Android Auto), and restart
the head unit.

**Android Auto.** **Zoom out** and **Zoom in** change the density the phone
is told (150-400 dpi, 180 by default; lower shows more map with smaller
text), and **Hide phone's turn card** crops Google Maps' turn card off the
top of the map. Each takes effect when aapd next starts.

**When the map shows.** The map comes up in the cluster's central map slot
at the stream's first non-blank picture and stays while the phone's
cluster stream is live. When the stream ends, stays blank for `blank_ms`
(10 s) or freezes for `freeze_ms` (10 s), the slot goes back to the
cluster's own content until the next picture. The render runs from boot and
decodes whether or not the map is shown, since the phone sends a keyframe
only when its stream starts. A render that missed the start, or whose
decoder gave up, has no picture (status `Stream lost`): with CarPlay it
asks the phone for a keyframe through carplay, at once and then less and
less often while the picture stays lost, and the map returns at the next
keyframe, usually within seconds, with no reconnect (PATCH.md "Keyframe
cadence"). With Android Auto, or without the patch in memory, the map
returns when the phone reconnects. While cluster-render reports the map's target
parked, waiting or unavailable (the cluster shows other content in the slot,
the slot is locked, the HUD gives way to BMW's lists and pop-ups), or its host hides it,
one picture a second is made and none is sent; the newest goes the moment
the map is seen again, and is the first one the cluster writes (cluster-
render's `fresh_ms`) unless the cluster's target cannot wait for it (tiles
of the map a change uncovers there). With a cluster-render that does not
take `fresh_ms`, only a map its host hides counts as not seen.

**BMW's turn box.** While the map shows, BMW's CarPlay turn-by-turn box on
the cluster is hidden (cluster-render README, "Guide hold"). The app's
**Hide BMW's turn box** checkbox turns that off and on at once.

**Turn card.** The next manoeuvre (an arrow, the distance and the road),
the arrival time and the time left as an image layer over the cluster map
(`src/turn_card.h`): at the top of the map, on two lines (the default);
below the phone's position arrow and the street name it writes there,
compact (all on one line); or none. It shows and hides with the map, on
the map slot or where an app that hosts the map gives it a place ("Inside
another app's scene" below), not on the HUD. The app's **Turn
card** sets where, kept in `turn_card_state_file`. Where the carplay
build allows it, CarPlay asks the phone for the map alone and centres its
car arrow in a narrow safe area (PATCH.md, Edit 4 "Safe area" and Edit 6).

**Size** (`turn_card_size`, 75-150%, kept in `turn_card_state_file.size`)
scales the card's layer around its horizontal centre and its top edge (the
compact card's bottom edge). Above 125% the card is drawn narrower, so it
stays within 450 pixels of the map, the part the cluster shows in full.
The app's slider sends a `maneuver` example with `if_idle` while it moves:
shown only while the navigation does not guide, ended once it does.

**From map app (CarPlay)** selects the full cluster page with a 504x368
safe area and turns off the overlay. The phone decides which directions
to include. This choice (`carplay_card = phone`) leaves the overlay
position for Android Auto and for builds without that layout intact.
Off and either overlay position on CarPlay restore the map alone. The HUD
shares the cluster's picture when both are on. A HUD on its own keeps
the map alone.

The overlay's arrows follow BMW's own: a
heavy white way to go, the roads not taken (a fork's other branch, the
motorway left, a roundabout's ring) grey. The text is antialiased Roboto drawn ahead of time
(`src/card_font.h`, `tools/card_font.py`; Apache License 2.0,
`LICENSES/Apache-2.0.txt`), with Latin, Greek and Cyrillic letters. A road
name in another script takes its letters from that script's pack in
`fonts/`, drawn ahead of time from Noto (`src/card_pack.h`; SIL Open Font
License 1.1, `LICENSES/OFL-1.1.txt`):

| Pack | Letters | Size |
|---|---|---|
| `card-ko.font` | Korean: KS X 1001's 2,350 Hangul syllables | 345 KB |
| `card-ja.font` | Japanese: kana and JIS X 0208's 6,355 kanji | 1.1 MB |
| `card-zh-hans.font` | Simplified Chinese: GB 2312's 6,763 hanzi | 1.1 MB |
| `card-zh-hant.font` | Traditional Chinese: Big5's 5,401 level 1 hanzi | 920 KB |
| `card-he.font` | Hebrew | 2 KB |
| `card-ar.font` | Arabic, Persian and Urdu letters | 19 KB |
| `card-th.font` | Thai | 5 KB |
| `card-ka.font`, `card-hy.font` | Georgian, Armenian | 4 KB, 6 KB |

A pack is mapped, read-only, the first time a road name has a letter of
its script, and only the parts of it drawn are read from the file; road
names in Latin, Greek and Cyrillic open none. A line's CJK letters come
from the Japanese pack where it has kana, otherwise from the first pack,
in the order of the region the last line that told one apart was in,
Simplified then Traditional Chinese then Japanese, that has them all.
Arabic letters are joined, a Hebrew or Arabic line is shown right to left
with its numbers left to right, and Thai tone marks over a vowel are
raised. Scripts that need a shaping engine (Devanagari and the other Indic
scripts, Khmer, Myanmar, Lao) are not drawn. A letter none of the fonts
has is a `?`, and a line that does not fit ends in an ellipsis.
`make build/host/turn_card_preview` writes every kind of card as one
picture, `scripts` the road names in each pack's script.

What it shows is the phone's own next manoeuvre, whatever the cluster's
central display area is set to, while the patch's hooks report it
(`guidance_socket`, `src/guidance_hook.h`): with CarPlay or Android Auto
patched in memory, `libwocpatch.so` passes on, in carplay, the iAP2 route
guidance as the phone sends it (the current list of manoeuvres, each with
its type, road, distance, side of the road and a roundabout's exit angle)
and, in aapd, the list of events it sends the navigation (ProjectedModeGuiding
0xFB35), each as one datagram to that socket, carplay's only once its
values check (PATCH.md "The phone's guidance"). The card shows the first manoeuvre: CarPlay's with the distance
to it as the phone shows it, Android Auto's with its event's distance; the
whole list is kept. CarPlay's manoeuvre types are drawn as carplay converts
them for the navigation: turns, slight and sharp turns, U-turns over the
side traffic keeps to, keep left or right, an off-ramp as an exit to its
side, a roundabout by its exit angle where traffic keeps right, the
destination ahead or on a side; a ferry, a motorway entry or a change of
motorway get the plain mark. The card follows the hook of the phone whose
guidance the navigation shows (guidingProvider names CarPlay or Android
Auto), and only then. A hook reports until its program ends or its
phone says no route is set (CarPlay's routeGuidanceState no route or
arrived, Android Auto's guidance state inactive); the log has each change of
where the card's manoeuvre comes from.

Otherwise (no hook reporting, among them a carplay whose session or route
guidance the hook does not recognise, the car's own navigation, a
navigation app that sends CarPlay no route guidance) the card shows the BMW navigation's
next manoeuvre as the cluster's route
box has it, CarPlay's guidance included (`guidance = 1`): the tool reads
GuidanceEventList (SOME/IP 0xFB1B, event 0x8002) as uid 5000, the way the
HMI does, and only reads (`src/guidance_link.h`, `src/route_box.h`). Each
of its events is a kind (a turn, a fork, a roundabout, the destination, an
empty slot) and a direction: a turn's straight on, left, slight, sharp,
right or U-turn, a fork's keep left or right, a roundabout's exit (its angle
and number), the destination's side. Distances come in metres or
kilometres. A kind not seen on a drive yet (a ferry, a motorway entry) gets
a plain mark, with the distance and road still shown, and the log names its
number once, never the road. The box empties now and then while the
navigation guides (a route's start, a recalculation); the tool also reads
whether it guides (Guidance 0xFB1A: guidanceState, event 0x8002, for BMW's
own route, and guidingProvider, event 0x8015, for CarPlay's or Android
Auto's), and while it does the card keeps an instruction with no distance
(the way out) through those spells and one with a distance for 2.5 s
(`src/guided_card.h`).

The arrival time at the right of the card follows iDrive's clock format
(`2:01 PM` or `14:01`), even during navigation. The card reads the time
unit from Vehicle's statusNewCurrentUnitsStatusExt (SOME/IP 0xB510, event
0x802E) and uses 24-hour time until it receives a valid setting. The time
left (`12 min`, `1 h 05`) goes below the arrival time, or beside it on the
compact card when there is room for the road.

The destination time comes from Guidance's finalDestinationInfo (event
0x8005, `src/arrival.h`). Nothing in it says whether its hour is the car's
(CarPlay's is UTC until the phone sends its time zone), so the card checks
each payload, as it comes, against
the car's own clock (KombiIF's statusShowTimeDate) plus the time left, and
keeps the outcome until the next one: within 2 min, it shows
it; off by a time zone's whole quarter hours, it shows the car's clock plus
the time left; otherwise, or while the car's clock is not known, no
segment. The log has the event's length and the 26 bytes the card reads, in
hex (not the destination's position after them), and each change of the
check's outcome. The tool loads the unit's libvsomeip3 at run time, once
the card is on, so it starts on head-unit software without vsomeip 3 too.
The cluster's central display area (CAR › Settings › Displays › Instrument
cluster) decides whether there is a route box to read: set to Off or
Assisted Driving View, the navigation gives the card no manoeuvres. The
tool reads that setting (KombiIF's statusConfigurationKombi5, event 0x8037,
`src/cluster_nav_view.h`; the log has the first payload and each change),
and while the card is on, its map shows on the cluster, the navigation
guides and the card follows the route box (no hook reports), the status
line names it:
`"turn_card_blocked":"off"` or `"assisted_driving_view"`. The view the
cluster switches to by itself while driver assistance is active is not part
of that setting, and the status line does not name it.
Without a saved choice the card is at the top over CarPlay's map and off
over Android Auto's, which draws a turn card of its own: the map is the
phone's whose guidance the navigation shows (guidingProvider), or while
none does, Android Auto's while its stream is 1280x720 or 1920x1080 and
CarPlay's alternate screen is not connected. While the app sends a
manoeuvre (its **Show an example**), the card shows the app's until the
app sends `none`, or for 12 s at most (`src/card_choice.h`): the app's own
end does not come while its page is in the background.

**Where the map shows.** The app's **Show on** sets the cluster, the HUD,
both or neither (**Off**), at once. On the HUD the frames are scaled on the
head unit to the size shown (**Size**, 30 % to 85 % of the HUD's width, or
Standard, about 57 %; 45 % to 100 % and 85 % on iDrive 8), moved by **Position**, the corners rounded and a
night map's background made black, which the HUD shows as nothing. With
both, the HUD gets up to half the upload budget, only what it uses. The
HUD map steps aside while BMW's HUD lists and pop-ups show (never for route guidance),
unless **Keep HUD map over BMW's pop-ups** is ticked. **Own settings for
this driver** gives the driver profile in use its own copy of these
settings.

**The HUD on iDrive 8.** The service joins AVB stream 15 automatically
and retries if the bus is unavailable. It rejoins after suspend. Joining
mid-stream can leave the HUD waiting for a keyframe until the next
stream start. Without a detectable alternate-screen connection the
six-second fallback can also time out between sparse map updates. BMW
starts, resizes and stops the stream. The receiver neither claims the
cluster layer nor forces a phone app or a route. A fresh decoded frame
is required even with a connected alternate screen. The app shows
**Waiting for the phone** without a stream. **Shown by the cluster**
means BMW is responsible for a live stream, without confirming visible pixels.

**Cluster and HUD** mirrors the stream on the HUD. On an M car
(`/etc/carplay_bmw_m.conf`) the phone draws in a part of the 1920×900 high
display picture, one for the road layout (1544×644 at 328,148) and one for
the sport layout (672×526 at 34,204), and leaves the rest black; on other
cars in all of it. The tool takes an M area when all of the picture
outside it is black and shows the part around the area's safe area, so no black strip comes on the HUD. The
mid display uses 800×460 at 560,150 in 1920×720. Other sizes and Android
Auto guidance are excluded.
**Size** defaults to 85% of the HUD width and goes up to all of it.
**Position** moves the map. The scene is 353×203, the HUD's map box on the
HUD High 3.5. Other HUDs have other boxes (cluster firmware,
`InputContentResolutionsSystem`): High 4 353×243, C HUD 2 374×240, Mid 1.6
253×132, Rolls-Royce 353×173. On cars with a flag set in the cluster's
vehicle data, High 3.5 has 353×173 and High 4 353×199. The cluster copies
the scene 1:1 and cuts off what is outside the box. While a Check Control
message shows on the HUD, it hides the bottom 75 rows on High 3.5 and High 4.
BMW retains control of the turn box and pop-ups. Check their visibility
and the actual HUD framing in the car before relying on this feature.

**BMW's own route.** While BMW's navigation guides a route of its own, the
map is off on the cluster and the HUD, so they show BMW's map and route,
and it comes back where **Show on** puts it once the route ends. The tool
reads that from the navigation's Guidance service (0xFB1A): guidanceState
active (2) with no phone named in guidingProvider (`src/guided_card.h`,
`GuidedCard::bmw_route`). A CarPlay or Android Auto route the navigation
shows never sets guidanceState: the navigation keeps a state of its own
for a phone's guidance and names the phone in guidingProvider, so a
phone's route never takes the map away. The app shows **Hidden while BMW
navigation guides**. With `guidance = 0` the map stays.

**Inside another app's scene.** An app that shows a scene file on a target
with `layers` 1 can host the map there (cluster-render PROTOCOL.md
"Hosting another target"), and so can an app that draws a target with
layers only, a cluster theme on the panel for example, with no scene file
(PROTOCOL.md "Hosting from layers", cluster-render releases after 0.8.1): the map
is then drawn only in the rect it names, scaled on the head unit to that
part of the picture, under the theme's layers (the map's layer is marked
as the hosted map, so cluster-render knows it). With
`hosted_vpp_scale = 1` the GPU does that scaling instead ("Experimental:
hosted_vpp_scale and always_packed" below). The app hiding its layers,
ending the host or exiting puts the map back on its own slot, and so does
any host whose place the map cannot be drawn in (its part misses the map,
or lands smaller than 64x32), a scene's host included. An app that
shows the map nowhere on one of its pages sends its host with `shown` 0
and `hide` (PROTOCOL.md "Hosting from layers"): the map is then hidden,
nothing of it sent, while the app's layers are drawn on that target and
no other app shows the map; without `hide`, `shown` 0 puts it back on its
own slot. The turn card is drawn on a hosted map only where the app gives
it a place (PROTOCOL.md "The host's turn card"): as **Turn card** sets, at
the app's top or bottom place, at the top when it has none at the bottom,
scaled down to the width it names. With **From map app (CarPlay)** a
hosted map has no card: CarPlay is then asked for the map alone.

### Settings

Settings are in `waze-on-cluster.conf` (documented inline), which each
install writes anew. Besides it and the command line (the Android Auto
crop, PATCH.md), the service reads only the app's saved choices
(`/var/opt/waze-on-cluster/map.state.conf` and the turn-box setting) and
the opt-in settings in `/var/opt/waze-on-cluster/features.conf`. On the
cluster the map goes on its map slot, or into a hosting app's scene or theme.

`/var/opt/waze-on-cluster/waze-on-cluster.local.conf`, which versions up to
0.10.9 read, is not read; it stays on the unit for a downgrade, and the log
names it at each start.

### Map size and upload

The map requests cluster-render's optional map updates on both the cluster
and the HUD. Older renderers ignore the hint. Set the upload budget with `upload_kb_per_s` in
`/var/opt/cluster-render/cluster-render.local.conf` (cluster-render README,
"Upload budget").

The map covers the cluster's central map area, 1088x480 on the 1920x720
panel. The patch advertises exactly that, so `tex_size` must equal it.
`src_crop` takes part of a picture of one size and scales it to `tex_size`
(Android Auto's 1280x720 stream has its map in the top 1280x564).
`map_rect` draws the map stretched into a rect of the map slot.
Set `map_updates = 0` to use the ordinary video uploads and shaders on
both displays. This leaves `pan_blocks` and `picture_fps` independent.
`target_fps` (30) caps the frame rate. `picture_fps` defaults to
30 conversions a second. Every frame is decoded, and a skipped last frame
still gets its picture when the phone goes quiet. Set it to 0 to convert
every frame. While another
app's layer on the cluster asks for upload bandwidth (cluster-render's
`others_fps`), the renderer writes the map at most at the rate it asks, 15
a second at the least, and the pictures follow; when that app hides its
content or exits, both go back to these settings. Nothing is written to
disk for it.
`always_packed = 1` sends fewer bytes for the same map ("Experimental:
hosted_vpp_scale and always_packed" below).

### Map layouts

An app that hosts the map (cluster-render PROTOCOL.md "host") can have it
at a size and safe area of its own: a **map layout**. The phone then draws
its map for that shape, not a cut-out of the 1088x480 one.

**Declaring layouts.** An installed app or tool declares its layouts in
`cluster-map-layouts.json`: an app beside its `package.json` (in its package
tree, `apps/<id>/package/`, and listed in that `package.json`'s `files`,
which is all its OAP package holds), a tool in its installed version folder
(a `files` entry of its `component.json` with `"path":
"cluster-map-layouts.json"`):

```json
{ "version": 1,
  "layouts": [{ "name": "wide", "w": 1632, "h": 720,
                "safe": { "w": 1000, "h": 560, "x": 316, "y": 80 } }] }
```

- The layout's id is `<component id>/<name>`; `name` matches
  `^[a-z0-9][a-z0-9_-]{0,31}$`. The `woc/` prefix is reserved for the
  built-in map and panel and CarPlay's optional `woc/phone`.
- A layout is a `w` x `h` area at (0,0) of the phone's 1920x720 cluster
  stream: `w` 64-1920 and a multiple of 4, `h` an even 32-720 (the sizes
  of the cluster renderer's video layers). `safe` is where the phone
  keeps what matters (the car arrow, the route), in the layout's own pixels,
  inside it and at least 8x16.
- A layout that breaks a rule is refused (with the reason in `layouts` and
  Save logs); the component's other layouts are taken.

**Hosting the map in a layout.** The app sends its host with `layout`, for
example `cr.host('panel', { target: 'map', x: 144, y: 0, w: 1632, h: 720,
layout: 'my_app/wide' })`, and sends it again with another `layout` to
switch. The render serves the host's layout: one the phone's session has
at its own size, switched in place; one only the catalogue has (installed
after the phone connected, or registered again at another size or safe
area) as the largest rect of its shape in the middle of `woc/panel`, made
at its size, until the next phone connection; none,
an unknown one or the host hiding the map: `woc/map`. The unhosted cluster
uses `woc/map` or, for the map app's own CarPlay card, `woc/phone`. With
a host's custom layout, the HUD shows the 1088x480 part of it
around its safe area's centre (or the largest part of that shape it has),
scaled as `woc/map` is, so the HUD looks the same.

**Registering at runtime.** Layouts that depend on the app's settings go
through `cluster_map_layouts.js` (shipped in this tool's folder; copy it
into the app, MPL-2.0):

```js
const layouts = require('./cluster_map_layouts.js');
layouts.register('my_app', [{ name: 'split', w: 1280, h: 720,
    safe: { w: 800, h: 560, x: 240, y: 80 } }], (err) => { ... });
layouts.clear('my_app', (err) => { ... });
```

`register` replaces the app's runtime layouts; they stay while the app is
installed (also across restarts) and go with it. A runtime layout may not
reuse a name of the app's file. When one of them is refused (a rule it
breaks, or no room left in the catalogue), none is taken, the app's
previous runtime layouts stay, and `err` says why.

**`patch.sock` commands** (newline-delimited JSON):

- `{"cmd":"layouts"}` → `layouts-reply`: `catalogue` (`gen`, `layouts`),
  `session` (carplay's: `gen`, `fallback`, `declared`, `off`, `layouts`,
  `stale`: a file whose `pid` is not a running carplay, taken as none),
  `aa_session` (aapd's, the same, its `pid` a running aapd), `active` (`carplay.active`), `aa_active`
  (`aa.active`), `pending`, `waiting_for_connection`,
  `aa_waiting_for_connection`, `refusals`
  (`id`, `reason`), `waiting` (why owners are not being checked now) and
  `owners`.
- `{"cmd":"layout-set","owner":"<id>","layouts":[...]}` and
  `{"cmd":"layout-clear","owner":"<id>"}` → `{"ev":"layout-claim","code",
  "path"}`. The sender proves it is the owner: it creates the empty file
  `path` (in `/dev/shm/waze-on-cluster/claims`, `root:tm_oap_app`, mode
  1770) and sends `{"cmd":"layout-claimed","code"}`. patchd takes the change
  only when that file is a plain file owned by the app's uid (the `userId`
  of its registry entry; each OAP app runs as its own user), or by root for
  an installed tool, then removes it; the answer is `layout-set-reply` or
  `layout-clear-reply` with `ok` and `reason`, or `layout-claimed-reply`
  with `ok` false and `reason` when the claim does not hold. A code is good once, for 60
  s; at most 32 are open, and past that the ask is answered
  (`layout-set-reply` or `layout-clear-reply`, `ok` false, `reason`). A
  file or link made at `path` goes with the code, and so does an empty
  folder; nothing in a folder there is touched. A line is at most 1048576
  bytes (UTF-8; a `layout-set` of the catalogue's 8192 layouts); a longer
  one is answered (`refused`, `cmd` null, `reason`) and the connection
  closed. A line that is not a JSON object with a string `cmd` is answered
  `not a JSON command`, and the connection stays. patch.sock takes 32 connections at once;
  past that the helper's error says Maps on cluster is not reachable.

**Which components count, and for how long.** patchd keeps its own copy of
each owner's layouts (`/var/opt/waze-on-cluster/layout-owners.json`). An
app counts as installed when its registry entry
(`/var/opt/public/oap/oap_12201/data/apps/<id>.json`) has a `userId` whose
home has `source/package.json` named `<id>`; a tool when
`/var/opt/<id>/current/component.json` has its id. A component that is
not installed keeps its layouts while the deploy tool expects it back (an
app in `state.json`'s `apps`, `held`, `inflight` or `data_stash`; a tool
with what an interrupted install leaves in its folder), so an update
never drops them. Otherwise they go once two checks at least 30 s apart
found it gone. An installed app or tool whose `cluster-map-layouts.json`
is missing while the deploy tool updates it (an app in `inflight` or
`held`, a tool with what an interrupted install leaves) keeps the layouts
it declared. patchd decides nothing while `/var/opt/public` is not
mounted, the registry folder is missing, the deploy tool's lock is live or
its `state.json` does not parse. It checks at its start, on changes of
the registry folder, `/var/opt` and `/var/opt/mgu-deploy` (2 s later), 30 s
after a check that could not decide or found a component gone, and every
12 minutes.

**The catalogue.** patchd compiles every kept layout into
`/var/opt/waze-on-cluster/layouts`, written only when its content changes:

```
woclayouts 1
gen <16 hex: the SHA-256 of the layout lines>
layout <id> <w> <h> <safe w> <safe h> <safe x> <safe y>
end
```

Catalogue layouts with the same size and safe area share an area, including
matches for `woc/map` and `woc/panel`. The phone takes at most 2000 areas.
CarPlay adds `woc/phone` only if a slot remains after the catalogue.
The preloads read at most 8192 layouts in 1 MiB:
layouts are taken in the file's order and the rest are refused, each
layout with its reason ("the phone takes at most 2000 layouts", "the
catalogue holds at most 8192 layouts in 1048576 bytes"). The areas are
listed in order of their first layout's id.
With no layout there is no file.

**Applies at next phone connection.** carplay and aapd hand the phone the
catalogue when the phone connects, never during a session. While a CarPlay
or Android Auto session runs with areas that lack a layout of the
catalogue, or have it at another size or safe area, the status has
`layouts_pending` true and the app shows `Map layouts: Applies at next
phone connection`; not when the session's built-ins stand in for that
catalogue (refused, or it did not check: `carplay.session` or `aa.session`
says `gen builtin fallback <gen>`), as it would not apply then either, and
not while the file's `pid` is not a running carplay or aapd.

**The render's side.** When carplay's preload declares view areas, the
phone's cluster stream is one 1920x720 picture and the phone draws its map
in one area of it at a time. The render then serves the active area as the
map (`src/layout_state.h`):

- `/run/waze-on-cluster/layouts/carplay.session` (carplay writes it each
  time it hands Cinemo the areas) lists the session's areas: index, rect of
  the stream, safe area and the layouts each serves, and carplay's process
  id: the render takes it only while that process runs as carplay. `woc/map`
  (1088x480 at 0,0) is index 0 and the area the phone starts at;
  `woc/panel` is the whole 1920x720. Where present, `woc/phone` has the
  same rect as `woc/map` with the full page's safe area and its own index.
- carplay sends `view <w> <h> <x> <y> <monotonic ms>` to the datagram socket
  `/run/waze-on-cluster/view.sock` (the render binds it under another name
  and renames it into place once carplay's group may write to it) the
  moment the phone switches areas.
- The render asks for the area of the layout it wants by writing
  `select <seq> <index>` to `/run/waze-on-cluster/layouts/request`: once at
  each session's start, on each change, and once more when a notice shows
  the phone on another area than the one asked for (a phone that connects
  again starts at `woc/map`), not again until a notice shows it on that
  one. A notice whose rect several areas share is taken as the area asked
  for, else the one of the wanted layout, else `woc/panel` when the wanted
  layout is only in the catalogue, else `woc/map`, else the first of them.
- The decoder crops the active area in place, at the access unit the
  notice's timing picks: the first IDR within three frame intervals of the
  notice, else the first frame arriving a frame interval after it. No
  decoder restart and no keyframe request.
- `woc/map` and `woc/phone` go out exactly as without layouts: 1088x480, the map's layer
  and upload. Any other layout goes out at its own size, in a layer of that
  size: in the rect of the app hosting the map, or fitted in the map slot.

On Android Auto (aapd's plan with an `aa-layouts` line, PATCH.md
"Android Auto's cluster map layouts") the phone's cluster stream is one
1920x1080 picture, each layout a set of margins and insets in it. On
2.4 GHz Wi-Fi the phone takes no 1920x1080 stream but the 1280x720 one the
car offers after it: the same map, and only the layouts that fit 1280x720
(without `woc/panel`; the map stays at `woc/map` for a host that asks for
another):

- `/run/waze-on-cluster/layouts/aa.session` (aapd writes it at each
  session's start) has the same lines (aapd's process id among them, the
  file taken only while that process runs as aapd) and `stream 1920
  1080` or `stream 1280 720`. `woc/map`'s
  rect is the part of the phone's 1280x564 (or, with the turn card hidden,
  1280x720) UI the map is cut from, made at 1088x480 as from the 1280x720
  stream; the panel is the stream's top 1920x720.
- aapd sends the same view notice when the phone answers a change with
  the area's margins and insets; the render tells aapd's notices from
  carplay's by their sender (aapd's user, `cia_13006`).
- The render asks with `select <seq> <index>` in
  `/run/waze-on-cluster/layouts/aa.request`, once at each session's start
  (aapd starts each session at `woc/map` and tells the render so) and on
  each change. A notice that comes after a session's file was written but
  before the render read it counts for that session.
- While `aa.session` says `off` (aapd's hook off, or no session) the 1920x1080 stream is served as `woc/map`, at `src_crop`'s
  rect. Without the file (a stock aapd's 1920x1080 stream, BMW's own
  geometry) no layout is taken.

CarPlay's and Android Auto's layouts are kept apart: each picture takes the
layout of the projection whose session's stream is its sequence's size
(1920x720; 1920x1080 or 1280x720); a stream of another size (1088x480) is
decoded as it always was.

The control socket's `{"cmd":"layout","id":"woc/panel"}` asks for a layout
over the host's until the next `layout` command (an empty `id` gives it
back), for tests and diagnostics. Without a session that declares areas
(an older preload, or none declared) nothing of this runs and the stream is
decoded as it always was.

`probe.txt` has a `layouts:` line (CarPlay's) and an `aa layouts:` line
(Android Auto's): the session's table, the wanted layout
and the area asked for, the active one and what is made of it, the last
notice, and how the last switch was timed (at an IDR, or at a frame's
arrival, and how long after the notice). Save logs adds the catalogue
(`layouts-catalogue.txt`), carplay's session and last switch
(`layouts-carplay.session`, `layouts-carplay.active`), aapd's
(`layouts-aa.session`, `layouts-aa.active`), and in
`patchd-logs.json` the refused layouts and the last runtime registration's
outcome.

**Example.** `examples/cluster-layouts-demo/` is a tool that declares two
layouts, registers a third at runtime and hosts the map in each in turn
(its `demo.js`).

### The map's pictures

A tool or app can read each picture of the map as this tool decodes it,
beside the map on the cluster and the HUD: to show a part of it elsewhere,
say, without a second decoder. Each picture is copied once, however many
read it, and not at all while none does.

- **Native tools:** `include/waze_on_cluster/map_pictures.h`, one C++11
  header to copy. The pixels are read where they are, without a copy.
- **Node tools and apps:** `cluster_map_pictures.js` (shipped in this tool's
  folder; copy it into yours).

Both are MPL-2.0 and show their use at the top. Reading needs the group
`tm_oap_app`, as cluster-render's socket does: every OAP app has it, and a
tool's unit that does not run as root asks for it with
`SupplementaryGroups=tm_oap_app`. A tool or app that reads them requires a
`waze-on-cluster` release that has these files.

**What comes.** The pictures made for the map, and no others: none while the
map is on neither the cluster nor the HUD, about one a second while it is on
one that shows something else, none while the picture stays the same. Their
size is the map layout's and changes with it ("Map layouts"). With
`hosted_vpp_scale` a picture can be a part of the map.

**The protocol**, for a client of its own: connect to
`/run/waze-on-cluster/pictures.sock` and read lines of JSON; ignore an `ev`
or a field you do not know. Nothing is sent to it.

- `{"ev":"hello","version":1,"path":...,"slots":4,"slot_bytes":...,"pixels_at":64}`:
  first. `path` is a file in RAM of `slots` slots; open it read-only and keep
  it open. It is made again for each run of the tool and once all readers
  have left.
- `{"ev":"map","shown":0|1}`: whether there is a map to show. After 0, the
  last picture is no longer the map.
- `{"ev":"picture","seq":...,"slot":...,"id":...,"time_ms":...,"format":"yuv420","w":...,"h":...,"stride":...,"bytes":...}`:
  a new picture, its pixels at `slot * slot_bytes + pixels_at`, `bytes`
  long: `y`, then rows of `stride` bytes with `u` in the first half and `v`
  in the second (`cluster-render`'s `kit/yuv_atlas.h`), full-range BT.601.
  `time_ms` is CLOCK_MONOTONIC. `part_x`, `part_y`, `part_w`, `part_h`, when
  there: the part of the map it is, scaled to `w` x `h`.

A slot starts with its picture's `seq` (64 bits, little-endian), 0 while one
is written. No reader is waited for, so read `seq` there after using or
copying the pixels: when it is not the picture's, they were overwritten and
the result is to be dropped. When several `picture` lines wait, take the
last. A client that does not read its socket until it is full is
disconnected; connect again after any end of the connection.

### Experimental: hosted_vpp_scale and always_packed

Two settings for a head unit that is short of CPU or of upload to the
cluster, for example while an app hosts the map in its own scene. Both are
0 (off) by default, and with 0 nothing changes.

| Key | What it does | When it helps | Cost |
|---|---|---|---|
| `hosted_vpp_scale` | While an app hosts the map and the HUD map is off, the decoder's VPP crops the host's part of each picture and scales it to the size shown, on the GPU. The CPU then copies and packs only that part and scales nothing. | A hosted map: the CPU neither copies the whole 1088x480 frame nor scales it. | VPP's scaling looks a little different from the CPU's. |
| `always_packed` | Every update of the cluster's map, in its own slot or hosted, goes as packed 4x4 colour blocks, never the exact picture. Only the blocks that changed are sent, at most 64 rects an update. The whole packed picture goes once when the map's layer starts (a new stream, a new size, a host moving it). A still map sends nothing. The HUD map is not affected. | Little upload to spare: about a third of the exact bytes, or less, for the same change. | A slightly softer picture: thin lines and small text show the 4x4 blocks. |

They can be used alone or together; with both, the GPU-made part is packed.

**Turning them on.** Add the lines to `/var/opt/waze-on-cluster/features.conf`,
which updates keep and earlier versions do not read:

```
hosted_vpp_scale = 1
always_packed = 1
```

They take effect when waze-on-cluster next starts (the next head-unit
start). A restart of the service applies them at once, but the map stays
blank until the phone connects again.

patchd moves any it finds in `waze-on-cluster.local.conf` to
`features.conf`, so a downgrade never meets them there.

**What they need.**
- Both: a waze-on-cluster whose `waze-on-cluster.conf` has the key. An older
  one does not read `features.conf` and sends the map as with 0.
- `hosted_vpp_scale`: only acts while an app hosts the map (cluster-render
  PROTOCOL.md "Hosting another target") and the HUD map is off. Otherwise
  the map goes as with 0.
- `always_packed`: a cluster-render whose hello has `always_packed`
  (PROTOCOL.md), `pan_blocks = 1`, and a map (or host's part) whose width
  and height are multiples of 4. waze-on-cluster reads the hello at every
  connection, so a cluster-render updated later is picked up when it
  reconnects.

**Checking they work.** In the log ("Logs" below):
- `decoder: VPP makes the output's WxH at X,Y as WxH (hosted_vpp_scale)`:
  the GPU makes the host's part.
- `render: map layer on ... every update packed (always_packed)`: the map is
  packed.

If one cannot be used, the log says why once, and the map goes as with 0:
- `decoder: VPP cannot make ...`: the part is an odd size, outside the
  frame, more than 8 times smaller than its rect, or VPP failed. That
  stream's pictures are scaled on the CPU.
- `render: always_packed: the map's WxH not packed, ...`: the size is not
  a multiple of 4, or cluster-render does not take it.

**Side effects of `hosted_vpp_scale`.**
- The freeze watch and the minute's tally judge a blank or frozen picture
  by the part shown, not the whole frame.
- A host moving the map, the map going back to its own slot when the host
  drops it, and the HUD map turning on all show the map from the phone's
  next frame.

**Apps that host the map** can turn these on for their users by writing the
lines into `features.conf`, never over a value the owner set. Remove the
lines when the app is removed.

Not yet measured on a car: the unit's VPP with a part, the packed picture
and the CPU and GPU cost. `waze-on-cluster.conf` has the details for each
key.

### Logs

For a report, use the app's **Logs** page (Maps on cluster README, "Logs
and reporting a problem"), or run as root on the unit
`sh /var/opt/waze-on-cluster/current/collect-logs.sh [-o <folder>]`: it
writes `woc-logs-<UTC date and time>.tar.gz` into the folder (`/tmp` by
default) and prints its path. The archive holds both tools' logs, the kept
journal, the samples of each second (`samples.log`), patchd's CarPlay and
DLT lines and the DLT capture's own log (`patchd-logs.json`), every
process with its CPU over 3 s, memory, app or service and command line
(`processes.txt`), the status files, the patchers' state and the head unit's restart records.
`kombi-net.txt` shows the head unit's link to the cluster (KOMBI), whose
display service the map needs, as it is when you press Save logs:
strongSwan's IPsec associations (`ipsec statusall`) and journal, the
kernel's IPsec counters, the head unit's sockets to the cluster, vsomeipd's
lines about services coming and going, and a ping of the cluster. Each
command only reads and is stopped after 5 s; SPIs, long hex runs and hex
dumps are left out. The cluster's fault codes are not read.
`incidents.txt` lists the tools' `INCIDENT` lines (each time the map was
lost), the boots and the time of the export, oldest first. Every file is
scrubbed before it goes in: VINs, MAC addresses, IP addresses outside the
car's own networks, Wi-Fi network names, phone and device names, keys and
tokens are replaced by tags (one address keeps one tag within an archive).
The coding image, core dumps and the deploy tool's tokens, credentials and
sources are left out.

- The render's log: `/var/opt/waze-on-cluster/log/waze-on-cluster.log`
  (and `.log.1`), in UTC.
- Its status, once a second: `/run/waze-on-cluster/status.json` (what the
  app shows) and `probe.txt` (the sources, the decoder, losses, timing).
- The journal service keeps in RAM, in `/run/waze-on-cluster-journal/`
  (10 files of 384 KiB), the tools' journal, the lines of carplay, aapd,
  recmgr and the crash handler, systemd's lines about any unit that starts,
  stops, is killed or fails, and the kernel's, without the high-volume
  lines that explain nothing (the firewall's blocked packets, Wi-Fi scans,
  audit records) and with a short summary of each boot's kernel log. Every
  30 s it adds a load line: the load averages, MemAvailable, the processes
  in D state and the 12 processes that used the most CPU, each with the app
  or systemd service it belongs to, its CPU and its memory.
- It writes the newest of those lines to `/var/opt/waze-on-cluster/journal/`
  only when they are worth keeping across a restart: shortly after a
  failure (an `INCIDENT` line, a crash or failure of carplay, aapd or one
  of the tools, a segfault or out-of-memory kill, a boot recovery step, a
  patch removed) and a minute later, and at each head-unit shutdown. Each
  write is one file `journal-<UTC>-<reason>.log` of at most 256 KiB: the
  last 10 minutes not written yet, lines that repeat with other numbers
  kept only 3 times. It keeps 16 files, 2 MiB at most, and removes the
  oldest of a shutdown before the oldest of a failure.
- The journal keeper samples once a second, in RAM only
  (`/run/waze-on-cluster-journal/samples.log` and its rotations: 6 files
  of 512 KiB, 3 MiB: the last hour or so), never
  on the eMMC. Each line has the second's counts: the cluster stream's RTP
  bytes, packets and frames, its largest frame, the oldest packet's wait
  in the render's queue and its lost, unparseable and dropped packets
  (`rtp=bytes/packets/frames max= wait= lost= bad= drop=`) and the
  pictures given to the cluster's and the HUD's layers (`pic=`), then
  cluster-render's upload (`up=bytes/frames holds=`), each group with the
  ms its writer's counts span (`over=`: two of its seconds read in one show
  as about 2000); each P2P interface's and wlan1's
  received and sent bytes, and errors (`e`) and drops (`d`) when there are
  any (`net=`); and the CPU time and run-queue wait in ms of carplay, aapd,
  the AVB stream handler, the ALSA routing adapter and the tool's own
  processes, by name and PID, then of each of their threads that ran or
  waited 0.1 ms or more (`cpu=name/pid:cpu/wait[tid:cpu/wait …]`, from
  `schedstat`; `?` when its threads cannot be read). Lines with
  `#` say what changed: a process found or gone (a new PID is a restart),
  a thread's name and scheduling policy and priority, an interface that
  appears or goes and its carrier changes, the interface CarPlay's and
  Android Auto's connections use, the CarPlay Wi-Fi band and frequency
  patchd reads, the map's state, host and HUD, and each source that cannot
  be read, with why. Processes are looked for every 10 s.
- **Save logs** keeps at most 5 archives in `/var/opt/waze-on-cluster/saved`.
  The Logs page serves them to a phone on the car's Wi-Fi hotspot, at the
  address it shows, while the page is open and for 15 minutes after a save.

### Processes

Each Node process costs the head unit tens of MB of RAM, so the tool runs
as few as it safely can, and native code where it can:

| Service | Runs | As |
|---|---|---|
| `waze-on-cluster` | the render (C++) | `hmi_5000` |
| `waze-on-cluster-patchd` | the patches and settings (`patchd.js`) and the DLT capture (`dlt_capture.js`) | root |
| `waze-on-cluster-recovery` | boot recovery's watcher (`woc-recovery`, Rust; `recovery.js` for each start's boot decision) | root |
| `waze-on-cluster-journal` | the journal keeper and the samples (`woc-journal`, Rust), from 10 s after boot | dynamic user |
| `waze-on-cluster-logs`, `-logs-fw` | Save logs, only while the Logs page needs them | dynamic user, root |

The DLT capture runs inside patchd: both run as root, and a failure of the
capture restarts the capture, not patchd. Boot recovery stays a process of
its own, so a hang, crash or out-of-memory in any other part can never
delay or stop it from recording a crash and turning a patch off. The journal
keeper stays unprivileged, so it never runs as root. A downgrade lays a
`waze-on-cluster-capture.service` that runs the capture on its own; while
that unit is installed or runs, it serves the capture and patchd doesn't.
The capture's own log is in Save logs' `patchd-logs.json` (`capture`).

### The patches

`patch/carplay_patch.js` and `patch/aapd_patch.js` (Node 8, no
dependencies) find their edit sites in the build and check them.
Their edits go into a plan that `preload/wocpatch.c` (`libwocpatch.so`,
preloaded into carplay or aapd) applies in memory; aapd's reads of
`/etc/aapd.conf` open a copy of it with the cluster geometry, in `/run`,
which needs no site in aapd. Android Auto needs the four sites that turn
the cluster display on, size it and start the map; a build where the
place the map is asked for again as the phone reconnects is missing or in
a form the patch does not know is patched without it. Neither file on `/` is
written but to put back a patch an earlier release wrote, from verified
backups, by atomic rename. The install patches any build whose sites are
all found and verify, on trial until it has run healthy on that car; no
list of builds decides it. Edits and sites:
[patch/PATCH.md](patch/PATCH.md).

`woc-patch.sh` (in `/var/opt/waze-on-cluster/current/`) is the shell path,
for reading the patches' state and undoing them without the app:

| Command | |
|---|---|
| `status`, `aa-status` | what is on disk |
| `probe` | where the edit sites are in a carplay binary and whether it is patchable, without writing |
| `aa-probe [<file>]` | the same for aapd (`/usr/bin/aapd` by default) |
| `verify` | whether carplay's patch is complete |
| `off`, `aa-off` | turns carplay's or Android Auto's patch in memory off: the next start runs stock |
| `revert [--force]` | restores the original carplay where an earlier release patched the file; `--force` over another build (a firmware update) |
| `aa-revert [--force]` | restores the original aapd and aapd.conf where an earlier release patched them |

It remounts `/` read-write only for the write.

### Building and testing

```sh
make test-fast                    # incremental host checks for development
make test                         # fresh host tests against the latest release
make test-rollback                # just the rollback scenarios
make test-history                 # fresh host tests including the historical matrix
make test-preload                 # libwocpatch.so against a test program, with the unit's toolchain in Docker
make test-x86                     # the C++ tests with the unit's toolchain in Docker (SSE2 paths)
make target                       # build/target/waze-on-cluster and woc-aa-relays in Docker, imports checked
make test-firmware ROOTFS=<dir>   # DLT capture against the unit's own dlt-daemon in Docker
make test-msdk-sw MFXSW=<dir>     # the decoder's layouts against the unit's software Media SDK in Docker
```

Use `make test-fast` between edits. Make builds the host binaries before
checking for matching passes in this clone's private Git directory. Native
checks depend on the executables and fixtures they use. Rust tests and
Clippy also depend on the daemon sources, lockfile and tool versions.
Each Node target tracks the files it reads, including helpers and host
daemons. The runner also checks test drivers, release tags, Node version,
platform and supplied firmware. Matching firmware scans and compiled Node
code can be reused between fast runs. CI and filtered runs bypass saved passes.

`make test` executes every target with a new, empty scan directory. The
tests share firmware scans and SHA-256 work on byte-identical inputs.
The first command of each kind through the CLI helper and the first
install and removal hooks in each group use real subprocesses. Repeated
hooks and their repeated reverts run in a worker local to the test.
It reloads modules that depend on the fixture and keeps the scanners.
Repeated systemctl queries for the same simulated service state reuse
the fixture script's answer. The worker exits with the test. Nothing
runs between suites.

Socket daemons with the CLI helper run each patcher's first status, plan
and overlay read per test group in a separate process, then use a worker.
The rollback parts count as one group. This checkout and the latest
release (0.18.7 or later) each run repeated plans and restores in an
isolated worker loaded from that version. Each scenario gets private
copies of the saved plan and state. Reuse requires unchanged stock bytes
and file identity. Older releases run in separate processes.

The tests exercise density and card decisions directly. At every density
from 150 to 400 the CLI must write the expected binary edits and a copy
of the configuration with that density. Android Auto socket cases that
need only a second service use a small synthetic CarPlay image.
Dual-service checks use both originals.
Recovery trip sequences share serialized state in memory between boots
under a controlled clock. File durability, native boots, signals, fault
injection and hook deadlines retain their integration tests.

Use `make test WOC_REAL_CLI=1` to run the CLI in separate processes, use
real firmware where supplied and keep state on disk, without worker reuse
or shared scans.
Boot recovery, logging and capture tests run independent cases side by
side, each with its own temporary files.
For one test, e.g. `make node-patchd_activate` or `make node-aapd.socket`,
the named target always runs. Use `make test` for fresh verification.

Routine rollback checks compare this checkout with the newest release tag.
Fetch tags when updating the checkout. Two earlier patchers still create
on-disk fixtures for recovery tests because current versions only plan in
memory. The configuration checks read shipped defaults in a batch.
A single Make target such as `make node-rollback.4` also uses the latest
release. Use `make node-rollback.4 HISTORY=all` for the whole history of
that group. Direct Node runs also default to the latest release. Use
`HISTORY=all node patch/test/rollback_test.js` for the complete matrix.

Use `make test-rollback HISTORY=all` for all tags, older release pairs and
the transition from a separate capture service to capture inside patchd.
The weekly and manual Historical rollback compatibility workflow runs that
matrix on synthetic inputs. For full coverage run `make test-history` with
the firmware inputs below. Release trees are shared by Git tree ID across
worktrees. Rollback workers share the stock CarPlay scan and the on-disk
patch fixture for the duration of a run. Each worker tests its own copy.
Local caches live in `woc-release-trees`, `woc-test-results`, `woc-test-scans`
and `woc-node-compile-cache` under the common Git directory. They can be
removed between runs.

The host suite starts long tests early. The renderer kit and Cargo share
Make's job pool with the other tests. Host C++ builds use ccache when
installed. Pass `RUSTC_WRAPPER=sccache` to opt in to a persistent cache
server for host Cargo builds. The head-unit release builds are independent
of these caches.

`test-msdk-sw` takes `MFXSW`, a folder with the unit's `libmfxsw64.so` and
the `libva.so.1` it needs (links to them do), and decodes
`test/data/layout_1920x720.h264` (ffmpeg's `testsrc2`, one SPS and one
keyframe) with layouts switched in place; each 1:1 layout's pictures must
equal that part of the whole picture byte for byte.

`CR` names cluster-render's tree, `../cluster-render` by default; it also
gives the log, the config, the unit's ABI tools and the build image. The
target builds in Ubuntu 18.04 (gcc 7.5, glibc 2.27) against link-only stubs
of the unit's libmfx, libva, libva-drm and IAS AVB bridge
(`abi/*.symbols`).

The repository carries no BMW binary. The patch tests take copies of the
unit's files: `CARPLAY_BIN` (carplay 22.28.3), `CARPLAY_BINS` (other
carplay builds, separated by `:`), `AAPD_BIN` (aapd 22.39.3),
`AAPD_CONF` and `AAPD_BINS` (other aapd builds, separated by `:`),
`CINEMO_AA_LIB` and `CINEMO_AA_LIBS` (Cinemo's Android Auto library); tests
that need one are skipped without it. `test-firmware` takes `ROOTFS`, an
extracted root file system of the unit.

### License

GPL-3.0-or-later (`LICENSE`); `js/cluster_map_layouts.js`,
`js/cluster_map_pictures.js`, `include/waze_on_cluster/` and
`examples/cluster-layouts-demo/` are MPL-2.0 (`LICENSES/MPL-2.0.txt`), so
apps may copy them. `abi/include/mfx/` is a subset of the Intel
Media SDK headers under the MIT license (`abi/include/mfx/LICENSE`).
Third-party files keep their own licenses.
