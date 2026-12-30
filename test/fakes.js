const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const FILES = ['main.js', 'auth.js', 'api.js', 'converter.js', 'links.js', 'sync.js']

/** Loads the Apps Script files, which share one global scope, with a fake Google and Podkrepi.bg */
function load({ connected = true, campaigns = {}, documents = {} } = {}) {
  const world = {
    campaigns,
    documents, // by ID: {modifiedTime, body} where body is a Docs API response
    connected,
    requests: [],
    uploads: 0,
    cache: {},
    pageSize: 100,
    log: [],
    googleUser: { sub: '1', email: 'a@example.org', name: 'A', picture: 'https://picture/a' },
    lockTaken: false,
    respond: null, // overrides the answer of the API
    beforeDocumentRead: () => {},
    now: Date.parse('2027-01-10T10:00:00Z'),
    properties: {
      API_URL: 'https://site/api/v1/',
      SITE_URL: 'https://site',
      KEYCLOAK_REALM_URL: 'https://keycloak/realms/webapp',
      KEYCLOAK_CLIENT_ID: 'google-docs-addon',
    },
  }
  const oauth = { payloadHandler: null, verifier: null }
  const service = new Proxy(oauth, {
    get(target, name) {
      if (name === 'hasAccess') return () => world.connected
      if (name === 'getAccessToken') return () => 'token'
      if (name === 'getAuthorizationUrl') return () => 'https://login/' + target.verifier
      if (name === 'setCodeVerififer') return (value) => ((target.verifier = value), service)
      if (name === 'setTokenPayloadHandler') return (value) => ((target.payloadHandler = value), service)
      return name in target ? target[name] : () => service
    },
  })
  const blob = (data, type = 'text/plain', name = '') => ({
    getBytes: () => [...Buffer.from(data)],
    getContentType: () => type,
    getAs: (other) => {
      if (type === 'image/heic') throw new Error('Unsupported conversion')
      return blob(data, other)
    },
    setName: (value) => blob(data, type, value),
    getName: () => name,
  })

  function answer(url, { method = 'get', payload }) {
    if (url.startsWith('https://image/')) return [200, '', blob(url, { gif: 'image/gif', heic: 'image/heic' }[url.split('.').pop()] || 'image/png')]
    if (url.startsWith('https://www.googleapis.com/drive/v3/files?')) {
      const wanted = [...new URL(url).searchParams.get('q').matchAll(/key='status' and value='(\w+)'/g)].map((match) => match[1])
      const files = Object.entries(world.documents)
        .filter(([, document]) => !document.notShared && wanted.includes((document.appProperties || {}).status))
        .map(([id, { modifiedTime, appProperties }]) => ({ id, modifiedTime, appProperties }))
      const start = Number(new URL(url).searchParams.get('pageToken') || 0)
      const end = start + world.pageSize
      return [200, { files: files.slice(start, end), nextPageToken: end < files.length ? String(end) : undefined }]
    }
    const google = url.match(/googleapis\.com\/(?:drive\/v3\/files|v1\/documents)\/([\w-]+)\?/)
    if (google) {
      const document = world.documents[google[1]]
      if (!document) return [404, '{}']
      if (url.includes('docs.')) {
        world.beforeDocumentRead()
        return [200, document.body]
      }
      if (method === 'patch') {
        if (document.readOnly) return [403, '{}']
        const properties = { ...document.appProperties, ...JSON.parse(payload).appProperties }
        document.appProperties = Object.fromEntries(Object.entries(properties).filter(([, value]) => value !== null))
        for (const [key, value] of Object.entries(document.appProperties)) {
          if (Buffer.byteLength(key + value) > 124) return [400, 'Property too long: ' + key]
        }
        // The worst case: Google counts a property as a modification
        document.modifiedTime += 'p'
      }
      return [200, { appProperties: document.appProperties }]
    }
    if (url.endsWith('/oauth2/v3/userinfo')) return [200, world.googleUser]
    const route = url.replace(/^https:\/\/(site|podkrepi\.bg)\/api\/v1/, '')
    if (world.respond) {
      const response = world.respond(method, route)
      if (response) return response
    }
    if (route === '/campaign/list-all') return [200, Object.values(world.campaigns)]
    if (route === '/campaign/create-campaign') {
      const campaign = { ...JSON.parse(payload), id: 'new', campaignFiles: [] }
      world.campaigns.new = campaign
      return [201, campaign]
    }
    if (method === 'delete') {
      for (const campaign of Object.values(world.campaigns)) {
        campaign.campaignFiles = campaign.campaignFiles.filter((file) => '/campaign-file/' + file.id !== route)
      }
      return [200, {}]
    }
    if (route.startsWith('/campaign-file/')) {
      const campaign = world.campaigns[route.split('/')[2]]
      const file = { id: 'file' + ++world.uploads, filename: payload.file.getName(), role: payload.roles }
      campaign.campaignFiles.push(file)
      return [201, [file.id]]
    }
    const campaign = world.campaigns[route.replace('/campaign/', '').replace('byId/', '')]
    if (!campaign) return [404, { message: 'No campaign record' }]
    if (method === 'patch') Object.assign(campaign, JSON.parse(payload))
    return [200, campaign]
  }
  const fetch = (url, options = {}) => {
    if (url.startsWith('https://broken/')) throw new Error('Not permitted: ' + url)
    world.requests.push({ url, ...options })
    const [status, body, image] = answer(url, options)
    return {
      getResponseCode: () => status,
      getContentText: () => (typeof body === 'string' ? body : JSON.stringify(body)),
      getBlob: () => image,
    }
  }
  const lock = {
    tryLock: () => !world.lockTaken && (world.lockTaken = true),
    releaseLock: () => (world.lockTaken = false),
  }
  const cache = (prefix) => ({
    get: (key) => world.cache[prefix + key] ?? null,
    put: (key, value) => (world.cache[prefix + key] = value),
    remove: (key) => delete world.cache[prefix + key],
  })
  const context = vm.createContext({
    console: { error() {}, warn() {} },
    OAuth2: { createService: () => service },
    CacheService: { getUserCache: () => cache('user:'), getScriptCache: () => cache('script:') },
    LockService: { getUserLock() {}, getScriptLock: () => lock },
    PropertiesService: {
      getUserProperties() {},
      getScriptProperties: () => ({
        getProperties: () => ({ ...world.properties }),
        getProperty: (key) => world.properties[key] ?? null,
        setProperty: (key, value) => (world.properties[key] = value),
        deleteProperty: (key) => delete world.properties[key],
      }),
    },
    Utilities: {
      getUuid: () => crypto.randomUUID(),
      newBlob: (text) => blob(text),
      DigestAlgorithm: {},
      // Apps Script bytes are signed
      computeDigest: (_, bytes) => [...new Int8Array(createHash('sha256').update(Buffer.from(bytes)).digest())],
    },
    Logger: { log: (message) => world.log.push(message) },
    ScriptApp: { getOAuthToken: () => 'google-token' },
    DocumentApp: { getActiveDocument: () => ({ getId: () => 'doc-1' }) },
    UrlFetchApp: { fetch, fetchAll: (all) => all.map((request) => fetch(request.url, request)) },
  })
  vm.runInContext('Date.now = () => now()', Object.assign(context, { now: () => world.now }))
  for (const file of FILES) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../src', file), 'utf8'), context)
  }
  return { context, world, oauth }
}

const text = (content, textStyle = {}) => ({ textRun: { content, textStyle } })
const paragraph = (content, extra = {}) => ({
  paragraph: { elements: [text(content + '\n')], ...extra },
})
const LISTS = {
  bullets: { listProperties: { nestingLevels: [{ glyphSymbol: '●' }, { glyphSymbol: '○' }] } },
  numbers: { listProperties: { nestingLevels: [{ glyphType: 'DECIMAL' }] } },
}
const documentOf = (...content) => ({
  tabs: [{ tabProperties: { tabId: 't.0' }, documentTab: { body: { content }, lists: LISTS } }],
})
const inlineImage = (contentUri) => ({
  inlineObjectProperties: {
    embeddedObject: { imageProperties: { contentUri }, size: { width: { magnitude: 75 } } },
  },
})
/** Objects from another vm context have other prototypes */
const plain = (value) => JSON.parse(JSON.stringify(value))

module.exports = { load, text, paragraph, documentOf, inlineImage, plain }
