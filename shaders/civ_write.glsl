// Writes one JSON line into a slot the invocation owns. No atomics needed.
// The including glyph defines STORE(word_index, value).
uint w_base, w_n, w_acc;
void w_begin(uint slot) { w_base = slot * SLOT_WORDS; w_n = 0u; w_acc = 0u; }
void put(uint c) {
    w_acc |= c << ((w_n & 3u) * 8u);
    w_n++;
    if ((w_n & 3u) == 0u) { STORE(w_base + (w_n >> 2) - 1u, w_acc); w_acc = 0u; }
}
void w_end() { if ((w_n & 3u) != 0u) STORE(w_base + (w_n >> 2), w_acc); }
void put_frag(uint f) {
    uvec2 fr = gr.frags[f];
    for (uint k = 0u; k < fr.y; k++) {
        uint p = fr.x + k;
        put((gr.text[p >> 2] >> ((p & 3u) * 8u)) & 0xFFu);
    }
}
void put_uint(uint v) {
    uint d[10];
    uint n = 0u;
    do { d[n] = v % 10u; v /= 10u; n++; } while (v > 0u);
    while (n > 0u) { n--; put(48u + d[n]); }
}
