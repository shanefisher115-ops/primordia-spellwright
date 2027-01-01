# Lane 7 cast validation

**CPU wins all four measured batch sizes on the AMD integrated GPU.** There was no crossover at 1, 100, 1,000 or 4,000 items. The owner profile's GPU allow-list is empty. Unmeasured sizes and Vulkan-disabled builds also use the CPU. The standalone Vulkan target forces real hardware dispatch for parity and timing. The Unreal worker uses the reference path and requires no Vulkan loader.

**GPU verdicts are advisory.** The CPU independently checks every proposal, makes the admission or refusal decision and writes the durable receipt. GPU output alone cannot commit a mutation.

## Owner measurements

AMD Radeon(TM) Graphics (1002:1636), AMD 26.5.2, Vulkan 1.3.260, Windows x64, MSVC Release. Each row uses 10 warmups then 101 paired samples, alternating order. Times are microseconds per batch. Throughput is items per second at median latency.

| Batch | CPU p50 | CPU p95 | CPU items/s | Vulkan p50 | Vulkan p95 | Vulkan items/s | Route |
|---:|---:|---:|---:|---:|---:|---:|:---|
| 1 | 0.3 | 0.7 | 3,333,330 | 88.5 | 119.8 | 11,299 | CPU |
| 100 | 21.8 | 34.2 | 4,587,160 | 171.8 | 327.8 | 582,072 | CPU |
| 1,000 | 212.8 | 296.8 | 4,699,250 | 794.1 | 1,172.5 | 1,259,290 | CPU |
| 4,000 | 887.6 | 1,385.0 | 4,506,530 | 1,756.1 | 3,103.6 | 2,277,770 | CPU |

This measures offer through CPU verdict consumption, including slot integrity checks, both transfers, submission, timeline wait and CPU verification. Inputs are prebuilt. Serialization, disk flush, game actions and device setup are excluded. Single-item figures are sensitive to timer granularity. These are validation rates, not durable cast rates.

The first dispatch used 64 invocations per workgroup. AMD shader statistics returned **0 bytes scratch** (the available stack/spill metric) and 0 bytes LDS both before and after. Vulkan exposes no distinct compute call-stack size here. EXT_memory_budget reported the same usage/budget in bytes at both points, after allocation.

| Heap | Before | After |
|---|---:|---:|
| Device local | 720896 / 765041024 | 720896 / 765041024 |
| Host | 720896 / 7364516352 | 720896 / 7364516352 |
| Shared device local | 0 / 255013680 | 0 / 255013680 |

## Ownership and failure handling

* Preview 256, Standard 1,024 and Owner 4,096 are fixed SPSC tiers. A producer publishes Ready by release-storing its next sequence. The consumer acquires that cursor, claims a prefix and releases the consumer cursor only after the sink succeeds. Terminal Done or Refused slots become reusable on that release. Slots start Empty. A listener never participates in reclamation.
* A 176-byte slot contains sequence, generation, fixed metadata, two link digests, policy operands and a proposal. The CPU retains an independent copy. Only the claimed ranges cross the device boundary, split at wrap. Cached coherent staging is mirrored to a device-local SSBO. Host signal, transfer wait, compute barriers, readback, device signal and host wait use alternating timeline values. Timeout quarantines the mapping. The shader compares chain links, tests capability inclusion and checks unsigned addition and limits. It cannot write a receipt. The CPU checks the complete input and recomputes the decision even for a matching echo.
* The Unreal game thread offers one admission after Jules approves. A serialized task pipe journals decisions in offer order, including direct ring_full refusals. A full queue cannot consume a slot for its own refusal. Admission callbacks are polled on tick. The Executor starts only after the CPU has flushed the admission receipt. Shutdown drains the pipe. The receipt status describes acceptance of that phase. Actual run success or failure is a separate phase. Each world has its own JSONL chain in Saved/CastReceipts.
* The Unreal adapter maps the current DSL to version 1, uses CRC32 name IDs (first sigil, or spell name if absent), a GUID-derived payload reference, SHA-256 of the GUID and canonical DSL, and the Jules approval bit. The admission limit counts active and pending casts. IDs are lookup hints, never authorization. The portable validator accepts caller-supplied capability masks, prior totals and expected link digests. It does not load a remote registry or rehash arbitrary payloads on the GPU.
* The display history remains independent. ReadCastEvents reports per-reader gaps. Resync from the receipt path on a worker, verify the chain and resume at a fresh cursor. GetCastMissed aggregates observed gaps across readers. GetCastRingDepth and GetLastCastRefusal are snapshot reads. Free-form messages and targets stay out of the display buffer.

## Reproduce

From this directory, use CMake 3.21+, C++20 and OpenSSL. With the UE 5.4 Windows toolchain, add `-DUE_OPENSSL="C:/Program Files/Epic Games/UE_5.4/Engine/Source/ThirdParty/OpenSSL/1.1.1t"` to each configure command.

```sh
cmake -S . -B build-cpu -DCAST_VULKAN=OFF
cmake --build build-cpu --config Release
ctest --test-dir build-cpu -C Release -V
cmake -S . -B build-vk -DCAST_VULKAN=ON
cmake --build build-vk --config Release
ctest --test-dir build-vk -C Release -V
```

The Vulkan proof requires the SDK, glslc, an AMD integrated GPU with timeline semaphores and cached coherent host memory. Tests compare the complete serialized receipts for 5,101 mixed inputs, including a wrapped dispatch. Both paths ended at `cd2bfa9c70b49ff2beb6124a6dc554e6634a4ff7b56f404adcce29a7991109c5`. Fault tests inject timeout and corruption. The CPU-only build exercises the listener, concurrent handoff, refusal and integrity cases without a Vulkan dependency.


## Live proof

UE 5.4.4 Editor ran the branch plugin in an isolated Windows project with a game world and NullRHI. The installed PrimordiaRealms project was left untouched. This branch includes its UE 5.4-compatible world-tick telemetry hook because the original hook referenced a missing delegate.

```powershell
UnrealEditor-Cmd.exe <project>.uproject '-ExecCmds=Automation RunTests Primordia.Executor+Primordia.LiveCast+Primordia.CastPressure' '-TestExit=Automation Test Queue Empty' -unattended -nullrhi -nosplash -nosound -NoP4 -NoAsyncLoadingThread
node verify.mjs ../../../evidence/lane-7/witness.jsonl
node verify.mjs ../../../evidence/lane-7/pressure.jsonl
```

All three tests succeeded. Jules approved the witness spell under 12 rules. The live world.log step completed with four events, zero missed and four receipts. The separate pressure test held the consumer while submitting 264 items. It delivered 256 admissions and eight ring_full refusals. The kernel-contract verifier validated all 268 receipt hashes and previous links across the two files. Each world starts from a zero head. A new live cast has a new GUID and therefore a new head.

[Automation output](../../../evidence/lane-7/unreal.txt) · [Vulkan run](../../../evidence/lane-7/vulkan-ON.txt) · [CPU-only run](../../../evidence/lane-7/vulkan-OFF.txt) · [Live receipts](../../../evidence/lane-7/witness.jsonl) · [Pressure receipts](../../../evidence/lane-7/pressure.jsonl)
