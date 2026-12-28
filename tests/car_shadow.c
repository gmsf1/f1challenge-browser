#include <assert.h>
#include <stdlib.h>
#include "../host/car_shadow.h"

int main(void) {
    static CarShadow s;
    CmdDraw *c = calloc(1, sizeof *c + 3 * sizeof(CVert) + 6 * sizeof(uint32_t));
    CVert *v = (CVert *)(c+1);
    uint32_t *idx = (uint32_t *)(v+3);
    float wv[16] = {0,0,1,0, 0,1,0,0, -1,0,0,0, 1,2,8,1};
    c->nverts = 3;
    v[1].x = 1; v[2].z = 2;
    assert(car_mesh(v));
    assert(car_mesh(&(CVert){.x = -3, .y = 3, .z = 3}));
    assert(!car_mesh(&(CVert){.z = -3.01f}));
    car_shadow_add(&s, wv, c);
    assert(s.ni == 3 && s.nv == 3 && s.pos[1][2] == 9 && s.pos[2][0] == -1);
    wv[14] = 4;
    c->nindices = 6;
    idx[0] = 2; idx[1] = 1;   /* second triangle is a strip connector */
    car_shadow_add(&s, wv, c);
    assert(s.nearest == 4 && s.ni == 6 && s.idx[3] == 5 && s.idx[5] == 3);
    v[0].x = 70;
    assert(!car_mesh(v));
    car_shadow_add(&s, wv, c);
    assert(s.nv == 6);
    v[0].x = 0;
    s.nv = sizeof s.pos / sizeof *s.pos - 1;
    car_shadow_add(&s, wv, c);
    assert(s.ni == 6);
    free(c);
}
