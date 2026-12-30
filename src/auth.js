/** Sign-in on the Podkrepi.bg Keycloak page. The add-on never sees the password. */
function getPodkrepiService() {
  if (usesGoogleSignIn()) return googleSignIn
  const { keycloakRealmUrl, keycloakClientId } = getConfig()
  const endpoint = keycloakRealmUrl + '/protocol/openid-connect'
  return (
    OAuth2.createService('podkrepi')
      .setAuthorizationBaseUrl(endpoint + '/auth')
      .setTokenUrl(endpoint + '/token')
      .setClientId(keycloakClientId)
      .setCallbackFunction('onAuthorized')
      // User properties: document properties are visible to everybody who edits the document
      .setPropertyStore(PropertiesService.getUserProperties())
      // Two sidebars must not refresh the same token at once
      .setLock(LockService.getUserLock())
      .setScope('openid profile email offline_access')
      // A public client has no secret, and the library would send "undefined"
      .setTokenPayloadHandler((/** @type {Record<string, string>} */ payload) => {
        delete payload.client_secret
        return payload
      })
  )
}

function getAuthorizationUrl() {
  // Signing in on the site with the same Google account creates the user
  if (usesGoogleSignIn()) return getConfig().siteUrl + '/login'
  // The library's own generateCodeVerifier() uses Math.random(). UUIDs come from a secure source.
  const verifier = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '')
  return getPodkrepiService()
    .setCodeVerififer(verifier) // spelled like this in the library
    .getAuthorizationUrl()
}

/** @param {object} request */
function onAuthorized(request) {
  const authorized = getPodkrepiService().handleCallback(request)
  return HtmlService.createHtmlOutput(
    authorized
      ? '<p>Свързано с Podkrepi.bg. Можете да затворите този прозорец.</p><script>window.top.close()</script>'
      : '<p>Достъпът беше отказан. Можете да затворите този прозорец.</p>',
  )
}

/** Ends the session in Keycloak as well, so that a copied token stops working */
function disconnect() {
  const service = getPodkrepiService()
  const token = service.getToken()
  try {
    if (token && token.refresh_token) {
      const { keycloakRealmUrl, keycloakClientId } = getConfig()
      UrlFetchApp.fetch(keycloakRealmUrl + '/protocol/openid-connect/revoke', {
        method: 'post',
        payload: {
          client_id: keycloakClientId,
          token: token.refresh_token,
          token_type_hint: 'refresh_token',
        },
        muteHttpExceptions: true,
      })
    }
  } finally {
    service.reset()
  }
}

/**
 * Signs in without a Keycloak client for the add-on. The API exchanges the Google token of the
 * script for a Podkrepi.bg token, like the Google button of the site does. That Google token can
 * also read the documents of the user, which is accepted because the add-on is internal.
 */
function usesGoogleSignIn() {
  return PropertiesService.getScriptProperties().getProperty('GOOGLE_SIGN_IN') === 'true'
}

const GOOGLE_SIGN_IN_CACHE = 'podkrepi-token'

/** Has the methods of the OAuth2 service that the add-on uses */
const googleSignIn = {
  hasAccess: () => Boolean(googleSignIn.getAccessToken()),
  getAccessToken() {
    const cache = CacheService.getUserCache()
    const cached = cache.get(GOOGLE_SIGN_IN_CACHE)
    if (cached) return cached
    const token = exchangeGoogleToken(getConfig().apiUrl)
    if (!token) return null
    cache.put(GOOGLE_SIGN_IN_CACHE, token.accessToken, Math.max(1, token.expires - 30))
    return token.accessToken
  },
  getToken: () => null,
  reset: () => CacheService.getUserCache().remove(GOOGLE_SIGN_IN_CACHE),
}

/** @param {string} apiUrl @returns {{accessToken: string, expires: number} | null} */
function exchangeGoogleToken(apiUrl) {
  try {
    const providerToken = ScriptApp.getOAuthToken()
    const user = JSON.parse(
      UrlFetchApp.fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
        headers: { Authorization: 'Bearer ' + providerToken },
      }).getContentText(),
    )
    const request = {
      method: /** @type {const} */ ('post'),
      contentType: 'application/json',
      payload: JSON.stringify({
        provider: 'google',
        providerToken,
        userId: user.sub,
        email: user.email,
        name: user.name || user.email,
        picture: user.picture,
      }),
      muteHttpExceptions: true,
    }
    const url = apiUrl + '/provider-login'
    let response = UrlFetchApp.fetch(url, request)
    // The API has just linked the Google account to an existing user, and expects a second try
    if (response.getResponseCode() === 409) response = UrlFetchApp.fetch(url, request)
    if (response.getResponseCode() === 201) return JSON.parse(response.getContentText())
    console.error('provider-login responded with ' + response.getResponseCode())
  } catch (error) {
    console.error(error)
  }
  return null
}

/** Run this in the script editor to get the redirect URI for the Keycloak client */
function logRedirectUri() {
  Logger.log(OAuth2.getRedirectUri())
}
