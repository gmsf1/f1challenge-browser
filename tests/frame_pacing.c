#include <assert.h>
#include "../host/frame_pacing.h"

int main(void) {
    FramePacing p = {0};
    for (int i = 1; i <= 120; i++) assert(!frame_midpoint(&p, i * 1000.0 / 120, 1));
    for (int i = 1; i <= 60; i++) {
        double t = 1000 + i * 1000.0 / 60;
        assert(!frame_midpoint(&p, t - 8, 0));
        assert(frame_midpoint(&p, t, 1) == (i >= 2));
    }
    assert(!frame_midpoint(&p, 2008, 1));  /* full speed again */
    assert(!frame_midpoint(&p, 2016, 0));
    assert(!frame_midpoint(&p, 2024, 1));  /* isolated hitch */
    assert(!frame_midpoint(&p, 2032, 0));
    assert(!frame_midpoint(&p, 5000, 1));  /* resume */
    assert(!frame_midpoint(&p, 0, 1));     /* hidden tab */
}
