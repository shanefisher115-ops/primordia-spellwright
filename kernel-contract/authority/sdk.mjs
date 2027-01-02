// Outside-builder SDK surface over the commit authority contract.
// No account, no network, no secrets: keys are caller-held parameters.
import { CommitAuthority, sha256Hex, signApproval } from "./authority.mjs";

export class SpellClient {
  constructor(authority) {
    if (!(authority instanceof CommitAuthority)) throw new Error("authority_required");
    this.authority = authority;
  }

  buildSpell(fields) {
    const spell = { costCents: 0, approvalTier: "earned", ...fields };
    spell.payloadHash = sha256Hex(spell.payload);
    return spell;
  }

  approve(spell, approverSigilId, approverPrivateKey, expiresAtMs) {
    spell.approval = signApproval({
      spellId: spell.spellId, intent: spell.intent, sigilId: spell.sigilId,
      approverSigilId, orgId: spell.orgId, realm: spell.realm,
      entityId: spell.entityId, payloadHash: spell.payloadHash,
      costCents: spell.costCents, expectedVersion: spell.expectedVersion,
      idempotencyKey: spell.idempotencyKey, expiresAtMs,
    }, approverPrivateKey);
    return spell;
  }

  cast(spell) {
    return this.authority.commit(spell);
  }

  relay(handler, options) {
    return this.authority.relayOnce(handler, options);
  }
}
