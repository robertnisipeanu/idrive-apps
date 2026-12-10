// SPDX-License-Identifier: GPL-3.0-or-later
/* The cluster's navigation view, as the driver set it (CAR › Settings ›
 * Displays › Instrument cluster › Central display area), and whether it
 * keeps the navigation's route box for the cluster empty.
 *
 * The KOMBI reports the setting in KombiIF's (0xB51B major 1, instance 1)
 * field statusConfigurationKombi5, event 0x8037 in eventgroup 0x0001: 9
 * bytes, big-endian, a u32 then five u8,
 *
 *   u32  instrument pack content
 *   u8   instrument pack preselection
 *   u8   navigation display type   0 Off, 1 Route preview, 2 Map view,
 *                                  3 Assisted Driving View; 14 no change,
 *                                  15 not filled
 *   u8   brightness offset, u8 entertainment display, u8 rev counter display
 *
 * The HMI keeps its route box for the cluster (the turn card's source,
 * route_box.h) only with Route preview or Map view: with Off or Assisted
 * Driving View the card gets no manoeuvres while the navigation guides.
 * Assisted Driving View shown by itself while driver assistance is active
 * is not in this field (it keeps the driver's choice); the map gives way to
 * that view then (cluster-render's map_yield_slots), and the card with it. */
#ifndef WOC_CLUSTER_NAV_VIEW_H
#define WOC_CLUSTER_NAV_VIEW_H

#include <stddef.h>
#include <stdint.h>

namespace woc {

const size_t kKombi5Bytes = 9;
const int kNavViewOff = 0, kNavViewRoutePreview = 1, kNavViewMap = 2, kNavViewAssisted = 3;

/* The navigation display type of a statusConfigurationKombi5 payload:
 * 0 to 3, or -1 for a payload of another length or another value. */
inline int cluster_nav_view(const uint8_t *p, size_t n)
{
    if (!p || n != kKombi5Bytes || p[5] > kNavViewAssisted)
        return -1;
    return p[5];
}

/* Why the turn card gets no manoeuvres, for the status: "off" or
 * "assisted_driving_view" while the card is on, the navigation guides
 * (guiding 1) and the setting keeps the route box empty; "" otherwise. */
inline const char *turn_card_blocked(bool card_on, int guiding, int view)
{
    if (!card_on || guiding != 1)
        return "";
    if (view == kNavViewOff)
        return "off";
    if (view == kNavViewAssisted)
        return "assisted_driving_view";
    return "";
}

}  // namespace woc

#endif
