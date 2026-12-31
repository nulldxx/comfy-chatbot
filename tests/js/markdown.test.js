import { installFakeDom } from './helpers/fake_dom.js';

installFakeDom();
const { markdownToHtml } = await import('../../static/js/markdown.js');

// DOMPurify needs a real DOM, so this is the first of the two layers on its own.
describe('markdownToHtml', () => {
  test('formats headings, lists, tables and code', () => {
    const html = markdownToHtml('# Hi\n\n- **a**\n\n| x | y |\n|---|---|\n| 1 | 2 |\n\n```js\nif (a < b) {}\n```');
    for (const part of ['<h1>Hi</h1>', '<strong>a</strong>', '<td>1</td>', 'if (a &lt; b) {}']) {
      expect(html).toContain(part);
    }
  });

  test.each([
    ['a block of HTML', '<script>alert(1)</script>'],
    ['inline HTML', 'hello <img src=x onerror=alert(1)> there'],
    ['an unfinished tag', '<iframe src="https://x.test"'],
    ['a remote picture', '![secret](https://x.test/?q=secret)'],
    ['a picture with HTML for a description', '![<svg onload=alert(1)>](x)'],
  ])('%s is shown as text', (_what, text) => {
    expect(markdownToHtml(text)).not.toMatch(/<(script|img|iframe|svg)/i);
  });

  test('links open elsewhere, and only web and mail ones are links', () => {
    expect(markdownToHtml('[a **b**](https://x.test/?a=1&b="2")'))
      .toMatch(/<a href="https:\/\/x\.test[^"]*" target="_blank" rel="noopener noreferrer">a <strong>b<\/strong><\/a>/);
    for (const url of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,x', '/logout', '&#106;avascript:x']) {
      expect(markdownToHtml(`[a](${url})`)).toBe('<p>a</p>\n');
    }
  });
});
