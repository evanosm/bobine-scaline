// Logique de Scaline : tourne dans l'iframe isolée du plugin. Bobine décode les images
// (`media.frames`), le programme natif calcule sur le GPU (`native.call`), Bobine encode et
// importe le résultat (`media.encode.*`), puis le plugin propose de remplacer le média du clip
// (`ReplaceClipMedia`) ; l'utilisateur applique ou annule, l'original reste dans le projet.
// Les rendus partent des commandes (réglages de « Mes extensions ») ou du panneau (message `run`
// pour le clip qu'il montre) : c'est toujours la logique qui rend, le panneau peut se fermer.
// Rendu dans le cloud (message `cloud` du panneau seulement) : Bobine envoie le clip, suit la tâche
// et importe le résultat (`cloud.render.*`), la logique le suit et propose le même remplacement.
import {
  activeSequence,
  BobineError,
  bobine,
  flicks,
  type PluginCommand,
  type Project,
  type Sequence,
} from "@bobine/plugin-sdk";
import {
  CloudCancelled,
  CloudFailure,
  type CloudRequest,
  type CloudRun,
  cloudHost,
  cloudRequest,
  reasonText,
  runInCloud,
} from "./cloud";
import { formatCount, formatDuration, formatNumber, say, type TextKey } from "./i18n";
import {
  chosenVideo,
  type Found,
  fileName,
  findClip,
  fpsOf,
  frameCount,
  type Media,
  mediaOf,
  newSourceIn,
  renderName,
  sourceRange,
  speedRate,
} from "./model";
import { bobineHost, replaceClipMedia } from "./native";
import {
  asPanelMessage,
  blocker,
  factsOf,
  type Options,
  outcome,
  type Job as PanelJob,
  sequenceWidth,
  speedCommands,
} from "./options";
import { diskNeeded, estimate, type Job, render, secondsPerSource } from "./render";

export type Settings = {
  model: "photo" | "anime";
  width: number;
  /** Ralenti fluide : vitesse divisée par 2, 4 ou 8 (réglage), ou un demi près (panneau). */
  factor: number;
  /** Augmenter la cadence : images par seconde visées. */
  targetFps: number;
};

const host = bobineHost(bobine);
const cloud = cloudHost(bobine);

async function settings(): Promise<Settings> {
  const s = await bobine.settings.get();
  const factor = Number(s["slowmo-factor"]);
  return {
    model: s.model === "animation" ? "anime" : "photo",
    width: typeof s.width === "number" ? s.width : 3840,
    factor: factor === 4 || factor === 8 ? factor : 2,
    targetFps: typeof s["target-fps"] === "number" ? s["target-fps"] : 60,
  };
}

type Target = { project: Project; sequence: Sequence; found: Found; media: Media };

/**
 * Projet, séquence active, clip vidéo visé (`clip`, sinon le sélectionné ou celui sous la tête de
 * lecture) et son média ; ou `null` (l'utilisateur est prévenu).
 */
async function target(clip?: string): Promise<Target | null> {
  const [project, selection] = await Promise.all([bobine.project.get(), bobine.selection.get()]);
  const sequence = activeSequence(project);
  if (!project || !sequence) return null;
  const found = clip
    ? findClip(sequence, clip)
    : chosenVideo(sequence, selection.clips, flicks(selection.playhead));
  if (!found || sequence.tracks[found.trackIndex]?.kind !== "video") {
    await bobine.ui.notify("info", say("noVideo"));
    return null;
  }
  const media = mediaOf(project, found.clip);
  if (!media) {
    await bobine.ui.notify("info", say("notReady"));
    return null;
  }
  if (media.info.kind !== "video") {
    await bobine.ui.notify("info", say("notVideo"));
    return null;
  }
  return { project, sequence, found, media };
}

/** Codes d'erreur connus (Bobine ou programme natif) → message clair ; les autres sont nommés. */
const KNOWN: Record<string, TextKey> = {
  not_ready: "notReady",
  no_gpu: "noGpu",
  timeout: "tooSlow",
  busy: "busy",
  decode_failed: "decodeFailed",
};

async function explain(error: unknown, job: Job): Promise<void> {
  const code = error instanceof BobineError ? error.code : null;
  if (code === "disk_full") {
    const size = formatNumber(Math.ceil(diskNeeded(job) / 1e9));
    return bobine.ui.notify("error", say("diskFull", { size }));
  }
  const known = code ? KNOWN[code] : undefined;
  if (known) return bobine.ui.notify("info", say(known));
  await bobine.ui.notify("error", say("failed", { code: code ?? String(error).slice(0, 80) }));
  throw error;
}

/** Un rendu à la fois ; les panneaux le montrent (carte « En cours ») et peuvent l'annuler. */
let busy = false;
let current: PanelJob | null = null;
let signal = { cancelled: false };
let lastPost = 0;

/** Envoie l'état aux panneaux ; la progression au plus 4 fois par seconde. */
function publish(force = true): void {
  const now = Date.now();
  if (!force && now - lastPost < 250) return;
  lastPost = now;
  void bobine.post({ type: "status", busy, job: current, consented }).catch(() => undefined);
}

function setBusy(value: boolean, job: PanelJob | null = null): void {
  busy = value;
  current = job;
  publish();
}

bobine.on("progress", ({ value }) => {
  if (!current || current.cloud || value === null) return;
  current = { ...current, progress: value };
  publish(false);
});

/** Rendu cloud en cours (sa tâche s'annule par `cloud.render.cancel`). */
let cloudRun: CloudRun | null = null;
/**
 * L'utilisateur a accepté l'envoi du clip au cloud. Gardé pendant la session de Bobine seulement :
 * l'iframe isolée n'a aucun stockage durable.
 */
let consented = false;

/** Bouton Annuler d'un panneau : le rendu s'arrête à l'étape suivante, le calcul natif tout de suite. */
async function cancel(): Promise<void> {
  if (!busy || !current || signal.cancelled) return;
  signal.cancelled = true;
  current = { ...current, cancelling: true };
  publish();
  if (cloudRun) await cloudRun.cancel();
  else await bobine.native.stop().catch(() => undefined);
}

/** Refus de `cloud.render.start` (codes de Bobine ou du serveur) → message clair. */
const CLOUD_ERRORS: Record<string, TextKey> = { busy: "cloudBusy" };

async function explainCloud(error: unknown): Promise<void> {
  if (error instanceof CloudCancelled) return bobine.ui.notify("info", say("cloudCancelled"));
  if (error instanceof CloudFailure) {
    const { message, refunded } = error.failed;
    const text = say(refunded ? "cloudFailedRefunded" : "cloudFailedKept", {
      message: message.slice(0, 80) || error.failed.code,
    });
    return bobine.ui.notify("error", text);
  }
  const code = error instanceof BobineError ? error.code : undefined;
  await bobine.ui.notify("info", say((code && CLOUD_ERRORS[code]) || reasonText(code)));
}

/** Envoie le clip au cloud, suit la tâche, puis propose le remplacement (et la vitesse). */
async function runCloud(
  request: CloudRequest,
  consent: boolean,
  found: Found,
  name: string,
  text: { title: string; extra: (clip: string) => PluginCommand[]; label: string; done: string },
): Promise<void> {
  if (busy) return bobine.ui.notify("info", say("busy"));
  // Le panneau demande l'accord avant le premier envoi ; sans lui, rien ne part.
  if (consent) consented = true;
  if (!consented) return publish();
  signal = { cancelled: false };
  setBusy(true, {
    clip: found.clip.id,
    name: name || found.clip.id,
    label: text.title,
    progress: null,
    started: Date.now(),
    cancelling: false,
    cloud: { phase: "upload", eta_s: null, at: Date.now() },
  });
  const run = runInCloud(cloud, request, (p) => {
    if (!current || current.cancelling) return;
    current = {
      ...current,
      progress: p.progress,
      cloud: { phase: p.phase, eta_s: p.eta_s, at: Date.now() },
    };
    publish(false);
  });
  cloudRun = run;
  try {
    const done = await run.done;
    cloudRun = null;
    setBusy(false);
    const commands = [
      replaceClipMedia(found.clip.id, done.media, done.source_in),
      ...text.extra(found.clip.id),
    ];
    const { applied } = await bobine.project.propose({ label: text.label, commands });
    await bobine.ui.notify(
      applied ? "ok" : "info",
      applied
        ? text.done + say("cloudCredits", { credits: formatCount(done.credits) })
        : say("cancelled"),
    );
  } catch (error) {
    await explainCloud(error);
  } finally {
    cloudRun = null;
    if (busy) setBusy(false);
  }
}

/** Annonce la durée estimée, rend, puis propose le remplacement (et la vitesse). */
async function run(
  job: Job,
  found: Found,
  name: string,
  title: string,
  announce: (time: string, gpu: string, frames: number) => string,
  extra: (clip: string) => PluginCommand[],
  label: string,
  done: string,
): Promise<void> {
  if (busy) return bobine.ui.notify("info", say("busy"));
  signal = { cancelled: false };
  setBusy(true, {
    clip: found.clip.id,
    name: name || found.clip.id,
    label: title,
    progress: null,
    started: Date.now(),
    cancelling: false,
  });
  try {
    const measure = await estimate(host, job);
    const sources = frameCount(job.range, fpsOf(job.fps) || 30);
    const frames = frameCount(job.range, fpsOf(job.rate) || 30);
    let text = announce(
      formatDuration(sources * secondsPerSource(job, measure.seconds_per_frame)),
      measure.adapter,
      frames,
    );
    if (measure.software) text += say("software");
    await bobine.ui.notify("info", text);
    if (current) current = { ...current, progress: 0, started: Date.now() };
    const { media, first } = await render(host, job, measure.seconds_per_frame, signal);
    // Le rendu est fini : un autre peut partir pendant que la proposition attend une réponse.
    setBusy(false);
    const commands = [
      replaceClipMedia(found.clip.id, media, newSourceIn(found.clip, first)),
      ...extra(found.clip.id),
    ];
    const { applied } = await bobine.project.propose({ label, commands });
    await bobine.ui.notify(applied ? "ok" : "info", applied ? done : say("cancelled"));
  } catch (error) {
    // Annulé : le programme natif a été arrêté (`stopped`) ou le rendu s'est arrêté à une étape.
    if (signal.cancelled) await bobine.ui.notify("info", say("renderCancelled"));
    else await explain(error, job);
  } finally {
    if (busy) setBusy(false);
  }
}

/**
 * Lance le rendu `options` sur le clip de `t`, sur la machine ou dans le cloud (`cloud` : accord
 * que le panneau vient de recueillir, ou `false`), ou dit pourquoi ce n'est pas possible.
 */
async function start(
  t: Target,
  options: Options,
  where: { cloud: false } | { cloud: true; consent: boolean } = { cloud: false },
): Promise<void> {
  const { found, media } = t;
  const facts = factsOf(found.clip, media.info, t.sequence);
  const fps = formatNumber(facts.fps);
  const reason = blocker(options, facts);
  if (reason) return bobine.ui.notify("info", say(reason, { ...facts.frame, fps }));
  const result = outcome(options, facts);
  const frame = facts.frame;
  const fps2 = formatNumber(fpsOf(result.rate));
  const size = `${result.out.width} × ${result.out.height}`;
  const upscale = result.kind === "upscale";
  const slow = options.action === "slowmo";
  const suffix = upscale
    ? `${result.out.width}x${result.out.height}`
    : slow
      ? `x${formatNumber(options.factor)}`
      : `${Math.round(fpsOf(result.rate))}fps`;
  const job: Job = {
    kind: result.kind,
    media: media.id,
    range: sourceRange(found.clip, media.info),
    fps: media.info.fps,
    rate: result.rate,
    frame,
    out: result.out,
    model: options.model,
    name: renderName(media.path, suffix),
    dedupe: options.dedupe,
    cuts: options.cuts,
  };
  const model = options.model === "anime" ? "animation" : "photo";
  const title = upscale
    ? say("runUpscale", { size })
    : slow
      ? say("runSlowmo", { factor: formatNumber(options.factor) })
      : say("runFramerate", { fps: fps2 });
  const extra = (clip: string): PluginCommand[] =>
    speedCommands(clip, speedRate(found.clip), options);
  const label = upscale ? say("upscaleLabel") : slow ? say("slowmoLabel") : say("framerateLabel");
  const done = upscale
    ? say("upscaled", { size })
    : slow
      ? say("slowed", { factor: formatNumber(options.factor) })
      : say("framerated", { fps: fps2 });
  if (where.cloud) {
    const request = cloudRequest(found.clip.id, options, facts);
    if ("blocked" in request) return bobine.ui.notify("info", say(request.blocked));
    return runCloud(request, where.consent, found, fileName(media.path), {
      title: `${title} · ${say("cloudTag")}`,
      extra,
      label,
      done,
    });
  }
  return run(
    job,
    found,
    fileName(media.path),
    title,
    (time, gpu, frames) =>
      upscale
        ? say("upscaleStart", {
            from: `${frame.width} × ${frame.height}`,
            to: size,
            model,
            frames,
            time,
            gpu,
          })
        : say("slowmoStart", { fps, fps2, frames, time, gpu }),
    extra,
    label,
    done,
  );
}

/** Réglages d'une commande : ceux de « Mes extensions » (taille de la séquence si plus grande). */
function commandOptions(s: Settings, action: Options["action"], t: Target): Options {
  const facts = factsOf(t.found.clip, t.media.info, t.sequence);
  return {
    action,
    fps: s.targetFps,
    factor: s.factor,
    width: sequenceWidth(facts) ?? s.width,
    model: s.model,
    dedupe: true,
    cuts: true,
  };
}

for (const [command, action] of [
  ["upscale", "upscale"],
  ["slowmo", "slowmo"],
  ["framerate", "framerate"],
] as const) {
  bobine.command(command, async () => {
    const t = await target();
    if (!t) return;
    await start(t, commandOptions(await settings(), action, t));
  });
}

bobine.on("message", (data) => {
  const message = asPanelMessage(data);
  if (message?.type === "hello") publish();
  if (message?.type === "cancel") void cancel();
  if (message?.type !== "run" && message?.type !== "cloud") return;
  void (async () => {
    const t = await target(message.clip);
    if (!t) return;
    await start(
      t,
      message.options,
      message.type === "cloud" ? { cloud: true, consent: message.consent } : { cloud: false },
    );
  })().catch((error: unknown) => console.error(error));
});
