// Pure Google auth error helpers. No chrome APIs, so this file loads both in
// the extension (via importScripts) and in Node unit tests.
(function () {
  function classifyAuthError(input) {
    const message = String(input?.message || input || "").toLowerCase();
    if (!message) return "other";
    if (message.includes("redirect_uri_mismatch") || (message.includes("redirect") && message.includes("mismatch"))) {
      return "redirect_mismatch";
    }
    if (message.includes("only one web auth flow")) return "auth_busy";

    if (message.includes("invalid_client")) return "invalid_client";
    if (
      message.includes("cancel") ||
      message.includes("user closed") ||
      message.includes("user dismissed") ||
      message.includes("authorization was cancelled")
    ) {
      return "cancelled";
    }
    if (
      message.includes("(401)") ||
      (message.includes("401") && message.includes("calendar")) ||
      message.includes("invalid_credentials") ||
      message.includes("invalid_grant") ||
      message.includes("token expired") ||
      message.includes("token has expired") ||
      message.includes("unauthorized")
    ) {
      return "unauthorized";
    }
    return "other";
  }

  function formatAuthError(kind, details = {}) {
    switch (kind) {
      case "redirect_mismatch":
        return (
          "Google rejected this browser's OAuth redirect (common on Helium). " +
          "Use Chrome/Brave for Calendar sign-in, or register a Web OAuth client with the exact redirect URI shown below."
        );
      case "auth_busy":
        return "Another Google sign-in is already open. Close that window, wait a second, then try again.";
      case "invalid_client":
        return "Google Calendar sign-in is not available in this build.";
      case "cancelled":
        return "Google sign-in was cancelled. Click Sign in with Google to try again.";
      case "unauthorized":
        return "Google rejected the saved sign-in (expired or revoked). Click Sign in with Google again.";
      default:
        return details.message || "Google sign-in failed. Try Sign in with Google again.";
    }
  }

  const api = { classifyAuthError, formatAuthError };
  globalThis.PrairieRunAuthUtils = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();
