#include <assert.h>
#include "../host/camera_motion.h"

int main(void) {
    CameraMotion last = {0};
    float v[16] = {1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1};
    float p[16] = {1,0,0,0, 0,2}, r[12] = {0};
    assert(!camera_motion(&last, v, p, 1, r));
    camera_motion(&last, v, p, 1.01, r);
    assert(r[0] == 1 && r[5] == 1 && r[10] == 1 && !r[3] && !r[7] && !r[11]);
    v[14] = -1;
    float exposure = camera_motion(&last, v, p, 1.02, r);
    assert(r[11] == 1 && fabsf(exposure - 1.f/2.4f) < 1e-5f);
    v[14] = -3;
    float slow = camera_motion(&last, v, p, 1.04, r);
    assert(fabsf(slow*r[11] - exposure) < 1e-5f);
    v[14] = -30;
    assert(!camera_motion(&last, v, p, 1.05, r));
    assert(!camera_motion(&last, v, p, 1.2, r));
    p[5] = 1;
    assert(!camera_motion(&last, v, p, 1.21, r));
    v[0] = v[10] = 0; v[2] = 1; v[8] = -1;
    assert(!camera_motion(&last, v, p, 1.22, r));
    /* A small pan about a fixed camera centre must rotate without translating. */
    v[14] = 0;
    camera_motion(&last, v, p, 1.23, r);
    float c = cosf(0.05f), s = sinf(0.05f);
    v[0] = v[10] = s; v[2] = c; v[8] = -c;
    assert(camera_motion(&last, v, p, 1.24, r) > 0);
    assert(fabsf(r[0]-c) < 1e-6f && fabsf(r[2]+s) < 1e-6f);
    assert(!r[3] && !r[7] && !r[11]);
}
