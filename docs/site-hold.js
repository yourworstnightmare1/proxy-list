/**
 * Temporary security hold flag (keep in sync with Worker SITE_OFFLINE=1).
 * When true: no new accounts, no debug mode, public site shows offline page.
 */
(function (global) {
  "use strict";
  global.__PROXY_LIST_SITE_HOLD__ = true;
  global.ProxyListSiteHold = {
    active: true,
    message:
      "Account creation and debug tools are disabled while the site is offline for a security review.",
  };
})(typeof window !== "undefined" ? window : globalThis);
