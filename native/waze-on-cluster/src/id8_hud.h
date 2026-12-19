// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/* iDrive 8: the cluster (an IC box) asks for CarPlay's cluster stream and
 * draws the map itself when CarPlay offers it (patch/PATCH.md
 * "carplay.conf"), so this service never draws on the cluster there. It
 * joins the same AVB stream as one more receiver, as on iDrive 7, decodes it
 * and shows the map on the HUD only. A receiver only listens: the stream is
 * started, sized and stopped by the cluster's requests alone.
 *
 * The high display's 1920x900 picture covers both M layouts. BMW's
 * road safe area ends at x=1406, sport starts at x=64. The same crop
 * includes the standard car's safe area and leaves room for Check Control.
 *
 * The status's cluster part reads as the cluster's own map (state
 * "native", "Shown by the cluster", BMW's turn box not held); its HUD part
 * is the HUD feed's, as on iDrive 7. */
#ifndef WOC_ID8_HUD_H
#define WOC_ID8_HUD_H

#include "map_feed.h"
#include "source_crop.h"

namespace woc {

/* The mid display's safe area is 504x456 at 708,153. Match the HUD's
 * aspect ratio while leaving the other stream sizes alone. */
inline LayoutCrop mid_hud(uint32_t w, uint32_t h)
{
    return LayoutCrop{SourceCrop{1920, 720, 560, 150, 800, 460}, w, h, HudPart()};
}

/* s as the app reads it on iDrive 8: the cluster's part the cluster's own
 * map, the HUD's part left as it is but for its default size, iDrive 8's
 * widest also while the renderer is not connected. */
inline void native_cluster(FeedStatus *s, bool live)
{
    s->state = "native";
    s->reason = live ? "Shown by the cluster" : "Waiting for the phone";
    s->stream_reason = false;
    s->target.clear();
    s->page.clear();
    s->cluster = true;
    s->guide_disabled = true;
    s->hosted = false;
    s->hud_standard_pct = kHudMaxPct;
}

}  // namespace woc

#endif
