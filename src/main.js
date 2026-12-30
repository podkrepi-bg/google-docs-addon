function onInstall() {
  onOpen()
}

function onOpen() {
  DocumentApp.getUi().createAddonMenu().addItem('Кампания / Campaign', 'showSidebar').addToUi()
}

function showSidebar() {
  DocumentApp.getUi().showSidebar(
    HtmlService.createHtmlOutputFromFile('sidebar').setTitle('Podkrepi.bg'),
  )
}

/** Settings are script properties, so the same code serves the dev and production scripts */
function getConfig() {
  const properties = PropertiesService.getScriptProperties().getProperties()
  const read = (/** @type {string} */ name) => {
    if (!properties[name]) throw new Error(`Script property ${name} is missing, see README.md`)
    return properties[name].replace(/\/$/, '')
  }
  return {
    apiUrl: read('API_URL'),
    siteUrl: read('SITE_URL'),
    keycloakRealmUrl: read('KEYCLOAK_REALM_URL'),
    keycloakClientId: read('KEYCLOAK_CLIENT_ID'),
  }
}

// Functions below are called by the sidebar

function getState() {
  const document = DocumentApp.getActiveDocument()
  const connected = getPodkrepiService().hasAccess()
  return {
    connected,
    authorizationUrl: connected ? null : getAuthorizationUrl(),
    siteUrl: getConfig().siteUrl,
    locale: Session.getActiveUserLocale(),
    title: document.getName(),
    tabs: listTabs(document.getTabs(), 0),
    activeTabId: document.getActiveTab().getId(),
    link: connected ? getLink() : null,
    syncAccount: PropertiesService.getScriptProperties().getProperty('SYNC_ACCOUNT') || '',
  }
}

function isConnected() {
  return getPodkrepiService().hasAccess()
}

/** The link of this document with the current state of its campaign */
function getLink() {
  return withErrorCode(() => {
    const docId = activeDocumentId()
    const link = readLink(docId)
    if (!link) return { ok: false, code: 'document_not_linked' }
    const campaign = readCampaign(link.campaignId)
    if (!campaign.ok) return campaign
    const { id, title, state } = campaign.data
    const timer = readTimer()
    const longAgo = (/** @type {number} */ time) => Date.now() - time > 15 * 60 * 1000
    const timerProblem = longAgo(timer.ranAt || 0) || Boolean(timer.error)

    const { lastError, errorDetail, warnings, seenAt } = readStates()[docId] || {}
    let error = lastError
    // The timer finds only the documents that its account can open
    const unseen = link.lastSyncedAt && longAgo(Date.parse(link.lastSyncedAt)) && longAgo(seenAt || 0)
    if (link.status === 'active' && !error && !timerProblem && unseen) error = 'document_not_accessible'
    return {
      ok: true,
      data: {
        // The timer notices a published campaign only when it next looks at it
        status: state !== 'draft' ? 'paused' : error ? 'error' : link.status,
        lastError: error || null,
        errorDetail: (error && errorDetail) || '',
        lastSyncedAt: link.lastSyncedAt,
        warnings: warnings || [],
        timerProblem,
        campaign: { id, title, state },
      },
    }
  })
}

/** @param {() => ApiResult} action @returns {ApiResult} */
function withErrorCode(action) {
  try {
    return action()
  } catch (/** @type {any} */ error) {
    console.error(error)
    return { ok: false, code: error.code || 'unexpected_error' }
  }
}

/** Draft campaigns that have no document yet */
function getCampaignOptions() {
  const campaigns = callApi('get', '/campaign/list-all')
  if (!campaigns.ok) return campaigns
  const linked = Object.values(readStates()).map((state) => state.campaignId)
  return {
    ok: true,
    data: campaigns.data
      .filter((/** @type {any} */ item) => item.state === 'draft' && !linked.includes(item.id))
      .map((/** @type {any} */ item) => ({ id: item.id, name: item.title })),
  }
}

/** The lists contain personal data, so only names and IDs are passed to the sidebar */
function getFormOptions() {
  const [types, beneficiaries, organizers] = callApiAll([
    '/campaign-types',
    '/beneficiary/list',
    '/organizer/list',
  ])
  const failed = [types, beneficiaries, organizers].find((result) => !result.ok)
  if (failed) return failed
  const options = (/** @type {any} */ result, /** @type {(item: any) => string} */ name) =>
    result.data
      .map((/** @type {any} */ item) => ({ id: item.id, name: name(item) }))
      .sort((/** @type {any} */ a, /** @type {any} */ b) => a.name.localeCompare(b.name, 'bg'))
  return {
    ok: true,
    data: {
      types: options(types, (type) => type.name),
      beneficiaries: options(
        beneficiaries,
        (item) => (item.company && item.company.companyName) || personName(item.person),
      ),
      organizers: options(organizers, (item) => personName(item.person)),
    },
  }
}

/** @param {{title: string, campaignTypeId: string, beneficiaryId: string, organizerId: string, targetAmount: number, tabId: string}} form */
function createCampaign({ tabId, ...form }) {
  return withErrorCode(() => {
    if (readLink(activeDocumentId())) return { ok: false, code: 'document_already_linked' }
    // The signed-in user becomes the coordinator
    const created = callApi('post', '/campaign/create-campaign', {
      ...form,
      slug: createSlug(form.title),
      essence: '',
      description: '',
      targetAmount: Math.round(form.targetAmount * 100),
      currency: 'EUR',
      state: 'draft',
    })
    return created.ok ? startSync(created.data, tabId) : created
  })
}

/** @param {string} campaignId @param {string} tabId */
function linkCampaign(campaignId, tabId) {
  return withErrorCode(() => {
    if (readLink(activeDocumentId())) return { ok: false, code: 'document_already_linked' }
    // If the cache was just lost this misses a link. The two documents then end in a conflict.
    if (Object.values(readStates()).some((state) => state.campaignId === campaignId)) {
      return { ok: false, code: 'campaign_already_linked' }
    }
    const campaign = readCampaign(campaignId)
    if (!campaign.ok) return campaign
    if (campaign.data.state !== 'draft') return { ok: false, code: 'campaign_not_draft' }
    return startSync(campaign.data, tabId)
  })
}

/** @param {any} campaign @param {string} tabId @returns {ApiResult} */
function startSync(campaign, tabId) {
  saveLink(activeDocumentId(), {
    campaignId: campaign.id,
    tabId,
    status: 'active',
    lastSyncedAt: null,
    // The coordinator agreed to replace this text
    written: [fingerprint(campaign.description)],
  })
  const synced = syncNow(false)
  // When the timer is busy, it will do the first sync a minute later
  return synced.ok ? synced : getLink()
}

/** @param {boolean} overwrite replace a description that was edited on the site @returns {ApiResult} */
function syncNow(overwrite) {
  return withErrorCode(() => {
    const docId = activeDocumentId()
    const done = withScriptLock(20000, () => {
      const link = readLink(docId)
      if (link) syncDocument(docId, link, { overwrite })
      return true
    })
    return done ? getLink() : { ok: false, code: 'busy' }
  })
}

/** The campaign stays as it is. @returns {ApiResult} */
function unlinkCampaign() {
  return withErrorCode(() => {
    const done = withScriptLock(20000, () => {
      deleteLink(activeDocumentId())
      return true
    })
    return done ? { ok: true, data: null } : { ok: false, code: 'busy' }
  })
}

function activeDocumentId() {
  return DocumentApp.getActiveDocument().getId()
}

/** The same address that the campaign form of the site would create. @param {string} title */
function createSlug(title) {
  const cyrillic = 'абвгдежзийклмнопрстуфхцчшщъыьэюя'
  const latin =
    'a b v g d e zh z i j k l m n o p r s t u f h c ch sh sh u y  e yu ya'.split(' ')
  return title
    .toLowerCase()
    .replace(/[а-я]/g, (letter) => latin[cyrillic.indexOf(letter)])
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/[\s-]+/g, '-')
}

/**
 * @param {GoogleAppsScript.Document.Tab[]} tabs
 * @param {number} depth
 * @returns {{id: string, name: string}[]}
 */
function listTabs(tabs, depth) {
  return tabs.flatMap((tab) => [
    { id: tab.getId(), name: '– '.repeat(depth) + tab.getTitle() },
    ...listTabs(tab.getChildTabs(), depth + 1),
  ])
}

/** @param {{firstName: string, lastName: string} | null} person */
function personName(person) {
  return person ? `${person.firstName} ${person.lastName}` : '?'
}
