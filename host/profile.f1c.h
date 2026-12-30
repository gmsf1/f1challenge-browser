/* F1 Challenge 99-02 (ISI, v1.0.2.6): the install layout from the retail disc. Registry values are
 * unknown until the game's real code is readable (grep its strings for "SOFTWARE\\"). */
#ifndef RC_PROFILE_H
#define RC_PROFILE_H

#define PROFILE_EXE        "F1 Challenge 99-02.exe"
#define PROFILE_GUEST_ROOT "C:\\Program Files\\EA SPORTS\\F1 Challenge 99-02"
#define PROFILE_GUEST_EXE  "F1 Challenge 99-02.exe"
#define PROFILE_TITLE      "F1 Challenge 99-02"

/* Compatible mods can start from a different Windows launcher. */
#define PROFILE_GAME_ENTRY 0x58a19eu

#define PROFILE_REGISTRY

/* The Display option "Shadows" (PLR "Shadows", 0 to 3): the live value is the first dword of its settings entry, read directly by the shadow drawing. */
#define PROFILE_GAME_SHADOWS 0x7cf860u

#include <stdlib.h>
#include <string.h>

/* RC_MAXDETAIL=0 releases both the preset table and the per-frame overrides. */
static inline int profile_detail(void) {
    const char *mode = getenv("RC_MAXDETAIL");
    if (mode && !strcmp(mode, "0")) return 0;
    if (mode && !strcmp(mode, "low")) return 1;
    if (mode && !strcmp(mode, "medium")) return 2;
    return 3;
}

/* Low, Medium, Full. Texture detail must stay <= 3 (mip skip is 3 - detail).
 * Then dust, smoke, skids, particles, track, player, opponent, pit crew, FX, lighting and shadows. */
#define PROFILE_DETAIL_LEVELS { \
    {0x7cf65cu, {1,2,3}}, {0x7cfd34u, {1,1,4}}, {0x7cfd58u, {1,1,4}}, {0x7cfd7cu, {1,1,4}}, \
    {0x7cfda0u, {1,1,4}}, {0x7cfb90u, {0,1,3}}, {0x7cf7f4u, {1,2,3}}, {0x7cf818u, {1,1,3}}, \
    {0x7cf884u, {0,0,3}}, {0x7cf8a8u, {1,2,4}}, {0x7cfc68u, {0,1,2}}, {PROFILE_GAME_SHADOWS, {1,2,3}} }

/* Use the game's own preset for profiles with Basic Display enabled. */
#define PROFILE_POKES do { \
    static const uint32_t presets[] = {0, 0x4aea0au, 0x4aec76u, 0x4af046u}; \
    uint32_t preset = presets[profile_detail()]; \
    if (preset) for (uint32_t i = 0; i < 4; ++i) W32(0x4af1f4u + 4 * i, preset); \
} while (0)

/* The game switches its controls to a joystick whenever DirectInput lists one, so none is listed unless RC_PADS asks. */
#define PROFILE_DEFAULT_PADS 0

#endif
