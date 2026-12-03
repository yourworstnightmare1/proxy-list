/**
 * Temporary security hold flag (keep in sync with Worker SITE_OFFLINE).
 * When active: no new accounts, no debug mode, public site shows offline page.
 * Currently OFF — the site is fully back online.
 */
(function (global) {
  "use strict";
  global.__PROXY_LIST_SITE_HOLD__ = false;
  global.ProxyListSiteHold = {
    active: false,
    message:
      "Account creation and debug tools are disabled while the site is offline for a security review.",
  };
})(typeof window !== "undefined" ? window : globalThis);
