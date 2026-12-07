<script setup lang="ts">
/**
 * 发布编辑器左栏：`GET /aip/tables` 里的顶层版本表，顶上一个搜索框。
 *
 * 只列顶层表：现行行和计划都按顶层实体走，子表的记录（程序点、空域顶点……）随父表的整行
 * 一起读、一起改，没有自己的入口。组表下面一行小字写明它带哪些子表，免得找程序点的人以为
 * 这里没有。顺序是登记表的顺序，这里不重排。
 *
 * Enter 在只剩一张表时直接选中它。
 */
import { computed, ref } from "vue";
import type { VersionTable } from "@/lib/canDb";
import type { Translator } from "@/lib/i18n";
import { childTablesOf, topLevelTables } from "@/lib/publications";
import SearchField from "@/components/ui/SearchField.vue";

const props = defineProps<{
  tables: VersionTable[];
  current: string;
  t: Translator;
}>();
const emit = defineEmits<{ pick: [name: string] }>();

const query = ref("");

const entries = computed(() =>
  topLevelTables(props.tables).map((spec) => ({
    spec,
    children: childTablesOf(props.tables, spec.name).map((c) => c.name),
  })),
);

const shown = computed(() => {
  const needle = query.value.trim().toLowerCase();
  if (!needle) return entries.value;
  return entries.value.filter(
    (e) =>
      e.spec.name.includes(needle) ||
      e.children.some((c) => c.includes(needle)),
  );
});

function onSubmit() {
  const only = shown.value.length === 1 ? shown.value[0] : null;
  if (only) emit("pick", only.spec.name);
}
</script>

<template>
  <nav :aria-label="t('table')" class="space-y-2">
    <SearchField
      v-model="query"
      :label="t('tableSearch')"
      :placeholder="t('tableSearch')"
      @submit="onSubmit"
    />
    <p
      v-if="!shown.length"
      class="px-2 py-4 text-center text-sm text-muted"
      role="status"
    >
      {{ t("noTables") }}
    </p>
    <ul v-else class="space-y-px">
      <li v-for="entry in shown" :key="entry.spec.name">
        <button
          type="button"
          :aria-current="entry.spec.name === current ? 'page' : undefined"
          :class="[
            'flex w-full flex-col items-start rounded-control px-2 py-1.5 text-left font-mono text-[0.8125rem] transition-colors focus-visible:outline-2 focus-visible:outline-can',
            entry.spec.name === current
              ? 'bg-surface-sunken font-semibold text-ink'
              : 'text-muted hover:bg-surface-sunken hover:text-ink',
          ]"
          @click="emit('pick', entry.spec.name)"
        >
          <span class="w-full truncate">{{ entry.spec.name }}</span>
          <span
            v-if="entry.children.length"
            class="w-full truncate font-sans text-xs font-normal text-faint"
          >
            {{ t("childTablesHint", { tables: entry.children.join(", ") }) }}
          </span>
        </button>
      </li>
    </ul>
  </nav>
</template>
