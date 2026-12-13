import { describe, it, expect } from "vitest";
import { mergeCatalogs } from "../../src/output/merge";

type Cat = Map<string, Record<string, string>>;
const cat = (obj: Record<string, Record<string, string>>): Cat =>
  new Map(Object.entries(obj));

describe("mergeCatalogs", () => {
  it("keeps every existing value when nothing is generated (fresh clone, empty state)", () => {
    const existing = cat({ es: { a: "hola", b: "mundo" } });
    const generated = cat({ es: {} });
    const merged = mergeCatalogs(existing, generated, { force: false, prune: false });
    expect(merged.get("es")).toEqual({ a: "hola", b: "mundo" });
  });

  it("does not shrink a file when a run returns only some keys (partial failure)", () => {
    const existing = cat({ es: { a: "A", b: "B", c: "C" } });
    const generated = cat({ es: { a: "A" } });
    const merged = mergeCatalogs(existing, generated, { force: false, prune: false });
    expect(Object.keys(merged.get("es")!).sort()).toEqual(["a", "b", "c"]);
  });

  it("keeps a hand-edited value over a regeneration unless force", () => {
    const existing = cat({ es: { greeting: "HAND-EDITED" } });
    const generated = cat({ es: { greeting: "auto" } });
    const merged = mergeCatalogs(existing, generated, { force: false, prune: false });
    expect(merged.get("es")!.greeting).toBe("HAND-EDITED");
  });

  it("overwrites existing values with generated ones when force is set", () => {
    const existing = cat({ es: { greeting: "HAND-EDITED" } });
    const generated = cat({ es: { greeting: "auto" } });
    const merged = mergeCatalogs(existing, generated, { force: true, prune: false });
    expect(merged.get("es")!.greeting).toBe("auto");
  });

  it("keeps a stale Transia key by default; prune removes it only when its source is gone", () => {
    const live = "hello_abc123";
    const stale = "old_text_def456";
    const existing = cat({ es: { [live]: "Hola", [stale]: "Viejo", Nav: "hand-written" } });
    const generated = cat({ es: {} }); // e.g. a failed run produced nothing

    const kept = mergeCatalogs(existing, generated, { force: false, prune: false });
    expect(kept.get("es")).toHaveProperty(stale, "Viejo");

    const pruned = mergeCatalogs(existing, generated, {
      force: false,
      prune: true,
      liveKeys: new Set([live]),
    });
    expect(pruned.get("es")).not.toHaveProperty(stale);
    expect(pruned.get("es")).toHaveProperty(live, "Hola"); // live, though not generated this run
    expect(pruned.get("es")).toHaveProperty("Nav", "hand-written"); // never prune hand keys
  });

  it("prune without a live set is a no-op (safe default)", () => {
    const existing = cat({ es: { old_text_def456: "Viejo" } });
    const pruned = mergeCatalogs(existing, cat({ es: {} }), { force: false, prune: true });
    expect(pruned.get("es")).toHaveProperty("old_text_def456");
  });
});

describe("mergeCatalogs — an empty existing value is a gap, not a translation (R13b review)", () => {
  it("fills \"\" (e.g. left by i18next-parser) with the generated translation", async () => {
    const { mergeCatalogs } = await import("../../src/output/merge");
    const merged = mergeCatalogs(
      new Map([["es", { k1: "", k2: "  ", k3: "Mano" }]]),
      new Map([["es", { k1: "Hola", k2: "Adiós", k3: "Generado" }]]),
      { force: false, prune: false },
    );
    expect(merged.get("es")).toEqual({ k1: "Hola", k2: "Adiós", k3: "Mano" });
  });
});
