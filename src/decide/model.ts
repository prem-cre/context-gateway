import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { MIN_AUC, type LearnedModel } from "./learn.js";

export const MODEL_FILE = fileURLToPath(new URL("./model.json", import.meta.url));

/** The learned decision model, if training switched it on (held-out AUC at least MIN_AUC and above the rules). */
export function loadModel(file = MODEL_FILE): LearnedModel | null {
  if (!existsSync(file)) return null;
  const m = JSON.parse(readFileSync(file, "utf8")) as LearnedModel;
  return m.use && m.cv?.auc >= MIN_AUC ? m : null;
}
