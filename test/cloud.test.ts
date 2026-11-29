// Rendu dans le cloud contre un faux Bobine qui suit le contrat `cloud.render.*` : choix local ou
// cloud selon le temps local, états de refus, suivi d'une tâche, annulation, résultat à proposer.
import { BobineError } from "@bobine/plugin-sdk";
import { describe, expect, it } from "vitest";
import {
  CloudCancelled,
  type CloudDone,
  type CloudEstimate,
  type CloudFailed,
  CloudFailure,
  type CloudHost,
  type CloudOffer,
  type CloudProgress,
  type CloudRequest,
  cloudChoice,
  cloudRequest,
  cloudUnsupported,
  PREFER_CLOUD_AFTER_S,
  preferCloud,
  reasonText,
  runInCloud,
} from "../src/cloud";
import { say } from "../src/i18n";
import { replaceClipMedia } from "../src/native";
import {
  asPanelMessage,
  type Facts,
  factsOf,
  type Options,
  outcome,
  remaining,
  sequenceWidth,
  speedCommands,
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
    expect(choice.text).toBe("cloudSummary");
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
    expect(choice).toMatchObject({ shown: true, enabled: false, text: "cloudMeasuring" });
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
    expect(choice).toMatchObject({ shown: true, enabled: false, text });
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
    cloud: { phase: "render" as const, eta_s: 120, at: 10_000 },
  };

  it("accepte la demande de rendu cloud du panneau, avec ou sans accord", () => {
    const options = base;
    expect(asPanelMessage({ type: "cloud", clip: "c1", options, consent: true })).toEqual({
      type: "cloud",
      clip: "c1",
      options,
      consent: true,
    });
    expect(asPanelMessage({ type: "cloud", clip: "c1", options })).toMatchObject({
      consent: false,
    });
  });

  it("transmet la phase du cloud et l'accord déjà donné", () => {
    const message = asPanelMessage({ type: "status", busy: true, job, consented: true });
    expect(message).toEqual({ type: "status", busy: true, job, consented: true });
    const bad = { ...job, cloud: { phase: "ailleurs", eta_s: 1, at: 0 } };
    expect(asPanelMessage({ type: "status", busy: true, job: bad })).toMatchObject({ job: null });
  });

  it("décompte le temps restant annoncé par Bobine", () => {
    expect(remaining(job, 40_000)).toBe(90);
    expect(remaining(job, 500_000)).toBe(0);
    expect(remaining({ ...job, cloud: { ...job.cloud, eta_s: null } }, 40_000)).toBeNull();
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
