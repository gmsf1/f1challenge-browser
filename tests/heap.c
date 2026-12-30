#include <assert.h>
#include "../host/win32.h"

uint8_t *g_mem;

int main(void) {
    assert(!guest_valloc(UINT32_MAX));
    assert(guest_valloc(1) == GUEST_VALLOC_LO);
    assert(guest_valloc(GUEST_VALLOC_HI - GUEST_VALLOC_LO - 65536) == GUEST_VALLOC_LO + 65536);
    assert(!guest_valloc(1));
    g_mem = calloc(1, GUEST_HEAP_BASE + (2 << 20));
    assert(g_mem);
    uint32_t whole = heap_alloc(1 << 20, 0);
    uint32_t guard = heap_alloc(64, 0);
    W32(guard, 42);
    heap_free(whole);

    uint32_t a = heap_alloc(8192, 0), b = heap_alloc(16384, 1), c = heap_alloc(32768, 0);
    assert(a == whole && heap_size(a) == 8192 && b == a + 8192 + 16);
    assert(c == b + 16384 + 16 && !R32(b));
    heap_free(c);
    heap_free(a);
    heap_free(b);  /* merge with both neighbours */
    assert(heap_alloc(1 << 20, 0) == whole);
    assert(heap_size(whole) == 1 << 20 && R32(guard) == 42);
    heap_free(guard);
    assert(heap_alloc(64, 1) == guard && !R32(guard));
    free(g_mem);
}
