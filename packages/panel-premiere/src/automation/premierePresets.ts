import { HostToolError } from "../hostTools/types.ts";
import { storageGet, storageSet, uxp } from "../env.ts";
import type { FxPreset, SavedComponent, SavedKey, SavedParam, Value } from "./fxPresets.ts";

/**
 * Пресеты Premiere (панель Effects → Presets) в плагине: файл «Effect Presets and Custom Items.prfpset»
 * (или экспорт папки) — это XML: BinTreeItem (папки) → TreeItem (пресет) → FilterPresetItem → FilterPreset
 * (эффект: FilterMatchName, AnchorIn/OutPoint) → Video/AudioFilterComponent → Params (значение в StartKeyframe,
 * анимация в Keyframes «время,значение,интерполяция,…;»). Время — тики (254016000000 в секунду).
 * Применить пресет напрямую API не даёт — поэтому эффекты добавляются и настраиваются движком fxPresets.
 */

export interface PremiereFolder {
  name: string;
  folders: PremiereFolder[];
  presets: PremierePreset[];
}

export interface PremierePreset extends FxPreset {
  desc: string;
  animated: boolean;
  path: string[];
}

const TICKS = 254016000000;
const FILE = "premiere-presets.json";
const TOKEN_KEY = "ppPresetsToken";
const INDEX_KEY = "ppPresetIndex";

type Obj = { tag: string; body: string };

function tag(body: string, name: string): string | null {
  const m = new RegExp(`<${name}>([^<]*)</${name}>`).exec(body);
  return m ? m[1] : null;
}
function refs(body: string, name: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`<${name} Index="\\d+" ObjectRef="(\\d+)"/>`, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) out.push(m[1]);
  return out;
}
const decode = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

/** Значение параметра из строки пресета. */
function parseValue(raw: string, objTag: string, control: string | null): Value | null {
  const v = raw.trim();
  if (v === "true" || v === "false") return { t: "bool", v: v === "true" };
  if (objTag === "PointComponentParam" || /^-?[\d.eE+-]+:-?[\d.eE+-]+$/.test(v)) {
    const [x, y] = v.split(":").map(Number);
    return Number.isFinite(x) && Number.isFinite(y) ? { t: "point", x, y } : null;
  }
  if (control === "5" && /^\d{10,}$/.test(v)) {
    // Цвет: 64 бита, по 16 бит на канал A R G B (значимый — старший байт каждого).
    // Десятичная строка → 16 hex-цифр (без BigInt — его может не быть в UXP).
    let hex = "";
    let digits = v.split("").map(Number);
    while (digits.length && !(digits.length === 1 && digits[0] === 0)) {
      let rem = 0;
      const next: number[] = [];
      for (const d of digits) {
        const cur = rem * 10 + d;
        const q = Math.floor(cur / 16);
        rem = cur % 16;
        if (next.length || q) next.push(q);
      }
      hex = rem.toString(16) + hex;
      digits = next;
    }
    hex = hex.padStart(16, "0");
    const ch = (i: number) => parseInt(hex.slice(i * 4, i * 4 + 2), 16) / 255;
    return { t: "color", a: ch(0), r: ch(1), g: ch(2), b: ch(3) };
  }
  const n = Number(v);
  return v !== "" && Number.isFinite(n) ? { t: "num", v: n } : null;
}

/** Разбор .prfpset → дерево папок с пресетами. */
export function parsePrfpset(xml: string): PremiereFolder {
  const objs = new Map<string, Obj>();
  const re = /\n\t<(\w+) ObjectID="(\d+)"[^>]*>([\s\S]*?)\n\t<\/\1>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) objs.set(m[2], { tag: m[1], body: m[3] });

  const parseParam = (id: string, index: number, anchorIn: number): SavedParam | null => {
    const o = objs.get(id);
    if (!o || o.tag === "ArbVideoComponentParam") return null;
    const control = tag(o.body, "ParameterControlType");
    const start = tag(o.body, "StartKeyframe");
    if (!start) return null;
    const value = parseValue(start.split(",")[1] ?? "", o.tag, control);
    if (!value) return null;
    const p: SavedParam = { i: index, name: decode(tag(o.body, "Name") ?? ""), value };
    const kf = (tag(o.body, "Keyframes") ?? "").trim();
    if (kf && tag(o.body, "IsTimeVarying") === "true") {
      const keys: SavedKey[] = [];
      for (const k of kf.split(";").filter(Boolean)) {
        const f = k.split(",");
        const ticks = Number(f[0]);
        const kv = parseValue(f[1] ?? "", o.tag, control);
        if (!Number.isFinite(ticks) || !kv) continue;
        const t = (ticks >= anchorIn ? ticks - anchorIn : ticks) / TICKS;
        const interp: SavedKey["interp"] = kv.t === "bool" ? "hold" : f[2] === "0" ? "linear" : f[2] === "4" ? "hold" : "bezier";
        keys.push({ t: Math.max(0, t), v: kv, interp });
      }
      if (keys.length) p.keys = keys;
    }
    return p;
  };

  const parsePreset = (treeId: string, path: string[]): PremierePreset | null => {
    const tree = objs.get(treeId);
    if (!tree) return null;
    const name = decode(tag(tree.body, "Name") ?? "Пресет");
    const dataId = /<Data ObjectRef="(\d+)"/.exec(tree.body)?.[1];
    const item = dataId ? objs.get(dataId) : null;
    if (!item) return null;
    const components: SavedComponent[] = [];
    let kind: "video" | "audio" = "video";
    let desc = "";
    let span = 0;
    for (const fid of refs(item.body, "FilterPreset")) {
      const fp = objs.get(fid);
      if (!fp) continue;
      const compId = /<Component ObjectRef="(\d+)"/.exec(fp.body)?.[1];
      const comp = compId ? objs.get(compId) : null;
      if (!comp) continue;
      const anchorIn = Number(tag(fp.body, "AnchorInPoint") ?? 0);
      const anchorOut = Number(tag(fp.body, "AnchorOutPoint") ?? 0);
      span = Math.max(span, (anchorOut - anchorIn) / TICKS);
      desc = desc || decode(tag(fp.body, "Description") ?? "");
      if (comp.tag === "AudioFilterComponent") kind = "audio";
      const displayName = decode(tag(comp.body, "DisplayName") ?? "");
      const matchName = tag(comp.body, "MatchName") ?? tag(fp.body, "FilterMatchName") ?? "";
      // Аудиопресет записан по разу на каждый тип каналов (моно/стерео/5.1) — берём один.
      if (kind === "audio" && components.some((c) => c.displayName === displayName)) continue;
      const params: SavedParam[] = [];
      refs(comp.body, "Param").forEach((pid, i) => {
        const prm = parseParam(pid, i, anchorIn);
        if (prm) params.push(prm);
      });
      components.push({ matchName, displayName, params });
    }
    if (!components.length) return null;
    const animated = components.some((c) => c.params.some((p) => p.keys?.length));
    return {
      id: `pp-${path.join("/")}/${name}`.replace(/\s+/g, "_"),
      name,
      kind,
      components,
      createdAt: 0,
      span,
      desc,
      animated,
      path,
    };
  };

  const walk = (id: string, path: string[]): PremiereFolder | null => {
    const o = objs.get(id);
    if (!o || o.tag !== "BinTreeItem") return null;
    const name = decode(tag(o.body, "Name") ?? "");
    const folder: PremiereFolder = { name, folders: [], presets: [] };
    const here = name === "Root" || name === "Presets" ? path : [...path, name];
    for (const child of refs(o.body, "Item")) {
      const co = objs.get(child);
      if (!co) continue;
      if (co.tag === "BinTreeItem") {
        const f = walk(child, here);
        if (f) folder.folders.push(f);
      } else if (co.tag === "TreeItem") {
        const p = parsePreset(child, here);
        if (p) folder.presets.push(p);
      }
    }
    return folder;
  };

  const rootRef = /<RootBin ObjectRef="(\d+)"/.exec(xml)?.[1];
  const root = rootRef ? walk(rootRef, []) : null;
  if (!root) throw new HostToolError("Это не файл пресетов Premiere (.prfpset) — не нашёл папку Presets.");
  // «Root» → «Presets» → ваши папки: убрать служебные уровни.
  let top = root;
  while ((top.name === "Root" || top.name === "Presets") && top.folders.length === 1 && !top.presets.length) top = top.folders[0];
  return top;
}

export function flatPresets(f: PremiereFolder): PremierePreset[] {
  return [...f.presets, ...f.folders.flatMap(flatPresets)];
}

let cache: PremiereFolder | null = null;

async function dataFile(create: boolean): Promise<any | null> {
  const u: any = uxp;
  const data = await u.storage.localFileSystem.getDataFolder();
  try {
    return await data.getEntry(FILE);
  } catch {
    return create ? data.createFile(FILE, { overwrite: true }) : null;
  }
}

async function store(tree: PremiereFolder): Promise<void> {
  const f = await dataFile(true);
  await f.write(JSON.stringify(tree));
  cache = tree;
  storageSet(INDEX_KEY, JSON.stringify(flatPresets(tree).map((p) => ({ id: p.id, name: p.name, path: p.path, kind: p.kind }))));
}

/** Сохранённые пресеты Premiere (из последней загрузки). */
export async function loadPremierePresets(): Promise<PremiereFolder | null> {
  if (cache) return cache;
  if (!(uxp as any)?.storage) {
    // Вне Premiere (просмотр в браузере) — из localStorage.
    try {
      return (cache = JSON.parse(storageGet("ppPresetsDev") || "null"));
    } catch {
      return null;
    }
  }
  try {
    const f = await dataFile(false);
    if (!f) return null;
    cache = JSON.parse(String(await f.read())) as PremiereFolder;
    return cache;
  } catch {
    return null;
  }
}

/** Короткий список (для поиска Ctrl+K) — без чтения файла. */
export function premierePresetIndex(): Array<{ id: string; name: string; path: string[]; kind: string }> {
  try {
    const v = JSON.parse(storageGet(INDEX_KEY) || "[]");
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

export async function findPremierePreset(id: string): Promise<PremierePreset | null> {
  const tree = await loadPremierePresets();
  return tree ? (flatPresets(tree).find((p) => p.id === id) ?? null) : null;
}

/** Выбрать файл пресетов (первый раз) и загрузить. Запоминает файл — дальше «Обновить» без выбора. */
export async function importPremierePresets(pick: boolean): Promise<string> {
  const u: any = uxp;
  const fs = u?.storage?.localFileSystem;
  if (!fs) throw new HostToolError("Загрузка доступна только внутри Premiere.");
  let file: any = null;
  const token = storageGet(TOKEN_KEY);
  if (!pick && token) {
    try {
      file = await fs.getEntryForPersistentToken(token);
    } catch {
      file = null;
    }
  }
  if (!file) {
    file = await fs.getFileForOpening({ types: ["prfpset"] });
    if (!file) return "Файл не выбран.";
    try {
      storageSet(TOKEN_KEY, await fs.createPersistentToken(file));
    } catch {
      /* без запоминания — в следующий раз спросим снова */
    }
  }
  const xml = String(await file.read());
  const tree = parsePrfpset(xml);
  await store(tree);
  const all = flatPresets(tree);
  const anim = all.filter((p) => p.animated).length;
  return `Загружено пресетов: ${all.length} (с анимацией: ${anim}). Клик — наложить на выделенные клипы.`;
}
