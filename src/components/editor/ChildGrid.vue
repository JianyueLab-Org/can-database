<script setup lang="ts">
/**
 * 组表整行里的一张子表：每条记录一行输入框，可以加、可以删。
 *
 * upsert 是整行快照，子记录也一样 —— 交上去的就是这张子表的全部记录，没列出来的不再存在。
 * 所以这里列出的是读到的全部记录，删一行就是真的删。值是字符串，变成 JSON 值是放进草稿时
 * 的事（`collectRow`）；认不出的数字按 `error`（行号加列名）标红。
 *
 * 列是登记表给的子表键列加资料列。键列（程序点的 `variant_seq`、`seq`）也要填：can-db
 * 按它们排子记录。
 */
import { Icon } from "@jianyuelab-org/can-ui";
import type { VersionTable } from "@/lib/canDb";
import type { Translator } from "@/lib/i18n";
import {
  type ChildRecord,
  childColumns,
  newChildRecord,
} from "@/lib/publications";

const props = defineProps<{
  spec: VersionTable;
  records: ChildRecord[];
  /** 标错的那一格：记录下标和列名。 */
  error: { index: number; column: string } | null;
  t: Translator;
}>();
const emit = defineEmits<{
  "update:records": [records: ChildRecord[]];
}>();

const columns = childColumns(props.spec);
const keyNames = new Set((props.spec.key ?? []).map((c) => c.name));

function edit(index: number, column: string, value: string) {
  emit(
    "update:records",
    props.records.map((r, i) =>
      i === index ? { ...r, cells: { ...r.cells, [column]: value } } : r,
    ),
  );
}

function add() {
  emit("update:records", [...props.records, newChildRecord(columns)]);
}

function remove(index: number) {
  emit(
    "update:records",
    props.records.filter((_, i) => i !== index),
  );
}
</script>

<template>
  <section class="space-y-2">
    <div class="flex items-center justify-between gap-2">
      <h3 class="font-mono text-sm font-semibold text-ink">
        {{ spec.name }}
        <span class="tnum ml-1 font-sans text-xs font-normal text-faint">{{
          t("childCount", { n: records.length })
        }}</span>
      </h3>
      <button
        type="button"
        class="btn btn-secondary h-8 px-2.5 text-xs"
        @click="add"
      >
        <Icon name="plus" class="size-4" />
        {{ t("childAdd") }}
      </button>
    </div>
    <p v-if="!records.length" class="text-xs text-faint">
      {{ t("childEmpty") }}
    </p>
    <div
      v-else
      class="scroll-shadow-x relative max-h-80 overflow-auto rounded-control border border-subtle"
    >
      <table class="w-full text-xs">
        <thead class="sticky top-0 bg-surface-sunken">
          <tr>
            <th class="w-px px-1 py-1 text-left font-normal text-faint">#</th>
            <th
              v-for="col in columns"
              :key="col.name"
              class="px-1 py-1 text-left font-mono font-normal whitespace-nowrap text-muted"
              :title="col.type"
            >
              {{ col.name }}
              <span v-if="keyNames.has(col.name)" class="text-can">*</span>
            </th>
            <th class="w-px">
              <span class="sr-only">{{ t("actions") }}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(record, index) in records" :key="index">
            <td class="tnum px-1 text-faint">{{ index + 1 }}</td>
            <td v-for="col in columns" :key="col.name" class="p-0.5">
              <label
                class="sr-only"
                :for="`child-${spec.name}-${index}-${col.name}`"
                >{{ col.name }} {{ index + 1 }}</label
              >
              <input
                :id="`child-${spec.name}-${index}-${col.name}`"
                :value="record.cells[col.name] ?? ''"
                class="input h-7 w-full min-w-20 px-1.5 font-mono text-xs"
                :class="
                  error?.index === index && error.column === col.name
                    ? 'input-error'
                    : ''
                "
                :aria-invalid="
                  error?.index === index && error.column === col.name
                    ? true
                    : undefined
                "
                autocomplete="off"
                spellcheck="false"
                @input="
                  edit(
                    index,
                    col.name,
                    ($event.target as HTMLInputElement).value,
                  )
                "
              />
            </td>
            <td class="p-0.5">
              <button
                type="button"
                class="icon-button size-7 hover:text-danger"
                :aria-label="t('childRemove', { n: index + 1 })"
                :title="t('childRemove', { n: index + 1 })"
                @click="remove(index)"
              >
                <Icon name="xMark" class="size-4" />
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>
