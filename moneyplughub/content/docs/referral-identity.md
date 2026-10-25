# How sigil referral identity works

Every sigil carries a **referral code**, so the sigil itself is the invitation. Sharing a sigil shares a piece of your financial identity: its realm, its lore and its lineage.

## Code format

```
MPH-<STEM>-<TAIL>
MPH-BSDN-1R1J     (Obsidian Vault)
```

- **`STEM`** is 4 uppercase letters taken from the sigil name's consonants, padded with `X`. It makes the code readable ("BSDN" ≈ obsidian).
- **`TAIL`** is 4 Crockford base32 characters (no I, L, O, U), derived from a hash and unique per issued copy.
- Pattern: `^MPH-[A-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$`

Library sigils hold a *template* code. When a user earns a sigil, their copy is issued with a **personal** tail and sealed, so the code identifies both the sigil and the bearer.

## Flow

1. The user shares a sigil (`sigil.getReferralIdentity` → `shareUrl`).
2. The invitee lands on a page that renders the sharer's realm (a custom landing realm at the Beacon tier).
3. The invitee joins with the code. They get **+150 XP** and a **starter sigil from the sharer's sigil family** (a common sigil).
4. A lineage edge `sharer → invitee` (generation 1) is recorded.
5. When the invitee completes their **first week** (7 streak days), the referral counts as **active**, and the sharer gets **+300 XP** plus referral-tier progress.
6. From then on, lineage bonuses apply (see [lineage](lineage.md)).

## Referral prestige tiers

| Tier | Active referrals | Rewards |
|---|---|---|
| Spark | 1 | Kindred Spark sigil, ember referral frame |
| Torch | 3 | +1 forge charge, torch frame |
| Beacon | 5 | Rootbound Lineage sigil, custom referral landing realm |
| Lighthouse | 15 | +2 forge charges, can create a lineage clan |
| Constellation | 25 | Elder Tree sigil, animated referral sigil |
| First Fire | 100 | First Hearth sigil (if not a founder), Hall of Origins |

## Protection

- **Sealed binding.** The code is inside the signed payload and registered to (sigil id, soul, owner). See [sealing](cryptographic-sealing.md#referral-identity-protection).
- **Rotation.** A leaked or abused code can be rotated by re-sealing. The old code is tombstoned, and existing lineage is unaffected.
- **Anti-abuse.** Same-device, same-payment-instrument or same-IP-cluster sign-ups within 30 days are held for review. Self-referrals void the bonus.
- **No cash.** Referral rewards are XP, sigils, forge charges and cosmetics only. That keeps the incentive about helping people build habits rather than recruiting.
- **Privacy.** Share pages show the sigil, its realm and the sharer's chosen display name, never balances or savings amounts.
