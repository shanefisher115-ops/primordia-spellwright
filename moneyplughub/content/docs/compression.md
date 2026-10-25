# Realm → sigil compression

A **realm** in full form can be large: a scene graph, a narrative, many regions, a long event history. A **sigil** carries only `realmMetadata`. Compression is the deterministic, lossy reduction from one to the other, and [`sigil.expandRealm()`](mcp-sigils.md) is its (generative) inverse.

**Determinism requirement:** the same full realm must always compress to byte-identical `realmMetadata`. Otherwise the seal would change for no reason. All randomness is seeded from the realm id, and every number is rounded to 3 decimals.

## Input: full realm (conceptual)

```
FullRealm {
  id, family, name
  regions[]: { motif, area, salience, children[] }
  bonds[]:   { a, b, traffic, kind }
  timeline[]: { t ∈ [0,1], tension ∈ [0,1] }   // arbitrary resolution
  eventResponse: { samples of deviation from timeline under events }
  atmosphere: { grain, realismDeviation, underworldShare, lightDarkRatio }
  phases[]:   { name, enteredBy, visualTransition, duration }
  rarity
}
```

## Algorithm

### 1. Topology reduction → `cosmicWeb`
1. **Flatten.** Merge child regions into their parents, summing `area` and taking the max `salience`.
2. **Score** each region: `score = 0.6·salience + 0.4·(area / maxArea)`.
3. **Keep the top K**, where K = node cap by rarity (common 3, uncommon 4, rare 5, mythic 7, primordial 9, forged up to 8). Ties break by motif name.
4. **Hub.** The highest score becomes `n0` with weight 1. The others are normalized to `score / hubScore`, clamped to `[0.25, 1)`.
5. **Edges.** Keep every bond from the hub to a kept node, plus bonds between kept nodes whose `traffic ≥ 0.2·maxTraffic`. Bonds to dropped regions are rerouted to the hub. `strength = traffic / maxTraffic`.
6. **Order.** Nodes are ordered `n0..nK-1` by descending score.

### 2. Tension curve encoding → `fateWeave.tensionCurve`
1. Resample the timeline at `t = i/7` for `i = 0..7` with linear interpolation, giving 8 samples.
2. Min-max normalize **only if** the range exceeds 1. Otherwise keep absolute values so calm realms stay calm.
3. Round to 3 decimals.

### 3. Volatility representation → `fateWeave.volatility`
`volatility = clamp( RMS(eventResponse deviation) / 0.3 , 0, 1 )`

It's a single scalar. The renderer re-derives event reactions as `curve ± volatility·0.3` instead of storing per-event responses.

### 4. Identity distillation → `heart`, `dreamforge`, `shadowforge`
- `heart = clamp( rarityFloor + 40·meanSalience·(1 − rarityFloor/100) , rarityFloor, 100 )`, then rounded to an integer.
- `dreamforge.noise = atmosphere.grain`
- `dreamforge.surrealism = atmosphere.realismDeviation`
- `shadowforge.inversion = atmosphere.underworldShare`
- `shadowforge.contrast = |lightDarkRatio − 0.5| · 2`

Everything not captured here (exact geometry, inhabitants, colors) is **regenerated** on expansion from the family template and the soul seed. That's why two realms with equal metadata look like siblings, not clones.

### 5. Soul signature derivation → `soul`
```
topo   = JCS({ nodes: [label of n0..nK-1], edges: [[from,to] for each edge] })
digest = hex(sha256(topo))[0:8]
soul   = family + "/" + label(n0) + "/" + kebab(name) + "#" + digest
```
- Only **labels and connectivity** go into the digest. Weights and strengths don't, so tuning a realm doesn't change its soul.
- Evolution never changes labels or connectivity, so the soul is stable for life.
- Crafting creates a new topology and therefore a new soul.

### 6. Transition symbolization → `continuum.transitions`
1. Take the realm's phases in canonical order (`dormant … transcendent`) and drop any it lacks.
2. For each consecutive pair, map `enteredBy` to the closest trigger in the enum (`task.completed`, `streak.extended`, `xp.threshold`, `lineage.grew`, `achievement.unlocked`, `savings.milestone`, `season.turned`, `craft.performed`, `streak.broken`, `prestige.reset`). `prestige.reset` is reserved for primordial realms.
3. Map `visualTransition` to the nearest easing (`linear`, `ease-in`, `ease-out`, `ease-in-out`, `step`, `spring`).
4. Quantize `duration` to beats (1 beat = 1 heartbeat at the current `heart`), clamped to 1-16.
5. Cap the count at 5.

### 7. Seal application
1. Assemble the payload: `{id, version, name, rarity, category, realmMetadata, referralCode, lineage, evolutionStage}`.
2. Canonicalize with JCS (RFC 8785): sorted keys, no whitespace, shortest number form (`1.0 → 1`).
3. `payloadDigest = sha256(canonical)`, and `lineageRoot = hashChain(lineage)`.
4. Sign `"mph-seal-v2\n" + payloadDigest + "\n" + lineageRoot + "\n" + (prevSealDigest ‖ "null")` with the forge's Ed25519 key.

See [cryptographic-sealing.md](cryptographic-sealing.md).

## Expansion (inverse)

`sigil.expandRealm()` regenerates a full description:

| From | Regenerates |
|---|---|
| `cosmicWeb` | regions (one per node, prominence = weight), paths between them |
| family template + `soul` seed | geometry, inhabitants, flora, weather vocabulary |
| `heart` | light level, pulse, scale |
| `fateWeave` | arc shape name + 8 story beats + reactivity |
| `dreamforge` / `shadowforge` | texture, realism, underworld description |
| `continuum` + `evolutionStage` | current phase and the next one |

Expansion may use an LLM for prose, but **must** treat metadata as ground truth. It must not invent regions beyond the nodes, and its stated numbers must match the metadata.

## Crafting merge

When two sigils A and B are crafted:

1. **Nodes:** union of both node sets, deduplicated by label (a shared label keeps the max weight). The dominant parent's hub is `n0`. Re-run steps 1.2-1.6 with the result's rarity cap.
2. **Tension:** `0.6·dominant + 0.4·other` per sample.
3. **Volatility:** `max(A, B) × 0.9 + 0.05·|heartA − heartB|/100`.
4. **Heart:** `max(A, B) + 3`, re-clamped to the result's rarity floor and the family band.
5. **Dreamforge/Shadowforge:** weighted mean (0.6 dominant / 0.4 other).
6. **Continuum:** take the longer parent's transitions, then add one (next phase, trigger `craft.performed`), up to 5.
7. **Soul:** recomputed from the new topology.
8. **Lineage:** `genesis… , forge…, parent:A@vN, parent:B@vM, steward:<crafter>`.
