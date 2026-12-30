/**
 * @param {'get' | 'post' | 'patch' | 'delete'} method
 * @param {string} path
 * @param {Record<string, any>} [body] sent as a form when it contains a file, otherwise as JSON
 * @returns {ApiResult}
 */
function callApi(method, path, body) {
  const request = buildRequest(method, path, body)
  if (!request) return { ok: false, code: 'not_connected' }
  try {
    return readResponse(UrlFetchApp.fetch(request.url, request))
  } catch (error) {
    console.error(error)
    return { ok: false, code: 'api_unavailable' }
  }
}

/** Runs several GET requests at the same time
 * @param {string[]} paths
 * @returns {ApiResult[]}
 */
function callApiAll(paths) {
  const requests = paths.map((path) => buildRequest('get', path))
  if (requests.some((request) => !request)) {
    return paths.map(() => ({ ok: false, code: 'not_connected' }))
  }
  try {
    return UrlFetchApp.fetchAll(/** @type {any[]} */ (requests)).map(readResponse)
  } catch (error) {
    console.error(error)
    return paths.map(() => ({ ok: false, code: 'api_unavailable' }))
  }
}

/** @param {'get' | 'post' | 'patch' | 'delete'} method @param {string} path @param {Record<string, any>} [body] */
function buildRequest(method, path, body) {
  const service = getPodkrepiService()
  if (!service.hasAccess()) return null
  return {
    url: getConfig().apiUrl + path,
    method,
    headers: { Authorization: 'Bearer ' + service.getAccessToken() },
    muteHttpExceptions: true,
    ...(body &&
      (body.file
        ? { payload: body }
        : { contentType: 'application/json', payload: JSON.stringify(body) })),
  }
}

/** @param {GoogleAppsScript.URL_Fetch.HTTPResponse} response @returns {ApiResult} */
function readResponse(response) {
  const status = response.getResponseCode()
  const text = response.getContentText()
  /** @type {any} */
  let data = null
  try {
    data = text ? JSON.parse(text) : null
  } catch (error) {
    // An error page of a proxy, handled by its status below
  }
  if (status >= 200 && status < 300) return { ok: true, data }

  console.error(`API responded with ${status}`)
  if (status === 401) return { ok: false, code: 'not_connected' }
  if (status === 403) return { ok: false, code: 'forbidden' }
  if (status === 404) return { ok: false, code: 'campaign_not_found' }
  if (status === 413) return { ok: false, code: 'document_too_long' }
  if (status === 409) return { ok: false, code: 'duplicate_title' }
  if (status === 400) return { ok: false, code: 'invalid_form' }
  return { ok: false, code: 'api_unavailable' }
}
