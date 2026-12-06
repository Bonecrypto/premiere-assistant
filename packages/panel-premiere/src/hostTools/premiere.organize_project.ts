import { applyTidy } from "../automation/tidyProject.ts";
import { loadRules } from "../automation/rules.ts";
import type { HostTool } from "./types.ts";

const tool: HostTool<Record<string, never>> = {
  spec: {
    name: "premiere.organize_project",
    description:
      "Упорядочивает проект: сливает одинаковые папки на одном уровне (в т.ч. «02 Аудио» и «02 Audio») в одну, убирает " +
      "опустевшие копии, приводит имена папок к шаблону и раскладывает файлы из КОРНЯ по папкам (по правилам распознавания, как в покраске). " +
      "Файлы на диске не трогает. Отмена — Ctrl+Z (несколько раз).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    runsIn: "host",
    mutates: true,
    confirmText: "Слить одинаковые папки в одну (пустые копии убрать из проекта) и разложить файлы из корня по папкам.",
  },
  run: async () => ({ result: await applyTidy(loadRules()) }),
};

export default tool;
