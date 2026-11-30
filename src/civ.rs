//! Synthetic Civilization: the rules of the GPU-native multi-agent benchmark, and
//! a CPU twin of every glyph. The twin is both the correctness oracle (its final
//! state must match the GPU's bit for bit) and the CPU baseline.
//! Constants and rules mirror `shaders/civ_*` — change both together.

use crate::grimoire::fnv1a;
use std::cell::UnsafeCell;
use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering::*};

pub const SEED: u32 = 0x5EED_1E55;
pub const MEM_PER_AGENT: usize = 32;
pub const SLOT_BYTES: usize = 96;
pub const HOST_CAP: usize = 8192;
pub const HOST_REPLY_WORDS: usize = 128;
pub const SCAN: usize = 256;
pub const CELLS: usize = 65536;
const NOT_FOUND: u32 = u32::MAX;

pub const OBSERVE: u32 = 1;
pub const REMEMBER: u32 = 2;
pub const PLAN: u32 = 3;
pub const MESSAGE: u32 = 4;
pub const STORE: u32 = 5;
pub const FEEL: u32 = 6;
pub const DECIDE: u32 = 7;
pub const ACT: u32 = 8;
pub const HOST_BASE: u32 = 100;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Workload {
    /// observe, remember, plan, message
    Synthetic,
    /// four random messages, routed and received
    Messages,
    /// eight memory reads, two memory writes
    MemoryStorm,
    /// observe, feel, remember, decide, act
    NpcMinds,
}

impl Workload {
    pub fn requests_per_agent(self) -> usize {
        match self {
            Self::Synthetic | Self::Messages => 4,
            Self::MemoryStorm => 10,
            Self::NpcMinds => 5,
        }
    }
    /// Request slots run together; a later stage sees the results of earlier ones.
    pub fn stages(self) -> &'static [(usize, usize)] {
        match self {
            Self::Synthetic => &[(0, 2), (2, 2)],
            Self::Messages => &[(0, 4)],
            Self::MemoryStorm => &[(0, 8), (8, 1), (9, 1)],
            Self::NpcMinds => &[(0, 1), (1, 2), (3, 1), (4, 1)],
        }
    }
    pub fn uses_inbox(self) -> bool {
        matches!(self, Self::Synthetic | Self::Messages)
    }
    pub fn uses_occupancy(self) -> bool {
        matches!(self, Self::Synthetic | Self::NpcMinds)
    }
    pub fn messages_per_agent(self) -> usize {
        match self {
            Self::Synthetic => 1,
            Self::Messages => 4,
            _ => 0,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Wire {
    Packet,
    Json,
}

#[derive(Clone, Copy, Debug)]
pub struct Config {
    pub agents: usize,
    pub workload: Workload,
    pub wire: Wire,
    /// Requests per thousand replaced by a host call.
    pub host_permille: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Agent {
    pub id: u32,
    pub energy: u16,
    pub location: u16,
    pub target: u16,
    pub pad: u16,
    pub memory_slot: u32,
}

/// [hash of everything the agent was told, messages received, host-answer accumulator, last action]
pub type Mind = [u32; 4];

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[repr(C)]
pub struct Counters {
    pub ticks: u32,
    pub errors: u32,
    pub requests: u32,
    pub routed: u32,
    pub received: u32,
    pub reads: u32,
    pub writes: u32,
    pub host: u32,
}

#[derive(Clone, PartialEq, Eq)]
pub struct State {
    pub counters: Counters,
    pub agents: Vec<Agent>,
    pub minds: Vec<Mind>,
    pub memories: Vec<u32>,
}

impl State {
    pub fn fingerprint(&self) -> u64 {
        let mut h = 0xcbf29ce484222325u64;
        let mut eat = |v: u32| h = (h ^ v as u64).wrapping_mul(0x100000001b3);
        for a in &self.agents {
            [a.id, a.energy as u32, a.location as u32, a.target as u32, a.memory_slot].into_iter().for_each(&mut eat);
        }
        self.minds.iter().flatten().copied().for_each(&mut eat);
        self.memories.iter().copied().for_each(&mut eat);
        h
    }
}

// ---- Rules ----

fn mixh(h: u32, v: u32) -> u32 {
    (h ^ v.wrapping_mul(0xCC9E2D51)).rotate_left(13).wrapping_mul(5).wrapping_add(0xE6546B64)
}
fn fin(mut h: u32) -> u32 {
    h = (h ^ (h >> 16)).wrapping_mul(0x85EBCA6B);
    h = (h ^ (h >> 13)).wrapping_mul(0xC2B2AE35);
    h ^ (h >> 16)
}
fn rnd(a: u32, b: u32, c: u32) -> u32 {
    fin(mixh(mixh(mixh(SEED, a), b), c))
}
fn is_res(l: u32) -> bool {
    fin(l.wrapping_mul(0x9E3779B9)) & 15 == 0
}
fn step_to(l: u32, t: u32) -> u32 {
    let go = |v: u32, t: u32| if v < t { v + 1 } else if v > t { v - 1 } else { v };
    go(l & 255, t & 255) | go(l >> 8, t >> 8) << 8
}
fn dir_step(l: u32, r: u32) -> u32 {
    let (mut x, mut y) = (l & 255, l >> 8);
    match r & 3 {
        0 => x = (x + 1) & 255,
        1 => x = x.wrapping_sub(1) & 255,
        2 => y = (y + 1) & 255,
        _ => y = y.wrapping_sub(1) & 255,
    }
    x | y << 8
}

// ---- Grimoire ----

const KEYS: [&str; 7] = ["id", "method", "params", "a", "b", "result", "v"];
const METHODS: [(&str, u32); 10] = [
    ("observe", OBSERVE), ("remember", REMEMBER), ("plan", PLAN), ("message", MESSAGE), ("store", STORE),
    ("feel", FEEL), ("decide", DECIDE), ("act", ACT), ("pipelineInfo", 100), ("listDevices", 101),
];
/// Indexed by spell; 0 is "the host will answer".
const REPLY_KEYS: [&str; 9] = ["pending", "count", "memory", "action", "target", "stored", "feeling", "decision", "moved"];
const MEMORIES: [&str; 8] = ["nothing", "resource_seen", "danger_seen", "friend_met", "shelter", "trade", "loss", "home"];
const ACTIONS: [&str; 4] = ["move", "rest", "gather", "disperse"];
const FEELINGS: [&str; 4] = ["calm", "hungry", "crowded", "lonely"];

fn fragments() -> [&'static str; 64] {
    let mut f = [""; 64];
    f[..11].copy_from_slice(&[
        "{\"id\":", ",\"method\":\"", "\"", ",\"params\":{\"a\":", ",\"b\":", "", ",\"result\":{\"", "\":", ",\"v\":", "}}\n", "}\n",
    ]);
    for (name, sp) in METHODS {
        f[if sp >= HOST_BASE { 25 + sp - HOST_BASE } else { 16 + sp } as usize] = name;
    }
    f[32..41].copy_from_slice(&REPLY_KEYS);
    f[48..56].copy_from_slice(&MEMORIES);
    f[56..60].copy_from_slice(&ACTIONS);
    f[60..64].copy_from_slice(&FEELINGS);
    f
}

struct Tables {
    frags: [&'static str; 64],
    keys: [u32; 7],
    entries: [(u32, u32); 32],
    names: [(u32, u32); 16],
}

fn tables() -> Tables {
    let mut entries = [(0, NOT_FOUND); 32];
    for (i, (n, sp)) in METHODS.iter().enumerate() {
        entries[i] = (fnv1a(n.as_bytes()), *sp);
    }
    for (i, n) in REPLY_KEYS.iter().enumerate() {
        entries[16 + i] = (fnv1a(n.as_bytes()), i as u32);
    }
    let mut names = [(0, 0); 16];
    let all = MEMORIES.iter().enumerate().chain(ACTIONS.iter().enumerate()).chain(FEELINGS.iter().enumerate());
    for (slot, (i, n)) in names.iter_mut().zip(all) {
        *slot = (fnv1a(n.as_bytes()), i as u32);
    }
    Tables { frags: fragments(), keys: KEYS.map(|k| fnv1a(k.as_bytes())), entries, names }
}

/// The grimoire sigil (binding 13).
pub fn inscribe() -> Vec<u32> {
    let t = tables();
    let mut w = t.keys.to_vec();
    w.push(0);
    let mut text = Vec::new();
    for f in t.frags {
        w.extend([text.len() as u32, f.len() as u32]);
        text.extend_from_slice(f.as_bytes());
    }
    for (a, b) in t.entries.iter().chain(&t.names) {
        w.extend([*a, *b]);
    }
    text.resize(text.len().next_multiple_of(4), 0);
    w.extend(text.chunks_exact(4).map(|c| u32::from_le_bytes(c.try_into().unwrap())));
    w
}

/// The CPU's answer to one host call.
pub fn host_reply(agent: u32, text: &str) -> Vec<u8> {
    format!("{{\"id\":{agent},\"result\":{{\"text\":\"{}\"}}}}\n", crate::grimoire::escape(text)).into_bytes()
}

// ---- JSON (CPU port of json.glsl / civ_walk.glsl) ----

struct Pen<'a> {
    b: &'a mut [u8; SLOT_BYTES],
    n: usize,
}
impl Pen<'_> {
    fn str(&mut self, s: &str) {
        self.b[self.n..self.n + s.len()].copy_from_slice(s.as_bytes());
        self.n += s.len();
    }
    fn uint(&mut self, mut v: u32) {
        let mut d = [0u8; 10];
        let mut i = 10;
        loop {
            i -= 1;
            d[i] = b'0' + (v % 10) as u8;
            v /= 10;
            if v == 0 {
                break;
            }
        }
        self.b[self.n..self.n + 10 - i].copy_from_slice(&d[i..]);
        self.n += 10 - i;
    }
}

fn parse_uint(b: &[u8]) -> Option<u32> {
    if b.is_empty() || b.len() > 9 || !b.iter().all(u8::is_ascii_digit) {
        return None;
    }
    Some(b.iter().fold(0, |v, d| v * 10 + (d - b'0') as u32))
}

fn walk(slot: &[u8; SLOT_BYTES], descend: u32, mut member: impl FnMut(u32, &[u8]) -> bool) -> bool {
    let Some(e) = slot.iter().position(|&c| c == b'\n') else { return false };
    let b = &slot[..e];
    let ws = |mut p: usize| {
        while p < e && matches!(b[p], b' ' | b'\t' | b'\r' | b'\n') {
            p += 1;
        }
        p
    };
    let string = |mut p: usize| {
        p += 1;
        while p < e {
            match b[p] {
                b'\\' => p += 2,
                b'"' => return p + 1,
                _ => p += 1,
            }
        }
        e + 1
    };
    let mut p = ws(0);
    if b.get(p) != Some(&b'{') {
        return false;
    }
    p += 1;
    let mut depth = 1;
    for _ in 0..32 {
        p = ws(p);
        match b.get(p) {
            Some(b'}') => {
                depth -= 1;
                p += 1;
                if depth == 0 {
                    return ws(p) == e;
                }
                continue;
            }
            Some(b',') => {
                p += 1;
                continue;
            }
            Some(b'"') => {}
            _ => return false,
        }
        let kend = string(p);
        if kend > e {
            return false;
        }
        let h = fnv1a(&b[p + 1..kend - 1]);
        p = ws(kend);
        if b.get(p) != Some(&b':') {
            return false;
        }
        p = ws(p + 1);
        if h == descend {
            if depth != 1 || b.get(p) != Some(&b'{') {
                return false;
            }
            depth += 1;
            p += 1;
            continue;
        }
        let end = match b.get(p) {
            Some(b'"') => string(p),
            Some(_) => p + b[p..].iter().position(|c| matches!(c, b',' | b'}' | b']' | b' ')).unwrap_or(e - p),
            None => return false,
        };
        if end > e || !member(h, &b[p..end]) {
            return false;
        }
        p = end;
    }
    false
}

// ---- CPU twin ----

/// A buffer the worker threads share. Within one phase every element is written by
/// at most one thread, and phases are separated by a barrier.
struct Shared<T>(UnsafeCell<Vec<T>>);
unsafe impl<T: Send> Sync for Shared<T> {}
impl<T: Copy> Shared<T> {
    fn new(n: usize, v: T) -> Self {
        Self(UnsafeCell::new(vec![v; n]))
    }
    fn get(&self, i: usize) -> T {
        unsafe { (&*self.0.get())[i] }
    }
    fn set(&self, i: usize, v: T) {
        unsafe {
            let v_ref = &*self.0.get();
            assert!(i < v_ref.len());
            (v_ref.as_ptr() as *mut T).add(i).write(v);
        }
    }
    fn ptr(&self, i: usize) -> *mut T {
        unsafe {
            let v = &*self.0.get();
            assert!(i < v.len());
            (v.as_ptr() as *mut T).add(i)
        }
    }
    fn to_vec(&self) -> Vec<T> {
        unsafe { (*self.0.get()).clone() }
    }
}

struct SpinBarrier {
    n: usize,
    waiting: AtomicUsize,
    epoch: AtomicUsize,
}
impl SpinBarrier {
    fn wait(&self) {
        let epoch = self.epoch.load(Acquire);
        if self.waiting.fetch_add(1, AcqRel) + 1 == self.n {
            self.waiting.store(0, Release);
            self.epoch.store(epoch.wrapping_add(1), Release);
            return;
        }
        let mut spins = 0;
        while self.epoch.load(Acquire) == epoch {
            spins += 1;
            if spins < 2000 { std::hint::spin_loop() } else { std::thread::yield_now() }
        }
    }
}

type Slot = [u8; SLOT_BYTES];

pub struct CpuCiv {
    cfg: Config,
    t: Tables,
    k: usize,
    counters: Counters,
    agents: Shared<Agent>,
    minds: Shared<Mind>,
    memories: Shared<u32>,
    req: Shared<Slot>,
    rep: Shared<Slot>,
    preq: Shared<[u32; 4]>,
    prep: Shared<[u32; 4]>,
    recs: Shared<[u32; 4]>,
    results: Shared<(u32, u32)>,
    occ: Vec<AtomicU32>,
    count: Vec<AtomicU32>,
    cursor: Vec<AtomicU32>,
    inbox: Shared<[u32; 2]>,
    host_text: [String; 2],
}

/// Counting on one thread does not pay for a locked instruction.
fn bump(a: &AtomicU32, solo: bool) -> u32 {
    if solo {
        let v = a.load(Relaxed);
        a.store(v + 1, Relaxed);
        v
    } else {
        a.fetch_add(1, Relaxed)
    }
}

impl CpuCiv {
    pub fn new(cfg: Config, host_text: [String; 2]) -> Self {
        let n = cfg.agents;
        let k = cfg.workload.requests_per_agent();
        let (json, packet) = if cfg.wire == Wire::Json { (n * k, 0) } else { (0, n * k) };
        let atoms = |n: usize| (0..n).map(|_| AtomicU32::new(0)).collect::<Vec<_>>();
        let c = Self {
            cfg,
            t: tables(),
            k,
            counters: Counters::default(),
            agents: Shared::new(n, Agent::default()),
            minds: Shared::new(n, [0; 4]),
            memories: Shared::new(n * MEM_PER_AGENT, 0),
            req: Shared::new(json, [0; SLOT_BYTES]),
            rep: Shared::new(json, [0; SLOT_BYTES]),
            preq: Shared::new(packet, [0; 4]),
            prep: Shared::new(packet, [0; 4]),
            recs: Shared::new(n * k, [0; 4]),
            results: Shared::new(n * k, (0, 0)),
            occ: atoms(CELLS),
            count: atoms(n),
            cursor: atoms(n),
            inbox: Shared::new(n * k, [0; 2]),
            host_text,
        };
        for i in 0..n {
            let u = i as u32;
            c.agents.set(i, Agent {
                id: u,
                energy: (6000 + (rnd(0, u, 1) & 0x3FFF)) as u16,
                location: rnd(0, u, 2) as u16,
                target: rnd(0, u, 3) as u16,
                pad: 0,
                memory_slot: u * MEM_PER_AGENT as u32,
            });
            c.minds.set(i, [SEED ^ u, 0, 0, 0]);
        }
        for m in 0..n * MEM_PER_AGENT {
            c.memories.set(m, rnd(1, m as u32, 4) & 0xFFFFFFF);
        }
        c
    }

    pub fn state(&self) -> State {
        State { counters: self.counters, agents: self.agents.to_vec(), minds: self.minds.to_vec(), memories: self.memories.to_vec() }
    }

    pub fn run(&mut self, ticks: usize, threads: usize) {
        let barrier = SpinBarrier { n: threads, waiting: AtomicUsize::new(0), epoch: AtomicUsize::new(0) };
        let this = &*self;
        let parts: Vec<Counters> = std::thread::scope(|s| {
            let hs: Vec<_> = (0..threads)
                .map(|w| {
                    let barrier = &barrier;
                    s.spawn(move || {
                        let mut c = Counters::default();
                        for t in 0..ticks {
                            this.tick(this.counters.ticks + t as u32, w, threads, barrier, &mut c);
                        }
                        c
                    })
                })
                .collect();
            hs.into_iter().map(|h| h.join().unwrap()).collect()
        });
        let c = &mut self.counters;
        c.ticks += ticks as u32;
        for p in parts {
            c.errors += p.errors;
            c.requests += p.requests;
            c.routed += p.routed;
            c.received += p.received;
            c.reads += p.reads;
            c.writes += p.writes;
            c.host += p.host;
        }
    }

    fn tick(&self, t: u32, w: usize, nt: usize, barrier: &SpinBarrier, c: &mut Counters) {
        let (n, k) = (self.cfg.agents, self.k);
        let wl = self.cfg.workload;
        let solo = nt == 1;
        let span = |len: usize| len * w / nt..len * (w + 1) / nt;
        if wl.uses_occupancy() {
            span(CELLS).for_each(|i| self.occ[i].store(0, Relaxed));
        }
        if wl.uses_inbox() {
            span(n).for_each(|i| {
                self.count[i].store(0, Relaxed);
                self.cursor[i].store(0, Relaxed);
            });
        }
        barrier.wait();
        if wl.uses_occupancy() {
            span(n).for_each(|i| {
                bump(&self.occ[self.agents.get(i).location as usize], solo);
            });
        }
        span(n * k).for_each(|s| self.emit(t, s));
        barrier.wait();
        span(n * k).for_each(|s| self.parse(s, solo, c));
        barrier.wait();
        if wl.uses_inbox() {
            // The prefix sum is serial; cursor[i] becomes the start of inbox i.
            if w == 0 {
                let mut sum = 0;
                for i in 0..n {
                    self.cursor[i].store(sum, Relaxed);
                    sum += self.count[i].load(Relaxed);
                }
            }
            barrier.wait();
        }
        for &(first, slots) in wl.stages() {
            let r = span(slots * n);
            (r.start + first * n..r.end + first * n).for_each(|s| self.tool(t, s, solo, c));
            barrier.wait();
        }
        span(n).for_each(|i| self.apply(t, i, c));
        barrier.wait();
        if self.cfg.host_permille > 0 && w == 0 {
            for s in 0..n * k {
                let r = self.recs.get(s);
                if r[0] >= HOST_BASE {
                    let h = fnv1a(&host_reply(r[1], &self.host_text[(r[0] - HOST_BASE) as usize]));
                    let m = unsafe { &mut *self.minds.ptr(r[1] as usize) };
                    m[2] = m[2].wrapping_add(rnd(t, s as u32, h));
                }
            }
        }
        if self.cfg.host_permille > 0 {
            barrier.wait();
        }
    }

    fn emit(&self, t: u32, slot: usize) {
        let n = self.cfg.agents;
        let (i, k, s) = (slot % n, slot / n, slot as u32);
        let mut sp = match self.cfg.workload {
            Workload::Synthetic => k as u32 + 1,
            Workload::Messages => MESSAGE,
            Workload::MemoryStorm => if k < 8 { REMEMBER } else { STORE },
            Workload::NpcMinds => [OBSERVE, FEEL, REMEMBER, DECIDE, ACT][k],
        };
        if self.cfg.host_permille > 0 && rnd(t, s, 13) % 1000 < self.cfg.host_permille {
            sp = HOST_BASE + (rnd(t, s, 14) & 1);
        }
        let (a, b, np) = match sp {
            REMEMBER if self.cfg.workload == Workload::MemoryStorm => (rnd(t, s, 11) % (n * MEM_PER_AGENT) as u32, 0, 1),
            REMEMBER => (self.agents.get(i).memory_slot, 0, 1),
            MESSAGE => (rnd(t, s, 11) % n as u32, rnd(t, s, 12) & 0xFFFFFF, 2),
            STORE => ((i * MEM_PER_AGENT) as u32 + (rnd(t, s, 11) & 31), rnd(t, s, 12) & 0xFFFFFFF, 2),
            _ => (0, 0, 0),
        };
        if self.cfg.wire == Wire::Packet {
            self.preq.set(slot, [i as u32, sp, a, b]);
            return;
        }
        let f = &self.t.frags;
        let mut p = Pen { b: unsafe { &mut *self.req.ptr(slot) }, n: 0 };
        p.str(f[0]);
        p.uint(i as u32);
        p.str(f[1]);
        p.str(f[if sp >= HOST_BASE { 25 + sp - HOST_BASE } else { 16 + sp } as usize]);
        p.str(f[2]);
        if np > 0 {
            p.str(f[3]);
            p.uint(a);
        }
        if np > 1 {
            p.str(f[4]);
            p.uint(b);
        }
        p.str(f[if np > 0 { 9 } else { 10 }]);
    }

    fn lookup(&self, first: usize, h: u32) -> u32 {
        self.t.entries[first..first + 16].iter().find(|e| e.0 == h).map_or(NOT_FOUND, |e| e.1)
    }

    fn parse(&self, slot: usize, solo: bool, c: &mut Counters) {
        let n = self.cfg.agents as u32;
        let (mut id, mut sp, mut a, mut b) = (NOT_FOUND, NOT_FOUND, NOT_FOUND, NOT_FOUND);
        let mut ok = true;
        if self.cfg.wire == Wire::Packet {
            [id, sp, a, b] = self.preq.get(slot);
        } else {
            let k = &self.t.keys;
            ok = walk(unsafe { &*self.req.ptr(slot) }, k[2], |h, v| {
                if h == k[1] {
                    if v[0] != b'"' {
                        return false;
                    }
                    sp = self.lookup(0, fnv1a(&v[1..v.len() - 1]));
                    return true;
                }
                let Some(x) = parse_uint(v) else { return false };
                if h == k[0] { id = x } else if h == k[3] { a = x } else if h == k[4] { b = x }
                true
            });
        }
        ok = ok && id < n && sp != NOT_FOUND && match sp {
            MESSAGE => a < n && b != NOT_FOUND,
            REMEMBER | STORE => a < n * MEM_PER_AGENT as u32,
            _ => true,
        };
        self.recs.set(slot, if ok { [sp, id, a, b] } else { [0; 4] });
        if ok {
            c.requests += 1;
            if sp == MESSAGE {
                bump(&self.count[a as usize], solo);
            }
        } else {
            c.errors += 1;
        }
    }

    fn tool(&self, t: u32, slot: usize, solo: bool, c: &mut Counters) {
        let n = self.cfg.agents;
        let [sp, id, a, b] = self.recs.get(slot);
        let i = id as usize;
        let ag = self.agents.get(i);
        let (l, e, goal) = (ag.location as u32, ag.energy as u32, ag.target as u32);
        let (v0, v1) = match sp {
            OBSERVE => {
                let (x, y) = (l & 255, l >> 8);
                let mut k = 0u32;
                for dy in 0..11u32 {
                    for dx in 0..11u32 {
                        let cell = (x + dx).wrapping_sub(5) & 255 | ((y + dy).wrapping_sub(5) & 255) << 8;
                        k += self.occ[cell as usize].load(Relaxed);
                    }
                }
                (k - 1, 0)
            }
            REMEMBER => {
                c.reads += 1;
                let m = self.memories.get(a as usize);
                (m & 7, m >> 3)
            }
            STORE => {
                c.writes += 1;
                self.memories.set(a as usize, b);
                (a, 0)
            }
            MESSAGE => {
                c.routed += 1;
                let at = bump(&self.cursor[a as usize], solo);
                self.inbox.set(at as usize, [id, b]);
                (a, 0)
            }
            PLAN => {
                let (cnt, kind) = (self.results.get(i).0, self.results.get(n + i).0);
                let v = if e < 8000 { 1 } else if cnt > 12 { 3 } else if l == goal || (kind == 1 && is_res(l)) { 2 } else { 0 };
                (v, 0)
            }
            FEEL => {
                let cnt = self.results.get(i).0;
                (if e < 12000 { 1 } else if cnt > 12 { 2 } else if cnt < 3 { 3 } else { 0 }, 0)
            }
            DECIDE => {
                let m = self.results.get(2 * n + i);
                match self.results.get(n + i).0 {
                    1 if is_res(l) => (2, l),
                    1 if m.0 == 1 => (0, m.1 & 0xFFFF),
                    1 => (1, l),
                    2 => (3, l),
                    _ => (0, goal),
                }
            }
            ACT => {
                let d = self.results.get(3 * n + i);
                let to = if d.0 == 0 { step_to(l, d.1) } else if d.0 == 3 { dir_step(l, rnd(t, id, 78)) } else { l };
                (to, d.0)
            }
            _ => (0, 0),
        };
        self.results.set(slot, (v0, v1));
        let host = sp >= HOST_BASE;
        c.host += host as u32;
        let rk = if host { 0 } else { sp };
        if self.cfg.wire == Wire::Packet {
            self.prep.set(slot, [id, rk, v0, v1]);
            return;
        }
        let f = &self.t.frags;
        let mut p = Pen { b: unsafe { &mut *self.rep.ptr(slot) }, n: 0 };
        p.str(f[0]);
        p.uint(id);
        p.str(f[6]);
        p.str(f[32 + rk as usize]);
        p.str(f[7]);
        let name = match rk {
            REMEMBER => 48,
            PLAN | DECIDE => 56,
            FEEL => 60,
            _ => 0,
        };
        if name != 0 {
            p.str(f[2]);
            p.str(f[name + v0 as usize]);
            p.str(f[2]);
        } else {
            p.uint(v0);
        }
        if matches!(rk, REMEMBER | DECIDE | ACT) {
            p.str(f[8]);
            p.uint(v1);
        }
        p.str(f[9]);
    }

    fn apply(&self, t: u32, i: usize, c: &mut Counters) {
        let n = self.cfg.agents;
        let npc = self.cfg.workload == Workload::NpcMinds;
        let u = i as u32;
        let mut ag = self.agents.get(i);
        let mut mind = self.minds.get(i);
        let mut h = mind[0];
        let (mut plan, mut act, mut moved) = (NOT_FOUND, NOT_FOUND, 0);
        for k in 0..self.k {
            let slot = k * n + i;
            let (mut id, mut kind, mut v0, mut v1) = (NOT_FOUND, NOT_FOUND, 0, 0);
            if self.cfg.wire == Wire::Packet {
                [id, kind, v0, v1] = self.prep.get(slot);
            } else {
                let keys = &self.t.keys;
                let ok = walk(unsafe { &*self.rep.ptr(slot) }, keys[5], |h, b| {
                    let x = if b[0] == b'"' {
                        let nh = fnv1a(&b[1..b.len() - 1]);
                        self.t.names.iter().find(|e| e.0 == nh).map(|e| e.1)
                    } else {
                        parse_uint(b)
                    };
                    let Some(x) = x else { return false };
                    if h == keys[0] {
                        id = x
                    } else if h == keys[6] {
                        v1 = x
                    } else {
                        kind = self.lookup(16, h);
                        v0 = x;
                        return kind != NOT_FOUND;
                    }
                    true
                });
                if !ok {
                    id = NOT_FOUND;
                }
            }
            if id != u {
                c.errors += 1;
                continue;
            }
            h = mixh(mixh(mixh(h, kind), v0), v1);
            if kind == PLAN {
                plan = v0
            } else if kind == ACT {
                (moved, act) = (v0, v1)
            }
        }
        if self.cfg.workload.uses_inbox() {
            let got = self.count[i].load(Relaxed);
            let end = self.cursor[i].load(Relaxed); // advanced past the last message
            let fold = (end - got..end).fold(0u32, |f, m| {
                let [s, b] = self.inbox.get(m as usize);
                f.wrapping_add(rnd(s, b, 21))
            });
            h = mixh(mixh(h, got), fold);
            mind[1] += got;
            c.received += got;
        }
        let (mut e, mut l, mut g) = (ag.energy as u32, ag.location as u32, ag.target as u32);
        let action = if npc { act } else { plan };
        if action != NOT_FOUND {
            match action {
                0 => {
                    l = if npc { moved } else { step_to(l, g) };
                    e -= e.min(16);
                }
                1 => e = (e + 512).min(60000),
                2 => {
                    e = (e + 1024).min(60000);
                    self.memories.set(ag.memory_slot as usize, 1 | l << 3);
                    ag.memory_slot = u * 32 + ((ag.memory_slot + 1) & 31);
                    g = rnd(t, u, 77) & 0xFFFF;
                }
                _ => {
                    l = if npc { moved } else { dir_step(l, rnd(t, u, 78)) };
                    e -= e.min(16);
                }
            }
            if npc && l == g {
                g = rnd(t, u, 79) & 0xFFFF;
            }
            mind[3] = action;
        }
        mind[0] = h;
        (ag.energy, ag.location, ag.target) = (e as u16, l as u16, g as u16);
        self.agents.set(i, ag);
        self.minds.set(i, mind);
    }
}
