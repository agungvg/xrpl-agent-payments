/**
 * PREIMAGE-SHA-256 crypto-conditions for escrow.
 *
 * The escrow creator generates a random preimage, publishes only its
 * condition (hash) on-ledger, and hands the preimage to whoever should be
 * able to release the funds (e.g. a worker agent on task completion).
 * Revealing the fulfillment in EscrowFinish releases the XRP.
 */
// five-bells-condition ships no TypeScript types.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const cc = require("five-bells-condition");
import { randomBytes } from "crypto";

export interface ConditionPair {
  /** Condition hex for EscrowCreate. */
  condition: string;
  /** Fulfillment hex for EscrowFinish. Keep secret until release. */
  fulfillment: string;
  /** Raw preimage hex. Keep secret until release. */
  preimage: string;
}

export function generateCondition(preimage?: Buffer): ConditionPair {
  const pre = preimage ?? randomBytes(32);
  const fulfillment = new cc.PreimageSha256();
  fulfillment.setPreimage(pre);
  return {
    condition: fulfillment.getConditionBinary().toString("hex").toUpperCase(),
    fulfillment: fulfillment.serializeBinary().toString("hex").toUpperCase(),
    preimage: pre.toString("hex").toUpperCase(),
  };
}

export function fulfillmentFromPreimage(preimageHex: string): string {
  const fulfillment = new cc.PreimageSha256();
  fulfillment.setPreimage(Buffer.from(preimageHex, "hex"));
  return fulfillment.serializeBinary().toString("hex").toUpperCase();
}
