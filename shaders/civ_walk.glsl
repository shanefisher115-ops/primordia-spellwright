// One validating walk over a JSON line in a slot, descending into one nested
// object (key DESCEND). Needs rb() and json.glsl; calls on_member(hash, s, e).
bool walk(uint s, uint cap, uint descend) {
    uint e = s;
    while (e < s + cap && rb(e) != 10u) e++;
    if (e == s + cap) return false;
    uint p = skip_ws(s, e);
    if (p >= e || rb(p) != 123u) return false;
    p++;
    uint depth = 1u;
    for (uint guard = 0u; guard < 32u; guard++) {
        p = skip_ws(p, e);
        if (p >= e) return false;
        uint c = rb(p);
        if (c == 125u) {
            depth--; p++;
            if (depth == 0u) return skip_ws(p, e) == e;
            continue;
        }
        if (c == 44u) { p++; continue; }
        if (c != 34u) return false;
        uint kend = skip_string(p, e);
        uint h = fnv(p + 1u, kend - 1u);
        p = skip_ws(kend, e);
        if (p >= e || rb(p) != 58u) return false;
        p = skip_ws(p + 1u, e);
        if (h == descend) {
            if (depth != 1u || rb(p) != 123u) return false;
            p++; depth++;
            continue;
        }
        uint v1 = skip_value(p, e);
        if (v1 > e || !on_member(h, p, v1)) return false;
        p = v1;
    }
    return false;
}
