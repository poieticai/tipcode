import { readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, isAbsolute, resolve } from "node:path";

import { detectSupportedImageMimeTypeFromFile, type ExtensionAPI, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

/**
 * The `image` tool: looks at a picture file the way a person would with an image editor. It can read the size, crop a region,
 * zoom into one, resize, rotate, flip and adjust the picture, and it hands the result back to the model as an image so the model
 * can see the detail. It only reads files (like `read`); nothing is written to disk.
 */

/** What the window reads from the finished call to label its preview. */
export interface ImageToolDetails {
  kind: "image";
  path: string;
  originalWidth: number;
  originalHeight: number;
  width: number;
  height: number;
  /** One short line per applied step, e.g. `crop 10,20 300x200`. */
  steps: string[];
}

export const MAX_FILE_BYTES = 30 * 1024 * 1024;
/** Longest side of the picture handed back; larger results are scaled down (the note says so). */
export const MAX_SIDE = 2000;
/** Longest side any step may produce before the final scale-down; keeps memory in check. */
export const MAX_WORK_SIDE = 8000;
export const MAX_STEPS = 8;
const MAX_BASE64_BYTES = 4 * 1024 * 1024;

export const ACTIONS = ["crop", "zoom", "resize", "rotate", "flip", "brightness", "contrast", "grayscale", "invert", "sharpen"] as const;
export type ImageAction = (typeof ACTIONS)[number];

export interface ImageStep {
  action: ImageAction;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  scale?: number;
  angle?: number;
  direction?: "horizontal" | "vertical";
  amount?: number;
}

/** The part of photon the tool uses. */
interface Photon {
  PhotonImage: {
    new (pixels: Uint8Array, width: number, height: number): PhotonImg;
    new_from_byteslice(bytes: Uint8Array): PhotonImg;
  };
  SamplingFilter: { Lanczos3: number };
  crop(img: PhotonImg, x1: number, y1: number, x2: number, y2: number): PhotonImg;
  resize(img: PhotonImg, width: number, height: number, filter: number): PhotonImg;
  fliph(img: PhotonImg): void;
  flipv(img: PhotonImg): void;
  adjust_brightness(img: PhotonImg, amount: number): void;
  adjust_contrast(img: PhotonImg, amount: number): void;
  grayscale(img: PhotonImg): void;
  invert(img: PhotonImg): void;
  sharpen(img: PhotonImg): void;
}

interface PhotonImg {
  free(): void;
  get_width(): number;
  get_height(): number;
  get_bytes(): Uint8Array;
  get_bytes_jpeg(quality: number): Uint8Array;
  get_raw_pixels(): Uint8Array;
}

let photon: Photon | undefined;
function loadPhoton(): Photon {
  photon ??= createRequire(import.meta.url)("@silvia-odwyer/photon-node") as Photon;
  return photon;
}

function num(v: unknown, name: string, action: string): number {
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`${action} needs a number for "${name}".`);
  return v;
}

function size(img: PhotonImg): [number, number] {
  return [img.get_width(), img.get_height()];
}

function checkSize(w: number, h: number, action: string): void {
  if (w < 1 || h < 1) throw new Error(`${action} would leave an empty image.`);
  if (Math.max(w, h) > MAX_WORK_SIDE) throw new Error(`${action} would make the image larger than ${MAX_WORK_SIDE}px on a side. Crop to a smaller region first or use a smaller scale.`);
}

/** The region a crop or zoom step names, in whole pixels inside the image. A missing width or height runs to the edge. */
export function region(step: ImageStep, w: number, h: number): { x: number; y: number; width: number; height: number } {
  const action = step.action;
  const x = Math.round(num(step.x ?? 0, "x", action));
  const y = Math.round(num(step.y ?? 0, "y", action));
  if (x < 0 || y < 0 || x >= w || y >= h) throw new Error(`${action}: the corner (${x}, ${y}) is outside the ${w}x${h} image. x and y count pixels from the top left.`);
  const width = Math.round(step.width === undefined ? w - x : num(step.width, "width", action));
  const height = Math.round(step.height === undefined ? h - y : num(step.height, "height", action));
  if (width < 1 || height < 1) throw new Error(`${action}: width and height must be at least 1.`);
  return { x, y, width: Math.min(width, w - x), height: Math.min(height, h - y) };
}

function resized(p: Photon, img: PhotonImg, width: number, height: number): PhotonImg {
  checkSize(width, height, "resize");
  return p.resize(img, width, height, p.SamplingFilter.Lanczos3);
}

function rotate90(p: Photon, img: PhotonImg, quarterTurns: number): PhotonImg {
  const [w, h] = size(img);
  const src = img.get_raw_pixels();
  const turns = ((quarterTurns % 4) + 4) % 4;
  if (turns === 0) return new p.PhotonImage(src, w, h);
  const [nw, nh] = turns === 2 ? [w, h] : [h, w];
  const out = new Uint8Array(nw * nh * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      // Where this pixel lands after turning clockwise.
      const [nx, ny] = turns === 1 ? [h - 1 - y, x] : turns === 2 ? [w - 1 - x, h - 1 - y] : [y, w - 1 - x];
      const from = (y * w + x) * 4;
      const to = (ny * nw + nx) * 4;
      out[to] = src[from]!;
      out[to + 1] = src[from + 1]!;
      out[to + 2] = src[from + 2]!;
      out[to + 3] = src[from + 3]!;
    }
  }
  return new p.PhotonImage(out, nw, nh);
}

/** Runs one step. Returns the new image (the old one is freed) and a short line that says what was done. */
export function applyStep(p: Photon, img: PhotonImg, step: ImageStep): { img: PhotonImg; line: string } {
  const [w, h] = size(img);
  const action = step.action;
  switch (action) {
    case "crop": {
      const r = region(step, w, h);
      const out = p.crop(img, r.x, r.y, r.x + r.width, r.y + r.height);
      img.free();
      return { img: out, line: `crop ${r.x},${r.y} ${r.width}x${r.height}` };
    }
    case "zoom": {
      const r = region(step, w, h);
      const scale = step.scale === undefined ? 2 : num(step.scale, "scale", action);
      if (scale < 1 || scale > 16) throw new Error("zoom: scale must be between 1 and 16.");
      const cropped = r.width === w && r.height === h ? img : p.crop(img, r.x, r.y, r.x + r.width, r.y + r.height);
      const out = resized(p, cropped, Math.max(1, Math.round(r.width * scale)), Math.max(1, Math.round(r.height * scale)));
      if (cropped !== img) cropped.free();
      img.free();
      return { img: out, line: `zoom ${r.x},${r.y} ${r.width}x${r.height} at ${scale}x` };
    }
    case "resize": {
      const targetW = step.width === undefined ? undefined : Math.round(num(step.width, "width", action));
      const targetH = step.height === undefined ? undefined : Math.round(num(step.height, "height", action));
      let nw: number;
      let nh: number;
      if (targetW !== undefined && targetH !== undefined) [nw, nh] = [targetW, targetH];
      else if (targetW !== undefined) [nw, nh] = [targetW, Math.round((h * targetW) / w)];
      else if (targetH !== undefined) [nw, nh] = [Math.round((w * targetH) / h), targetH];
      else if (step.scale !== undefined) {
        const scale = num(step.scale, "scale", action);
        if (scale <= 0) throw new Error("resize: scale must be above 0.");
        [nw, nh] = [Math.round(w * scale), Math.round(h * scale)];
      } else throw new Error("resize needs width, height or scale.");
      nw = Math.max(1, nw);
      nh = Math.max(1, nh);
      const out = resized(p, img, nw, nh);
      img.free();
      return { img: out, line: `resize ${nw}x${nh}` };
    }
    case "rotate": {
      const angle = num(step.angle ?? 90, "angle", action);
      if (angle % 90 !== 0) throw new Error("rotate: angle must be a multiple of 90 (clockwise degrees, negative turns the other way).");
      const out = rotate90(p, img, angle / 90);
      img.free();
      return { img: out, line: `rotate ${angle}` };
    }
    case "flip": {
      if (step.direction !== "horizontal" && step.direction !== "vertical") throw new Error('flip: direction must be "horizontal" or "vertical".');
      if (step.direction === "horizontal") p.fliph(img);
      else p.flipv(img);
      return { img, line: `flip ${step.direction}` };
    }
    case "brightness":
    case "contrast": {
      const amount = Math.round(num(step.amount, "amount", action));
      if (amount < -255 || amount > 255) throw new Error(`${action}: amount must be between -255 and 255.`);
      if (action === "brightness") p.adjust_brightness(img, amount);
      else p.adjust_contrast(img, amount);
      return { img, line: `${action} ${amount}` };
    }
    case "grayscale":
      p.grayscale(img);
      return { img, line: "grayscale" };
    case "invert":
      p.invert(img);
      return { img, line: "invert" };
    case "sharpen":
      p.sharpen(img);
      return { img, line: "sharpen" };
    default:
      throw new Error(`Unknown action "${String(action)}". Use one of: ${ACTIONS.join(", ")}.`);
  }
}

interface Encoded {
  data: string;
  mimeType: string;
  width: number;
  height: number;
  scaledDown: boolean;
}

/** Encodes for the model: scaled down to MAX_SIDE, PNG when it fits (sharp text and edges), else JPEG. */
export function encode(p: Photon, img: PhotonImg): Encoded {
  let [w, h] = size(img);
  let out = img;
  let scaledDown = false;
  if (Math.max(w, h) > MAX_SIDE) {
    const k = MAX_SIDE / Math.max(w, h);
    out = p.resize(img, Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k)), p.SamplingFilter.Lanczos3);
    [w, h] = size(out);
    scaledDown = true;
  }
  try {
    const png = Buffer.from(out.get_bytes()).toString("base64");
    if (png.length <= MAX_BASE64_BYTES) return { data: png, mimeType: "image/png", width: w, height: h, scaledDown };
    for (const quality of [85, 70, 55]) {
      const jpeg = Buffer.from(out.get_bytes_jpeg(quality)).toString("base64");
      if (jpeg.length <= MAX_BASE64_BYTES) return { data: jpeg, mimeType: "image/jpeg", width: w, height: h, scaledDown };
    }
    throw new Error("The result is too large to send even as a compressed picture. Crop or resize it first.");
  } finally {
    if (out !== img) out.free();
  }
}

/** Opens a picture file; the path may be absolute or relative to the working folder. */
export async function openImage(path: string, cwd: string): Promise<{ real: string; bytes: Uint8Array; mimeType: string }> {
  const raw = path.trim().replace(/^@/, "");
  if (!raw) throw new Error("Give the path of a picture file.");
  const real = isAbsolute(raw) ? raw : resolve(cwd, raw);
  let info;
  try {
    info = await stat(real);
  } catch {
    throw new Error(`The file "${raw}" does not exist.`);
  }
  if (!info.isFile()) throw new Error(`"${raw}" is not a file.`);
  if (info.size > MAX_FILE_BYTES) throw new Error(`The picture is ${(info.size / 1048576).toFixed(1)} MB; the limit is ${MAX_FILE_BYTES / 1048576} MB.`);
  const mimeType = await detectSupportedImageMimeTypeFromFile(real);
  if (!mimeType) throw new Error(`"${raw}" is not a supported picture (png, jpg, gif, webp or bmp).`);
  return { real, bytes: await readFile(real), mimeType };
}

const stepSchema = Type.Object({
  action: Type.Union(
    ACTIONS.map((a) => Type.Literal(a)),
    {
      description:
        "crop: keep a region. zoom: crop a region and enlarge it (default 2x) to see detail. resize: new size (keeps the shape when only width or height or scale is given). rotate: turn clockwise by a multiple of 90. flip: mirror. brightness / contrast: adjust by amount. grayscale, invert, sharpen.",
    },
  ),
  x: Type.Optional(Type.Number({ description: "crop/zoom: left edge of the region in pixels (default 0)" })),
  y: Type.Optional(Type.Number({ description: "crop/zoom: top edge of the region in pixels (default 0)" })),
  width: Type.Optional(Type.Number({ description: "crop/zoom: region width in pixels (default: to the right edge). resize: target width" })),
  height: Type.Optional(Type.Number({ description: "crop/zoom: region height in pixels (default: to the bottom edge). resize: target height" })),
  scale: Type.Optional(Type.Number({ description: "zoom: enlargement factor, 1 to 16 (default 2). resize: factor when no width or height is given" })),
  angle: Type.Optional(Type.Number({ description: "rotate: clockwise degrees, a multiple of 90 (default 90)" })),
  direction: Type.Optional(Type.Union([Type.Literal("horizontal"), Type.Literal("vertical")], { description: "flip: mirror left-right (horizontal) or top-bottom (vertical)" })),
  amount: Type.Optional(Type.Number({ description: "brightness/contrast: -255 to 255" })),
});

const schema = Type.Object({
  path: Type.String({ description: "Path of the picture file (png, jpg, gif, webp, bmp), absolute or relative to the working folder" }),
  steps: Type.Optional(
    Type.Array(stepSchema, {
      maxItems: MAX_STEPS,
      description: `Edits applied in order, up to ${MAX_STEPS}; each works on the result of the one before. Leave out to just look at the picture and learn its size.`,
    }),
  ),
});

/** Registers the `image` tool. */
export default function image(ext: ExtensionAPI): void {
  const tool: ToolDefinition<typeof schema, ImageToolDetails> = {
    name: "image",
    label: "image",
    description:
      "Inspect a picture file: get its size and see it, crop a region, zoom into detail, resize, rotate, flip, adjust brightness or contrast, sharpen and more. Steps run in order and the edited picture comes back as an image you can look at. Pixel positions (x, y, width, height) count from the top left of the file as stored, so use the size this tool reports. The file on disk is never changed.",
    promptSnippet: "Look at a picture closely: size, crop, zoom, resize, rotate, flip, adjust",
    promptGuidelines: [
      "When a picture is large, small text or fine detail is hard to read, or you need one part of a screenshot or photo, use the image tool to crop or zoom into that region instead of guessing. Call it with only the path first to learn the picture's size.",
    ],
    parameters: schema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const { real, bytes, mimeType } = await openImage(params.path, ctx.cwd);
      const p = loadPhoton();
      let img: PhotonImg;
      try {
        img = p.PhotonImage.new_from_byteslice(bytes);
      } catch {
        throw new Error(`"${params.path}" could not be decoded as a ${mimeType} picture.`);
      }
      const [originalWidth, originalHeight] = size(img);
      const lines: string[] = [];
      try {
        for (const [i, step] of (params.steps ?? []).entries()) {
          try {
            const done = applyStep(p, img, step as ImageStep);
            img = done.img;
            lines.push(done.line);
          } catch (e) {
            throw new Error(`Step ${i + 1} (${step.action}) failed: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
        const out = encode(p, img);
        const name = basename(real);
        const head = `${name}: ${originalWidth}x${originalHeight} px (${mimeType.replace("image/", "")}, ${Math.max(1, Math.round(bytes.byteLength / 1024))} KB).`;
        const edits = lines.length > 0 ? ` Steps: ${lines.join(" → ")}.` : "";
        const shown = ` Showing ${out.width}x${out.height} px${out.scaledDown ? " (scaled down to fit)" : ""}.`;
        const details: ImageToolDetails = { kind: "image", path: real, originalWidth, originalHeight, width: out.width, height: out.height, steps: lines };
        return {
          content: [
            { type: "text", text: head + edits + shown },
            { type: "image", data: out.data, mimeType: out.mimeType },
          ],
          details,
        };
      } finally {
        img.free();
      }
    },
  };
  ext.registerTool(tool);
}
