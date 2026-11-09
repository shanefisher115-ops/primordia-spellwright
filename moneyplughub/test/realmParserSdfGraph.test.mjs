import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RealmParser } from '../dist/pipelines/text-to-realm/RealmParser.js';

// The emitter tags each layer's statement with "} // <layer name>".
const emittedLayer = (glsl, name) => glsl.includes(`} // ${name}\n`);
const count = (glsl, re) => (glsl.match(re) || []).length;

// glslangValidator from $GLSLANG_VALIDATOR or PATH; GLSL compile checks skip without it.
function findGlslang() {
  for (const cmd of [process.env.GLSLANG_VALIDATOR, 'glslangValidator'].filter(Boolean)) {
    const r = spawnSync(cmd, ['--version'], { encoding: 'utf8' });
    if (r.status === 0) return cmd;
  }
  return null;
}
const GLSLANG = findGlslang();

// Compile evaluateWorld inside a minimal GLSL ES 3.00 fragment shader (what WebGL2 runs).
function compileGlsl(glsl) {
  const dir = mkdtempSync(join(tmpdir(), 'sdfgraph-'));
  try {
    const file = join(dir, 'world.frag');
    writeFileSync(file, `#version 300 es\nprecision highp float;\n${glsl}\nout vec4 o;\nvoid main(){ vec2 r = evaluateWorld(vec3(gl_FragCoord.xy, 1.0)); o = vec4(r, 0.0, 1.0); }\n`);
    return spawnSync(GLSLANG, [file], { encoding: 'utf8' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const KITCHEN_SINK = {
  prompt: 'colossal ruined castle fortress among volcanic mountains with caves, crystal shards, a lake and a void portal',
  theme: 'volcanic',
  density: 0.8,
};

describe('RealmParser — SDF Graph World Compiler Integration', () => {
  const parser = new RealmParser();

  it('populates manifest.sdfGraph with valid layers and GLSL shader', () => {
    const manifest = parser.parse({
      prompt: 'a tranquil forest with rolling hills',
      theme: 'verdant',
      density: 0.5,
    });

    assert.ok(manifest.sdfGraph, 'manifest should have sdfGraph');
    assert.ok(Array.isArray(manifest.sdfGraph.layers), 'sdfGraph.layers should be an array');
    assert.ok(manifest.sdfGraph.layers.length > 0, 'sdfGraph should have at least 1 layer');
    assert.equal(manifest.sdfGraph.layers[0].node.op, 'terrain', 'first layer must be terrain');
    assert.ok(typeof manifest.sdfGraph.shaderGlsl === 'string', 'shaderGlsl should be a string');
    assert.match(manifest.sdfGraph.shaderGlsl, /evaluateWorld/, 'GLSL must declare evaluateWorld');
    assert.match(manifest.sdfGraph.shaderGlsl, /smin/, 'GLSL must declare smin');
  });

  it('compiles castle prompt into constructive solid geometry (towers, walls, gate arch)', () => {
    const manifest = parser.parse({
      prompt: 'a colossal castle fortress on a high hill',
      theme: 'dark-fantasy',
      density: 0.7,
    });

    const ops = manifest.sdfGraph.layers.map((l) => l.node.op);
    assert.ok(ops.includes('tower'), 'should include tower layers');
    assert.ok(ops.includes('wall'), 'should include wall layers');
    assert.ok(ops.includes('gate'), 'should include gate layer');

    const gate = manifest.sdfGraph.layers.find((l) => l.node.op === 'gate');
    assert.equal(gate.operation, 'subtract', 'gate should carve archway via subtraction');

    assert.match(manifest.sdfGraph.shaderGlsl, /sdCylinder/, 'shader should include sdCylinder for towers');
  });

  it('compiles cave prompt into gyroid subterranean subtractive layer', () => {
    const manifest = parser.parse({
      prompt: 'deep subterranean caves and dark caverns',
      theme: 'dark-fantasy',
      density: 0.6,
    });

    const ops = manifest.sdfGraph.layers.map((l) => l.node.op);
    assert.ok(ops.includes('cave'), 'should include cave layer');

    const cave = manifest.sdfGraph.layers.find((l) => l.node.op === 'cave');
    assert.ok(cave, 'should have cave layer');
    assert.match(manifest.sdfGraph.shaderGlsl, /sdGyroid/, 'shader should include sdGyroid for caves');
  });

  it('compiles ruins into void sphere blast craters', () => {
    const manifest = parser.parse({
      prompt: 'ancient castle ruins fallen to decay',
      theme: 'dark-fantasy',
      density: 0.6,
    });

    const ops = manifest.sdfGraph.layers.map((l) => l.node.op);
    assert.ok(ops.includes('void_sphere'), 'should include void_sphere decay layers');

    const craters = manifest.sdfGraph.layers.filter((l) => l.node.op === 'void_sphere');
    assert.ok(craters.every((c) => c.operation === 'subtract'), 'all craters must subtract');
  });

  it('is 100% deterministic — same input yields identical SDF Graph', () => {
    const request = {
      prompt: 'volcanic mountain fortress with crystal spires and caves',
      theme: 'volcanic',
      density: 0.8,
      extentCm: 25000,
      seedSalt: 'custom-seed-salt-123',
    };

    const runA = parser.parse(request);
    const runB = parser.parse(request);

    assert.equal(runA.sdfGraph.seed, runB.sdfGraph.seed, 'seeds must be equal');
    assert.deepEqual(runA.sdfGraph.layers, runB.sdfGraph.layers, 'layers must be deep-equal');
    assert.equal(runA.sdfGraph.shaderGlsl, runB.sdfGraph.shaderGlsl, 'GLSL shaders must match exactly');
  });

  it('emits GLSL for every compiled layer', () => {
    for (const request of [KITCHEN_SINK, { prompt: 'a field of towers and monoliths', theme: 'sci-fi', density: 0.6 }]) {
      const { layers, shaderGlsl } = parser.parse(request).sdfGraph;
      assert.doesNotMatch(shaderGlsl, /has no GLSL emitter/, 'no layer may be skipped');
      for (const layer of layers) assert.ok(emittedLayer(shaderGlsl, layer.name), `layer ${layer.name} (${layer.node.op}) missing from GLSL`);
    }
  });

  it('builds castle walls, gate and mountains in the shader, not just the layer list', () => {
    const { layers, shaderGlsl } = parser.parse({
      prompt: 'a colossal castle fortress among mountains',
      theme: 'dark-fantasy',
      density: 0.7,
    }).sdfGraph;
    const ops = layers.map((l) => l.node.op);
    const walls = ops.filter((o) => o === 'wall').length;
    const mountains = ops.filter((o) => o === 'mountain').length;
    assert.ok(walls === 4 && mountains > 0);

    assert.equal(count(shaderGlsl, /float nd = sdOrientedBox\(/g), walls, 'one oriented box per curtain wall');
    assert.equal(count(shaderGlsl, /float nd = sdUplift\(/g), mountains, 'one uplift per mountain');
    assert.match(shaderGlsl, /float nd = sdArch\([^;]*\);[^}]*d = smax\(d, -nd, [\d.]+\); \} \/\/ castle_gate\n/, 'gate carves an arch');
    // Seeds are folded into a small offset; a raw 9-digit seed would swamp float32 noise input.
    // The whole castle stands on one ground anchor (terrain height at its centre).
    assert.equal(count(shaderGlsl, /float ground\d+ = terrainHeight\(/g), 1, 'one shared castle anchor');
    for (const layer of layers.filter((l) => l.name.startsWith('castle_'))) {
      const line = shaderGlsl.split('\n').find((l) => l.endsWith(`} // ${layer.name}`));
      assert.match(line, /vec3\(-?[\d.]+,ground0\+/, `${layer.name} should sit on the ground anchor`);
    }

    const uplifts = [...shaderGlsl.matchAll(/sdUplift\(p, groundY, vec2\([^)]*\), ([^,]+), ([^,]+), ([^,]+), ([^)]+)\)/g)];
    assert.equal(uplifts.length, mountains);
    for (const [, , , seedArg] of uplifts) {
      assert.ok(Math.abs(Number(seedArg)) < 1000, `uplift noise seed ${seedArg} must stay small`);
    }
  });

  it('honours each layer operation when folding layers together', () => {
    const { layers, shaderGlsl } = parser.parse(KITCHEN_SINK).sdfGraph;
    const cave = layers.find((l) => l.node.op === 'cave');
    assert.equal(cave.operation, 'subtract', 'caves carve the terrain');
    for (const layer of layers) {
      const line = shaderGlsl.split('\n').find((l) => l.endsWith(`} // ${layer.name}`));
      const expected = { union: /d = smin\(d, nd, /, subtract: /d = smax\(d, -nd, /, intersect: /d = smax\(d, nd, /, replace: /d = nd;/ }[layer.operation];
      assert.match(line, expected, `${layer.name} should ${layer.operation}`);
    }
  });

  it('emits solid cylinders and bounded repeat fields', () => {
    const { shaderGlsl } = parser.parse({ prompt: 'a field of towers and monoliths', theme: 'sci-fi', density: 0.6 }).sdfGraph;
    // A solid cylinder subtracts r from the radial distance; abs(length - r) would be a hollow shell.
    assert.match(shaderGlsl, /float sdCylinder\(vec3 p,float r,float h\)\{vec2 d=abs\(vec2\(length\(p\.xz\),p\.y\)\)-vec2\(r,h\);/);
    assert.doesNotMatch(shaderGlsl, /return 9999\.0/, 'empty cells must return a distance bound, not a huge constant');
  });

  it('compiles as GLSL ES 3.00', { skip: GLSLANG ? false : 'glslangValidator not found (set GLSLANG_VALIDATOR)' }, () => {
    const prompts = [
      KITCHEN_SINK,
      { prompt: 'a tranquil forest with rolling hills', theme: 'verdant', density: 0.5 },
      { prompt: 'a field of towers and monoliths', theme: 'sci-fi', density: 0.6 },
    ];
    for (const request of prompts) {
      const result = compileGlsl(parser.parse(request).sdfGraph.shaderGlsl);
      assert.equal(result.status, 0, `"${request.prompt}" failed to compile:\n${result.stdout}${result.stderr}`);
    }
  });

  it('preserves legacy sdfWorld field for backward compatibility', () => {
    const manifest = parser.parse({
      prompt: 'mystic hills',
      theme: 'verdant',
      density: 0.4,
    });

    assert.ok(manifest.sdfWorld, 'legacy sdfWorld must still be populated');
    assert.equal(typeof manifest.sdfWorld.seed, 'number');
    assert.equal(typeof manifest.sdfWorld.heightScaleCm, 'number');
    assert.match(manifest.sdfWorld.shaderGlsl, /evaluateWorld/);
  });
});
