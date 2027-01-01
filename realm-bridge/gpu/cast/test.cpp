#include "PrimordiaCastLane.h"
#ifdef CAST_VULKAN
#include "CastVulkan.h"
#endif
#include <algorithm>
#include <stdexcept>
#define REQUIRE(expr)                                                                                                  \
    do                                                                                                                 \
    {                                                                                                                  \
        if (!(expr))                                                                                                   \
            throw std::runtime_error(#expr);                                                                           \
    } while (false)
#include <chrono>
#include <iostream>
#include <thread>
using namespace CastLane;
constexpr Tier tier = Tier::Owner;
constexpr Word cap = Word(tier);
Work Sample(Word i)
{
    Work w{};
    w.sigil = 42;
    w.spell = 5;
    w.version = 1;
    w.realm = 8;
    w.kind = 4;
    w.payload = i;
    w.required = 3;
    w.granted = 7;
    w.limit = 50;
    w.used = 46;
    w.charge = 4;
    w.envelope = Digest(std::to_string(i));
    w.previous = w.expected = i ? Digest(std::to_string(i - 1)) : Hash{};
    switch (i % 7)
    {
    case 1:
        w.granted = 2;
        break;
    case 2:
        w.charge = 5;
        break;
    case 3:
        w.previous[7] ^= 1;
        break;
    case 4:
        w.used = UINT32_MAX;
        break;
    case 5:
        w.version = 0;
        break;
    }
    return w;
}
template <class Backend> std::string Sequence(Slot *slots, Backend backend)
{
    Ring ring(tier, slots);
    Journal chain;
    std::string lines;
    Word received = 0;
    constexpr Reason expected[] = {Allow, Scope, Limit, Chain, Overflow, Scope, Allow};
    for (Word n : {1, 100, 1000, 4000})
    {
        for (Word i = 0; i < n; ++i)
            REQUIRE(ring.Offer(Sample(received + i)) == Allow);
        auto status = ring.Drain(n, backend, [&](const Work &w, Reason r) {
            REQUIRE(w.payload == received && r == expected[received % 7]);
            ++received;
            return chain.Record(w, r, [&](const std::string &line) {
                lines += line;
                return true;
            });
        });
        REQUIRE(status == Allow && ring.Depth() == 0);
    }
    std::cout << "decisions=" << received << " head=" << Hex(chain.head) << std::endl;
    return lines;
}
void Faults()
{
    std::vector<Slot> slots(256);
    auto ok = Sample(0);
    Ring ring(Tier::Preview, slots.data());
    for (int i = 0; i < 256; i++)
        REQUIRE(ring.Offer(ok) == Allow);
    Journal ledger;
    std::string refused;
    for (int i = 0; i < 8; i++)
    {
        Reason r = ring.Offer(Sample(i + 1));
        REQUIRE(r == Full);
        REQUIRE(ledger.Record(Sample(i + 1), r, [&](auto line) {
            refused += line;
            return true;
        }));
    }
    REQUIRE(std::count(refused.begin(), refused.end(), '\n') == 8);
    int kept = 0;
    ring.Drain(256, Cpu, [&](auto w, Reason r) {
        REQUIRE(!w.payload && r == Allow);
        ++kept;
        return true;
    });
    REQUIRE(kept == 256);
    REQUIRE(refused.find("ring_full") != std::string::npos);
    REQUIRE(ring.Offer(ok) == Allow);
    slots[0].work.payload ^= 1;
    REQUIRE(ring.Drain(1, Cpu, [](auto w, Reason r) {
        REQUIRE(!w.payload && r == Torn);
        return true;
    }) == Torn);
    for (auto expected : {Stale, Torn, Timeout})
    {
        REQUIRE(ring.Offer(ok) == Allow);
        if (expected == Timeout)
            REQUIRE(ring.Offer(Sample(6)) == Allow);
        Reason verdict = Allow;
        ring.Drain(
            1,
            [&](Slot *s, Word i, Word n, Word capacity) {
                Cpu(s, i, n, capacity);
                if (expected == Stale)
                    s[i].generation--;
                if (expected == Torn)
                    s[i].work.realm ^= 1;
                return expected == Timeout ? Timeout : Allow;
            },
            [&](auto, Reason r) {
                verdict = r;
                return true;
            });
        REQUIRE(verdict == expected);
    }
    REQUIRE(ring.Offer(ok) == Timeout);
    REQUIRE(ring.Depth() == 1);
    REQUIRE(ring.Drain(1, Cpu, [](const Work &w, Reason r) {
        REQUIRE(w.payload == 6 && r == Timeout);
        return true;
    }) == Timeout);
    REQUIRE(ring.Depth() == 0);
    Ring end(Tier::Preview, slots.data(), UINT64_MAX);
    REQUIRE(end.Offer(ok) == Overflow);
    Ring forged(Tier::Preview, slots.data());
    REQUIRE(forged.Offer(Sample(1)) == Allow);
    Reason decision = Allow;
    forged.Drain(
        1,
        [](Slot *s, Word i, Word, Word) {
            s[i].proposal = Allow;
            s[i].echo = s[i].seal ^ 0xa531ba7du;
            return Allow;
        },
        [&](auto, Reason r) {
            decision = r;
            return true;
        });
    REQUIRE(decision == Torn && slots[0].state == Refused);
    Ring broken(Tier::Preview, slots.data());
    REQUIRE(broken.Offer(ok) == Allow);
    REQUIRE(broken.Drain(1, Cpu, [](auto, Reason) { return false; }) == Storage);
    REQUIRE(broken.Depth() == 1);
    Ring concurrent(Tier::Preview, slots.data());
    std::thread writer([&] {
        for (Word i = 0; i < 50000; ++i)
        {
            ok.payload = i;
            while (concurrent.Offer(ok) == Full)
                std::this_thread::yield();
        }
    });
    Word seen = 0;
    while (seen < 50000)
        concurrent.Drain(31, Cpu, [&](auto w, Reason r) {
            REQUIRE(r == Allow && w.payload == seen++);
            return true;
        });
    writer.join();
    std::cout << "CPU faults and SPSC passed\n";
}
#ifdef CAST_VULKAN
template <class Backend> double Time(Ring &ring, Backend backend, const std::vector<Work> &input)
{
    using Clock = std::chrono::steady_clock;
    auto start = Clock::now();
    for (auto &w : input)
        REQUIRE(ring.Offer(w) == Allow);
    Word count = 0;
    auto result = ring.Drain(Word(input.size()), backend, [&](const Work &, Reason r) {
        REQUIRE(r != Torn && r != Stale);
        ++count;
        return true;
    });
    REQUIRE(result == Allow && count == input.size());
    return std::chrono::duration<double, std::micro>(Clock::now() - start).count();
}
#endif
int main(int argc, char **argv)
{
    Faults();
    std::vector<Slot> storage(cap);
    auto cpu = Sequence(storage.data(), Route{});
    REQUIRE(cpu.find("cd2bfa9c70b49ff2beb6124a6dc554e6634a4ff7b56f404adcce29a7991109c5") != std::string::npos);
#ifdef CAST_VULKAN
    if (argc < 2)
        return 0;
    Vulkan device;
    device.Init(tier, argv[1]);
    auto gpu = [&](auto... args) { return device.Run(args...); };
    auto actual = Sequence(device.slots, gpu);
    REQUIRE(cpu == actual);
    Ring a(tier, storage.data()), b(tier, device.slots);
    for (Word n : {1, 100, 1000, 4000})
    {
        std::vector<Work> input;
        for (Word i = 0; i < n; ++i)
            input.push_back(Sample(i));
        std::vector<double> x, y;
        for (int i = -10; i < 101; i++)
        {
            double u, v;
            if (i % 2)
            {
                u = Time(a, Cpu, input);
                v = Time(b, gpu, input);
            }
            else
            {
                v = Time(b, gpu, input);
                u = Time(a, Cpu, input);
            }
            if (i >= 0)
            {
                x.push_back(u);
                y.push_back(v);
            }
        }
        std::sort(x.begin(), x.end());
        std::sort(y.begin(), y.end());
        std::cout << "batch=" << n << " CPU us p50/p95 " << x[50] << "/" << x[95] << " items/s " << 1e6 * n / x[50]
                  << " GPU us p50/p95 " << y[50] << "/" << y[95] << " items/s " << 1e6 * n / y[50]
                  << " route=" << (x[50] <= y[50] ? "CPU" : "GPU") << std::endl;
    }
#endif
}
