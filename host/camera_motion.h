#ifndef RC_CAMERA_MOTION_H
#define RC_CAMERA_MOTION_H

#include <math.h>
#include <string.h>

typedef struct {
    float view[16], sx, sy;
    double time;
} CameraMotion;

/* D3D row vectors. Transform this view's points back into the previous camera
   with inverse(current) * previous. Both views are rigid transforms. */
static inline float camera_motion(CameraMotion *last, const float *view, const float *proj,
                                  double now, float rows[12]) {
    float dt = (float)(now - last->time);
    int valid = last->time > 0 && dt > 0 && dt < 0.075f &&
                last->sx == proj[0] && last->sy == proj[5];
    float dist2 = 0, trace = 0;
    if (valid) {
        for (int i = 0; i < 3; i++) {
            float *row = rows + 4*i;
            row[3] = last->view[12+i];
            for (int j = 0; j < 3; j++) {
                row[j] = view[j]*last->view[i] + view[4+j]*last->view[4+i] + view[8+j]*last->view[8+i];
                row[3] -= row[j]*view[12+j];
            }
            dist2 += row[3]*row[3];
            trace += row[i];
        }
    }
    memcpy(last->view, view, sizeof last->view);
    last->sx = proj[0]; last->sy = proj[5]; last->time = now;
    /* Reject camera cuts and keep a fixed 1/240 s exposure across refresh rates. */
    float limit = 0.25f + 145.f*dt;
    if (!valid || trace < 2.97f || dist2 > limit*limit) return 0;
    return fminf(0.75f, 1.f/(240.f*dt));
}
#endif
