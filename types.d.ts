/** The apps-script-oauth2 library, declared in src/appsscript.json */
declare const OAuth2: { createService(name: string): any; getRedirectUri(): string }

type ApiResult = { ok: true; data: any } | { ok: false; code: string }
