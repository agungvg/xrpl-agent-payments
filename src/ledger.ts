/**
 * File-backed spend ledger: daily-cap accounting that survives restarts.
 *
 * State is a small JSON file: { "day": "2026-12-24", "totals": { "XRP": 3.5,
 * "USD": 10 } }. Every read re-reads the file and every record does a
 * read-modify-write with an atomic tmp+rename, so two agent processes
 * sharing one ledger file see each other's spends (last writer wins on a
 * simultaneous record — acceptable for a client-side guardrail, not a
 * consensus mechanism).
 *
 * A corrupt or unreadable file is treated as an empty ledger for today
 * rather than crashing the agent; the next record rewrites it cleanly.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { dirname } from "path";
import type { SpendLedgerLike } from "./guardrails";

interface LedgerState {
  day: string;
  totals: Record<string, number>;
}

export class FileSpendLedger implements SpendLedgerLike {
  constructor(
    private readonly path: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private today(): string {
    return this.now().toISOString().slice(0, 10);
  }

  private load(): LedgerState {
    const today = this.today();
    try {
      if (existsSync(this.path)) {
        const parsed = JSON.parse(readFileSync(this.path, "utf8")) as Partial<LedgerState>;
        if (parsed.day === today && parsed.totals && typeof parsed.totals === "object") {
          return { day: today, totals: { ...parsed.totals } };
        }
      }
    } catch {
      // Corrupt file: fall through to a fresh bucket for today.
    }
    return { day: today, totals: {} };
  }

  private save(state: LedgerState): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
    renameSync(tmp, this.path);
  }

  spentToday(asset = "XRP"): number {
    return this.load().totals[asset] ?? 0;
  }

  record(amount: number, asset = "XRP"): void {
    const state = this.load();
    state.totals[asset] = (state.totals[asset] ?? 0) + amount;
    this.save(state);
  }
}
