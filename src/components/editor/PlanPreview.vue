<script setup lang="ts">
/**
 * 一份计划的差量预览：计数、新范围、截断说明，然后一笔写入一张卡片。
 *
 * **三栏，不是两栏。** 计划的 `before` 是同一个来源范围截至生效期的那一版；一条导入行上第
 * 一次手工订正时它是 null。只摆「改前 → 改后」，编辑会把那读成新增。所以编辑计划多一栏
 * 「现行」—— 编辑时读到的胜出行（`previewItems` 对上的 `resolved`），哪个来源、哪一期、哪
 * 次发布都写出来。「改动」按现行行比；没有现行行时按本来源改前比。
 *
 * 恢复计划没有草稿，也就没有现行行：只有两栏，每笔写明是哪个来源范围（`scopeId`）。
 *
 * 默认只列变了的列，每张卡片可以展开全部列。tombstone（撤回、压制、取消压制）只带键，不列
 * 列差量，只说现在是谁在服务这个实体。
 *
 * 纯展示：发布、返回修改这些按钮在父组件里。
 */
import { ref } from "vue";
import type { Plan, ScopeRef } from "@/lib/canDb";
import type { Translator } from "@/lib/i18n";
import type { PreviewItem } from "@/lib/publications";

const props = defineProps<{
  plan: Plan;
  items: PreviewItem[];
  restore: boolean;
  t: Translator;
}>();

const expanded = ref(new Set<number>());

function toggle(index: number) {
  const next = new Set(expanded.value);
  if (next.has(index)) next.delete(index);
  else next.add(index);
  expanded.value = next;
}

/** 缺的那一边（没有快照）是破折号，数据库里的 NULL 写成 NULL —— 两者不是一回事。 */
function show(value: unknown): string {
  if (value === undefined) return "—";
  if (value === null) return "NULL";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

function keyLabel(key: Record<string, unknown>): string {
  return Object.entries(key)
    .filter(([, v]) => v !== null && v !== undefined && v !== "")
    .map(([k, v]) => `${k}=${show(v)}`)
    .join(" ");
}

function scopeLabel(scope: ScopeRef): string {
  return `${scope.layer}/${scope.scopeKey}${scope.manual ? ` · ${props.t("manual")}` : ""}`;
}

const OP_BADGE: Record<string, string> = {
  upsert: "badge badge-info",
  withdraw: "badge badge-warning",
  suppress: "badge badge-danger",
  unsuppress: "badge badge-neutral",
};
</script>

<template>
  <section class="space-y-4" :aria-label="t('previewTitle')">
    <div class="flex flex-wrap items-baseline justify-between gap-2">
      <h2 class="text-title-3 text-ink">{{ t("previewTitle") }}</h2>
      <p class="tnum text-sm text-muted">
        {{
          t("counts", {
            upserts: plan.upserts,
            withdraws: plan.withdraws,
            suppresses: plan.suppresses,
            unchanged: plan.unchanged,
          })
        }}
      </p>
    </div>

    <div
      v-if="plan.newScopes.length"
      class="rounded-control bg-surface-sunken px-3 py-2 text-sm text-ink"
      role="note"
    >
      {{ t("newScopes", { scopes: plan.newScopes.join(", ") }) }}
    </div>
    <p class="text-xs text-faint">
      {{ restore ? t("restoreNote") : t("beforeNote") }}
    </p>
    <p v-if="plan.truncated" class="text-sm text-warning" role="note">
      {{ t("truncated", { n: plan.changes.length }) }}
    </p>
    <p
      v-if="!plan.changes.length"
      class="card p-4 text-sm text-muted"
      role="status"
    >
      {{ t("noChanges") }}
    </p>

    <ol class="space-y-3">
      <li
        v-for="(item, index) in items"
        :key="index"
        class="card space-y-3 p-3 sm:p-4"
      >
        <header class="flex flex-wrap items-center gap-2">
          <span :class="OP_BADGE[item.change.op] ?? 'badge badge-neutral'">
            {{ t(`opName.${item.change.op}`) }}
          </span>
          <span class="font-mono text-sm font-semibold text-ink">{{
            item.change.table
          }}</span>
          <span class="font-mono text-sm break-all text-ink">{{
            keyLabel(item.change.key)
          }}</span>
          <span v-if="item.isNew" class="badge badge-success">{{
            t("isNew")
          }}</span>
          <span v-if="item.change.scopeId" class="ml-auto text-xs text-faint">{{
            t("scopeId", { id: item.change.scopeId })
          }}</span>
        </header>

        <p v-if="item.resolved" class="text-xs text-muted">
          {{ t("current") }}：{{ scopeLabel(item.resolved.sourceScope) }} ·
          {{
            t("wonAt", {
              airac: item.resolved.effectiveAirac,
              id: item.resolved.publicationId,
            })
          }}
        </p>

        <template v-if="item.change.op === 'upsert'">
          <div
            v-if="item.columns.some((c) => c.changed) || expanded.has(index)"
            class="scroll-shadow-x relative overflow-x-auto"
          >
            <table class="w-full text-xs">
              <thead>
                <tr class="text-left text-muted">
                  <th class="py-1 pr-3 font-normal">{{ t("column") }}</th>
                  <th v-if="!restore" class="py-1 pr-3 font-normal">
                    {{ t("current") }}
                  </th>
                  <th class="py-1 pr-3 font-normal">
                    {{ t("sourceBefore") }}
                  </th>
                  <th class="py-1 font-normal">{{ t("after") }}</th>
                </tr>
              </thead>
              <tbody class="font-mono">
                <tr
                  v-for="col in expanded.has(index)
                    ? item.columns
                    : item.columns.filter((c) => c.changed)"
                  :key="col.name"
                  class="border-t border-subtle align-top"
                >
                  <td class="py-1 pr-3 text-muted">{{ col.name }}</td>
                  <td
                    v-if="!restore"
                    class="py-1 pr-3 break-all"
                    :class="col.current == null ? 'text-faint' : 'text-ink'"
                  >
                    {{ show(col.current) }}
                  </td>
                  <td
                    class="py-1 pr-3 break-all"
                    :class="col.before == null ? 'text-faint' : 'text-muted'"
                  >
                    {{ show(col.before) }}
                  </td>
                  <td
                    class="py-1 break-all"
                    :class="
                      col.changed ? 'font-semibold text-success' : 'text-ink'
                    "
                  >
                    {{ show(col.after) }}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <p v-else class="text-xs text-faint">
            {{ t("noColumnChanges") }}
          </p>
          <ul v-if="item.children.length" class="space-y-0.5 text-xs">
            <li
              v-for="child in item.children"
              :key="child.table"
              :class="child.changed ? 'text-success' : 'text-muted'"
            >
              {{
                child.changed
                  ? t("childDiff", {
                      table: child.table,
                      current: child.current ?? child.before ?? 0,
                      after: child.after,
                    })
                  : t("childSame", { table: child.table, after: child.after })
              }}
            </li>
          </ul>
          <button type="button" class="link text-xs" @click="toggle(index)">
            {{
              expanded.has(index)
                ? t("showChanged")
                : t("showAll", { n: item.columns.length })
            }}
          </button>
        </template>
      </li>
    </ol>
  </section>
</template>
