import { useEffect, useState } from "react";
import { applyFxPreset } from "../automation/fxPresets.ts";
import { flatPresets, importPremierePresets, loadPremierePresets, type PremiereFolder, type PremierePreset } from "../automation/premierePresets.ts";
import { storageGet, storageSet } from "../env.ts";

/**
 * «Пресеты Premiere»: папки и пресеты из панели Effects → Presets (файл .prfpset) — клик накладывает
 * пресет на выделенные клипы (эффекты, значения и анимация с ключами).
 */
export function PremierePresetsCard(props: { run(title: string, fn: () => Promise<string>): void }) {
  const [tree, setTree] = useState<PremiereFolder | null>(null);
  const [folder, setFolder] = useState(() => storageGet("ppFolder") || "");

  useEffect(() => {
    void loadPremierePresets().then(setTree);
  }, []);

  const load = (pick: boolean) =>
    props.run(pick ? "Загружаю пресеты" : "Обновляю", async () => {
      const msg = await importPremierePresets(pick);
      setTree(await loadPremierePresets());
      return msg;
    });

  const apply = (pr: PremierePreset) =>
    props.run(pr.name, async () => {
      const r = await applyFxPreset(pr);
      const skip = r.skippedParams ? ` Пропущено параметров: ${r.skippedParams}.` : "";
      return `«${pr.name}» — ${r.changed} клип.${pr.animated ? " С анимацией." : ""}${skip} Отмена — Ctrl+Z.`;
    });

  const folders = tree ? [...(tree.presets.length ? [{ ...tree, folders: [], name: tree.name || "Общие" }] : []), ...tree.folders] : [];
  const current = folders.find((f) => f.name === folder) ?? folders[0];
  const pick = (name: string) => {
    setFolder(name);
    storageSet("ppFolder", name);
  };

  const rows = (f: PremiereFolder, sub: string[] = []): JSX.Element[] => [
    ...(sub.length ? [<div key={`h-${sub.join("/")}`} className="pp-sub">{sub.join(" › ")}</div>] : []),
    ...f.presets.map((pr) => (
      <div key={pr.id} className="pp-row" title={`${pr.desc || pr.name}\n${pr.components.map((c) => c.displayName).join(", ")} — клик: наложить на выделенные`} onClick={() => apply(pr)}>
        <span className={`pp-kind pp-${pr.kind}`}>{pr.kind === "audio" ? "♪" : "▶"}</span>
        <span className="pp-name">{pr.name.trim()}</span>
        {pr.animated ? <span className="pp-badge">анимация</span> : null}
      </div>
    )),
    ...f.folders.flatMap((s) => rows(s, [...sub, s.name])),
  ];

  return (
    <>
      <div className="fav-head">
        <span className="act-section">Пресеты Premiere</span>
        <div className="spacer" />
        {tree ? (
          <>
            <span className="link-small" title="Перечитать тот же файл" onClick={() => load(false)}>
              Обновить
            </span>
            <span className="link-small pp-gap" title="Выбрать другой файл .prfpset" onClick={() => load(true)}>
              Файл…
            </span>
          </>
        ) : null}
      </div>
      {!tree ? (
        <div className="pp-empty">
          <div className="field-hint">
            Ваши папки из Effects → Presets — здесь, клик накладывает пресет (с анимацией). В Premiere: правый клик по папке Presets → Export Preset… → сохранить
            .prfpset, затем:
          </div>
          <div className="pp-load" onClick={() => load(true)}>
            Загрузить .prfpset
          </div>
        </div>
      ) : (
        <>
          {folders.length > 1 ? (
            <div className="lib-chips recipe-chips">
              {folders.map((f) => (
                <div key={f.name} className={`lib-chip${f === current ? " is-active" : ""}`} onClick={() => pick(f.name)}>
                  {f.name} <span className="chip-count">{flatPresets(f).length}</span>
                </div>
              ))}
            </div>
          ) : null}
          <div className="pp-list">{current ? rows(current) : null}</div>
        </>
      )}
    </>
  );
}
