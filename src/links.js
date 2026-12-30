/**
 * Which document belongs to which campaign.
 *
 * A link is stored on the Google Drive file of the document, in properties that only this add-on
 * can read. One search finds all linked documents, also those linked by other coordinators, as
 * long as the account that searches can open them.
 *
 * What changes at every run is kept in the cache instead, because saving a property can change
 * the modified time of the file. The cache may be lost at any time: the documents are then
 * compared with their campaigns once more.
 *
 * @typedef {{
 *   campaignId: string, tabId: string | null, status: 'active' | 'paused' | 'conflict',
 *   written: string[], lastSyncedAt: string | null,
 * }} CampaignLink written has fingerprints of the last texts that the add-on saved
 * @typedef {{docId: string, link: CampaignLink, modifiedTime: string}} LinkedDocument
 * @typedef {{
 *   campaignId?: string, modifiedTime?: string, attemptedAt?: number, seenAt?: number,
 *   lastError?: string | null, errorDetail?: string, warnings?: string[],
 * }} DocumentState
 */

const DRIVE_FILES = 'https://www.googleapis.com/drive/v3/files'
const STATES_CACHE = 'documents'
/** The longest that Apps Script allows. Each run of the timer starts it again. */
const STATES_CACHE_SECONDS = 6 * 60 * 60
/** Links were script properties before */
const OLD_LINK_PREFIX = 'link:'

/** Links that are not paused. @returns {LinkedDocument[]} */
function findLinkedDocuments() {
  const query =
    "trashed = false and (appProperties has { key='status' and value='active' }" +
    " or appProperties has { key='status' and value='conflict' })"
  /** @type {LinkedDocument[]} */
  const documents = []
  let pageToken = ''
  do {
    const page = callGoogle(
      'get',
      `${DRIVE_FILES}?q=${encodeURIComponent(query)}&corpora=allDrives` +
        '&includeItemsFromAllDrives=true&supportsAllDrives=true&pageSize=1000' +
        '&fields=nextPageToken,incompleteSearch,files(id,modifiedTime,appProperties)' +
        (pageToken && `&pageToken=${encodeURIComponent(pageToken)}`),
    )
    if (!page.ok) throw codedError(page.code)
    if (page.data.incompleteSearch) console.warn('Google Drive did not search all shared drives')
    for (const { id, modifiedTime, appProperties } of page.data.files) {
      const link = parseLink(id, appProperties)
      if (link) documents.push({ docId: id, link, modifiedTime })
    }
    pageToken = page.data.nextPageToken || ''
  } while (pageToken)
  return documents
}

/** @param {string} docId @returns {CampaignLink | null} */
function readLink(docId) {
  const file = callGoogle('get', `${DRIVE_FILES}/${docId}?fields=appProperties&supportsAllDrives=true`)
  if (!file.ok) throw codedError(file.code)
  return parseLink(docId, file.data.appProperties)
}

/** @param {string} docId @param {CampaignLink} link */
function saveLink(docId, link) {
  const [written, previouslyWritten = null] = [...link.written].reverse()
  saveFileProperties(docId, {
    docId,
    campaignId: link.campaignId,
    tabId: link.tabId,
    status: link.status,
    lastSyncedAt: link.lastSyncedAt,
    written,
    previouslyWritten,
  })
  return link
}

/** @param {string} docId */
function deleteLink(docId) {
  saveFileProperties(docId, {
    docId: null,
    campaignId: null,
    tabId: null,
    status: null,
    lastSyncedAt: null,
    written: null,
    previouslyWritten: null,
  })
  const states = readStates()
  delete states[docId]
  saveStates(states)
}

/** @param {string} docId @param {Record<string, string | null> | undefined} properties @returns {CampaignLink | null} */
function parseLink(docId, properties) {
  // A copy of a linked document has the same properties, and must not write to the campaign
  if (!properties || properties.docId !== docId) return null
  return {
    campaignId: String(properties.campaignId),
    tabId: properties.tabId || null,
    status: /** @type {CampaignLink['status']} */ (properties.status),
    lastSyncedAt: properties.lastSyncedAt || null,
    written: /** @type {string[]} */ ([properties.previouslyWritten, properties.written].filter(Boolean)),
  }
}

/** Null removes a property. Google allows 124 bytes for a name and its value.
 * @param {string} docId @param {Record<string, string | null>} appProperties */
function saveFileProperties(docId, appProperties) {
  const saved = callGoogle('patch', `${DRIVE_FILES}/${docId}?fields=id&supportsAllDrives=true`, {
    appProperties,
  })
  if (!saved.ok) throw codedError(saved.code)
}

/** @returns {Record<string, DocumentState>} by document ID */
function readStates() {
  return JSON.parse(CacheService.getScriptCache().get(STATES_CACHE) || '{}')
}

/** @param {Record<string, DocumentState>} states */
function saveStates(states) {
  CacheService.getScriptCache().put(STATES_CACHE, JSON.stringify(states), STATES_CACHE_SECONDS)
}

/** Must be called with the script lock. @param {string} docId @param {DocumentState} changes */
function saveState(docId, changes) {
  const states = readStates()
  states[docId] = { ...states[docId], ...changes }
  saveStates(states)
}

/** Remembers which documents the timer can open. @param {LinkedDocument[]} documents */
function markSeen(documents) {
  const now = Date.now()
  const states = readStates()
  for (const { docId, link } of documents) {
    states[docId] = { ...states[docId], campaignId: link.campaignId, seenAt: now }
  }
  // A new link can take a while to show up in the search
  const recent = Object.entries(states).filter(
    ([, state]) => now - Math.max(state.seenAt || 0, state.attemptedAt || 0) < 60 * 60 * 1000,
  )
  saveStates(Object.fromEntries(recent))
}

/** Moves the links of earlier versions. One that fails stays, and is tried again at the next setup. */
function moveLinksToDrive() {
  const properties = PropertiesService.getScriptProperties()
  for (const [key, value] of Object.entries(properties.getProperties())) {
    if (!key.startsWith(OLD_LINK_PREFIX)) continue
    const docId = key.slice(OLD_LINK_PREFIX.length)
    try {
      const { campaignId, tabId, status, written, lastSyncedAt } = JSON.parse(value)
      if (!readLink(docId)) {
        saveLink(docId, {
          campaignId,
          tabId,
          status: status === 'error' ? 'active' : status,
          written,
          lastSyncedAt,
        })
      }
      properties.deleteProperty(key)
      Logger.log('Moved the link of document ' + docId)
    } catch (/** @type {any} */ error) {
      Logger.log(`Could not move the link of document ${docId}: ${error.code || error}`)
    }
  }
}

/** @param {'get' | 'patch'} method @param {string} url @param {object} [body] @returns {ApiResult} */
function callGoogle(method, url, body) {
  const response = UrlFetchApp.fetch(url, {
    method,
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
    muteHttpExceptions: true,
    ...(body && { contentType: 'application/json', payload: JSON.stringify(body) }),
  })
  const status = response.getResponseCode()
  const text = response.getContentText()
  if (status === 200) return { ok: true, data: JSON.parse(text) }
  console.warn(`Google responded with ${status}: ${text.slice(0, 500)}`)
  // Google also answers 403 when there are too many requests
  if (![403, 404].includes(status) || /rateLimitExceeded/i.test(text)) {
    return { ok: false, code: 'google_unavailable' }
  }
  const readOnly = method === 'patch' && status === 403
  return { ok: false, code: readOnly ? 'document_not_editable' : 'document_not_accessible' }
}

/** @param {string} code */
function codedError(code) {
  return Object.assign(new Error(code), { code })
}
