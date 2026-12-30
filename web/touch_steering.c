/* F1 Challenge 1.0.2.6. Both the race and controller preview call 0x454da0.
 * It writes the normalized steering float through its second argument at
 * 0x455099. Override only that output, leaving the PLR and other controls alone. */
#include "win32.h"
#include <emscripten.h>
#include <stdatomic.h>

static atomic_int steering;

EMSCRIPTEN_KEEPALIVE void input_steering(int axis) {
    atomic_store_explicit(&steering, axis < -32767 ? -32767 : axis > 32767 ? 32767 : axis,
                          memory_order_relaxed);
}

void __real_f_00454da0(CPU *c);
void __wrap_f_00454da0(CPU *c) {
    uint32_t output = ARG(1);
    __real_f_00454da0(c);
    int axis = atomic_load_explicit(&steering, memory_order_relaxed);
    if (axis && !g_unwind) WF32(output, axis / 32767.0f);
}
