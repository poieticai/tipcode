import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { before, test } from "node:test";

import { applyStep, encode, MAX_SIDE, openImage, region, type ImageStep } from "../src/extensions/image.ts";
import { ensureBrand, FREE_MODEL, json, mockApi, RpcProc, sse, tempDir, textReply, toolReply, type Handler } from "./helpers.ts";

before(() => {
  ensureBrand();
});

const photon = createRequire(import.meta.url)("@silvia-odwyer/photon-node");

/** A picture whose pixel (x, y) is [x, y, 0, 255], so every step's result can be read back exactly. */
function gradient(w: number, h: number): any {
  const px = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) px.set([x, y, 0, 255], (y * w + x) * 4);
  }
  return new photon.PhotonImage(px, w, h);
}

function pixel(img: any, x: number, y: number): number[] {
  const w = img.get_width();
  return [...img.get_raw_pixels().slice((y * w + x) * 4, (y * w + x) * 4 + 4)];
}

function step(s: ImageStep): ImageStep {
  return s;
}

test("crop keeps the named region; a missing width or height runs to the edge and a too-large one is clamped", () => {
  const { img } = applyStep(photon, gradient(20, 10), step({ action: "crop", x: 5, y: 2, width: 4, height: 3 }));
  assert.deepEqual([img.get_width(), img.get_height()], [4, 3]);
  assert.deepEqual(pixel(img, 0, 0), [5, 2, 0, 255]);
  assert.deepEqual(pixel(img, 3, 2), [8, 4, 0, 255]);
  const edge = applyStep(photon, gradient(20, 10), step({ action: "crop", x: 15, y: 8 }));
  assert.deepEqual([edge.img.get_width(), edge.img.get_height()], [5, 2]);
  const clamped = applyStep(photon, gradient(20, 10), step({ action: "crop", x: 10, y: 5, width: 999, height: 999 }));
  assert.deepEqual([clamped.img.get_width(), clamped.img.get_height()], [10, 5]);
  assert.match(clamped.line, /crop 10,5 10x5/);
});

test("crop and zoom refuse a corner outside the picture and an empty region", () => {
  assert.throws(() => region(step({ action: "crop", x: 20, y: 0 }), 20, 10), /outside the 20x10 image/);
  assert.throws(() => region(step({ action: "crop", x: -1, y: 0 }), 20, 10), /outside/);
  assert.throws(() => region(step({ action: "crop", width: 0, height: 5 }), 20, 10), /at least 1/);
  assert.throws(() => region(step({ action: "crop", x: Number.NaN }), 20, 10), /number/);
});

test("zoom crops the region and enlarges it (2x by default)", () => {
  const a = applyStep(photon, gradient(20, 10), step({ action: "zoom", x: 4, y: 2, width: 6, height: 4 }));
  assert.deepEqual([a.img.get_width(), a.img.get_height()], [12, 8]);
  const b = applyStep(photon, gradient(20, 10), step({ action: "zoom", x: 4, y: 2, width: 6, height: 4, scale: 4 }));
  assert.deepEqual([b.img.get_width(), b.img.get_height()], [24, 16]);
  const whole = applyStep(photon, gradient(20, 10), step({ action: "zoom", scale: 3 }));
  assert.deepEqual([whole.img.get_width(), whole.img.get_height()], [60, 30]);
  assert.throws(() => applyStep(photon, gradient(20, 10), step({ action: "zoom", scale: 17 })), /between 1 and 16/);
  assert.throws(() => applyStep(photon, gradient(2000, 2000), step({ action: "zoom", scale: 16 })), /larger than 8000px/);
});

test("resize keeps the shape from one side, a factor, or takes both sides", () => {
  const dims = (s: ImageStep): number[] => {
    const { img } = applyStep(photon, gradient(20, 10), s);
    return [img.get_width(), img.get_height()];
  };
  assert.deepEqual(dims({ action: "resize", width: 10 }), [10, 5]);
  assert.deepEqual(dims({ action: "resize", height: 20 }), [40, 20]);
  assert.deepEqual(dims({ action: "resize", scale: 0.5 }), [10, 5]);
  assert.deepEqual(dims({ action: "resize", width: 7, height: 3 }), [7, 3]);
  assert.throws(() => applyStep(photon, gradient(20, 10), step({ action: "resize" })), /needs width, height or scale/);
});

test("rotate turns clockwise in quarter turns and rejects other angles", () => {
  const cw = applyStep(photon, gradient(4, 2), step({ action: "rotate", angle: 90 })).img;
  assert.deepEqual([cw.get_width(), cw.get_height()], [2, 4]);
  // The top-left pixel ends up at the top-right; the top-right pixel at the bottom-right.
  assert.deepEqual(pixel(cw, 1, 0), [0, 0, 0, 255]);
  assert.deepEqual(pixel(cw, 1, 3), [3, 0, 0, 255]);
  const half = applyStep(photon, gradient(4, 2), step({ action: "rotate", angle: 180 })).img;
  assert.deepEqual([half.get_width(), half.get_height()], [4, 2]);
  assert.deepEqual(pixel(half, 0, 0), [3, 1, 0, 255]);
  const ccw = applyStep(photon, gradient(4, 2), step({ action: "rotate", angle: -90 })).img;
  assert.deepEqual(pixel(ccw, 0, 3), [0, 0, 0, 255]);
  assert.deepEqual(pixel(ccw, 0, 0), [3, 0, 0, 255]);
  const same = applyStep(photon, gradient(4, 2), step({ action: "rotate", angle: 360 })).img;
  assert.deepEqual(pixel(same, 3, 1), [3, 1, 0, 255]);
  assert.throws(() => applyStep(photon, gradient(4, 2), step({ action: "rotate", angle: 45 })), /multiple of 90/);
});

test("flip, adjust and filter steps change pixels in place", () => {
  const h = applyStep(photon, gradient(4, 2), step({ action: "flip", direction: "horizontal" })).img;
  assert.deepEqual(pixel(h, 0, 0), [3, 0, 0, 255]);
  const v = applyStep(photon, gradient(4, 2), step({ action: "flip", direction: "vertical" })).img;
  assert.deepEqual(pixel(v, 0, 0), [0, 1, 0, 255]);
  assert.throws(() => applyStep(photon, gradient(4, 2), step({ action: "flip" })), /horizontal/);
  const inv = applyStep(photon, gradient(4, 2), step({ action: "invert" })).img;
  assert.deepEqual(pixel(inv, 1, 1), [254, 254, 255, 255]);
  const bright = applyStep(photon, gradient(4, 2), step({ action: "brightness", amount: 10 })).img;
  assert.deepEqual(pixel(bright, 0, 0), [10, 10, 10, 255]);
  assert.throws(() => applyStep(photon, gradient(4, 2), step({ action: "contrast", amount: 300 })), /between -255 and 255/);
  assert.throws(() => applyStep(photon, gradient(4, 2), step({ action: "contrast" })), /number/);
  applyStep(photon, gradient(4, 2), step({ action: "grayscale" }));
  applyStep(photon, gradient(4, 2), step({ action: "sharpen" }));
  assert.throws(() => applyStep(photon, gradient(4, 2), step({ action: "melt" as never })), /Unknown action/);
});

test("encode returns a PNG, and scales a large result down to the size limit", () => {
  const small = encode(photon, gradient(30, 20));
  assert.equal(small.mimeType, "image/png");
  assert.deepEqual([small.width, small.height, small.scaledDown], [30, 20, false]);
  assert.ok(Buffer.from(small.data, "base64").subarray(1, 4).toString() === "PNG");
  const big = encode(photon, gradient(MAX_SIDE + 500, 100));
  assert.equal(big.scaledDown, true);
  assert.equal(big.width, MAX_SIDE);
  assert.equal(big.height, Math.round((100 * MAX_SIDE) / (MAX_SIDE + 500)));
});

test("openImage finds files by relative or absolute path and refuses everything else", async () => {
  const dir = tempDir("image");
  mkdirSync(join(dir, "sub"));
  const png = Buffer.from(gradient(6, 4).get_bytes());
  writeFileSync(join(dir, "sub", "a.png"), png);
  writeFileSync(join(dir, "notes.txt"), "hello");
  assert.equal((await openImage("sub/a.png", dir)).mimeType, "image/png");
  assert.equal((await openImage(join(dir, "sub", "a.png"), "/")).mimeType, "image/png");
  assert.equal((await openImage("@sub/a.png", dir)).mimeType, "image/png");
  await assert.rejects(() => openImage("notes.txt", dir), /not a supported picture/);
  await assert.rejects(() => openImage("missing.png", dir), /does not exist/);
  await assert.rejects(() => openImage("sub", dir), /not a file/);
  await assert.rejects(() => openImage("  ", dir), /Give the path/);
});

function gateway(script: unknown[][]): Handler {
  let n = 0;
  return (req, res) => {
    if (req.url === "/v1/models") return json(res, 200, { object: "list", data: [FREE_MODEL] });
    if (req.url === "/v1/chat/completions") return sse(res, script[Math.min(n++, script.length - 1)] ?? textReply("(no script)"));
    json(res, 404, {});
  };
}

test("rpc: the image tool returns the edited picture as an image block, never touches the file, and reports bad steps as errors", async () => {
  const dir = tempDir("image-rpc");
  mkdirSync(join(dir, "agent"), { recursive: true });
  writeFileSync(join(dir, "agent", "auth.json"), JSON.stringify({ tipcode: { type: "oauth", access: "tc_live_test_key", refresh: "tc_live_test_key", expires: Date.now() + 1e12 } }));
  const png = Buffer.from(gradient(120, 80).get_bytes());
  writeFileSync(join(dir, "shot.png"), png);
  const api = await mockApi(
    gateway([
      toolReply("image", { path: "shot.png" }, "call_i1"),
      toolReply("image", { path: "shot.png", steps: [{ action: "crop", x: 10, y: 10, width: 40, height: 20 }, { action: "zoom", scale: 3 }] }, "call_i2"),
      toolReply("image", { path: "shot.png", steps: [{ action: "crop", x: 500, y: 0 }] }, "call_i3"),
      textReply("Done."),
    ]),
  );
  const rpc = new RpcProc(["--model", "tipcode/free"], { api: api.url, agentDir: join(dir, "agent"), cwd: dir });
  try {
    await rpc.call({ type: "prompt", message: "look at shot.png" });
    await rpc.waitFor((r) => r.type === "agent_settled", 40_000);
    const ends = rpc.records.filter((r) => r.type === "tool_execution_end" && r.toolName === "image");
    assert.equal(ends.length, 3);

    const [view, zoom, bad] = ends;
    assert.equal(view?.isError, false);
    assert.match(view?.result?.content?.[0]?.text, /shot\.png: 120x80 px/);
    assert.equal(view?.result?.content?.[1]?.type, "image");
    assert.equal(view?.result?.content?.[1]?.mimeType, "image/png");
    assert.deepEqual([view?.result?.details?.width, view?.result?.details?.height], [120, 80]);

    assert.equal(zoom?.isError, false);
    assert.deepEqual([zoom?.result?.details?.originalWidth, zoom?.result?.details?.width, zoom?.result?.details?.height], [120, 120, 60]);
    assert.deepEqual(zoom?.result?.details?.steps, ["crop 10,10 40x20", "zoom 0,0 40x20 at 3x"]);
    assert.equal(zoom?.result?.details?.kind, "image");

    assert.equal(bad?.isError, true);
    assert.match(bad?.result?.content?.[0]?.text, /Step 1 \(crop\) failed.*outside the 120x80 image/);
    assert.ok(readFileSync(join(dir, "shot.png")).equals(png));
  } finally {
    await rpc.stop();
    await api.close();
  }
});
