// Rendu dans le cloud, payé en crédits (`bobine.cloud.render.*` du SDK 0.8, permission
// `cloud:render`, contrat : docs/plugins/cloud-gpu.md §5.1 du dépôt de Bobine). Bobine recopie la
// plage utilisée du clip, l'envoie, suit la tâche, télécharge et importe le résultat ; le plugin
// annonce le prix, suit la progression et propose `ReplaceClipMedia` (plus `SetClipSpeed` pour un
// ralenti) comme après un rendu local.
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
import { say, type TextKey } from "./i18n";
import { fpsOf, targetRate } from "./model";
import { type Facts, type Options, outcome } from "./options";

export type { CloudDone, CloudEstimate, CloudFailed, CloudPhase, CloudProgress };

/**
 * Pourquoi le cloud refuse un rendu (`available: false`). Nommés par le SDK 0.8.1 seulement (le
 * plugin compile avec 0.8.0) : `consent` (le compte n'a pas accepté les conditions, l'accord se
 * donne une fois dans le compte), `too_many_jobs` et `too_many_cancels` (avec `retry_after`),
 * `daily_budget` (pause jusqu'au lendemain). Une raison inconnue reste « indisponible ».
 */
export type CloudReason =
  | NonNullable<CloudEstimate["reason"]>
  | "consent"
  | "too_many_jobs"
  | "too_many_cancels"
  | "daily_budget";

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
  consent: "cloudConsent",
  too_many_jobs: "cloudTooManyJobs",
  too_many_cancels: "cloudTooManyCancels",
  daily_budget: "cloudDailyBudget",
};

/** Raisons d'un refus et codes d'erreur de `cloud.render.start` qui ont leur propre texte. */
const REFUSALS: Record<string, TextKey> = { ...REASONS, consent_required: "cloudConsent" };

/** Raison d'un refus (estimation ou erreur de `start`) → texte ; un code inconnu reste générique. */
export function reasonText(reason: string | undefined): TextKey {
  return (reason && Object.hasOwn(REFUSALS, reason) && REFUSALS[reason]) || "cloudUnavailable";
}

/**
 * Secondes avant de pouvoir réessayer (`too_many_jobs`, `too_many_cancels`) : `retry_after` de
 * l'estimation, ou de `BobineError.data` (SDK 0.8.1) pour un refus de `start` ; `null` si inconnu.
 */
export function retryAfter(source: unknown): number | null {
  if (typeof source !== "object" || source === null) return null;
  const s = source as { retry_after?: unknown; data?: { retry_after?: unknown } };
  const value = s.retry_after ?? s.data?.retry_after;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/** Texte d'un refus (estimation ou erreur de `start`) et ses valeurs, dont le délai avant de réessayer. */
export function refusal(
  reason: string | undefined,
  source: unknown,
  duration: (seconds: number) => string,
): { text: TextKey; values: Record<string, string> } {
  const wait = retryAfter(source);
  return { text: reasonText(reason), values: { time: wait ? duration(wait) : say("aMoment") } };
}

/** Crédits débités au moins dès qu'une machine de calcul est demandée (même annulé). */
export const MIN_CREDITS = 3;

/** `min_credits` de l'estimation (SDK 0.8.1), 3 sinon. */
export function minCredits(estimate: CloudEstimate): number {
  const value = (estimate as { min_credits?: unknown }).min_credits;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : MIN_CREDITS;
}

/** Après une annulation, « Rendre dans le cloud » attend 30 s (pas d'annulations en boucle). */
export const CLOUD_COOLDOWN_S = 30;

/** Secondes d'attente restantes avant de relancer un rendu cloud (0 : possible tout de suite). */
export function cooldownLeft(until: number, now: number): number {
  return Math.max(0, Math.ceil((until - now) / 1000));
}

/** Le serveur a abandonné faute de machine de calcul libre (10 min d'attente) : rien n'est débité. */
export function noCapacity(error: unknown): boolean {
  return error instanceof CloudFailure && error.failed.code === "no_capacity";
}

/** Attente d'une machine de calcul au-delà de laquelle le rendu sur la machine est proposé. */
export const LOCAL_AFTER_QUEUED_S = 120;

/** Ce que le panneau sait du cloud pour le clip et les réglages montrés. */
export type CloudOffer =
  | { state: "unsupported" }
  | { state: "measuring" }
  | { state: "error" }
  | { state: "blocked"; text: TextKey }
  | { state: "ready"; estimate: CloudEstimate };

/**
 * Second choix du panneau : visible ?, mis en avant ?, bouton actif ?, sa ligne de méta (courte, dans
 * le bouton) et `text` : la phrase complète, montrée sous les boutons seulement si `note`.
 */
export type CloudChoice = {
  shown: boolean;
  prominent: boolean;
  enabled: boolean;
  meta: TextKey;
  note: boolean;
  text: TextKey;
  values: Record<string, string | number>;
};

/**
 * Décide l'allure du choix « Rendre dans le cloud » d'après l'estimation du cloud et le temps du
 * rendu local (`null` tant que le GPU n'est pas mesuré). `format` rend les durées et nombres lisibles ;
 * `cooldown` : secondes d'attente après une annulation (bouton inactif, décompte affiché).
 */
export function cloudChoice(
  offer: CloudOffer,
  local: { seconds: number | null; software: boolean },
  format: { duration(seconds: number): string; count(value: number): string },
  cooldown = 0,
): CloudChoice {
  const prominent = preferCloud(local.seconds, local.software);
  const base = {
    shown: true,
    prominent,
    enabled: false,
    meta: "cloudMetaRefused" as TextKey,
    note: true,
    values: {},
  };
  switch (offer.state) {
    case "unsupported":
      return { ...base, shown: false, prominent: false, note: false, text: "cloudUnavailable" };
    case "measuring":
      return { ...base, meta: "cloudMetaMeasuring", note: false, text: "cloudMetaMeasuring" };
    case "error":
      return { ...base, text: "cloudUnavailable" };
    case "blocked":
      return { ...base, prominent: false, text: offer.text };
  }
  const e = offer.estimate;
  if (e.available && cooldown > 0) {
    return {
      ...base,
      meta: "cloudMetaWait",
      note: false,
      text: "cloudMetaWait",
      values: { seconds: cooldown },
    };
  }
  if (e.available) {
    return {
      ...base,
      enabled: true,
      meta: "cloudMeta",
      note: false,
      text: "cloudMeta",
      values: { time: format.duration(e.eta_s), credits: format.count(e.credits) },
    };
  }
  const refused = refusal(e.reason, e, format.duration);
  return {
    ...base,
    text: refused.text,
    values: {
      ...refused.values,
      credits: format.count(e.credits),
      left: format.count(e.credits_left),
    },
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

/** Tâche retirée de la file du cloud pour rendre sur la machine (rien n'a été calculé ni débité). */
export class CloudToLocal extends Error {
  constructor() {
    super("the cloud render left the queue for a local render");
    this.name = "CloudToLocal";
  }
}

export type CloudRun = {
  /**
   * Résultat (`cloud.done`) ; rejette avec `CloudFailure`, `CloudCancelled`, `CloudToLocal` ou
   * l'erreur de `start`.
   */
  done: Promise<CloudDone>;
  /** Annule la tâche (même avant que Bobine ait rendu son id). */
  cancel(): Promise<void>;
  /**
   * Annule la tâche pour rendre sur la machine, seulement tant qu'elle attend une machine de calcul
   * (phase `queued`) : `false` si le calcul a déjà commencé (ou rien à annuler).
   */
  toLocal(): Promise<boolean>;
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
  let phase: CloudPhase | null = null;
  /** Arrêt demandé par l'utilisateur : l'erreur que `done` rendra. */
  let stopped: (() => Error) | null = null;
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
    host.onProgress((event) =>
      forJob(event.job, () => {
        phase = event.phase;
        onProgress(event);
      }),
    ),
    host.onDone((event) => forJob(event.job, () => settle(() => resolveDone(event)))),
    host.onFailed((event) =>
      forJob(event.job, () =>
        settle(() => rejectDone(stopped ? stopped() : new CloudFailure(event))),
      ),
    ),
  );

  host.start(request).then(
    async (started) => {
      job = started.job;
      if (stopped) {
        await host.cancel(job).catch(() => undefined);
        return;
      }
      for (const event of early.splice(0)) if (event.job === job) event.apply();
    },
    (error: unknown) => settle(() => rejectDone(stopped ? stopped() : error)),
  );

  const stop = async (error: () => Error) => {
    stopped = error;
    // Bobine arrête le suivi et le serveur rembourse ce qui n'a pas été calculé ; le plugin
    // n'attend pas la confirmation pour rendre la main.
    if (job !== null) await host.cancel(job).catch(() => undefined);
    settle(() => rejectDone(error()));
  };

  return {
    done,
    async cancel() {
      if (stopped || settled) return;
      await stop(() => new CloudCancelled());
    },
    async toLocal() {
      if (stopped || settled || phase !== "queued") return false;
      await stop(() => new CloudToLocal());
      return true;
    },
  };
}
