#pragma once
#include <array>
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <openssl/sha.h>
#include <string>
#include <vector>

namespace CastLane
{
using Word = std::uint32_t;
using Ticket = std::uint64_t;
using Hash = std::array<Word, 8>;
inline Hash Digest(const std::string &input)
{
    Hash h{};
    SHA256(reinterpret_cast<const unsigned char *>(input.data()), input.size(),
           reinterpret_cast<unsigned char *>(h.data()));
    return h;
}
inline std::string Hex(const Hash &h)
{
    constexpr char digits[] = "0123456789abcdef";
    std::string out;
    auto bytes = reinterpret_cast<const unsigned char *>(h.data());
    for (size_t i = 0; i < 32; ++i)
    {
        out += digits[bytes[i] >> 4];
        out += digits[bytes[i] & 15];
    }
    return out;
}
enum class Tier : Word
{
    Preview = 256,
    Standard = 1024,
    Owner = 4096
};
// Benchmark policy for AMD 0x1636. Unknown sizes stay on the reference path.
inline constexpr std::array<Word, 0> GpuWins{};
enum State : Word
{
    Empty,
    Ready,
    Claimed,
    Done,
    Refused
};
enum Reason : Word
{
    Allow,
    Scope,
    Limit,
    Chain,
    Overflow,
    Stale,
    Torn,
    Timeout,
    Full,
    Policy,
    Device,
    Storage
};
inline const char *Name(Reason r)
{
    constexpr const char *names[] = {"ok",        "capability_scope", "limit_exceeded", "hash_chain",
                                     "overflow",  "stale_generation", "torn_slot",      "fence_timeout",
                                     "ring_full", "policy_refused",   "device_error",   "receipt_error"};
    return names[r];
}
// Immutable, pointer-free wire format. Links are SHA-256 digests supplied by
// the envelope and the trusted CPU chain head respectively.
struct Work
{
    Hash envelope{}, previous{}, expected{};
    Word sigil{}, spell{}, version{}, realm{}, kind{}, payload{}, required{}, granted{}, used{}, charge{}, limit{},
        phase{};
};
struct Slot
{
    Ticket sequence{}, generation{};
    Work work{};
    Word state{}, seal{}, proposal{}, echo{};
};
static_assert((Word(Tier::Preview) & (Word(Tier::Preview) - 1)) == 0);
static_assert((Word(Tier::Standard) & (Word(Tier::Standard) - 1)) == 0);
static_assert((Word(Tier::Owner) & (Word(Tier::Owner) - 1)) == 0);
static_assert(sizeof(Work) == 144 && sizeof(Slot) == 176 && offsetof(Slot, state) == 160);
static_assert(std::atomic<Ticket>::is_always_lock_free);
inline Word Seal(const Slot &slot)
{
    Word h = 2166136261u;
    for (size_t i = 0; i < offsetof(Slot, state); ++i)
        h = (h ^ reinterpret_cast<const unsigned char *>(&slot)[i]) * 16777619u;
    return h;
}
inline Reason Reference(const Work &w)
{
    if (w.previous != w.expected)
        return Chain;
    if (!w.version || !w.required || (w.required & w.granted) != w.required)
        return Scope;
    if (w.charge > UINT32_MAX - w.used)
        return Overflow;
    return w.used + w.charge > w.limit ? Limit : Allow;
}
// One producer, one consumer. The consumer never publishes a free slot
// until the CPU sink has acknowledged the durable decision.
class Ring
{
    const Ticket capacity;
    Slot *slots;
    alignas(64) std::atomic<Ticket> producer{0};
    alignas(64) std::atomic<Ticket> consumer{0};
    std::atomic<Reason> stopped{Allow};
    std::vector<Slot> original;

  public:
    Ring(Tier size, Slot *staging, Ticket start = 0)
        : capacity(static_cast<Word>(size)), slots(staging), producer(start), consumer(start), original(capacity)
    {
    }
    Ticket Depth() const
    {
        auto tail = consumer.load(std::memory_order_acquire);
        auto head = producer.load(std::memory_order_acquire);
        return head - tail > capacity ? capacity : head - tail;
    }
    // A rejected admission goes directly to the CPU journal, outside the
    // saturated ring. The caller must preserve its position in admission order.
    [[nodiscard]] Reason Offer(const Work &w)
    {
        if (const Reason failure = stopped.load(std::memory_order_acquire); failure != Allow)
            return failure;
        auto p = producer.load(std::memory_order_relaxed);
        if (p == UINT64_MAX)
            return Overflow;
        if (p - consumer.load(std::memory_order_acquire) >= capacity)
            return Full;
        Slot &s = slots[p & (capacity - 1)];
        Slot &saved = original[p & (capacity - 1)];
        saved = {p, p / capacity, w, Ready};
        saved.seal = Seal(saved);
        s = saved;
        producer.store(p + 1, std::memory_order_release);
        return Allow;
    }
    template <class Dispatch, class Sink> Reason Drain(Word maxCount, Dispatch dispatch, Sink sink)
    {
        // A lost fence quarantines the mapping. Later queued requests can
        // still receive a refusal from the immutable CPU copies.
        Reason fault = stopped.load(std::memory_order_acquire);
        if (fault == Storage)
            return Storage;
        auto c = consumer.load(std::memory_order_relaxed);
        auto available = producer.load(std::memory_order_acquire) - c;
        Word n = available < maxCount ? static_cast<Word>(available) : maxCount;
        if (!n)
            return Allow;
        auto at = [&](Word i) -> Slot & { return slots[(c + i) & (capacity - 1)]; };
        const bool quarantined = fault == Device || fault == Timeout;
        for (Word i = 0; !quarantined && i < n; ++i)
        {
            Slot &s = at(i);
            Slot &saved = original[(c + i) & (capacity - 1)];
            if (s.generation != (c + i) / capacity)
                fault = Stale;
            else if (s.sequence != c + i || s.state != Ready || std::memcmp(&s, &saved, sizeof(Slot)))
                fault = Torn;
            s.state = Claimed;
            saved.state = Claimed;
        }
        if (fault == Allow)
            fault = dispatch(slots, Word(c & (capacity - 1)), n, Word(capacity));
        // On an indeterminate device completion never touch mapped bytes again.
        if (fault == Timeout || fault == Device)
            stopped.store(fault, std::memory_order_release);
        for (Word i = 0; i < n; ++i)
        {
            const Slot &saved = original[(c + i) & (capacity - 1)];
            Reason r = fault;
            if (r == Allow)
            {
                Slot &s = at(i);
                r = Reference(saved.work);
                if (s.generation != saved.generation)
                    r = Stale;
                else if (std::memcmp(&s, &saved, offsetof(Slot, proposal)) || s.proposal != Word(r) ||
                         s.echo != (s.seal ^ s.proposal ^ 0xa531ba7du))
                    r = Torn;
            }
            if (!sink(saved.work, r))
            {
                stopped.store(Storage, std::memory_order_release);
                return Storage;
            }
            if (fault != Timeout && fault != Device)
                at(i).state = r == Allow ? Done : Refused;
        }
        consumer.store(c + n, std::memory_order_release);
        return fault;
    }
};
inline Reason Cpu(Slot *slots, Word first, Word count, Word cap)
{
    for (Word i = 0; i < count; ++i)
    {
        auto &s = slots[(first + i) & (cap - 1)];
        s.proposal = Reference(s.work);
        s.echo = s.seal ^ s.proposal ^ 0xa531ba7du;
    }
    return Allow;
}
struct Route
{
    using Backend = Reason (*)(void *, Slot *, Word, Word, Word);
    void *context = nullptr;
    Backend dispatch = nullptr;
    Reason operator()(Slot *slots, Word first, Word n, Word cap) const
    {
        if (dispatch)
            for (Word size : GpuWins)
                if (n == size)
                    return dispatch(context, slots, first, n, cap);
        return Cpu(slots, first, n, cap);
    }
};
// Canonical kernel/1 JSON. Only integer fields, fixed tokens and hex
// hashes enter the serializer. Advance the head only after durable append.
struct Journal
{
    Hash head{};
    template <class Append> bool Record(const Work &w, Reason r, Append append)
    {
        using std::to_string;
        auto body = std::string("{\"charge\":") + to_string(r == Allow ? w.charge : 0) +
                    ",\"grimoireVersion\":" + to_string(w.version) + ",\"intent\":\"cast." + to_string(w.kind) +
                    "\",\"payloadHash\":\"" + Hex(w.envelope) + "\",\"payloadRef\":" + to_string(w.payload) +
                    ",\"phase\":" + to_string(w.phase) + ",\"prevHash\":\"" + Hex(head) +
                    "\",\"realm\":" + to_string(w.realm) + ",\"reason\":\"" + Name(r) +
                    "\",\"schema\":\"primordia.kernel/1\",\"sigilId\":\"" + to_string(w.sigil) + "\",\"spellId\":\"" +
                    to_string(w.spell) + "\",\"status\":\"" + (r == Allow ? "committed" : "refused") + "\"}";
        auto next = Digest(body);
        body.pop_back();
        if (!append(body + ",\"hash\":\"" + Hex(next) + "\"}\n"))
            return false;
        head = next;
        return true;
    }
};
} // namespace CastLane
