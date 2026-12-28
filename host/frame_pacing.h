#ifndef RC_FRAME_PACING_H
#define RC_FRAME_PACING_H

typedef struct { double last; int spare, previous_spare; } FramePacing;

/* Only insert a midpoint after two game intervals with spare display ticks.
   A single late frame should catch up immediately. Time is in RAF milliseconds. */
static inline int frame_midpoint(FramePacing *p, double now, int ready) {
    if (now <= 0 || now - p->last > 60 || now < p->last) *p = (FramePacing){0};
    if (!ready) { p->spare = p->last > 0; return 0; }
    int insert = p->spare && p->previous_spare;
    p->previous_spare = p->spare;
    p->spare = 0;
    p->last = now;
    return insert;
}
#endif
