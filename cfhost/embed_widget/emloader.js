;(function () {
  'use strict'

  var LOADER_NAME = 'csvc-chat-emloader'
  var DEFAULT_VERSION = '101'
  var STORAGE_KEY = 'embed_app_version'

  // ---- Trusted Types -------------------------------------------------------------------------------------------
  // Hosts that enforce `require-trusted-types-for 'script'` must allow the policy name `efx-chat`. The policy is
  // created exactly once, here, and handed read-only to embed.js (window.__EFX_CHAT_TT_POLICY__):
  //   createScriptURL - only https://chatembed.efxopen.com
  //   createHTML      - only the two fixed templates below, selected by name (no caller-supplied markup)
  // Without Trusted Types (or when the policy cannot be created) everything falls back to plain strings.
  var TT_POLICY_NAME = 'efx-chat'
  var TT_POLICY_GLOBAL = '__EFX_CHAT_TT_POLICY__'
  var TT_SCRIPT_ORIGIN = 'https://chatembed.efxopen.com'
  var HTML_TEMPLATES = {
    launcher:
      '<div class="efx-chat-unread efx-chat-hidden">0</div><svg viewBox="0 0 24 24"><path d="M20 2H4c-1.1 0-2 .9-2 2v18l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2z"/></svg>',
    panel:
      '<div class="efx-chat-header"><div class="efx-chat-header-main"><div class="efx-chat-header-top"><h3></h3><button class="efx-chat-close" type="button">&times;</button></div><label class="efx-chat-persist-row"><input class="efx-chat-persist-checkbox" type="checkbox" /><span class="efx-chat-persist-text"></span></label></div></div>' +
      '<div class="efx-chat-messages"></div>' +
      '<div class="efx-chat-conn-tip efx-chat-hidden"></div>' +
      '<div class="efx-chat-input-wrap">' +
      '<label class="efx-chat-upload">' +
      '<input type="file" accept="image/*" style="display:none" />' +
      '<svg viewBox="0 0 24 24"><path d="M21 19V5c0-1.1-.9-2-2-2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5l3.5-4.5z"/></svg>' +
      '</label>' +
      '<form class="efx-chat-input-form">' +
      '<input class="efx-chat-input" type="text" maxlength="4000" />' +
      '<button class="efx-chat-send" type="submit" aria-label="Send"></button>' +
      '</form>' +
      '</div>' +
      '<div class="efx-chat-upload-progress efx-chat-hidden"><div class="efx-chat-upload-progress-text"></div><div class="efx-chat-upload-progress-bar"><span class="efx-chat-upload-progress-fill"></span></div></div>'
  }

  var ttPolicy = null
  try {
    if (window.trustedTypes && typeof window.trustedTypes.createPolicy === 'function') {
      ttPolicy = window.trustedTypes.createPolicy(TT_POLICY_NAME, {
        createScriptURL: function (input) {
          var url = new URL(String(input), window.location.href)
          if (url.origin !== TT_SCRIPT_ORIGIN) throw new TypeError('[' + TT_POLICY_NAME + '] script origin not allowed')
          return url.href
        },
        createHTML: function (name) {
          if (Object.prototype.hasOwnProperty.call(HTML_TEMPLATES, name)) return HTML_TEMPLATES[name]
          throw new TypeError('[' + TT_POLICY_NAME + '] unknown HTML template')
        }
      })
      Object.defineProperty(window, TT_POLICY_GLOBAL, { value: ttPolicy, writable: false, configurable: false, enumerable: false })
    }
  } catch (err) {
    ttPolicy = null
    console.warn('[' + LOADER_NAME + '] Trusted Types policy unavailable, using plain strings:', err)
  }

  // Locate this loader script element to resolve the embed.js path from the same origin.
  var loaderEl = document.currentScript
  if (!loaderEl) {
    var scripts = document.getElementsByTagName('script')
    loaderEl = scripts[scripts.length - 1]
  }
  if (!loaderEl) return

  // Compare dotted numeric versions. Returns >0 if a>b, <0 if a<b, 0 if equal.
  function compareVersions (a, b) {
    var pa = String(a).split('.')
    var pb = String(b).split('.')
    for (var i = 0; i < Math.max(pa.length, pb.length); i++) {
      var x = parseInt(pa[i], 10) || 0
      var y = parseInt(pb[i], 10) || 0
      if (x !== y) return x > y ? 1 : -1
    }
    return 0
  }

  // Determine the version to load: the stored version (set by the server's version-check event) is only used when it
  // is newer than DEFAULT_VERSION, so a stale value left in localStorage can never pin visitors to an old build.
  var version = DEFAULT_VERSION
  try {
    var saved = window.localStorage.getItem(STORAGE_KEY)
    if (saved != null && /\d/.test(String(saved)) && compareVersions(saved, DEFAULT_VERSION) > 0) {
      version = String(saved)
    }
  } catch (err) {
    console.warn('[' + LOADER_NAME + '] Unable to read stored version:', err)
  }

  // Resolve embed.js URL relative to this loader's origin.
  var embedUrl = '/embed.min.js'
  try {
    var loaderUrl = new URL(loaderEl.src, window.location.href)
    embedUrl = loaderUrl.origin + '/embed.min.js'
  } catch (err) {
    console.warn('[' + LOADER_NAME + '] Invalid loader src, falling back to relative path:', err)
  }

  var finalUrl = embedUrl + '?v=' + encodeURIComponent(version)
  console.log('[' + LOADER_NAME + '] Loading embed: ' + finalUrl)

  var s = document.createElement('script')
  s.charset = 'utf-8'
  var scriptSrc = finalUrl
  if (ttPolicy) {
    try {
      scriptSrc = ttPolicy.createScriptURL(finalUrl)
    } catch (err) {
      // Origin not allowed by the policy: keep the plain string (works on hosts that do not enforce Trusted Types).
      console.warn('[' + LOADER_NAME + '] Trusted script URL rejected:', err)
    }
  }
  s.src = scriptSrc
  s.defer = true
  s.onerror = function () {
    console.error('[' + LOADER_NAME + '] Failed to load embed script: ' + finalUrl)
  }
  ;(document.head || document.documentElement).appendChild(s)
})()
