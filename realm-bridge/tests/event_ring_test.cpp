// Standalone test for PrimordiaEventRing.h (no Unreal needed). From realm-bridge/:
//   g++ -std=c++20 -Wall -Wextra -Werror -fsanitize=address,undefined tests/event_ring_test.cpp -o event_ring_test && ./event_ring_test
#include "../unreal/PrimordiaCognition/Source/PrimordiaCognition/Public/PrimordiaEventRing.h"

#include <cstdio>
#include <deque>
#include <random>
#include <string>

static int Failures = 0;
#define CHECK(X) do { if (!(X)) { std::printf("FAIL line %d: %s\n", __LINE__, #X); ++Failures; } } while (0)

using FRing = TPrimordiaEventRing<std::string>;

static std::string Drain(const FRing& Ring, long long& Cursor, long long& Missed, int Max = 1000)
{
	std::string Out;
	Ring.Read(Cursor, Max, Missed, [&](const std::string& S) { Out += S; });
	return Out;
}

int main()
{
	long long Missed = -1;
	{
		FRing Ring(4);
		long long A = 0;
		CHECK(Drain(Ring, A, Missed).empty() && Missed == 0 && A == 0);

		CHECK(Ring.Push("a") == 0);
		Ring.Push("b");
		long long Late = 0, OnlyNew = Ring.NextSequence();
		CHECK(Drain(Ring, A, Missed) == "ab" && Missed == 0);
		CHECK(Drain(Ring, A, Missed).empty());
		CHECK(Drain(Ring, Late, Missed) == "ab"); // another reader took nothing away
		Ring.Push("c");
		CHECK(Drain(Ring, OnlyNew, Missed) == "c");

		// Full, then overwritten: the slow reader gets the newest four and the count it lost.
		for (const char* S : {"d", "e", "f", "g"}) { Ring.Push(S); }
		CHECK(Drain(Ring, A, Missed) == "defg" && Missed == 1);
		CHECK(A == 7 && Ring.OldestSequence() == 3);

		// Max pages through without loss.
		long long P = 3;
		CHECK(Drain(Ring, P, Missed, 3) == "def" && P == 6);
		CHECK(Drain(Ring, P, Missed, 3) == "g" && Missed == 0);
		CHECK(Drain(Ring, P, Missed, 0).empty());

		// Stale cursors recover instead of reading garbage or stalling.
		long long Ahead = 999, Negative = -5;
		CHECK(Drain(Ring, Ahead, Missed) == "defg" && Ahead == 7 && Missed == 0);
		CHECK(Drain(Ring, Negative, Missed) == "defg" && Negative == 7);
	}
	{
		FRing One(0); // clamped to one slot
		long long C = 0;
		One.Push("x"); One.Push("y");
		CHECK(Drain(One, C, Missed) == "y" && Missed == 1);
	}
	{
		// Against a model: every item is either read in order or counted as missed.
		std::mt19937 Rng(7);
		TPrimordiaEventRing<long long> Ring(13);
		long long Cursors[3] = {0, 0, 0}, Seen[3] = {0, 0, 0}, Lost[3] = {0, 0, 0}, Pushed = 0;
		for (int i = 0; i < 200000; ++i)
		{
			if (Rng() % 2) { Ring.Push(Pushed++); continue; }
			const int R = static_cast<int>(Rng() % 3);
			long long Expect = Cursors[R], M = 0;
			bool bFirst = true;
			Seen[R] += Ring.Read(Cursors[R], static_cast<int>(Rng() % 9), M, [&](long long V)
			{
				if (bFirst) { Expect += M; bFirst = false; }
				CHECK(V == Expect);
				++Expect;
			});
			Lost[R] += M;
			CHECK(Seen[R] + Lost[R] == Cursors[R]);
		}
		CHECK(Lost[0] > 0 && Seen[0] > 0);
	}
	std::printf(Failures ? "%d check(s) failed\n" : "event ring: all checks passed\n", Failures);
	return Failures ? 1 : 0;
}
