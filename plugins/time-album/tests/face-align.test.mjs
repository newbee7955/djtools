import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/lib/face-align.ts', import.meta.url))],
  bundle: true, write: false, format: 'iife', globalName: 'align',
})
const ctx = {}
runInNewContext(outputFiles[0].text, ctx)
const align = ctx.align

test('estimateSimilarityTransform recovers exact rotation, scale and translation', () => {
  const angle = 25 * Math.PI / 180
  const scale = 2.4
  const tx = 135, ty = 88
  const ca = scale * Math.cos(angle), sa = scale * Math.sin(angle)
  const dst = align.ARCFACE_REF_LANDMARKS.map(([x, y]) => [ca * x - sa * y + tx, sa * x + ca * y + ty])
  const fit = align.estimateSimilarityTransform(align.ARCFACE_REF_LANDMARKS, dst)
  assert.ok(Math.abs(fit.a - ca) < 1e-6)
  assert.ok(Math.abs(fit.b - sa) < 1e-6)
  assert.ok(Math.abs(fit.tx - tx) < 1e-6)
  assert.ok(Math.abs(fit.ty - ty) < 1e-6)
})

test('l2Normalize produces a unit-length 512d vector and handles zero vector safely', () => {
  const raw = Float32Array.from({ length: 512 }, (_, i) => (i % 7) - 3)
  const unit = align.l2Normalize(raw)
  let normSq = 0
  for (let i = 0; i < unit.length; i++) normSq += unit[i] * unit[i]
  assert.ok(Math.abs(Math.sqrt(normSq) - 1) < 1e-6)
  const zero = align.l2Normalize(new Float32Array(512))
  assert.equal(zero.length, 512)
  assert.ok(zero.every(v => v === 0))
})

test('decodeScrfdOutputs decodes anchor box + 5 keypoints and applies IoU NMS', () => {
  // Stride 32 on 640x640 -> 20x20 grid * 2 anchors = 800
  const scores = new Float32Array(800)
  const bboxes = new Float32Array(800 * 4)
  const kps = new Float32Array(800 * 10)
  // Put two overlapping detections at cell (10, 8) => cx=320, cy=256 (indices (8*20+10)*2 = 340 and 341)
  const idx0 = (8 * 20 + 10) * 2
  const idx1 = idx0 + 1
  scores[idx0] = 0.92
  bboxes.set([2, 2, 2, 2], idx0 * 4) // 64px each side -> [256, 192, 384, 320]
  kps.set([-0.5, -0.5, 0.5, -0.5, 0, 0, -0.4, 0.5, 0.4, 0.5], idx0 * 10)
  scores[idx1] = 0.75
  bboxes.set([2.1, 2.0, 1.9, 2.0], idx1 * 4) // heavily overlapping, lower score -> must be suppressed by NMS
  kps.set([-0.5, -0.5, 0.5, -0.5, 0, 0, -0.4, 0.5, 0.4, 0.5], idx1 * 10)

  const out = align.decodeScrfdOutputs(
    {
      s32: { dims: [800, 1], data: scores },
      b32: { dims: [800, 4], data: bboxes },
      k32: { dims: [800, 10], data: kps },
    },
    640, 0.5, 1280, 1280, 0.45, 0.4
  )
  assert.equal(out.length, 1, 'NMS must suppress overlapping lower-score anchor')
  assert.ok(Math.abs(out[0].score - 0.92) < 1e-6)
  // detScale=0.5 => source coordinates are 2x detector coordinates
  assert.deepEqual(JSON.parse(JSON.stringify(out[0].box)), { x: 512, y: 384, width: 256, height: 256 })
  assert.deepEqual(Array.from(out[0].landmarks[2]), [640, 512])
})
