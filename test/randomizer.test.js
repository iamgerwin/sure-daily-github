import test from 'node:test';
import assert from 'node:assert/strict';
import randomizer, { ignoredSelectionSettings } from '../src/utils/randomizer.js';
import crypto from 'crypto';

test('randomInt returns min when min == max', () => {
  assert.equal(randomizer.randomInt(5, 5), 5);
});

test('randomInt throws when min > max', () => {
  assert.throws(() => randomizer.randomInt(10, 1), /min cannot be greater than max/);
});

test('getRandomCount defaults to 1 for invalid config', () => {
  assert.equal(randomizer.getRandomCount(null), 1);
  assert.equal(randomizer.getRandomCount({}), 1);
  assert.equal(randomizer.getRandomCount({ min: 2 }), 1);
});

test('getRandomCount respects range via stubbed randomInt', () => {
  const original = randomizer.randomInt.bind(randomizer);
  try {
    // Always pick max
    randomizer.randomInt = () => 7;
    assert.equal(randomizer.getRandomCount({ min: 3, max: 7 }), 7);

    // Always pick min
    randomizer.randomInt = () => 3;
    assert.equal(randomizer.getRandomCount({ min: 3, max: 7 }), 3);
  } finally {
    randomizer.randomInt = original;
  }
});

test('getRandomCountWithTimeVariation disabled returns null', () => {
  assert.equal(randomizer.getRandomCountWithTimeVariation({ enabled: false }), null);
});

test('getRandomCountWithTimeVariation uses base issueCount when TV disabled', () => {
  const original = randomizer.randomInt.bind(randomizer);
  try {
    randomizer.randomInt = () => 25;
    const cfg = {
      enabled: true,
      issueCount: { min: 10, max: 25 },
      timeVariations: { enabled: false }
    };
    assert.equal(randomizer.getRandomCountWithTimeVariation(cfg, 'daily'), 25);
  } finally {
    randomizer.randomInt = original;
  }
});

test('getRandomCountWithTimeVariation honors hourly/daily/weekly ranges', () => {
  const original = randomizer.randomInt.bind(randomizer);
  try {
    randomizer.randomInt = () => 4;
    const cfg = {
      enabled: true,
      timeVariations: {
        enabled: true,
        hourly: { min: 1, max: 4 },
        daily: { min: 2, max: 4 },
        weekly: { min: 3, max: 4 }
      }
    };
    assert.equal(randomizer.getRandomCountWithTimeVariation(cfg, 'hourly'), 4);
    assert.equal(randomizer.getRandomCountWithTimeVariation(cfg, 'daily'), 4);
    assert.equal(randomizer.getRandomCountWithTimeVariation(cfg, 'weekly'), 4);
  } finally {
    randomizer.randomInt = original;
  }
});

test('getRandomCountWithTimeVariation falls back to issueCount when daily range is missing', () => {
  const original = randomizer.randomInt.bind(randomizer);
  try {
    randomizer.randomInt = (min, max) => max;
    const cfg = {
      enabled: true,
      issueCount: { min: 6, max: 9 },
      timeVariations: {
        enabled: true,
        hourly: { min: 1, max: 4 },
        weekly: { min: 3, max: 40 }
      }
    };
    assert.equal(randomizer.getRandomCountWithTimeVariation(cfg, 'daily'), 9);
    assert.equal(randomizer.getRandomCountWithTimeVariation(cfg), 9);
    // A configured daily range still wins over issueCount
    cfg.timeVariations.daily = { min: 2, max: 5 };
    assert.equal(randomizer.getRandomCountWithTimeVariation(cfg, 'daily'), 5);
  } finally {
    randomizer.randomInt = original;
  }
});

test('selectRepositories sequential respects maxPerExecution and order', () => {
  const repos = [
    { id: 'a', enabled: true },
    { id: 'b', enabled: true },
    { id: 'c', enabled: true }
  ];

  const selected = randomizer.selectRepositories(repos, { strategy: 'sequential', maxPerExecution: 2 });
  assert.equal(selected.length, 2);
  assert.deepEqual(selected.map(r => r.id), ['a', 'b']);
});

test('selectRepositories weighted uses weights (stubbed Math.random sequence)', () => {
  const repos = [
    { id: 'A', enabled: true, weight: 50 },
    { id: 'B', enabled: true, weight: 30 },
    { id: 'C', enabled: true, weight: 20 }
  ];

  // Stub Math.random with a sequence
  const seq = [0.0, 0.99];
  let idx = 0;
  const originalRandom = Math.random;
  Math.random = () => seq[idx++ % seq.length];

  try {
    const selected = randomizer.selectRepositories(repos, { strategy: 'weighted', maxPerExecution: 2 });
    assert.equal(selected.length, 2);
    // With the sequence above, first pick should be 'A', second should be 'C'
    assert.equal(selected[0].id, 'A');
    assert.equal(selected[1].id, 'C');
  } finally {
    Math.random = originalRandom;
  }
});

test('weighted selection preserves odds when finite weights would overflow their sum', () => {
  const repos = [
    { id: 'A', enabled: true, weight: 1e308 },
    { id: 'B', enabled: true, weight: 5e307 },
    { id: 'C', enabled: true, weight: 5e307 }
  ];
  const originalRandom = Math.random;
  try {
    for (const [draw, expected] of [[0, 'A'], [0.25, 'A'], [0.6, 'B'], [0.9, 'C']]) {
      Math.random = () => draw;
      const selected = randomizer.selectRepositories(repos, { strategy: 'weighted', maxPerExecution: 1 });
      assert.deepEqual(selected.map(repo => repo.id), [expected], `draw ${draw}`);
    }
  } finally {
    Math.random = originalRandom;
  }
});

test('weighted selection handles subnormal weights and zero draws without selecting an underflowed weight', () => {
  const originalRandom = Math.random;
  try {
    Math.random = () => 0.75;
    const tiny = [
      { id: 'A', enabled: true, weight: Number.MIN_VALUE },
      { id: 'B', enabled: true, weight: Number.MIN_VALUE }
    ];
    assert.deepEqual(randomizer.selectWeightedRepositories(tiny, 1), [tiny[1]]);

    Math.random = () => 0;
    const mixed = [tiny[0], { id: 'large', enabled: true, weight: Number.MAX_VALUE }];
    assert.deepEqual(randomizer.selectWeightedRepositories(mixed, 1), [mixed[1]]);
  } finally {
    Math.random = originalRandom;
  }
});

test('weighted selection rescales the remaining pool after a large weight is removed', () => {
  const repos = [
    { id: 'large', enabled: true, weight: Number.MAX_VALUE },
    { id: 'small', enabled: true, weight: Number.MIN_VALUE },
    { id: 'default', enabled: true }
  ];
  const originalRandom = Math.random;
  Math.random = () => 0.5;
  try {
    const selected = randomizer.selectRepositories(repos, { strategy: 'weighted' });
    assert.deepEqual(selected.map(repo => repo.id), ['large', 'default', 'small']);
    assert.deepEqual(repos.map(repo => repo.id), ['large', 'small', 'default']);
  } finally {
    Math.random = originalRandom;
  }
});

// Seeded mulberry32 generator so the frequency check below can never flake
function withSeededRandom(fn) {
  let seed = 12345;
  const originalRandom = Math.random;
  Math.random = () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  try {
    return fn();
  } finally {
    Math.random = originalRandom;
  }
}

test('selectRepositories weighted selection odds match docs/RANDOMIZATION.md', () => {
  // A weight is the chance of the first pick; with 2 of 3 drawn without
  // replacement the documented selection rates are ~84%, ~68% and ~49%
  const repos = [
    { id: 'high', enabled: true, weight: 50 },
    { id: 'medium', enabled: true, weight: 30 },
    { id: 'low', enabled: true, weight: 20 }
  ];
  const runs = 20000;
  const selected = { high: 0, medium: 0, low: 0 };
  const first = { high: 0, medium: 0, low: 0 };

  withSeededRandom(() => {
    for (let i = 0; i < runs; i++) {
      const picks = randomizer.selectRepositories(repos, { strategy: 'weighted', maxPerExecution: 2 });
      assert.equal(new Set(picks).size, 2);
      first[picks[0].id]++;
      picks.forEach(repo => { selected[repo.id]++; });
    }
  });

  const near = (count, expected) => Math.abs(count / runs - expected) < 0.02;
  assert.ok(near(first.high, 0.5) && near(first.medium, 0.3) && near(first.low, 0.2), JSON.stringify(first));
  assert.ok(near(selected.high, 0.839), JSON.stringify(selected));
  assert.ok(near(selected.medium, 0.675), JSON.stringify(selected));
  assert.ok(near(selected.low, 0.486), JSON.stringify(selected));
});

test('selectRepositories weighted without maxPerExecution selects every repository', () => {
  const repos = [
    { id: 'A', enabled: true, weight: 50 },
    { id: 'B', enabled: true, weight: 30 },
    { id: 'C', enabled: true }
  ];

  withSeededRandom(() => {
    for (let i = 0; i < 50; i++) {
      const selected = randomizer.selectRepositories(repos, { strategy: 'weighted' });
      assert.deepEqual(selected.map(repo => repo.id).sort(), ['A', 'B', 'C']);
    }
  });
});

test('selectRepositories round-robin ignores randomizeOrder', () => {
  const repos = ['a', 'b', 'c', 'd'].map(id => ({ id, enabled: true }));
  let index = 1;
  const cursor = { getRoundRobinIndex: () => index, setRoundRobinIndex: (next) => { index = next; } };

  withSeededRandom(() => {
    const selected = randomizer.selectRepositories(repos, { strategy: 'round-robin', randomizeOrder: true }, cursor);
    assert.deepEqual(selected.map(repo => repo.id), ['b', 'c', 'd', 'a']);
  });
});

test('selectRepositories weighted picks the last repo when rounding leaves a remainder', () => {
  // 0.7 + 2.3 + 0.2 rounds so that subtracting each weight from the top draw stays above zero
  const repos = [
    { id: 'A', enabled: true, weight: 0.7 },
    { id: 'B', enabled: true, weight: 2.3 },
    { id: 'C', enabled: true, weight: 0.2 }
  ];

  const originalRandom = Math.random;
  Math.random = () => 0.9999999999999999;

  try {
    const selected = randomizer.selectRepositories(repos, { strategy: 'weighted', maxPerExecution: 1 });
    assert.deepEqual(selected.map(repo => repo.id), ['C']);
  } finally {
    Math.random = originalRandom;
  }
});

function memoryCursorStore(index = 0) {
  return {
    index,
    getRoundRobinIndex() { return this.index; },
    setRoundRobinIndex(next) { this.index = next; }
  };
}

test('selectRepositories round-robin starts from the stored cursor', () => {
  const repos = ['a', 'b', 'c', 'd'].map(id => ({ id, enabled: true }));
  const store = memoryCursorStore(1);
  const selected = randomizer.selectRepositories(repos, { strategy: 'round-robin', maxPerExecution: 2 }, store);
  assert.deepEqual(selected.map(r => r.id), ['b', 'c']);
  assert.equal(store.index, 3);
});

test('selectRepositories round-robin never selects a repository twice when maxPerExecution exceeds the repositories', () => {
  const repos = ['a', 'b'].map(id => ({ id, enabled: true }));
  const store = memoryCursorStore(1);
  const selected = randomizer.selectRepositories(repos, { strategy: 'round-robin', maxPerExecution: 5 }, store);
  assert.deepEqual(selected.map(r => r.id), ['b', 'a']);
  assert.equal(store.index, 1);
});

test('selectRepositories round-robin advances the cursor across runs', () => {
  const repos = ['a', 'b', 'c'].map(id => ({ id, enabled: true }));
  const store = memoryCursorStore();
  const cfg = { strategy: 'round-robin', maxPerExecution: 2 };

  assert.deepEqual(randomizer.selectRepositories(repos, cfg, store).map(r => r.id), ['a', 'b']);
  assert.equal(store.index, 2);
  assert.deepEqual(randomizer.selectRepositories(repos, cfg, store).map(r => r.id), ['c', 'a']);
  assert.equal(store.index, 1);
  assert.deepEqual(randomizer.selectRepositories(repos, cfg, store).map(r => r.id), ['b', 'c']);
});

test('selectRepositories round-robin dry run previews the pick without moving the cursor', () => {
  const repos = ['a', 'b', 'c'].map(id => ({ id, enabled: true }));
  const store = memoryCursorStore(1);
  const cfg = { strategy: 'round-robin', maxPerExecution: 1 };

  assert.deepEqual(randomizer.selectRepositories(repos, cfg, store, { dryRun: true }).map(r => r.id), ['b']);
  assert.deepEqual(randomizer.selectRepositories(repos, cfg, store, { dryRun: true }).map(r => r.id), ['b']);
  assert.equal(store.index, 1);
  assert.deepEqual(randomizer.selectRepositories(repos, cfg, store).map(r => r.id), ['b']);
  assert.equal(store.index, 2);
});

test('selectRepositories round-robin wraps a stale cursor and skips disabled repos', () => {
  const repos = [
    { id: 'a', enabled: true },
    { id: 'x', enabled: false },
    { id: 'b', enabled: true }
  ];
  const store = memoryCursorStore(7);
  const selected = randomizer.selectRepositories(repos, { strategy: 'round-robin', maxPerExecution: 1 }, store);
  assert.deepEqual(selected.map(r => r.id), ['b']);
  assert.equal(store.index, 0);
});

test('selectRepositories round-robin does not skip a repository when an earlier one drops out', () => {
  const rotation = ['a', 'b', 'c'].map(id => ({ id, enabled: true }));
  const [a, b, c] = rotation;
  const store = memoryCursorStore();
  const cfg = { strategy: 'round-robin', maxPerExecution: 1 };

  assert.deepEqual(randomizer.selectRepositories([a, b, c], cfg, store, { rotation }).map(r => r.id), ['a']);
  // a met its target, so only b and c are candidates; b is next, not c
  assert.deepEqual(randomizer.selectRepositories([b, c], cfg, store, { rotation }).map(r => r.id), ['b']);
  assert.deepEqual(randomizer.selectRepositories([b, c], cfg, store, { rotation }).map(r => r.id), ['c']);
  assert.deepEqual(randomizer.selectRepositories([a, b, c], cfg, store, { rotation }).map(r => r.id), ['a']);
});

test('selectRepositories round-robin passes over a waiting repository and resumes after the pick', () => {
  const rotation = ['a', 'b', 'c', 'd'].map(id => ({ id, enabled: true }));
  const [a, , c, d] = rotation;
  const store = memoryCursorStore(1);
  const cfg = { strategy: 'round-robin', maxPerExecution: 2 };

  // b is waiting, so the picks after the cursor are c and d; the next run starts at a
  assert.deepEqual(randomizer.selectRepositories([a, c, d], cfg, store, { rotation }).map(r => r.id), ['c', 'd']);
  assert.equal(store.index, 0);
});

test('selectRepositories round-robin ignores disabled repositories in the rotation', () => {
  const rotation = [
    { id: 'a', enabled: true },
    { id: 'x', enabled: false },
    { id: 'b', enabled: true }
  ];
  const store = memoryCursorStore(1);
  const selected = randomizer.selectRepositories(rotation, { strategy: 'round-robin', maxPerExecution: 1 }, store, { rotation });
  assert.deepEqual(selected.map(r => r.id), ['b']);
  assert.equal(store.index, 0);
});

test('round-robin falls back to candidate order when the rotation omits an eligible repository', () => {
  const [a, b, c, waiting] = ['a', 'b', 'c', 'waiting'].map(id => ({ id, enabled: true }));
  const candidates = [a, b, c];
  // Neither an empty rotation nor a partial one may silently drop c.
  for (const rotation of [[], [b, waiting, a]]) {
    const store = memoryCursorStore(4);
    const config = { strategy: 'round-robin', maxPerExecution: 2 };
    const options = { rotation };
    const before = [...rotation];

    assert.deepEqual(randomizer.selectRepositories(candidates, config, store, options), [b, c]);
    assert.equal(store.index, 0);
    assert.deepEqual(randomizer.selectRepositories(candidates, config, store, options), [a, b]);
    assert.equal(store.index, 2);
    assert.deepEqual(candidates, [a, b, c]);
    assert.deepEqual(rotation, before);
  }
});

test('round-robin dry runs use fallback order without persisting the cursor', () => {
  const [a, b, c] = ['a', 'b', 'c'].map(id => ({ id, enabled: true }));
  const store = memoryCursorStore(2);
  store.setRoundRobinIndex = () => { throw new Error('dry run must not save the cursor'); };
  const config = { strategy: 'round-robin', maxPerExecution: 2 };
  const options = { rotation: [b, a], dryRun: true };

  assert.deepEqual(randomizer.selectRepositories([a, b, c], config, store, options), [c, a]);
  assert.deepEqual(randomizer.selectRepositories([a, b, c], config, store, options), [c, a]);
  assert.equal(store.index, 2);
});

test('round-robin with no eligible repositories leaves the cursor untouched', () => {
  const store = {
    getRoundRobinIndex() { throw new Error('empty selection must not read the cursor'); },
    setRoundRobinIndex() { throw new Error('empty selection must not save the cursor'); }
  };
  const disabled = { id: 'disabled', enabled: false };
  const config = { strategy: 'round-robin', maxPerExecution: 1 };

  for (const repositories of [undefined, [], [disabled]]) {
    assert.deepEqual(randomizer.selectRepositories(repositories, config, store, { rotation: [disabled] }), []);
  }
});

test('round-robin resumes in an expanded rotation after using the candidate fallback', () => {
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map(id => ({ id, enabled: true }));
  const store = memoryCursorStore(1);
  const config = { strategy: 'round-robin', maxPerExecution: 1 };

  assert.deepEqual(randomizer.selectRepositories([a, b, c], config, store, { rotation: [a, b] }), [b]);
  assert.equal(store.index, 2);
  // Once the rotation covers every candidate, its configured order wins again.
  assert.deepEqual(randomizer.selectRepositories([a, b, c], config, store, { rotation: [c, d, a, b] }), [a]);
  assert.equal(store.index, 3);
  assert.deepEqual(randomizer.selectRepositories([a, b, c], config, store, { rotation: [c, d, a, b] }), [b]);
  assert.equal(store.index, 0);
});

// shuffleArray draws from crypto.randomInt. Always drawing 0 swaps each
// position with the first, which turns [a, b, c, d] into [b, c, d, a].
function withFirstIndexDraws(t) {
  const calls = [];
  t.mock.method(crypto, 'randomInt', (min, max) => {
    calls.push([min, max]);
    return 0;
  });
  return calls;
}

function cursorStoreThatMustNotMove() {
  return {
    getRoundRobinIndex() { throw new Error('random selection must not read the round-robin cursor'); },
    setRoundRobinIndex() { throw new Error('random selection must not move the round-robin cursor'); }
  };
}

test('shuffleArray returns a shuffled copy and leaves the input untouched', (t) => {
  const calls = withFirstIndexDraws(t);
  const input = ['a', 'b', 'c', 'd'];

  assert.deepEqual(randomizer.shuffleArray(input), ['b', 'c', 'd', 'a']);
  assert.deepEqual(input, ['a', 'b', 'c', 'd']);
  // Fisher-Yates: one draw per position from the end, each over [0, i]
  assert.deepEqual(calls, [[0, 4], [0, 3], [0, 2]]);
});

test('selectRepositories random shuffles enabled repos and caps them at maxPerExecution', (t) => {
  withFirstIndexDraws(t);
  const repos = [
    { id: 'a', enabled: true },
    { id: 'x', enabled: false },
    { id: 'b', enabled: true },
    { id: 'c', enabled: true },
    { id: 'd', enabled: true }
  ];

  const selected = randomizer.selectRepositories(repos, { strategy: 'random', maxPerExecution: 2 }, cursorStoreThatMustNotMove());
  assert.deepEqual(selected.map(r => r.id), ['b', 'c']);
  assert.deepEqual(repos.map(r => r.id), ['a', 'x', 'b', 'c', 'd']);
});

test('selectRepositories random without a usable maxPerExecution returns every enabled repo once', (t) => {
  withFirstIndexDraws(t);
  const repos = ['a', 'b', 'c', 'd'].map(id => ({ id, enabled: true }));

  for (const maxPerExecution of [undefined, null, 4, 10]) {
    const selected = randomizer.selectRepositories(repos, { strategy: 'random', maxPerExecution }, cursorStoreThatMustNotMove());
    assert.deepEqual(selected.map(r => r.id), ['b', 'c', 'd', 'a'], `maxPerExecution: ${maxPerExecution}`);
  }
});

test('selectRepositories random gives every repository a turn at the front', () => {
  const repos = ['a', 'b', 'c'].map(id => ({ id, enabled: true }));
  const first = { a: 0, b: 0, c: 0 };

  for (let i = 0; i < 300; i++) {
    const selected = randomizer.selectRepositories(repos, { strategy: 'random', maxPerExecution: 1 }, cursorStoreThatMustNotMove());
    assert.equal(selected.length, 1);
    first[selected[0].id]++;
  }
  // Each is first with probability 1/3; missing one in 300 draws is ~1e-52
  assert.ok(Object.values(first).every(count => count > 0), JSON.stringify(first));
});

test('selectRepositories sequential randomizeOrder shuffles before applying maxPerExecution', (t) => {
  withFirstIndexDraws(t);
  const repos = ['a', 'b', 'c', 'd'].map(id => ({ id, enabled: true }));

  const selected = randomizer.selectRepositories(repos, { strategy: 'sequential', randomizeOrder: true, maxPerExecution: 2 });
  // Truncating first would always pick a and b, only in a different order
  assert.deepEqual(selected.map(r => r.id), ['b', 'c']);
  assert.deepEqual(repos.map(r => r.id), ['a', 'b', 'c', 'd']);
});

test('selectRepositories sequential keeps configured order and draws nothing without randomizeOrder', (t) => {
  const calls = withFirstIndexDraws(t);
  const repos = ['a', 'b', 'c'].map(id => ({ id, enabled: true }));

  const selected = randomizer.selectRepositories(repos, { strategy: 'sequential', randomizeOrder: false });
  assert.deepEqual(selected.map(r => r.id), ['a', 'b', 'c']);
  assert.equal(calls.length, 0);
});

// The random strategy, the sequential shuffle and randomInt draw from
// crypto.randomInt, which cannot be seeded, so these tests check the invariants
// every draw must hold and that, over many draws, every outcome is reachable.
// With 600 draws over at most 6 equally likely outcomes, missing one has a
// probability below 1e-46.
const DRAWS = 600;

test('randomInt stays within the inclusive range and reaches both bounds', () => {
  const seen = new Set();
  for (let i = 0; i < DRAWS; i++) {
    const value = randomizer.randomInt(1, 3);
    assert.ok(Number.isInteger(value) && value >= 1 && value <= 3, `out of range: ${value}`);
    seen.add(value);
  }
  assert.deepEqual([...seen].sort(), [1, 2, 3]);
});

test('shuffleArray returns a permutation without changing its input and reaches every order', () => {
  const input = ['a', 'b', 'c'];
  const orders = new Set();
  for (let i = 0; i < DRAWS; i++) {
    const shuffled = randomizer.shuffleArray(input);
    assert.notEqual(shuffled, input);
    assert.deepEqual([...shuffled].sort(), ['a', 'b', 'c']);
    orders.add(shuffled.join(''));
  }
  assert.deepEqual(input, ['a', 'b', 'c']);
  assert.equal(orders.size, 6);
});

test('selectRepositories random picks maxPerExecution distinct enabled repositories', () => {
  const repos = [
    { id: 'a', enabled: true },
    { id: 'x', enabled: false },
    { id: 'b', enabled: true },
    { id: 'c', enabled: true }
  ];
  const snapshot = repos.map(repo => repo.id);
  const picked = new Set();
  for (let i = 0; i < DRAWS; i++) {
    const selected = randomizer.selectRepositories(repos, { strategy: 'random', maxPerExecution: 2 });
    const ids = selected.map(repo => repo.id);
    assert.equal(ids.length, 2);
    assert.equal(new Set(ids).size, 2, `picked a repository twice: ${ids}`);
    assert.ok(!ids.includes('x'), 'picked a disabled repository');
    ids.forEach(id => picked.add(id));
  }
  assert.deepEqual([...picked].sort(), ['a', 'b', 'c']);
  assert.deepEqual(repos.map(repo => repo.id), snapshot);
});

test('selectRepositories random without a usable cap selects every enabled repository', () => {
  const repos = ['a', 'b', 'c'].map(id => ({ id, enabled: true }));
  const firsts = new Set();
  for (let i = 0; i < DRAWS; i++) {
    for (const maxPerExecution of [undefined, null, 3, 10]) {
      const selected = randomizer.selectRepositories(repos, { strategy: 'random', maxPerExecution });
      assert.deepEqual(selected.map(repo => repo.id).sort(), ['a', 'b', 'c']);
      firsts.add(selected[0].id);
    }
  }
  // Every repository gets to go first, so none always runs ahead of the others
  assert.deepEqual([...firsts].sort(), ['a', 'b', 'c']);
});

test('selectRepositories sequential with randomizeOrder shuffles before applying maxPerExecution', () => {
  const repos = ['a', 'b', 'c'].map(id => ({ id, enabled: true }));
  const picked = new Set();
  for (let i = 0; i < DRAWS; i++) {
    const selected = randomizer.selectRepositories(repos, { strategy: 'sequential', randomizeOrder: true, maxPerExecution: 2 });
    const ids = selected.map(repo => repo.id);
    assert.equal(ids.length, 2);
    assert.equal(new Set(ids).size, 2);
    ids.forEach(id => picked.add(id));
  }
  // Without the shuffle the cap would always keep a and b
  assert.ok(picked.has('c'), 'the last repository was never selected');
  assert.deepEqual(repos.map(repo => repo.id), ['a', 'b', 'c']);
});

test('selectRepositories returns nothing without enabled repositories', () => {
  for (const strategy of ['sequential', 'random', 'weighted', 'round-robin']) {
    const cursor = { getRoundRobinIndex: () => 0, setRoundRobinIndex: () => assert.fail('cursor moved') };
    assert.deepEqual(randomizer.selectRepositories([], { strategy }, cursor), []);
    assert.deepEqual(randomizer.selectRepositories(null, { strategy }, cursor), []);
    assert.deepEqual(randomizer.selectRepositories([{ id: 'x', enabled: false }], { strategy }, cursor), []);
  }
});

test('selectRepositories defaults to sequential order without a selection config', () => {
  const repos = [
    { id: 'a', enabled: true },
    { id: 'x', enabled: false },
    { id: 'b', enabled: true }
  ];
  assert.deepEqual(randomizer.selectRepositories(repos).map(repo => repo.id), ['a', 'b']);
  assert.deepEqual(randomizer.selectRepositories(repos, {}).map(repo => repo.id), ['a', 'b']);
});

const repo = (name, weight = 1) => ({ owner: 'me', repo: name, weight });

test('ignoredSelectionSettings flags randomizeOrder with a strategy that ignores it', () => {
  for (const strategy of ['random', 'weighted', 'round-robin']) {
    const [message] = ignoredSelectionSettings({ strategy, randomizeOrder: true }, [repo('a')]);
    assert.match(message, new RegExp(`randomizeOrder has no effect with the "${strategy}" strategy`));
  }
});

test('ignoredSelectionSettings accepts randomizeOrder with the sequential strategy, explicit or default', () => {
  assert.deepEqual(ignoredSelectionSettings({ strategy: 'sequential', randomizeOrder: true }, [repo('a')]), []);
  assert.deepEqual(ignoredSelectionSettings({ randomizeOrder: true }, [repo('a')]), []);
  assert.deepEqual(ignoredSelectionSettings({ strategy: 'random', randomizeOrder: false }, [repo('a')]), []);
});

test('ignoredSelectionSettings names repositories whose weight the strategy ignores', () => {
  const repos = [repo('a', 50), repo('b'), repo('c', 0.5)];
  assert.deepEqual(ignoredSelectionSettings({ strategy: 'round-robin' }, repos), [
    'repository weight has no effect with the "round-robin" strategy (only "weighted" uses it): me/a, me/c'
  ]);
  // No repositorySelection block means sequential
  assert.equal(ignoredSelectionSettings(undefined, repos).length, 1);
});

test('ignoredSelectionSettings accepts weights with the weighted strategy and default weights anywhere', () => {
  assert.deepEqual(ignoredSelectionSettings({ strategy: 'weighted' }, [repo('a', 50), repo('b', 30)]), []);
  assert.deepEqual(ignoredSelectionSettings({ strategy: 'random' }, [repo('a'), { owner: 'me', repo: 'b' }]), []);
  assert.deepEqual(ignoredSelectionSettings(null, undefined), []);
});
