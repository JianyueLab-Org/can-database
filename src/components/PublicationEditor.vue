<script setup lang="ts">
/**
 * 发布编辑器：选表 → 读现行行 → 改整行或标记撤回、压制 → 生成计划 → 预览差量 → 发布。
 *
 * 表、列、类型、实体键和子表全部来自 can-db 的 `GET /aip/tables`（页面 SSR 取好传进来）。
 * 这里不认识任何一张具体的表。
 *
 * **改动不直接写库。** 每一笔先进草稿（`DraftEntry`），草稿整份交给
 * `POST /aip/publications/plan` 存成计划，can-db 回答它会写什么（差量）；看过预览再
 * `POST /aip/publications/publish`，带上计划的 `head`。期间有人发布过，can-db 回 409：计划作
 * 废但草稿还在，「重新生成计划」先重读草稿里每个实体的现行行，再生成一次。
 *
 * **upsert 是整行快照**：资料列和组表的子记录要给全，没给的取默认值或 NULL，不继承。所以
 * 「编辑整行」从现行行起步，把读到的每一列、每一条子记录都填进表单。
 *
 * **生效周期和层在草稿非空时锁住。** 现行行是按那一期读的，草稿里每一笔的「现行」都是那一
 * 期的值；换了周期，预览的第三栏就在说另一期的事。
 *
 * 校验在 can-db：这里只把输入框的字符串变成 JSON 值，错误原样显示，违反约束时带约束名。
 */
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  reactive,
  ref,
} from "vue";
import {
  AlertBox,
  Drawer,
  EmptyState,
  Icon,
  Skeleton,
} from "@jianyuelab-org/can-ui";
import { createTranslator } from "@/lib/i18n";
import type {
  AiracCalendar,
  Plan,
  Row,
  RowValue,
  TableColumn,
  VersionOp,
  VersionRow,
  VersionTable,
} from "@/lib/canDb";
import {
  childColumns,
  childTablesOf,
  draftId,
  draftRevision,
  findResolved,
  entityKey,
  collectRow,
  loadChildRecords,
  type ChildRecord,
  InputError,
  isHeadConflict,
  loadRows,
  planBody,
  planPublication,
  previewItems,
  publishPlans,
  putEntry,
  rowColumns,
  rowTarget,
  stricterThanScope,
  accessClass,
  rowsQuery,
  sameTarget,
  toInput,
  topLevelTables,
  withoutPublished,
  type DraftEntry,
  type ManualTarget,
  type PreviewItem,
} from "@/lib/publications";
import TablePicker from "@/components/editor/TablePicker.vue";
import RowField from "@/components/editor/RowField.vue";
import ChildGrid from "@/components/editor/ChildGrid.vue";
import PlanPreview from "@/components/editor/PlanPreview.vue";

const props = defineProps<{
  tables: VersionTable[];
  /** SSR 取的 AIRAC 日历；can-db 答不上来时为 null。 */
  airac: AiracCalendar | null;
  /** 从地址栏解出的初始状态（SSR 解好，免得水合前后不一致）。 */
  initial: { table: string; airac: string; filter: Record<string, string> };
  messages: Record<string, unknown>;
}>();
const t = createTranslator(props.messages);

const PAGE = 50;
const AIRAC = /^[0-9]{4}$/;
const LAYERS = ["core", "stands"];
const OPS: VersionOp[] = ["upsert", "withdraw", "suppress", "unsuppress"];
const LEVELS = [1, 2, 3, 4];

const byName = computed(
  () => new Map(props.tables.map((spec) => [spec.name, spec])),
);
const topNames = computed(
  () => new Set(topLevelTables(props.tables).map((s) => s.name)),
);

/* --------------------------------------------------------------- 周期、表、筛选 */

const effectiveAirac = ref(props.initial.airac);
const airacValid = computed(() => AIRAC.test(effectiveAirac.value));
/** 手工范围：层与访问类。编辑现行行时取那一行的（见 `admit`），新实体用设置栏里选的。 */
const target = reactive<ManualTarget>({
  layer: "core",
  minAccess: 3,
  redistributable: false,
});
const tableName = ref(
  topNames.value.has(props.initial.table) ? props.initial.table : "",
);
const spec = computed(() => byName.value.get(tableName.value) ?? null);
const specKeys = computed(
  () => new Set((spec.value?.entity ?? []).map((c) => c.name)),
);
const filter = reactive<Record<string, string>>({ ...props.initial.filter });
const offset = ref(0);
const rows = ref<VersionRow[] | null>(null);
const loading = ref(false);
const loadError = ref("");
const pickerOpen = ref(false);
const notice = ref<{
  variant: "success" | "danger" | "info";
  text: string;
  href?: string;
} | null>(null);

const draft = ref<DraftEntry[]>([]);
const inDraft = computed(
  () => new Set(draft.value.map((e) => draftId(e.table, e.key))),
);
/** 草稿非空时周期和层锁住：草稿里的「现行」是按这一期读的。 */
const settingsLocked = computed(() => draft.value.length > 0);
/** 等计划、重读现行行时草稿变了，回来的结果作废（见 `makePlan`）。 */
const revision = draftRevision();
/**
 * 发布期间草稿不能改：发布的是计划生成时的那份草稿，成功后只拿掉那几笔；期间放进来的一笔看上去在
 * 草稿里，实际不在这次发布里。
 */
const draftLocked = computed(() => publishBusy.value);

/** 草稿的唯一写入口：每次都换修订号、作废手上的计划。 */
function setDraft(next: DraftEntry[]) {
  draft.value = next;
  revision.bump();
  discardPlan();
}

const filtered = computed(() =>
  (spec.value?.entity ?? []).some((c) => (filter[c.name] ?? "").trim()),
);
/** can-db 不给总数：一页取满就当还有下一页。 */
const hasNext = computed(() => (rows.value?.length ?? 0) === PAGE);

function syncUrl() {
  const params = new URLSearchParams();
  if (tableName.value) params.set("table", tableName.value);
  if (effectiveAirac.value) params.set("airac", effectiveAirac.value);
  for (const c of spec.value?.entity ?? []) {
    const v = (filter[c.name] ?? "").trim();
    if (v) params.set(c.name, v);
  }
  const qs = params.toString();
  window.history.replaceState(
    null,
    "",
    window.location.pathname + (qs ? `?${qs}` : ""),
  );
}

let loadTicket = 0;
async function load() {
  const ticket = ++loadTicket;
  rows.value = null;
  loadError.value = "";
  const s = spec.value;
  if (!s) return;
  if (!airacValid.value) {
    loadError.value = t("invalidAirac");
    return;
  }
  loading.value = true;
  const result = await loadRows(
    s.name,
    rowsQuery(s, filter, effectiveAirac.value, PAGE, offset.value),
  );
  // 连点两张表时，先发的那个请求后回来不该盖掉后一张。
  if (ticket !== loadTicket) return;
  loading.value = false;
  if (!result.ok) {
    loadError.value = result.message;
    return;
  }
  rows.value = result.data ?? [];
}

function pick(name: string) {
  tableName.value = name;
  for (const k of Object.keys(filter)) delete filter[k];
  offset.value = 0;
  pickerOpen.value = false;
  notice.value = null;
  syncUrl();
  load();
}

function applyFilter() {
  offset.value = 0;
  syncUrl();
  load();
}

function clearFilter() {
  for (const k of Object.keys(filter)) delete filter[k];
  applyFilter();
}

function turnTo(next: number) {
  offset.value = Math.max(0, next);
  load();
}

function chooseAirac(ident: string) {
  effectiveAirac.value = ident;
  applyFilter();
}

function guard(event: BeforeUnloadEvent) {
  if (draft.value.length) event.preventDefault();
}

onMounted(() => {
  window.addEventListener("beforeunload", guard);
  if (tableName.value) load();
});
onBeforeUnmount(() => window.removeEventListener("beforeunload", guard));

/* --------------------------------------------------------------- 显示 */

function display(value: RowValue | undefined): string {
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) return t("items", { n: value.length });
  if (typeof value === "boolean") return value ? t("true") : t("false");
  return String(value);
}

function keyLabel(key: Row): string {
  return Object.values(key)
    .filter((v) => v !== null && v !== "")
    .map((v) => display(v))
    .join(" · ");
}

const isNumeric = (col: TableColumn) =>
  ["integer", "smallint", "bigint", "double"].includes(col.type);

/**
 * 这个实体现在由谁服务。新增和按键操作时用：输入的键可能正是一条导入的实体，预览要把它
 * 的现行行摆出来。逐页找的规则和失败的处理见 `findResolved`。
 */
function lookupResolved(s: VersionTable, key: Row) {
  return findResolved(s, key, effectiveAirac.value);
}

/* --------------------------------------------------------------- 表单 */

type FormMode = "add" | "edit" | "key";
const formMode = ref<FormMode | null>(null);
const formTable = ref("");
const formOp = ref<VersionOp>("upsert");
const form = reactive<Record<string, string>>({});
const original = ref<Record<string, string>>({});
const childForm = ref<Record<string, ChildRecord[]>>({});
const formResolved = ref<VersionRow | null>(null);
/** 表单载入时的原值：没动过的输入框交回原值，空串和 NULL 不会互换。子记录各自带着。 */
const formLoaded = ref<Row>({});
const formError = ref("");
const errorColumn = ref("");
const childError = ref<{ table: string; index: number; column: string } | null>(
  null,
);
const formBusy = ref(false);

const formSpec = computed(() => byName.value.get(formTable.value) ?? null);
const entityNames = computed(
  () => new Set((formSpec.value?.entity ?? []).map((c) => c.name)),
);
const formColumns = computed(() => {
  const s = formSpec.value;
  if (!s) return [];
  return formOp.value === "upsert" ? rowColumns(s) : (s.entity ?? []);
});
const formChildren = computed(() => {
  const s = formSpec.value;
  return s?.group && formOp.value === "upsert"
    ? childTablesOf(props.tables, s.name)
    : [];
});

const formTitle = computed(() => {
  const table = formTable.value;
  if (formMode.value === "edit") {
    return t("formEdit", {
      table,
      key: keyLabel(
        entityKey(formSpec.value!, formResolved.value?.values ?? {}),
      ),
    });
  }
  return formMode.value === "add"
    ? t("formAdd", { table })
    : t("formKey", { table });
});

/** 修改整行时实体键列锁住：改了键就是另一个实体，旧的那个还在。 */
function isLocked(col: TableColumn): boolean {
  return formMode.value === "edit" && entityNames.value.has(col.name);
}

function isChanged(col: TableColumn): boolean {
  return (
    formMode.value === "edit" &&
    (form[col.name] ?? "") !== (original.value[col.name] ?? "")
  );
}

function childStrings(
  s: VersionTable,
  source: Record<string, Row[]> | null | undefined,
) {
  const out: Record<string, ChildRecord[]> = {};
  for (const child of childTablesOf(props.tables, s.name)) {
    out[child.name] = loadChildRecords(
      childColumns(child),
      source?.[child.name] ?? [],
    );
  }
  return out;
}

/**
 * 打开表单。`row` 是现行行（编辑整行），`entry` 是草稿里已有的一笔（回来修改）。新增和按键
 * 操作把当前筛选的键值预填进去。
 */
function openForm(
  mode: FormMode,
  s: VersionTable,
  source: { row?: VersionRow; entry?: DraftEntry; op?: VersionOp } = {},
) {
  formMode.value = mode;
  formTable.value = s.name;
  formOp.value = source.entry?.op ?? source.op ?? "upsert";
  formResolved.value = source.row ?? source.entry?.resolved ?? null;
  formError.value = "";
  errorColumn.value = "";
  childError.value = null;
  const values: Row =
    source.entry?.values ?? source.entry?.key ?? source.row?.values ?? {};
  formLoaded.value = values;
  for (const k of Object.keys(form)) delete form[k];
  const snapshot: Record<string, string> = {};
  for (const col of rowColumns(s)) {
    snapshot[col.name] = toInput(col, values[col.name]);
    if (mode !== "edit" && !source.entry && filter[col.name]) {
      snapshot[col.name] = filter[col.name]!.trim();
    }
  }
  Object.assign(form, snapshot);
  childForm.value = childStrings(
    s,
    source.entry?.children ?? source.row?.children,
  );
  const base = source.row ?? source.entry?.resolved;
  original.value = base
    ? Object.fromEntries(
        rowColumns(s).map((col) => [
          col.name,
          toInput(col, base.values[col.name]),
        ]),
      )
    : {};
}

function closeForm() {
  if (!formBusy.value) formMode.value = null;
}

async function focusError() {
  await nextTick();
  const el = errorColumn.value
    ? document.getElementById(`field-${errorColumn.value}`)
    : childError.value
      ? document.getElementById(
          `child-${childError.value.table}-${childError.value.index}-${childError.value.column}`,
        )
      : null;
  el?.scrollIntoView({ block: "center" });
  el?.focus();
}

async function toDraft() {
  const s = formSpec.value;
  if (!s || !formMode.value || draftLocked.value) return;
  formError.value = "";
  errorColumn.value = "";
  childError.value = null;

  let values: Row;
  const children: Record<string, Row[]> = {};
  try {
    values = collectRow(formColumns.value, form, formLoaded.value);
    for (const child of formChildren.value) {
      const cols = childColumns(child);
      children[child.name] = (childForm.value[child.name] ?? []).map(
        (record, index) => {
          try {
            return collectRow(cols, record.cells, record.loaded);
          } catch (error) {
            if (error instanceof InputError) {
              childError.value = {
                table: child.name,
                index,
                column: error.column,
              };
            }
            throw error;
          }
        },
      );
    }
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    if (!childError.value) errorColumn.value = error.column;
    formError.value = t("invalidNumber", { column: error.column });
    void focusError();
    return;
  }

  const missing = (s.entity ?? []).find(
    (c) =>
      !c.nullable &&
      (values[c.name] === null ||
        values[c.name] === undefined ||
        values[c.name] === ""),
  );
  if (missing) {
    errorColumn.value = missing.name;
    formError.value = t("keyRequired", { column: missing.name });
    void focusError();
    return;
  }

  const key = entityKey(s, values);
  let resolved = formResolved.value;
  if (formMode.value !== "edit") {
    formBusy.value = true;
    const found = await lookupResolved(s, key);
    formBusy.value = false;
    if (!found.ok) {
      formError.value = found.message;
      return;
    }
    resolved = found.row;
  }
  if (draftLocked.value) return;
  const op = formOp.value;
  const refused = admit(s.name, key, resolved, op);
  if (refused) {
    formError.value = refused;
    return;
  }
  setDraft(
    putEntry(draft.value, {
      table: s.name,
      op,
      key,
      values: op === "upsert" ? values : null,
      children: op === "upsert" && s.group ? children : null,
      resolved,
    }),
  );
  formMode.value = null;
}

/**
 * 一笔要编辑现行行时，手工范围取那一行的层与生效访问类（can-db 拒绝比任一上游来源更宽的范围）；
 * 撤销取那一行自己所在的范围。生效访问类比行所在的手工范围严时，订正改写进更严的手工范围，并在
 * 提示里说明原因。草稿里已有别的实体、而它们的范围不同时拒绝：一份计划只落在一个手工范围里。
 * 新实体沿用设置栏的范围。返回拒绝的说明，空串是收下。
 */
function admit(
  table: string,
  key: Row,
  resolved: VersionRow | null,
  op: VersionOp,
): string {
  if (!resolved) return "";
  const want = rowTarget(resolved, op);
  const id = draftId(table, key);
  const others = draft.value.some((e) => draftId(e.table, e.key) !== id);
  if (others && !sameTarget(want, target)) {
    return t("targetMismatch", {
      layer: want.layer,
      access: accessClass(want.minAccess, want.redistributable),
      draftLayer: target.layer,
      draftAccess: accessClass(target.minAccess, target.redistributable),
    });
  }
  Object.assign(target, want);
  const scope = resolved.sourceScope;
  if (op === "upsert" && stricterThanScope(scope)) {
    notice.value = {
      variant: "info",
      text: t("targetStricter", {
        scope: `${scope.layer}/${scope.scopeKey}`,
        effective: accessClass(want.minAccess, want.redistributable),
      }),
    };
  }
  return "";
}

function quick(row: VersionRow, op: VersionOp) {
  const s = spec.value;
  if (!s || draftLocked.value) return;
  const key = entityKey(s, row.values);
  const refused = admit(s.name, key, row, op);
  if (refused) {
    notice.value = { variant: "danger", text: refused };
    return;
  }
  setDraft(
    putEntry(draft.value, {
      table: s.name,
      op,
      key,
      values: null,
      children: null,
      resolved: row,
    }),
  );
}

function editEntry(entry: DraftEntry) {
  const s = byName.value.get(entry.table);
  if (!s || draftLocked.value) return;
  openForm(
    entry.resolved && entry.op === "upsert"
      ? "edit"
      : entry.op === "upsert"
        ? "add"
        : "key",
    s,
    { entry },
  );
}

function removeEntry(index: number) {
  if (draftLocked.value) return;
  setDraft(draft.value.filter((_, i) => i !== index));
}

function clearDraft() {
  if (draftLocked.value) return;
  setDraft([]);
}

/* --------------------------------------------------------------- 计划与发布 */

const reason = ref("");
const plan = ref<Plan | null>(null);
/** 生成 `plan` 时交上去的那份草稿：预览按它对，发布成功后只从草稿里拿掉它。 */
const planned = ref<DraftEntry[]>([]);
const items = ref<PreviewItem[]>([]);
const planBusy = ref(false);
const planError = ref("");
const conflict = ref(false);
const publishBusy = ref(false);

function discardPlan() {
  plan.value = null;
  planned.value = [];
  items.value = [];
  planError.value = "";
  conflict.value = false;
}

async function makePlan() {
  if (!reason.value.trim()) {
    planError.value = t("reasonRequired");
    return;
  }
  const stamp = revision.stamp();
  const entries = draft.value;
  planBusy.value = true;
  planError.value = "";
  conflict.value = false;
  const result = await planPublication(
    planBody({
      effectiveAirac: effectiveAirac.value,
      target: { ...target },
      reason: reason.value,
      entries,
      tables: props.tables,
    }),
  );
  planBusy.value = false;
  // 等待期间草稿改过：这份计划说的是旧草稿，丢掉，成员按新草稿再生成一次。
  if (!revision.current(stamp)) return;
  if (!result.ok) {
    planError.value = result.constraint
      ? `${t("constraint", { constraint: result.constraint })}：${result.message}`
      : result.message;
    return;
  }
  plan.value = result.data;
  planned.value = entries;
  items.value = previewItems(result.data.changes, entries, props.tables);
}

/** 409 之后：先重读草稿里每个实体的现行行（别人刚发布过，旧的那份不算数了），再生成计划。 */
async function replan() {
  const stamp = revision.stamp();
  planBusy.value = true;
  const refreshed: DraftEntry[] = [];
  for (const entry of draft.value) {
    const s = byName.value.get(entry.table);
    if (!s) {
      refreshed.push(entry);
      continue;
    }
    const found = await lookupResolved(s, entry.key);
    if (!revision.current(stamp)) {
      planBusy.value = false;
      return;
    }
    if (!found.ok) {
      planBusy.value = false;
      planError.value = found.message;
      return;
    }
    refreshed.push({ ...entry, resolved: found.row });
  }
  setDraft(refreshed);
  await makePlan();
}

async function publish() {
  const p = plan.value;
  if (!p) return;
  const published = planned.value;
  publishBusy.value = true;
  planError.value = "";
  const result = await publishPlans([p.id], p.head);
  publishBusy.value = false;
  if (!result.ok) {
    conflict.value = isHeadConflict(result);
    planError.value = conflict.value ? t("conflict") : result.message;
    return;
  }
  const id = result.data.publicationId;
  notice.value = {
    variant: "success",
    text: t("published", { id }),
    href: `/publications/${id}`,
  };
  setDraft(withoutPublished(draft.value, published));
  reason.value = "";
  load();
}
</script>

<template>
  <div class="space-y-6">
    <!-- 周期和层：行按这一期读，改动从这一期起生效。 -->
    <section class="card flex flex-wrap items-end gap-4 p-3 sm:p-4">
      <div>
        <label class="mb-1 block text-xs text-muted" for="editor-airac">{{
          t("effectiveAirac")
        }}</label>
        <input
          id="editor-airac"
          v-model="effectiveAirac"
          class="input h-9 w-24 font-mono"
          :class="airacValid ? '' : 'input-error'"
          inputmode="numeric"
          maxlength="4"
          autocomplete="off"
          :disabled="settingsLocked"
          @change="applyFilter"
        />
      </div>
      <div v-if="airac" class="flex flex-wrap gap-1.5">
        <button
          v-for="cycle in [
            { label: t('airacCurrent'), ident: airac.current.ident },
            { label: t('airacNext'), ident: airac.next.ident },
          ]"
          :key="cycle.ident"
          type="button"
          class="chip h-9"
          :aria-pressed="effectiveAirac === cycle.ident"
          :disabled="settingsLocked"
          @click="chooseAirac(cycle.ident)"
        >
          {{ t("airacChip", cycle) }}
        </button>
      </div>
      <div>
        <label class="mb-1 block text-xs text-muted" for="editor-layer">{{
          t("layer")
        }}</label>
        <select
          id="editor-layer"
          v-model="target.layer"
          class="input h-9 font-mono"
          :disabled="settingsLocked"
        >
          <option v-for="name in LAYERS" :key="name" :value="name">
            {{ name }}
          </option>
        </select>
      </div>
      <div>
        <label class="mb-1 block text-xs text-muted" for="editor-level">{{
          t("minAccess")
        }}</label>
        <select
          id="editor-level"
          v-model.number="target.minAccess"
          class="input h-9"
          :disabled="settingsLocked"
        >
          <option v-for="n in LEVELS" :key="n" :value="n">
            {{ t(`level.${n}`) }}
          </option>
        </select>
      </div>
      <label class="flex h-9 items-center gap-2 text-sm text-ink">
        <input
          v-model="target.redistributable"
          type="checkbox"
          :disabled="settingsLocked"
        />
        {{ t("redistributable") }}
      </label>
      <p class="min-w-48 flex-1 text-xs text-faint">
        {{ settingsLocked ? t("airacLocked") : t("airacHint") }}
        {{ t("targetHint") }}
      </p>
    </section>

    <AlertBox
      v-if="notice"
      :variant="notice.variant"
      dismissible
      @dismiss="notice = null"
    >
      {{ notice.text }}
      <a v-if="notice.href" :href="notice.href" class="link ml-2">{{
        t("openPublication")
      }}</a>
    </AlertBox>

    <div class="grid gap-6 lg:grid-cols-[15rem_minmax(0,1fr)] lg:items-start">
      <!-- 左栏：顶层表。手机上收成一个按钮，选完自己收起来。 -->
      <aside class="lg:sticky lg:top-6">
        <button
          type="button"
          class="btn btn-secondary w-full justify-between lg:hidden"
          :aria-expanded="pickerOpen"
          aria-controls="editor-table-picker"
          @click="pickerOpen = !pickerOpen"
        >
          <span class="flex min-w-0 items-center gap-2">
            <span class="text-xs font-normal text-muted">{{ t("table") }}</span>
            <span class="truncate font-mono">{{
              tableName || t("pickTable")
            }}</span>
          </span>
          <Icon
            name="chevronDown"
            class="size-4 transition-transform"
            :class="pickerOpen ? 'rotate-180' : ''"
          />
        </button>
        <div
          id="editor-table-picker"
          :class="[
            'card mt-2 p-2 lg:mt-0 lg:block lg:max-h-[calc(100dvh-8rem)] lg:overflow-y-auto',
            pickerOpen ? 'block' : 'hidden',
          ]"
        >
          <TablePicker
            :tables="tables"
            :current="tableName"
            :t="t"
            @pick="pick"
          />
        </div>
      </aside>

      <section class="min-w-0 space-y-4">
        <EmptyState
          v-if="!spec"
          class="card"
          icon="squaresPlus"
          :title="t('pickTable')"
          :description="t('pickTableHint')"
        />

        <template v-else>
          <h2 class="text-title-3 font-mono font-semibold text-ink">
            {{ spec.name }}
          </h2>

          <!-- 工具条：按实体键列筛，右边新增和按键操作。 -->
          <form
            class="card flex flex-wrap items-end gap-3 p-3"
            @submit.prevent="applyFilter"
          >
            <div
              v-for="col in spec.entity ?? []"
              :key="col.name"
              class="min-w-28 flex-1 sm:max-w-44"
            >
              <label
                class="mb-1 block font-mono text-xs text-muted"
                :for="`filter-${col.name}`"
              >
                {{ col.name }}
              </label>
              <input
                :id="`filter-${col.name}`"
                v-model="filter[col.name]"
                class="input h-9 w-full font-mono"
                autocomplete="off"
                spellcheck="false"
                :placeholder="t('any')"
              />
            </div>
            <div class="flex items-center gap-2">
              <button type="submit" class="btn btn-secondary h-9">
                <Icon name="funnel" class="size-4" />
                {{ t("filter") }}
              </button>
              <button
                v-if="filtered"
                type="button"
                class="btn btn-ghost h-9"
                @click="clearFilter"
              >
                {{ t("clearFilter") }}
              </button>
            </div>
            <div class="ml-auto flex items-center gap-2">
              <button
                type="button"
                class="btn btn-secondary h-9"
                :disabled="draftLocked"
                @click="openForm('key', spec, { op: 'suppress' })"
              >
                {{ t("keyOp") }}
              </button>
              <button
                type="button"
                class="btn btn-primary h-9"
                :disabled="draftLocked"
                @click="openForm('add', spec)"
              >
                <Icon name="plus" class="size-4" />
                {{ t("add") }}
              </button>
            </div>
          </form>

          <Skeleton v-if="loading" variant="table" :count="8" />

          <AlertBox v-else-if="loadError" variant="danger">
            <div class="flex flex-wrap items-center gap-3">
              <span class="min-w-0 flex-1">{{ loadError }}</span>
              <button
                type="button"
                class="btn btn-secondary h-8 px-2.5 text-xs"
                @click="load"
              >
                {{ t("retry") }}
              </button>
            </div>
          </AlertBox>

          <div v-else-if="rows && !rows.length" class="card">
            <EmptyState
              compact
              :icon="filtered ? 'funnel' : 'squaresPlus'"
              :title="filtered ? t('emptyFiltered') : t('emptyTable')"
              :description="
                filtered ? t('emptyFilteredHint') : t('emptyTableHint')
              "
            />
          </div>

          <template v-else-if="rows">
            <div
              class="scroll-shadow-x relative overflow-x-auto"
              style="--scroll-shadow-bg: var(--surface)"
            >
              <table class="data-table w-full text-sm">
                <thead>
                  <tr>
                    <th class="w-px">
                      <span class="sr-only">{{ t("actions") }}</span>
                    </th>
                    <th class="whitespace-nowrap">{{ t("source") }}</th>
                    <th
                      v-for="col in rowColumns(spec)"
                      :key="col.name"
                      class="font-mono whitespace-nowrap"
                      :class="isNumeric(col) ? 'text-right' : ''"
                      :title="col.type"
                    >
                      <span class="inline-flex items-center gap-1">
                        <Icon
                          v-if="specKeys.has(col.name)"
                          name="key"
                          class="size-3 text-can"
                          :label="t('keyColumn')"
                        />
                        {{ col.name }}
                      </span>
                    </th>
                    <th
                      v-for="child in spec.group
                        ? childTablesOf(tables, spec.name)
                        : []"
                      :key="child.name"
                      class="font-mono whitespace-nowrap text-right"
                    >
                      {{ child.name }}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  <tr
                    v-for="row in rows"
                    :key="draftId(spec.name, entityKey(spec, row.values))"
                  >
                    <td :data-label="t('actions')" class="w-px">
                      <div class="flex items-center gap-0.5">
                        <button
                          type="button"
                          class="icon-button size-8"
                          :aria-label="`${t('editRow')} ${keyLabel(entityKey(spec, row.values))}`"
                          :title="t('editRow')"
                          :disabled="draftLocked"
                          @click="openForm('edit', spec, { row })"
                        >
                          <Icon name="pencilSquare" class="size-4" />
                        </button>
                        <button
                          v-if="row.sourceScope.manual"
                          type="button"
                          class="icon-button size-8"
                          :aria-label="`${t('withdrawRow')} ${keyLabel(entityKey(spec, row.values))}`"
                          :title="t('withdrawRow')"
                          :disabled="draftLocked"
                          @click="quick(row, 'withdraw')"
                        >
                          <Icon name="arrowPath" class="size-4" />
                        </button>
                        <button
                          type="button"
                          class="icon-button size-8 hover:text-danger"
                          :aria-label="`${t('suppressRow')} ${keyLabel(entityKey(spec, row.values))}`"
                          :title="t('suppressRow')"
                          :disabled="draftLocked"
                          @click="quick(row, 'suppress')"
                        >
                          <Icon name="xCircle" class="size-4" />
                        </button>
                      </div>
                    </td>
                    <td :data-label="t('source')" class="whitespace-nowrap">
                      <span class="font-mono text-xs text-ink"
                        >{{ row.sourceScope.layer }}/{{
                          row.sourceScope.scopeKey
                        }}</span
                      >
                      <span
                        v-if="stricterThanScope(row.sourceScope)"
                        class="badge badge-warning ml-1"
                        :title="t('effectiveClassHint')"
                        >{{
                          t("effectiveClass", {
                            effective: accessClass(
                              row.sourceScope.effectiveMinAccess,
                              row.sourceScope.effectiveRedistributable,
                            ),
                          })
                        }}</span
                      >
                      <span
                        v-if="row.sourceScope.manual"
                        class="badge badge-info ml-1"
                        >{{ t("manual") }}</span
                      >
                      <span
                        v-if="
                          inDraft.has(
                            draftId(spec.name, entityKey(spec, row.values)),
                          )
                        "
                        class="badge badge-warning ml-1"
                        >{{ t("inDraft") }}</span
                      >
                      <span class="tnum block text-xs text-faint">{{
                        t("wonAt", {
                          airac: row.effectiveAirac,
                          id: row.publicationId,
                        })
                      }}</span>
                    </td>
                    <td
                      v-for="col in rowColumns(spec)"
                      :key="col.name"
                      :data-label="col.name"
                      :class="[
                        isNumeric(col) ? 'tnum text-right' : '',
                        specKeys.has(col.name) ? 'font-mono text-ink' : '',
                        'max-w-64 truncate',
                      ]"
                      :title="display(row.values[col.name])"
                    >
                      <span
                        v-if="
                          row.values[col.name] === null ||
                          row.values[col.name] === undefined
                        "
                        class="text-faint"
                        >—</span
                      >
                      <template v-else>{{
                        display(row.values[col.name])
                      }}</template>
                    </td>
                    <td
                      v-for="child in spec.group
                        ? childTablesOf(tables, spec.name)
                        : []"
                      :key="child.name"
                      :data-label="child.name"
                      class="tnum text-right"
                    >
                      {{ row.children?.[child.name]?.length ?? 0 }}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </template>

          <!--
            翻页放在行列表外面：一页正好 50 行时 hasNext 会多翻一页，那一页是空的，翻页条跟着行
            一起消失就回不去了。
          -->
          <div
            v-if="rows && !loading && !loadError && (offset > 0 || hasNext)"
            class="tnum flex flex-wrap items-center gap-2 text-sm text-muted"
          >
            <span class="mr-auto">{{
              rows.length
                ? t("shown", { from: offset + 1, to: offset + rows.length })
                : ""
            }}</span>
            <button
              type="button"
              class="btn btn-secondary h-8 px-2.5 text-xs"
              :disabled="offset === 0"
              @click="turnTo(offset - PAGE)"
            >
              <Icon name="chevronLeft" class="size-4" />
              {{ t("prev") }}
            </button>
            <button
              type="button"
              class="btn btn-secondary h-8 px-2.5 text-xs"
              :disabled="!hasNext"
              @click="turnTo(offset + PAGE)"
            >
              {{ t("next") }}
              <Icon name="chevronRight" class="size-4" />
            </button>
          </div>
        </template>
      </section>
    </div>

    <!-- 草稿：理由、来源策略，生成计划。计划生成后在这里预览、发布。 -->
    <section class="card space-y-4 p-3 sm:p-4" aria-labelledby="draft-title">
      <div class="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="draft-title" class="text-title-3 text-ink">
          {{ t("draft") }}
          <span class="tnum ml-1 text-sm font-normal text-muted">{{
            t("draftCount", { n: draft.length })
          }}</span>
        </h2>
        <button
          v-if="draft.length && !plan"
          type="button"
          class="btn btn-ghost h-8 px-2.5 text-xs"
          :disabled="draftLocked"
          @click="clearDraft"
        >
          {{ t("draftClear") }}
        </button>
      </div>

      <p v-if="!draft.length" class="text-sm text-muted">
        {{ t("draftEmpty") }}
      </p>

      <template v-else-if="!plan">
        <ul class="divide-y divide-subtle">
          <li
            v-for="(entry, index) in draft"
            :key="draftId(entry.table, entry.key)"
            class="flex flex-wrap items-center gap-2 py-2"
          >
            <span class="badge badge-neutral">{{
              t(`opName.${entry.op}`)
            }}</span>
            <span class="font-mono text-sm text-muted">{{ entry.table }}</span>
            <span class="min-w-0 flex-1 truncate font-mono text-sm text-ink">{{
              keyLabel(entry.key)
            }}</span>
            <button
              type="button"
              class="btn btn-ghost h-8 px-2.5 text-xs"
              :disabled="draftLocked"
              @click="editEntry(entry)"
            >
              {{ t("draftEdit") }}
            </button>
            <button
              type="button"
              class="icon-button size-8 hover:text-danger"
              :aria-label="`${t('draftRemove')} ${keyLabel(entry.key)}`"
              :title="t('draftRemove')"
              :disabled="draftLocked"
              @click="removeEntry(index)"
            >
              <Icon name="xMark" class="size-4" />
            </button>
          </li>
        </ul>
        <p class="text-xs text-faint">{{ t("draftLeave") }}</p>

        <div>
          <label class="mb-1 block text-sm text-ink" for="draft-reason">{{
            t("reason")
          }}</label>
          <textarea
            id="draft-reason"
            v-model="reason"
            rows="2"
            class="input w-full"
            aria-describedby="draft-reason-hint"
          />
          <p id="draft-reason-hint" class="mt-1 text-xs text-faint">
            {{ t("reasonHint") }}
          </p>
        </div>

        <AlertBox v-if="planError" variant="danger">{{ planError }}</AlertBox>

        <div class="flex justify-end">
          <button
            type="button"
            class="btn btn-primary"
            :disabled="planBusy"
            @click="makePlan"
          >
            {{ planBusy ? t("planning") : t("plan") }}
          </button>
        </div>
      </template>

      <template v-else>
        <PlanPreview :plan="plan" :items="items" :restore="false" :t="t" />
        <p
          v-if="
            !plan.changes.length && draft.some((e) => e.op === 'unsuppress')
          "
          class="text-sm text-warning"
          role="note"
        >
          {{
            t("unsuppressEmpty", {
              layer: target.layer,
              access: accessClass(target.minAccess, target.redistributable),
            })
          }}
        </p>
        <AlertBox v-if="planError" :variant="conflict ? 'warning' : 'danger'">
          <div class="flex flex-wrap items-center gap-3">
            <span class="min-w-0 flex-1">{{ planError }}</span>
            <button
              v-if="conflict"
              type="button"
              class="btn btn-secondary h-8 px-2.5 text-xs"
              :disabled="planBusy"
              @click="replan"
            >
              {{ planBusy ? t("planning") : t("replan") }}
            </button>
          </div>
        </AlertBox>
        <div class="flex flex-wrap justify-end gap-2">
          <button
            type="button"
            class="btn btn-secondary"
            :disabled="publishBusy || planBusy"
            @click="discardPlan"
          >
            {{ t("backToDraft") }}
          </button>
          <button
            type="button"
            class="btn btn-primary"
            :disabled="
              publishBusy || planBusy || conflict || !plan.changes.length
            "
            @click="publish"
          >
            {{ publishBusy ? t("publishing") : t("publish") }}
          </button>
        </div>
      </template>
    </section>

    <!-- 整行 / 按键操作：右侧抽屉。 -->
    <Drawer
      :open="formMode !== null"
      side="right"
      width="40rem"
      :title="formTitle"
      :dismissible="!formBusy"
      @update:open="(v: boolean) => (v ? null : closeForm())"
    >
      <form id="row-form" class="space-y-4" @submit.prevent="toDraft">
        <div>
          <label class="mb-1 block text-xs text-muted" for="form-op">{{
            t("op")
          }}</label>
          <select id="form-op" v-model="formOp" class="input w-full">
            <option v-for="op in OPS" :key="op" :value="op">
              {{ t(`opName.${op}`) }}
            </option>
          </select>
          <p class="mt-1 text-xs text-faint">
            {{
              t(`opHint.${formOp}`, {
                layer: target.layer,
                access: accessClass(target.minAccess, target.redistributable),
              })
            }}
          </p>
        </div>
        <AlertBox v-if="formError && !errorColumn" variant="danger">
          {{ formError }}
        </AlertBox>
        <div class="grid gap-x-4 gap-y-4 sm:grid-cols-2">
          <RowField
            v-for="col in formColumns"
            :key="col.name"
            :model-value="form[col.name] ?? ''"
            @update:model-value="(v: string) => (form[col.name] = v)"
            :class="col.type === 'double[]' ? 'sm:col-span-2' : ''"
            :col="col"
            mode="add"
            :is-key="entityNames.has(col.name)"
            :locked="isLocked(col)"
            :changed="isChanged(col)"
            :error="errorColumn === col.name ? formError : ''"
            :t="t"
          />
        </div>
        <div v-if="formChildren.length" class="space-y-4">
          <h3 class="text-sm font-semibold text-ink">{{ t("children") }}</h3>
          <ChildGrid
            v-for="child in formChildren"
            :key="child.name"
            :spec="child"
            :records="childForm[child.name] ?? []"
            :error="
              childError?.table === child.name
                ? { index: childError.index, column: childError.column }
                : null
            "
            :t="t"
            @update:records="(r) => (childForm[child.name] = r)"
          />
        </div>
      </form>

      <template #footer>
        <div class="flex items-center justify-end gap-2">
          <button
            type="button"
            class="btn btn-secondary"
            :disabled="formBusy"
            @click="closeForm"
          >
            {{ t("cancel") }}
          </button>
          <button
            type="submit"
            form="row-form"
            class="btn btn-primary"
            :disabled="formBusy || draftLocked"
          >
            {{ t("toDraft") }}
          </button>
        </div>
      </template>
    </Drawer>
  </div>
</template>
