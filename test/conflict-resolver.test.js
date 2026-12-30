import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseConflicts,
  renderResolution,
  hasConflictMarkers,
  pickNewer,
  locateBlock,
  splitLines,
  isTestFile,
  countTests,
  additionsBySlot,
  unionHunk,
  ManualReviewError
} from '../src/core/conflict-resolver.js';

const diff3 = [
  'top\n',
  '<<<<<<< HEAD\n',
  'ours 1\n',
  '||||||| merged common ancestors\n',
  'base 1\n',
  '=======\n',
  'theirs 1\n',
  '>>>>>>> origin/master\n',
  'middle\n',
  '<<<<<<< HEAD\n',
  'ours 2\n',
  '||||||| base\n',
  'base 2\n',
  '=======\n',
  '>>>>>>> origin/master\n',
  'bottom\n'
].join('');

test('parseConflicts splits diff3 output into text and conflict segments', () => {
  const segments = parseConflicts(diff3);
  assert.deepEqual(segments.map(s => s.type), ['text', 'conflict', 'text', 'conflict', 'text']);
  assert.deepEqual(segments[1], { type: 'conflict', ours: ['ours 1\n'], base: ['base 1\n'], theirs: ['theirs 1\n'] });
  // An empty side means that side deleted the lines
  assert.deepEqual(segments[3].theirs, []);
  assert.deepEqual(segments[3].ours, ['ours 2\n']);
});

test('parseConflicts accepts merge-style conflicts without a base section', () => {
  const segments = parseConflicts('<<<<<<< HEAD\na\n=======\nb\n>>>>>>> x\n');
  assert.deepEqual(segments, [{ type: 'conflict', ours: ['a\n'], base: [], theirs: ['b\n'] }]);
});

test('parseConflicts treats a "=======" line outside a conflict as text', () => {
  const segments = parseConflicts('Title\n=======\n');
  assert.deepEqual(segments, [{ type: 'text', lines: ['Title\n', '=======\n'] }]);
});

test('parseConflicts rejects nested and unterminated markers', () => {
  assert.throws(
    () => parseConflicts('<<<<<<< HEAD\n<<<<<<< HEAD\n=======\n>>>>>>> x\n'),
    (error) => error instanceof ManualReviewError && /nested/.test(error.message)
  );
  assert.throws(
    () => parseConflicts('<<<<<<< HEAD\na\n=======\nb\n'),
    (error) => error instanceof ManualReviewError && /unterminated/.test(error.message)
  );
});

test('renderResolution keeps the chosen side per hunk', () => {
  const segments = parseConflicts(diff3);
  assert.equal(renderResolution(segments, ['theirs', 'ours']), 'top\ntheirs 1\nmiddle\nours 2\nbottom\n');
  assert.equal(renderResolution(segments, ['ours', 'theirs']), 'top\nours 1\nmiddle\nbottom\n');
});

test('pickNewer picks the later timestamp and returns null on a tie', () => {
  assert.equal(pickNewer(200, 100), 'ours');
  assert.equal(pickNewer(100, 200), 'theirs');
  assert.equal(pickNewer(100, 100), null);
});

test('hasConflictMarkers flags leftover markers only at line start', () => {
  assert.equal(hasConflictMarkers('a\n<<<<<<< HEAD\n'), true);
  assert.equal(hasConflictMarkers('a\n=======\nb'), true);
  assert.equal(hasConflictMarkers('a\n>>>>>>> origin/master\n'), true);
  assert.equal(hasConflictMarkers('const s = "<<<<<<< HEAD";\n'), false);
  assert.equal(hasConflictMarkers('========\n'), false);
});

test('locateBlock uses surrounding text to place a repeated hunk', () => {
  const file = splitLines('a\n}\nb\n}\nc\n}\n');
  assert.equal(locateBlock(file, ['}\n']), -1);
  assert.equal(locateBlock(file, ['}\n'], { before: ['b\n'] }), 3);
  assert.equal(locateBlock(file, ['}\n'], { after: ['c\n'] }), 3);
  assert.equal(locateBlock(file, ['}\n'], { from: 4 }), 5);
});

test('locateBlock tolerates a missing newline at end of file', () => {
  const file = splitLines('a\nlast');
  assert.equal(locateBlock(file, ['last\n']), 1);
});

test('isTestFile matches test directories and .test/.spec files', () => {
  for (const file of ['test/a.js', 'test/unit/b.txt', 'tests/a.js', 'tests/unit/test_b.py', '__tests__/c.js',
    'src/x.test.js', 'lib/deep/y.spec.js', 'z.test.js']) {
    assert.equal(isTestFile(file), true, file);
  }
  // Jest's default testMatch finds __tests__ directories anywhere in the tree
  for (const file of ['src/__tests__/c.js', 'packages/ui/src/components/__tests__/button.js']) {
    assert.equal(isTestFile(file), true, file);
  }
  for (const file of ['src/test.js', 'src/test/a.js', 'src/tests/a.js', 'tests.js', 'testsuite/a.js', 'src/a.js',
    'testing/a.js', 'src/__tests__.js', 'src/my__tests__/a.js', 'src/__tests__']) {
    assert.equal(isTestFile(file), false, file);
  }
});

test('isTestFile matches the .test/.spec extensions Jest and Vitest find by default', () => {
  for (const ext of ['js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx']) {
    for (const file of [`src/a.test.${ext}`, `lib/deep/b.spec.${ext}`, `c.test.${ext}`]) {
      assert.equal(isTestFile(file), true, file);
    }
  }
  for (const file of ['src/a.ts', 'src/test.ts', 'src/a.test.d.ts.map', 'src/a.test.json', 'src/a.test.tsx.snap',
    'src/a.test.py', 'src/a.tests.ts', 'src/atest.ts', 'src/a.spec.md', 'src/a.test.ts.orig', 'src/a.test.d.mts.bak']) {
    assert.equal(isTestFile(file), false, file);
  }
});

test('isTestFile matches Go _test.go files at any depth', () => {
  for (const file of ['a_test.go', 'pkg/server/handler_test.go', 'internal/deep/x/y_test.go']) {
    assert.equal(isTestFile(file), true, file);
  }
  for (const file of ['main.go', 'pkg/test.go', 'pkg/testdata/a.go', 'pkg/a_test.go.orig', 'pkg/a_tests.go', 'pkg/atest.go']) {
    assert.equal(isTestFile(file), false, file);
  }
});

test('isTestFile matches the _test files Deno finds by default', () => {
  for (const ext of ['ts', 'tsx', 'mts', 'js', 'mjs', 'jsx']) {
    for (const file of [`a_test.${ext}`, `src/server/handler_test.${ext}`]) {
      assert.equal(isTestFile(file), true, file);
    }
  }
  for (const file of ['src/a_test.d.ts.map', 'src/a_test.json', 'src/a_tests.ts', 'src/atest.ts', 'src/a_test.ts.orig',
    'src/a_test.cts', 'src/a_test.md', 'src/test.ts']) {
    assert.equal(isTestFile(file), false, file);
  }
});

test('countTests counts Deno.test registrations, including .only and .ignore', () => {
  const text = [
    "import { assertEquals } from 'jsr:@std/assert';",
    "Deno.test('plain', () => {});",
    'Deno.test({ name: "object form", fn() {} });',
    "Deno.test.only('focused', () => {});",
    "Deno.test.ignore('skipped', () => {});",
    "Deno.test('with steps', async (t) => {",
    "  await t.step('a step', () => {});",
    '});',
    ''
  ].join('\n');
  assert.equal(countTests(text, 'src/server/handler_test.ts'), 5);
  // t.step subtests are not counted; dropping the ignored test lowers the count
  assert.equal(countTests(text.replace("Deno.test.ignore('skipped', () => {});\n", ''), 'handler_test.ts'), 4);
});

test('countTests counts Go test, benchmark, fuzz and example functions in a _test.go file', () => {
  const text = [
    'package server\n',
    '\n',
    'func TestHandler(t *testing.T) {\n',
    '\tt.Run("sub", func(t *testing.T) {})\n',
    '}\n',
    'func BenchmarkHandler(b *testing.B) {}\n',
    'func FuzzParse(f *testing.F) {}\n',
    'func Example() {}\n',
    'func ExampleHandler_ServeHTTP() {}\n',
    'func (s *HandlerSuite) TestRoutes() {}\n',
    'func helper(t *testing.T) {}\n',
    '// func TestCommented(t *testing.T) {}\n',
    '\tfunc TestIndented() {}\n',
    'var test = func() {}\n'
  ].join('');
  assert.equal(countTests(text, 'pkg/server/handler_test.go'), 6);
  // The JavaScript counter is still used for every other file
  assert.equal(countTests("test('a', () => {});\n", 'app.test.js'), 1);
  assert.equal(countTests("test('a', () => {});\n"), 1);
});

test('countTests counts test and it calls at line start, including modifiers', () => {
  const text = [
    "test('a', () => {});\n",
    "  it('b', () => {});\n",
    "test.skip('c', () => {});\n",
    "it.only ('d', () => {});\n",
    "describe('group', () => {});\n",
    "const contest = attest('x');\n"
  ].join('');
  assert.equal(countTests(text), 4);
});

test('countTests counts awaited and member test registrations', () => {
  const text = [
    "await test('a', async (t) => {\n",
    "  await t.test('b', () => {});\n",
    "  t.test.skip('c', () => {});\n",
    "});\n",
    "await it.only('d', () => {});\n",
    "suite.it('e', () => {});\n"
  ].join('');
  assert.equal(countTests(text), 5);
});

test('countTests counts parameterized and conditional registrations once each', () => {
  const text = [
    "test.each([[1, 2], [3, 4]])('adds %i', (a, b) => {});\n",
    'it.each`\n',
    '  a | b\n',
    '  ${1} | ${2}\n',
    "`('row $a', ({ a, b }) => {});\n",
    "test.skip.each([1])('skipped %i', () => {});\n",
    "it.concurrent('parallel', async () => {});\n",
    "test.skipIf(process.env.CI)('local only', () => {});\n",
    "test.fixme('broken', () => {});\n",
    "test.describe('group', () => {});\n",
    'test.beforeEach(() => {});\n'
  ].join('');
  assert.equal(countTests(text), 6);
});

test('countTests notices a dropped parameterized block next to plain tests', () => {
  const before = "test('a', () => {});\ntest.each([1, 2])('b %i', () => {});\n";
  const after = "test('a', () => {});\n";
  assert.equal(countTests(before), 2);
  assert.equal(countTests(after), 1);
});

test('countTests returns null when tests are registered in a form it cannot count', () => {
  assert.equal(countTests("export default test('a', () => {});\n"), null);
  assert.equal(countTests("void it('a', () => {});\n"), null);
  assert.equal(countTests('const value = 1;\n'), 0);
  assert.equal(countTests(''), 0);
});

test('countTests ignores test( mentioned only in comments or strings', () => {
  const text = [
    '// see test(...) in the suite below\n',
    '/* it(\'a\') registrations\n',
    '   live elsewhere: test( */\n',
    "export const label = 'run test(x) first';\n",
    'export const other = "it(";\n'
  ].join('');
  assert.equal(countTests(text), 0);
  assert.equal(countTests("// helper\nexport default test('a', () => {});\n"), null);
  assert.equal(countTests("const s = 'x'; export default test('a', () => {});\n"), null);
  assert.equal(countTests("/* unclosed\nexport default test('a', () => {});\n"), null);
});

test('countTests does not let template literal text hide a real registration', () => {
  assert.equal(countTests("const url = `https://example.com`;\nvoid test('a', () => {});\n"), null);
  assert.equal(
    countTests("const open = `/*`;\nvoid test('a', () => {});\nconst close = `*/`;\n"),
    null
  );
  assert.equal(countTests("const path = `a//b`;\nvoid test('a', () => {});\n"), null);
  assert.equal(countTests("const quote = `it's`;\nvoid test('a', () => {});\n"), null);
  assert.equal(
    countTests("const msg = `n=${items.map(x => ({ x })).length}`;\nvoid test('a', () => {});\n"),
    null
  );
  assert.equal(countTests("const msg = `${void test('a', () => {})}`;\n"), null);
});

// Issue #43: a quote, backtick or comment opener inside a regex literal must
// not open a phantom template, string or comment that hides a real registration
test('countTests does not let regex literal text hide a real registration', () => {
  assert.equal(countTests("const open = /`/;\nvoid test('real', () => {});\nconst close = /`/;\n"), null);
  assert.equal(countTests("const q = /'/;\nvoid test('a', () => {});\nconst r = /'/;\n"), null);
  assert.equal(countTests("const c = /[/*]/;\nvoid test('a', () => {});\nconst d = /*/;\n"), null);
  assert.equal(countTests("if (ok) x = /`/g.test(s);\nvoid it('a', () => {});\nconst y = /`/i;\n"), null);
  assert.equal(countTests("function f() { return /`/; }\nvoid test('a', () => {});\nconst g = () => /`/;\n"), null);
  assert.equal(countTests("const e = /\\/`/;\nvoid test('a', () => {});\nconst h = [/`/];\n"), null);
});

test('countTests ignores test( mentioned only inside a regex literal', () => {
  assert.equal(countTests('export const pattern = /test\\(/;\n'), 0);
  assert.equal(countTests('export const call = (s) => /\\bit\\(/.exec(s);\n'), 0);
});

test('countTests still reads a division as code, not as a regex', () => {
  // Division operands on either side keep the code between the slashes visible
  assert.equal(countTests("const half = total / 2; void test('a', () => {}); const q = n / 4;\n"), null);
  assert.equal(countTests("const r = (a) / 2 + 'x'.length / 3; void it('a', () => {});\n"), null);
  // An unterminated regex on its line stops the stripping and fails closed
  assert.equal(countTests("const broken = /abc\n// test(x)\n"), null);
});

// A test( inside a template's literal text or a comment is inert, not code
test('countTests ignores test( mentioned only in template literal text or comments', () => {
  const text = [
    'export const doc = `call test(x) or\n',
    '  use it(y) to register`;\n',
    '// test(z) lives elsewhere\n'
  ].join('');
  assert.equal(countTests(text), 0);
});

test('unionHunk keeps every added line from both sides, ours before theirs', () => {
  const union = unionHunk({
    base: [],
    ours: ["test('ours 1', () => {});\n", "test('ours 2', () => {});\n"],
    theirs: ["test('theirs 1', () => {});\n"]
  });
  assert.deepEqual(union, [
    "test('ours 1', () => {});\n",
    "test('ours 2', () => {});\n",
    "test('theirs 1', () => {});\n"
  ]);
});

test('unionHunk keeps base lines in place and orders base, ours, theirs per slot', () => {
  const union = unionHunk({
    base: ['b1\n', 'b2\n'],
    ours: ['o0\n', 'b1\n', 'o1\n', 'b2\n'],
    theirs: ['b1\n', 't1\n', 'b2\n', 't2\n']
  });
  assert.deepEqual(union, ['o0\n', 'b1\n', 'o1\n', 't1\n', 'b2\n', 't2\n']);
});

test('unionHunk keeps lines both sides added identically only once', () => {
  assert.deepEqual(unionHunk({ base: [], ours: ['same\n'], theirs: ['same'] }), ['same\n']);
});

test('unionHunk keeps a shared multi-line test once alongside each side\'s own tests', () => {
  const block = (name) => [`test('${name}', () => {\n`, `  assert.ok('${name}');\n`, '});\n'];
  const union = unionHunk({
    base: [],
    ours: [...block('shared'), '\n', ...block('ours')],
    theirs: ['\n', ...block('shared'), '\n', ...block('theirs')]
  });
  assert.deepEqual(union, [...block('shared'), '\n', ...block('ours'), '\n', ...block('theirs')]);
});

test('unionHunk orders distinct blocks ours before theirs around a shared block', () => {
  const union = unionHunk({
    base: [],
    ours: ["test('o1');\n", "test('shared');\n", "test('o2');\n"],
    theirs: ["test('t1');\n", "test('shared');\n", "test('t2');\n"]
  });
  assert.deepEqual(union, ["test('o1');\n", "test('t1');\n", "test('shared');\n", "test('o2');\n", "test('t2');\n"]);
});

test('unionHunk escalates shared additions it cannot line up', () => {
  assert.throws(
    () => unionHunk({ base: [], ours: ["test('a');\n", "test('b');\n"], theirs: ["test('b');\n", "test('a');\n"] }),
    (error) => error instanceof ManualReviewError && /different order/.test(error.message)
  );
  assert.throws(
    () => unionHunk({ base: [], ours: ["test('a');\n", "test('a');\n"], theirs: ["test('a');\n", "test('b');\n"] }),
    (error) => error instanceof ManualReviewError && /repeats on one side/.test(error.message)
  );
});

test('unionHunk keeps both fixtures that differ only by a blank line inside a template literal', () => {
  const fixture = (body) => ["test('parses fixture', () => {\n", '  const input = `\n', ...body, '`;\n', '  assert.ok(parse(input));\n', '});\n'];
  const oursFixture = fixture(['a: 1\n', '\n', 'b: 2\n']);
  const theirsFixture = fixture(['a: 1\n', 'b: 2\n']);
  const own = (name) => [`test('${name}', () => {});\n`];
  const union = unionHunk({
    base: [],
    ours: [...oursFixture, '\n', ...own('ours')],
    theirs: [...theirsFixture, '\n', ...own('theirs')]
  });
  assert.deepEqual(union, [...oursFixture, '\n', ...own('ours'), ...theirsFixture, '\n', ...own('theirs')]);

  const indented = (body) => ["test('parses fixture', () => {\n", '  const input = `\n', ...body, '  `;\n', '});\n'];
  const indentedUnion = unionHunk({
    base: [],
    ours: [...indented(['  a\n', '\n', '  b\n']), ...own('ours')],
    theirs: [...indented(['  a\n', '  b\n']), ...own('theirs')]
  });
  assert.equal(indentedUnion.filter(line => line.startsWith("test('parses fixture'")).length, 2);
});

test('unionHunk still merges a shared block whose only difference is surrounding blank lines', () => {
  const block = ["test('shared', () => {\n", '  const input = `\n', 'x\n', '\n', 'y\n', '`;\n', '});\n'];
  const union = unionHunk({
    base: [],
    ours: [...block, '\n', "test('ours');\n"],
    theirs: ['\n', '\n', ...block, '\n', "test('theirs');\n"]
  });
  assert.deepEqual(union, [...block, '\n', "test('ours');\n", '\n', "test('theirs');\n"]);
});

test('unionHunk returns null when a side modified or removed a base line', () => {
  assert.equal(unionHunk({ base: ['b\n'], ours: ['b changed\n'], theirs: ['b\n', 't\n'] }), null);
  assert.equal(unionHunk({ base: ['b\n'], ours: ['b\n', 'o\n'], theirs: [] }), null);
  assert.equal(additionsBySlot(['b1\n', 'b2\n'], ['b2\n', 'b1\n']), null);
  assert.deepEqual(additionsBySlot(['b\n'], ['b\n', 'x\n']), [[], ['x\n']]);
});

test('isTestFile matches the Python test files pytest collects by default', () => {
  for (const file of ['test_app.py', 'tests/test_app.py', 'pkg/deep/app_test.py', 'src/test_.py']) {
    assert.equal(isTestFile(file), true, file);
  }
  for (const file of ['app.py', 'conftest.py', 'pkg/testing.py', 'pkg/test_app.pyc', 'pkg/test_dir/app.py',
    'src/a.test.py', 'pkg/apptest.py', 'test_app.py.orig']) {
    assert.equal(isTestFile(file), false, file);
  }
});

test('countTests counts Python test functions and methods in a .py file', () => {
  const text = [
    'import pytest\n',
    '\n',
    'def test_one():\n',
    "    assert helper('test(')\n",
    '\n',
    '@pytest.mark.parametrize("x", [1, 2])\n',
    'def test_two(x):\n',
    '    pass\n',
    '\n',
    'async def test_three():\n',
    '    pass\n',
    '\n',
    'class TestThing:\n',
    '    def test_method(self):\n',
    '        pass\n',
    '\n',
    '    def helper(self):\n',
    '        pass\n',
    '\n',
    'def testing_is_also_collected():\n',
    '    pass\n',
    '# def test_commented():\n'
  ].join('');
  assert.equal(countTests(text, 'tests/test_app.py'), 5);
  // A Python file under test/ is counted the same way, not as JavaScript
  assert.equal(countTests(text, 'test/helpers.py'), 5);
  assert.equal(countTests('def helper():\n    pass\n', 'test_app.py'), 0);
});

test('isTestFile matches PHPUnit and Pest *Test.php files at any depth', () => {
  for (const file of ['InvoiceTest.php', 'packages/billing/tests/InvoiceTest.php',
    'Modules/Blog/Tests/Feature/PostApiTest.php', 'src/Unit/MathTest.php', 'tests/Feature/LoginTest.php']) {
    assert.equal(isTestFile(file), true, file);
  }
  for (const file of ['Test.php', 'src/Invoice.php', 'src/TestCase.php', 'src/InvoiceTest.phpt',
    'src/InvoiceTest.php.orig', 'src/Invoicetest.php', 'src/InvoiceTests.php']) {
    assert.equal(isTestFile(file), false, file);
  }
});

test('countTests counts PHPUnit test methods, #[Test] attributes, @test tags and Pest calls in a .php file', () => {
  const text = [
    '<?php\n',
    'use PHPUnit\\Framework\\Attributes\\DataProvider;\n',
    'use PHPUnit\\Framework\\Attributes\\Test;\n',
    '\n',
    'final class InvoiceTest extends TestCase\n',
    '{\n',
    '    public function test_it_totals(): void {}\n',
    '    public function testRounds(): void {}\n',
    '    public static function test_static(): void {}\n',
    '    function testWithoutVisibility() {}\n',
    '    #[Test]\n',
    '    public function it_has_an_attribute(): void {}\n',
    "    #[DataProvider('amounts'), Test]\n",
    '    public function it_is_in_a_group(int $a): void {}\n',
    '    #[\\PHPUnit\\Framework\\Attributes\\Test]\n',
    '    public function it_is_fully_qualified(): void {}\n',
    '    /** @test */\n',
    '    public function it_has_a_tag(): void {}\n',
    '    /**\n',
    '     * @test\n',
    '     */\n',
    '    public function it_has_a_multiline_tag(): void {}\n',
    '    /** @testdox Totals an invoice */\n',
    '    #[TestDox(\'Totals\')]\n',
    '    public function helper(): void {}\n',
    '    protected function setUp(): void {}\n',
    '}\n'
  ].join('');
  assert.equal(countTests(text, 'tests/Unit/InvoiceTest.php'), 9);
  // Pest registers tests with test(...) and it(...), as Jest does
  const pest = "<?php\n\nit('totals', function () {\n});\ntest('rounds', fn () => true)->skip();\n";
  assert.equal(countTests(pest, 'tests/Feature/InvoiceTest.php'), 2);
  // A helper under tests/ counts nothing instead of failing closed
  assert.equal(countTests('<?php\nfunction makeInvoice() {}\n', 'tests/helpers.php'), 0);
});

test('unionHunk keeps a PHP attribute or docblock both sides added with each test method', () => {
  for (const marker of [['    #[Test]\n'], ['    /** @test */\n'], ['    /**\n', '     * @test\n', '     */\n'], ['    /**\n', '    * @test\n', '    */\n']]) {
    const method = (name) => [...marker, `    public function it_${name}(): void\n`, '    {\n', '        $this->assertTrue(true);\n', '    }\n'];
    assert.deepEqual(
      unionHunk({ base: [], ours: method('ours'), theirs: method('theirs') }),
      [...method('ours'), ...method('theirs')],
      marker.join('')
    );
  }
});

// The lone `{` started a block of its own, so the identical body both sides'
// methods shared was kept once and the first method was left without one
test('unionHunk keeps an opening brace on its own line with its method', () => {
  const method = (name) => [`    public function test_${name}(): void\n`, '    {\n', '        $this->assertTrue(true);\n', '    }\n'];
  assert.deepEqual(
    unionHunk({ base: [], ours: method('ours'), theirs: method('theirs') }),
    [...method('ours'), ...method('theirs')]
  );
  const allman = (name) => [`function test${name}()\n`, '{\n', '    assert(true);\n', '}\n'];
  assert.deepEqual(
    unionHunk({ base: [], ours: allman('Ours'), theirs: allman('Theirs') }),
    [...allman('Ours'), ...allman('Theirs')]
  );
});

test('unionHunk still treats a lone { after a comma as a new array element', () => {
  const element = (name) => ['  {\n', `    name: '${name}',\n`, '  },\n'];
  // The shared element is kept once, as before
  assert.deepEqual(
    unionHunk({ base: [], ours: [...element('shared'), ...element('ours')], theirs: [...element('shared'), ...element('theirs')] }),
    [...element('shared'), ...element('ours'), ...element('theirs')]
  );
});

test('unionHunk keeps a decorator both sides added with each decorated function', () => {
  const union = unionHunk({
    base: [],
    ours: ['@pytest.mark.slow\n', 'def test_ours():\n', '    pass\n'],
    theirs: ['@pytest.mark.slow\n', 'def test_theirs():\n', '    pass\n']
  });
  assert.deepEqual(union, [
    '@pytest.mark.slow\n', 'def test_ours():\n', '    pass\n',
    '@pytest.mark.slow\n', 'def test_theirs():\n', '    pass\n'
  ]);
});

test('unionHunk keeps a multi-line decorator with its function', () => {
  const decorated = (name) => [
    '@pytest.mark.parametrize(\n', '    "x", [1, 2]\n', ')\n', `def test_${name}(x):\n`, '    pass\n'
  ];
  assert.deepEqual(
    unionHunk({ base: [], ours: decorated('ours'), theirs: decorated('theirs') }),
    [...decorated('ours'), ...decorated('theirs')]
  );
});
