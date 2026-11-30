// Synthetic Civilization: sigils and rules shared by the civ_* glyphs.
// Every constant and rule here is mirrored in src/civ.rs — change both together.
#extension GL_KHR_shader_subgroup_basic : require
#extension GL_KHR_shader_subgroup_arithmetic : require

layout(constant_id = 0) const uint N = 4096u;        // agents (a multiple of 256, at most 65536)
layout(constant_id = 1) const uint WORKLOAD = 0u;
layout(constant_id = 2) const uint K = 4u;           // requests per agent per tick
layout(constant_id = 3) const uint WIRE = 0u;        // 0 packets, 1 JSON
layout(constant_id = 4) const uint HOST_PERMILLE = 0u;

#define WL_SYNTH 0u
#define WL_MESSAGES 1u
#define WL_MEMORY 2u
#define WL_NPC 3u

#define SP_NONE 0u
#define SP_OBSERVE 1u
#define SP_REMEMBER 2u
#define SP_PLAN 3u
#define SP_MESSAGE 4u
#define SP_STORE 5u
#define SP_FEEL 6u
#define SP_DECIDE 7u
#define SP_ACT 8u
#define SP_HOST_BASE 100u

#define NOT_FOUND 0xFFFFFFFFu
#define SEED 0x5EED1E55u
#define MEM_PER_AGENT 32u
#define SLOT_WORDS 24u        // JSON slot: 96 bytes
#define HOST_CAP 8192u        // host calls per batch
#define HOST_REPLY_WORDS 128u
#define SCAN 256u

layout(push_constant) uniform Push { uint slot_begin; uint slot_count; uint tick_off; uint parity; uint mode; } pc;

// Same byte layout as the Rust `Agent` (16 bytes).
struct Agent { uint id; uint energy_loc; uint target_pad; uint memory_slot; };

layout(std430, set = 0, binding = 0) buffer Ctl {
    uint base_tick; uint errors; uint requests; uint routed;
    uint received; uint reads; uint writes; uint host_total;
} ctl;
layout(std430, set = 0, binding = 1) buffer Agents { Agent agents[]; };
layout(std430, set = 0, binding = 2) buffer Minds { uvec4 minds[]; };     // hash, received, host_acc, last action
layout(std430, set = 0, binding = 3) buffer Memories { uint memories[]; };
layout(std430, set = 0, binding = 4) buffer Requests { uint req[]; };
layout(std430, set = 0, binding = 5) buffer Replies { uint rep[]; };
layout(std430, set = 0, binding = 6) buffer Records { uvec4 recs[]; };    // spell, agent, a, b
layout(std430, set = 0, binding = 7) buffer Results { uvec2 results[]; };
layout(std430, set = 0, binding = 8) buffer Occupancy { uint occ[]; };    // 256 x 256 cells
// count[N], cursor[N], local offset[N], group total[256], group base[256]
layout(std430, set = 0, binding = 9) buffer InboxIndex { uint ix[]; };
layout(std430, set = 0, binding = 10) buffer Inbox { uvec2 inbox[]; };    // sender, body
// queued[2], answered[2], overflow, pad[3], then 2 regions of HOST_CAP (tick, slot, agent, spell)
layout(std430, set = 0, binding = 11) buffer HostQueue { uint hq[]; };
layout(std430, set = 0, binding = 12) readonly buffer HostReplies { uint hr[]; };
layout(std430, set = 0, binding = 13) readonly buffer Grimoire {
    uint keys[8];         // id, method, params, a, b, result, v
    uvec2 frags[64];      // byte offset, length
    uvec2 entries[32];    // [0,16) methods, [16,32) reply keys: hash, spell
    uvec2 names[16];      // hash, value
    uint text[];
} gr;

uint tick() { return ctl.base_tick + pc.tick_off; }

uint mixh(uint h, uint v) {
    h ^= v * 0xCC9E2D51u;
    h = (h << 13) | (h >> 19);
    return h * 5u + 0xE6546B64u;
}
uint fin(uint h) {
    h ^= h >> 16; h *= 0x85EBCA6Bu;
    h ^= h >> 13; h *= 0xC2B2AE35u;
    return h ^ (h >> 16);
}
uint rnd(uint a, uint b, uint c) { return fin(mixh(mixh(mixh(SEED, a), b), c)); }

uint energy(Agent a) { return a.energy_loc & 0xFFFFu; }
uint loc(Agent a) { return a.energy_loc >> 16; }
uint goal(Agent a) { return a.target_pad & 0xFFFFu; }

bool is_res(uint l) { return (fin(l * 0x9E3779B9u) & 15u) == 0u; }
uint step_to(uint l, uint t) {
    uint x = l & 255u, y = l >> 8, tx = t & 255u, ty = t >> 8;
    if (x < tx) x++; else if (x > tx) x--;
    if (y < ty) y++; else if (y > ty) y--;
    return x | (y << 8);
}
uint dir_step(uint l, uint r) {
    uint x = l & 255u, y = l >> 8;
    uint d = r & 3u;
    if (d == 0u) x = (x + 1u) & 255u;
    else if (d == 1u) x = (x - 1u) & 255u;
    else if (d == 2u) y = (y + 1u) & 255u;
    else y = (y - 1u) & 255u;
    return x | (y << 8);
}
uint inbox_base(uint t) { return ix[3u * N + SCAN + t / SCAN] + ix[2u * N + t]; }
