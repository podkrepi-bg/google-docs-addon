const { test } = require('node:test')
const assert = require('node:assert')
const { load, text, paragraph: p, documentOf, plain } = require('./fakes')

const { context } = load()
const convert = (...content) =>
  plain(context.convertTab(context.findDocumentTab(documentOf(...content), null), {}))
const html = (...content) => convert(...content).html
const one = (...elements) => html({ paragraph: { elements } })

test('headings, alignment and empty lines', () => {
  assert.equal(
    html(
      { sectionBreak: {} },
      p(''),
      p('Помощ', { paragraphStyle: { namedStyleType: 'HEADING_1' } }),
      p('Лечение', { paragraphStyle: { namedStyleType: 'HEADING_2' } }),
      p('Детайли', { paragraphStyle: { namedStyleType: 'HEADING_3' } }),
      p(''),
      p('Текст', { paragraphStyle: { alignment: 'CENTER' } }),
      p(''),
    ),
    '<h1>Помощ</h1><h2>Лечение</h2><p><strong>Детайли</strong></p><p><br></p><p class="ql-align-center">Текст</p>',
  )
  assert.equal(html(p(''), p('  ')), '')
})

test('text styles and soft line breaks', () => {
  assert.equal(
    one(text('a', { bold: true, italic: true }), text('b', { underline: true }), text('c\n', { strikethrough: true })),
    '<p><strong><em>a</em></strong><u>b</u><s>c</s></p>',
  )
  assert.equal(html(p('one\u000btwo')), '<p>one</p><p>two</p>')
})

test('lists', () => {
  assert.equal(
    html(
      p('one', { bullet: { listId: 'bullets' } }),
      p('nested', { bullet: { listId: 'bullets', nestingLevel: 1 } }),
      p('first', { bullet: { listId: 'numbers' } }),
      p('after'),
    ),
    '<ul><li>one</li><li class="ql-indent-1">nested</li></ul><ol><li>first</li></ol><p>after</p>',
  )
})

test('escapes text and drops unsafe links', () => {
  assert.equal(html(p('<script>"1"</script> & x')), '<p>&lt;script&gt;&quot;1&quot;&lt;/script&gt; &amp; x</p>')
  for (const url of ['javascript:alert(1)', ' javascript:alert(1)', 'data:text/html,x', '#heading']) {
    assert.equal(one(text('click\n', { link: { url } })), '<p>click</p>')
  }
  assert.equal(
    one(text('site\n', { link: { url: 'https://podkrepi.bg/?a=1&b="' }, underline: true })),
    '<p><a href="https://podkrepi.bg/?a=1&amp;b=&quot;" rel="noopener noreferrer" target="_blank">site</a></p>',
  )
})

test('embeds only YouTube videos on their own line', () => {
  for (const url of [
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10s',
    'https://youtu.be/dQw4w9WgXcQ?si=abc',
    'https://youtube.com/shorts/dQw4w9WgXcQ',
  ]) {
    assert.match(html(p(url)), /^<iframe [^>]*src="https:\/\/www.youtube.com\/embed\/dQw4w9WgXcQ"><\/iframe>$/)
    assert.match(one({ richLink: { richLinkProperties: { uri: url, title: 'V' } } }, text('\n')), /^<iframe/)
  }
  assert.doesNotMatch(html(p('https://evil.example/youtube.com/embed/dQw4w9WgXcQ')), /iframe/)
})

test('keeps table text, hides emails and reports what is left out', () => {
  const result = convert(
    { table: { tableRows: [{ tableCells: [{ content: [p('A')] }, { content: [p('B')] }] }] } },
    { paragraph: { elements: [{ inlineObjectElement: { inlineObjectId: 'drawing' } }, { footnoteReference: {} }] } },
    { paragraph: { elements: [{ person: { personProperties: { name: 'Мария', email: 'm@example.com' } } }] } },
  )
  assert.equal(result.html, '<p>A</p><p>B</p><p><br></p><p>Мария</p>')
  assert.deepEqual(result.warnings, ['table', 'image', 'footnote'])
})

test('reads only the selected tab', () => {
  const document = documentOf(p('private'))
  document.tabs[0].childTabs = [{ tabProperties: { tabId: 't.1' }, documentTab: { body: { content: [p('public')] } } }]
  assert.equal(context.convertTab(context.findDocumentTab(document, 't.1'), {}).html, '<p>public</p>')
  assert.equal(context.findDocumentTab(document, 't.9'), undefined)
})

test('describeContent ignores markup differences but no edits', () => {
  const same = (a, b) => assert.equal(context.describeContent(a), context.describeContent(b))
  const differ = (a, b) => assert.notEqual(context.describeContent(a), context.describeContent(b))
  same('<p><strong><em>a</em></strong></p>', '<p><i><b>a</b></i></p>')
  same('<p><b>a</b><b>b</b></p>', '<p><strong>ab</strong></p>')
  same('<p>&quot;a&quot;&nbsp;b</p>', '<p>"a" b</p>')
  same('<p><a href="https://a" rel="x" target="_blank">a</a></p>', '<p><a href="https://a">a</a></p>')
  same('', null)
  differ('<p>a</p>', '<p>b</p>')
  differ('<p>a b</p>', '<p>a</p><p>b</p>')
  differ('<p><strong>a</strong></p>', '<p>a</p>')
  differ('<p>a</p>', '<h1>a</h1>')
  differ('<p>a</p>', '<p class="ql-align-center">a</p>')
  differ('<p><a href="https://a">a</a></p>', '<p><a href="https://b">a</a></p>')
  differ('<p><img src="1"></p>', '<p><img src="2"></p>')
  differ('<p><span style="color: red">a</span></p>', '<p>a</p>')
})
