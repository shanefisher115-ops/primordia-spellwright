//! GPU engine for the Synthetic Civilization. Agents, messages, routing, tools and
//! memories stay in device-local memory the CPU cannot map; a batch of ticks is one
//! pre-recorded command buffer. The CPU submits batches, answers host calls, and
//! receives snapshots. See shaders/civ_*.comp for the glyphs.

use crate::civ::*;
use crate::host_spells;
use crate::reliquary::{self, Reliquary};
use ash::vk;
use std::error::Error;
use std::time::{Duration, Instant};

type Res<T> = Result<T, Box<dyn Error>>;

pub struct Ctx {
    _entry: ash::Entry,
    pub instance: ash::Instance,
    pub physical: vk::PhysicalDevice,
    pub name: String,
    device: ash::Device,
    queue: vk::Queue,
    family: u32,
    mem: vk::PhysicalDeviceMemoryProperties,
    ts_ns: f64,
}

impl Ctx {
    /// Prefers a compute-only queue family, so the desktop keeps the graphics queue.
    pub fn new() -> Res<Self> {
        unsafe {
            let entry = ash::Entry::load()?;
            let app = vk::ApplicationInfo::default().application_name(c"primordia-civ").api_version(vk::API_VERSION_1_2);
            let instance = entry.create_instance(&vk::InstanceCreateInfo::default().application_info(&app), None)?;
            let devices = instance.enumerate_physical_devices()?;
            let forced = std::env::var("SPELLWRIGHT_DEVICE").ok().and_then(|s| s.parse::<usize>().ok());
            let kind = |pd: vk::PhysicalDevice| instance.get_physical_device_properties(pd).device_type;
            let physical = match forced {
                Some(i) => *devices.get(i).ok_or("SPELLWRIGHT_DEVICE out of range")?,
                None => devices
                    .iter()
                    .copied()
                    .find(|&d| kind(d) == vk::PhysicalDeviceType::DISCRETE_GPU)
                    .or(devices.first().copied())
                    .ok_or("no Vulkan device")?,
            };
            let fams = instance.get_physical_device_queue_family_properties(physical);
            let graphics = std::env::var("CIV_QUEUE").is_ok_and(|q| q == "graphics");
            let usable = |f: &vk::QueueFamilyProperties| f.queue_flags.contains(vk::QueueFlags::COMPUTE) && f.timestamp_valid_bits == 64;
            let family = fams
                .iter()
                .position(|f| usable(f) && f.queue_flags.contains(vk::QueueFlags::GRAPHICS) == graphics)
                .or_else(|| fams.iter().position(usable))
                .ok_or("no compute queue with 64-bit timestamps")? as u32;
            let props = instance.get_physical_device_properties(physical);
            let prio = [1.0f32];
            let qi = [vk::DeviceQueueCreateInfo::default().queue_family_index(family).queue_priorities(&prio)];
            let device = instance.create_device(physical, &vk::DeviceCreateInfo::default().queue_create_infos(&qi), None)?;
            Ok(Self {
                queue: device.get_device_queue(family, 0),
                mem: instance.get_physical_device_memory_properties(physical),
                name: props.device_name_as_c_str()?.to_string_lossy().into_owned(),
                ts_ns: props.limits.timestamp_period as f64,
                _entry: entry,
                instance,
                physical,
                device,
                family,
            })
        }
    }

    /// The two host tools' answers (pipelineInfo, listDevices).
    pub fn host_text(&self, spell: u32) -> String {
        if spell == HOST_BASE {
            let p = unsafe { self.instance.get_physical_device_properties(self.physical) };
            format!("glyphs emit,parse,scan,tools,apply on {} maxInvocations={}", self.name, p.limits.max_compute_work_group_invocations)
        } else {
            host_spells::list_devices_on(&self.instance, self.physical)
        }
    }
}

impl Drop for Ctx {
    fn drop(&mut self) {
        unsafe {
            let _ = self.device.device_wait_idle();
            self.device.destroy_device(None);
            self.instance.destroy_instance(None);
        }
    }
}

/// A buffer in device-local memory, preferably a type the CPU cannot even map.
struct Vault {
    buffer: vk::Buffer,
    memory: vk::DeviceMemory,
    size: u64,
    hidden: bool,
}

impl Vault {
    unsafe fn new(ctx: &Ctx, size: usize) -> Res<Self> {
        use vk::{BufferUsageFlags as U, MemoryPropertyFlags as M};
        let size = size.max(16).next_multiple_of(4) as u64;
        let info = vk::BufferCreateInfo::default().size(size).usage(U::STORAGE_BUFFER | U::TRANSFER_SRC | U::TRANSFER_DST);
        let buffer = ctx.device.create_buffer(&info, None)?;
        let req = ctx.device.get_buffer_memory_requirements(buffer);
        let types = &ctx.mem.memory_types[..ctx.mem.memory_type_count as usize];
        let find = |ok: &dyn Fn(M) -> bool| types.iter().enumerate().position(|(i, t)| req.memory_type_bits & (1 << i) != 0 && ok(t.property_flags));
        let ty = find(&|f| f.contains(M::DEVICE_LOCAL) && !f.contains(M::HOST_VISIBLE))
            .or_else(|| find(&|f| f.contains(M::DEVICE_LOCAL)))
            .ok_or("no device-local memory")?;
        let hidden = !types[ty].property_flags.contains(M::HOST_VISIBLE);
        let memory = ctx.device.allocate_memory(&vk::MemoryAllocateInfo::default().allocation_size(req.size).memory_type_index(ty as u32), None)?;
        ctx.device.bind_buffer_memory(buffer, memory, 0)?;
        Ok(Self { buffer, memory, size, hidden })
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Plan {
    pub ticks_per_batch: usize,
    /// Batches in flight, 1 or 2. With 1 the CPU waits for every batch before the next.
    pub in_flight: usize,
    /// Copy agents and minds out to the CPU at the end of every batch.
    pub snapshot: bool,
}

#[derive(Default, Debug, Clone)]
pub struct RunStats {
    pub ticks: usize,
    pub wall: Duration,
    /// Time the queue had our work on it (union of per-batch timestamp intervals).
    pub gpu_busy: Duration,
    /// CPU time used by the whole process, driver threads included.
    pub cpu: Duration,
    /// Part of `cpu` spent answering host calls.
    pub host_service: Duration,
    pub host_calls: usize,
    pub snapshots: usize,
    /// Submit-to-fence time of each batch, when paced.
    pub latency: Vec<Duration>,
    pub missed: usize,
}

const BINDINGS: usize = 14;
const PUSH: usize = 5;
const INIT: usize = 0;
const TICK: usize = 1;
const OCCUPY: usize = 2;
const EMIT: usize = 3;
const PARSE: usize = 4;
const SCAN_P: usize = 5;
const TOOLS: usize = 6;
const APPLY: usize = 7;
const HOST: usize = 8;
const MAX_TS: u32 = 32;

macro_rules! glyph {
    ($n:literal) => {
        include_bytes!(concat!(env!("OUT_DIR"), "/civ_", $n, ".spv")) as &[u8]
    };
}

pub struct Engine<'a> {
    ctx: &'a Ctx,
    cfg: Config,
    plan: Plan,
    vaults: Vec<Vault>,
    queue_sigil: Reliquary,
    host_replies: Reliquary,
    grimoire: Reliquary,
    readback: Reliquary,
    set_layout: vk::DescriptorSetLayout,
    dpool: vk::DescriptorPool,
    layout: vk::PipelineLayout,
    set: vk::DescriptorSet,
    pipelines: Vec<vk::Pipeline>,
    pool: vk::CommandPool,
    /// Tick batches for parity 0/1, then host delivery only for parity 0/1, then scratch.
    cmds: Vec<vk::CommandBuffer>,
    fences: Vec<vk::Fence>,
    qpool: vk::QueryPool,
    pub last_snapshot: Vec<Agent>,
    /// Answer host calls from text looked up once, instead of a live driver call each time.
    pub host_cache: Option<[String; 2]>,
}

impl<'a> Engine<'a> {
    pub fn new(ctx: &'a Ctx, cfg: Config, plan: Plan) -> Res<Self> {
        assert!(cfg.agents % SCAN == 0 && cfg.agents <= SCAN * SCAN && (1..=2).contains(&plan.in_flight));
        unsafe { Self::forge(ctx, cfg, plan) }
    }

    unsafe fn forge(ctx: &'a Ctx, cfg: Config, plan: Plan) -> Res<Self> {
        let dev = &ctx.device;
        let n = cfg.agents;
        let slots = n * cfg.workload.requests_per_agent();
        let slot_bytes = if cfg.wire == Wire::Json { SLOT_BYTES } else { 16 };
        let sizes = [
            32,
            n * 16,
            n * 16,
            n * MEM_PER_AGENT * 4,
            slots * slot_bytes,
            slots * slot_bytes,
            slots * 16,
            slots * 8,
            CELLS * 4,
            (3 * n + 2 * SCAN) * 4,
            slots * 8,
        ];
        let vaults = sizes.iter().map(|&s| Vault::new(ctx, s)).collect::<Res<Vec<_>>>()?;
        let st = vk::BufferUsageFlags::STORAGE_BUFFER;
        let host_cap = if cfg.host_permille > 0 { 2 * HOST_CAP } else { 1 };
        let queue_sigil = Reliquary::new(dev, &ctx.mem, 32 + host_cap * 16, st, reliquary::READBACK)?;
        let host_replies = Reliquary::new(dev, &ctx.mem, host_cap * HOST_REPLY_WORDS * 4, st, reliquary::UPLOAD)?;
        let g = inscribe();
        let grimoire = Reliquary::new(dev, &ctx.mem, g.len() * 4, st, reliquary::UPLOAD)?;
        grimoire.words_mut()[..g.len()].copy_from_slice(&g);
        let back = 32 + n * 32 + n * MEM_PER_AGENT * 4;
        let readback = Reliquary::new(dev, &ctx.mem, back, vk::BufferUsageFlags::TRANSFER_DST, reliquary::READBACK)?;

        let binds: Vec<_> = (0..BINDINGS as u32)
            .map(|b| {
                vk::DescriptorSetLayoutBinding::default()
                    .binding(b)
                    .descriptor_type(vk::DescriptorType::STORAGE_BUFFER)
                    .descriptor_count(1)
                    .stage_flags(vk::ShaderStageFlags::COMPUTE)
            })
            .collect();
        let set_layout = dev.create_descriptor_set_layout(&vk::DescriptorSetLayoutCreateInfo::default().bindings(&binds), None)?;
        let sz = [vk::DescriptorPoolSize { ty: vk::DescriptorType::STORAGE_BUFFER, descriptor_count: BINDINGS as u32 }];
        let dpool = dev.create_descriptor_pool(&vk::DescriptorPoolCreateInfo::default().max_sets(1).pool_sizes(&sz), None)?;
        let layouts = [set_layout];
        let set = dev.allocate_descriptor_sets(&vk::DescriptorSetAllocateInfo::default().descriptor_pool(dpool).set_layouts(&layouts))?[0];
        let bufs = vaults.iter().map(|v| v.buffer).chain([queue_sigil.buffer, host_replies.buffer, grimoire.buffer]);
        for (b, buffer) in bufs.enumerate() {
            let info = [vk::DescriptorBufferInfo { buffer, offset: 0, range: vk::WHOLE_SIZE }];
            let w = vk::WriteDescriptorSet::default()
                .dst_set(set)
                .dst_binding(b as u32)
                .descriptor_type(vk::DescriptorType::STORAGE_BUFFER)
                .buffer_info(&info);
            dev.update_descriptor_sets(&[w], &[]);
        }
        let push = [vk::PushConstantRange { stage_flags: vk::ShaderStageFlags::COMPUTE, offset: 0, size: (PUSH * 4) as u32 }];
        let layout = dev.create_pipeline_layout(&vk::PipelineLayoutCreateInfo::default().set_layouts(&layouts).push_constant_ranges(&push), None)?;

        let spec: [u32; 5] = [n as u32, cfg.workload as u32, (slots / n) as u32, cfg.wire as u32, cfg.host_permille];
        let spec_bytes: Vec<u8> = spec.iter().flat_map(|v| v.to_ne_bytes()).collect();
        let entries: Vec<_> = (0..5).map(|i| vk::SpecializationMapEntry { constant_id: i, offset: i * 4, size: 4 }).collect();
        let spec_info = vk::SpecializationInfo::default().map_entries(&entries).data(&spec_bytes);
        let sources = [
            glyph!("init"), glyph!("tick"), glyph!("occupy"), glyph!("emit"), glyph!("parse"),
            glyph!("scan"), glyph!("tools"), glyph!("apply"), glyph!("host"),
        ];
        let mut pipelines = Vec::new();
        for src in sources {
            let code = ash::util::read_spv(&mut std::io::Cursor::new(src))?;
            let module = dev.create_shader_module(&vk::ShaderModuleCreateInfo::default().code(&code), None)?;
            let stage = vk::PipelineShaderStageCreateInfo::default()
                .stage(vk::ShaderStageFlags::COMPUTE)
                .module(module)
                .name(c"main")
                .specialization_info(&spec_info);
            let info = vk::ComputePipelineCreateInfo::default().stage(stage).layout(layout);
            pipelines.push(dev.create_compute_pipelines(vk::PipelineCache::null(), &[info], None).map_err(|(_, e)| e)?[0]);
            dev.destroy_shader_module(module, None);
        }
        let pool = dev.create_command_pool(
            &vk::CommandPoolCreateInfo::default()
                .queue_family_index(ctx.family)
                .flags(vk::CommandPoolCreateFlags::RESET_COMMAND_BUFFER),
            None,
        )?;
        let cmds = dev.allocate_command_buffers(
            &vk::CommandBufferAllocateInfo::default().command_pool(pool).level(vk::CommandBufferLevel::PRIMARY).command_buffer_count(5),
        )?;
        let fences = (0..2).map(|_| dev.create_fence(&vk::FenceCreateInfo::default(), None)).collect::<Result<Vec<_>, _>>()?;
        let qpool = dev.create_query_pool(
            &vk::QueryPoolCreateInfo::default().query_type(vk::QueryType::TIMESTAMP).query_count(4 + MAX_TS),
            None,
        )?;
        let mut e = Self {
            ctx, cfg, plan, vaults, queue_sigil, host_replies, grimoire, readback, set_layout, dpool, layout, set, pipelines, pool, cmds,
            fences, qpool,
            last_snapshot: Vec::new(),
            host_cache: None,
        };
        for p in 0..2 {
            e.record_batch(p)?;
            e.record_delivery(p)?;
        }
        e.reset()?;
        Ok(e)
    }

    /// True if every civilization buffer is in memory the CPU cannot map.
    pub fn hidden_from_cpu(&self) -> bool {
        self.vaults.iter().all(|v| v.hidden)
    }
    pub fn vault_bytes(&self) -> u64 {
        self.vaults.iter().map(|v| v.size).sum()
    }

    unsafe fn begin(&self, c: vk::CommandBuffer) -> Res<()> {
        let dev = &self.ctx.device;
        dev.begin_command_buffer(c, &vk::CommandBufferBeginInfo::default())?;
        dev.cmd_bind_descriptor_sets(c, vk::PipelineBindPoint::COMPUTE, self.layout, 0, &[self.set], &[]);
        Ok(())
    }

    unsafe fn barrier(&self, c: vk::CommandBuffer) {
        use vk::{AccessFlags as A, PipelineStageFlags as S};
        let stages = S::COMPUTE_SHADER | S::TRANSFER;
        let b = [vk::MemoryBarrier::default()
            .src_access_mask(A::SHADER_WRITE | A::TRANSFER_WRITE)
            .dst_access_mask(A::SHADER_READ | A::SHADER_WRITE | A::TRANSFER_READ | A::TRANSFER_WRITE)];
        self.ctx.device.cmd_pipeline_barrier(c, stages, stages, vk::DependencyFlags::empty(), &b, &[], &[]);
    }

    unsafe fn to_host(&self, c: vk::CommandBuffer) {
        use vk::{AccessFlags as A, PipelineStageFlags as S};
        let b = [vk::MemoryBarrier::default().src_access_mask(A::SHADER_WRITE | A::TRANSFER_WRITE).dst_access_mask(A::HOST_READ)];
        self.ctx.device.cmd_pipeline_barrier(c, S::COMPUTE_SHADER | S::TRANSFER, S::HOST, vk::DependencyFlags::empty(), &b, &[], &[]);
    }

    unsafe fn cast(&self, c: vk::CommandBuffer, glyph: usize, push: [u32; PUSH], groups: usize) {
        let dev = &self.ctx.device;
        let bytes: Vec<u8> = push.iter().flat_map(|v| v.to_ne_bytes()).collect();
        dev.cmd_bind_pipeline(c, vk::PipelineBindPoint::COMPUTE, self.pipelines[glyph]);
        dev.cmd_push_constants(c, self.layout, vk::ShaderStageFlags::COMPUTE, 0, &bytes);
        dev.cmd_dispatch(c, groups as u32, 1, 1);
    }

    /// Records one tick. `mark` is called after each named pass, before its barrier:
    /// a timestamp after the barrier charges the next pass's work to this one (measured on AMD).
    unsafe fn record_tick(&self, c: vk::CommandBuffer, off: u32, parity: u32, mark: &mut dyn FnMut(&'static str)) {
        let dev = &self.ctx.device;
        let (n, wl) = (self.cfg.agents, self.cfg.workload);
        let k = wl.requests_per_agent();
        if wl.uses_occupancy() {
            dev.cmd_fill_buffer(c, self.vaults[8].buffer, 0, vk::WHOLE_SIZE, 0);
        }
        if wl.uses_inbox() {
            dev.cmd_fill_buffer(c, self.vaults[9].buffer, 0, (2 * n * 4) as u64, 0);
        }
        if wl.uses_occupancy() || wl.uses_inbox() {
            self.barrier(c);
        }
        if wl.uses_occupancy() {
            self.cast(c, OCCUPY, [0, 0, off, parity, 0], n.div_ceil(64));
        }
        self.cast(c, EMIT, [0, 0, off, parity, 0], (n * k).div_ceil(64));
        mark("clear+occupy+emit");
        self.barrier(c);
        self.cast(c, PARSE, [0, 0, off, parity, 0], (n * k).div_ceil(64));
        mark("parse+dispatch");
        self.barrier(c);
        if wl.uses_inbox() {
            self.cast(c, SCAN_P, [0, 0, off, parity, 0], n / SCAN);
            self.barrier(c);
            self.cast(c, SCAN_P, [0, 0, off, parity, 1], 1);
            mark("route (prefix sum)");
            self.barrier(c);
        }
        for (i, &(first, slots)) in wl.stages().iter().enumerate() {
            if i > 0 {
                self.barrier(c);
            }
            self.cast(c, TOOLS, [first as u32, slots as u32, off, parity, 0], (slots * n).div_ceil(64));
        }
        mark("tools+serialize");
        self.barrier(c);
        self.cast(c, APPLY, [0, 0, off, parity, 0], n.div_ceil(64));
        mark("read replies+inbox");
        self.barrier(c);
    }

    unsafe fn record_batch(&self, p: u32) -> Res<()> {
        let dev = &self.ctx.device;
        let c = self.cmds[p as usize];
        self.begin(c)?;
        dev.cmd_reset_query_pool(c, self.qpool, p * 2, 2);
        dev.cmd_write_timestamp(c, vk::PipelineStageFlags::TOP_OF_PIPE, self.qpool, p * 2);
        self.barrier(c);
        if self.cfg.host_permille > 0 {
            self.cast(c, HOST, [0, 0, 0, p, 0], HOST_CAP / 64);
            self.barrier(c);
        }
        // Queueing new host calls may overwrite entries only after delivery read them: the barrier above.
        for t in 0..self.plan.ticks_per_batch {
            self.record_tick(c, t as u32, p, &mut |_| {});
        }
        self.cast(c, TICK, [0, 0, self.plan.ticks_per_batch as u32, 0, 0], 1);
        self.barrier(c);
        if self.plan.snapshot {
            let n = self.cfg.agents as u64;
            let copy = |v: usize, at: u64| {
                let r = [vk::BufferCopy { src_offset: 0, dst_offset: at, size: n * 16 }];
                dev.cmd_copy_buffer(c, self.vaults[v].buffer, self.readback.buffer, &r);
            };
            copy(1, 32);
            copy(2, 32 + n * 16);
        }
        self.to_host(c);
        dev.cmd_write_timestamp(c, vk::PipelineStageFlags::BOTTOM_OF_PIPE, self.qpool, p * 2 + 1);
        dev.end_command_buffer(c)?;
        Ok(())
    }

    unsafe fn record_delivery(&self, p: u32) -> Res<()> {
        let c = self.cmds[2 + p as usize];
        self.begin(c)?;
        self.barrier(c);
        self.cast(c, HOST, [0, 0, 0, p, 0], HOST_CAP / 64);
        self.barrier(c);
        self.ctx.device.end_command_buffer(c)?;
        Ok(())
    }

    unsafe fn submit(&self, c: vk::CommandBuffer, fence: vk::Fence) -> Res<()> {
        let cmds = [c];
        Ok(self.ctx.device.queue_submit(self.ctx.queue, &[vk::SubmitInfo::default().command_buffers(&cmds)], fence)?)
    }

    unsafe fn wait(&self, fence: vk::Fence) -> Res<()> {
        self.ctx.device.wait_for_fences(&[fence], true, u64::MAX)?;
        Ok(self.ctx.device.reset_fences(&[fence])?)
    }

    /// Records into the scratch command buffer, runs it and waits.
    unsafe fn once(&self, f: impl FnOnce(vk::CommandBuffer)) -> Res<()> {
        let c = self.cmds[4];
        self.begin(c)?;
        f(c);
        self.ctx.device.end_command_buffer(c)?;
        self.submit(c, self.fences[0])?;
        self.wait(self.fences[0])
    }

    /// Back to tick 0: the GPU seeds every agent and memory itself.
    pub fn reset(&mut self) -> Res<()> {
        self.queue_sigil.words_mut()[..8].fill(0);
        unsafe {
            self.once(|c| {
                for v in &self.vaults {
                    self.ctx.device.cmd_fill_buffer(c, v.buffer, 0, vk::WHOLE_SIZE, 0);
                }
                self.barrier(c);
                self.cast(c, INIT, [0; PUSH], self.cfg.agents.div_ceil(64));
                self.barrier(c);
            })
        }
    }

    /// Answers the host calls queued by the last batch that used region `p`.
    fn serve(&self, p: usize, stats: &mut RunStats) -> Res<()> {
        if self.cfg.host_permille == 0 {
            return Ok(());
        }
        let t = Instant::now();
        let hq = self.queue_sigil.words_mut();
        let n = hq[p] as usize;
        if hq[4] != 0 || n > HOST_CAP {
            return Err("host-call queue overflow: use fewer ticks per batch".into());
        }
        let out = self.host_replies.words_mut();
        for q in 0..n {
            let at = 8 + (p * HOST_CAP + q) * 4;
            let (agent, spell) = (hq[at + 2], hq[at + 3]);
            let text = match &self.host_cache {
                Some(c) => host_reply(agent, &c[(spell - HOST_BASE) as usize]),
                None => host_reply(agent, &self.ctx.host_text(spell)),
            };
            assert!(text.len() <= (HOST_REPLY_WORDS - 1) * 4, "host reply too long");
            let base = (p * HOST_CAP + q) * HOST_REPLY_WORDS;
            out[base] = text.len() as u32;
            for (w, b) in text.chunks(4).enumerate() {
                let mut x = [0u8; 4];
                x[..b.len()].copy_from_slice(b);
                out[base + 1 + w] = u32::from_le_bytes(x);
            }
        }
        hq[p] = 0;
        hq[2 + p] = n as u32;
        stats.host_calls += n;
        stats.host_service += t.elapsed();
        Ok(())
    }

    /// Runs `ticks` ticks (a multiple of the batch size). With `hz`, batches start on that beat.
    pub fn run(&mut self, ticks: usize, hz: Option<f64>) -> Res<RunStats> {
        assert!(ticks % self.plan.ticks_per_batch == 0);
        let batches = ticks / self.plan.ticks_per_batch;
        let depth = self.plan.in_flight;
        let mut s = RunStats { ticks, ..Default::default() };
        let mut spans: Vec<[u64; 2]> = Vec::with_capacity(batches);
        let cpu0 = process_cpu();
        let start = Instant::now();
        unsafe {
            for b in 0..batches {
                let p = b % depth;
                if b >= depth {
                    self.finish(p, &mut s, &mut spans)?;
                }
                if let Some(hz) = hz {
                    let due = start + Duration::from_secs_f64(b as f64 / hz);
                    let now = Instant::now();
                    if due > now {
                        std::thread::sleep(due - now);
                    }
                }
                let t = Instant::now();
                self.submit(self.cmds[p], self.fences[p])?;
                if let Some(hz) = hz {
                    // Paced runs wait here, so latency is submit to fence.
                    self.ctx.device.wait_for_fences(&[self.fences[p]], true, u64::MAX)?;
                    s.latency.push(t.elapsed());
                    s.missed += (Instant::now() > start + Duration::from_secs_f64((b + 1) as f64 / hz)) as usize;
                }
            }
            for b in batches.saturating_sub(depth)..batches {
                self.finish(b % depth, &mut s, &mut spans)?;
            }
            if self.cfg.host_permille > 0 {
                for p in 0..depth {
                    self.submit(self.cmds[2 + p], self.fences[0])?;
                    self.wait(self.fences[0])?;
                    self.queue_sigil.words_mut()[2 + p] = 0;
                }
            }
        }
        s.wall = start.elapsed();
        s.cpu = process_cpu().saturating_sub(cpu0);
        let mut last = 0u64;
        let mut busy = 0u64;
        for [a, b] in spans {
            let a = a.max(last);
            busy += b.saturating_sub(a);
            last = last.max(b);
        }
        s.gpu_busy = Duration::from_secs_f64(busy as f64 * self.ctx.ts_ns * 1e-9);
        Ok(s)
    }

    unsafe fn finish(&mut self, p: usize, s: &mut RunStats, spans: &mut Vec<[u64; 2]>) -> Res<()> {
        self.wait(self.fences[p])?;
        let mut ts = [0u64; 2];
        self.ctx.device.get_query_pool_results(self.qpool, p as u32 * 2, &mut ts, vk::QueryResultFlags::TYPE_64)?;
        spans.push(ts);
        self.serve(p, s)?;
        if self.plan.snapshot {
            let n = self.cfg.agents;
            self.last_snapshot.clear();
            // Agent is 16 plain bytes, laid out as the glyphs write it.
            let src = std::slice::from_raw_parts(self.readback.bytes().as_ptr().add(32) as *const Agent, n);
            self.last_snapshot.extend_from_slice(src);
            s.snapshots += 1;
        }
        Ok(())
    }

    /// Mean GPU time per pass over `samples` ticks, with timestamps between passes.
    pub fn profile(&mut self, samples: usize) -> Res<Vec<(&'static str, Duration)>> {
        let mut total: Vec<(&'static str, f64)> = Vec::new();
        for _ in 0..samples {
            let mut names: Vec<&'static str> = Vec::new();
            unsafe {
                self.once(|c| {
                    let dev = &self.ctx.device;
                    dev.cmd_reset_query_pool(c, self.qpool, 4, MAX_TS);
                    dev.cmd_write_timestamp(c, vk::PipelineStageFlags::BOTTOM_OF_PIPE, self.qpool, 4);
                    self.record_tick(c, 0, 0, &mut |name| {
                        names.push(name);
                        dev.cmd_write_timestamp(c, vk::PipelineStageFlags::BOTTOM_OF_PIPE, self.qpool, 4 + names.len() as u32);
                    });
                    self.cast(c, TICK, [0, 0, 1, 0, 0], 1);
                    self.barrier(c);
                })?;
                let mut ts = vec![0u64; names.len() + 1];
                self.ctx.device.get_query_pool_results(self.qpool, 4, &mut ts, vk::QueryResultFlags::TYPE_64)?;
                if total.is_empty() {
                    total = names.iter().map(|n| (*n, 0.0)).collect();
                }
                for (i, t) in total.iter_mut().enumerate() {
                    t.1 += (ts[i + 1] - ts[i]) as f64 * self.ctx.ts_ns;
                }
            }
        }
        Ok(total.into_iter().map(|(n, ns)| (n, Duration::from_secs_f64(ns * 1e-9 / samples as f64))).collect())
    }

    /// Copies the whole civilization out (not part of any timed run).
    pub fn state(&mut self) -> Res<State> {
        let n = self.cfg.agents;
        let mem = n * MEM_PER_AGENT;
        unsafe {
            self.once(|c| {
                self.barrier(c);
                let mut at = 0;
                for v in &self.vaults[..4] {
                    let size = if at == 0 { 32 } else { v.size };
                    let r = [vk::BufferCopy { src_offset: 0, dst_offset: at, size }];
                    self.ctx.device.cmd_copy_buffer(c, v.buffer, self.readback.buffer, &r);
                    at += size;
                }
                self.to_host(c);
            })?;
        }
        let w = self.readback.words();
        let agents = w[8..8 + n * 4].chunks_exact(4).map(|a| Agent {
            id: a[0],
            energy: a[1] as u16,
            location: (a[1] >> 16) as u16,
            target: a[2] as u16,
            pad: (a[2] >> 16) as u16,
            memory_slot: a[3],
        });
        Ok(State {
            counters: Counters { ticks: w[0], errors: w[1], requests: w[2], routed: w[3], received: w[4], reads: w[5], writes: w[6], host: w[7] },
            agents: agents.collect(),
            minds: w[8 + n * 4..8 + n * 8].chunks_exact(4).map(|m| m.try_into().unwrap()).collect(),
            memories: w[8 + n * 8..8 + n * 8 + mem].to_vec(),
        })
    }
}

impl Drop for Engine<'_> {
    fn drop(&mut self) {
        unsafe {
            let d = &self.ctx.device;
            let _ = d.device_wait_idle();
            self.fences.iter().for_each(|&f| d.destroy_fence(f, None));
            d.destroy_query_pool(self.qpool, None);
            d.destroy_command_pool(self.pool, None);
            self.pipelines.iter().for_each(|&p| d.destroy_pipeline(p, None));
            d.destroy_pipeline_layout(self.layout, None);
            d.destroy_descriptor_pool(self.dpool, None);
            d.destroy_descriptor_set_layout(self.set_layout, None);
            for v in &self.vaults {
                d.destroy_buffer(v.buffer, None);
                d.free_memory(v.memory, None);
            }
            for r in [&self.queue_sigil, &self.host_replies, &self.grimoire, &self.readback] {
                r.destroy(d);
            }
        }
    }
}

/// CPU time used by this process so far, all threads. On Windows this comes from the
/// cycle counter: GetProcessTimes only ticks every 15.6 ms.
#[cfg(windows)]
pub fn process_cpu() -> Duration {
    use std::sync::OnceLock;
    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentProcess() -> isize;
        fn QueryProcessCycleTime(process: isize, cycles: *mut u64) -> i32;
    }
    static HZ: OnceLock<f64> = OnceLock::new();
    let hz = *HZ.get_or_init(|| {
        let tsc = || unsafe { std::arch::x86_64::_rdtsc() };
        let (t, c) = (Instant::now(), tsc());
        std::thread::sleep(Duration::from_millis(200));
        (tsc() - c) as f64 / t.elapsed().as_secs_f64()
    });
    let mut cycles = 0u64;
    unsafe { QueryProcessCycleTime(GetCurrentProcess(), &mut cycles) };
    Duration::from_secs_f64(cycles as f64 / hz)
}

#[cfg(not(windows))]
pub fn process_cpu() -> Duration {
    Duration::ZERO
}
