/**
 * Copies linked documents to the descriptions of their draft campaigns.
 *
 * Google Docs has no edit event, so one time-driven trigger, owned by a shared account, checks
 * the linked documents every minute. Coordinators don't need the document or the sidebar open.
 * The links are script properties, shared between the coordinators and the trigger.
 *
 * @typedef {{
 *   campaignId: string, title: string, tabId: string | null,
 *   status: 'active' | 'paused' | 'conflict' | 'error', lastError: string | null,
 *   warnings: string[], lastSyncedAt: string | null, attemptedAt: number,
 *   modifiedTime: string | null, written: string[], errorDetail?: string,
 * }} CampaignLink
 */

const LINK_PREFIX = 'link:'
const TIMER_PROPERTY = 'timer'
/** Same limit as the campaign form of the site */
const MAX_DESCRIPTION_LENGTH = 60000
/** The API refuses larger requests */
const MAX_REQUEST_BYTES = 100 * 1024
const RETRY_MS = 10 * 60 * 1000
const CLEANUP_MS = 60 * 60 * 1000
/** Apps Script stops a run after 6 minutes. The documents left over are handled by the next run. */
const MAX_RUN_MS = 4 * 60 * 1000

/** Run once in the script editor, signed in as the shared account */
function setUpTimer() {
  const handler = 'syncChangedDocuments'
  if (!ScriptApp.getProjectTriggers().some((item) => item.getHandlerFunction() === handler)) {
    ScriptApp.newTrigger(handler).timeBased().everyMinutes(1).create()
  }
  Logger.log(
    getPodkrepiService().hasAccess()
      ? 'The timer is running.'
      : 'The timer is running. Now sign in to Podkrepi.bg at ' + getAuthorizationUrl(),
  )
}

/** Run one of these two in the script editor, signed in as the account that runs the timer */
function setUpDevelopment() {
  setUp('https://dev.podkrepi.bg', 'webapp-dev')
}

/** Use a separate script for production: the links of a script belong to one site */
function setUpProduction() {
  setUp('https://podkrepi.bg', 'webapp')
}

/** Signs in to production and reads the campaigns. Saves no settings and starts no timer. */
function checkProduction() {
  const apiUrl = 'https://podkrepi.bg/api/v1'
  const token = exchangeGoogleToken(apiUrl)
  if (!token) return Logger.log('Sign-in failed, see the error above.')
  const result = readResponse(
    UrlFetchApp.fetch(apiUrl + '/campaign/list-all', {
      headers: { Authorization: 'Bearer ' + token.accessToken },
      muteHttpExceptions: true,
    }),
  )
  Logger.log(
    result.ok
      ? `Production access works: ${result.data.length} campaigns can be read.`
      : 'Signed in, but reading the campaigns failed: ' + result.code,
  )
}

/** @param {string} site @param {string} realm */
function setUp(site, realm) {
  const properties = PropertiesService.getScriptProperties()
  const current = properties.getProperty('SITE_URL')
  if (current && current !== site) throw new Error('This script is already set up for ' + current)
  properties.setProperties({
    API_URL: site + '/api/v1',
    SITE_URL: site,
    KEYCLOAK_REALM_URL: 'https://keycloak.podkrepi.bg/realms/' + realm,
    KEYCLOAK_CLIENT_ID: 'google-docs-addon',
    GOOGLE_SIGN_IN: 'true',
  })
  // A new token, so that a role that was just added counts
  googleSignIn.reset()
  setUpTimer()
  const result = callApi('get', '/campaign/list-all')
  Logger.log(result.ok ? 'Podkrepi.bg access works.' : 'Podkrepi.bg access failed: ' + result.code)
}

/** Called by the timer */
function syncChangedDocuments() {
  // Another run is still busy, or a coordinator is syncing by hand
  withScriptLock(0, () => {
    const started = Date.now()
    const timer = readTimer()
    let error = null
    try {
      if (!getPodkrepiService().hasAccess()) {
        error = 'not_connected'
      } else {
        const cleanup = started - (timer.cleanedAt || 0) >= CLEANUP_MS
        if (cleanup && pausePublished()) timer.cleanedAt = started
        for (const { docId, link, modifiedTime } of findChangedDocuments()) {
          if (Date.now() - started > MAX_RUN_MS) break
          syncDocument(docId, link, { modifiedTime })
        }
      }
    } catch (exception) {
      console.error(exception)
      error = 'google_unavailable'
    }
    saveProperty(TIMER_PROPERTY, { ...timer, ranAt: started, error })
  })
}

/** Links whose document changed since the last sync, and failed ones that are due for a retry */
function findChangedDocuments() {
  const links = Object.entries(readLinks()).filter(([, link]) =>
    ['active', 'error'].includes(link.status),
  )
  if (!links.length) return []
  const files = googleFetchAll(
    links.map(
      ([docId]) =>
        `https://www.googleapis.com/drive/v3/files/${docId}?fields=modifiedTime&supportsAllDrives=true`,
    ),
  )
  return links
    .map(([docId, link], index) => ({
      docId,
      link,
      modifiedTime: files[index].ok ? files[index].data.modifiedTime : null,
    }))
    .filter(({ link, modifiedTime }) => {
      const retry = Date.now() - link.attemptedAt >= RETRY_MS
      if (link.status === 'error' || !modifiedTime) return retry
      return modifiedTime !== link.modifiedTime
    })
}

/** Stops checking documents of campaigns that were published or deleted. False if it failed. */
function pausePublished() {
  const campaigns = callApi('get', '/campaign/list-all')
  if (!campaigns.ok) return false
  const drafts = new Set(
    campaigns.data
      .filter((/** @type {any} */ campaign) => campaign.state === 'draft')
      .map((/** @type {any} */ campaign) => campaign.id),
  )
  for (const [docId, link] of Object.entries(readLinks())) {
    if (!drafts.has(link.campaignId) && link.status !== 'paused') {
      saveLink(docId, { ...link, status: 'paused', lastError: null })
    }
  }
  return true
}

/**
 * Must be called with the script lock.
 * @param {string} docId
 * @param {CampaignLink} link
 * @param {{modifiedTime?: string | null, overwrite?: boolean}} options overwrite replaces a
 *   description that was edited on the site
 * @returns {CampaignLink}
 */
function syncDocument(docId, link, options) {
  try {
    return copyDocument(docId, link, options)
  } catch (error) {
    // One broken document must not stop the others
    console.error(error)
    // Read again: the run may have saved the text that it was about to write
    return saveLink(docId, {
      ...(readLink(docId) || link),
      status: 'error',
      lastError: 'unexpected_error',
      errorDetail: describeError(error),
      attemptedAt: Date.now(),
    })
  }
}

/** Without the paths of addresses, because Google's image links work for anybody. @param {any} error */
function describeError(error) {
  return String(error).replace(/(https?:\/\/[^/\s]+)\S*/g, '$1').slice(0, 300)
}

/** @param {string} docId @param {CampaignLink} link @param {{modifiedTime?: string | null, overwrite?: boolean}} options @returns {CampaignLink} */
function copyDocument(docId, link, { modifiedTime = null, overwrite = false }) {
  const update = (/** @type {Partial<CampaignLink>} */ changes) =>
    (link = saveLink(docId, { ...link, attemptedAt: Date.now(), errorDetail: '', ...changes }))
  const fail = (/** @type {string} */ code) => update({ status: 'error', lastError: code })

  const campaign = readCampaign(link.campaignId)
  if (!campaign.ok) return fail(campaign.code)
  if (campaign.data.state !== 'draft') return update({ status: 'paused', lastError: null })
  if (!overwrite && !link.written.includes(fingerprint(campaign.data.description))) {
    return update({ status: 'conflict', lastError: null })
  }

  const document = readDocument(docId)
  if (!document.ok) return fail(document.code)
  const tab = findDocumentTab(document.data, link.tabId)
  if (!tab) return fail('tab_not_found')

  const images = copyImages(findImages(tab), campaign.data)
  if (!images.ok) return fail(images.code)
  const { html, warnings } = convertTab(tab, images.data)
  // An emptied document is more likely a mistake than a wish to delete the campaign text
  if (!html && describeContent(campaign.data.description)) return fail('document_empty')
  const size = Utilities.newBlob(JSON.stringify({ description: html })).getBytes().length
  if (html.length > MAX_DESCRIPTION_LENGTH || size > MAX_REQUEST_BYTES) {
    return fail('document_too_long')
  }

  const written = fingerprint(html)
  if (written !== fingerprint(campaign.data.description)) {
    // Reading the document takes a while. Look again, so that a campaign published
    // or edited in the meantime is not overwritten.
    const latest = readCampaign(link.campaignId)
    if (!latest.ok) return fail(latest.code)
    if (latest.data.state !== 'draft') return update({ status: 'paused', lastError: null })
    if (latest.data.description !== campaign.data.description) {
      return update({ status: 'conflict', lastError: null })
    }
    // Remember the new text first. If the answer of the API gets lost,
    // our own text must not look like an edit made on the site.
    update({ written: [...link.written.slice(-1), written] })
    const saved = callApi('patch', '/campaign/' + link.campaignId, { description: html })
    if (!saved.ok) return fail(saved.code)
  }
  deleteUnusedImages(campaign.data.campaignFiles || [], html)
  return update({
    status: 'active',
    lastError: null,
    lastSyncedAt: new Date().toISOString(),
    title: campaign.data.title,
    written: [written],
    warnings,
    modifiedTime,
  })
}

/** @param {string} campaignId */
function readCampaign(campaignId) {
  return callApi('get', '/campaign/byId/' + campaignId)
}

/** @param {string} docId @returns {ApiResult} */
function readDocument(docId) {
  // Suggestions that nobody has accepted yet must not reach the site
  const [result] = googleFetchAll([
    `https://docs.googleapis.com/v1/documents/${docId}?includeTabsContent=true&suggestionsViewMode=PREVIEW_WITHOUT_SUGGESTIONS`,
  ])
  return result
}

/**
 * Google's image links expire after 30 minutes, so the images are uploaded to the campaign.
 * The hash in the file name finds the ones that are already there.
 * @param {Record<string, string>} images Google's addresses by object ID
 * @param {any} campaign
 * @returns {{ok: true, data: Record<string, string>} | {ok: false, code: string}} site addresses
 */
function copyImages(images, campaign) {
  const ids = Object.keys(images)
  if (!ids.length) return { ok: true, data: {} }
  /** @type {Record<string, string>} */
  const fileIds = {}
  for (const file of campaign.campaignFiles || []) fileIds[file.filename] = file.id

  /** @type {Record<string, string>} */
  const urls = {}
  const responses = UrlFetchApp.fetchAll(
    ids.map((id) => ({ url: images[id], muteHttpExceptions: true })),
  )
  for (const [index, response] of responses.entries()) {
    if (response.getResponseCode() !== 200) return { ok: false, code: 'google_unavailable' }
    const original = response.getBlob()
    // The API accepts only these two types
    const accepted = ['image/png', 'image/jpeg'].includes(original.getContentType() || '')
    let image = original
    try {
      if (!accepted) image = original.getAs('image/png')
    } catch (error) {
      // Left out, and the sidebar says so. Trying again would not help.
      console.warn(`Can't convert ${original.getContentType()}: ${error}`)
      continue
    }
    const extension = image.getContentType() === 'image/jpeg' ? '.jpg' : '.png'
    const name = sha256(original.getBytes()) + extension
    if (!fileIds[name]) {
      const uploaded = callApi('post', '/campaign-file/' + campaign.id, {
        file: image.setName(name),
        // The site shows files with the role campaignPhoto in the photo gallery as well
        roles: 'document',
      })
      if (!uploaded.ok) return uploaded
      fileIds[name] = uploaded.data[0]
    }
    urls[ids[index]] = `${getConfig().siteUrl}/api/v1/campaign-file/${fileIds[name]}`
  }
  return { ok: true, data: urls }
}

/**
 * Deletes images that were removed from the document. Only the add-on names files after their
 * hash, so files added on the site stay. A failed delete is tried again at the next sync.
 * @param {{id: string, filename: string}[]} files files of the campaign before this sync
 * @param {string} html the saved description
 */
function deleteUnusedImages(files, html) {
  for (const { id, filename } of files) {
    if (/^[0-9a-f]{64}\.(png|jpg)$/.test(filename) && !html.includes(id)) {
      callApi('delete', '/campaign-file/' + id)
    }
  }
}

/** @param {string[]} urls @returns {ApiResult[]} */
function googleFetchAll(urls) {
  const headers = { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }
  return UrlFetchApp.fetchAll(
    urls.map((url) => ({ url, headers, muteHttpExceptions: true })),
  ).map((response) => {
    const status = response.getResponseCode()
    if (status === 200) return { ok: true, data: JSON.parse(response.getContentText()) }
    console.warn(`Google responded with ${status}: ${response.getContentText().slice(0, 500)}`)
    return { ok: false, code: [403, 404].includes(status) ? 'document_not_accessible' : 'google_unavailable' }
  })
}

/** @param {string | null} html */
function fingerprint(html) {
  return sha256(Utilities.newBlob(describeContent(html)).getBytes())
}

/** @param {number[]} bytes */
function sha256(bytes) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, bytes)
    .map((byte) => (byte & 255).toString(16).padStart(2, '0'))
    .join('')
}

/**
 * @template T
 * @param {number} waitMs
 * @param {() => T} action
 * @returns {T | null} null when the lock is taken
 */
function withScriptLock(waitMs, action) {
  const lock = LockService.getScriptLock()
  if (!lock.tryLock(waitMs)) return null
  try {
    return action()
  } finally {
    lock.releaseLock()
  }
}

/** @returns {Record<string, CampaignLink>} by document ID */
function readLinks() {
  const properties = PropertiesService.getScriptProperties().getProperties()
  return Object.fromEntries(
    Object.keys(properties)
      .filter((key) => key.startsWith(LINK_PREFIX))
      .map((key) => [key.slice(LINK_PREFIX.length), JSON.parse(properties[key])]),
  )
}

/** @param {string} docId @returns {CampaignLink | null} */
function readLink(docId) {
  return JSON.parse(PropertiesService.getScriptProperties().getProperty(LINK_PREFIX + docId) || 'null')
}

/** @param {string} docId @param {CampaignLink} link */
function saveLink(docId, link) {
  saveProperty(LINK_PREFIX + docId, link)
  return link
}

/** @returns {{ranAt?: number, cleanedAt?: number, error?: string | null}} */
function readTimer() {
  return JSON.parse(PropertiesService.getScriptProperties().getProperty(TIMER_PROPERTY) || '{}')
}

/** @param {string} key @param {object} value */
function saveProperty(key, value) {
  PropertiesService.getScriptProperties().setProperty(key, JSON.stringify(value))
}
