// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';

// The HMI reports an open value list's item by its zero-based row.
// Each list follows the same order as its choices in waze_cluster_control.js.
const MOVE = 'Move the map 10 pixels per press. Centre resets both directions.';
const TURN_CARD = {
    image: 'card-top',
    text: 'See the next turn, distance and arrival time on the map during navigation.',
    choices: [
        { label: 'Off', image: 'card-off', text: "Hide the app's turn card. Directions drawn by your phone can still appear." },
        { label: 'Below the arrow', image: 'card-bottom', text: 'Place directions on one line below your position, leaving the route ahead clear.' },
        { label: 'At the top', image: 'card-top', text: 'Use two lines at the top of the map for the next turn and trip details.' }
    ]
};
const MAIN = {
    wocShowOn: {
        image: 'both',
        text: 'Switch between the cluster and HUD without reconnecting your phone.',
        choices: [
            { label: 'Cluster', image: 'cluster', text: 'To see the map behind the wheel, set Central display area to Map view in the cluster settings.' },
            { label: 'HUD (experimental)', image: 'hud', text: 'Show the map on the windscreen only. You can adjust its size and position below.' },
            { label: 'Cluster and HUD (experimental)', image: 'both', text: "Use both displays. Adjusting the HUD map won't change the cluster map." },
            { label: 'Off', image: 'off', text: 'Return both displays to BMW. You can bring the phone map back without patching again.' }
        ]
    },
    wocProfile: { image: 'profile', text: 'Save the display choice and HUD map settings separately for this driver.' },
    wocGuide: { image: 'turn-box', text: "Hide BMW's turn box over the map. The app's turn card stays available." },
    wocTurnCard: TURN_CARD,
    wocTurnCardSize: { image: TURN_CARD.image, text: 'Resize our turn card. When no directions are active, an example appears for 10 seconds.' },
    wocTurnCardCp: Object.assign({}, TURN_CARD, {
        choices: TURN_CARD.choices.concat(
            { label: 'From map app (CarPlay)', image: 'card-carplay', text: 'Let the iPhone app draw directions on a wider map. Some apps show no turn card.' },
            { label: 'From map app (compact)', image: 'card-carplay-compact', text: "Show the iPhone app's next turn and distance on one line, without the arrival time." })
    }),
    wocTurnCardShow: { image: 'example', text: 'Preview a turn on the cluster for 10 seconds to check the card position.' },
    wocLogs: { image: 'logs', text: 'Save a report to help diagnose a map problem, then download it on your phone.' },
    wocHudKeep: { image: 'hud-keep', text: 'Leave this off to make room for calls, lists and alerts on the windscreen.' },
    wocHudSize: { image: 'hud-size', text: 'Set the map width to 30–85% of the HUD. The map resizes as you adjust it.' },
    wocHudLeft: { image: 'hud-left', text: MOVE },
    wocHudRight: { image: 'hud-right', text: MOVE },
    wocHudUp: { image: 'hud-up', text: MOVE },
    wocHudDown: { image: 'hud-down', text: MOVE },
    wocHudCentre: { image: 'hud-centre', text: 'Move the map back to the middle of the HUD without changing its size.' },
    wocEnable: { image: 'phone-patch', text: 'Restore or update the CarPlay map. Restart iDrive if prompted.' },
    wocDisable: { image: 'phone-unpatch', text: 'The CarPlay map stays off after updates until you choose Patch again.' },
    wocCpColours: {
        image: 'auto',
        text: 'Change the cluster map colours without affecting the centre screen.',
        choices: [
            { label: 'Auto', image: 'auto', text: 'Switch between light and dark as the car changes between day and night mode.' },
            { label: 'Light', image: 'day', text: 'Keep a light background on the cluster map, even at night.' },
            { label: 'Dark', image: 'night', text: 'Keep a dark background on the cluster map, even in daylight.' }
        ]
    },
    wocCpSameView: { image: 'same-view', text: 'Match Apple Maps to the centre screen when your iPhone next connects.' },
    wocAaEnable: { image: 'phone-patch', text: 'Enable the Android Auto map. Set zoom and turn card preferences before restarting iDrive.' },
    wocAaDisable: { image: 'phone-unpatch', text: 'The Android Auto map stays off after updates until you choose Patch again.' },
    wocAaZoom: { image: 'zoom', text: 'Move left for more map or right for larger text. Restart iDrive to apply the change.' },
    wocAaCard: { image: 'phone-card', text: 'Hide the Google Maps card to avoid duplicate directions. Restart iDrive to apply the change.' },
    wocRestart: { image: 'restart', text: 'Apply all pending changes. Your phone will disconnect while iDrive restarts.' }
};

const LOGS = {
    capture: 'Start capture, then reconnect your phone. Select Save logs when the problem occurs.',
    stop: 'You can stop early or wait 5 minutes. Select Save logs to include the capture.',
    save: 'Save the map logs and recent iDrive messages in one file to attach to a problem report.',
    hotspot: "Turn on the car's Wi-Fi hotspot. Connect your phone to it to download saved logs.",
    download: "Connect to the car's Wi-Fi hotspot. Scan the code or open the address to download the logs.",
    failed: 'You can still choose Save logs to report a problem without a capture.'
};

const HINTS = {
    hud: 'To adjust the windscreen map, first select a HUD option under Show on.',
    cluster: 'To use this setting, first select a cluster option under Show on.',
    example: 'Choose a position under Turn card before showing an example.',
    carplay: 'Check the CarPlay status above. These map settings need a supported patch.',
    hudDisabled: 'Update Cluster renderer in the Store. You can still use the map on the cluster.',
    aaPatch: 'Choose Patch under Android Auto first. You can then adjust zoom and the turn card.',
    aaStatus: 'These settings need a compatible Android Auto patch. Check the status above.'
};

module.exports = { MAIN, LOGS, HINTS };
