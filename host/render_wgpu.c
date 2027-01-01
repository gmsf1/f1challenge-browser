/* Render executor: owns every WebGPU object and executes the recorder's commands (render_cmd.h).
 *
 * Natively (wgpu-native, Metal) commands run as they are recorded and frames go to the SDL window.
 * In the browser (Dawn via Emscripten) this runs on the page's thread: the game thread queues command
 * chunks, and the page pumps them, presenting at most one frame per animation frame; a readback
 * pauses the pump until the GPU copy is mapped.
 *
 * One WGSL "uber shader" implements Direct3D 8's fixed-function stages; ps.1.1 pixel shaders are
 * translated to WGSL (pshader.c). Pipelines are cached by render state; textures are RGBA8 by id. */
#include "render.h"
#include "render_cmd.h"
#include "camera_motion.h"

#include <assert.h>
#include <math.h>
#include <webgpu/webgpu.h>
#include <unistd.h>
#include <sys/stat.h>
#ifdef __EMSCRIPTEN__
#include <emscripten.h>
#include "frame_pacing.h"
#endif

extern int g_window_w, g_window_h;
#ifndef __EMSCRIPTEN__
extern void *g_metal_layer;
#endif

/* ------------------------------------------------------------------ shader */

static const char *WGSL_COMMON =
"struct U {\n"
"  mvp: mat4x4<f32>,\n"
"  vp: vec4<f32>,        // D3D viewport x, y, w, h in back-buffer pixels\n"
"  flags: vec4<u32>,     // x: 1 = pre-transformed, 2 = clip space (vertex shader), y: alpha func (0 = test off), z: specular enable, w: lighting\n"
"  st0: vec4<u32>,       // colorop, colorarg1, colorarg2, alphaop\n"
"  st0b: vec4<u32>,      // alphaarg1, alphaarg2, texcoord index, colorarg0 | alphaarg0 << 8\n"
"  st1: vec4<u32>,\n"
"  st1b: vec4<u32>,\n"
"  st2: vec4<u32>,\n"
"  st2b: vec4<u32>,\n"
"  st3: vec4<u32>,\n"
"  st3b: vec4<u32>,\n"
"  tfactor: vec4<f32>,\n"
"  misc: vec4<f32>,      // x: alpha ref, yz: optional camera scale\n"
"  mat_diffuse: vec4<f32>,\n"
"  ambient: vec4<f32>,\n"
"  psc: array<vec4<f32>, 8>,   // pixel shader constants c0-c7\n"
"  bem: array<vec4<f32>, 4>,   // bump-environment matrices per stage (00, 01, 10, 11)\n"
"  bel: array<vec4<f32>, 4>,   // bump luminance scale, offset per stage\n"
"};\n"
"@group(0) @binding(0) var<uniform> u: U;\n"
"@group(1) @binding(0) var tex0: texture_2d<f32>;\n"
"@group(1) @binding(1) var smp0: sampler;\n"
"@group(1) @binding(2) var tex1: texture_2d<f32>;\n"
"@group(1) @binding(3) var smp1: sampler;\n"
"@group(1) @binding(4) var tex2: texture_2d<f32>;\n"
"@group(1) @binding(5) var smp2: sampler;\n"
"@group(1) @binding(6) var tex3: texture_2d<f32>;\n"
"@group(1) @binding(7) var smp3: sampler;\n"
"struct VI { @location(0) pos: vec4<f32>, @location(1) diffuse: u32, @location(2) specular: u32,\n"
"            @location(3) tc0: vec4<f32>, @location(4) tc1: vec4<f32>, @location(5) tc2: vec4<f32>, @location(6) tc3: vec4<f32> };\n"
"struct VO { @builtin(position) pos: vec4<f32>, @location(0) diffuse: vec4<f32>, @location(1) specular: vec4<f32>,\n"
"            @location(2) tc0: vec4<f32>, @location(3) tc1: vec4<f32>, @location(4) tc2: vec4<f32>, @location(5) tc3: vec4<f32> };\n"
"fn d3dcolor(c: u32) -> vec4<f32> { return unpack4x8unorm(c).zyxw; }\n"
"@vertex fn vs(v: VI) -> VO {\n"
"  var o: VO;\n"
"  if (u.flags.x == 1u) {\n"
"    let w = select(1.0 / v.pos.w, 1.0, v.pos.w == 0.0);\n"
"    let nx = (v.pos.x + 0.5 - u.vp.x) / u.vp.z * 2.0 - 1.0;\n"
"    let ny = 1.0 - (v.pos.y + 0.5 - u.vp.y) / u.vp.w * 2.0;\n"
"    o.pos = vec4<f32>(nx * w, ny * w, v.pos.z * w, w);\n"
"  } else {\n"
"    var p = u.mvp * vec4<f32>(v.pos.xyz, 1.0);\n"
"    if (u.flags.x == 2u) { p = v.pos; }   // vertex shader output: already in clip space\n"
"    p.x = p.x + p.w / u.vp.z;\n"
"    p.y = p.y - p.w / u.vp.w;\n"
"    if (u.misc.y > 0.0) { p = vec4<f32>(p.xy * u.misc.yz, p.zw); }\n"
"    o.pos = p;\n"
"  }\n"
"  o.diffuse = d3dcolor(v.diffuse);\n"
"  if (u.flags.w == 1u) { o.diffuse = clamp(o.diffuse * u.mat_diffuse + u.ambient, vec4<f32>(0.0), vec4<f32>(1.0)); }\n"
"  o.specular = d3dcolor(v.specular);\n"
"  o.tc0 = v.tc0; o.tc1 = v.tc1; o.tc2 = v.tc2; o.tc3 = v.tc3;\n"
"  return o;\n"
"}\n"
"fn alpha_ok(a: f32) -> bool {\n"
"  let r = u.misc.x;\n"
"  switch (u.flags.y) {\n"
"    case 1u: { return false; } case 2u: { return a < r; } case 3u: { return abs(a - r) < 0.002; }\n"
"    case 4u: { return a <= r; } case 5u: { return a > r; } case 6u: { return abs(a - r) >= 0.002; }\n"
"    case 7u: { return a >= r; } default: { return true; }\n"
"  }\n"
"}\n";

/* fixed-function texture stages */
static const char *WGSL_FF =
"fn arg(a: u32, cur: vec4<f32>, tex: vec4<f32>, dif: vec4<f32>, spc: vec4<f32>) -> vec4<f32> {\n"
"  var v = cur;\n"
"  switch (a & 7u) { case 0u: { v = dif; } case 2u: { v = tex; } case 3u: { v = u.tfactor; } case 4u: { v = spc; } default: {} }\n"
"  if ((a & 0x10u) != 0u) { v = vec4<f32>(1.0) - v; }\n"
"  if ((a & 0x20u) != 0u) { v = vec4<f32>(v.a); }\n"
"  return v;\n"
"}\n"
"fn top(o: u32, a0: vec4<f32>, a1: vec4<f32>, a2: vec4<f32>, cur: vec4<f32>, tex: vec4<f32>, dif: vec4<f32>) -> vec4<f32> {\n"
"  switch (o) {\n"
"    case 2u: { return a1; }  case 3u: { return a2; }\n"
"    case 4u: { return a1 * a2; }  case 5u: { return a1 * a2 * 2.0; }  case 6u: { return a1 * a2 * 4.0; }\n"
"    case 7u: { return a1 + a2; }  case 8u: { return a1 + a2 - 0.5; }  case 9u: { return (a1 + a2 - 0.5) * 2.0; }\n"
"    case 10u: { return a1 - a2; }  case 11u: { return a1 + a2 - a1 * a2; }\n"
"    case 12u: { return mix(a2, a1, dif.a); }  case 13u: { return mix(a2, a1, tex.a); }\n"
"    case 14u: { return mix(a2, a1, u.tfactor.a); }  case 15u: { return a1 + a2 * (1.0 - tex.a); }\n"
"    case 16u: { return mix(a2, a1, cur.a); }\n"
"    case 18u: { return vec4<f32>(a1.rgb + a1.a * a2.rgb, a1.a); }\n"
"    case 19u: { return vec4<f32>(a1.rgb * a2.rgb + vec3<f32>(a1.a), a1.a); }\n"
"    case 20u: { return vec4<f32>((1.0 - a1.a) * a2.rgb + a1.rgb, a1.a); }\n"
"    case 21u: { return vec4<f32>((vec3<f32>(1.0) - a1.rgb) * a2.rgb + vec3<f32>(a1.a), a1.a); }\n"
"    case 24u: { let d = saturate(dot(a1.rgb - 0.5, a2.rgb - 0.5) * 4.0); return vec4<f32>(d); }\n"
"    case 25u: { return a0 + a1 * a2; }\n"
"    case 26u: { return a0 * a1 + (vec4<f32>(1.0) - a0) * a2; }\n"
"    default: { return a1; }\n"
"  }\n"
"}\n"
"fn stage(s: vec4<u32>, sb: vec4<u32>, cur: vec4<f32>, tex: vec4<f32>, dif: vec4<f32>, spc: vec4<f32>) -> vec4<f32> {\n"
"  let c0 = arg(sb.w & 255u, cur, tex, dif, spc);\n"
"  let c = top(s.x, c0, arg(s.y, cur, tex, dif, spc), arg(s.z, cur, tex, dif, spc), cur, tex, dif);\n"
"  var a = cur.a;\n"
"  if (s.w > 1u) {\n"
"    let a0 = arg(sb.w >> 8u, cur, tex, dif, spc);\n"
"    a = top(s.w, a0, arg(sb.x, cur, tex, dif, spc), arg(sb.y, cur, tex, dif, spc), cur, tex, dif).a;\n"
"  }\n"
"  return saturate(vec4<f32>(c.rgb, a));\n"
"}\n"
"fn uvsel(i: VO, k: u32) -> vec2<f32> {\n"
"  switch (k) { case 1u: { return i.tc1.xy; } case 2u: { return i.tc2.xy; } case 3u: { return i.tc3.xy; } default: { return i.tc0.xy; } }\n"
"}\n"
"@fragment fn fs(i: VO) -> @location(0) vec4<f32> {\n"
"  var cur = i.diffuse;\n"
"  if (u.st0.x != 1u) {\n"
"    let tx0 = textureSample(tex0, smp0, uvsel(i, u.st0b.z));\n"
"    cur = stage(u.st0, u.st0b, cur, tx0, i.diffuse, i.specular);\n"
"    if (u.st1.x != 1u) {\n"
"      let tx1 = textureSample(tex1, smp1, uvsel(i, u.st1b.z));\n"
"      cur = stage(u.st1, u.st1b, cur, tx1, i.diffuse, i.specular);\n"
"      if (u.st2.x != 1u) {\n"
"        let tx2 = textureSample(tex2, smp2, uvsel(i, u.st2b.z));\n"
"        cur = stage(u.st2, u.st2b, cur, tx2, i.diffuse, i.specular);\n"
"        if (u.st3.x != 1u) {\n"
"          let tx3 = textureSample(tex3, smp3, uvsel(i, u.st3b.z));\n"
"          cur = stage(u.st3, u.st3b, cur, tx3, i.diffuse, i.specular);\n"
"        }\n"
"      }\n"
"    }\n"
"  }\n"
"  if (u.flags.z == 1u) { cur = vec4<f32>(saturate(cur.rgb + i.specular.rgb), cur.a); }\n"
"  if (!alpha_ok(cur.a)) { discard; }\n"
"  return cur;\n"
"}\n";

/* ------------------------------------------------------------------ state */

static void release_view(WGPUTextureView view);   /* drops cached bind groups using it, then releases it */

typedef struct { WGPUTexture tex; WGPUTextureView view; uint32_t used_in_batch, w, h, levels, fmt; size_t bytes; } GTex;
int g_gpu_bc;               /* device has texture-compression-bc */
size_t g_gpu_tex_bytes;     /* GPU memory in game textures, for the [mem] log */
typedef struct { WGPUTexture tex; WGPUTextureView view; uint32_t w, h; int depth, gpu_dirty; } GSurf;

static WGPUInstance g_inst;
static WGPUAdapter g_adapter;
static WGPUDevice g_dev;
static WGPUQueue g_queue;
static WGPUSurface g_surface;
static WGPUTextureFormat g_surf_fmt;
static int g_surf_w, g_surf_h;
static int g_ui_w, g_ui_h;       /* original 4:3 HUD and menu coordinates */
static int g_fill, g_window_fill;
static int g_win_w, g_win_h;     /* window (swap chain) size; the back buffer is centred in it */
static WGPUTexture g_depth;
static WGPUTextureView g_depth_view;
static WGPUTexture g_bb;          /* offscreen back buffer: always rendered, copied to the window when visible */
static WGPUTextureView g_bb_view;
static WGPUShaderModule g_shader;   /* shared header + fixed-function fragment stage */
static WGPUBindGroupLayout g_bgl_u, g_bgl_t;
static WGPUPipelineLayout g_pl;
static WGPUBuffer g_vbuf, g_ubuf;
static uint32_t g_vpos, g_upos;
#define VBUF_SIZE ((32u << 20) / sizeof(CVert) * sizeof(CVert))
#define UBUF_SIZE (8u << 20)
#define USTRIDE 512u
#ifdef __EMSCRIPTEN__
/* Cross the Wasm/WebGPU boundary twice per batch instead of twice per draw. */
static uint8_t *g_vertices, *g_uniforms;
#endif
static WGPUBindGroup g_bg_u;
static GTex g_white, g_black;
static WGPUSampler g_samplers[1024];   /* indexed by sampler key: never evicted while in use */

static WGPUCommandEncoder g_enc;
static WGPURenderPassEncoder g_pass;
static uint32_t g_vehicle_ref;
static WGPURenderPipeline g_bound_pipeline;
static float g_viewport[6];
static uint32_t g_batch = 1;
static int g_frame_open;

static WGPUStringView sv(const char *s) { return (WGPUStringView){ s, WGPU_STRLEN }; }

/* ids (shared counter for textures and surfaces) -> GTex / GSurf */
#define OBJ_CAP 16384
static struct { uint32_t id; void *p; } g_objs[OBJ_CAP];
static void *obj_get(uint32_t id) {
    for (uint32_t i = 0, h = id * 2654435761u; i < OBJ_CAP; i++) {
        uint32_t k = (h + i) & (OBJ_CAP - 1);
        if (g_objs[k].id == id) return g_objs[k].p;
        if (!g_objs[k].id) return NULL;
    }
    return NULL;
}
static void obj_put(uint32_t id, void *p) {
    for (uint32_t i = 0, h = id * 2654435761u; i < OBJ_CAP; i++) {
        uint32_t k = (h + i) & (OBJ_CAP - 1);
        if (g_objs[k].id == id || !g_objs[k].id || g_objs[k].id == 0xFFFFFFFFu) { g_objs[k].id = id; g_objs[k].p = p; return; }
    }
    fprintf(stderr, "[wgpu] object table full\n");
}
static void obj_del(uint32_t id) {
    for (uint32_t i = 0, h = id * 2654435761u; i < OBJ_CAP; i++) {
        uint32_t k = (h + i) & (OBJ_CAP - 1);
        if (g_objs[k].id == id) { g_objs[k].id = 0xFFFFFFFFu; g_objs[k].p = NULL; return; }   /* tombstone */
        if (!g_objs[k].id) return;
    }
}

/* ------------------------------------------------------------------ init */

static void on_adapter(WGPURequestAdapterStatus st, WGPUAdapter a, WGPUStringView msg, void *u1, void *u2) {
    (void)u2;
    if (st != WGPURequestAdapterStatus_Success) fprintf(stderr, "[wgpu] adapter: %.*s\n", (int)msg.length, msg.data);
    *(WGPUAdapter *)u1 = a;
}
static void on_device(WGPURequestDeviceStatus st, WGPUDevice d, WGPUStringView msg, void *u1, void *u2) {
    (void)u2;
    if (st != WGPURequestDeviceStatus_Success) fprintf(stderr, "[wgpu] device: %.*s\n", (int)msg.length, msg.data);
    *(WGPUDevice *)u1 = d;
}
static void on_error(WGPUDevice const *d, WGPUErrorType t, WGPUStringView msg, void *u1, void *u2) {
    (void)d; (void)u1; (void)u2;
    static int count;
    if (count++ < 20) fprintf(stderr, "[wgpu] error %d: %.*s\n", (int)t, (int)msg.length, msg.data);
}

/* ------------------------------------------------------------------ post pass
 * The back buffer reaches the window through one full-screen pass: FXAA 1.0 (the game has no anti-aliasing, so edges
 * on the track and car are stair-stepped) and a mild edge-limited sharpen that gives the 2D HUD and text back the
 * crispness FXAA takes. It also letterboxes (the viewport is the picture's rectangle; the rest stays black).
 * RC_POST=0 (browser: ?rc_post=0) turns it off and copies the picture as before. */
static const char WGSL_POST[] =
"@group(0) @binding(0) var src: texture_2d<f32>;\n"
"@group(0) @binding(1) var smp: sampler;\n"
"@group(0) @binding(2) var prev: texture_2d<f32>;\n"
"struct VO { @builtin(position) p: vec4<f32>, @location(0) uv: vec2<f32>, @location(1) @interpolate(flat) midpoint: u32 };\n"
"@vertex fn vs(@builtin(vertex_index) i: u32, @builtin(instance_index) midpoint: u32) -> VO {\n"
"  let x = f32((i << 1u) & 2u); let y = f32(i & 2u);\n"
"  var o: VO; o.midpoint = midpoint; o.uv = vec2<f32>(x, y); o.p = vec4<f32>(x * 2.0 - 1.0, 1.0 - y * 2.0, 0.0, 1.0); return o;\n"
"}\n"
"fn tap(uv: vec2<f32>) -> vec3<f32> { return textureSampleLevel(src, smp, uv, 0.0).rgb; }\n"
"fn luma(c: vec3<f32>) -> f32 { return dot(c, vec3<f32>(0.299, 0.587, 0.114)); }\n"
"@fragment fn fs(in: VO) -> @location(0) vec4<f32> {\n"
"  let px = 1.0 / vec2<f32>(textureDimensions(src));\n"
"  let m = tap(in.uv);\n"
"  let nw = tap(in.uv + vec2<f32>(-1.0, -1.0) * px); let ne = tap(in.uv + vec2<f32>(1.0, -1.0) * px);\n"
"  let sw = tap(in.uv + vec2<f32>(-1.0, 1.0) * px);  let se = tap(in.uv + vec2<f32>(1.0, 1.0) * px);\n"
"  let lm = luma(m); let lnw = luma(nw); let lne = luma(ne); let lsw = luma(sw); let lse = luma(se);\n"
"  let lmin = min(lm, min(min(lnw, lne), min(lsw, lse))); let lmax = max(lm, max(max(lnw, lne), max(lsw, lse)));\n"
"  var col = m;\n"
"  if (lmax - lmin > max(0.0312, lmax * 0.125)) {\n"            /* an edge: blend along it */
"    var dir = vec2<f32>(-((lnw + lne) - (lsw + lse)), (lnw + lsw) - (lne + lse));\n"
"    let reduce = max((lnw + lne + lsw + lse) * (0.25 / 8.0), 1.0 / 128.0);\n"
"    dir = clamp(dir / (min(abs(dir.x), abs(dir.y)) + reduce), vec2<f32>(-8.0), vec2<f32>(8.0)) * px;\n"
"    let a = 0.5 * (tap(in.uv + dir * (1.0 / 3.0 - 0.5)) + tap(in.uv + dir * (2.0 / 3.0 - 0.5)));\n"
"    let b = a * 0.5 + 0.25 * (tap(in.uv + dir * -0.5) + tap(in.uv + dir * 0.5));\n"
"    let lb = luma(b);\n"
"    col = select(b, a, lb < lmin || lb > lmax);\n"
"  }\n"
"  let n = tap(in.uv + vec2<f32>(0.0, -1.0) * px); let s = tap(in.uv + vec2<f32>(0.0, 1.0) * px);\n"
"  let e = tap(in.uv + vec2<f32>(1.0, 0.0) * px);  let w = tap(in.uv + vec2<f32>(-1.0, 0.0) * px);\n"
"  let lo = min(m, min(min(n, s), min(e, w))); let hi = max(m, max(max(n, s), max(e, w)));\n"
"  col = clamp(col + (col - (n + s + e + w) * 0.25) * 0.25, lo, hi);\n"
"  if (in.midpoint != 0u) {\n"
/* Estimate motion normal to a local edge. Reject mismatched samples on cuts and fast motion. */
"    let old = textureSampleLevel(prev, smp, in.uv, 0.0).rgb;\n"
"    let grad = vec2<f32>(luma(e-w), luma(s-n)) * 0.5;\n"
"    let flow = grad * (luma(old) - lm) / (dot(grad, grad) + 0.002);\n"
"    let halfStep = px * clamp(flow * 0.5, vec2<f32>(-2.0), vec2<f32>(2.0));\n"
"    let a = textureSampleLevel(prev, smp, in.uv - halfStep, 0.0).rgb;\n"
"    let b = tap(in.uv + halfStep);\n"
"    let confidence = 1.0 - smoothstep(0.06, 0.24, max(length(a-b),length(old-m)));\n"
"    col = clamp(col + confidence * (0.5 * (a+b) - m), vec3<f32>(0.0), vec3<f32>(1.0));\n"
"  }\n"
"  return vec4<f32>(col, 1.0);\n"
"}\n";
static WGPURenderPipeline g_post_pipe;
static WGPUBindGroupLayout g_post_bgl;
static WGPUSampler g_post_smp;
static WGPUBindGroup g_post_bg;
static WGPUTexture g_history;
static int g_smooth, g_midpoint;
#ifdef __EMSCRIPTEN__
static FramePacing g_pacing;
static int g_scene_draws, g_last_scene, g_preview_draws, g_last_preview;
#endif

static void post_rebind(void) {   /* the back buffer was (re)created */
    if (!g_post_bgl) return;
    if (g_post_bg) wgpuBindGroupRelease(g_post_bg);
    if (g_history) { wgpuTextureRelease(g_history); g_history = NULL; }
    g_midpoint = 0;
#ifdef __EMSCRIPTEN__
    g_pacing = (FramePacing){0};
    g_last_scene = g_last_preview = 0;
#endif
    if (g_smooth) {
        WGPUTextureDescriptor td = WGPU_TEXTURE_DESCRIPTOR_INIT;
        td.size = (WGPUExtent3D){ (uint32_t)g_surf_w, (uint32_t)g_surf_h, 1 };
        td.format = g_surf_fmt;
        td.usage = WGPUTextureUsage_TextureBinding | WGPUTextureUsage_CopyDst;
        g_history = wgpuDeviceCreateTexture(g_dev, &td);
    }
    WGPUBindGroupEntry be[3] = { WGPU_BIND_GROUP_ENTRY_INIT, WGPU_BIND_GROUP_ENTRY_INIT, WGPU_BIND_GROUP_ENTRY_INIT };
    be[0].binding = 0; be[0].textureView = g_bb_view;
    be[1].binding = 1; be[1].sampler = g_post_smp;
    be[2].binding = 2; be[2].textureView = g_history ? wgpuTextureCreateView(g_history, NULL) : g_bb_view;
    WGPUBindGroupDescriptor bgd = WGPU_BIND_GROUP_DESCRIPTOR_INIT;
    bgd.layout = g_post_bgl; bgd.entryCount = 3; bgd.entries = be;
    g_post_bg = wgpuDeviceCreateBindGroup(g_dev, &bgd);
    if (g_history) wgpuTextureViewRelease(be[2].textureView);
}

static void post_create(void) {
    const char *e = getenv("RC_POST");
    if (e && *e == '0') return;
#ifdef __EMSCRIPTEN__
    e = getenv("RC_SMOOTH");
    g_smooth = !e || *e != '0';
#endif
    WGPUShaderSourceWGSL src = WGPU_SHADER_SOURCE_WGSL_INIT;
    src.code = sv(WGSL_POST);
    WGPUShaderModuleDescriptor smd = WGPU_SHADER_MODULE_DESCRIPTOR_INIT;
    smd.nextInChain = &src.chain;
    WGPUShaderModule mod = wgpuDeviceCreateShaderModule(g_dev, &smd);
    WGPUBindGroupLayoutEntry le[3] = { WGPU_BIND_GROUP_LAYOUT_ENTRY_INIT, WGPU_BIND_GROUP_LAYOUT_ENTRY_INIT };
    le[0].binding = 0; le[0].visibility = WGPUShaderStage_Fragment;
    le[0].texture.sampleType = WGPUTextureSampleType_Float; le[0].texture.viewDimension = WGPUTextureViewDimension_2D;
    le[1].binding = 1; le[1].visibility = WGPUShaderStage_Fragment; le[1].sampler.type = WGPUSamplerBindingType_Filtering;
    le[2] = le[0]; le[2].binding = 2;
    WGPUBindGroupLayoutDescriptor bd = WGPU_BIND_GROUP_LAYOUT_DESCRIPTOR_INIT;
    bd.entryCount = 3; bd.entries = le;
    g_post_bgl = wgpuDeviceCreateBindGroupLayout(g_dev, &bd);
    WGPUPipelineLayoutDescriptor pld = WGPU_PIPELINE_LAYOUT_DESCRIPTOR_INIT;
    pld.bindGroupLayoutCount = 1; pld.bindGroupLayouts = &g_post_bgl;
    WGPUPipelineLayout pl = wgpuDeviceCreatePipelineLayout(g_dev, &pld);
    WGPUSamplerDescriptor sd = WGPU_SAMPLER_DESCRIPTOR_INIT;
    sd.magFilter = sd.minFilter = WGPUFilterMode_Linear;
    sd.addressModeU = sd.addressModeV = WGPUAddressMode_ClampToEdge;
    g_post_smp = wgpuDeviceCreateSampler(g_dev, &sd);
    WGPUColorTargetState ct = WGPU_COLOR_TARGET_STATE_INIT;
    ct.format = g_surf_fmt;
    WGPUFragmentState fs = WGPU_FRAGMENT_STATE_INIT;
    fs.module = mod; fs.entryPoint = sv("fs"); fs.targetCount = 1; fs.targets = &ct;
    WGPURenderPipelineDescriptor pd = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
    pd.layout = pl;
    pd.vertex.module = mod; pd.vertex.entryPoint = sv("vs");
    pd.primitive.topology = WGPUPrimitiveTopology_TriangleList;
    pd.fragment = &fs;
    pd.multisample.count = 1; pd.multisample.mask = 0xFFFFFFFFu;
    g_post_pipe = wgpuDeviceCreateRenderPipeline(g_dev, &pd);
    post_rebind();
}

/* ------------------------------------------------------------------ screen-space shadows
 * RC_RTSHADOW=1 (native only) turns it on. Once a frame, between the 3D scene and the HUD (CMD_SHADOW), the back buffer is copied and redrawn
 * darker where a short ray from the surface toward the sun, marched through the depth buffer, passes behind something that is in front of it.
 * It only knows what is on screen, so a car just outside the picture casts nothing. RC_RTSHADOW_STRENGTH (0.55), _DIST (metres, 4),
 * _THICK (metres a blocker may be deeper than the ray before it is ignored, 1.5) and _STEPS (16) tune it. */
static const char WGSL_RTS[] =
"struct U { p: vec4<f32>, l: vec4<f32>, q: vec4<f32>, up: vec4<f32>, prev: array<vec4<f32>,3>, fx: vec4<f32> };\n"   /* p: m00 m11 m22 m32; l: toward the sun (view space), strength; q: dist thick steps realism */
"@group(0) @binding(0) var src: texture_2d<f32>;\n"
"@group(0) @binding(1) var dep: texture_depth_2d;\n"
"@group(0) @binding(2) var<uniform> u: U;\n"
"@group(0) @binding(3) var cars: texture_depth_2d;\n"
"@group(0) @binding(4) var pcf: sampler_comparison;\n"
"@group(0) @binding(5) var vehicle: texture_2d<u32>;\n"
"fn onCar(ip: vec2<i32>) -> bool { return (textureLoad(vehicle,ip,0).r & 1u) != 0u; }\n"
"\n"
"// Left tile looks toward the track along the sunlight. Right tile looks up at the underbody.\n"
"// Both use the same 20 m footprint, centered near the closest vehicle.\n"
"fn projectCar(P: vec3<f32>, contact: bool) -> vec3<f32> {\n"
"  let up = u.up.xyz;\n"
"  let x = normalize(cross(up,select(vec3<f32>(0,0,1),vec3<f32>(0,1,0),abs(up.z)>0.98)));\n"
"  let z = cross(x,up);\n"
"  let p = P - vec3<f32>(0,0,u.up.w);\n"
"  let h = dot(p,up);\n"
"  let ray = u.l.xyz / max(0.35,dot(up,u.l.xyz));\n"
"  let q = select(p-ray*h,p,contact);\n"
"  return vec3<f32>(dot(q,x)/10.0, dot(q,z)/10.0, 0.5+select(-h,h,contact)/40.0);\n"
"}\n"
"@vertex fn caster(@location(0) pos: vec3<f32>, @builtin(instance_index) i: u32) -> @builtin(position) vec4<f32> {\n"
"  let t = projectCar(pos,i==1u);\n"
"  return vec4<f32>(clamp(t.x,-1.0,1.0)*0.5+f32(i)-0.5,t.yz,1.0);\n"
"}\n"
"fn carLight(P: vec3<f32>, N: vec3<f32>) -> f32 {\n"
"  let t = projectCar(P,false);\n"
"  let c = projectCar(P,true);\n"
"  let edge = max(max(abs(c.x),abs(c.y)),max(abs(t.x),abs(t.y)));\n"
"  if (edge >= 0.99) { return 1.0; }\n"
"  let facing = dot(N,u.up.xyz);\n"
"  if (facing < 0.2) { return 1.0; }\n"
"  let texel = 1.0 / vec2<f32>(textureDimensions(cars));\n"
"  let uv = vec2<f32>(0.25,0.5) + t.xy * vec2<f32>(0.25,-0.5);\n"
"  let under = vec2<f32>(0.75,0.5) + c.xy * vec2<f32>(0.25,-0.5);\n"
"  let bias = (0.018+0.035*(1.0-facing))/40.0;\n"
"  var sun = 0.0;\n"
"  var contact = 0.0;\n"
"  for (var j = -1; j <= 1; j++) {\n"
"    for (var i = -1; i <= 1; i++) {\n"
"      let offset = vec2<f32>(f32(i),f32(j))*texel;\n"
"      let weight = f32((2-abs(i))*(2-abs(j))) / 16.0;\n"
"      sun += weight*textureSampleCompareLevel(cars,pcf,uv+offset*1.35,t.z-bias);\n"
"      let ij = vec2<i32>((under+offset*1.5)/texel);\n"
"      let gap = (textureLoad(cars,ij,0)-c.z)*40.0;\n"
"      contact += weight*smoothstep(0.001,0.016,gap)*(1.0-smoothstep(0.025,0.27,gap));\n"
"    }\n"
"  }\n"
"  let fade = (1.0-smoothstep(0.80,0.99,edge))*smoothstep(0.2,0.85,facing);\n"
"  return mix(1.0,(1.0-0.39*sun)*(1.0-0.43*contact),fade);\n"
"}\n"
"struct VO { @builtin(position) p: vec4<f32> };\n"
"@vertex fn vs(@builtin(vertex_index) i: u32) -> VO {\n"
"  let x = f32((i << 1u) & 2u); let y = f32(i & 2u);\n"
"  var o: VO; o.p = vec4<f32>(x * 2.0 - 1.0, 1.0 - y * 2.0, 0.0, 1.0); return o;\n"
"}\n"
"fn zview(d: f32) -> f32 { return u.p.w / (d - u.p.z); }\n"
"fn ign(p: vec2<f32>) -> f32 { return fract(52.9829189 * fract(dot(p, vec2<f32>(0.06711056, 0.00583715)))); }\n"
"// Estimate the horizon along six spokes. Near samples catch creases and\n"
"// distant samples broaden contact shadows without counting the same blocker twice.\n"
"fn ambient(ip: vec2<i32>, dims: vec2<f32>, P: vec3<f32>, normal: vec3<f32>) -> f32 {\n"
"  let radius = clamp(0.16 * u.p.y * dims.y / P.z, 3.0, 32.0);\n"
"  let pixel = vec2<f32>(2.0, -2.0) / (dims * u.p.xy);\n"
"  var dir = vec2<f32>(0.965926,0.258819);\n"
"  var sum = 0.0;\n"
"  for (var i = 0; i < 6; i++) {\n"
"    var horizon = 0.0;\n"
"    for (var j = 0; j < 2; j++) {\n"
"      let r = select(max(1.5, radius*0.20),radius,j==1);\n"
"      let xy = clamp(ip + vec2<i32>(round(dir * r)), vec2<i32>(0), vec2<i32>(dims)-1);\n"
"      let z = zview(textureLoad(dep,xy,0));\n"
"      let offset = vec2<f32>(xy-ip) * pixel;\n"
"      let v = vec3<f32>((P.xy/P.z + offset)*z, z) - P;\n"
"      let d2 = dot(v,v);\n"
"      let span = max(0.002,length(offset)*P.z);\n"
"      let continuity = 1.0 - smoothstep(span, 2.3*span, abs(v.z));\n"
"      let elevation = (dot(normal,v) - 0.0015)*inverseSqrt(d2 + 1e-6);\n"
"      let falloff = max(0.0,1.0-d2*5.0);\n"
"      horizon = max(horizon, (elevation-0.09)*continuity*falloff);\n"
"    }\n"
"    sum += horizon;\n"
"    dir = mat2x2<f32>(0.5,0.8660254,-0.8660254,0.5) * dir;\n"
"  }\n"
"  return 1.0 - min(0.36, sum * 0.18 * u.fx.y);\n"
"}\n"
"\n"
"// Derive velocity by reprojecting the surface. Only sample this frame's\n"
"// unshaded color, rejecting taps across depth boundaries to prevent trails.\n"
"fn motion(ip: vec2<i32>, dims: vec2<f32>, P: vec3<f32>, color: vec3<f32>) -> vec3<f32> {\n"
"  let p = vec4<f32>(P,1.0);\n"
"  let old = vec3<f32>(dot(u.prev[0],p),dot(u.prev[1],p),dot(u.prev[2],p));\n"
"  if (old.z < 0.1) { return color; }\n"
"  let delta = (old.xy/old.z - P.xy/P.z) * u.p.xy * dims * vec2<f32>(0.5,-0.5);\n"
"  let trail = delta * u.fx.x * smoothstep(0.65,1.65,P.z);\n"
"  let speed = length(trail);\n"
"  if (speed < 1.0) { return color; }\n"
"  let step = trail * min(1.0,0.018*dims.y/speed) / 6.0;\n"
"  var rgb = color;\n"
"  var total = 1.0;\n"
"  for (var i = -3; i <= 3; i++) {\n"
"    if (i == 0) { continue; }\n"
"    let xy = clamp(ip + vec2<i32>(round(step*f32(i))),vec2<i32>(0),vec2<i32>(dims)-1);\n"
"    if (onCar(xy)) { continue; }\n"
"    let dz = abs(zview(textureLoad(dep,xy,0))-P.z);\n"
"    let weight = (1.0-smoothstep(0.012,0.045,dz/P.z)) * (1.0-0.18*f32(abs(i)));\n"
"    rgb += textureLoad(src,xy,0).rgb * weight;\n"
"    total += weight;\n"
"  }\n"
"  return mix(color,rgb/total,smoothstep(1.0,3.0,speed));\n"
"}\n"
"// Smooth small facets only within the same vehicle. A depth jump at the\n"
"// silhouette would tilt the reflection toward the background.\n"
"fn paintNormal(ip: vec2<i32>, dims: vec2<f32>, P: vec3<f32>, N: vec3<f32>) -> vec3<f32> {\n"
"  let r = clamp(i32(dims.y * 0.006 / P.z), 1, 8);\n"
"  let px = vec2<f32>(2.0,-2.0) / (dims*u.p.xy);\n"
"  var axis = vec2<i32>(r,0);\n"
"  var slope: array<vec3<f32>,2>;\n"
"  for (var i = 0; i < 2; i++) {\n"
"    let a = clamp(ip-axis,vec2<i32>(0),vec2<i32>(dims)-1);\n"
"    let b = clamp(ip+axis,vec2<i32>(0),vec2<i32>(dims)-1);\n"
"    let za = zview(textureLoad(dep,a,0));\n"
"    let zb = zview(textureLoad(dep,b,0));\n"
"    if (!onCar(a) || !onCar(b) || max(abs(za-P.z),abs(zb-P.z)) > 5.0*P.z*length(vec2<f32>(axis)*px)) { return N; }\n"
"    let delta = vec2<f32>(b-ip)*zb - vec2<f32>(a-ip)*za;\n"
"    slope[i] = vec3<f32>(P.xy/P.z*(zb-za) + px*delta,zb-za);\n"
"    axis = axis.yx;\n"
"  }\n"
"  let soft = normalize(cross(slope[0],slope[1]) + vec3<f32>(0,0,-1e-9));\n"
"  return mix(N,soft,smoothstep(0.9,0.99,dot(soft,N)));\n"
"}\n"
"// Approximate the dielectric top layer from colour and the vehicle stencil.\n"
"// Leave rubber, deep cockpit shadows and track paint matte.\n"
"fn coat(c: vec3<f32>, ip: vec2<i32>, P: vec3<f32>, normal: vec3<f32>, dims: vec2<f32>) -> vec3<f32> {\n"
"  let high = max(c.r,max(c.g,c.b));\n"
"  let chroma = high - min(c.r,min(c.g,c.b));\n"
"  let gloss = max(smoothstep(0.19,0.55,chroma),smoothstep(0.41,0.78,high)) * (1.0-smoothstep(3.0,12.0,P.z));\n"
"  if (gloss < 0.01) { return c; }\n"
"  let N = normalize(paintNormal(ip,dims,P,normal));\n"
"  let V = normalize(P);\n"
"  let R = reflect(V,N);\n"
"  let grazing = 1.0 - saturate(dot(-V,N));\n"
"  // The base pass already includes the car material and environment map.\n"
"  let fresnel = 0.009 + 0.105*grazing*grazing*grazing*grazing*grazing;\n"
"  let elevation = dot(R,u.up.xyz);\n"
"  let sky = mix(vec3<f32>(0.72,0.74,0.76),vec3<f32>(0.37,0.49,0.62),smoothstep(0.04,0.8,elevation));\n"
"  var env = mix(vec3<f32>(0.18,0.19,0.21),sky,smoothstep(-0.18,0.24,elevation));\n"
"  for (var i = 1; i <= 8; i++) {\n"
"    let s = P + R * (0.12 * f32(i*i));\n"
"    if (s.z < 0.05) { break; }\n"
"    let uv = vec2<f32>(0.5) + s.xy * u.p.xy / s.z * vec2<f32>(0.5,-0.5);\n"
"    let edge = min(uv, 1.0-uv);\n"
"    if (min(edge.x,edge.y) <= 0.0) { break; }\n"
"    let q = vec2<i32>(uv*dims);\n"
"    let dz = s.z - zview(textureLoad(dep,q,0));\n"
"    if (dz > 0.025 && dz < 0.12 * f32(i)) {\n"
"      env = mix(env,textureLoad(src,q,0).rgb,0.35*smoothstep(0.0,0.15,min(edge.x,edge.y)));\n"
"      break;\n"
"    }\n"
"  }\n"
"  let diffuse = 0.66 + 0.17*saturate(dot(N,u.up.xyz)) + 0.17*saturate(dot(N,u.l.xyz));\n"
"  let highlight = pow(saturate(dot(R,u.l.xyz)),96.0);\n"
"  let paint = mix(c*c*diffuse*diffuse,env*env,fresnel) + vec3<f32>(0.048,0.046,0.042)*highlight;\n"
"  return mix(c,sqrt(max(paint,vec3<f32>(0.0))),gloss);\n"
"}\n"
"fn detail(ip: vec2<i32>, dims: vec2<f32>, c: vec3<f32>, z: f32) -> vec3<f32> {\n"
"  var step = vec2<i32>(max(2,i32(dims.y/320.0)),0);\n"
"  var contrast = vec3<f32>(0.0);\n"
"  for (var i = 0; i < 4; i++) {\n"
"    let q = clamp(ip+step,vec2<i32>(0),vec2<i32>(dims)-1);\n"
"    let dz = abs(zview(textureLoad(dep,q,0))-z);\n"
"    let delta = c - textureLoad(src,q,0).rgb;\n"
"    let edge = max(dz/max(z,0.01)*8.0,length(delta));\n"
"    contrast += delta * (1.0-smoothstep(0.12,0.32,edge));\n"
"    step = vec2<i32>(-step.y,step.x);\n"
"  }\n"
"  return c + contrast * 0.05;\n"
"}\n"
"// The source already contains gamma-encoded LDR lighting. Shape luminance\n"
"// rather than each channel separately so saturated liveries keep their hue.\n"
"fn grade(c: vec3<f32>) -> vec3<f32> {\n"
"  let y = saturate(dot(c,vec3<f32>(0.2126,0.7152,0.0722)));\n"
"  let green = smoothstep(0.008,0.095,c.g-max(c.r,c.b));\n"
"  let blue = smoothstep(0.08,0.48,c.b-max(c.r,c.g));\n"
"  let saturation = 0.84 - 0.23*blue - 0.12*green;\n"
"  let mid = y*y*(3.0-2.0*y);\n"
"  let film = mix(y,mid,0.34) * (1.0-0.065*smoothstep(0.65,1.0,y));\n"
"  let tint = mix(vec3<f32>(-0.012,0.004,0.018),vec3<f32>(0.012,0.005,-0.008),y);\n"
"  let color = vec3<f32>(film) + (c-y)*saturation + tint*(4.0*y*(1.0-y));\n"
"  return saturate(color*(1.0-0.10*green) + vec3<f32>(0.011,0.014,0.018));\n"
"}\n"
"@fragment fn fs(in: VO) -> @location(0) vec4<f32> {\n"
"  let ip = vec2<i32>(in.p.xy);\n"
"  let col = textureLoad(src, ip, 0);\n"
"  let d = textureLoad(dep, ip, 0);\n"
"  let dims = vec2<f32>(textureDimensions(src));\n"
"  let z = min(zview(d), 2000.0);\n"
"  let ndc = vec2<f32>(in.p.x / dims.x * 2.0 - 1.0, 1.0 - in.p.y / dims.y * 2.0);\n"
"  let P = vec3<f32>((ndc-vec2<f32>(1.0/640.0,-1.0/480.0))*z/u.p.xy,z);\n"
"  let N = normalize(cross(dpdx(P), dpdy(P)) + vec3<f32>(0.0, 0.0, -1e-9));\n"
"  if (d >= 0.99999) {\n"
"    let sky = grade(col.rgb) * (1.0 - vec3<f32>(0.24,0.14,0.04) * smoothstep(0.04,0.52,dot(normalize(P),u.up.xyz)));\n"
"    return select(col, vec4<f32>(sky, col.a), u.q.w > 0.0);\n"
"  }\n"
"  let n = i32(u.q.z);\n"
"  let jit = ign(in.p.xy);\n"
"  var occ = 0.0;\n"
"  for (var i = 0; i < n; i = i + 1) {\n"
"    let f = (f32(i) + jit) / f32(n);\n"
"    let t = 0.04 + u.q.x * f * f;\n"                                /* more samples near the surface */
"    let s = P + u.l.xyz * t;\n"
"    if (s.z <= 0.05) { break; }\n"
"    let sn = vec2<f32>(s.x * u.p.x / s.z, s.y * u.p.y / s.z);\n"
"    let suv = vec2<f32>(sn.x * 0.5 + 0.5, 0.5 - sn.y * 0.5);\n"
"    if (suv.x < 0.0 || suv.x > 1.0 || suv.y < 0.0 || suv.y > 1.0) { break; }\n"
"    let sd = textureLoad(dep, vec2<i32>(suv * dims), 0);\n"
"    if (sd >= 0.99999) { continue; }\n"
"    let diff = s.z - zview(sd);\n"                                   /* > 0: the scene is in front of the ray here */
"    if (diff > 0.03 + 0.012 * z && diff < u.q.y) { occ = max(occ, 1.0 - 0.5 * t / u.q.x); }\n"
"  }\n"
"  let car = onCar(ip);\n"
"  var rgb = col.rgb;\n"
"  if (u.q.w > 0.0) {\n"
"    if (!car && u.fx.x > 0.0 && z > 0.65) { rgb = motion(ip,dims,P,rgb); }\n"
"    rgb += detail(ip,dims,col.rgb,z) - col.rgb;\n"
"    if (car && z < 12.0) { rgb = coat(rgb,ip,P,N,dims); }\n"
"  }\n"
"  rgb *= 1.0 - u.l.w * occ;\n"
"  if (u.q.w > 0.0) {\n"
"    if (!car && u.up.w > 0.0 && abs(z-u.up.w) < 16.0) { rgb *= carLight(P,N); }\n"
"    if (!car && u.fx.y > 0.0 && z < 35.0) { rgb *= mix(ambient(ip, dims, P, N), 1.0, smoothstep(18.0, 35.0, z)); }\n"
"    let haze = 0.29 * (1.0 - exp(-max(z - 22.0, 0.0) * 0.006));\n"
"    rgb = mix(grade(rgb), vec3<f32>(0.71, 0.77, 0.81), haze);\n"
"  }\n"
"  return vec4<f32>(rgb, col.a);\n"
"}\n";
static WGPURenderPipeline g_rts_pipe;
static WGPUBindGroupLayout g_rts_bgl;
static WGPUBindGroup g_rts_bg;
static WGPUTexture g_rts_tmp;
static WGPUTextureView g_rts_tmp_view;
static WGPUBuffer g_rts_ubuf;
typedef float SceneUniforms[32];   /* p, l, q, up, three previous-view rows, effects */
static CameraMotion g_camera;
static float g_motion, g_ao;
static int g_have_camera;
static float g_rts_strength = 0.55f, g_rts_dist = 4.f, g_rts_thick = 1.5f, g_rts_steps = 16.f;

static WGPUTexture g_rts_depth;   /* source of the depth and vehicle stencil views */

/* Share the scene uniform with the depth-only pipeline. The depth map cannot
   be bound as a sampled texture while it is a render attachment. */
static WGPURenderPipeline g_car_pipe;
static WGPUBindGroup g_car_bg;
static WGPUBuffer g_car_buf;
static WGPUTextureView g_car_map;
static WGPUSampler g_car_pcf;

static void car_create(WGPUShaderModule mod) {
    WGPUTextureDescriptor td = WGPU_TEXTURE_DESCRIPTOR_INIT;
    td.size = (WGPUExtent3D){2048, 1024, 1};
    td.format = WGPUTextureFormat_Depth24Plus;
    td.usage = WGPUTextureUsage_RenderAttachment | WGPUTextureUsage_TextureBinding;
    WGPUTexture map = wgpuDeviceCreateTexture(g_dev, &td);
    g_car_map = wgpuTextureCreateView(map, NULL);
    wgpuTextureRelease(map);
    WGPUSamplerDescriptor sd = WGPU_SAMPLER_DESCRIPTOR_INIT;
    sd.compare = WGPUCompareFunction_Greater;
    sd.magFilter = sd.minFilter = WGPUFilterMode_Linear;
    g_car_pcf = wgpuDeviceCreateSampler(g_dev, &sd);

    WGPUVertexAttribute at = { NULL, WGPUVertexFormat_Float32x3, 0, 0 };
    WGPUVertexBufferLayout vb = WGPU_VERTEX_BUFFER_LAYOUT_INIT;
    vb.arrayStride = 12; vb.attributeCount = 1; vb.attributes = &at;
    vb.stepMode = WGPUVertexStepMode_Vertex;
    WGPUDepthStencilState ds = WGPU_DEPTH_STENCIL_STATE_INIT;
    ds.format = td.format; ds.depthWriteEnabled = WGPUOptionalBool_True;
    ds.depthCompare = WGPUCompareFunction_Less;
    WGPURenderPipelineDescriptor pd = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
    pd.vertex.module = mod; pd.vertex.entryPoint = sv("caster");
    pd.vertex.bufferCount = 1; pd.vertex.buffers = &vb;
    pd.primitive.topology = WGPUPrimitiveTopology_TriangleList;
    pd.depthStencil = &ds;
    g_car_pipe = wgpuDeviceCreateRenderPipeline(g_dev, &pd);
    WGPUBindGroupEntry be = WGPU_BIND_GROUP_ENTRY_INIT;
    be.binding = 2; be.buffer = g_rts_ubuf; be.size = sizeof(SceneUniforms);
    WGPUBindGroupDescriptor bg = WGPU_BIND_GROUP_DESCRIPTOR_INIT;
    bg.layout = wgpuRenderPipelineGetBindGroupLayout(g_car_pipe, 0);
    bg.entryCount = 1; bg.entries = &be;
    g_car_bg = wgpuDeviceCreateBindGroup(g_dev, &bg);
    wgpuBindGroupLayoutRelease(bg.layout);
}

static void car_depth(const CmdShadow *c) {
    size_t vb = (size_t)c->nverts * 12, ib = (size_t)c->nindices * 4;
    static size_t capacity;
    if (capacity < vb + ib) {
        if (g_car_buf) wgpuBufferRelease(g_car_buf);
        WGPUBufferDescriptor bd = WGPU_BUFFER_DESCRIPTOR_INIT;
        bd.size = capacity = (vb + ib + 65535) & ~(size_t)65535;
        bd.usage = WGPUBufferUsage_Vertex | WGPUBufferUsage_Index | WGPUBufferUsage_CopyDst;
        g_car_buf = wgpuDeviceCreateBuffer(g_dev, &bd);
    }
    wgpuQueueWriteBuffer(g_queue, g_car_buf, 0, c+1, vb+ib);
    WGPURenderPassDepthStencilAttachment da = WGPU_RENDER_PASS_DEPTH_STENCIL_ATTACHMENT_INIT;
    da.view = g_car_map; da.depthLoadOp = WGPULoadOp_Clear;
    da.depthStoreOp = WGPUStoreOp_Store; da.depthClearValue = 1.f;
    WGPURenderPassDescriptor rp = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
    rp.depthStencilAttachment = &da;
    WGPURenderPassEncoder pass = wgpuCommandEncoderBeginRenderPass(g_enc, &rp);
    wgpuRenderPassEncoderSetPipeline(pass, g_car_pipe);
    wgpuRenderPassEncoderSetBindGroup(pass, 0, g_car_bg, 0, NULL);
    wgpuRenderPassEncoderSetVertexBuffer(pass, 0, g_car_buf, 0, vb);
    wgpuRenderPassEncoderSetIndexBuffer(pass, g_car_buf, WGPUIndexFormat_Uint32, vb, ib);
    wgpuRenderPassEncoderDrawIndexed(pass, c->nindices, 2, 0, 0, 0);
    wgpuRenderPassEncoderEnd(pass);
    wgpuRenderPassEncoderRelease(pass);
}

static void rts_bind(WGPUTexture depth) {
    WGPUTextureViewDescriptor vd = WGPU_TEXTURE_VIEW_DESCRIPTOR_INIT;
    vd.aspect = WGPUTextureAspect_DepthOnly;
    WGPUTextureView dv = wgpuTextureCreateView(depth, &vd);
    vd.aspect = WGPUTextureAspect_StencilOnly;
    WGPUTextureView mask = wgpuTextureCreateView(depth, &vd);
    if (g_rts_bg) wgpuBindGroupRelease(g_rts_bg);
    WGPUBindGroupEntry be[6] = { WGPU_BIND_GROUP_ENTRY_INIT, WGPU_BIND_GROUP_ENTRY_INIT, WGPU_BIND_GROUP_ENTRY_INIT, WGPU_BIND_GROUP_ENTRY_INIT, WGPU_BIND_GROUP_ENTRY_INIT, WGPU_BIND_GROUP_ENTRY_INIT };
    be[0].binding = 0; be[0].textureView = g_rts_tmp_view;
    be[1].binding = 1; be[1].textureView = dv;
    be[2].binding = 2; be[2].buffer = g_rts_ubuf; be[2].size = sizeof(SceneUniforms);
    be[3].binding = 3; be[3].textureView = g_car_map;
    be[4].binding = 4; be[4].sampler = g_car_pcf;
    be[5].binding = 5; be[5].textureView = mask;
    WGPUBindGroupDescriptor bgd = WGPU_BIND_GROUP_DESCRIPTOR_INIT;
    bgd.layout = g_rts_bgl; bgd.entryCount = 6; bgd.entries = be;
    g_rts_bg = wgpuDeviceCreateBindGroup(g_dev, &bgd);
    wgpuTextureViewRelease(dv);
    wgpuTextureViewRelease(mask);
    g_rts_depth = depth;
}

static void rts_forget(WGPUTexture t) {
    if (g_rts_depth == t && g_rts_bg) {
        wgpuBindGroupRelease(g_rts_bg);
        g_rts_bg = NULL;
        g_rts_depth = NULL;
    }
}

static void rts_rebind(void) {   /* the back buffer and depth buffer were (re)created */
    g_camera.time = 0;
    if (!g_rts_bgl) return;
    if (g_rts_tmp) { release_view(g_rts_tmp_view); wgpuTextureRelease(g_rts_tmp); }
    WGPUTextureDescriptor td = WGPU_TEXTURE_DESCRIPTOR_INIT;
    td.size = (WGPUExtent3D){ (uint32_t)g_surf_w, (uint32_t)g_surf_h, 1 };
    td.format = g_surf_fmt;
    td.usage = WGPUTextureUsage_TextureBinding | WGPUTextureUsage_CopyDst;
    g_rts_tmp = wgpuDeviceCreateTexture(g_dev, &td);
    g_rts_tmp_view = wgpuTextureCreateView(g_rts_tmp, NULL);
    rts_bind(g_depth);
}

static float envf(const char *name, float def) { const char *e = getenv(name); return e && *e ? (float)atof(e) : def; }

static void rts_create(void) {
    g_motion = fminf(2.f, fmaxf(0.f, envf("RC_MOTION", 1.f)));
    g_ao = fminf(2.f, fmaxf(0.f, envf("RC_AO", 1.f)));
    g_rts_strength = envf("RC_RTSHADOW_STRENGTH", g_rts_strength); g_rts_dist = envf("RC_RTSHADOW_DIST", g_rts_dist);
    g_rts_thick = envf("RC_RTSHADOW_THICK", g_rts_thick); g_rts_steps = envf("RC_RTSHADOW_STEPS", g_rts_steps);
    WGPUShaderSourceWGSL src = WGPU_SHADER_SOURCE_WGSL_INIT;
    src.code = sv(WGSL_RTS);
    WGPUShaderModuleDescriptor smd = WGPU_SHADER_MODULE_DESCRIPTOR_INIT;
    smd.nextInChain = &src.chain;
    WGPUShaderModule mod = wgpuDeviceCreateShaderModule(g_dev, &smd);
    WGPUBindGroupLayoutEntry le[6] = { WGPU_BIND_GROUP_LAYOUT_ENTRY_INIT, WGPU_BIND_GROUP_LAYOUT_ENTRY_INIT, WGPU_BIND_GROUP_LAYOUT_ENTRY_INIT, WGPU_BIND_GROUP_LAYOUT_ENTRY_INIT, WGPU_BIND_GROUP_LAYOUT_ENTRY_INIT, WGPU_BIND_GROUP_LAYOUT_ENTRY_INIT };
    le[0].binding = 0; le[0].visibility = WGPUShaderStage_Fragment;
    le[0].texture.sampleType = WGPUTextureSampleType_UnfilterableFloat; le[0].texture.viewDimension = WGPUTextureViewDimension_2D;
    le[1].binding = 1; le[1].visibility = WGPUShaderStage_Fragment;
    le[1].texture.sampleType = WGPUTextureSampleType_Depth; le[1].texture.viewDimension = WGPUTextureViewDimension_2D;
    le[2].binding = 2; le[2].visibility = WGPUShaderStage_Fragment; le[2].buffer.type = WGPUBufferBindingType_Uniform;
    le[3] = le[1]; le[3].binding = 3;
    le[4].binding = 4; le[4].visibility = WGPUShaderStage_Fragment;
    le[4].sampler.type = WGPUSamplerBindingType_Comparison;
    le[5] = le[1]; le[5].binding = 5; le[5].texture.sampleType = WGPUTextureSampleType_Uint;
    WGPUBindGroupLayoutDescriptor bd = WGPU_BIND_GROUP_LAYOUT_DESCRIPTOR_INIT;
    bd.entryCount = 6; bd.entries = le;
    g_rts_bgl = wgpuDeviceCreateBindGroupLayout(g_dev, &bd);
    WGPUPipelineLayoutDescriptor pld = WGPU_PIPELINE_LAYOUT_DESCRIPTOR_INIT;
    pld.bindGroupLayoutCount = 1; pld.bindGroupLayouts = &g_rts_bgl;
    WGPUPipelineLayout pl = wgpuDeviceCreatePipelineLayout(g_dev, &pld);
    WGPUBufferDescriptor ubd = WGPU_BUFFER_DESCRIPTOR_INIT;
    ubd.size = sizeof(SceneUniforms); ubd.usage = WGPUBufferUsage_Uniform | WGPUBufferUsage_CopyDst;
    g_rts_ubuf = wgpuDeviceCreateBuffer(g_dev, &ubd);
    WGPUColorTargetState ct = WGPU_COLOR_TARGET_STATE_INIT;
    ct.format = g_surf_fmt;
    WGPUFragmentState fs = WGPU_FRAGMENT_STATE_INIT;
    fs.module = mod; fs.entryPoint = sv("fs"); fs.targetCount = 1; fs.targets = &ct;
    WGPURenderPipelineDescriptor pd = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
    pd.layout = pl;
    pd.vertex.module = mod; pd.vertex.entryPoint = sv("vs");
    pd.primitive.topology = WGPUPrimitiveTopology_TriangleList;
    pd.fragment = &fs;
    pd.multisample.count = 1; pd.multisample.mask = 0xFFFFFFFFu;
    g_rts_pipe = wgpuDeviceCreateRenderPipeline(g_dev, &pd);
    car_create(mod);
    rts_rebind();
}

static void make_depth(void) {
    if (g_bb) { release_view(g_bb_view); wgpuTextureRelease(g_bb); }
    WGPUTextureDescriptor bd = WGPU_TEXTURE_DESCRIPTOR_INIT;
    bd.size = (WGPUExtent3D){ (uint32_t)g_surf_w, (uint32_t)g_surf_h, 1 };
    bd.format = g_surf_fmt;
    bd.usage = WGPUTextureUsage_RenderAttachment | WGPUTextureUsage_CopySrc | WGPUTextureUsage_TextureBinding;
    g_bb = wgpuDeviceCreateTexture(g_dev, &bd);
    g_bb_view = wgpuTextureCreateView(g_bb, NULL);
    post_rebind();
    if (g_depth) { release_view(g_depth_view); wgpuTextureRelease(g_depth); }
    WGPUTextureDescriptor td = WGPU_TEXTURE_DESCRIPTOR_INIT;
    td.size = (WGPUExtent3D){ (uint32_t)g_surf_w, (uint32_t)g_surf_h, 1 };
    td.format = WGPUTextureFormat_Depth24PlusStencil8;
    td.usage = WGPUTextureUsage_RenderAttachment | WGPUTextureUsage_TextureBinding;
    g_depth = wgpuDeviceCreateTexture(g_dev, &td);
    g_depth_view = wgpuTextureCreateView(g_depth, NULL);
    rts_rebind();
}

static void configure_surface(void) {
    g_win_w = g_window_w > 0 ? g_window_w : 1024;
    g_win_h = g_window_h > 0 ? g_window_h : 768;
    g_fill = g_window_fill;
    g_ui_w = g_win_w * 3 > g_win_h * 4 ? g_win_h * 4 / 3 : g_win_w;
    g_ui_h = g_win_w * 3 > g_win_h * 4 ? g_win_h : g_win_w * 3 / 4;
    g_surf_w = g_fill ? g_win_w : g_ui_w;
    g_surf_h = g_fill ? g_win_h : g_ui_h;
    WGPUSurfaceConfiguration sc = WGPU_SURFACE_CONFIGURATION_INIT;
    sc.device = g_dev;
    sc.format = g_surf_fmt;
    sc.usage = WGPUTextureUsage_RenderAttachment | WGPUTextureUsage_CopyDst;  /* back buffer is copied in */
    sc.width = (uint32_t)g_win_w;
    sc.height = (uint32_t)g_win_h;
    sc.presentMode = WGPUPresentMode_Fifo;   /* vsync, like D3DPRESENT_INTERVAL_ONE */
#ifdef __EMSCRIPTEN__
    sc.usage = WGPUTextureUsage_RenderAttachment | WGPUTextureUsage_CopyDst;
#endif
    sc.alphaMode = WGPUCompositeAlphaMode_Opaque;
    wgpuSurfaceConfigure(g_surface, &sc);
    make_depth();
}

static void make_solid(GTex *g, uint8_t v) {
    WGPUTextureDescriptor td = WGPU_TEXTURE_DESCRIPTOR_INIT;
    td.size = (WGPUExtent3D){ 1, 1, 1 };
    td.format = WGPUTextureFormat_RGBA8Unorm;
    td.usage = WGPUTextureUsage_TextureBinding | WGPUTextureUsage_CopyDst;
    g->tex = wgpuDeviceCreateTexture(g_dev, &td);
    g->view = wgpuTextureCreateView(g->tex, NULL);
    uint8_t px[4] = { v, v, v, 255 };
    WGPUTexelCopyTextureInfo dst = WGPU_TEXEL_COPY_TEXTURE_INFO_INIT;
    dst.texture = g->tex;
    WGPUTexelCopyBufferLayout lay = WGPU_TEXEL_COPY_BUFFER_LAYOUT_INIT;
    lay.bytesPerRow = 4; lay.rowsPerImage = 1;
    WGPUExtent3D ex = { 1, 1, 1 };
    wgpuQueueWriteTexture(g_queue, &dst, px, 4, &lay, &ex);
}

static WGPUShaderModule make_module(const char *fragment) {
    size_t n = strlen(WGSL_COMMON) + strlen(fragment) + 1;
    char *code = malloc(n);
    snprintf(code, n, "%s%s", WGSL_COMMON, fragment);
    WGPUShaderSourceWGSL src = WGPU_SHADER_SOURCE_WGSL_INIT;
    src.code = sv(code);
    WGPUShaderModuleDescriptor smd = WGPU_SHADER_MODULE_DESCRIPTOR_INIT;
    smd.nextInChain = &src.chain;
    WGPUShaderModule m = wgpuDeviceCreateShaderModule(g_dev, &smd);
    free(code);
    return m;
}

/* everything after the device exists: surface format, back buffer, shaders, layouts, buffers */
static void create_resources(void) {
    WGPUSurfaceCapabilities caps = WGPU_SURFACE_CAPABILITIES_INIT;
    wgpuSurfaceGetCapabilities(g_surface, g_adapter, &caps);
    g_surf_fmt = caps.formatCount ? caps.formats[0] : WGPUTextureFormat_BGRA8Unorm;
    for (size_t i = 0; i < caps.formatCount; i++)   /* prefer a non-sRGB format: D3D8 blends in gamma space */
        if (caps.formats[i] == WGPUTextureFormat_BGRA8Unorm) g_surf_fmt = caps.formats[i];
    configure_surface();

    g_shader = make_module(WGSL_FF);

    WGPUBindGroupLayoutEntry ue = WGPU_BIND_GROUP_LAYOUT_ENTRY_INIT;
    ue.binding = 0;
    ue.visibility = WGPUShaderStage_Vertex | WGPUShaderStage_Fragment;
    ue.buffer.type = WGPUBufferBindingType_Uniform;
    ue.buffer.hasDynamicOffset = 1;
    ue.buffer.minBindingSize = sizeof(Uniforms);
    WGPUBindGroupLayoutDescriptor bd = WGPU_BIND_GROUP_LAYOUT_DESCRIPTOR_INIT;
    bd.entryCount = 1; bd.entries = &ue;
    g_bgl_u = wgpuDeviceCreateBindGroupLayout(g_dev, &bd);

    WGPUBindGroupLayoutEntry te[8];
    for (int i = 0; i < 8; i++) {
        te[i] = (WGPUBindGroupLayoutEntry)WGPU_BIND_GROUP_LAYOUT_ENTRY_INIT;
        te[i].binding = (uint32_t)i;
        te[i].visibility = WGPUShaderStage_Fragment;
        if (i % 2 == 0) {
            te[i].texture.sampleType = WGPUTextureSampleType_Float;
            te[i].texture.viewDimension = WGPUTextureViewDimension_2D;
        } else {
            te[i].sampler.type = WGPUSamplerBindingType_Filtering;
        }
    }
    bd.entryCount = 8; bd.entries = te;
    g_bgl_t = wgpuDeviceCreateBindGroupLayout(g_dev, &bd);
    WGPUBindGroupLayout ls[2] = { g_bgl_u, g_bgl_t };
    WGPUPipelineLayoutDescriptor pld = WGPU_PIPELINE_LAYOUT_DESCRIPTOR_INIT;
    pld.bindGroupLayoutCount = 2; pld.bindGroupLayouts = ls;
    g_pl = wgpuDeviceCreatePipelineLayout(g_dev, &pld);

    WGPUBufferDescriptor bdesc = WGPU_BUFFER_DESCRIPTOR_INIT;
#ifdef __EMSCRIPTEN__
    g_vertices = calloc(1, VBUF_SIZE + UBUF_SIZE);
    if (g_vertices) g_uniforms = g_vertices + VBUF_SIZE;
#endif
    bdesc.size = VBUF_SIZE; bdesc.usage = WGPUBufferUsage_Vertex | WGPUBufferUsage_Index | WGPUBufferUsage_CopyDst;
    g_vbuf = wgpuDeviceCreateBuffer(g_dev, &bdesc);
    bdesc.size = UBUF_SIZE; bdesc.usage = WGPUBufferUsage_Uniform | WGPUBufferUsage_CopyDst;
    g_ubuf = wgpuDeviceCreateBuffer(g_dev, &bdesc);
    WGPUBindGroupEntry be = WGPU_BIND_GROUP_ENTRY_INIT;
    be.binding = 0; be.buffer = g_ubuf; be.size = sizeof(Uniforms);
    WGPUBindGroupDescriptor bgd = WGPU_BIND_GROUP_DESCRIPTOR_INIT;
    bgd.layout = g_bgl_u; bgd.entryCount = 1; bgd.entries = &be;
    g_bg_u = wgpuDeviceCreateBindGroup(g_dev, &bgd);
    post_create();
    rts_create();
    make_solid(&g_white, 255);
    make_solid(&g_black, 0);   /* pixel shaders sampling an empty stage read (0, 0, 0, 1) */
    fprintf(stderr, "[wgpu] renderer ready: rendering at %dx%d in a %dx%d window\n", g_surf_w, g_surf_h, g_win_w, g_win_h);
}


#ifndef __EMSCRIPTEN__
int gpu_init_native(void) {
    if (g_dev) return 1;
    if (!g_metal_layer) { fprintf(stderr, "[wgpu] no window\n"); return 0; }
    g_inst = wgpuCreateInstance(NULL);
    WGPUSurfaceSourceMetalLayer ml = WGPU_SURFACE_SOURCE_METAL_LAYER_INIT;
    ml.layer = g_metal_layer;
    WGPUSurfaceDescriptor sd = WGPU_SURFACE_DESCRIPTOR_INIT;
    sd.nextInChain = &ml.chain;
    g_surface = wgpuInstanceCreateSurface(g_inst, &sd);

    WGPURequestAdapterOptions ao = WGPU_REQUEST_ADAPTER_OPTIONS_INIT;
    ao.compatibleSurface = g_surface;
    ao.powerPreference = WGPUPowerPreference_HighPerformance;
    WGPURequestAdapterCallbackInfo aci = WGPU_REQUEST_ADAPTER_CALLBACK_INFO_INIT;
    aci.mode = WGPUCallbackMode_AllowProcessEvents;
    aci.callback = on_adapter;
    aci.userdata1 = &g_adapter;
    wgpuInstanceRequestAdapter(g_inst, &ao, aci);
    while (!g_adapter) wgpuInstanceProcessEvents(g_inst);

    WGPUDeviceDescriptor dd = WGPU_DEVICE_DESCRIPTOR_INIT;
    dd.uncapturedErrorCallbackInfo.callback = on_error;
    static const WGPUFeatureName bc = WGPUFeatureName_TextureCompressionBC;
    g_gpu_bc = wgpuAdapterHasFeature(g_adapter, bc) && !getenv("RC_NO_BC");   /* DXT textures stay compressed */
    if (g_gpu_bc) { dd.requiredFeatureCount = 1; dd.requiredFeatures = &bc; }
    fprintf(stderr, "[wgpu] BC texture compression: %s\n", g_gpu_bc ? "yes" : "no (DXT textures are converted to RGBA8)");
    WGPURequestDeviceCallbackInfo dci = WGPU_REQUEST_DEVICE_CALLBACK_INFO_INIT;
    dci.mode = WGPUCallbackMode_AllowProcessEvents;
    dci.callback = on_device;
    dci.userdata1 = &g_dev;
    wgpuAdapterRequestDevice(g_adapter, &dd, dci);
    while (!g_dev) wgpuInstanceProcessEvents(g_inst);
    g_queue = wgpuDeviceGetQueue(g_dev);
    create_resources();
    return 1;
}
#endif


#ifndef __EMSCRIPTEN__
#include <zlib.h>
static void write_png(const char *path, const uint8_t *bgra, uint32_t w, uint32_t h, uint32_t stride) {
    size_t raw_len = (size_t)(w * 3 + 1) * h;
    uint8_t *raw = malloc(raw_len);
    for (uint32_t y = 0; y < h; y++) {
        uint8_t *r = raw + (size_t)y * (w * 3 + 1);
        r[0] = 0;
        for (uint32_t x = 0; x < w; x++) {
            const uint8_t *p = bgra + (size_t)y * stride + 4 * x;
            int is_bgra = g_surf_fmt == WGPUTextureFormat_BGRA8Unorm || g_surf_fmt == WGPUTextureFormat_BGRA8UnormSrgb;
            r[1 + 3 * x] = is_bgra ? p[2] : p[0]; r[2 + 3 * x] = p[1]; r[3 + 3 * x] = is_bgra ? p[0] : p[2];
        }
    }
    uLongf zlen = compressBound((uLong)raw_len);
    uint8_t *z = malloc(zlen);
    compress2(z, &zlen, raw, (uLong)raw_len, 6);
    FILE *f = fopen(path, "wb");
    if (!f) { free(raw); free(z); return; }
    static const uint8_t sig[8] = { 0x89, 'P', 'N', 'G', 13, 10, 26, 10 };
    fwrite(sig, 1, 8, f);
    uint8_t ihdr[13] = { (uint8_t)(w >> 24), (uint8_t)(w >> 16), (uint8_t)(w >> 8), (uint8_t)w,
                         (uint8_t)(h >> 24), (uint8_t)(h >> 16), (uint8_t)(h >> 8), (uint8_t)h, 8, 2, 0, 0, 0 };
    const struct { const char *t; const uint8_t *d; uint32_t n; } chunks[3] = { { "IHDR", ihdr, 13 }, { "IDAT", z, (uint32_t)zlen }, { "IEND", NULL, 0 } };
    for (int i = 0; i < 3; i++) {
        uint8_t len[4] = { (uint8_t)(chunks[i].n >> 24), (uint8_t)(chunks[i].n >> 16), (uint8_t)(chunks[i].n >> 8), (uint8_t)chunks[i].n };
        fwrite(len, 1, 4, f);
        fwrite(chunks[i].t, 1, 4, f);
        if (chunks[i].n) fwrite(chunks[i].d, 1, chunks[i].n, f);
        uLong crc = crc32(0, (const Bytef *)chunks[i].t, 4);
        if (chunks[i].n) crc = crc32(crc, chunks[i].d, chunks[i].n);
        uint8_t cb[4] = { (uint8_t)(crc >> 24), (uint8_t)(crc >> 16), (uint8_t)(crc >> 8), (uint8_t)crc };
        fwrite(cb, 1, 4, f);
    }
    fclose(f);
    free(raw); free(z);
}

#endif
static int g_map_done;
static void on_mapped(WGPUMapAsyncStatus st, WGPUStringView msg, void *u1, void *u2) {
    (void)st; (void)msg; (void)u1; (void)u2;
    g_map_done = 1;
}

/* Reads the back buffer back and writes it as a PNG (work recorded so far is submitted first). */
#ifndef __EMSCRIPTEN__
static void capture_png(const char *path) {
    uint32_t w = (uint32_t)g_surf_w, h = (uint32_t)g_surf_h, stride = (w * 4 + 255) & ~255u;
    WGPUBufferDescriptor bd = WGPU_BUFFER_DESCRIPTOR_INIT;
    bd.size = (uint64_t)stride * h;
    bd.usage = WGPUBufferUsage_MapRead | WGPUBufferUsage_CopyDst;
    WGPUBuffer buf = wgpuDeviceCreateBuffer(g_dev, &bd);
    WGPUCommandEncoder enc = wgpuDeviceCreateCommandEncoder(g_dev, NULL);
    WGPUTexelCopyTextureInfo src = WGPU_TEXEL_COPY_TEXTURE_INFO_INIT;
    src.texture = g_bb;
    WGPUTexelCopyBufferInfo dst = WGPU_TEXEL_COPY_BUFFER_INFO_INIT;
    dst.buffer = buf;
    dst.layout.bytesPerRow = stride;
    dst.layout.rowsPerImage = h;
    WGPUExtent3D ex = { w, h, 1 };
    wgpuCommandEncoderCopyTextureToBuffer(enc, &src, &dst, &ex);
    WGPUCommandBuffer cb = wgpuCommandEncoderFinish(enc, NULL);
    wgpuQueueSubmit(g_queue, 1, &cb);
    wgpuCommandBufferRelease(cb);
    wgpuCommandEncoderRelease(enc);
    WGPUBufferMapCallbackInfo mci = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
    mci.mode = WGPUCallbackMode_AllowProcessEvents;
    mci.callback = on_mapped;
    g_map_done = 0;
    wgpuBufferMapAsync(buf, WGPUMapMode_Read, 0, bd.size, mci);
    while (!g_map_done) wgpuInstanceProcessEvents(g_inst);
    const uint8_t *data = wgpuBufferGetConstMappedRange(buf, 0, bd.size);
    write_png(path, data, w, h, stride);
    fprintf(stderr, "[wgpu] screenshot %s\n", path);
    wgpuBufferUnmap(buf);
    wgpuBufferDestroy(buf);
    wgpuBufferRelease(buf);
}


#endif

static WGPUAddressMode addr_mode(uint32_t m) {
    switch (m) { case 2: return WGPUAddressMode_MirrorRepeat; case 3: case 4: case 5: return WGPUAddressMode_ClampToEdge;
                 default: return WGPUAddressMode_Repeat; }
}
static WGPUSampler sampler_for(uint32_t key) {
    key &= 1023;
    uint32_t mag = key & 1, min = (key >> 1) & 1, mip = (key >> 2) & 3, au = (key >> 4) & 7, av = (key >> 7) & 7;
    if (g_samplers[key]) return g_samplers[key];
    WGPUSamplerDescriptor sd = WGPU_SAMPLER_DESCRIPTOR_INIT;
    sd.magFilter = mag ? WGPUFilterMode_Linear : WGPUFilterMode_Nearest;
    sd.minFilter = min ? WGPUFilterMode_Linear : WGPUFilterMode_Nearest;
    /* Where the game asked for trilinear (all three filters linear): 16x anisotropic (sharper road and kerbs at grazing
     * angles; it needs every filter linear). Point-sampled mips stay as the game set them: blending in a level the game
     * never filled in smears the sponsor decals on the cars. */
    sd.mipmapFilter = mip == 2 ? WGPUMipmapFilterMode_Linear : WGPUMipmapFilterMode_Nearest;
    sd.lodMaxClamp = mip ? 32.f : 0.f;
    if (mag && min && mip == 2) sd.maxAnisotropy = getenv("RC_NO_AA_FILTER") ? 8 : 16;
    sd.addressModeU = addr_mode(au);
    sd.addressModeV = addr_mode(av);
    g_samplers[key] = wgpuDeviceCreateSampler(g_dev, &sd);
    return g_samplers[key];
}

/* ------------------------------------------------------------------ pixel shaders */

char *ps_to_wgsl(const uint32_t *code, uint32_t n, char *why, size_t why_n);
typedef struct { WGPUShaderModule module; } PsProgram;

/* NULL when the shader can't be translated: such draws use the fixed-function stage instead */
static PsProgram *ps_program(uint32_t handle) {
    Shader *sh = shader_get(handle);
    if (!sh || !sh->pixel) return NULL;
    if (sh->backend) return sh->backend == (void *)1 ? NULL : sh->backend;
    char why[96] = "";
    char *fs = ps_to_wgsl(sh->code, sh->code_len, why, sizeof why);
    if (!fs) {
        fprintf(stderr, "[wgpu] pixel shader %x not translated: %s\n", handle, why);
        sh->backend = (void *)1;
        return NULL;
    }
    PsProgram *p = calloc(1, sizeof *p);
    p->module = make_module(fs);
    if (getenv("RC_DUMP_PS")) fprintf(stderr, "[ps %x]\n%s", handle, fs);
    free(fs);
    sh->backend = p;
    return p;
}
static WGPUShaderModule module_for_ps(uint32_t ps) {
    PsProgram *p = ps ? ps_program(ps) : NULL;
    return p ? p->module : g_shader;
}

/* ------------------------------------------------------------------ pipelines */

static WGPUShaderModule module_for_ps(uint32_t ps);
typedef struct { PKey k; WGPURenderPipeline p; } PEntry;
static PEntry g_pipes[512];

static WGPUBlendFactor bf(uint32_t b) {
    switch (b) {
    case 1: return WGPUBlendFactor_Zero; case 2: return WGPUBlendFactor_One;
    case 3: return WGPUBlendFactor_Src; case 4: return WGPUBlendFactor_OneMinusSrc;
    case 5: return WGPUBlendFactor_SrcAlpha; case 6: return WGPUBlendFactor_OneMinusSrcAlpha;
    case 7: return WGPUBlendFactor_DstAlpha; case 8: return WGPUBlendFactor_OneMinusDstAlpha;
    case 9: return WGPUBlendFactor_Dst; case 10: return WGPUBlendFactor_OneMinusDst;
    case 11: return WGPUBlendFactor_SrcAlphaSaturated;
    case 12: return WGPUBlendFactor_OneMinusSrcAlpha;  /* BOTHSRCALPHA (approximation) */
    case 13: return WGPUBlendFactor_SrcAlpha;          /* BOTHINVSRCALPHA (approximation) */
    default: return WGPUBlendFactor_One;
    }
}
static WGPUCompareFunction cmpf(uint32_t f) {
    switch (f) {
    case 1: return WGPUCompareFunction_Never; case 2: return WGPUCompareFunction_Less;
    case 3: return WGPUCompareFunction_Equal; case 4: return WGPUCompareFunction_LessEqual;
    case 5: return WGPUCompareFunction_Greater; case 6: return WGPUCompareFunction_NotEqual;
    case 7: return WGPUCompareFunction_GreaterEqual; default: return WGPUCompareFunction_Always;
    }
}
static WGPUBlendOperation bop(uint32_t o) {
    switch (o) { case 2: return WGPUBlendOperation_Subtract; case 3: return WGPUBlendOperation_ReverseSubtract;
                 case 4: return WGPUBlendOperation_Min; case 5: return WGPUBlendOperation_Max;
                 default: return WGPUBlendOperation_Add; }
}

static WGPURenderPipeline pipeline_for(const PKey *k) {
    uint32_t h = 2166136261u;
    for (size_t i = 0; i < sizeof *k / 4; i++) h = (h ^ ((const uint32_t *)k)[i]) * 16777619u;
    for (uint32_t i = 0; i < 512; i++) {
        PEntry *e = &g_pipes[(h + i) % 512];
        if (e->p && !memcmp(&e->k, k, sizeof *k)) return e->p;
        if (!e->p) {
            WGPUVertexAttribute at[7] = {
                { NULL, WGPUVertexFormat_Float32x4, 0, 0 }, { NULL, WGPUVertexFormat_Uint32, 16, 1 },
                { NULL, WGPUVertexFormat_Uint32, 20, 2 }, { NULL, WGPUVertexFormat_Float32x4, 24, 3 },
                { NULL, WGPUVertexFormat_Float32x4, 40, 4 }, { NULL, WGPUVertexFormat_Float32x4, 56, 5 },
                { NULL, WGPUVertexFormat_Float32x4, 72, 6 },
            };
            WGPUVertexBufferLayout vbl = WGPU_VERTEX_BUFFER_LAYOUT_INIT;
            vbl.arrayStride = sizeof(CVert); vbl.attributeCount = 7; vbl.attributes = at;
            vbl.stepMode = WGPUVertexStepMode_Vertex;
            WGPUBlendState bs = WGPU_BLEND_STATE_INIT;
            bs.color.srcFactor = bf(k->src); bs.color.dstFactor = bf(k->dst); bs.color.operation = bop(k->op);
            bs.alpha = bs.color;
            WGPUColorTargetState ct = WGPU_COLOR_TARGET_STATE_INIT;
            ct.format = g_surf_fmt;
            ct.blend = k->blend ? &bs : NULL;
            ct.writeMask = (k->cmask & 1 ? WGPUColorWriteMask_Red : 0) | (k->cmask & 2 ? WGPUColorWriteMask_Green : 0) |
                           (k->cmask & 4 ? WGPUColorWriteMask_Blue : 0) | (k->cmask & 8 ? WGPUColorWriteMask_Alpha : 0);
            WGPUFragmentState fs = WGPU_FRAGMENT_STATE_INIT;
            WGPUShaderModule mod = module_for_ps(k->ps);
            fs.module = mod; fs.entryPoint = sv("fs"); fs.targetCount = 1; fs.targets = &ct;
            WGPUDepthStencilState ds = WGPU_DEPTH_STENCIL_STATE_INIT;
            ds.format = WGPUTextureFormat_Depth24PlusStencil8;
            ds.depthWriteEnabled = k->zen && k->zwrite ? WGPUOptionalBool_True : WGPUOptionalBool_False;
            ds.depthCompare = k->zen ? cmpf(k->zfunc) : WGPUCompareFunction_Always;
            /* Reserve stencil bit zero for the visible surface, including alpha-tested cutouts. */
            if (k->zen && k->zwrite) {
                ds.stencilWriteMask = 1;
                ds.stencilFront.passOp = ds.stencilBack.passOp = WGPUStencilOperation_Replace;
            }
            WGPURenderPipelineDescriptor pd = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
            pd.layout = g_pl;
            pd.vertex.module = mod; pd.vertex.entryPoint = sv("vs");
            pd.vertex.bufferCount = 1; pd.vertex.buffers = &vbl;
            pd.primitive.topology = (WGPUPrimitiveTopology)k->topo;
            pd.primitive.frontFace = WGPUFrontFace_CW;
            pd.primitive.cullMode = k->cull == 2 ? WGPUCullMode_Front : k->cull == 3 ? WGPUCullMode_Back : WGPUCullMode_None;
            pd.depthStencil = &ds;
            pd.fragment = &fs;
            pd.multisample.count = 1; pd.multisample.mask = 0xFFFFFFFFu;
            e->k = *k;
            e->p = wgpuDeviceCreateRenderPipeline(g_dev, &pd);
            return e->p;
        }
    }
    fprintf(stderr, "[wgpu] pipeline cache full\n");
    return g_pipes[0].p;
}

/* ------------------------------------------------------------------ frames and passes */

static WGPUTextureView g_tgt_color, g_tgt_depth;   /* attachments of the current pass target (NULL: back buffer) */
static uint32_t g_tgt_w, g_tgt_h, g_tgt_lw = 640, g_tgt_lh = 480;   /* GPU size and Direct3D size */
static uint32_t g_game_w = 640, g_game_h = 480;   /* logical back buffer, excluding offscreen targets */
static GSurf *g_tgt_gs;                                 /* NULL when drawing to the back buffer */
static WGPUTexture g_tgt_dtex;                          /* the texture behind the target's depth view (NULL: the device's own, g_depth) */

static void end_pass(void) {
    if (g_pass) { wgpuRenderPassEncoderEnd(g_pass); wgpuRenderPassEncoderRelease(g_pass); g_pass = NULL; }
}

/* Textures the game freed. Releasing a WebGPU texture only drops a reference: its GPU memory goes when the
   browser garbage-collects it, and screens that recreate textures every frame (team select) run the GPU out
   of memory first (Firefox). destroy() frees it at once, but draws recorded into the open command encoder
   may still use it, so the destroy waits until that work has been submitted. */
/* Bind groups of draws, cached by their 4 texture views and 4 sampler keys. A WebGPU bind group can't be
   destroyed, only dropped for the browser's garbage collector, and a new one per draw (hundreds a frame)
   outran it on Firefox/D3D12, where they hold descriptor-heap slots: "Out of Memory", then invalid bind
   groups. Entries using a view are dropped when that view is released (pointers can be reused). */
#define BG_CACHE 4096
#define BG_PROBES 8
typedef struct { WGPUTextureView v[4]; uint32_t s[4]; WGPUBindGroup bg; uint32_t stamp; } BgEntry;
static BgEntry g_bgc[BG_CACHE];
static uint32_t g_bg_stamp;
uint32_t g_gpu_bind_groups_made;   /* for the [mem] log */
static uint32_t bg_hash(WGPUTextureView const v[4], const uint32_t s[4]) {
    uint64_t h = 1469598103934665603ull;
    for (int i = 0; i < 4; i++) { h = (h ^ (uint64_t)(uintptr_t)v[i]) * 1099511628211ull; h = (h ^ s[i]) * 1099511628211ull; }
    return (uint32_t)(h ^ (h >> 32));
}
static void bg_forget_view(WGPUTextureView view) {
    for (int i = 0; i < BG_CACHE; i++) {
        BgEntry *e = &g_bgc[i];
        if (e->bg && (e->v[0] == view || e->v[1] == view || e->v[2] == view || e->v[3] == view)) {
            wgpuBindGroupRelease(e->bg);   /* recorded commands keep their own reference */
            e->bg = NULL;
        }
    }
}
static void release_view(WGPUTextureView view) { bg_forget_view(view); wgpuTextureViewRelease(view); }

static WGPUTexture *g_retired;
static size_t g_nretired, g_capretired;
static void retire_texture(WGPUTexture t) {
    if (g_nretired == g_capretired) {
        g_capretired = g_capretired ? g_capretired * 2 : 64;
        g_retired = realloc(g_retired, g_capretired * sizeof *g_retired);
    }
    g_retired[g_nretired++] = t;
}
static void destroy_retired(void) {
    for (size_t i = 0; i < g_nretired; i++) { wgpuTextureDestroy(g_retired[i]); wgpuTextureRelease(g_retired[i]); }
    g_nretired = 0;
}

static void submit(void) {
    end_pass();
    if (g_enc) {
#ifdef __EMSCRIPTEN__
        if (g_vertices && g_vpos) wgpuQueueWriteBuffer(g_queue, g_vbuf, 0, g_vertices, g_vpos);
        if (g_uniforms && g_upos) wgpuQueueWriteBuffer(g_queue, g_ubuf, 0, g_uniforms, g_upos);
#endif
        WGPUCommandBuffer cb = wgpuCommandEncoderFinish(g_enc, NULL);
        wgpuQueueSubmit(g_queue, 1, &cb);
        wgpuCommandBufferRelease(cb);
        wgpuCommandEncoderRelease(g_enc);
        g_enc = NULL;
    }
    destroy_retired();   /* nothing recorded can use them any more */
    g_vpos = g_upos = 0;
    g_batch++;
}

static void begin_frame(void) {
    if (g_frame_open) return;
    if (g_window_w != g_win_w || g_window_h != g_win_h || g_window_fill != g_fill) {
        end_pass();
        configure_surface();
        g_tgt_color = g_tgt_depth = NULL;
        g_tgt_w = (uint32_t)g_surf_w; g_tgt_h = (uint32_t)g_surf_h;
    }
#ifdef __EMSCRIPTEN__
    if (g_midpoint) {
        if (!g_enc) g_enc = wgpuDeviceCreateCommandEncoder(g_dev, NULL);
        WGPUTexelCopyTextureInfo src = WGPU_TEXEL_COPY_TEXTURE_INFO_INIT, dst = WGPU_TEXEL_COPY_TEXTURE_INFO_INIT;
        src.texture = g_bb; dst.texture = g_history;
        WGPUExtent3D ex = { (uint32_t)g_surf_w, (uint32_t)g_surf_h, 1 };
        wgpuCommandEncoderCopyTextureToTexture(g_enc, &src, &dst, &ex);
    }
#endif
    g_frame_open = 1;
}

/* Opens a render pass on the current target; clear flags: 1 color, 2 depth, 4 stencil. */
static void begin_pass(uint32_t clear, uint32_t color, float z, uint32_t stencil) {
    end_pass();
    if (!g_enc) g_enc = wgpuDeviceCreateCommandEncoder(g_dev, NULL);
    WGPURenderPassColorAttachment ca = WGPU_RENDER_PASS_COLOR_ATTACHMENT_INIT;
    ca.view = g_tgt_color ? g_tgt_color : g_bb_view;
    ca.loadOp = (clear & 1) ? WGPULoadOp_Clear : WGPULoadOp_Load;
    ca.storeOp = WGPUStoreOp_Store;
    ca.clearValue = (WGPUColor){ ((color >> 16) & 255) / 255.0, ((color >> 8) & 255) / 255.0, (color & 255) / 255.0,
                                 (color >> 24) / 255.0 };
    WGPURenderPassDepthStencilAttachment da = WGPU_RENDER_PASS_DEPTH_STENCIL_ATTACHMENT_INIT;
    da.view = g_tgt_depth ? g_tgt_depth : g_depth_view;
    da.depthLoadOp = (clear & 2) ? WGPULoadOp_Clear : WGPULoadOp_Load;
    da.depthStoreOp = WGPUStoreOp_Store;
    da.depthClearValue = z;
    da.stencilLoadOp = (clear & 6) ? WGPULoadOp_Clear : WGPULoadOp_Load;
    da.stencilStoreOp = WGPUStoreOp_Store;
    da.stencilClearValue = stencil & ~1u;
    WGPURenderPassDescriptor rp = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
    rp.colorAttachmentCount = 1; rp.colorAttachments = &ca;
    rp.depthStencilAttachment = &da;
    g_pass = wgpuCommandEncoderBeginRenderPass(g_enc, &rp);
    g_vehicle_ref = 0;
    g_bound_pipeline = NULL;
    /* Vertex and index data share the batch buffer. Draw offsets select each mesh. */
    wgpuRenderPassEncoderSetVertexBuffer(g_pass, 0, g_vbuf, 0, VBUF_SIZE);
    wgpuRenderPassEncoderSetIndexBuffer(g_pass, g_vbuf, WGPUIndexFormat_Uint32, 0, VBUF_SIZE);
}

/* ------------------------------------------------------------------ render targets */

static GSurf *gsurf(uint32_t id, uint32_t w, uint32_t h, int depth) {
    GSurf *g = obj_get(id);
    if (g) return g;
    g = calloc(1, sizeof *g);
    g->w = w ? w : 1; g->h = h ? h : 1; g->depth = depth;
    WGPUTextureDescriptor td = WGPU_TEXTURE_DESCRIPTOR_INIT;
    td.size = (WGPUExtent3D){ g->w, g->h, 1 };
    td.format = depth ? WGPUTextureFormat_Depth24PlusStencil8 : g_surf_fmt;
    td.usage = WGPUTextureUsage_RenderAttachment | WGPUTextureUsage_TextureBinding |
               (depth ? 0 : WGPUTextureUsage_CopySrc | WGPUTextureUsage_CopyDst);
    g->tex = wgpuDeviceCreateTexture(g_dev, &td);
    g->view = wgpuTextureCreateView(g->tex, NULL);
    obj_put(id, g);
    return g;
}

/* depth buffer for targets whose depth surface doesn't match their size (WebGPU needs equal sizes) */
static WGPUTexture g_scratch_tex;   /* the texture behind the view scratch_depth() returned last */
static WGPUTextureView scratch_depth(uint32_t w, uint32_t h) {
    static struct { uint32_t w, h; WGPUTexture t; WGPUTextureView v; } cache[8];
    for (int i = 0; i < 8; i++) if (cache[i].t && cache[i].w == w && cache[i].h == h) { g_scratch_tex = cache[i].t; return cache[i].v; }
    /* Repeated resizes can exhaust the cache. Never attach a differently sized view. */
    static unsigned next;
    unsigned i = next++ % 8;
    WGPUTextureDescriptor td = WGPU_TEXTURE_DESCRIPTOR_INIT;
    td.size = (WGPUExtent3D){ w, h, 1 };
    td.format = WGPUTextureFormat_Depth24PlusStencil8;
    td.usage = WGPUTextureUsage_RenderAttachment | WGPUTextureUsage_TextureBinding;
    g_scratch_tex = wgpuDeviceCreateTexture(g_dev, &td);
    WGPUTextureView view = wgpuTextureCreateView(g_scratch_tex, NULL);
    if (cache[i].t) {
        rts_forget(cache[i].t);
        release_view(cache[i].v);
        retire_texture(cache[i].t);
    }
    cache[i].w = w; cache[i].h = h;
    cache[i].t = g_scratch_tex;
    cache[i].v = view;
    return view;
}

static void exec_target(const CmdTarget *c) {
    begin_frame();  /* Resize before choosing the matching depth surface. */
    WGPUTextureView color, depth;
    GSurf *gs = NULL;
    WGPUTexture dtex = NULL;
    uint32_t w, h;
    if (c->color_id) { gs = gsurf(c->color_id, c->color_w, c->color_h, 0); color = gs->view; w = gs->w; h = gs->h; }
    else {
        color = g_bb_view; w = (uint32_t)g_surf_w; h = (uint32_t)g_surf_h;
        g_game_w = c->lw; g_game_h = c->lh;
    }
    if (!c->color_id && !c->depth_id) depth = g_depth_view;
    else if (c->depth_id) {
        GSurf *gd = gsurf(c->depth_id, c->depth_w, c->depth_h, 1);
        if (gd->w == w && gd->h == h) { depth = gd->view; dtex = gd->tex; }
        else { depth = scratch_depth(w, h); dtex = g_scratch_tex; }
    } else { depth = scratch_depth(w, h); dtex = g_scratch_tex; }
    if (color != (g_tgt_color ? g_tgt_color : g_bb_view) || depth != (g_tgt_depth ? g_tgt_depth : g_depth_view)) {
        end_pass();
        g_tgt_color = color; g_tgt_depth = depth;
    }
    g_tgt_w = w; g_tgt_h = h; g_tgt_lw = c->lw; g_tgt_lh = c->lh; g_tgt_gs = gs; g_tgt_dtex = dtex;
}

static void use_backbuffer(void) {
    if (g_tgt_color && g_tgt_color != g_bb_view) end_pass();
    g_tgt_color = g_tgt_depth = NULL;
    g_tgt_gs = NULL; g_tgt_dtex = NULL;
    g_tgt_w = (uint32_t)g_surf_w; g_tgt_h = (uint32_t)g_surf_h;
}

/* one BGRA8 pixel -> a Direct3D format; returns bytes written (0: unsupported) */
static uint32_t pack_pixel(uint32_t fmt, const uint8_t *bgra, uint8_t *o) {
    uint32_t b = bgra[0], g = bgra[1], r = bgra[2], a = bgra[3];
    switch (fmt) {
    case FMT_A8R8G8B8: case FMT_X8R8G8B8: memcpy(o, bgra, 4); if (fmt == FMT_X8R8G8B8) o[3] = 255; return 4;
    case FMT_R5G6B5: { uint16_t v = (uint16_t)((r >> 3) << 11 | (g >> 2) << 5 | b >> 3); memcpy(o, &v, 2); return 2; }
    case FMT_X1R5G5B5: case FMT_A1R5G5B5: {
        uint16_t v = (uint16_t)((a >= 128 ? 0x8000 : 0) | (r >> 3) << 10 | (g >> 3) << 5 | b >> 3); memcpy(o, &v, 2); return 2; }
    case FMT_A4R4G4B4: { uint16_t v = (uint16_t)((a >> 4) << 12 | (r >> 4) << 8 | (g >> 4) << 4 | b >> 4); memcpy(o, &v, 2); return 2; }
    default: return 0;
    }
}

/* mapped BGRA pixels -> guest memory in the surface's format (nearest scaling: the back buffer is scaled) */
static void store_pixels(const CmdReadback *c, const uint8_t *px, uint32_t gw, uint32_t gh, uint32_t stride) {
    uint8_t tmp[4];
    if (!pack_pixel(c->fmt, (const uint8_t[4]){ 0, 0, 0, 0 }, tmp)) {
        static int warned;
        if (!warned++) fprintf(stderr, "[wgpu] render target readback: format %x not supported\n", c->fmt);
        return;
    }
    for (uint32_t y = 0; y < c->h_; y++) {
        const uint8_t *row = px + (size_t)(y * gh / c->h_) * stride;
        uint8_t *o = HP(c->guest_mem + y * c->pitch);
        for (uint32_t x = 0; x < c->w; x++) o += pack_pixel(c->fmt, row + 4 * (x * gw / c->w), o);
    }
}

/* Starts copying a readback source into a mappable buffer; returns the buffer (or NULL: nothing to read). */
static WGPUBuffer start_readback(const CmdReadback *c, uint32_t *gw, uint32_t *gh, uint32_t *stride) {
    GSurf *gs = c->id ? obj_get(c->id) : NULL;
    if (c->id && (!gs || gs->depth || !gs->gpu_dirty)) return NULL;   /* CPU copy is current */
    WGPUTexture tex = c->id ? gs->tex : g_bb;
    *gw = c->id ? gs->w : (uint32_t)g_surf_w;
    *gh = c->id ? gs->h : (uint32_t)g_surf_h;
    *stride = (*gw * 4 + 255) & ~255u;
    submit();
    if (g_frame_open) begin_pass(0, 0, 1.f, 0);   /* keep drawing into the same target afterwards */
    WGPUBufferDescriptor bd = WGPU_BUFFER_DESCRIPTOR_INIT;
    bd.size = (uint64_t)*stride * *gh;
    bd.usage = WGPUBufferUsage_MapRead | WGPUBufferUsage_CopyDst;
    WGPUBuffer buf = wgpuDeviceCreateBuffer(g_dev, &bd);
    WGPUCommandEncoder enc = wgpuDeviceCreateCommandEncoder(g_dev, NULL);
    WGPUTexelCopyTextureInfo src = WGPU_TEXEL_COPY_TEXTURE_INFO_INIT;
    src.texture = tex;
    WGPUTexelCopyBufferInfo dst = WGPU_TEXEL_COPY_BUFFER_INFO_INIT;
    dst.buffer = buf; dst.layout.bytesPerRow = *stride; dst.layout.rowsPerImage = *gh;
    WGPUExtent3D ex = { *gw, *gh, 1 };
    wgpuCommandEncoderCopyTextureToBuffer(enc, &src, &dst, &ex);
    WGPUCommandBuffer cb = wgpuCommandEncoderFinish(enc, NULL);
    wgpuQueueSubmit(g_queue, 1, &cb);
    wgpuCommandBufferRelease(cb);
    wgpuCommandEncoderRelease(enc);
    if (gs) gs->gpu_dirty = 0;
    return buf;
}

static void finish_readback(const CmdReadback *c) {
    __atomic_store_n((volatile int *)(uintptr_t)c->done_ptr, 1, __ATOMIC_RELEASE);
}

/* ------------------------------------------------------------------ commands */

static void exec_upload_tex(const CmdUploadTex *c) {
    GTex *g = obj_get(c->id);
    static const WGPUTextureFormat formats[4] = { WGPUTextureFormat_RGBA8Unorm, WGPUTextureFormat_BC1RGBAUnorm,
                                                  WGPUTextureFormat_BC2RGBAUnorm, WGPUTextureFormat_BC3RGBAUnorm };
    uint32_t bs = c->fmt == TEXFMT_BC1 ? 8 : 16;
    if (g && (g->w != c->w[0] || g->h != c->h_[0] || g->levels != c->levels || g->fmt != c->fmt)) {
        release_view(g->view); retire_texture(g->tex); g_gpu_tex_bytes -= g->bytes; free(g); obj_del(c->id); g = NULL;
    }
    if (!g) {
        g = calloc(1, sizeof *g);
        WGPUTextureDescriptor td = WGPU_TEXTURE_DESCRIPTOR_INIT;
        td.size = (WGPUExtent3D){ c->w[0], c->h_[0], 1 };
        td.format = formats[c->fmt & 3];
        td.usage = WGPUTextureUsage_TextureBinding | WGPUTextureUsage_CopyDst;
        td.mipLevelCount = c->levels;
        g->tex = wgpuDeviceCreateTexture(g_dev, &td);
        g->view = wgpuTextureCreateView(g->tex, NULL);
        g->w = c->w[0]; g->h = c->h_[0]; g->levels = c->levels; g->fmt = c->fmt;
        for (uint32_t l = 0; l < c->levels; l++)
            g->bytes += c->fmt ? (size_t)((c->w[l] + 3) / 4) * ((c->h_[l] + 3) / 4) * bs : (size_t)c->w[l] * c->h_[l] * 4;
        g_gpu_tex_bytes += g->bytes;
        obj_put(c->id, g);
    } else if (g->used_in_batch == g_batch) {
        /* already drawn with in the current batch: flush that work first, so the earlier draws see
           the old contents (Direct3D semantics) */
        submit();
        if (g_frame_open) begin_pass(0, 0, 1.f, 0);
    }
    const uint8_t *px = (const uint8_t *)(c + 1);
    for (uint32_t l = 0; l < c->levels; l++) {
        WGPUTexelCopyTextureInfo dst = WGPU_TEXEL_COPY_TEXTURE_INFO_INIT;
        dst.texture = g->tex; dst.mipLevel = l;
        WGPUTexelCopyBufferLayout lay = WGPU_TEXEL_COPY_BUFFER_LAYOUT_INIT;
        WGPUExtent3D ex = { c->w[l], c->h_[l], 1 };
        size_t n;
        if (c->fmt) {   /* whole blocks: small mips are copied at their rounded-up (physical) size */
            uint32_t bw = (c->w[l] + 3) / 4, bh = (c->h_[l] + 3) / 4;
            lay.bytesPerRow = bw * bs; lay.rowsPerImage = bh;
            ex = (WGPUExtent3D){ bw * 4, bh * 4, 1 };
            n = (size_t)bw * bh * bs;
        } else {
            lay.bytesPerRow = c->w[l] * 4; lay.rowsPerImage = c->h_[l];
            n = (size_t)c->w[l] * c->h_[l] * 4;
        }
        wgpuQueueWriteTexture(g_queue, &dst, px, n, &lay, &ex);
        px += n;
    }
}

static void exec_destroy(uint32_t id, int surface) {
    void *p = obj_get(id);
    if (!p) return;
    if (surface) {
        GSurf *g = p;
        if (g->view == g_tgt_color || g->view == g_tgt_depth) use_backbuffer();
        rts_forget(g->tex);
        release_view(g->view); retire_texture(g->tex);
    } else {
        GTex *g = p;
        release_view(g->view); retire_texture(g->tex);
        g_gpu_tex_bytes -= g->bytes;
    }
    free(p);
    obj_del(id);
}

static void exec_upload_surf(const CmdUploadSurf *c) {
    GSurf *gs = gsurf(c->id, c->w, c->h_, 0);
    uint8_t *px = malloc((size_t)gs->w * gs->h * 4);
    memcpy(px, c + 1, (size_t)gs->w * gs->h * 4);
    if (g_surf_fmt == WGPUTextureFormat_BGRA8Unorm)
        for (size_t k = 0; k < (size_t)gs->w * gs->h; k++) { uint8_t t = px[4 * k]; px[4 * k] = px[4 * k + 2]; px[4 * k + 2] = t; }
    submit();   /* keep ordering with draws already recorded */
    if (g_frame_open) begin_pass(0, 0, 1.f, 0);
    WGPUTexelCopyTextureInfo dst = WGPU_TEXEL_COPY_TEXTURE_INFO_INIT;
    dst.texture = gs->tex;
    WGPUTexelCopyBufferLayout lay = WGPU_TEXEL_COPY_BUFFER_LAYOUT_INIT;
    lay.bytesPerRow = gs->w * 4; lay.rowsPerImage = gs->h;
    WGPUExtent3D ex = { gs->w, gs->h, 1 };
    wgpuQueueWriteTexture(g_queue, &dst, px, (size_t)gs->w * gs->h * 4, &lay, &ex);
    free(px);
    gs->gpu_dirty = 0;
}

static void exec_clear(const CmdClear *c) {
    begin_frame();
    begin_pass(c->flags, c->color, c->z, c->stencil);
    if (g_tgt_gs) g_tgt_gs->gpu_dirty = 1;
}

static void exec_draw(const CmdDraw *c) {
    begin_frame();
    /* Expand the main camera only. Mirrors, garage previews and 2D gauges keep their layout. */
    int camera = !g_tgt_gs && c->u.flags[0] != 1 && !c->vp[0] && !c->vp[1] &&
                 c->vp[2] == g_tgt_lw && c->vp[3] == g_tgt_lh;
#ifdef __EMSCRIPTEN__
    if (camera && c->key.zen) g_scene_draws++;
    else if (c->key.zen && c->u.flags[0] != 1) g_preview_draws++;
#endif
    if (!g_pass) begin_pass(0, 0, 1.f, 0);
    uint32_t n = c->nverts, vertex_bytes = n * (uint32_t)sizeof(CVert);
    uint32_t bytes = vertex_bytes + 4 * c->nindices;
    if (bytes > VBUF_SIZE) { fprintf(stderr, "[wgpu] draw exceeds vertex buffer (%u bytes)\n", bytes); return; }
    /* Align the next mesh to a whole vertex so baseVertex addresses it exactly. */
    uint32_t stride = sizeof(CVert);
    uint32_t padded = (bytes + stride - 1) / stride * stride;
    if (g_vpos + padded > VBUF_SIZE || g_upos + USTRIDE > UBUF_SIZE) { submit(); begin_pass(0, 0, 1.f, 0); }
    assert(g_vpos % stride == 0 && g_vpos + padded <= VBUF_SIZE);

    PsProgram *ps = c->key.ps ? ps_program(c->key.ps) : NULL;
    WGPUTextureView views[4];
    for (int s = 0; s < 4; s++) {
        views[s] = ps ? g_black.view : g_white.view;
        if (c->slot_kind[s] == TS_TEX) {
            GTex *g = obj_get(c->slot_id[s]);
            if (g) { g->used_in_batch = g_batch; views[s] = g->view; }
        } else if (c->slot_kind[s] == TS_RTSURF) {
            GSurf *gs = obj_get(c->slot_id[s]);
            /* a render-target texture is never sampled while it is being drawn into */
            views[s] = gs && !gs->depth && gs->view != g_tgt_color ? gs->view : g_black.view;
        }
    }
    Uniforms scaled;
    const Uniforms *u = &c->u;
    if (g_fill && camera) {
        scaled = *u;
        scaled.misc[1] = (float)g_ui_w / g_surf_w;
        scaled.misc[2] = (float)g_ui_h / g_surf_h;
        u = &scaled;
    }
#ifdef __EMSCRIPTEN__
    if (g_vertices) {
        memcpy(g_vertices + g_vpos, c + 1, bytes);
        memcpy(g_uniforms + g_upos, u, sizeof *u);
    } else
#endif
    {
        wgpuQueueWriteBuffer(g_queue, g_vbuf, g_vpos, c + 1, bytes);
        wgpuQueueWriteBuffer(g_queue, g_ubuf, g_upos, u, sizeof *u);
    }

    WGPUBindGroupEntry te[8];
    for (int i = 0; i < 4; i++) {
        te[2 * i] = (WGPUBindGroupEntry)WGPU_BIND_GROUP_ENTRY_INIT;
        te[2 * i].binding = (uint32_t)(2 * i); te[2 * i].textureView = views[i];
        te[2 * i + 1] = (WGPUBindGroupEntry)WGPU_BIND_GROUP_ENTRY_INIT;
        te[2 * i + 1].binding = (uint32_t)(2 * i + 1); te[2 * i + 1].sampler = sampler_for(c->samp_key[i]);
    }
    WGPUBindGroup bg = NULL;
    uint32_t hsh = bg_hash(views, c->samp_key);
    BgEntry *victim = NULL;
    for (int p = 0; p < BG_PROBES && !bg; p++) {
        BgEntry *e = &g_bgc[(hsh + (uint32_t)p) % BG_CACHE];
        if (e->bg && !memcmp(e->v, views, sizeof e->v) && !memcmp(e->s, c->samp_key, sizeof e->s)) { bg = e->bg; e->stamp = ++g_bg_stamp; }
        else if (!victim || !e->bg || (victim->bg && e->stamp < victim->stamp)) victim = e;
    }
    if (!bg) {
        WGPUBindGroupDescriptor bgd = WGPU_BIND_GROUP_DESCRIPTOR_INIT;
        bgd.layout = g_bgl_t; bgd.entryCount = 8; bgd.entries = te;
        bg = wgpuDeviceCreateBindGroup(g_dev, &bgd);
        g_gpu_bind_groups_made++;
        if (victim->bg) wgpuBindGroupRelease(victim->bg);
        memcpy(victim->v, views, sizeof victim->v);
        memcpy(victim->s, c->samp_key, sizeof victim->s);
        victim->bg = bg;
        victim->stamp = ++g_bg_stamp;
    }

    PKey k = c->key;
    if (!ps) k.ps = 0;
    WGPURenderPipeline p = pipeline_for(&k);

    float vx, vy, vw, vh;
    if (c->full_viewport) { vx = vy = 0; vw = (float)g_tgt_w; vh = (float)g_tgt_h; }
    else {
        float sx = (float)g_tgt_w / (float)g_tgt_lw, sy = (float)g_tgt_h / (float)g_tgt_lh;
        vx = c->vp[0] * sx; vy = c->vp[1] * sy; vw = c->vp[2] * sx; vh = c->vp[3] * sy;
        if (vx + vw > g_tgt_w) vw = g_tgt_w - vx;
        if (vy + vh > g_tgt_h) vh = g_tgt_h - vy;
    }
    if (g_fill && !g_tgt_gs && !camera) {
        float sx = (float)g_ui_w / g_surf_w, sy = (float)g_ui_h / g_surf_h;
        vx = (g_surf_w - g_ui_w) / 2 + vx * sx; vw *= sx;
        vy = (g_surf_h - g_ui_h) / 2 + vy * sy; vh *= sy;
    }
    if (vw <= 0 || vh <= 0) return;
    float viewport[] = { vx, vy, vw, vh, c->minz, c->maxz };
    if (!g_bound_pipeline || memcmp(g_viewport, viewport, sizeof viewport)) {
        wgpuRenderPassEncoderSetViewport(g_pass, vx, vy, vw, vh, c->minz, c->maxz);
        memcpy(g_viewport, viewport, sizeof viewport);
    }
    if (p != g_bound_pipeline) {
        wgpuRenderPassEncoderSetPipeline(g_pass, p);
        g_bound_pipeline = p;
    }
    if (g_vehicle_ref != c->vehicle) {
        wgpuRenderPassEncoderSetStencilReference(g_pass, c->vehicle);
        g_vehicle_ref = c->vehicle;
    }
    uint32_t off = g_upos;
    wgpuRenderPassEncoderSetBindGroup(g_pass, 0, g_bg_u, 1, &off);
    wgpuRenderPassEncoderSetBindGroup(g_pass, 1, bg, 0, NULL);   /* owned by the cache */
    uint32_t first = g_vpos / stride;
    if (c->nindices)
        wgpuRenderPassEncoderDrawIndexed(g_pass, c->nindices, 1, (g_vpos + vertex_bytes) / 4, first, 0);
    else wgpuRenderPassEncoderDraw(g_pass, n, 1, first, 0);
    if (g_tgt_gs) g_tgt_gs->gpu_dirty = 1;
    g_vpos += padded;
    g_upos += USTRIDE;
#ifndef __EMSCRIPTEN__
    if (c->capture_index >= 0) {
        /* frame capture: the back buffer after every draw, as /tmp/rc_cap/NNNN.png */
        mkdir("/tmp/rc_cap", 0755);
        char path[64];
        snprintf(path, sizeof path, "/tmp/rc_cap/%04d.png", c->capture_index);
        submit();
        capture_png(path);
        begin_pass(0, 0, 1.f, 0);
    }
#endif
}

/* ------------------------------------------------------------------ present */

#ifndef __EMSCRIPTEN__
static void pace_60hz(void) {
    static double next;
    double now = host_seconds();
    if (next == 0 || now - next > 0.1) next = now;
    next += 1.0 / 60.0;
    if (next > now) usleep((useconds_t)((next - now) * 1e6));
}
#endif

/* CMD_SHADOW: shade the completed 3D scene, before any HUD. */
static void exec_shadow(const CmdShadow *c) {
    if (!g_rts_pipe || !g_rts_bgl || (g_tgt_color && g_tgt_color != g_bb_view)) return;
    /* the scene's depth: whatever depth texture the back buffer is being drawn with */
    WGPUTexture depth = g_tgt_dtex ? g_tgt_dtex : g_depth;
    if (depth != g_rts_depth || !g_rts_bg) rts_bind(depth);
    end_pass();
    if (!g_enc) g_enc = wgpuDeviceCreateCommandEncoder(g_dev, NULL);
    /* the toward-the-sun direction in view space (Direct3D row vectors: v' = v * M). Without a light from the game: a fixed high sun. */
    const float *V = c->view;
    float L[3] = { -0.45f, 0.80f, -0.40f };
    if (c->light[3] != 0.f) { L[0] = -c->light[0]; L[1] = -c->light[1]; L[2] = -c->light[2]; }
    float lv[3] = { L[0] * V[0] + L[1] * V[4] + L[2] * V[8], L[0] * V[1] + L[1] * V[5] + L[2] * V[9], L[0] * V[2] + L[1] * V[6] + L[2] * V[10] };
    float len = sqrtf(lv[0] * lv[0] + lv[1] * lv[1] + lv[2] * lv[2]);
    if (len < 1e-6f) return;
    float proj[16];
    memcpy(proj, c->proj, sizeof proj);
    proj[0] *= (float)g_ui_w / g_surf_w;
    proj[5] *= (float)g_ui_h / g_surf_h;
    SceneUniforms u = { proj[0], proj[5], proj[10], proj[14],
                    lv[0] / len, lv[1] / len, lv[2] / len, g_rts_strength,
                    g_rts_dist, g_rts_thick, c->shadows ? g_rts_steps : 0.f, (float)c->realism,
                    V[4], V[5], V[6], c->nindices ? c->focus : 0.f };
    if (c->realism && g_motion > 0) {
        u[28] = g_motion * camera_motion(&g_camera, V, proj, host_seconds(), u+16);
        g_have_camera = 1;
    }
    u[29] = g_ao;
    wgpuQueueWriteBuffer(g_queue, g_rts_ubuf, 0, u, sizeof u);
    if (c->nindices) car_depth(c);
    WGPUTexelCopyTextureInfo src = WGPU_TEXEL_COPY_TEXTURE_INFO_INIT, dst = WGPU_TEXEL_COPY_TEXTURE_INFO_INIT;
    src.texture = g_bb; dst.texture = g_rts_tmp;
    WGPUExtent3D ex = { (uint32_t)g_surf_w, (uint32_t)g_surf_h, 1 };
    wgpuCommandEncoderCopyTextureToTexture(g_enc, &src, &dst, &ex);
    WGPURenderPassColorAttachment ca = WGPU_RENDER_PASS_COLOR_ATTACHMENT_INIT;
    ca.view = g_bb_view; ca.loadOp = WGPULoadOp_Load; ca.storeOp = WGPUStoreOp_Store;
    WGPURenderPassDescriptor rp = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
    rp.colorAttachmentCount = 1; rp.colorAttachments = &ca;
    WGPURenderPassEncoder pe = wgpuCommandEncoderBeginRenderPass(g_enc, &rp);
    wgpuRenderPassEncoderSetPipeline(pe, g_rts_pipe);
    wgpuRenderPassEncoderSetBindGroup(pe, 0, g_rts_bg, 0, NULL);
    wgpuRenderPassEncoderDraw(pe, 3, 1, 0, 0);
    wgpuRenderPassEncoderEnd(pe);
    wgpuRenderPassEncoderRelease(pe);
}

static void present_surface(int midpoint);

static void exec_present(const CmdPresent *c) {
    if (!g_have_camera) g_camera.time = 0;   /* menu or effects switched off */
    g_have_camera = 0;
    begin_frame();
    use_backbuffer();
    if (!g_pass && !g_enc) begin_pass(1, 0, 1.f, 0);   /* nothing drawn: present black */
    submit();
#ifndef __EMSCRIPTEN__
    if (c->screenshot) { char path[256]; snprintf(path, sizeof path, "/tmp/rc_frame_%u.png", c->frame); capture_png(path); }
#else
    (void)c;
    g_last_scene = g_scene_draws >= 50;
    g_last_preview = !g_last_scene && g_preview_draws >= 50;
    g_preview_draws = 0;
    g_scene_draws = 0;
    if (!g_last_scene) g_midpoint = 0;
#endif
    g_frame_open = 0;
    present_surface(g_midpoint);
}

static void present_surface(int midpoint) {
    /* copy the back buffer to the window */
    WGPUSurfaceTexture cur = WGPU_SURFACE_TEXTURE_INIT;
    wgpuSurfaceGetCurrentTexture(g_surface, &cur);
    if (cur.status == WGPUSurfaceGetCurrentTextureStatus_SuccessOptimal ||
        cur.status == WGPUSurfaceGetCurrentTextureStatus_SuccessSuboptimal) {
        WGPUCommandEncoder enc = wgpuDeviceCreateCommandEncoder(g_dev, NULL);
        if (g_post_pipe && g_post_bg) {   /* FXAA + sharpen, letterboxed by the viewport */
            WGPUTextureView v = wgpuTextureCreateView(cur.texture, NULL);
            WGPURenderPassColorAttachment ca = WGPU_RENDER_PASS_COLOR_ATTACHMENT_INIT;
            ca.view = v; ca.loadOp = WGPULoadOp_Clear; ca.storeOp = WGPUStoreOp_Store;
            ca.clearValue = (WGPUColor){ 0, 0, 0, 1 };
            WGPURenderPassDescriptor rp = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
            rp.colorAttachmentCount = 1; rp.colorAttachments = &ca;
            WGPURenderPassEncoder pe = wgpuCommandEncoderBeginRenderPass(enc, &rp);
            wgpuRenderPassEncoderSetPipeline(pe, g_post_pipe);
            wgpuRenderPassEncoderSetBindGroup(pe, 0, g_post_bg, 0, NULL);
            wgpuRenderPassEncoderSetViewport(pe, (float)((g_win_w - g_surf_w) / 2), (float)((g_win_h - g_surf_h) / 2),
                                             (float)g_surf_w, (float)g_surf_h, 0.f, 1.f);
            wgpuRenderPassEncoderDraw(pe, 3, 1, 0, midpoint);
            wgpuRenderPassEncoderEnd(pe);
            wgpuRenderPassEncoderRelease(pe);
            wgpuTextureViewRelease(v);
        } else {
        if (g_win_w != g_surf_w || g_win_h != g_surf_h) {   /* black bars around the picture */
            WGPUTextureView v = wgpuTextureCreateView(cur.texture, NULL);
            WGPURenderPassColorAttachment ca = WGPU_RENDER_PASS_COLOR_ATTACHMENT_INIT;
            ca.view = v; ca.loadOp = WGPULoadOp_Clear; ca.storeOp = WGPUStoreOp_Store;
            ca.clearValue = (WGPUColor){ 0, 0, 0, 1 };
            WGPURenderPassDescriptor rp = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
            rp.colorAttachmentCount = 1; rp.colorAttachments = &ca;
            WGPURenderPassEncoder pe = wgpuCommandEncoderBeginRenderPass(enc, &rp);
            wgpuRenderPassEncoderEnd(pe);
            wgpuRenderPassEncoderRelease(pe);
            wgpuTextureViewRelease(v);
        }
        WGPUTexelCopyTextureInfo src = WGPU_TEXEL_COPY_TEXTURE_INFO_INIT, dst = WGPU_TEXEL_COPY_TEXTURE_INFO_INIT;
        src.texture = g_bb;
        dst.texture = cur.texture;
        dst.origin = (WGPUOrigin3D){ (uint32_t)(g_win_w - g_surf_w) / 2, (uint32_t)(g_win_h - g_surf_h) / 2, 0 };
        WGPUExtent3D ex = { (uint32_t)g_surf_w, (uint32_t)g_surf_h, 1 };
        wgpuCommandEncoderCopyTextureToTexture(enc, &src, &dst, &ex);
        }
        WGPUCommandBuffer cb = wgpuCommandEncoderFinish(enc, NULL);
        wgpuQueueSubmit(g_queue, 1, &cb);
        wgpuCommandBufferRelease(cb);
        wgpuCommandEncoderRelease(enc);
#ifndef __EMSCRIPTEN__
        wgpuSurfacePresent(g_surface);   /* FIFO: waits for vsync */
        wgpuTextureRelease(cur.texture);
        /* RC_PACE60: fixed 60 Hz even on fast displays, so scripted input (RC_INPUT) is repeatable */
        static int pace = -1;
        if (pace < 0) pace = getenv("RC_PACE60") != NULL;
        if (pace) pace_60hz();
#else
        wgpuTextureRelease(cur.texture);   /* the browser presents the canvas when this task ends */
#endif
    } else {
        if (cur.texture) wgpuTextureRelease(cur.texture);
#ifndef __EMSCRIPTEN__
        if (cur.status != (WGPUSurfaceGetCurrentTextureStatus)0x00030001) configure_surface();  /* not just occluded */
        pace_60hz();
#endif
    }
}

/* ------------------------------------------------------------------ native: commands run immediately */

#ifndef __EMSCRIPTEN__
void gpu_exec(const CmdHdr *h) {
    switch (h->type) {
    case CMD_TARGET: exec_target((const CmdTarget *)h); break;
    case CMD_CLEAR: exec_clear((const CmdClear *)h); break;
    case CMD_DRAW: exec_draw((const CmdDraw *)h); break;
    case CMD_UPLOAD_TEX: exec_upload_tex((const CmdUploadTex *)h); break;
    case CMD_DESTROY_TEX: exec_destroy(((const CmdDestroy *)h)->id, 0); break;
    case CMD_UPLOAD_SURF: exec_upload_surf((const CmdUploadSurf *)h); break;
    case CMD_DESTROY_SURF: exec_destroy(((const CmdDestroy *)h)->id, 1); break;
    case CMD_PRESENT: exec_present((const CmdPresent *)h); break;
    case CMD_SHADOW: exec_shadow((const CmdShadow *)h); break;
    case CMD_READBACK: {
        const CmdReadback *c = (const CmdReadback *)h;
        uint32_t gw, gh, stride;
        WGPUBuffer buf = start_readback(c, &gw, &gh, &stride);
        if (buf) {
            WGPUBufferMapCallbackInfo mci = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
            mci.mode = WGPUCallbackMode_AllowProcessEvents;
            mci.callback = on_mapped;
            g_map_done = 0;
            wgpuBufferMapAsync(buf, WGPUMapMode_Read, 0, (uint64_t)stride * gh, mci);
            while (!g_map_done) wgpuInstanceProcessEvents(g_inst);
            store_pixels(c, wgpuBufferGetConstMappedRange(buf, 0, (uint64_t)stride * gh), gw, gh, stride);
            wgpuBufferUnmap(buf);
            wgpuBufferDestroy(buf);   /* free the staging memory now, not at garbage collection */
            wgpuBufferRelease(buf);
        }
        finish_readback(c);
        break;
    }
    }
}
#endif

/* ------------------------------------------------------------------ browser: queued commands */

#ifdef __EMSCRIPTEN__
#include <pthread.h>

typedef struct Chunk { uint8_t *buf; size_t len, off; int ends_frame; struct Chunk *next; } Chunk;
static pthread_mutex_t g_q_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_q_space = PTHREAD_COND_INITIALIZER;
static Chunk *g_q_head, *g_q_tail;
static int g_q_frames, g_ready;
static WGPUBuffer g_rb_buf;
static CmdReadback g_rb_cmd;
static uint32_t g_rb_gw, g_rb_gh, g_rb_stride;
static int g_rb_pending;

/* game thread: hand over a finished chunk of commands (takes ownership of buf) */
void web_queue_chunk(uint8_t *buf, size_t len, int ends_frame) {
    Chunk *ch = calloc(1, sizeof *ch);
    ch->buf = buf; ch->len = len; ch->ends_frame = ends_frame;
    pthread_mutex_lock(&g_q_lock);
    if (g_q_tail) g_q_tail->next = ch; else g_q_head = ch;
    g_q_tail = ch;
    if (ends_frame) g_q_frames++;
    pthread_mutex_unlock(&g_q_lock);
}
void web_wait_frame_slot(int depth) {
    pthread_mutex_lock(&g_q_lock);
    while (g_q_frames >= depth) pthread_cond_wait(&g_q_space, &g_q_lock);
    pthread_mutex_unlock(&g_q_lock);
}
int web_gpu_ready(void) { return __atomic_load_n(&g_ready, __ATOMIC_ACQUIRE); }

static void on_rb_mapped(WGPUMapAsyncStatus st, WGPUStringView msg, void *u1, void *u2) {
    (void)msg; (void)u1; (void)u2;
    uint64_t size = (uint64_t)g_rb_stride * g_rb_gh;
    if (st == WGPUMapAsyncStatus_Success)
        store_pixels(&g_rb_cmd, wgpuBufferGetConstMappedRange(g_rb_buf, 0, size), g_rb_gw, g_rb_gh, g_rb_stride);
    wgpuBufferUnmap(g_rb_buf);
    wgpuBufferDestroy(g_rb_buf);
    wgpuBufferRelease(g_rb_buf);
    finish_readback(&g_rb_cmd);
    g_rb_pending = 0;
}

/* runs a chunk from where it stopped; returns 1 when it paused for a readback */
static int run_chunk(Chunk *ch) {
    while (ch->off < ch->len) {
        const CmdHdr *h = (const CmdHdr *)(ch->buf + ch->off);
        ch->off += h->size;
        switch (h->type) {
        case CMD_TARGET: exec_target((const CmdTarget *)h); break;
        case CMD_CLEAR: exec_clear((const CmdClear *)h); break;
        case CMD_DRAW: exec_draw((const CmdDraw *)h); break;
        case CMD_UPLOAD_TEX: exec_upload_tex((const CmdUploadTex *)h); break;
        case CMD_DESTROY_TEX: exec_destroy(((const CmdDestroy *)h)->id, 0); break;
        case CMD_UPLOAD_SURF: exec_upload_surf((const CmdUploadSurf *)h); break;
        case CMD_DESTROY_SURF: exec_destroy(((const CmdDestroy *)h)->id, 1); break;
        case CMD_PRESENT: exec_present((const CmdPresent *)h); break;
        case CMD_SHADOW: exec_shadow((const CmdShadow *)h); break;
        case CMD_READBACK: {
            const CmdReadback *c = (const CmdReadback *)h;
            WGPUBuffer buf = start_readback(c, &g_rb_gw, &g_rb_gh, &g_rb_stride);
            if (!buf) { finish_readback(c); break; }
            g_rb_cmd = *c;
            g_rb_buf = buf;
            g_rb_pending = 1;
            WGPUBufferMapCallbackInfo mci = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
            mci.mode = WGPUCallbackMode_AllowSpontaneous;
            mci.callback = on_rb_mapped;
            wgpuBufferMapAsync(buf, WGPUMapMode_Read, 0, (uint64_t)g_rb_stride * g_rb_gh, mci);
            return 1;
        }
        }
    }
    return 0;
}

/* Only count real game frames for lockstep. Timer pumps have no display timestamp. */
EMSCRIPTEN_KEEPALIVE int rc_gpu_pump(int allow_present, double now) {
    int presented = 0;
    if (!g_ready) return 0;
    while (!g_rb_pending) {
        pthread_mutex_lock(&g_q_lock);
        Chunk *ch = g_q_head;
        /* Start simulating the next frame on the display tick, while this one is encoded.
           A chunk resumed after a readback has already released its slot. */
        if (ch && ch->ends_frame && allow_present && !ch->off) {
            assert(g_q_frames > 0);
            g_q_frames--;
            pthread_cond_signal(&g_q_space);
        }
        pthread_mutex_unlock(&g_q_lock);
        if (!ch || (ch->ends_frame && !allow_present)) break;
        if (ch->ends_frame) {
            g_midpoint = g_history && frame_midpoint(&g_pacing, now, 1) && g_last_scene && !g_frame_open;
        } else g_midpoint = 0;  /* a readback may overwrite the back buffer */
        if (run_chunk(ch)) break;   /* readback in flight: resume when it is mapped */
        pthread_mutex_lock(&g_q_lock);
        g_q_head = ch->next;
        if (!g_q_head) g_q_tail = NULL;
        pthread_mutex_unlock(&g_q_lock);
        if (ch->ends_frame) { presented++; allow_present = 0; }
        free(ch->buf);
        free(ch);
    }
    if (!presented && now > 0 && g_history) {
        frame_midpoint(&g_pacing, now, 0);
        if (g_midpoint && !g_frame_open) present_surface(0);
        g_midpoint = 0;
    }
    return presented;
}

EMSCRIPTEN_KEEPALIVE void rc_set_canvas_size(int w, int h, int fill) {
    g_window_w = w; g_window_h = h; g_window_fill = fill;
}
EMSCRIPTEN_KEEPALIVE int rc_track_view(void) { return g_last_scene; }
EMSCRIPTEN_KEEPALIVE int rc_preview_view(void) { return g_last_preview; }
EMSCRIPTEN_KEEPALIVE uint32_t rc_game_width(void) { return g_game_w; }
EMSCRIPTEN_KEEPALIVE uint32_t rc_game_height(void) { return g_game_h; }

static void on_web_device(WGPURequestDeviceStatus st, WGPUDevice d, WGPUStringView msg, void *u1, void *u2) {
    (void)u1; (void)u2;
    if (st != WGPURequestDeviceStatus_Success) { fprintf(stderr, "[wgpu] device: %.*s\n", (int)msg.length, msg.data); return; }
    g_dev = d;
    g_queue = wgpuDeviceGetQueue(g_dev);
    create_resources();
    __atomic_store_n(&g_ready, 1, __ATOMIC_RELEASE);
}

static void request_web_adapter(int attempt);
static void on_web_adapter(WGPURequestAdapterStatus st, WGPUAdapter a, WGPUStringView msg, void *u1, void *u2) {
    (void)u2;
    int attempt = (int)(intptr_t)u1;
    if (st != WGPURequestAdapterStatus_Success) {
        fprintf(stderr, "[wgpu] adapter (attempt %d): %.*s\n", attempt, (int)msg.length, msg.data);
        if (attempt < 2) request_web_adapter(attempt + 1);   /* default preference, then the software fallback */
        return;
    }
    if (attempt == 2) fprintf(stderr, "[wgpu] using the browser's software (fallback) adapter: expect it to be slow\n");
    g_adapter = a;
    WGPUDeviceDescriptor dd = WGPU_DEVICE_DESCRIPTOR_INIT;
    dd.uncapturedErrorCallbackInfo.callback = on_error;
    static const WGPUFeatureName bc = WGPUFeatureName_TextureCompressionBC;
    g_gpu_bc = wgpuAdapterHasFeature(g_adapter, bc) && !getenv("RC_NO_BC");   /* DXT textures stay compressed */
    if (g_gpu_bc) { dd.requiredFeatureCount = 1; dd.requiredFeatures = &bc; }
    fprintf(stderr, "[wgpu] BC texture compression: %s\n", g_gpu_bc ? "yes" : "no (DXT textures are converted to RGBA8)");
    WGPURequestDeviceCallbackInfo dci = WGPU_REQUEST_DEVICE_CALLBACK_INFO_INIT;
    dci.mode = WGPUCallbackMode_AllowSpontaneous;
    dci.callback = on_web_device;
    wgpuAdapterRequestDevice(g_adapter, &dd, dci);
}

/* page thread: create the device for <canvas id="canvas"> (asynchronous; the game waits for it) */
EMSCRIPTEN_KEEPALIVE void rc_gpu_init(int w, int h) {
    g_window_w = w; g_window_h = h;
    g_inst = wgpuCreateInstance(NULL);
    WGPUEmscriptenSurfaceSourceCanvasHTMLSelector cs = WGPU_EMSCRIPTEN_SURFACE_SOURCE_CANVAS_HTML_SELECTOR_INIT;
    cs.selector = sv("#canvas");
    WGPUSurfaceDescriptor sd = WGPU_SURFACE_DESCRIPTOR_INIT;
    sd.nextInChain = &cs.chain;
    g_surface = wgpuInstanceCreateSurface(g_inst, &sd);
    request_web_adapter(0);
}
/* attempt 0: high-performance GPU; 1: any GPU; 2: the browser's software fallback adapter, if it has one */
static void request_web_adapter(int attempt) {
    WGPURequestAdapterOptions ao = WGPU_REQUEST_ADAPTER_OPTIONS_INIT;
    if (attempt == 0) ao.powerPreference = WGPUPowerPreference_HighPerformance;
    if (attempt == 2) ao.forceFallbackAdapter = 1;
    WGPURequestAdapterCallbackInfo aci = WGPU_REQUEST_ADAPTER_CALLBACK_INFO_INIT;
    aci.mode = WGPUCallbackMode_AllowSpontaneous;
    aci.callback = on_web_adapter;
    aci.userdata1 = (void *)(intptr_t)attempt;
    wgpuInstanceRequestAdapter(g_inst, &ao, aci);
}
#endif
