import Google from "@auth/core/providers/google";
import { convexAuth } from "@convex-dev/auth/server";

// `identity.launchWebAuthFlow` redirect URLs, per browser:
//   Chrome/Brave: https://<extension-id>.chromiumapp.org/<path>
//   Firefox:      https://<extension-uuid>.extensions.allizom.org/<path>
// Compare host suffixes (never `includes`) so a look-alike host cannot smuggle
// the post-sign-in redirect somewhere else.
const EXTENSION_REDIRECT_HOST_SUFFIXES = [".chromiumapp.org", ".extensions.allizom.org"];

function isExtensionRedirect(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  return EXTENSION_REDIRECT_HOST_SUFFIXES.some(
    (suffix) => url.hostname.length > suffix.length && url.hostname.endsWith(suffix),
  );
}

export const { auth, signIn, signOut, store, isAuthenticated } = convexAuth({
  providers: [Google],
  callbacks: {
    async redirect({ redirectTo }) {
      // Send the one-time code back to the extension that started sign-in.
      if (isExtensionRedirect(redirectTo)) {
        return redirectTo;
      }
      return process.env.SITE_URL ?? redirectTo;
    },
  },
});