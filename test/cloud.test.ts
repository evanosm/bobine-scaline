// Rendu dans le cloud contre un faux Bobine qui suit le contrat `cloud.render.*` : choix local ou
// cloud selon le temps local, états de refus, suivi d'une tâche, annulation, résultat à proposer.
import { BobineError } from "@bobine/plugin-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLOUD_COOLDOWN_S,
  CloudCancelled,
  type CloudDone,
  type CloudEstimate,
  type CloudFailed,
  CloudFailure,
  type CloudHost,
  type CloudOffer,
  type CloudProgress,
  type CloudRequest,
  CloudToLocal,
  cloudChoice,
  cloudRequest,
  cloudUnsupported,
  cooldownLeft,
  LOCAL_AFTER_QUEUED_S,
  MIN_CREDITS,
  minCredits,
  noCapacity,
  PREFER_CLOUD_AFTER_S,
  preferCloud,
  reasonText,
  refusal,
  retryAfter,
  runInCloud,
} from "../src/cloud";
import { formatClock, formatDuration, say } from "../src/i18n";
import { replaceClipMedia } from "../src/native";
import {
  asPanelMessage,
  type CloudState,
  type Facts,
  factsOf,
  nextCloudState,
  type Options,
  outcome,
  type Job as PanelJob,
  queuedFor,
  remaining,
  sequenceWidth,
  speedCommands,
  stopCost,
} from "../src/options";
import { info, sequence, videoClip } from "./fixtures";

const format = { duration: (s: number) => `${s} s`, count: (n: number) => String(n) };

function estimate(over: Partial<CloudEstimate> = {}): CloudEstimate {
  return {
    available: true,
    credits: 150,
    credits_left: 1200,
    eta_s: 360,
    source: { width: 1920, height: 1080, fps: 30, duration_ms: 60_000 },
    ...over,
  };
}

const ready = (over: Partial<CloudEstimate> = {}): CloudOffer => ({
  state: "ready",
  estimate: estimate(over),
});

/** Faux hôte : note les appels, et laisse le test émettre les événements de Bobine. */
function fakeHost(options: { startError?: unknown; job?: string } = {}) {
  const handlers = {
    progress: new Set<(e: CloudProgress) => void>(),
    done: new Set<(e: CloudDone) => void>(),
    failed: new Set<(e: CloudFailed) => void>(),
  };
  const calls: string[] = [];
  let release: () => void = () => undefined;
  const started = new Promise<void>((resolve) => {
    release = resolve;
  });
  const subscribe =
    <T>(set: Set<(e: T) => void>) =>
    (handler: (e: T) => void) => {
      set.add(handler);
      return () => set.delete(handler);
    };
  const host: CloudHost = {
    async estimate(request) {
      calls.push(`estimate ${request.op}`);
      return estimate();
    },
    async start(request: CloudRequest) {
      calls.push(`start ${request.op} ${JSON.stringify(request.params)}`);
      await started;
      if (options.startError) throw options.startError;
      return { job: options.job ?? "j1" };
    },
    async cancel(job) {
      calls.push(`cancel ${job}`);
    },
    onProgress: subscribe(handlers.progress),
    onDone: subscribe(handlers.done),
    onFailed: subscribe(handlers.failed),
  };
  const emit = {
    progress: (e: CloudProgress) => {
      for (const h of handlers.progress) h(e);
    },
    done: (e: CloudDone) => {
      for (const h of handlers.done) h(e);
    },
    failed: (e: CloudFailed) => {
      for (const h of handlers.failed) h(e);
    },
  };
  const listeners = () => handlers.progress.size + handlers.done.size + handlers.failed.size;
  return { host, calls, emit, release, listeners };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const base: Options = {
  action: "framerate",
  fps: 60,
  factor: 4,
  width: 3840,
  model: "photo",
  dedupe: true,
  cuts: false,
};
/** Clip 1080p à 30 im./s dans une séquence `size` à `fps`. */
function factsIn(size = { width: 1920, height: 1080 }, fps = { num: 30, den: 1 }): Facts {
  const clip = videoClip("c1");
  const seq = { ...sequence([{ kind: "video", clips: [clip] }], size), fps };
  return factsOf(clip, info({ fps: { num: 30, den: 1 } }), seq);
}
const facts = factsIn();
const request = cloudRequest("c1", base, facts) as CloudRequest;

describe("choix entre local et cloud", () => {
  it("laisse le cloud discret quand le rendu local est court", () => {
    expect(preferCloud(PREFER_CLOUD_AFTER_S, false)).toBe(false);
    const choice = cloudChoice(ready(), { seconds: 90, software: false }, format);
    expect(choice).toMatchObject({ shown: true, prominent: false, enabled: true });
  });

  it("met le cloud en avant quand le rendu local dépasse trois minutes", () => {
    expect(preferCloud(PREFER_CLOUD_AFTER_S + 1, false)).toBe(true);
    const choice = cloudChoice(ready(), { seconds: 7800, software: false }, format);
    expect(choice.prominent).toBe(true);
  });

  it("met le cloud en avant sur un GPU logiciel, même avant la mesure du temps", () => {
    expect(preferCloud(null, true)).toBe(true);
    expect(preferCloud(null, false)).toBe(false);
  });

  it("annonce la durée et le prix du cloud", () => {
    const choice = cloudChoice(ready(), { seconds: 7800, software: false }, format);
    expect(choice.text).toBe("cloudMeta");
    expect(choice).toMatchObject({ meta: "cloudMeta", note: false });
    expect(choice.values).toEqual({ time: "360 s", credits: "150" });
  });

  it("cache le choix sur une Bobine sans cloud.render ou sans la permission", () => {
    expect(cloudUnsupported(new BobineError("unknown_method", "x"))).toBe(true);
    expect(cloudUnsupported(new BobineError("permission_denied", "x"))).toBe(true);
    expect(cloudUnsupported(new BobineError("offline", "x"))).toBe(false);
    const choice = cloudChoice({ state: "unsupported" }, { seconds: 9999, software: true }, format);
    expect(choice.shown).toBe(false);
  });

  it("désactive le bouton pendant l'estimation", () => {
    const choice = cloudChoice({ state: "measuring" }, { seconds: 10, software: false }, format);
    expect(choice).toMatchObject({
      shown: true,
      enabled: false,
      text: "cloudMetaMeasuring",
      note: false,
    });
  });
});

describe("refus du cloud", () => {
  it.each([
    ["signed_out", "cloudSignedOut"],
    ["no_credits", "cloudNoCredits"],
    ["too_long", "cloudTooLong"],
    ["too_large", "cloudTooLarge"],
    ["offline", "cloudOffline"],
    ["plan", "cloudPlan"],
    ["autre_chose", "cloudUnavailable"],
  ] as const)("%s donne un message clair et un bouton inactif", (reason, text) => {
    const choice = cloudChoice(
      ready({ available: false, reason }),
      { seconds: 7800, software: false },
      format,
    );
    expect(choice).toMatchObject({
      shown: true,
      enabled: false,
      text,
      note: true,
      meta: "cloudMetaRefused",
    });
  });

  it("dit combien de crédits il faut et combien il en reste", () => {
    const choice = cloudChoice(
      ready({ available: false, reason: "no_credits", credits: 240, credits_left: 30 }),
      { seconds: 7800, software: false },
      format,
    );
    expect(choice.values).toMatchObject({ credits: "240", left: "30" });
  });

  it("explique une estimation qui échoue sans cacher le choix", () => {
    const choice = cloudChoice({ state: "error" }, { seconds: 7800, software: false }, format);
    expect(choice).toMatchObject({ shown: true, enabled: false, text: "cloudUnavailable" });
    expect(reasonText(undefined)).toBe("cloudUnavailable");
  });
});

describe("rendu dans le cloud", () => {
  it("envoie l'opération et ses réglages", async () => {
    const { host, calls, release } = fakeHost();
    release();
    runInCloud(host, request, () => undefined);
    await flush();
    expect(calls[0]).toBe(
      `start scaline.interpolate {"mode":"fps","target_fps":60,"dedupe":true,"cuts":false}`,
    );
  });

  it("suit les phases de sa tâche seulement, puis rend le média à poser sur le clip", async () => {
    const { host, emit, release, listeners } = fakeHost();
    const seen: string[] = [];
    const run = runInCloud(host, request, (p) => seen.push(`${p.phase} ${p.progress}`));
    // Événements arrivés avant la réponse de `start` : gardés, puis rejoués pour la bonne tâche.
    emit.progress({ job: "j1", phase: "upload", progress: 0.5, eta_s: 400 });
    emit.progress({ job: "autre", phase: "render", progress: 0.9, eta_s: 10 });
    release();
    await flush();
    emit.progress({ job: "j1", phase: "queued", progress: 0, eta_s: 380 });
    emit.progress({ job: "j1", phase: "render", progress: 0.4, eta_s: 200 });
    emit.done({ job: "autre", media: "m-x", source_in: 0, credits: 1 });
    emit.done({ job: "j1", media: "m-rendu", source_in: 705_600_000, credits: 150 });
    const done = await run.done;
    expect(seen).toEqual(["upload 0.5", "queued 0", "render 0.4"]);
    expect(done).toMatchObject({ media: "m-rendu", credits: 150 });
    expect(listeners()).toBe(0);
    // Même proposition qu'en local.
    expect(replaceClipMedia("c1", done.media, done.source_in)).toEqual({
      type: "ReplaceClipMedia",
      clip: "c1",
      media: "m-rendu",
      source_in: 705_600_000,
    });
  });

  it("rapporte un échec et dit si les crédits sont rendus", async () => {
    const { host, emit, release } = fakeHost();
    const run = runInCloud(host, request, () => undefined);
    release();
    await flush();
    emit.failed({ job: "j1", code: "runner_failed", message: "GPU perdu", refunded: true });
    const error = await run.done.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CloudFailure);
    expect((error as CloudFailure).failed.refunded).toBe(true);
  });

  it("rapporte le refus de start (crédits, compte occupé)", async () => {
    const { host, release } = fakeHost({ startError: new BobineError("no_credits", "402") });
    const run = runInCloud(host, request, () => undefined);
    release();
    const error = await run.done.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BobineError);
    expect(reasonText((error as BobineError).code)).toBe("cloudNoCredits");
  });

  it("annule la tâche en cours et rend la main tout de suite", async () => {
    const { host, calls, emit, release, listeners } = fakeHost();
    const run = runInCloud(host, request, () => undefined);
    release();
    await flush();
    await run.cancel();
    await expect(run.done).rejects.toBeInstanceOf(CloudCancelled);
    expect(calls).toContain("cancel j1");
    // Un `cloud.failed` tardif (tâche annulée côté serveur) ne change plus rien.
    emit.failed({ job: "j1", code: "cancelled", message: "", refunded: true });
    expect(listeners()).toBe(0);
  });

  it("annule aussi une tâche dont Bobine n'a pas encore rendu l'id", async () => {
    const { host, calls, release } = fakeHost();
    const run = runInCloud(host, request, () => undefined);
    await run.cancel();
    await expect(run.done).rejects.toBeInstanceOf(CloudCancelled);
    expect(calls).not.toContain("cancel j1");
    release();
    await flush();
    expect(calls).toContain("cancel j1");
  });
});

describe("messages et carte « En cours » du cloud", () => {
  const job = {
    clip: "c1",
    name: "rush.mov",
    label: "Rendre à 60 im./s · cloud",
    progress: 0.4,
    started: 0,
    cancelling: false,
    cloud: { phase: "render" as const, eta_s: 120, at: 10_000, min_credits: 3 },
  };

  it("accepte la demande de rendu cloud du panneau, sans accord à donner, avec le minimum débité", () => {
    const options = base;
    expect(asPanelMessage({ type: "cloud", clip: "c1", options, min_credits: 5 })).toEqual({
      type: "cloud",
      clip: "c1",
      options,
      min_credits: 5,
    });
    expect(asPanelMessage({ type: "cloud", clip: "c1", options })).toMatchObject({
      min_credits: 3,
    });
    expect(asPanelMessage({ type: "local" })).toEqual({ type: "local" });
    expect(asPanelMessage({ type: "dismiss" })).toEqual({ type: "dismiss" });
  });

  it("transmet la phase du cloud, le rendu à refaire en local et l'attente après une annulation", () => {
    const retry = { clip: "c1", options: base };
    const message = asPanelMessage({ type: "status", busy: true, job, retry, cooldown: 42_000 });
    expect(message).toEqual({ type: "status", busy: true, job, retry, cooldown: 42_000 });
    const bad = { ...job, cloud: { phase: "ailleurs", eta_s: 1, at: 0, min_credits: 3 } };
    expect(asPanelMessage({ type: "status", busy: true, job: bad })).toMatchObject({ job: null });
  });

  it("décompte le temps restant annoncé par Bobine", () => {
    expect(remaining(job, 40_000)).toBe(90);
    expect(remaining(job, 500_000)).toBe(0);
    expect(remaining({ ...job, cloud: { ...job.cloud, eta_s: null } }, 40_000)).toBeNull();
  });
});

describe("attente d'une machine de calcul", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const upload: CloudState = { phase: "upload", eta_s: null, at: 0, min_credits: 3 };
  const cloudJob = (cloud: CloudState): PanelJob => ({
    clip: "c1",
    name: "rush.mov",
    label: "Rendre à 60 im./s · cloud",
    progress: 0,
    started: 0,
    cancelling: false,
    cloud,
  });

  it("note le début de l'attente et le garde tant que la tâche est en file", () => {
    const first = nextCloudState(upload, { phase: "queued", eta_s: 400 }, 10_000);
    const later = nextCloudState(first, { phase: "queued", eta_s: 380 }, 40_000);
    expect(later).toMatchObject({ phase: "queued", queued_at: 10_000, at: 40_000, min_credits: 3 });
    expect(queuedFor(cloudJob(later), 75_000)).toBe(65);
    const render = nextCloudState(later, { phase: "render", eta_s: 200 }, 80_000);
    expect(render.queued_at).toBeUndefined();
    expect(queuedFor(cloudJob(render), 90_000)).toBeNull();
  });

  it("affiche le temps d'attente en minutes et secondes", () => {
    expect(formatClock(7)).toBe("00:07");
    expect(formatClock(125.9)).toBe("02:05");
    expect(say("jobQueued", { time: "01:30" })).toMatch(/01:30/);
  });

  it("propose de rendre sur la machine après 2 minutes d'attente, puis annule la tâche", async () => {
    vi.useFakeTimers({ now: 0 });
    const { host, calls, emit, release, listeners } = fakeHost();
    let state = upload;
    const run = runInCloud(host, request, (p) => {
      state = nextCloudState(state, p, Date.now());
    });
    release();
    await vi.advanceTimersByTimeAsync(0);
    emit.progress({ job: "j1", phase: "queued", progress: 0, eta_s: 600 });
    const offered = () => (queuedFor(cloudJob(state), Date.now()) ?? 0) >= LOCAL_AFTER_QUEUED_S;
    await vi.advanceTimersByTimeAsync(119_000);
    expect(offered()).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(offered()).toBe(true);
    // Passer sur la machine coûte le minimum : une machine a été demandée.
    expect(stopCost(cloudJob(state))).toBe(3);
    const local: string[] = [];
    const done = run.done.catch((error: unknown) => {
      // `main.ts` relance alors le même rendu en local, avec les mêmes réglages.
      if (error instanceof CloudToLocal) local.push(JSON.stringify(request.params));
    });
    expect(await run.toLocal()).toBe(true);
    await done;
    expect(calls).toEqual([
      `start scaline.interpolate ${JSON.stringify(request.params)}`,
      "cancel j1",
    ]);
    expect(local).toEqual([JSON.stringify(request.params)]);
    expect(listeners()).toBe(0);
  });

  it("ne bascule plus sur la machine une fois le calcul commencé", async () => {
    const { host, calls, emit, release } = fakeHost();
    const run = runInCloud(host, request, () => undefined);
    release();
    await flush();
    emit.progress({ job: "j1", phase: "render", progress: 0.1, eta_s: 300 });
    expect(await run.toLocal()).toBe(false);
    expect(calls).not.toContain("cancel j1");
  });

  it("annuler pendant l'envoi est gratuit, en file ou en calcul coûte le minimum annoncé", () => {
    expect(stopCost(cloudJob(upload))).toBeNull();
    expect(stopCost(cloudJob({ ...upload, phase: "queued", queued_at: 0, min_credits: 5 }))).toBe(
      5,
    );
    expect(stopCost(cloudJob({ ...upload, phase: "render" }))).toBe(3);
    const { cloud: _cloud, ...local } = cloudJob(upload);
    expect(stopCost(local)).toBeNull();
  });

  it("lit le minimum débité de l'estimation, 3 crédits sinon", () => {
    expect(minCredits(estimate())).toBe(MIN_CREDITS);
    expect(MIN_CREDITS).toBe(3);
    expect(minCredits({ ...estimate(), min_credits: 5 } as CloudEstimate)).toBe(5);
  });
});

describe("aucune machine libre et attente après une annulation", () => {
  it("no_capacity : rien n'est débité, le rendu peut repartir sur la machine", async () => {
    const { host, emit, release } = fakeHost();
    const run = runInCloud(host, request, () => undefined);
    release();
    await flush();
    emit.failed({ job: "j1", code: "no_capacity", message: "", refunded: true });
    const error = await run.done.catch((e: unknown) => e);
    expect(noCapacity(error)).toBe(true);
    expect(
      noCapacity(
        new CloudFailure({ job: "j", code: "runner_failed", message: "", refunded: true }),
      ),
    ).toBe(false);
    expect(say("cloudNoCapacity")).toMatch(/débité|charged/);
  });

  it("désactive « Rendre dans le cloud » 30 s après une annulation, avec le décompte", () => {
    expect(CLOUD_COOLDOWN_S).toBe(30);
    expect(cooldownLeft(40_000, 10_000)).toBe(30);
    expect(cooldownLeft(40_000, 39_100)).toBe(1);
    expect(cooldownLeft(40_000, 40_000)).toBe(0);
    expect(cooldownLeft(0, 10_000)).toBe(0);
    const choice = cloudChoice(ready(), { seconds: 7800, software: false }, format, 12);
    expect(choice).toMatchObject({
      enabled: false,
      text: "cloudMetaWait",
      meta: "cloudMetaWait",
      values: { seconds: 12 },
    });
    expect(cloudChoice(ready(), { seconds: 7800, software: false }, format, 0).enabled).toBe(true);
  });
});

describe("refus de l'hôte (accord, limites, budget du jour)", () => {
  it("compte sans accord : une phrase qui renvoie au compte, bouton inactif", () => {
    const choice = cloudChoice(
      ready({ available: false, reason: "consent" as CloudEstimate["reason"] }),
      { seconds: 7800, software: false },
      format,
    );
    expect(choice).toMatchObject({ shown: true, enabled: false, text: "cloudConsent" });
    expect(say("cloudConsent")).toMatch(/compte|account/);
  });

  it("start refusé avec consent_required : même phrase", async () => {
    const { host, release } = fakeHost({ startError: new BobineError("consent_required", "403") });
    const run = runInCloud(host, request, () => undefined);
    release();
    const error = await run.done.catch((e: unknown) => e);
    expect(reasonText((error as BobineError).code)).toBe("cloudConsent");
  });

  it.each([
    ["too_many_jobs", "cloudTooManyJobs"],
    ["too_many_cancels", "cloudTooManyCancels"],
  ] as const)("%s : dit dans combien de temps réessayer (retry_after)", (reason, text) => {
    const choice = cloudChoice(
      ready({
        available: false,
        reason: reason as CloudEstimate["reason"],
        retry_after: 720,
      } as Partial<CloudEstimate>),
      { seconds: 7800, software: false },
      format,
    );
    expect(choice).toMatchObject({ enabled: false, text, values: { time: "720 s" } });
    // Refus de `start` : `retry_after` dans `BobineError.data` (SDK 0.8.1).
    const error = Object.assign(new BobineError(reason, "429"), { data: { retry_after: 720 } });
    expect(refusal(error.code, error, formatDuration)).toEqual({
      text,
      values: { time: formatDuration(720) },
    });
    expect(say(text, { time: "12 min" })).toMatch(/12 min/);
    // Sans délai connu : « dans un moment ».
    expect(retryAfter(new BobineError(reason, "429"))).toBeNull();
    expect(refusal(reason, {}, formatDuration).values.time).toBe(say("aMoment"));
  });

  it("daily_budget : le cloud est en pause jusqu'à demain, la machine reste possible", () => {
    const choice = cloudChoice(
      ready({ available: false, reason: "daily_budget" as CloudEstimate["reason"] }),
      { seconds: 30, software: false },
      format,
    );
    expect(choice).toMatchObject({ enabled: false, text: "cloudDailyBudget" });
    expect(reasonText("daily_budget")).toBe("cloudDailyBudget");
    expect(say("cloudDailyBudget")).toMatch(/demain|tomorrow/);
  });

  it("une raison inconnue d'une Bobine plus récente reste « indisponible »", () => {
    expect(reasonText("toString")).toBe("cloudUnavailable");
    expect(reasonText("nouvelle_raison")).toBe("cloudUnavailable");
  });
});

describe("offre", () => {
  it("dit qu'il faut une offre payante quand Bobine répond plan", () => {
    expect(say(reasonText("plan"))).toMatch(/Starter/);
  });
});
describe("demande envoyée au cloud", () => {
  it("cadence : cadence visée, doublons et coupes", () => {
    expect(cloudRequest("c1", base, facts)).toEqual({
      clip: "c1",
      op: "scaline.interpolate",
      params: { mode: "fps", target_fps: 60, dedupe: true, cuts: false },
    });
  });

  it("ralenti : facteur ×2, ×4 ou ×8", () => {
    expect(cloudRequest("c1", { ...base, action: "slowmo", factor: 8 }, facts)).toMatchObject({
      op: "scaline.interpolate",
      params: { mode: "slowmo", factor: 8 },
    });
  });

  it("ralenti au demi près : refusé dans le cloud, le local reste possible", () => {
    expect(cloudRequest("c1", { ...base, action: "slowmo", factor: 2.5 }, facts)).toEqual({
      blocked: "cloudFactor",
    });
  });

  it("agrandissement : modèle et largeur, 3840 px au plus", () => {
    expect(cloudRequest("c1", { ...base, action: "upscale", model: "anime" }, facts)).toEqual({
      clip: "c1",
      op: "scaline.upscale",
      params: { model: "animation", width: 3840 },
    });
    expect(cloudRequest("c1", { ...base, action: "upscale", width: 5120 }, facts)).toEqual({
      blocked: "cloudWidth",
    });
  });

  it("un refus propre au cloud n'est jamais mis en avant", () => {
    const choice = cloudChoice(
      { state: "blocked", text: "cloudWidth" },
      { seconds: 7800, software: true },
      format,
    );
    expect(choice).toMatchObject({ shown: true, prominent: false, enabled: false });
  });
});

describe("proposition à la fin", () => {
  it("ralenti : la vitesse du clip est divisée par le facteur, comme en local", () => {
    expect(speedCommands("c1", 1.5, { ...base, action: "slowmo", factor: 4 })).toEqual([
      { type: "SetClipSpeed", clips: ["c1"], rate: 0.375, ripple: true },
    ]);
    expect(speedCommands("c1", 1, base)).toEqual([]);
  });
});

describe("paramètres résolus avant l'envoi (le serveur ne voit pas la séquence)", () => {
  it("agrandissement : largeur effective, celle de la séquence si elle est plus grande", () => {
    const small = factsOf(
      videoClip("c1"),
      info({ width: 1280, height: 720, fps: { num: 30, den: 1 } }),
      sequence([{ kind: "video", clips: [videoClip("c1")] }], { width: 3840, height: 2160 }),
    );
    const width = sequenceWidth(small) ?? 0;
    const options = { ...base, action: "upscale" as const, width };
    expect(width).toBe(3840);
    expect(cloudRequest("c1", options, small)).toMatchObject({ params: { width: 3840 } });
    // Largeur impaire demandée : la même largeur paire que le rendu local.
    const odd = { ...base, action: "upscale" as const, width: 2563 };
    const sent = cloudRequest("c1", odd, small) as { params: { width: number } };
    expect(sent.params.width).toBe(outcome(odd, small).out.width);
    expect(sent.params.width % 2).toBe(0);
  });

  it("cadence : déjà ajustée NTSC dans une séquence NTSC, comme en local", () => {
    const ntsc = factsIn(undefined, { num: 30000, den: 1001 });
    expect(cloudRequest("c1", base, ntsc)).toMatchObject({
      params: { mode: "fps", target_fps: 60000 / 1001 },
    });
    expect(cloudRequest("c1", base, facts)).toMatchObject({ params: { target_fps: 60 } });
  });
});
