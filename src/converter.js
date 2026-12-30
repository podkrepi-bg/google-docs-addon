/**
 * Converts one tab of a Google document (Docs API JSON) to the HTML that the Quill editor
 * of the site produces. All document text is escaped; only tags created here are returned.
 */

const EMPTY_PARAGRAPH = '<p><br></p>'
/** @type {Record<string, string>} */
const ALIGNMENT_CLASS = {
  CENTER: 'ql-align-center',
  END: 'ql-align-right',
  JUSTIFIED: 'ql-align-justify',
}
const YOUTUBE_URL =
  /^https?:\/\/(?:www\.|m\.)?(?:youtube\.com\/(?:watch\?(?:[^#\s]*&)?v=|embed\/|shorts\/|live\/)|youtu\.be\/)([\w-]{11})(?:[?&#/]\S*)?$/

/** @typedef {{html: string, list?: 'ol' | 'ul'}} Block */
/** @typedef {{tab: any, imageUrls: Record<string, string>, warnings: Set<string>}} Conversion */

/**
 * @param {any} document
 * @param {string | null} [tabId] the first tab when empty
 * @returns {any} the tab, or undefined when it was deleted
 */
function findDocumentTab(document, tabId) {
  const search = (/** @type {any[]} */ tabs) => {
    for (const tab of tabs || []) {
      if (!tabId || tab.tabProperties.tabId === tabId) return tab.documentTab
      const child = /** @type {any} */ (search(tab.childTabs))
      if (child) return child
    }
  }
  return search(document.tabs)
}

/**
 * Google's temporary addresses of the images in the tab, by object ID
 * @param {any} tab
 * @returns {Record<string, string>}
 */
function findImages(tab) {
  /** @type {Record<string, string>} */
  const images = {}
  for (const [id, object] of Object.entries({ ...tab.inlineObjects, ...tab.positionedObjects })) {
    const embedded = embeddedObject(object)
    const uri = embedded && embedded.imageProperties && embedded.imageProperties.contentUri
    if (uri) images[id] = uri
  }
  return images
}

/**
 * @param {any} tab
 * @param {Record<string, string>} imageUrls addresses of the uploaded images by object ID
 * @returns {{html: string, warnings: string[]}} warnings name content that the site can't show
 */
function convertTab(tab, imageUrls) {
  /** @type {Conversion} */
  const conversion = { tab, imageUrls, warnings: new Set() }
  const blocks = convertBlocks((tab.body && tab.body.content) || [], conversion)
  while (blocks.length && blocks[0].html === EMPTY_PARAGRAPH) blocks.shift()
  while (blocks.length && blocks[blocks.length - 1].html === EMPTY_PARAGRAPH) blocks.pop()
  return { html: joinBlocks(blocks), warnings: [...conversion.warnings] }
}

/** @param {any[]} content @param {Conversion} conversion @returns {Block[]} */
function convertBlocks(content, conversion) {
  return content.flatMap((element) => {
    if (element.paragraph) return convertParagraph(element.paragraph, conversion)
    if (element.table) {
      // Quill has no tables. Keep the text, one block per cell paragraph.
      conversion.warnings.add('table')
      return (element.table.tableRows || [])
        .flatMap((/** @type {any} */ row) => row.tableCells || [])
        .flatMap((/** @type {any} */ cell) => convertBlocks(cell.content || [], conversion))
        .filter((/** @type {Block} */ block) => block.html !== EMPTY_PARAGRAPH)
    }
    if (element.tableOfContents) conversion.warnings.add('tableOfContents')
    return []
  })
}

/** @param {any} paragraph @param {Conversion} conversion @returns {Block[]} */
function convertParagraph(paragraph, conversion) {
  const video = youtubeVideoId(paragraph)
  if (video) {
    return [
      {
        html: `<iframe class="ql-video" frameborder="0" allowfullscreen="true" src="https://www.youtube.com/embed/${video}"></iframe>`,
      },
    ]
  }

  const style = paragraph.paragraphStyle || {}
  const heading = headingTag(style.namedStyleType)
  const boldParagraph = /^HEADING_[3-6]$/.test(style.namedStyleType)

  // A soft line break (shift+enter) is a vertical tab. Quill has no line breaks
  // inside a block, so each line becomes a block of its own.
  const lines = [
    (paragraph.positionedObjectIds || [])
      .map((/** @type {string} */ id) => imageHtml(id, conversion))
      .join(''),
  ]
  for (const element of paragraph.elements || []) {
    if (element.inlineObjectElement) {
      lines[lines.length - 1] += imageHtml(element.inlineObjectElement.inlineObjectId, conversion)
      continue
    }
    const { text, style: textStyle } = readElement(element, conversion.warnings)
    text.split('\u000b').forEach((part, index) => {
      if (index > 0) lines.push('')
      const bold = !heading && (textStyle.bold || boldParagraph)
      lines[lines.length - 1] += formatText(part, { ...textStyle, bold })
    })
  }

  /** @type {string[]} */
  const classes = []
  if (ALIGNMENT_CLASS[style.alignment]) classes.push(ALIGNMENT_CLASS[style.alignment])

  if (paragraph.bullet) {
    const level = paragraph.bullet.nestingLevel || 0
    if (level > 0) classes.push(`ql-indent-${Math.min(level, 8)}`)
    const list = listTag(paragraph.bullet.listId, level, conversion.tab)
    return lines.map((line) => ({ html: wrapHtml('li', line || '<br>', classes), list }))
  }
  return lines.map((line) => ({
    html: line.trim() ? wrapHtml(heading || 'p', line, classes) : EMPTY_PARAGRAPH,
  }))
}

/** @param {string} namedStyle */
function headingTag(namedStyle) {
  if (namedStyle === 'TITLE' || namedStyle === 'HEADING_1') return 'h1'
  if (namedStyle === 'HEADING_2') return 'h2'
  return null
}

/** @param {string} listId @param {number} level @param {any} tab @returns {'ol' | 'ul'} */
function listTag(listId, level, tab) {
  const list = tab.lists && tab.lists[listId]
  const levels = (list && list.listProperties && list.listProperties.nestingLevels) || []
  const glyph = levels[level] && levels[level].glyphType
  return glyph && !['GLYPH_TYPE_UNSPECIFIED', 'NONE'].includes(glyph) ? 'ol' : 'ul'
}

/** @param {any} element @param {Set<string>} warnings @returns {{text: string, style: any}} */
function readElement(element, warnings) {
  if (element.textRun) {
    const { content, textStyle } = element.textRun
    return { text: (content || '').replace(/\n$/, ''), style: textStyle || {} }
  }
  if (element.richLink) {
    const { title, uri } = element.richLink.richLinkProperties || {}
    return {
      text: title || uri || '',
      style: { ...element.richLink.textStyle, link: { url: uri } },
    }
  }
  if (element.person) {
    // Only the visible name: the email of a mentioned person must not be published
    return { text: (element.person.personProperties || {}).name || '', style: {} }
  }
  if (element.footnoteReference) warnings.add('footnote')
  else if (element.equation) warnings.add('equation')
  else if (!element.pageBreak && !element.columnBreak) warnings.add('other')
  return { text: '', style: {} }
}

/** @param {any} object an inline or a positioned object */
function embeddedObject(object) {
  const properties = object && (object.inlineObjectProperties || object.positionedObjectProperties)
  return properties && properties.embeddedObject
}

/** @param {string} id @param {Conversion} conversion */
function imageHtml(id, { tab, imageUrls, warnings }) {
  if (!imageUrls[id]) {
    warnings.add('image')
    return ''
  }
  const object = embeddedObject(
    (tab.inlineObjects && tab.inlineObjects[id]) || (tab.positionedObjects || {})[id],
  )
  const points = object.size && object.size.width && object.size.width.magnitude
  const width = points ? ` width="${Math.round((points * 4) / 3)}"` : ''
  return `<img src="${escapeHtml(imageUrls[id])}"${width}>`
}

/** @param {any} paragraph */
function youtubeVideoId(paragraph) {
  const elements = (paragraph.elements || []).filter(
    (/** @type {any} */ element) =>
      !element.textRun || (element.textRun.content && element.textRun.content.trim()),
  )
  if (elements.length !== 1) return null
  // Text with a link stays a link; only a bare URL or a link chip becomes a video
  const { textRun, richLink } = elements[0]
  const url = richLink ? (richLink.richLinkProperties || {}).uri : textRun && textRun.content.trim()
  const match = url && url.match(YOUTUBE_URL)
  return match ? match[1] : null
}

/** @param {string} text @param {any} style */
function formatText(text, style) {
  if (!text) return ''
  let html = escapeHtml(text)
  if (style.strikethrough) html = `<s>${html}</s>`
  // Google Docs underlines links by default, the site styles them itself
  if (style.underline && !style.link) html = `<u>${html}</u>`
  if (style.italic) html = `<em>${html}</em>`
  if (style.bold) html = `<strong>${html}</strong>`
  // Apps Script has no URL class. Links inside the document have no url at all.
  const url = style.link && style.link.url
  return /^(https?:\/\/|mailto:)\S+$/i.test(url || '')
    ? `<a href="${escapeHtml(url)}" rel="noopener noreferrer" target="_blank">${html}</a>`
    : html
}

/** @param {string} text */
function escapeHtml(text) {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** @param {string} tag @param {string} content @param {string[]} classes */
function wrapHtml(tag, content, classes) {
  return `<${tag}${classes.length ? ` class="${classes.join(' ')}"` : ''}>${content}</${tag}>`
}

/** @param {Block[]} blocks */
function joinBlocks(blocks) {
  let html = ''
  /** @type {string | undefined} */
  let open
  for (const block of blocks) {
    if (block.list !== open) {
      if (open) html += `</${open}>`
      if (block.list) html += `<${block.list}>`
      open = block.list
    }
    html += block.html
  }
  return open ? `${html}</${open}>` : html
}

/**
 * Describes what a reader sees: text, formatting, links and images. The editor of the site
 * writes the same content with other tags or in another order, for example <em><strong>
 * instead of <strong><em>, and that must not look like an edit.
 * @param {string | null} html
 */
function describeContent(html) {
  /** @type {Record<string, string>} */
  const formats = { strong: 'b', b: 'b', em: 'i', i: 'i', u: 'u', s: 's', strike: 's', del: 's' }
  /** @type {{tag: string, format: string}[]} */
  const open = []
  /** @type {string[]} */
  const parts = []
  let lastFormat = ''
  const add = (/** @type {string} */ value) => {
    const format = [...new Set(open.map((item) => item.format).filter(Boolean))].sort().join()
    if (format !== lastFormat) parts.push(`{${format}}`)
    lastFormat = format
    parts.push(value)
  }
  for (const [token, close, name, attributes] of (html || '').matchAll(
    /<(\/?)([a-z][a-z0-9]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>|[^<]+|</gi,
  )) {
    if (!name) {
      add(decodeEntities(token).replace(/[\s\u00a0\ufeff]+/g, ' '))
      continue
    }
    const tag = name.toLowerCase()
    const attribute = (/** @type {string} */ key) => {
      const match = attributes.match(new RegExp(`\\s${key}\\s*=\\s*("[^"]*"|'[^']*')`, 'i'))
      return match ? decodeEntities(match[1].slice(1, -1)) : ''
    }
    if (tag === 'br') continue
    if (tag === 'img') add(`[img ${attribute('src')} ${attribute('width')}]`)
    else if (tag === 'iframe') !close && add(`[video ${attribute('src')}]`)
    else if (formats[tag] || tag === 'a' || tag === 'span') {
      if (close) {
        const index = open.map((item) => item.tag).lastIndexOf(tag)
        if (index >= 0) open.splice(index, 1)
      } else {
        const own = tag === 'a' ? `a:${attribute('href')}` : formats[tag] || ''
        const extra = attribute('style') || attribute('class')
        open.push({ tag, format: own + (tag === 'span' ? extra : '') })
      }
    } else if (!close) {
      open.length = 0
      lastFormat = ''
      const classes = (attribute('class').match(/ql-[\w-]+/g) || []).sort().join()
      parts.push(`\n<${tag} ${classes}>`)
    }
  }
  return parts.join('').trim()
}

/** @param {string} text */
function decodeEntities(text) {
  return text
    .replace(/&nbsp;/g, '\u00a0')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
}
