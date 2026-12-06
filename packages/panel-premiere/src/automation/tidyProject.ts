import { HostToolError } from "../hostTools/types.ts";
import { applyBins, planBins } from "./bins.ts";
import { binKey, expandPaths, isFolder, loadBinTemplate } from "./projectBins.ts";
import type { ColorRules } from "./rules.ts";
import { ppro } from "./timeline.ts";

/**
 * «Упорядочить проект»: (1) папки-повторы на одном уровне («02 Аудио» ×13, «02 Аудио» и «02 Audio»)
 * сливаются в одну — содержимое переносится, опустевшие копии убираются из проекта (только пустые;
 * файлы на диске не трогаются); (2) русские имена папок шаблона → английские; (3) файлы из корня — в папки.
 */

export interface TidyPlan {
  /** Повторы: «путь» → сколько папок сольётся в одну. */
  merges: Array<{ path: string; names: string[]; into: string }>;
  renames: Array<{ from: string; to: string }>;
  loose: Array<{ bin: string; count: number }>;
}

/** Имена папок шаблона по ключу (для переименования «02 Аудио» → «02 Audio»). */
function templateNames(): Map<string, string> {
  const m = new Map<string, string>();
  for (const p of expandPaths(loadBinTemplate())) {
    const last = p.split("/").pop()!;
    m.set(binKey(last), last);
  }
  return m;
}

async function folderChildren(p: any, folders: any[]): Promise<{ folders: any[]; all: Array<{ item: any; owner: any }> }> {
  const out: any[] = [];
  const all: Array<{ item: any; owner: any }> = [];
  for (const f of folders) {
    for (const it of (await f.getItems()) ?? []) {
      all.push({ item: it, owner: f });
      const sub = p.FolderItem.cast(it);
      if (sub && isFolder(p, it)) out.push(sub);
    }
  }
  return { folders: out, all };
}

function groupByKey(folders: any[]): Map<string, any[]> {
  const g = new Map<string, any[]>();
  for (const f of folders) {
    const k = binKey(f.name);
    g.set(k, [...(g.get(k) ?? []), f]);
  }
  return g;
}

/** Кого оставить: папку с именем шаблона, иначе самую полную. */
async function pickKeeper(members: any[], tplName: string | undefined): Promise<any> {
  const exact = tplName ? members.find((m) => String(m.name).trim() === tplName) : null;
  if (exact) return exact;
  let best = members[0];
  let n = -1;
  for (const m of members) {
    const c = ((await m.getItems()) ?? []).length;
    if (c > n) (best = m), (n = c);
  }
  return best;
}

async function ctx() {
  const p = ppro() as any;
  const project = await p.Project.getActiveProject();
  if (!project) throw new HostToolError("В Premiere нет открытого проекта.");
  return { p, project, root: await project.getRootItem() };
}

export async function planTidy(rules: ColorRules): Promise<TidyPlan> {
  const { p, root } = await ctx();
  const tpl = templateNames();
  const plan: TidyPlan = { merges: [], renames: [], loose: [] };
  // Обход «логических» папок: у каждой — все её копии; дети — объединение детей всех копий.
  const walk = async (members: any[], path: string, depth: number) => {
    if (depth > 6) return;
    const { folders } = await folderChildren(p, members);
    for (const [key, group] of groupByKey(folders)) {
      const name = tpl.get(key) ?? String(group[0].name).trim();
      const here = path ? `${path}/${name}` : name;
      if (group.length > 1) plan.merges.push({ path: here, names: group.map((g) => String(g.name).trim()), into: name });
      const cur = group.find((g) => String(g.name).trim() === name);
      if (!cur && tpl.has(key)) plan.renames.push({ from: String(group[0].name).trim(), to: name });
      await walk(group, here, depth + 1);
    }
  };
  await walk([root], "", 0);
  plan.loose = (await planBins(rules)).plan.byBin;
  return plan;
}

function run(project: any, title: string, fill: (c: any) => void): void {
  let ok = false;
  let error: unknown = null;
  project.lockedAccess(() => {
    try {
      ok = project.executeTransaction(fill, title);
    } catch (err) {
      error = err;
    }
  });
  if (error) throw new HostToolError(`Premiere не дал выполнить «${title}»: ${(error as Error)?.message ?? error}`);
  if (!ok) throw new HostToolError(`Premiere отклонил «${title}».`);
}

export async function applyTidy(rules: ColorRules): Promise<string> {
  const { p, project, root } = await ctx();
  const tpl = templateNames();
  let merged = 0;
  let removed = 0;
  let renamed = 0;
  // Сверху вниз: слить повторы на уровне, затем зайти в оставшуюся папку (там могли появиться новые повторы).
  const tidy = async (parent: any, depth: number) => {
    if (depth > 6) return;
    const { folders } = await folderChildren(p, [parent]);
    for (const [key, group] of groupByKey(folders)) {
      const name = tpl.get(key);
      const keeper = await pickKeeper(group, name);
      const dups = group.filter((g) => g !== keeper);
      if (dups.length) {
        const moves: Array<{ from: any; item: any }> = [];
        for (const d of dups) for (const it of (await d.getItems()) ?? []) moves.push({ from: d, item: it });
        if (moves.length)
          run(project, "Ассистент: слить папки", (c) => {
            for (const m of moves) c.addAction(m.from.createMoveItemAction(m.item, keeper));
          });
        // Убрать только опустевшие копии.
        const empty: any[] = [];
        for (const d of dups) if (((await d.getItems()) ?? []).length === 0) empty.push(d);
        if (empty.length)
          run(project, "Ассистент: убрать пустые копии папок", (c) => {
            for (const d of empty) c.addAction(parent.createRemoveItemAction(d));
          });
        merged += moves.length;
        removed += empty.length;
      }
      if (name && String(keeper.name).trim() !== name) {
        try {
          run(project, "Ассистент: имя папки", (c) => c.addAction(keeper.createRenameBinAction(name)));
          renamed++;
        } catch {
          /* имя оставим */
        }
      }
      await tidy(keeper, depth + 1);
    }
  };
  await tidy(root, 0);
  const bins = await applyBins(rules);
  const parts = [
    removed ? `слито повторов папок: ${removed} (перенесено ${merged})` : "",
    renamed ? `переименовано: ${renamed}` : "",
    bins.moved ? `разложено файлов: ${bins.moved}` : "",
  ].filter(Boolean);
  return parts.length ? `Готово: ${parts.join(", ")}. Отмена — Ctrl+Z (несколько раз).` : "Всё уже в порядке.";
}
