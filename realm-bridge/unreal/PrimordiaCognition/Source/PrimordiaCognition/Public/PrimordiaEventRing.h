#pragma once

#include <cstddef>
#include <vector>

/**
 * Fixed-size broadcast ring: one writer, any number of independent readers.
 *
 * Each reader keeps its own cursor (the sequence number it wants next), so reading never removes an
 * item and one slow reader cannot hold up another. A push never fails: when the ring is full it
 * overwrites the oldest item, and a reader that fell behind is told how many it missed.
 *
 * Not thread-safe; use it from one thread (the spell executor runs on the game thread). Plain C++
 * on purpose, so realm-bridge/tests/event_ring_test.cpp can test it without Unreal.
 */
template <typename T>
class TPrimordiaEventRing
{
public:
	using FSequence = long long; // the same type as Unreal's int64

	explicit TPrimordiaEventRing(std::size_t InCapacity) : Slots(InCapacity > 0 ? InCapacity : 1) {}

	/** Stores the item and returns its sequence number (0, 1, 2, ...). */
	FSequence Push(const T& Item)
	{
		Slots[Index(Next)] = Item;
		return Next++;
	}

	/** The sequence number the next push will get. A reader starting here sees only new items. */
	FSequence NextSequence() const { return Next; }

	/** The oldest sequence number still held. Equal to NextSequence() when empty. */
	FSequence OldestSequence() const
	{
		const FSequence Cap = static_cast<FSequence>(Slots.size());
		return Next > Cap ? Next - Cap : 0;
	}

	/**
	 * Passes up to Max items from Cursor onwards to Visit, oldest first, and advances Cursor past them.
	 * OutMissed is how many items were overwritten before this reader got to them. A cursor from a
	 * previous ring (beyond NextSequence) or a negative one restarts at the oldest item held.
	 * Visit must not push to this ring.
	 */
	template <typename FVisitor>
	int Read(FSequence& Cursor, int Max, FSequence& OutMissed, FVisitor&& Visit) const
	{
		const FSequence Oldest = OldestSequence();
		OutMissed = 0;
		if (Cursor < 0 || Cursor > Next)
		{
			Cursor = Oldest;
		}
		else if (Cursor < Oldest)
		{
			OutMissed = Oldest - Cursor;
			Cursor = Oldest;
		}
		int Count = 0;
		while (Count < Max && Cursor < Next)
		{
			Visit(Slots[Index(Cursor)]);
			++Cursor;
			++Count;
		}
		return Count;
	}

private:
	std::size_t Index(FSequence Sequence) const { return static_cast<std::size_t>(Sequence) % Slots.size(); }

	std::vector<T> Slots;
	FSequence Next = 0;
};
