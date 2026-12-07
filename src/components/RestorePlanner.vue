<script setup lang="ts">
/**
 * 恢复：把数据恢复成某一期（可选截至某次发布）的状态，作为一次新的发布从生效周期起生效。
 *
 * 流程和发布编辑器一样是两步：`POST /aip/publications/restore/plan` 存成计划、拿回差量，看过
 * 预览再 `POST /aip/publications/publish`。恢复计划只能单独发布。409 是期间有人发布过：重新
 * 生成计划，再看一遍。
 *
 * 哪些行要回退、回到哪一版，全是 can-db 算的。这里不比较周期号的先后 —— 目标期晚于生效期
 * 时 can-db 回 400，原样显示。
 */
import { computed, ref } from "vue";
import { AlertBox } from "@jianyuelab-org/can-ui";
import { createTranslator } from "@/lib/i18n";
import type { AiracCalendar, Plan, VersionTable } from "@/lib/canDb";
import {
  isHeadConflict,
  parsePublicationId,
  parseScopeIds,
  planRestore,
  previewItems,
  publishPlans,
  restoreScoped,
  topLevelTables,
  type PreviewItem,
} from "@/lib/publications";
import PlanPreview from "@/components/editor/PlanPreview.vue";

const props = defineProps<{
  tables: VersionTable[];
  airac: AiracCalendar | null;
  initial: {
    targetAirac: string;
    publicationId: string;
    effectiveAirac: string;
  };
  messages: Record<string, unknown>;
}>();
const t = createTranslator(props.messages);

const AIRAC = /^[0-9]{4}$/;

const targetAirac = ref(props.initial.targetAirac);
const publicationId = ref(props.initial.publicationId);
const effectiveAirac = ref(props.initial.effectiveAirac);
const reason = ref("");
/** 恢复必须点名表或来源范围：can-db 拒绝整库恢复，整库比对在服务进程里装不下。 */
const topTables = computed(() =>
  topLevelTables(props.tables).map((s) => s.name),
);
const pickedTables = ref<string[]>([]);
const scopeText = ref("");

const plan = ref<Plan | null>(null);
const items = ref<PreviewItem[]>([]);
const busy = ref(false);
const error = ref("");
const conflict = ref(false);
const published = ref<number | null>(null);

function discardPlan() {
  plan.value = null;
  items.value = [];
  error.value = "";
  conflict.value = false;
}

async function makePlan() {
  discardPlan();
  published.value = null;
  if (!AIRAC.test(targetAirac.value) || !AIRAC.test(effectiveAirac.value)) {
    error.value = t("invalidAirac");
    return;
  }
  const bound = parsePublicationId(publicationId.value);
  if (bound === "invalid") {
    error.value = t("invalidPublication");
    return;
  }
  if (bound === "tooLarge") {
    error.value = t("publicationTooLarge");
    return;
  }
  if (!reason.value.trim()) {
    error.value = t("reasonRequired");
    return;
  }
  const scopes = parseScopeIds(scopeText.value);
  if (scopes === null) {
    error.value = t("restoreScopesInvalid");
    return;
  }
  const only = { tables: [...pickedTables.value], scopes };
  if (!restoreScoped(only)) {
    error.value = t("restoreScopeRequired");
    return;
  }
  busy.value = true;
  const result = await planRestore({
    targetAirac: targetAirac.value,
    ...(bound === undefined ? {} : { publicationId: bound }),
    effectiveAirac: effectiveAirac.value,
    ...only,
    reason: reason.value.trim(),
  });
  busy.value = false;
  if (!result.ok) {
    error.value = result.message;
    return;
  }
  plan.value = result.data;
  items.value = previewItems(result.data.changes, [], props.tables);
}

async function publish() {
  const p = plan.value;
  if (!p) return;
  busy.value = true;
  error.value = "";
  const result = await publishPlans([p.id], p.head);
  busy.value = false;
  if (!result.ok) {
    conflict.value = isHeadConflict(result);
    error.value = conflict.value ? t("conflict") : result.message;
    return;
  }
  published.value = result.data.publicationId;
  plan.value = null;
  items.value = [];
  reason.value = "";
}
</script>

<template>
  <div class="space-y-6">
    <AlertBox v-if="published !== null" variant="success">
      {{ t("published", { id: published }) }}
      <a :href="`/publications/${published}`" class="link ml-2">{{
        t("openPublication")
      }}</a>
    </AlertBox>

    <form
      v-if="!plan"
      class="card grid gap-4 p-3 sm:grid-cols-3 sm:p-4"
      @submit.prevent="makePlan"
    >
      <div>
        <label class="mb-1 block text-sm text-ink" for="restore-target">{{
          t("targetAirac")
        }}</label>
        <input
          id="restore-target"
          v-model="targetAirac"
          class="input w-full font-mono"
          inputmode="numeric"
          maxlength="4"
          autocomplete="off"
          aria-describedby="restore-target-hint"
        />
        <p id="restore-target-hint" class="mt-1 text-xs text-faint">
          {{ t("targetAiracHint") }}
        </p>
      </div>
      <div>
        <label class="mb-1 block text-sm text-ink" for="restore-publication">{{
          t("publicationId")
        }}</label>
        <input
          id="restore-publication"
          v-model="publicationId"
          class="input w-full font-mono"
          inputmode="numeric"
          autocomplete="off"
          aria-describedby="restore-publication-hint"
        />
        <p id="restore-publication-hint" class="mt-1 text-xs text-faint">
          {{ t("publicationIdHint") }}
        </p>
      </div>
      <div>
        <label class="mb-1 block text-sm text-ink" for="restore-effective">{{
          t("effectiveAirac")
        }}</label>
        <input
          id="restore-effective"
          v-model="effectiveAirac"
          class="input w-full font-mono"
          inputmode="numeric"
          maxlength="4"
          autocomplete="off"
        />
        <div v-if="airac" class="mt-1.5 flex flex-wrap gap-1.5">
          <button
            v-for="cycle in [
              { label: t('airacCurrent'), ident: airac.current.ident },
              { label: t('airacNext'), ident: airac.next.ident },
            ]"
            :key="cycle.ident"
            type="button"
            class="chip"
            :aria-pressed="effectiveAirac === cycle.ident"
            @click="effectiveAirac = cycle.ident"
          >
            {{ t("airacChip", cycle) }}
          </button>
        </div>
      </div>
      <fieldset class="sm:col-span-3">
        <legend class="mb-1 block text-sm text-ink">
          {{ t("restoreTables") }}
        </legend>
        <div class="flex flex-wrap gap-x-4 gap-y-1.5">
          <label
            v-for="name in topTables"
            :key="name"
            class="flex items-center gap-1.5 font-mono text-sm text-ink"
          >
            <input v-model="pickedTables" type="checkbox" :value="name" />
            {{ name }}
          </label>
        </div>
      </fieldset>
      <div class="sm:col-span-3">
        <label class="mb-1 block text-sm text-ink" for="restore-scopes">{{
          t("restoreScopes")
        }}</label>
        <input
          id="restore-scopes"
          v-model="scopeText"
          class="input w-full font-mono"
          autocomplete="off"
        />
        <p class="mt-1 text-xs text-faint">{{ t("restoreScopeRequired") }}</p>
      </div>
      <div class="sm:col-span-3">
        <label class="mb-1 block text-sm text-ink" for="restore-reason">{{
          t("reason")
        }}</label>
        <textarea
          id="restore-reason"
          v-model="reason"
          rows="2"
          class="input w-full"
          aria-describedby="restore-reason-hint"
        />
        <p id="restore-reason-hint" class="mt-1 text-xs text-faint">
          {{ t("reasonHint") }}
        </p>
      </div>
      <AlertBox v-if="error" variant="danger" class="sm:col-span-3">{{
        error
      }}</AlertBox>
      <div class="flex justify-end sm:col-span-3">
        <button type="submit" class="btn btn-primary" :disabled="busy">
          {{ busy ? t("planning") : t("restorePlan") }}
        </button>
      </div>
    </form>

    <section v-else class="space-y-4">
      <PlanPreview :plan="plan" :items="items" :restore="true" :t="t" />
      <AlertBox v-if="error" :variant="conflict ? 'warning' : 'danger'">
        <div class="flex flex-wrap items-center gap-3">
          <span class="min-w-0 flex-1">{{ error }}</span>
          <button
            v-if="conflict"
            type="button"
            class="btn btn-secondary h-8 px-2.5 text-xs"
            :disabled="busy"
            @click="makePlan"
          >
            {{ busy ? t("planning") : t("replan") }}
          </button>
        </div>
      </AlertBox>
      <div class="flex flex-wrap justify-end gap-2">
        <button
          type="button"
          class="btn btn-secondary"
          :disabled="busy"
          @click="discardPlan"
        >
          {{ t("backToDraft") }}
        </button>
        <button
          type="button"
          class="btn btn-primary"
          :disabled="busy || conflict || !plan.changes.length"
          @click="publish"
        >
          {{ busy ? t("publishing") : t("publish") }}
        </button>
      </div>
    </section>
  </div>
</template>
