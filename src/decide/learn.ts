// The learned half of the decision layer: plain logistic regression, trained from graded run traces (TabAgent's
// pattern: distil a bounded decision into a cheap classifier). No dependency. It is switched on only when, on
// questions it never saw (group k-fold: every run of a question in one fold), it beats the rules by a clear margin,
// the lesson of "Fast Models, Slow Evidence": fit and judge out of sample.

export type Example = { x: number[]; y: 0 | 1; group: string };
export type Logistic = { weights: number[]; bias: number };
export type CvResult = { auc: number; baselineAuc: number; accuracy: number; folds: { train: string[]; test: string[] }[] };
export type LearnedModel = Logistic & {
  version: string; task: string; features: string[]; use: boolean; trainedAt: string;
  cv: { auc: number; baselineAuc: number; accuracy: number; n: number; positives: number; groups: number; folds: number };
};

const sigmoid = (z: number) => 1 / (1 + Math.exp(-z));
const dot = (w: number[], x: number[]) => w.reduce((s, v, i) => s + v * (x[i] ?? 0), 0);

/** Batch gradient descent with L2. Small data, so plain and deterministic. */
export function fitLogistic(xs: number[][], ys: number[], o: { lr?: number; l2?: number; epochs?: number } = {}): Logistic {
  const d = xs[0]?.length ?? 0, n = Math.max(1, xs.length), lr = o.lr ?? 0.3, l2 = o.l2 ?? 0.01, epochs = o.epochs ?? 1500;
  const w = new Array<number>(d).fill(0);
  let b = 0;
  for (let e = 0; e < epochs; e++) {
    const gw = new Array<number>(d).fill(0);
    let gb = 0;
    for (let i = 0; i < xs.length; i++) {
      const err = sigmoid(dot(w, xs[i]) + b) - ys[i];
      for (let j = 0; j < d; j++) gw[j] += err * xs[i][j];
      gb += err;
    }
    for (let j = 0; j < d; j++) w[j] -= lr * (gw[j] / n + l2 * w[j]);
    b -= (lr * gb) / n;
  }
  return { weights: w, bias: b };
}
export const predict = (m: Logistic, x: number[]) => sigmoid(dot(m.weights, x) + m.bias);

/** Area under the ROC curve: the chance a positive is scored above a negative (ties count half). */
export function auc(scores: number[], ys: number[]): number {
  let wins = 0, pairs = 0;
  for (let i = 0; i < ys.length; i++) for (let j = 0; j < ys.length; j++)
    if (ys[i] === 1 && ys[j] === 0) { pairs++; wins += scores[i] > scores[j] ? 1 : scores[i] === scores[j] ? 0.5 : 0; }
  return pairs ? wins / pairs : 0.5;
}

/** Group k-fold: groups (questions) are dealt to folds in order, so no question is in both training and test. */
export function crossValidate(ex: Example[], k: number, baseline: (e: Example) => number, o?: { lr?: number; l2?: number; epochs?: number }): CvResult {
  const groups = [...new Set(ex.map((e) => e.group))].sort();
  const foldOf = new Map(groups.map((g, i) => [g, i % k]));
  const scores: number[] = [], base: number[] = [], ys: number[] = [], folds: CvResult["folds"] = [];
  for (let f = 0; f < k; f++) {
    const test = ex.filter((e) => foldOf.get(e.group) === f), trainEx = ex.filter((e) => foldOf.get(e.group) !== f);
    folds.push({ train: groups.filter((g) => foldOf.get(g) !== f), test: groups.filter((g) => foldOf.get(g) === f) });
    if (!test.length || !trainEx.length) continue;
    const m = fitLogistic(trainEx.map((e) => e.x), trainEx.map((e) => e.y), o);
    for (const e of test) { scores.push(predict(m, e.x)); base.push(baseline(e)); ys.push(e.y); }
  }
  const correct = scores.filter((s, i) => (s >= 0.5 ? 1 : 0) === ys[i]).length;
  return { auc: auc(scores, ys), baselineAuc: auc(base, ys), accuracy: ys.length ? correct / ys.length : 0, folds };
}

/** Trains on everything, judges by cross-validation, and switches itself on only if it clearly beats the baseline. */
export function train(task: string, features: string[], ex: Example[], baseline: (e: Example) => number, o?: { lr?: number; l2?: number; epochs?: number }): LearnedModel {
  const groups = new Set(ex.map((e) => e.group)).size, positives = ex.filter((e) => e.y === 1).length;
  const k = Math.max(2, Math.min(5, groups));
  const cv = crossValidate(ex, k, baseline, o);
  const m = fitLogistic(ex.map((e) => e.x), ex.map((e) => e.y), o);
  // on: enough questions and both outcomes, clearly better than chance, and clearly better than the rules
  const use = groups >= 8 && positives >= 5 && ex.length - positives >= 5 && cv.auc >= MIN_AUC && cv.auc >= cv.baselineAuc + 0.05;
  return { ...m, version: `logistic-${new Date().toISOString().slice(0, 10)}`, task, features, use, trainedAt: new Date().toISOString(),
    cv: { auc: round(cv.auc), baselineAuc: round(cv.baselineAuc), accuracy: round(cv.accuracy), n: ex.length, positives, groups, folds: k } };
}
const round = (x: number) => Math.round(x * 1000) / 1000;
/** Below this held-out AUC a model is too close to a coin flip to route anything. */
export const MIN_AUC = 0.65;
