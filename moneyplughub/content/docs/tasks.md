# How tasks work

Tasks are the atomic unit of progress: a concrete, realistic money action. The library (`data/tasks.json`) holds **211 tasks**.

| Category | Count | Base XP | Typical effort | Repeat period |
|---|---|---|---|---|
| `micro` | 40 | 10-15 | under 5 minutes | 1 hour |
| `daily` | 35 | 20-30 | a day-long intention | 1 day |
| `weekly` | 36 | 50-75 | one week of effort or planning | 7 days |
| `monthly` | 35 | 120-180 | a monthly review or ritual | 30 days |
| `structural` | 30 | 250-400 | a lasting change to your financial system | once (verified) |
| `lifestyle` | 35 | 75-125 | a habit or identity shift | 30 days |

## Fields

```json
{
  "id": "task_structural_003",
  "title": "Automate your savings",
  "description": "Set up an automatic transfer to savings on every payday.",
  "category": "structural",
  "xp": 345,
  "sigilReward": "sig_riverstone_compact",
  "tags": ["saving", "automation"]
}
```

- **`xp`** is the base XP, always a multiple of 5. Final XP applies modifiers (see [progression](progression.md)).
- **`sigilReward`** (optional) is granted on the **first** completion. On later completions the same sigil gains sigil XP instead.
- **`tags`** drive identity-class affinity (+10% XP), sigil-family XP routing and recommendations. Common tags: `saving`, `budgeting`, `subscriptions`, `food`, `behavior`, `income`, `debt`, `tracking`, `planning`, `lifestyle`, `utilities`, `home`, `transport`, `shopping`, `learning`, `reflection`, `social`, `automation`, `emergency-fund`, `insurance`.

## Completion and verification

1. The client calls `POST /complete-task` with an `idempotencyKey` (see `api/post-complete-task.json`).
2. **Micro, daily, weekly and lifestyle** tasks rely on self-attestation. They're cheap, frequent, and abuse is bounded by repeat decay and the daily soft cap.
3. **Structural** tasks and savings milestones need **evidence**: either a linked-account signal (e.g. a new recurring transfer appears) or an attestation plus a 24-hour cool-off. XP and sigils are held as *pending* until then.
4. **Repeat decay.** Within its period, a task id pays 100% → 50% → 25% → 0%.

## Recommendation inputs

The `GET /tasks?recommended=true` feed weighs:

- identity class affinity tags
- the weakest mastery category (to round the user out)
- streak risk (a micro task is surfaced if no task has been done today after 18:00 local)
- the equipped sigil's family (so it can earn sigil XP)
- seasonal emphasis (v2.2)

## Writing new tasks

- Write tasks as concrete, imperative actions the user can actually finish ("Cancel or pause one subscription", not "Spend less").
- Keep them legal, safe and achievable on a low income. Avoid tasks that need spending money in order to save money, unless the payback is obvious and quick (LED bulbs).
- Investing tasks stay educational ("Learn the basics of investing"). Never prescribe specific securities.
- Give each task one category and 1-3 tags. Add `sigilReward` only when the sigil's lore matches the behavior.
