// Rendu dans le cloud, payé en crédits (`bobine.cloud.render.*` du SDK 0.8, permission
// `cloud:render`, contrat : docs/plugins/cloud-gpu.md §5.1 du dépôt de Bobine). Bobine recopie la
// plage utilisée du clip, l'envoie, suit la tâche, télécharge et importe le résultat ; le plugin
// annonce le prix, suit la progression et propose `ReplaceClipMedia` (plus `SetClipSpeed` pour un
// ralenti) comme après un rendu local.
// TODO(publication) : `engines.bobine` de bobine.json à monter à la version qui apporte
// `cloud.render` (pas encore fixée).
import {
  type Bobine,
  BobineError,
  type CloudDone,
  type CloudEstimate,
  type CloudFailed,
  type CloudPhase,
  type CloudProgress,
  type CloudRenderRequest,
} from "@bobine/plugin-sdk";
import type { TextKey } from "./i18n";
import { fpsOf, targetRate } from "./model";
import { type Facts, type Options, outcome } from "./options";

export type { CloudDone, CloudEstimate, CloudFailed, CloudPhase, CloudProgress };

/** Pourquoi le cloud refuse un rendu (`available: false`). */
export type CloudReason = NonNullable<CloudEstimate["reason"]>;

/** Les deux opérations de Scaline (agrandissement, images intermédiaires). */
export type CloudRequest = Extract<
  CloudRenderRequest,
  { op: "scaline.upscale" | "scaline.interpolate" }
>;

/** Ce dont le rendu cloud a besoin de Bobine (remplacé par un faux dans les tests). */
export type CloudHost = {
  estimate(request: CloudRequest): Promise<CloudEstimate>;
  start(request: CloudRequest): Promise<{ job: string }>;
  cancel(job: string): Promise<void>;
  onProgress(handler: (event: CloudProgress) => void): () => void;
  onDone(handler: (event: CloudDone) => void): () => void;
  onFailed(handler: (event: CloudFailed) => void): () => void;
};

export function cloudHost(bobine: Bobine): CloudHost {
  const render = bobine.cloud.render;
  return {
    estimate: (request) => render.estimate(request),
    start: (request) => render.start(request),
    cancel: (job) => render.cancel({ job }),
    onProgress: (handler) => bobine.on("cloud.progress", handler),
    onDone: (handler) => bobine.on("cloud.done", handler),
    onFailed: (handler) => bobine.on("cloud.failed", handler),
  };
}

/** Largeur la plus grande que le cloud agrandit. */
export const CLOUD_MAX_WIDTH = 3840;
/** Facteurs de ralenti que le cloud accepte (le local va au demi près). */
export const CLOUD_FACTORS = [2, 4, 8] as const;

/**
 * Ce que le serveur calcule pour ces réglages, ou pourquoi le cloud ne sait pas le faire (largeur
 * au-delà de la 4K, ralenti hors ×2, ×4, ×8) : le rendu local reste possible. Le serveur ne voit
 * pas la séquence : largeur et cadence partent déjà résolues, comme le rendu local les calcule
 * (`outcome` : largeur paire et plafonnée ; cadence NTSC dans une séquence NTSC).
 */
export function cloudRequest(
  clip: string,
  options: Options,
  facts: Facts,
): CloudRequest | { blocked: TextKey } {
  if (options.action === "upscale") {
    const width = outcome(options, facts).out.width;
    if (width > CLOUD_MAX_WIDTH) return { blocked: "cloudWidth" };
    const model = options.model === "anime" ? "animation" : "photo";
    return { clip, op: "scaline.upscale", params: { model, width } };
  }
  const { dedupe, cuts } = options;
  if (options.action === "slowmo") {
    const factor = CLOUD_FACTORS.find((f) => f === options.factor);
    if (!factor) return { blocked: "cloudFactor" };
    return { clip, op: "scaline.interpolate", params: { mode: "slowmo", factor, dedupe, cuts } };
  }
  return {
    clip,
    op: "scaline.interpolate",
    params: {
      mode: "fps",
      target_fps: fpsOf(targetRate(options.fps, facts.sequence.fps)),
      dedupe,
      cuts,
    },
  };
}

/** Au-delà de ce temps de rendu local, le cloud est mis en avant. */
export const PREFER_CLOUD_AFTER_S = 180;

/**
 * Le cloud est mis en avant si le rendu local est long, ou si la machine n'a qu'un GPU logiciel
 * (WARP, lavapipe) ; sinon il reste un choix discret sous le bouton local.
 */
export function preferCloud(localSeconds: number | null, software: boolean): boolean {
  return software || (localSeconds !== null && localSeconds > PREFER_CLOUD_AFTER_S);
}

const REASONS: Record<CloudReason, TextKey> = {
  signed_out: "cloudSignedOut",
  no_credits: "cloudNoCredits",
  too_long: "cloudTooLong",
  too_large: "cloudTooLarge",
  offline: "cloudOffline",
  plan: "cloudPlan",
};

/** Raison d'un refus (estimation ou erreur de `start`) → texte ; un code inconnu reste générique. */
export function reasonText(reason: string | undefined): TextKey {
  return (reason && REASONS[reason as CloudReason]) || "cloudUnavailable";
}

/** Ce que le panneau sait du cloud pour le clip et les réglages montrés. */
export type CloudOffer =
  | { state: "unsupported" }
  | { state: "measuring" }
  | { state: "error" }
  | { state: "blocked"; text: TextKey }
  | { state: "ready"; estimate: CloudEstimate };

/** Second choix du panneau : visible ?, mis en avant ?, bouton actif ?, et sa ligne de texte. */
export type CloudChoice = {
  shown: boolean;
  prominent: boolean;
  enabled: boolean;
  text: TextKey;
  values: Record<string, string | number>;
};

/**
 * Décide l'allure du choix « Rendre dans le cloud » d'après l'estimation du cloud et le temps du
 * rendu local (`null` tant que le GPU n'est pas mesuré). `format` rend les durées et nombres lisibles.
 */
export function cloudChoice(
  offer: CloudOffer,
  local: { seconds: number | null; software: boolean },
  format: { duration(seconds: number): string; count(value: number): string },
): CloudChoice {
  const prominent = preferCloud(local.seconds, local.software);
  const base = { shown: true, prominent, enabled: false, values: {} };
  switch (offer.state) {
    case "unsupported":
      return { ...base, shown: false, prominent: false, text: "cloudUnavailable" };
    case "measuring":
      return { ...base, text: "cloudMeasuring" };
    case "error":
      return { ...base, text: "cloudUnavailable" };
    case "blocked":
      return { ...base, prominent: false, text: offer.text };
  }
  const e = offer.estimate;
  if (e.available) {
    return {
      ...base,
      enabled: true,
      text: "cloudSummary",
      values: { time: format.duration(e.eta_s), credits: format.count(e.credits) },
    };
  }
  return {
    ...base,
    text: reasonText(e.reason),
    values: { credits: format.count(e.credits), left: format.count(e.credits_left) },
  };
}

/** Bobine trop ancienne ou permission refusée : le choix du cloud n'est pas montré du tout. */
export function cloudUnsupported(error: unknown): boolean {
  return (
    error instanceof BobineError &&
    (error.code === "unknown_method" || error.code === "permission_denied")
  );
}

/** Échec annoncé par Bobine (`cloud.failed`). */
export class CloudFailure extends Error {
  readonly failed: CloudFailed;

  constructor(failed: CloudFailed) {
    super(failed.message);
    this.name = "CloudFailure";
    this.failed = failed;
  }
}

/** Rendu annulé par l'utilisateur. */
export class CloudCancelled extends Error {
  constructor() {
    super("the cloud render was cancelled");
    this.name = "CloudCancelled";
  }
}

export type CloudRun = {
  /** Résultat (`cloud.done`) ; rejette avec `CloudFailure`, `CloudCancelled` ou l'erreur de `start`. */
  done: Promise<CloudDone>;
  /** Annule la tâche (même avant que Bobine ait rendu son id). */
  cancel(): Promise<void>;
};

/**
 * Lance un rendu dans le cloud et le suit jusqu'à `cloud.done` ou `cloud.failed`. Les événements
 * arrivés avant la réponse de `start` (id encore inconnu) sont gardés puis rejoués.
 */
export function runInCloud(
  host: CloudHost,
  request: CloudRequest,
  onProgress: (event: CloudProgress) => void,
): CloudRun {
  let job: string | null = null;
  let cancelled = false;
  let settled = false;
  const early: { job: string; apply: () => void }[] = [];
  const offs: (() => void)[] = [];
  let resolveDone: (value: CloudDone) => void = () => undefined;
  let rejectDone: (error: unknown) => void = () => undefined;
  const done = new Promise<CloudDone>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });

  const settle = (apply: () => void) => {
    if (settled) return;
    settled = true;
    for (const off of offs) off();
    apply();
  };
  const forJob = (id: string, apply: () => void) => {
    if (settled) return;
    if (job === null) early.push({ job: id, apply });
    else if (id === job) apply();
  };

  offs.push(
    host.onProgress((event) => forJob(event.job, () => onProgress(event))),
    host.onDone((event) => forJob(event.job, () => settle(() => resolveDone(event)))),
    host.onFailed((event) =>
      forJob(event.job, () =>
        settle(() => rejectDone(cancelled ? new CloudCancelled() : new CloudFailure(event))),
      ),
    ),
  );

  host.start(request).then(
    async (started) => {
      job = started.job;
      if (cancelled) {
        await host.cancel(job).catch(() => undefined);
        return;
      }
      for (const event of early.splice(0)) if (event.job === job) event.apply();
    },
    (error: unknown) => settle(() => rejectDone(cancelled ? new CloudCancelled() : error)),
  );

  return {
    done,
    async cancel() {
      if (cancelled || settled) return;
      cancelled = true;
      // Bobine arrête le suivi et le serveur rembourse ce qui n'a pas été calculé ; le plugin
      // n'attend pas la confirmation pour rendre la main.
      if (job !== null) await host.cancel(job).catch(() => undefined);
      settle(() => rejectDone(new CloudCancelled()));
    },
  };
}
