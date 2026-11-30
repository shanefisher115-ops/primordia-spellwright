//! The GPU civilization must match its CPU twin bit for bit, lose no message, and
//! not depend on batching, wire format or when the host answers.

use primordia_spellwright::civ::*;
use primordia_spellwright::civ_gpu::{Ctx, Engine, Plan};

const TICKS: usize = 96;
const ALL: [Workload; 4] = [Workload::Synthetic, Workload::Messages, Workload::MemoryStorm, Workload::NpcMinds];

fn plan(ticks_per_batch: usize, in_flight: usize) -> Plan {
    Plan { ticks_per_batch, in_flight, snapshot: false }
}

fn gpu(ctx: &Ctx, cfg: Config, p: Plan) -> State {
    let mut e = Engine::new(ctx, cfg, p).unwrap();
    e.run(TICKS, None).unwrap();
    e.state().unwrap()
}

fn cpu(ctx: &Ctx, cfg: Config, threads: usize) -> State {
    let mut c = CpuCiv::new(cfg, [ctx.host_text(100), ctx.host_text(101)]);
    c.run(TICKS, threads);
    c.state()
}

fn same(a: &State, b: &State, what: &str) {
    assert_eq!(a.counters, b.counters, "{what}: counters");
    for i in 0..a.agents.len() {
        assert_eq!(a.agents[i], b.agents[i], "{what}: agent {i}");
        assert_eq!(a.minds[i], b.minds[i], "{what}: mind {i}");
    }
    assert!(a.memories == b.memories, "{what}: memories");
    assert_eq!(a.fingerprint(), b.fingerprint());
}

#[test]
fn gpu_matches_cpu_twin() {
    let ctx = Ctx::new().unwrap();
    for wire in [Wire::Packet, Wire::Json] {
        for workload in ALL {
            for agents in [1024, 4096] {
                let cfg = Config { agents, workload, wire, host_permille: 0 };
                let g = gpu(&ctx, cfg, plan(16, 2));
                let c = cpu(&ctx, cfg, 1);
                same(&g, &c, &format!("{cfg:?}"));
                let total = (TICKS * agents * workload.requests_per_agent()) as u32;
                let msgs = (TICKS * agents * workload.messages_per_agent()) as u32;
                assert_eq!((g.counters.errors, g.counters.requests), (0, total));
                assert_eq!((g.counters.routed, g.counters.received), (msgs, msgs));
                if matches!(workload, Workload::Synthetic | Workload::NpcMinds) && agents == 4096 {
                    for action in 0..4 {
                        assert!(g.minds.iter().any(|m| m[3] == action), "{cfg:?}: nobody chose action {action}");
                    }
                }
                assert_eq!(g.minds.iter().map(|m| m[1]).sum::<u32>(), msgs);
            }
        }
    }
}

#[test]
fn cpu_threads_agree() {
    let ctx = Ctx::new().unwrap();
    for workload in ALL {
        let cfg = Config { agents: 1024, workload, wire: Wire::Json, host_permille: 10 };
        same(&cpu(&ctx, cfg, 1), &cpu(&ctx, cfg, 4), "threads");
    }
}

#[test]
fn batching_wire_and_host_timing_do_not_change_history() {
    let ctx = Ctx::new().unwrap();
    for wire in [Wire::Packet, Wire::Json] {
        let cfg = Config { agents: 4096, workload: Workload::Synthetic, wire, host_permille: 10 };
        let c = cpu(&ctx, cfg, 1);
        assert!(c.counters.host > 0 && c.minds.iter().any(|m| m[2] != 0));
        for p in [plan(1, 1), plan(1, 2), plan(16, 1), plan(16, 2), plan(32, 2)] {
            same(&gpu(&ctx, cfg, p), &c, &format!("{p:?}"));
        }
    }
    let f = |wire| gpu(&ctx, Config { agents: 4096, workload: Workload::NpcMinds, wire, host_permille: 0 }, plan(8, 2)).fingerprint();
    assert_eq!(f(Wire::Packet), f(Wire::Json));
}

#[test]
fn largest_population() {
    let ctx = Ctx::new().unwrap();
    let cfg = Config { agents: 65536, workload: Workload::Messages, wire: Wire::Packet, host_permille: 0 };
    same(&gpu(&ctx, cfg, plan(4, 2)), &cpu(&ctx, cfg, 4), "65536 agents");
}
