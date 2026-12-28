// SPDX-License-Identifier: GPL-3.0-or-later
/* The overlay (turn_card.h) is shared by the two projections. With no
 * choice saved it follows turn_card in the configuration over CarPlay's
 * map, and is off over Android Auto's. The phone's own CarPlay card,
 * whole or compact, takes precedence where its layout is available,
 * preserving that overlay choice (or the defaults) for Android Auto and
 * other builds. The state file keeps the compact one as the phone's card
 * and a line more, so an earlier version shows the whole card.
 * Another value in either, or a state file that does not read, counts as
 * off, with a warning. The state file is written whole and renamed into
 * place; one that cannot be written leaves the choice in effect until the
 * service stops, with a warning. */
#ifndef WOC_TURN_CARD_SETTING_H
#define WOC_TURN_CARD_SETTING_H

#include <string>
#include <stdint.h>

namespace woc {

class TurnCardSetting {
public:
    enum Mode { Off, Bottom, Top };

    /* conf: turn_card's value; state_path: the app's choice. */
    TurnCardSetting(const std::string &conf, const std::string &state_path);
    ~TurnCardSetting();
    TurnCardSetting(const TurnCardSetting &) = delete;
    TurnCardSetting &operator=(const TurnCardSetting &) = delete;
    Mode mode() const { return phone() ? Off : saved_ ? saved_mode_ : android_auto_ ? Off : conf_mode_; }
    const char *name() const;
    bool offers_phone() const { return !android_auto_ && phone_layout_; }
    bool phone() const { return offers_phone() && phone_; }
    bool compact() const { return phone() && compact_; }
    /* The app's choice, "off", "bottom", "top" or, on CarPlay, "phone" or
     * "phone-compact". */
    bool set(const std::string &value);
    unsigned size_pct() const { return size_pct_; }
    /* The owner's size, "75".."150" (%) in steps of 5: at once, and saved
     * 500 ms after the last change, in state_path + ".size" (an earlier
     * version reads state_path whole). */
    bool set_size(const std::string &value, int64_t now);
    /* Saves a size whose time has come. */
    void tick(int64_t now);
    /* True when a change of map or available layouts changes the overlay. */
    bool set_projection(bool aa, bool phone_layout);

private:
    void flush_size();
    std::string path_;
    Mode conf_mode_ = Off, saved_mode_ = Off;
    bool saved_ = false;
    bool android_auto_ = false;
    bool phone_layout_ = false, phone_ = false, compact_ = false;
    unsigned size_pct_ = 100;
    unsigned saved_size_pct_ = 100;
    bool size_dirty_ = false;
    int64_t size_save_at_ = 0;
};

}  // namespace woc

#endif
