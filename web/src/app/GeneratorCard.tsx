"use client";

import { generatorSummary } from "@/lib/generatorSummary";
import type { GeneratorStatus } from "@/lib/generator";
import { BoltIcon } from "./icons";

/**
 * The generator, read-only: what its own controller reports through
 * Datakom's cloud (lib/generator). Renders nothing until the Rainbow Scada
 * sign-in is configured. No buttons on purpose — starting and stopping the
 * generator is a separate, guarded step that is not built.
 */
export default function GeneratorCard({ status }: { status: GeneratorStatus | null | undefined }) {
  const gen = status ? generatorSummary(status) : null;
  if (!gen) return null;
  return (
    <div className="dev" aria-label="Generator">
      <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
        <span style={{ color: gen.running ? "var(--active)" : gen.attention ? "var(--warn, var(--active))" : "var(--dim)", display: "flex" }}>
          <BoltIcon size={26} />
        </span>
        <div>
          <div className="nm">Generator</div>
          <div className={`st ${gen.running ? "on" : ""}`}>{gen.headline}</div>
          {gen.detail && <div className="st">{gen.detail}</div>}
        </div>
      </div>
    </div>
  );
}
