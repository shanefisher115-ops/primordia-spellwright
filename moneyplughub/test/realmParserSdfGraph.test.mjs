import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { RealmParser } from '../dist/pipelines/text-to-realm/RealmParser.js';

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
