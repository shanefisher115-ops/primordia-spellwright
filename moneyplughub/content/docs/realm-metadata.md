# How realm metadata works

Every sigil encodes a **realm**: a small symbolic world the renderer, `sigil.expandRealm()` and AI narrators can unfold. The compressed form is `realmMetadata` (schema: `schemas/realm-metadata.schema.json`).

```json
{
  "heart": 58,
  "soul": "vault/stone/obsidian-vault#cc476b45",
  "fateWeave": { "tensionCurve": [0.121, 0.288, 0.38, 0.558, 0.736, 0.816, 0.852, 0.876], "volatility": 0.074 },
  "cosmicWeb": { "nodes": [{ "id": "n0", "label": "stone", "weight": 1 }, "…"], "edges": [{ "from": "n0", "to": "n1", "strength": 0.6 }, "…"] },
  "dreamforge": { "noise": 0.022, "surrealism": 0.193 },
  "shadowforge": { "inversion": 0.039, "contrast": 0.651 },
  "continuum": { "transitions": [{ "from": "dormant", "to": "kindled", "trigger": "task.completed", "easing": "ease-in-out", "durationBeats": 5 }] }
}
```

## Field by field

### `heart` (number, 0-100)
The realm's core intensity.
- **Light and pulse.** Ambient brightness scales linearly, and the heartbeat animation runs at about `heart` BPM.
- **Evolution energy.** Each evolution adds +3 (capped at 100).
- **Rarity floor.** common 20, uncommon 35, rare 55, mythic 75, primordial 92. The forge clamps user sigils into their family's `heartBand`.
- **Crafting.** The parent with the higher heart is "dominant".

### `soul` (string)
The sigil's **identity signature**: `<family>/<dominantMotif>/<name-slug>#<topology digest>`.
- It is **invariant across evolution**. If the soul changes, the sigil is a different entity.
- The 8-hex digest binds the soul to the realm's topology (see [compression §5](compression.md#5-soul-signature-derivation)).
- Narrators use it as the realm's "true name". Verifiers check that it matches the topology.

### `fateWeave`
The realm's **narrative arc**.
- **`tensionCurve`** has 8 samples (0-1), one per "beat" of the realm's story, read left to right. A rising curve feels like building toward something (vault). A wave feels cyclical (flow). A valley-then-rise is a fall and a redemption (shadow).
- **`volatility`** (0-1) is how strongly the realm reacts to live events. Low volatility (vault ≈ 0.07) means a streak break barely ripples. High volatility (primordial ≈ 0.6) means dramatic weather shifts. The renderer offsets the curve by up to `volatility × 0.3` in response to events.

### `cosmicWeb`
The realm's **topology**: its regions (nodes) and how they connect (edges).
- **Nodes** are motifs (`stone`, `gate`, `river`, …). `n0` is always the hub and dominant motif (weight 1). `weight` sets a region's size and prominence.
- **Edges** are paths, bridges or bonds. `strength` sets their visual thickness and how strongly events propagate between regions.
- **Node count by rarity:** 3 / 4 / 5 / 7 / 9. More regions make a richer realm.
- Layout is hub-and-spoke from `n0`, with optional ring edges between neighbours.

### `dreamforge`
The **imaginative** layer.
- **`noise`** (0-1) is texture, grain and procedural variation. Vault realms are glassy (≈0.02). Dream realms are thick with mist (≈0.7).
- **`surrealism`** (0-1) is how far the realm departs from physics: floating islands, impossible stairs, inverted skies. Above 0.6, narrators may break literal logic.

### `shadowforge`
The **shadow** layer: debts, fears and temptations made visible.
- **`inversion`** (0-1) is how much of the realm has a mirrored "underside" world. Shadow sigils sit at 0.55-0.95, and the Mirror of Inversion's realm is mostly underside.
- **`contrast`** (0-1) is the separation between light and dark. It also drives glyph line weight (`1.5 + 2 × contrast`).

### `continuum`
**Phase transitions**, which map one-to-one to evolution stages.
- Phases run `dormant → kindled → awakened → radiant → ascendant → transcendent`.
- Each transition names a **trigger** (a progression event), an **easing** for the visual change and a `durationBeats`.
- The number of transitions caps how far a sigil can evolve. Crafting adds one.

## Phase rendering

| Phase | Stage | Rendering cue |
|---|---|---|
| dormant | 0 | desaturated, still, heart at 60% |
| kindled | 1 | first light; hub glows |
| awakened | 2 | edges animate; weather starts |
| radiant | 3 | full color; halo |
| ascendant | 4 | secondary regions float; motes orbit |
| transcendent | 5 | shadowforge inverts briefly on each pulse; corona |
