import { describe, expect, test } from "bun:test";
import type {
  PlanChange,
  TableColumn,
  VersionRow,
  VersionTable,
} from "./canDb";
import {
  canonical,
  draftId,
  entityKey,
  fromInput,
  InputError,
  planBody,
  planRows,
  previewItems,
  putEntry,
  rowsQuery,
  toInput,
  topLevelTables,
  type DraftEntry,
} from "./publications";

/* Synthetic registry: two tables shaped like can-db's, made-up values only. */
const col = (
  name: string,
  type: TableColumn["type"],
  nullable = true,
): TableColumn => ({
  name,
  type,
  nullable,
  hasDefault: false,
  identity: false,
});

const FIX: VersionTable = {
  name: "fix",
  entity: [col("ident", "text", false), col("fir", "text", false)],
  data: [col("lat", "double"), col("lon", "double"), col("note", "text")],
};

const PROC: VersionTable = {
  name: "procedure",
  group: true,
  entity: [col("icao", "text", false), col("name", "text", false)],
  data: [],
};
const PROC_POINT: VersionTable = {
  name: "procedure_point",
  parent: "procedure",
  key: [col("variant_seq", "integer", false), col("seq", "integer", false)],
  data: [col("ident", "text")],
};
const TABLES = [FIX, PROC, PROC_POINT];

const resolvedFix: VersionRow = {
  sourceScope: { id: 1, layer: "core", scopeKey: "all", manual: false },
  effectiveAirac: "2609",
  publicationId: 12,
  values: { ident: "TESTA", fir: "ZZZZ", lat: 10, lon: 20, note: null },
};

describe("canonical", () => {
  test("orders object keys, keeps array order", () => {
    expect(canonical({ b: 1, a: [2, 1], c: { y: null, x: true } })).toBe(
      '{"a":[2,1],"b":1,"c":{"x":true,"y":null}}',
    );
    expect(canonical(undefined)).toBe("null");
  });

  test("a draft id does not depend on key order", () => {
    expect(draftId("fix", { ident: "TESTA", fir: "ZZZZ" })).toBe(
      draftId("fix", { fir: "ZZZZ", ident: "TESTA" }),
    );
    expect(draftId("fix", { ident: "TESTA" })).not.toBe(
      draftId("navaid", { ident: "TESTA" }),
    );
  });
});

describe("entityKey and topLevelTables", () => {
  test("picks only the entity columns, missing ones as null", () => {
    expect(entityKey(FIX, { ident: "TESTA", lat: 1, note: "x" })).toEqual({
      ident: "TESTA",
      fir: null,
    });
  });

  test("children are not top-level", () => {
    expect(topLevelTables(TABLES).map((t) => t.name)).toEqual([
      "fix",
      "procedure",
    ]);
  });
});

describe("input conversion", () => {
  test("round-trips typed values", () => {
    expect(toInput(col("a", "double[]"), [1, 2.5])).toBe("1, 2.5");
    expect(toInput(col("a", "boolean"), false)).toBe("false");
    expect(toInput(col("a", "text"), null)).toBe("");
    expect(fromInput(col("a", "double"), " 40.5 ")).toBe(40.5);
    expect(fromInput(col("a", "integer"), "")).toBeNull();
    expect(fromInput(col("a", "boolean"), "true")).toBe(true);
    expect(fromInput(col("a", "double[]"), "1, 2 3")).toEqual([1, 2, 3]);
    expect(fromInput(col("a", "text"), "")).toBeNull();
    expect(fromInput(col("a", "text", false), "")).toBe("");
    expect(fromInput(col("a", "text"), " keep ")).toBe(" keep ");
    expect(fromInput(col("a", "enum"), " sid ")).toBe("sid");
  });

  test("rejects what is not a number of the column's kind", () => {
    expect(() => fromInput(col("lat", "double"), "north")).toThrow(InputError);
    expect(() => fromInput(col("seq", "integer"), "1.5")).toThrow(InputError);
    expect(() => fromInput(col("v", "double[]"), "1, x")).toThrow(InputError);
    try {
      fromInput(col("lat", "double"), "north");
    } catch (error) {
      expect((error as InputError).column).toBe("lat");
    }
  });
});

describe("rowsQuery", () => {
  test("sends the AIRAC, the entity filters that are set, and the page", () => {
    const q = new URLSearchParams(
      rowsQuery(FIX, { ident: " TESTA ", fir: "", lat: "1" }, "2612", 50, 100),
    );
    expect([...q]).toEqual([
      ["airac", "2612"],
      ["ident", "TESTA"],
      ["limit", "50"],
      ["offset", "100"],
    ]);
  });
});

describe("draft and plan body", () => {
  const upsert: DraftEntry = {
    table: "fix",
    op: "upsert",
    key: { ident: "TESTA", fir: "ZZZZ" },
    values: { ident: "TESTA", fir: "ZZZZ", lat: 11, lon: 20, note: null },
    children: null,
    resolved: resolvedFix,
  };
  const procUpsert: DraftEntry = {
    table: "procedure",
    op: "upsert",
    key: { icao: "ZZZZ", name: "TEST1A" },
    values: { icao: "ZZZZ", name: "TEST1A" },
    children: { procedure_point: [{ variant_seq: 0, seq: 1, ident: "P1" }] },
    resolved: null,
  };
  const suppress: DraftEntry = {
    table: "fix",
    op: "suppress",
    key: { ident: "TESTB", fir: "ZZZZ" },
    values: null,
    children: null,
    resolved: null,
  };

  test("putEntry adds, then replaces the same entity in place", () => {
    let draft = putEntry([], upsert);
    draft = putEntry(draft, suppress);
    const again = { ...upsert, op: "withdraw" as const, values: null };
    draft = putEntry(draft, {
      ...again,
      key: { fir: "ZZZZ", ident: "TESTA" },
    });
    expect(draft.map((e) => [e.key.ident, e.op])).toEqual([
      ["TESTA", "withdraw"],
      ["TESTB", "suppress"],
    ]);
  });

  test("upserts carry the full row, children only on group tables", () => {
    expect(planRows([upsert, procUpsert, suppress], TABLES)).toEqual([
      {
        table: "fix",
        op: "upsert",
        values: { ident: "TESTA", fir: "ZZZZ", lat: 11, lon: 20, note: null },
      },
      {
        table: "procedure",
        op: "upsert",
        values: { icao: "ZZZZ", name: "TEST1A" },
        children: {
          procedure_point: [{ variant_seq: 0, seq: 1, ident: "P1" }],
        },
      },
      { table: "fix", op: "suppress", values: { ident: "TESTB", fir: "ZZZZ" } },
    ]);
  });

  test("plan body trims the reason and sends a policy only when asked", () => {
    expect(
      planBody({
        effectiveAirac: "2612",
        layer: "core",
        reason: "  坐标订正 ",
        policy: null,
        entries: [suppress],
        tables: TABLES,
      }),
    ).toEqual({
      effectiveAirac: "2612",
      layer: "core",
      reason: "坐标订正",
      rows: [
        {
          table: "fix",
          op: "suppress",
          values: { ident: "TESTB", fir: "ZZZZ" },
        },
      ],
    });
    expect(
      planBody({
        effectiveAirac: "2612",
        layer: "stands",
        reason: "x",
        policy: { minAccess: 3, redistributable: false },
        entries: [suppress],
        tables: TABLES,
      }).policy,
    ).toEqual({ minAccess: 3, redistributable: false });
  });
});

describe("previewItems", () => {
  const change = (over: Partial<PlanChange>): PlanChange => ({
    table: "fix",
    scopeKey: "all",
    op: "upsert",
    key: { fir: "ZZZZ", ident: "TESTA" },
    before: null,
    after: {
      ident: "TESTA",
      fir: "ZZZZ",
      lat: 11,
      lon: 20,
      note: null,
      op: "upsert",
    },
    ...over,
  });
  const entry: DraftEntry = {
    table: "fix",
    op: "upsert",
    key: { ident: "TESTA", fir: "ZZZZ" },
    values: { ident: "TESTA", fir: "ZZZZ", lat: 11, lon: 20, note: null },
    children: null,
    resolved: resolvedFix,
  };

  test("a first manual edit over an imported row compares with the resolved row", () => {
    const [item] = previewItems([change({})], [entry], TABLES);
    expect(item!.resolved).toBe(resolvedFix);
    expect(item!.isNew).toBe(false);
    const changed = item!.columns.filter((c) => c.changed);
    expect(changed.map((c) => [c.name, c.current, c.before, c.after])).toEqual([
      ["lat", 10, undefined, 11],
    ]);
    // op and children are bookkeeping, not columns.
    expect(item!.columns.map((c) => c.name)).not.toContain("op");
  });

  test("without a resolved row the source's own before is the base", () => {
    const [item] = previewItems(
      [
        change({
          before: { ident: "TESTA", fir: "ZZZZ", lat: 9, op: "upsert" },
        }),
      ],
      [],
      TABLES,
    );
    expect(item!.resolved).toBeNull();
    expect(item!.isNew).toBe(false);
    // A column the before snapshot lacks reads as NULL: note stays unchanged.
    expect(item!.columns.filter((c) => c.changed).map((c) => c.name)).toEqual([
      "lat",
      "lon",
    ]);
  });

  test("an entity nobody serves is new: every column counts as changed", () => {
    const [item] = previewItems(
      [change({})],
      [{ ...entry, resolved: null }],
      TABLES,
    );
    expect(item!.isNew).toBe(true);
    expect(item!.columns.every((c) => c.changed)).toBe(true);
  });

  test("tombstones list no column diff", () => {
    const [item] = previewItems(
      [
        change({
          op: "suppress",
          after: { ident: "TESTA", fir: "ZZZZ", op: "suppress" },
        }),
      ],
      [entry],
      TABLES,
    );
    expect(item!.columns).toEqual([]);
    expect(item!.resolved).toBe(resolvedFix);
  });

  test("children are compared per child table on the child's columns", () => {
    const resolvedProc: VersionRow = {
      sourceScope: { id: 1, layer: "core", scopeKey: "all", manual: false },
      effectiveAirac: "2609",
      publicationId: 12,
      values: { icao: "ZZZZ", name: "TEST1A" },
      children: {
        procedure_point: [
          { variant_seq: 0, seq: 1, ident: "P1" },
          { variant_seq: 0, seq: 2, ident: "P2" },
        ],
      },
    };
    const procEntry: DraftEntry = {
      table: "procedure",
      op: "upsert",
      key: { icao: "ZZZZ", name: "TEST1A" },
      values: { icao: "ZZZZ", name: "TEST1A" },
      children: null,
      resolved: resolvedProc,
    };
    const [item] = previewItems(
      [
        {
          table: "procedure",
          scopeKey: "all",
          op: "upsert",
          key: { icao: "ZZZZ", name: "TEST1A" },
          before: null,
          after: {
            icao: "ZZZZ",
            name: "TEST1A",
            op: "upsert",
            children: {
              procedure_point: [
                { seq: 1, variant_seq: 0, ident: "P1", extra: "ignored" },
                { seq: 2, variant_seq: 0, ident: "P9" },
              ],
            },
          },
        },
      ],
      [procEntry],
      TABLES,
    );
    expect(item!.children).toEqual([
      {
        table: "procedure_point",
        current: 2,
        before: null,
        after: 2,
        changed: true,
      },
    ]);
  });

  test("restore changes carry a scope id and no draft", () => {
    const [item] = previewItems(
      [change({ scopeKey: undefined, scopeId: 3 })],
      [],
      TABLES,
    );
    expect(item!.change.scopeId).toBe(3);
    expect(item!.resolved).toBeNull();
  });
});
