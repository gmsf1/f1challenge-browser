#ifndef RC_CAR_SHADOW_H
#define RC_CAR_SHADOW_H

#include "render_cmd.h"
#include <math.h>

/* Bound scratch space even on a full grid. Strip connectors never reach the shadow pass. */
typedef struct {
    float pos[131072][3], nearest;
    uint32_t idx[786432], nv, ni;
} CarShadow;

static inline int car_mesh(const CVert *v) {
    /* shortcut: F1 uses small object-local meshes for vehicles and world coordinates for the track.
       Use explicit material IDs if a mod also draws scenery in vehicle-sized pieces. */
    return fabsf(v->x) <= 3 && fabsf(v->y) <= 3 && fabsf(v->z) <= 3;
}

static inline void car_shadow_add(CarShadow *s, const float *wv, const CmdDraw *c) {
    const CVert *v = (const CVert *)(c + 1);
    const uint32_t *idx = (const uint32_t *)(v + c->nverts);
    uint32_t n = c->nindices ? c->nindices : c->nverts;
    if (n < 3 || n % 3 || wv[14] < -4 || wv[14] > 60 || fabsf(wv[12]) > 14 ||
        fabsf(wv[13]) > 12 || !car_mesh(v) ||
        c->nverts > sizeof s->pos / sizeof *s->pos - s->nv || n > sizeof s->idx / sizeof *s->idx - s->ni) return;
    if (!s->nv || wv[14] < s->nearest) s->nearest = wv[14];
    for (uint32_t i = 0; i < c->nverts; i++)
        for (int j = 0; j < 3; j++)
            s->pos[s->nv+i][j] = v[i].x*wv[j] + v[i].y*wv[4+j] + v[i].z*wv[8+j] + wv[12+j];
    for (uint32_t i = 0; i < n; i += 3) {
        uint32_t a = i, b = i+1, d = i+2;
        if (c->nindices) { a = idx[i]; b = idx[i+1]; d = idx[i+2]; }
        if (a == b || b == d || d == a) continue;
        s->idx[s->ni++] = s->nv+a;
        s->idx[s->ni++] = s->nv+b;
        s->idx[s->ni++] = s->nv+d;
    }
    s->nv += c->nverts;
}
#endif
