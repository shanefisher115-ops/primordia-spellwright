//! Synthetic Civilization benchmark: 4096 agents living in GPU memory.
//!
//!     cargo run --release --example civ_bench [-- layers|host|npc|residency|scale|profile|all]
//!
//! Every timed configuration is checked against the CPU twin: same final state, no
//! lost messages, no parse errors. A mismatch aborts the benchmark.

use primordia_spellwright::civ::*;
use primordia_spellwright::civ_gpu::{process_cpu, Ctx, Engine, Plan, RunStats};
use std::time::{Duration, Instant};

type Res<T> = Result<T, Box<dyn std::error::Error>>;
const REPEATS: usize = 3;

fn cfg(agents: usize, workload: Workload, wire: Wire, host_permille: u32) -> Config {
    Config { agents, workload, wire, host_permille }
}

fn median<T>(mut v: Vec<T>, key: impl Fn(&T) -> Duration) -> T {
    v.sort_by_key(|x| key(x));
    let mid = v.len() / 2;
    v.swap_remove(mid)
}

/// Protocol events per tick: requests, plus receives for messages.
fn events(c: Config) -> usize {
    c.agents * (c.workload.requests_per_agent() + c.workload.messages_per_agent())
}

fn pct(a: Duration, b: Duration) -> f64 {
    100.0 * a.as_secs_f64() / b.as_secs_f64()
}

/// Median-by-wall-time run, with the final state checked against `expect`.
fn gpu(ctx: &Ctx, c: Config, plan: Plan, ticks: usize, expect: &State) -> Res<RunStats> {
    gpu_host(ctx, c, plan, ticks, expect, true)
}

fn gpu_host(ctx: &Ctx, c: Config, plan: Plan, ticks: usize, expect: &State, cached: bool) -> Res<RunStats> {
    let mut e = Engine::new(ctx, c, plan)?;
    e.host_cache = cached.then(|| [ctx.host_text(100), ctx.host_text(101)]);
    let mut runs = Vec::new();
    for _ in 0..REPEATS {
        e.reset()?;
        runs.push(e.run(ticks, None)?);
        let got = e.state()?;
        assert_eq!(got.counters, expect.counters, "{c:?}");
        assert!(got == *expect, "{c:?}: GPU state differs from the CPU twin");
        assert_eq!(got.counters.errors, 0);
    }
    Ok(median(runs, |r| r.wall))
}

/// (wall, process CPU time, final state) of the CPU twin.
fn cpu(ctx: &Ctx, c: Config, ticks: usize, threads: usize) -> (Duration, Duration, State) {
    let mut runs = Vec::new();
    for _ in 0..REPEATS {
        let mut civ = CpuCiv::new(c, [ctx.host_text(100), ctx.host_text(101)]);
        let (c0, t) = (process_cpu(), Instant::now());
        civ.run(ticks, threads);
        runs.push((t.elapsed(), process_cpu() - c0, civ));
    }
    let (w, p, civ) = median(runs, |r| r.0);
    (w, p, civ.state())
}

fn per_tick(d: Duration, ticks: usize) -> f64 {
    d.as_secs_f64() * 1e6 / ticks as f64
}

fn rate(c: Config, ticks: usize, d: Duration) -> f64 {
    (ticks * c.agents * c.workload.requests_per_agent()) as f64 / d.as_secs_f64() / 1e6
}

fn layers(ctx: &Ctx) -> Res<()> {
    println!("\n## Layers 1-3 and NPC minds: 4096 agents, 1000 ticks, 20 ticks per submit, 2 in flight\n");
    println!("| Workload | Wire | Requests/tick | Events/tick | GPU us/tick | GPU M req/s | GPU M events/s | GPU busy s | GPU util | CPU busy s | CPU % of one core | CPU 1T us/tick | CPU 4T us/tick | GPU vs 1T | GPU vs 4T |");
    println!("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
    let names = [
        ("L1 observe/remember/plan/message", Workload::Synthetic),
        ("L2 4 messages", Workload::Messages),
        ("L3 8 reads + 2 writes", Workload::MemoryStorm),
        ("NPC observe/feel/remember/decide/act", Workload::NpcMinds),
    ];
    let ticks = 1000;
    for wire in [Wire::Json, Wire::Packet] {
        for (name, wl) in names {
            let c = cfg(4096, wl, wire, 0);
            let (w1, _, state) = cpu(ctx, c, ticks, 1);
            let (w4, ..) = cpu(ctx, c, ticks, 4);
            let g = gpu(ctx, c, Plan { ticks_per_batch: 20, in_flight: 2, snapshot: false }, ticks, &state)?;
            println!(
                "| {name} | {wire:?} | {} | {} | {:.0} | {:.1} | {:.1} | {:.2} | {:.1}% | {:.4} | {:.2}% | {:.0} | {:.0} | {:.2}x | {:.2}x |",
                c.agents * wl.requests_per_agent(),
                events(c),
                per_tick(g.wall, ticks),
                rate(c, ticks, g.wall),
                (ticks * events(c)) as f64 / g.wall.as_secs_f64() / 1e6,
                g.gpu_busy.as_secs_f64(),
                pct(g.gpu_busy, g.wall),
                g.cpu.as_secs_f64(),
                pct(g.cpu, g.wall),
                per_tick(w1, ticks),
                per_tick(w4, ticks),
                w1.as_secs_f64() / g.wall.as_secs_f64(),
                w4.as_secs_f64() / g.wall.as_secs_f64(),
            );
        }
    }
    Ok(())
}

fn host(ctx: &Ctx) -> Res<()> {
    for spell in [100, 101] {
        ctx.host_text(spell);
        let t = Instant::now();
        (0..50).for_each(|_| drop(ctx.host_text(spell)));
        println!("live driver call for host tool {spell}: {:.0} us each", per_tick(t.elapsed(), 50));
    }
    println!("
## Layer 4: host calls, L1 workload, 4096 agents, 960 ticks (40 with live driver calls)
");
    println!("| Wire | Host calls | Answered by | Scheduling | us/tick | M req/s | GPU util | CPU % of one core | Answering us/tick | Calls |");
    println!("|---|---:|---|---|---:|---:|---:|---:|---:|---:|");
    let p = |ticks_per_batch, in_flight| Plan { ticks_per_batch, in_flight, snapshot: false };
    let rows = [
        (0, true, p(20, 2)),
        (0, true, p(1, 2)),
        (0, true, p(1, 1)),
        (10, true, p(1, 1)),
        (10, true, p(1, 2)),
        (10, true, p(20, 1)),
        (10, true, p(20, 2)),
        (10, false, p(1, 1)),
        (10, false, p(20, 2)),
    ];
    for wire in [Wire::Json, Wire::Packet] {
        for (h, cached, plan) in rows {
            let ticks = if cached { 960 } else { 40 };
            let c = cfg(4096, Workload::Synthetic, wire, h);
            let expect = cpu(ctx, c, ticks, 1).2;
            let g = gpu_host(ctx, c, plan, ticks, &expect, cached)?;
            println!(
                "| {wire:?} | {}% | {} | {} tick/submit, {} in flight | {:.0} | {:.1} | {:.1}% | {:.2}% | {:.0} | {} |",
                h / 10,
                if h == 0 { "-" } else if cached { "cache" } else { "live driver call" },
                plan.ticks_per_batch,
                plan.in_flight,
                per_tick(g.wall, ticks),
                rate(c, ticks, g.wall),
                pct(g.gpu_busy, g.wall),
                pct(g.cpu, g.wall),
                per_tick(g.host_service, ticks),
                g.host_calls
            );
        }
    }
    Ok(())
}

fn npc(ctx: &Ctx) -> Res<()> {
    println!("\n## 4096 NPC minds held at 60 ticks/s for 20 s, snapshot of every agent each tick\n");
    println!("| Wire | M msg/s delivered | Tick p50 | p95 | max | Missed deadlines | GPU util | CPU % of one core | Snapshots |");
    println!("|---|---:|---:|---:|---:|---:|---:|---:|---:|");
    let ticks = 1200;
    for wire in [Wire::Json, Wire::Packet] {
        let c = cfg(4096, Workload::NpcMinds, wire, 0);
        let (.., expect) = cpu(ctx, c, ticks, 1);
        let mut e = Engine::new(ctx, c, Plan { ticks_per_batch: 1, in_flight: 1, snapshot: true })?;
        let g = e.run(ticks, Some(60.0))?;
        assert!(e.last_snapshot == expect.agents, "last snapshot differs from the CPU twin");
        assert!(e.state()? == expect);
        let mut l = g.latency.clone();
        l.sort();
        let ms = |d: Duration| d.as_secs_f64() * 1e3;
        println!(
            "| {wire:?} | {:.2} | {:.2} ms | {:.2} ms | {:.2} ms | {} of {ticks} | {:.1}% | {:.2}% | {} |",
            rate(c, ticks, g.wall),
            ms(l[l.len() / 2]),
            ms(l[l.len() * 95 / 100]),
            ms(l[l.len() - 1]),
            g.missed,
            pct(g.gpu_busy, g.wall),
            pct(g.cpu, g.wall),
            g.snapshots
        );
    }
    Ok(())
}

fn residency(ctx: &Ctx) -> Res<()> {
    println!("\n## Ultimate test: everything stays in GPU memory, NPC minds, 4096 agents, 6000 ticks\n");
    println!("| Wire | Snapshots exported | us/tick | M msg/s | GPU util | CPU % of one core | State in unmappable GPU memory |");
    println!("|---|---|---:|---:|---:|---:|---|");
    let ticks = 6000;
    for wire in [Wire::Json, Wire::Packet] {
        let c = cfg(4096, Workload::NpcMinds, wire, 0);
        let (.., expect) = cpu(ctx, c, ticks, 4);
        for (batch, snapshot) in [(60, false), (60, true), (1, true)] {
            let plan = Plan { ticks_per_batch: batch, in_flight: if snapshot { 1 } else { 2 }, snapshot };
            let e = Engine::new(ctx, c, plan)?;
            let (hidden, mb) = (e.hidden_from_cpu(), e.vault_bytes() as f64 / 1e6);
            drop(e);
            let g = gpu(ctx, c, plan, ticks, &expect)?;
            println!(
                "| {wire:?} | {} | {:.0} | {:.1} | {:.1}% | {:.2}% | {} ({mb:.1} MB) |",
                if snapshot { format!("every {batch} tick(s)") } else { "none".into() },
                per_tick(g.wall, ticks),
                rate(c, ticks, g.wall),
                pct(g.gpu_busy, g.wall),
                pct(g.cpu, g.wall),
                if hidden { "yes" } else { "no" }
            );
        }
    }
    Ok(())
}

fn scale(ctx: &Ctx) -> Res<()> {
    println!("\n## Population sweep: NPC minds, 80 ticks, 4 ticks per submit\n");
    println!("| Agents | Wire | GPU us/tick | GPU M msg/s | CPU 1T us/tick | CPU 4T us/tick | GPU vs 1T | GPU vs 4T |");
    println!("|---:|---|---:|---:|---:|---:|---:|---:|");
    for wire in [Wire::Json, Wire::Packet] {
        for agents in [256, 1024, 4096, 16384, 65536] {
            let c = cfg(agents, Workload::NpcMinds, wire, 0);
            let ticks = 80;
            let (w1, _, state) = cpu(ctx, c, ticks, 1);
            let (w4, ..) = cpu(ctx, c, ticks, 4);
            let g = gpu(ctx, c, Plan { ticks_per_batch: 4, in_flight: 2, snapshot: false }, ticks, &state)?;
            println!(
                "| {agents} | {wire:?} | {:.0} | {:.1} | {:.0} | {:.0} | {:.2}x | {:.2}x |",
                per_tick(g.wall, ticks),
                rate(c, ticks, g.wall),
                per_tick(w1, ticks),
                per_tick(w4, ticks),
                w1.as_secs_f64() / g.wall.as_secs_f64(),
                w4.as_secs_f64() / g.wall.as_secs_f64()
            );
        }
    }
    Ok(())
}

fn profile(ctx: &Ctx) -> Res<()> {
    println!("\n## Where a tick goes (GPU us per pass, 4096 agents, mean of 200 single-tick submits)\n");
    for wire in [Wire::Json, Wire::Packet] {
        for wl in [Workload::Synthetic, Workload::Messages, Workload::MemoryStorm, Workload::NpcMinds] {
            let mut e = Engine::new(ctx, cfg(4096, wl, wire, 0), Plan { ticks_per_batch: 1, in_flight: 1, snapshot: false })?;
            e.profile(50)?;
            let p: Vec<_> = e.profile(200)?.iter().map(|(n, d)| format!("{n} {:.0}", d.as_secs_f64() * 1e6)).collect();
            println!("- {wire:?} {wl:?}: {}", p.join(" | "));
        }
    }
    Ok(())
}

/// Keeps the GPU loaded for 20 s, so an outside tool can measure utilization independently.
fn soak(ctx: &Ctx) -> Res<()> {
    let mut e = Engine::new(ctx, cfg(4096, Workload::NpcMinds, Wire::Json, 0), Plan { ticks_per_batch: 20, in_flight: 2, snapshot: false })?;
    let t = Instant::now();
    let (mut busy, mut wall, mut cpu) = (Duration::ZERO, Duration::ZERO, Duration::ZERO);
    while t.elapsed() < Duration::from_secs(20) {
        let g = e.run(1000, None)?;
        busy += g.gpu_busy;
        wall += g.wall;
        cpu += g.cpu;
    }
    println!("soak pid {}: GPU util {:.1}%, CPU {:.2}% of one core over {:.1} s", std::process::id(), pct(busy, wall), pct(cpu, wall), wall.as_secs_f64());
    Ok(())
}

fn main() -> Res<()> {
    let ctx = Ctx::new()?;
    process_cpu(); // calibrate the cycle clock before timing anything
    println!("device: {}", ctx.name);
    let what = std::env::args().nth(1).unwrap_or_else(|| "all".into());
    let want = |n: &str| what == n || what == "all";
    if want("layers") {
        layers(&ctx)?;
    }
    if want("host") {
        host(&ctx)?;
    }
    if want("npc") {
        npc(&ctx)?;
    }
    if want("residency") {
        residency(&ctx)?;
    }
    if want("scale") {
        scale(&ctx)?;
    }
    if want("profile") {
        profile(&ctx)?;
    }
    if what == "soak" {
        soak(&ctx)?;
    }
    Ok(())
}
