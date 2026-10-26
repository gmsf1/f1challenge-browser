/* F1 Challenge 99-02 (ISI, v1.0.2.6): the install layout from the retail disc. Registry values are
 * unknown until the game's real code is readable (grep its strings for "SOFTWARE\\"). */
#ifndef RC_PROFILE_H
#define RC_PROFILE_H

#define PROFILE_EXE        "F1 Challenge 99-02.exe"
#define PROFILE_GUEST_ROOT "C:\\Program Files\\EA SPORTS\\F1 Challenge 99-02"
#define PROFILE_GUEST_EXE  "F1 Challenge 99-02.exe"
#define PROFILE_TITLE      "F1 Challenge 99-02"

#define PROFILE_REGISTRY

/* The Display option "Shadows" (PLR "Shadows", 0 to 3): the live value is the first dword of its settings entry, read directly by the shadow drawing. */
#define PROFILE_GAME_SHADOWS 0x7cf860u

/* Display presets: the function at 0x4ae9f0 applies level 1 to 4 (Low to the top level, which sets every option to its maximum) through a jump table at
 * 0x4af1f4. Every level is pointed at the top one's code, so whichever preset the profile holds, the display options are at their highest. */
#define PROFILE_POKES do { for (uint32_t k_ = 0; k_ < 3; k_++) W32(0x4af1f4u + 4 * k_, 0x4af046u); } while (0)

/* The game switches its controls to a joystick whenever DirectInput lists one, so none is listed unless RC_PADS asks. */
#define PROFILE_DEFAULT_PADS 0

#endif
