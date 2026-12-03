import { expect, test } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { renderMarkdown } from '../src/lib/markdown.ts';

test('heading anchors match the TOC and reset for each document', async () => {
  const content = '# Intro\n\n## Repeat\n\n## Repeat\n\n## Custom [#custom]';
  const first = await renderMarkdown(content);
  const second = await renderMarkdown(content);
  expect(first.toc).toEqual([
    { title: 'Intro', url: '#intro', depth: 1 },
    { title: 'Repeat', url: '#repeat', depth: 2 },
    { title: 'Repeat', url: '#repeat-1', depth: 2 },
    { title: 'Custom', url: '#custom', depth: 2 },
  ]);
  expect(second.toc).toEqual(first.toc);
  const html = renderToStaticMarkup(first.body);
  for (const item of first.toc) expect(html).toContain(`id="${item.url.slice(1)}"`);
});

test('renders GFM, links, images and fenced code without code generation', async () => {
  const { body } = await renderMarkdown([
    '| Name | Value |', '| --- | --- |', '| A | B |', '',
    '- [x] Done', '', '~~Removed~~', '',
    '[Link](https://example.com) ![Image](/image/test.png)', '',
    '```js', 'const value = "<tag>";', '```', '',
    '{notJavaScript()} <Video />',
  ].join('\n'));
  const html = renderToStaticMarkup(body);
  expect(html).toMatch(/<table>/);
  expect(html).toMatch(/type="checkbox"/);
  expect(html).toMatch(/<del>Removed<\/del>/);
  expect(html).toMatch(/href="https:\/\/example.com"/);
  expect(html).toMatch(/src="\/image\/test.png"/);
  expect(html).toMatch(/class="shiki shiki-themes/);
  expect(html).toMatch(/&lt;tag&gt;/);
  expect(html).toMatch(/\{notJavaScript\(\)\}/);
  expect(html).not.toMatch(/<Video/);
});

test('empty documents have an empty TOC', async () => {
  const result = await renderMarkdown('');
  expect(result.toc).toEqual([]);
  expect(renderToStaticMarkup(result.body)).toBe('');
});
