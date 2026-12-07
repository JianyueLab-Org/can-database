import { describe, expect, test } from "bun:test";
import type {
  ApiResult,
  PlanChange,
  TableColumn,
  VersionRow,
  VersionTable,
} from "./canDb";
import {
  canonical,
  draftId,
  draftRevision,
  entityKey,
  findResolved,
  fromInput,
  collectRow,
  loadChildRecords,
  newChildRecord,
  InputError,
  isHeadConflict,
  parsePublicationId,
  parseScopeIds,
  planBody,
  planRows,
  previewItems,
  putEntry,
  restoreScoped,
  accessClass,
  rowTarget,
  sameTarget,
  stricterThanScope,
  rowsQuery,
  toInput,
  topLevelTables,
  withoutPublished,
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
  sourceScope: {
    id: 1,
    layer: "core",
    scopeKey: "all",
    manual: false,
    minAccess: 1,
    redistributable: false,
    effectiveMinAccess: 1,
    effectiveRedistributable: false,
  },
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

  test("an untouched nullable text field keeps its empty string or NULL", () => {
    const text = col("a", "text");
    const cols = [text];
    expect(collectRow(cols, { a: "" }, { a: "" })).toEqual({ a: "" });
    expect(collectRow(cols, { a: "" }, { a: null })).toEqual({ a: null });
    expect(collectRow(cols, { a: "x" }, { a: "" })).toEqual({ a: "x" });
    expect(collectRow(cols, { a: "" }, { a: "x" })).toEqual({ a: null });
    expect(collectRow(cols, { a: "" })).toEqual({ a: null });
  });

  test("a cleared defaulted column is omitted so the default applies", () => {
    const source = { ...col("source", "text", false), hasDefault: true };
    expect(collectRow([source], { source: "" }, { source: "naip" })).toEqual(
      {},
    );
    expect(collectRow([source], { source: "" }, { source: "" })).toEqual({
      source: "",
    });
  });

  test("a child added after a deletion carries no loaded values", () => {
    const seq = col("seq", "integer");
    const source = { ...col("source", "text", false), hasDefault: true };
    const cols = [seq, source];
    const loaded = loadChildRecords(cols, [
      { seq: 1, source: "naip" },
      { seq: 2, source: "" },
    ]);
    const records = [...loaded.filter((_, i) => i !== 0), newChildRecord(cols)];
    records[1] = { ...records[1]!, cells: { ...records[1]!.cells, seq: "3" } };
    expect(records.map((r) => collectRow(cols, r.cells, r.loaded))).toEqual([
      { seq: 2, source: "" },
      { seq: 3 },
    ]);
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

  test("plan body trims the reason and names the manual scope's layer and access class", () => {
    expect(
      planBody({
        effectiveAirac: "2612",
        target: { layer: "stands", minAccess: 3, redistributable: false },
        reason: "  坐标订正 ",
        entries: [suppress],
        tables: TABLES,
      }),
    ).toEqual({
      effectiveAirac: "2612",
      layer: "stands",
      minAccess: 3,
      redistributable: false,
      reason: "坐标订正",
      rows: [
        {
          table: "fix",
          op: "suppress",
          values: { ident: "TESTB", fir: "ZZZZ" },
        },
      ],
    });
  });
});

describe("manual target", () => {
  test("an edited row is corrected in a manual scope of its own layer and access class", () => {
    expect(
      rowTarget({
        ...resolvedFix,
        sourceScope: {
          ...resolvedFix.sourceScope,
          layer: "stands",
          minAccess: 3,
          effectiveMinAccess: 3,
        },
      }),
    ).toEqual({ layer: "stands", minAccess: 3, redistributable: false });
    expect(rowTarget(resolvedFix)).toEqual({
      layer: "core",
      minAccess: 1,
      redistributable: false,
    });
  });

  test("a manual row its upstream source constrains is corrected in the stricter class", () => {
    const constrained: VersionRow = {
      ...resolvedFix,
      sourceScope: {
        id: 7,
        layer: "core",
        scopeKey: "1r",
        manual: true,
        minAccess: 1,
        redistributable: true,
        effectiveMinAccess: 3,
        effectiveRedistributable: false,
      },
    };
    expect(rowTarget(constrained)).toEqual({
      layer: "core",
      minAccess: 3,
      redistributable: false,
    });
    expect(rowTarget(constrained, "withdraw")).toEqual({
      layer: "core",
      minAccess: 1,
      redistributable: true,
    });
    expect(stricterThanScope(constrained.sourceScope)).toBe(true);
    expect(stricterThanScope(resolvedFix.sourceScope)).toBe(false);
    expect(
      stricterThanScope({
        ...constrained.sourceScope,
        effectiveMinAccess: 1,
      }),
    ).toBe(true);
    expect(accessClass(3, false)).toBe("3n");
    expect(accessClass(1, true)).toBe("1r");
  });

  test("targets compare on every field", () => {
    const a = { layer: "core", minAccess: 1, redistributable: false };
    expect(sameTarget(a, { ...a })).toBe(true);
    expect(sameTarget(a, { ...a, layer: "stands" })).toBe(false);
    expect(sameTarget(a, { ...a, minAccess: 3 })).toBe(false);
    expect(sameTarget(a, { ...a, redistributable: true })).toBe(false);
  });
});

describe("head conflict", () => {
  const failure = (status: number, error: string) => ({
    ok: false as const,
    status,
    error,
    message: "m",
  });
  test("only a 409 with error conflict is a head conflict", () => {
    expect(isHeadConflict(failure(409, "conflict"))).toBe(true);
    expect(isHeadConflict(failure(409, "constraint"))).toBe(false);
    expect(isHeadConflict(failure(400, "conflict"))).toBe(false);
  });
});

describe("restore body", () => {
  test("a restore without tables or scopes is not sendable", () => {
    expect(restoreScoped({ tables: [], scopes: [] })).toBe(false);
    expect(restoreScoped({ tables: ["fix"], scopes: [] })).toBe(true);
    expect(restoreScoped({ tables: [], scopes: [4] })).toBe(true);
  });

  test("parses scope ids from free text", () => {
    expect(parseScopeIds("3, 4 x 4")).toEqual(null);
    expect(parseScopeIds(" 3, 4 4 ")).toEqual([3, 4]);
    expect(parseScopeIds("")).toEqual([]);
  });

  test("a publication bound must survive conversion to a number exactly", () => {
    expect(parsePublicationId("  ")).toBeUndefined();
    expect(parsePublicationId(" 42 ")).toBe(42);
    expect(parsePublicationId("9007199254740991")).toBe(9007199254740991);
    expect(parsePublicationId("9007199254740993")).toBe("tooLarge");
    expect(parsePublicationId("9999999999999999999")).toBe("tooLarge");
    expect(parsePublicationId("0")).toBe("invalid");
    expect(parsePublicationId("1e3")).toBe("invalid");
  });
});

describe("findResolved", () => {
  /* A nullable key column: NULL is not sent as a filter, so other keys share the result set. */
  const NAVAID: VersionTable = {
    name: "navaid",
    entity: [col("ident", "text", false), col("country", "text")],
    data: [],
  };
  const navaid = (country: string | null): VersionRow => ({
    ...resolvedFix,
    values: { ident: "TESTB", country },
  });
  const ok = (data: VersionRow[]): ApiResult<VersionRow[]> => ({
    ok: true,
    data,
    licence: null,
    nextCursor: null,
  });

  test("pages past the first page until the exact key turns up", async () => {
    const pages = [
      [navaid("AA"), navaid("BB")],
      [navaid("CC"), navaid(null)],
    ];
    const queries: string[] = [];
    const found = await findResolved(
      NAVAID,
      { ident: "TESTB", country: null },
      "2609",
      async (_table, query) => {
        queries.push(query);
        return ok(pages[queries.length - 1] ?? []);
      },
      2,
    );
    expect(found).toEqual({ ok: true, row: navaid(null) });
    expect(queries).toHaveLength(2);
    expect(new URLSearchParams(queries[1]).get("offset")).toBe("2");
    expect(new URLSearchParams(queries[1]).has("country")).toBe(false);
  });

  test("stops at a short page when the key is absent", async () => {
    let calls = 0;
    const found = await findResolved(
      NAVAID,
      { ident: "TESTB", country: null },
      "2609",
      async () => {
        calls += 1;
        return ok(calls === 1 ? [navaid("AA"), navaid("BB")] : [navaid("CC")]);
      },
      2,
    );
    expect(found).toEqual({ ok: true, row: null });
    expect(calls).toBe(2);
  });

  test("a failed page is an error, not an absent entity", async () => {
    let calls = 0;
    const found = await findResolved(
      NAVAID,
      { ident: "TESTB", country: null },
      "2609",
      async () => {
        calls += 1;
        return calls === 1
          ? ok([navaid("AA"), navaid("BB")])
          : { ok: false, status: 502, error: "upstream", message: "坏了" };
      },
      2,
    );
    expect(found).toMatchObject({ ok: false, status: 502, message: "坏了" });
  });
});

describe("draft revision", () => {
  test("a response stamped before a draft change is stale", () => {
    const revision = draftRevision();
    const before = revision.stamp();
    expect(revision.current(before)).toBe(true);
    revision.bump();
    expect(revision.current(before)).toBe(false);
    expect(revision.current(revision.stamp())).toBe(true);
  });

  test("publishing removes only the entries that were planned", () => {
    const entry = (ident: string): DraftEntry => ({
      table: "fix",
      op: "suppress",
      key: { ident, fir: "ZZZZ" },
      values: null,
      children: null,
      resolved: null,
    });
    const a = entry("TESTA");
    const b = entry("TESTB");
    const planned = [a, b];
    const replacedB = entry("TESTB");
    const added = entry("TESTC");
    const left = withoutPublished([a, replacedB, added], planned);
    expect(left).toHaveLength(2);
    expect(left[0]).toBe(replacedB);
    expect(left[1]).toBe(added);
    expect(withoutPublished(planned, planned)).toEqual([]);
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
      sourceScope: resolvedFix.sourceScope,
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
