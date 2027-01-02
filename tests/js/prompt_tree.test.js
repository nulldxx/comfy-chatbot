import {
  parseXml, parsePromptDocument, parseFragment, serialisePromptXml, serialiseNode,
  joinPromptText, normaliseTagName, insertAt, removeNodes, moveNodes, moveError, outermostPaths,
  duplicateAt, setTextAt, renameAt, prepareForTarget, placementError, countNodes, getAt, dropPlacement, cloneNode,
  setDisabledAt, isEffectivelyDisabled, copyNodesTo, findById, enumInfo, enumError,
  referenceEnum, setEnumPick, resolveNode, countReferences, offersSequence, sequenceCommandLine,
} from '../../static/js/prompt_tree.js';

import { readFileSync } from 'node:fs';

const EXAMPLE = `<?xml version="1.0"?>
<prompts>
  <!-- a comment -->
  <prompt name="A house in wales">
    <location>A welsh valley with a stormy sky</location>
    <camera-angle>Wide angle</camera-angle>
    <shots>
      <shot>A view of a cottage</shot>
      <shot>A view past a chimney stack up into the mist</shot>
    </shots>
  </prompt>
  <prompt name="Tom &amp; Jerry &quot;cat&quot;">
    <style>Cartoon &lt;lora:toon:0.8&gt;</style>
    <empty/>
  </prompt>
</prompts>`;

const doc = () => parsePromptDocument(EXAMPLE);

describe('parsing', () => {
  test('parses the example document', () => {
    const roots = doc();
    expect(roots).toHaveLength(2);
    expect(roots[0].name).toBe('A house in wales');
    expect(roots[0].children.map(c => c.tag)).toEqual(['location', 'camera-angle', 'shots']);
    expect(roots[0].children[2].children[1].text).toBe('A view past a chimney stack up into the mist');
    expect(roots[1].name).toBe('Tom & Jerry "cat"');
    expect(roots[1].children[0].text).toBe('Cartoon <lora:toon:0.8>');
    expect(roots[1].children[1]).toEqual({ tag: 'empty', text: '', children: [] });
  });

  test('round-trips through the serialiser', () => {
    const xml = serialisePromptXml(doc());
    expect(xml).toContain('<style>Cartoon &lt;lora:toon:0.8&gt;</style>');
    expect(xml).toContain('<prompt name="Tom &amp; Jerry &quot;cat&quot;">');
    expect(xml).toContain('    <empty />');
    expect(parsePromptDocument(xml)).toEqual(doc());
  });

  test('empty database', () => {
    expect(parsePromptDocument('<prompts/>')).toEqual([]);
    expect(serialisePromptXml([])).toBe('<prompts />\n');
  });

  test('CDATA and numeric references', () => {
    const [el] = parseXml('<a><![CDATA[x < y]]> &#65;&#x42;</a>');
    expect(el.text).toBe('x < y AB');
  });

  test.each([
    ['<a>', /Missing <\/a>/],
    ['<a></b>', /Expected <\/a>/],
    ['<a>x & y</a>', /Bare '&'/],
    ['<a>&nbsp;</a>', /Unknown entity/],
    ['<!DOCTYPE a><a/>', /DOCTYPE/],
    ['hello <a/>', /Text outside/],
    ['<a b=c/>', /quoted value/],
    ['<a>raw <lora:x:1></a>', /Expected a tag name|Missing|Expected/],
  ])('rejects malformed XML %s', (src, re) => {
    expect(() => parseXml(src)).toThrow(re);
  });

  test.each([
    ['<x/>', /single <prompts>/],
    ['<prompts><shot>a</shot></prompts>', /Top-level nodes must be <prompt/],
    ['<prompts><prompt>a</prompt></prompts>', /needs a name/],
    ['<prompts><prompt name="a"><prompt name="b"/></prompt></prompts>', /only allowed at the top level/],
    ['<prompts><prompt name="a"><x>t<y/></x></prompt></prompts>', /both text and child/],
  ])('rejects rule violations %s', (src, re) => {
    expect(() => parsePromptDocument(src)).toThrow(re);
  });

  test('drops extra attributes', () => {
    const [p] = parsePromptDocument('<prompts><prompt name="a" z="1" enum="2"><x k="v">t</x></prompt></prompts>');
    expect(serialiseNode(p)).toBe('<prompt name="a">\n  <x>t</x>\n</prompt>');
  });
});

describe('joinPromptText', () => {
  test('joins leaves as sentences', () => {
    const [house] = doc();
    expect(joinPromptText(house)).toBe(
      'A welsh valley with a stormy sky. Wide angle. A view of a cottage. ' +
      'A view past a chimney stack up into the mist.');
    expect(joinPromptText(house.children[2])).toBe(
      'A view of a cottage. A view past a chimney stack up into the mist.');
  });

  test('keeps existing punctuation and trailing tags, skips empty leaves', () => {
    const roots = parsePromptDocument(
      '<prompts><prompt name="p"><a>Hi!</a><b/><c>Ok.</c><d>x &lt;lora:t:1&gt;</d><e>end</e></prompt></prompts>');
    expect(joinPromptText(roots[0])).toBe('Hi! Ok. x <lora:t:1> end.');
  });

  test('countNodes', () => { expect(countNodes(doc()[0])).toBe(6); });
});

describe('normaliseTagName', () => {
  test('lower-cases and hyphenates', () => {
    expect(normaliseTagName('  Camera Angle ')).toBe('camera-angle');
  });
  test.each(['', '1abc', 'a<b', 'prompt', 'Prompts'])('rejects %p', v => {
    expect(() => normaliseTagName(v)).toThrow();
  });
});

describe('tree operations', () => {
  test('insertAt does not mutate and respects placement rules', () => {
    const roots = doc();
    const before = JSON.stringify(roots);
    const out = insertAt(roots, [0], 1, [{ tag: 'mood', text: 'gloomy', children: [] }]);
    expect(out[0].children[1].tag).toBe('mood');
    expect(JSON.stringify(roots)).toBe(before);
    expect(() => insertAt(roots, [], 0, [{ tag: 'mood', text: '', children: [] }])).toThrow(/top level/);
    expect(() => insertAt(roots, [0, 0], 0, [{ tag: 'x', text: '', children: [] }])).toThrow(/has text/);
    expect(() => insertAt(roots, [0], 0, [{ tag: 'prompt', name: 'n', text: '', children: [] }]))
      .toThrow(/only sit at the top level/);
  });

  test('removeNodes', () => {
    expect(removeNodes(doc(), [[0, 2, 0]])[0].children[2].children).toHaveLength(1);
  });

  test('moveNodes reorders siblings using pre-move indices', () => {
    // move location (0) to after camera-angle (index 2 in the pre-move list)
    const { roots, paths } = moveNodes(doc(), [[0, 0]], [0], 2);
    expect(roots[0].children.map(c => c.tag)).toEqual(['camera-angle', 'location', 'shots']);
    expect(paths).toEqual([[0, 1]]);
  });

  test('moveNodes across prompts and to the end of a later sibling', () => {
    const { roots } = moveNodes(doc(), [[0, 2, 1]], [1], undefined);
    expect(roots[0].children[2].children).toHaveLength(1);
    expect(roots[1].children.at(-1).text).toBe('A view past a chimney stack up into the mist');
    // a node moving into a later sibling: indices shift as it is removed
    const r2 = moveNodes(doc(), [[0, 0]], [0, 2], 0).roots;
    expect(r2[0].children.map(c => c.tag)).toEqual(['camera-angle', 'shots']);
    expect(r2[0].children[1].children[0].tag).toBe('location');
  });

  test('moveNodes reorders prompts at the top level', () => {
    const { roots } = moveNodes(doc(), [[1]], [], 0);
    expect(roots.map(r => r.name)).toEqual(['Tom & Jerry "cat"', 'A house in wales']);
  });

  test('moveError vetoes illegal drops', () => {
    const roots = doc();
    expect(moveError(roots, [[0, 2]], [0, 2, 0])).toMatch(/inside itself/);
    expect(moveError(roots, [[0, 2]], [0, 2])).toMatch(/inside itself/);
    expect(moveError(roots, [[0, 0]], [])).toMatch(/top level/);
    expect(moveError(roots, [[1]], [0])).toMatch(/only sit at the top level/);
    expect(moveError(roots, [[0, 2, 0]], [0, 1])).toMatch(/has text/);
    expect(moveError(roots, [[0, 2, 0]], [1])).toBeNull();
  });

  test('duplicateAt renames prompts and inserts after', () => {
    const { roots, path } = duplicateAt(doc(), [0]);
    expect(roots.map(r => r.name)).toEqual(['A house in wales', 'A house in wales (copy)', 'Tom & Jerry "cat"']);
    expect(path).toEqual([1]);
    const d2 = duplicateAt(doc(), [0, 2, 0]);
    expect(d2.roots[0].children[2].children.map(c => c.text))
      .toEqual(['A view of a cottage', 'A view of a cottage', 'A view past a chimney stack up into the mist']);
    expect(d2.path).toEqual([0, 2, 1]);
  });

  test('setTextAt only on leaves', () => {
    expect(getAt(setTextAt(doc(), [0, 1], ' Close up '), [0, 1]).text).toBe('Close up');
    expect(() => setTextAt(doc(), [0, 2], 'x')).toThrow(/leaf/);
  });

  test('renameAt', () => {
    expect(renameAt(doc(), [0], ' New ')[0].name).toBe('New');
    expect(renameAt(doc(), [0, 1], 'Camera')[0].children[1].tag).toBe('camera');
    expect(() => renameAt(doc(), [0], '  ')).toThrow();
    expect(() => renameAt(doc(), [0, 1], 'prompt')).toThrow(/reserved/);
  });
});

describe('prepareForTarget', () => {
  const roots = doc();

  test('top level accepts prompts and unwraps <prompts>', () => {
    const nodes = parseFragment('<prompts><prompt name="x"><a>1</a></prompt></prompts><prompt name="y"/>');
    expect(prepareForTarget(roots, nodes, []).map(n => n.name)).toEqual(['x', 'y']);
  });

  test('top level refuses non-prompt nodes', () => {
    expect(() => prepareForTarget(roots, parseFragment('<shot>a</shot>'), [])).toThrow(/top level/);
  });

  test('below the top level a prompt contributes its children', () => {
    const nodes = parseFragment('<prompt name="x"><a>1</a><b>2</b></prompt><c>3</c>');
    expect(prepareForTarget(roots, nodes, [0]).map(n => n.tag)).toEqual(['a', 'b', 'c']);
  });

  test('refuses pasting into a text leaf, and invalid content', () => {
    expect(() => prepareForTarget(roots, parseFragment('<a>1</a>'), [0, 0])).toThrow(/has text/);
    expect(() => prepareForTarget(roots, parseFragment('<a>t<b/></a>'), [0])).toThrow(/both text/);
    expect(placementError(roots, parseFragment('<a/>'), [9])).toMatch(/no longer exists/);
  });

  test('parseFragment needs at least one element', () => {
    expect(() => parseFragment('  <!-- nothing -->  ')).toThrow(/Nothing to paste/);
  });
});

describe('copyNodesTo', () => {
  test('copies a node into another prompt, leaving the source', () => {
    const roots = doc();
    roots[0].children[2].uid = 5;
    const out = copyNodesTo(roots, [[0, 2]], [1], 0);
    expect(out.paths).toEqual([[1, 0]]);
    expect(getAt(out.roots, [1, 0]).children).toHaveLength(2);
    expect(getAt(out.roots, [1, 0]).uid).toBeUndefined();
    expect(getAt(out.roots, [0, 2]).uid).toBe(5);
    expect(roots[1].children).toHaveLength(2);
  });

  test('index needs no adjustment within one list', () => {
    const out = copyNodesTo(doc(), [[0, 0]], [0], 2);
    expect(out.roots[0].children.map(c => c.tag))
      .toEqual(['location', 'camera-angle', 'location', 'shots']);
  });

  test('a copied prompt is renamed, and disabled flags are kept', () => {
    const roots = setDisabledAt(doc(), [[0, 0]], true);
    const out = copyNodesTo(roots, [[0]], [], 2);
    expect(out.roots[2].name).toBe('A house in wales (copy)');
    expect(out.roots[2].children[0].disabled).toBe(true);
  });

  test('follows the move placement rules', () => {
    const roots = doc();
    expect(() => copyNodesTo(roots, [[0, 2]], [0, 2], 0)).toThrow(/inside itself/);
    expect(() => copyNodesTo(roots, [[0, 0]], [], 0)).toThrow(/top level/);
    expect(() => copyNodesTo(roots, [[1]], [0], 0)).toThrow(/top level/);
    expect(() => copyNodesTo(roots, [[0, 1]], [0, 0], 0)).toThrow(/has text/);
  });
});

describe('several nodes at once', () => {
  const list = () => parsePromptDocument(`<prompts>
    <prompt name="p"><a>1</a><b>2</b><c>3</c><d>4</d><e>5</e></prompt>
    <prompt name="q"><box><x>6</x><y>7</y></box></prompt>
  </prompts>`);
  const tags = node => node.children.map(c => c.tag).join('');

  test('outermostPaths sorts, and drops duplicates and nested paths', () => {
    expect(outermostPaths([[1, 0], [0, 10], [0, 2, 1], [0, 2], [0, 2], [0, 2, 0, 3]]))
      .toEqual([[0, 2], [0, 10], [1, 0]]);
    expect(outermostPaths([])).toEqual([]);
  });

  test('moves siblings down and up, in tree order whatever order was given', () => {
    const down = moveNodes(list(), [[0, 2], [0, 0]], [0], 4);
    expect(tags(down.roots[0])).toBe('bdace');
    expect(down.paths).toEqual([[0, 2], [0, 3]]);
    const up = moveNodes(list(), [[0, 4], [0, 2]], [0], 1);
    expect(tags(up.roots[0])).toBe('acebd');
    expect(up.paths).toEqual([[0, 1], [0, 2]]);
  });

  test('a drop beside a selected node gathers the group there', () => {
    expect(tags(moveNodes(list(), [[0, 1], [0, 3]], [0], 1).roots[0])).toBe('abdce');
    expect(tags(moveNodes(list(), [[0, 1], [0, 3]], [0], 4).roots[0])).toBe('acbde');
  });

  test('moves nodes from different parents', () => {
    const { roots, paths } = moveNodes(list(), [[1, 0, 0], [0, 1]], [0], 5);
    expect(tags(roots[0])).toBe('acdebx');
    expect(tags(roots[1].children[0])).toBe('y');
    expect(paths).toEqual([[0, 4], [0, 5]]);
  });

  test('a selected child travels inside its selected parent', () => {
    const { roots, paths } = moveNodes(list(), [[1, 0, 1], [1, 0]], [0], 0);
    expect(tags(roots[0])).toBe('boxabcde');
    expect(tags(roots[0].children[0])).toBe('xy');
    expect(paths).toEqual([[0, 0]]);
  });

  test('refused unless legal for every node', () => {
    expect(moveError(list(), [[0, 0], [1, 0]], [1, 0])).toMatch(/inside itself/);
    expect(moveError(list(), [[0], [1, 0]], [])).toMatch(/top level/);
    expect(moveError(list(), [[0], [1, 0, 0]], [1, 0])).toMatch(/top level/);
    expect(moveError(list(), [], [1, 0])).toMatch(/no longer exists/);
  });

  test('copies land together and leave the sources', () => {
    const { roots, paths } = copyNodesTo(list(), [[0, 3], [0, 0]], [1, 0], 1);
    expect(tags(roots[0])).toBe('abcde');
    expect(tags(roots[1].children[0])).toBe('xady');
    expect(paths).toEqual([[1, 0, 1], [1, 0, 2]]);
  });

  test('an enum copied with its source points at the copy', () => {
    const linked = referenceEnum(list(), [1, 0], [1], 1).roots;
    const { roots } = copyNodesTo(linked, [[1, 0], [1, 1]], [0], 0);
    const [source, link] = roots[0].children;
    expect(source.id).not.toBe(roots[1].children[0].id);
    expect(link.enum).toBe(source.id);
    expect(link.pick).toBe(source.children[0].id);
  });

  test('removes several', () => {
    const roots = removeNodes(list(), [[0, 0], [1, 0, 1], [0, 1], [0, 4]]);
    expect(tags(roots[0])).toBe('cd');
    expect(tags(roots[1].children[0])).toBe('x');
    expect(() => removeNodes(list(), [[0, 9]])).toThrow(/no longer exists/);
  });

  test('disables several, a parent and its child included', () => {
    const roots = setDisabledAt(list(), [[0, 1], [1, 0], [1, 0, 0]], true);
    expect(roots[0].children.map(c => !!c.disabled)).toEqual([false, true, false, false, false]);
    expect(roots[1].children[0].disabled).toBe(true);
    expect(roots[1].children[0].children[0].disabled).toBe(true);
  });

  test('countReferences ignores links between the given nodes', () => {
    const roots = referenceEnum(list(), [1, 0], [0], 0).roots;
    const link = getAt(roots, [0, 0]);
    const source = getAt(roots, [1, 0]);
    expect(countReferences(roots, [source, getAt(roots, [0, 1])])).toBe(1);
    expect(countReferences(roots, [source, link])).toBe(0);
  });
});

describe('dropPlacement & uids', () => {
  test('zones', () => {
    const roots = doc();
    expect(dropPlacement(roots, [0, 1], 'before')).toEqual({ parent: [0], index: 1 });
    expect(dropPlacement(roots, [0, 1], 'after')).toEqual({ parent: [0], index: 2 });
    expect(dropPlacement(roots, [0, 2], 'inside')).toEqual({ parent: [0, 2], index: 2 });
  });

  test('cloneNode keeps uids; duplicates and pastes get none; serialiser ignores them', () => {
    const roots = doc();
    roots[0].uid = 7;
    expect(cloneNode(roots[0]).uid).toBe(7);
    expect(duplicateAt(roots, [0]).roots[1].uid).toBeUndefined();
    expect(serialiseNode(roots[0])).not.toContain('uid');
  });
});

describe('disabled nodes', () => {
  const SRC = `<prompts>
  <prompt name="p">
    <location>Wales</location>
    <shots disabled="true">
      <shot>Hidden</shot>
    </shots>
    <style>
      <a disabled="true">Gone</a>
      <b>Kept</b>
    </style>
  </prompt>
</prompts>`;

  test('round-trips disabled="true" losslessly', () => {
    const roots = parsePromptDocument(SRC);
    expect(roots[0].children[1].disabled).toBe(true);
    expect(roots[0].children[0].disabled).toBeUndefined();
    expect(serialisePromptXml(roots)).toBe(SRC + '\n');
  });

  test('Copy (omitDisabled) leaves disabled subtrees out', () => {
    const roots = parsePromptDocument(SRC);
    const xml = serialiseNode(roots[0], '', { omitDisabled: true });
    expect(xml).not.toMatch(/disabled|Hidden|Gone|<shots/);
    expect(xml).toContain('<b>Kept</b>');
  });

  test('Copy text skips disabled subtrees', () => {
    const roots = parsePromptDocument(SRC);
    expect(joinPromptText(roots[0])).toBe('Wales. Kept.');
    expect(joinPromptText(roots[0].children[1])).toBe('');
  });

  test('setDisabledAt toggles, refuses top level, and is copy-on-write', () => {
    const roots = doc();
    const out = setDisabledAt(roots, [[0, 0]], true);
    expect(getAt(out, [0, 0]).disabled).toBe(true);
    expect(getAt(roots, [0, 0]).disabled).toBeUndefined();
    expect(getAt(setDisabledAt(out, [[0, 0]], false), [0, 0]).disabled).toBeUndefined();
    expect(() => setDisabledAt(roots, [[0]], true)).toThrow(/top-level/);
  });

  test('isEffectivelyDisabled follows ancestors', () => {
    const roots = parsePromptDocument(SRC);
    expect(isEffectivelyDisabled(roots, [0, 1, 0])).toBe(true);
    expect(isEffectivelyDisabled(roots, [0, 2, 1])).toBe(false);
  });

  test('duplicate and clone keep the flag; a disabled <prompt> attribute is dropped', () => {
    const roots = parsePromptDocument(SRC);
    expect(cloneNode(roots[0].children[1]).disabled).toBe(true);
    expect(duplicateAt(roots, [0, 1]).roots[0].children[2].disabled).toBe(true);
    const [p] = parseFragment('<prompt name="x" disabled="true"><a/></prompt>');
    expect(p.disabled).toBeUndefined();
  });
});

describe('enum references', () => {
  const LIB = `<prompts>
    <prompt name="library">
      <shots>
        <shot disabled="true">Old</shot>
        <shot>A cottage</shot>
        <shot>A chimney</shot>
      </shots>
    </prompt>
    <prompt name="scene"><location>Wales</location></prompt>
  </prompts>`;
  const lib = () => parsePromptDocument(LIB);
  // An enum on <shots> appended to the "scene" prompt.
  const linked = () => referenceEnum(lib(), [0, 0], [1], 1);

  test('creating one picks the first enabled child and links by id', () => {
    const { roots, path } = linked();
    expect(path).toEqual([1, 1]);
    const node = getAt(roots, path);
    expect(node.tag).toBe('shots');
    expect(node.enum).toBe(getAt(roots, [0, 0]).id);
    expect(node.pick).toBe(getAt(roots, [0, 0, 1]).id);
    expect(joinPromptText(roots[1], roots)).toBe('Wales. A cottage.');
  });

  test('round-trips, and survives renames and moves of the library', () => {
    let { roots } = linked();
    roots = parsePromptDocument(serialisePromptXml(roots));
    roots = renameAt(roots, [0, 0], 'views');
    roots = moveNodes(roots, [[0, 0, 2]], [0, 0], 0).roots;
    expect(joinPromptText(roots[1], roots)).toBe('Wales. A cottage.');
  });

  test('resolving puts the picked node in place and strips ids', () => {
    const { roots, path } = linked();
    const out = setEnumPick(roots, path, 2);
    expect(serialiseNode(resolveNode(out, out[1]))).toBe(
      '<prompt name="scene">\n  <location>Wales</location>\n  <shot>A chimney</shot>\n</prompt>');
    expect(serialiseNode(resolveNode(out, getAt(out, path)))).toBe('<shot>A chimney</shot>');
  });

  test('a dangling link is legal and resolves to nothing', () => {
    const { roots, path } = linked();
    expect(countReferences(roots, [getAt(roots, [0, 0])])).toBe(1);
    expect(countReferences(roots, [getAt(roots, [0, 0, 1])])).toBe(1);
    const noPick = removeNodes(roots, [[0, 0, 1]]);
    expect(enumInfo(noPick, getAt(noPick, path)).problem).toBe('pick');
    const noSource = removeNodes(roots, [[0, 0]]);
    expect(enumInfo(noSource, getAt(noSource, path)).problem).toBe('source');
    expect(resolveNode(noSource, getAt(noSource, path))).toBeNull();
    expect(() => parsePromptDocument(serialisePromptXml(noSource))).not.toThrow();
  });

  test('refuses illegal placements', () => {
    const roots = lib();
    expect(enumError(roots, [0, 0], [0, 0])).toMatch(/inside the node/);
    expect(enumError(roots, [0], [0, 0])).toMatch(/inside the node/);
    expect(enumError(roots, [0, 0], [])).toMatch(/top level/);
    expect(enumError(roots, [1, 0], [0])).toMatch(/no child nodes/);
    const { roots: out, path } = linked();
    expect(placementError(out, [{ tag: 'x', text: '', children: [] }], path)).toMatch(/enum/);
    expect(() => setTextAt(out, path, 'hi')).toThrow(/enum/);
    // "scene" now uses the library, so the library can't use "scene".
    expect(enumError(out, [1], [0, 0])).toMatch(/inside the node/);
  });

  test('a loop made by moving stops instead of recursing', () => {
    const { roots, path } = linked();
    const { roots: out, paths: [moved] } = moveNodes(roots, [path], [0, 0], 0);
    const looped = setEnumPick(out, moved, 0);
    expect(enumInfo(looped, getAt(looped, moved)).problem).toBe('cycle');
    expect(resolveNode(looped, getAt(looped, moved))).toBeNull();
  });

  test('a prompt can be the library', () => {
    const { roots, path } = referenceEnum(lib(), [0], [1], 0);
    expect(getAt(roots, path).tag).toBe('library');
  });

  test('copies get new ids and their internal links follow', () => {
    const { roots } = linked();
    const inner = referenceEnum(roots, [0, 0], [0], 1).roots;
    const { roots: out, path } = duplicateAt(inner, [0]);
    const copy = getAt(out, path);
    expect(copy.children[0].id).not.toBe(out[0].children[0].id);
    expect(copy.children[1].enum).toBe(copy.children[0].id);
    expect(copy.children[1].pick).toBe(copy.children[0].children[1].id);
    // A copied enum alone still points at the original library.
    const again = copyNodesTo(out, [[2, 1]], [2], 0);
    expect(getAt(again.roots, again.paths[0]).enum).toBe(out[0].children[0].id);
    expect(() => parsePromptDocument(serialisePromptXml(again.roots))).not.toThrow();
  });

  test('cut then paste keeps ids', () => {
    const { roots, path } = linked();
    const xml = serialiseNode(getAt(roots, [0, 0]));
    const cut = removeNodes(roots, [[0, 0]]);
    const back = insertAt(cut, [0], 0, prepareForTarget(cut, parseFragment(xml), [0]));
    expect(findById(back, getAt(back, path).enum).path).toEqual([0, 0]);
    expect(joinPromptText(back[1], back)).toBe('Wales. A cottage.');
  });

  test('rejects bad documents', () => {
    const wrap = x => `<prompts><prompt name="a">${x}</prompt></prompts>`;
    expect(() => parsePromptDocument(wrap('<x id="1"/><y id="1"/>'))).toThrow(/Duplicate id/);
    expect(() => parsePromptDocument(wrap('<x enum="1">t</x>'))).toThrow(/enum reference/);
    expect(() => parsePromptDocument(wrap('<x pick="1"/>'))).toThrow(/pick without/);
    expect(() => parsePromptDocument(wrap('<x id="a b"/>'))).toThrow(/Bad id/);
  });
});

describe('sequence actions', () => {
  const roots = () => parsePromptDocument(`<prompts><prompt name="Beach Sequence">
    <style>Film &lt;lora:grain:0.5&gt;</style><old disabled="true">no</old>
  </prompt></prompts>`);

  test('offered only on prompts named like a sequence', () => {
    expect(offersSequence(roots()[0])).toBe(true);
    expect(offersSequence(roots()[0].children[0])).toBe(false);
    expect(offersSequence(doc()[0])).toBe(false);
  });

  test('builds the command line with raw text and no disabled nodes', () => {
    const r = roots();
    expect(sequenceCommandLine(r, r[0], '/sequence')).toBe(
      '/sequence <prompt name="Beach Sequence">\n  <style>Film <lora:grain:0.5></style>\n</prompt>');
  });
});

// The server's prompt_store.readable runs the same cases (tests/test_prompt_store.py).
describe('a prompt as it reads', () => {
  const cases = JSON.parse(readFileSync('tests/prompt_resolve_cases.json', 'utf8'));
  test.each(cases)('$case', ({ xml, readable }) => {
    const roots = parsePromptDocument(xml);
    expect(roots.map(r => serialiseNode(resolveNode(roots, r), '', { rawText: true }))).toEqual(readable);
  });
});
